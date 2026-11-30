import type { ManaBackendClient } from "../api/backendClient";
import { emitCompanionState, emitLipSync } from "../api/tauriBridge";
import { LipSyncAnalyzer } from "./lipSync";

/**
 * 1-ahead pipelined sentence TTS playback queue (port of StreamingReplyPlayer.cs
 * and streaming-chunk-queue.js, issue #331), with Web Audio lip-sync emission
 * and instant barge-in cancellation.
 */
export class StreamingTtsQueue {
  private readonly client: ManaBackendClient;
  private readonly lipSync = new LipSyncAnalyzer();
  private queue: { text: string; audioPromise: Promise<ArrayBuffer> }[] = [];
  private playing = false;
  private aborted = false;
  private audioCtx: AudioContext | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private rafId: number | null = null;

  constructor(client: ManaBackendClient) {
    this.client = client;
  }

  public enqueueSentence(sentence: string) {
    const clean = sentence.trim();
    if (!clean || this.aborted) return;
    // Start synthesizing immediately (1-ahead pipeline) while prior sentence plays
    const audioPromise = this.client.synthesize(clean);
    this.queue.push({ text: clean, audioPromise });
    if (!this.playing) {
      void this.drain();
    }
  }

  public reset() {
    this.aborted = false;
  }

  public stopBargeIn() {
    this.aborted = true;
    this.queue = [];
    if (this.currentSource) {
      try {
        this.currentSource.stop();
      } catch {
        // already stopped
      }
      this.currentSource = null;
    }
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.playing = false;
    void emitLipSync(0, 0);
    void emitCompanionState({ state: "listening", caption: "" });
  }

  private async drain() {
    this.playing = true;
    while (this.queue.length > 0 && !this.aborted) {
      const item = this.queue.shift()!;
      try {
        const wavBytes = await item.audioPromise;
        if (this.aborted) break;
        await emitCompanionState({ state: "talking", caption: item.text });
        await this.playBuffer(wavBytes);
      } catch {
        // fallback cleanly on TTS failure without stalling queue
      }
    }
    this.playing = false;
    if (!this.aborted) {
      await emitLipSync(0, 0);
      await emitCompanionState({ state: "idle", caption: "" });
    }
  }

  private async playBuffer(bytes: ArrayBuffer): Promise<void> {
    if (typeof window === "undefined" || typeof AudioContext === "undefined") return;
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext();
    }
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume();
    }
    const decoded = await this.audioCtx.decodeAudioData(bytes.slice(0));
    const source = this.audioCtx.createBufferSource();
    source.buffer = decoded;
    const analyser = this.audioCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    analyser.connect(this.audioCtx.destination);
    this.currentSource = source;

    const bins = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      if (this.aborted || this.currentSource !== source) return;
      analyser.getByteFrequencyData(bins);
      const sample = this.lipSync.analyzeFrequencyBins(bins, this.audioCtx?.sampleRate ?? 48000);
      void emitLipSync(sample.open, sample.form);
      this.rafId = requestAnimationFrame(tick);
    };

    await new Promise<void>((resolve) => {
      source.onended = () => {
        if (this.rafId !== null) {
          cancelAnimationFrame(this.rafId);
          this.rafId = null;
        }
        this.currentSource = null;
        resolve();
      };
      source.start(0);
      this.rafId = requestAnimationFrame(tick);
    });
  }
}

/**
 * Frontier #65/#66 paralinguistic & VAP hesitation classifier.
 */
export function shouldHoldTurnForHesitation(transcript: string, silenceMs: number): boolean {
  const trimmed = transcript.trim().toLowerCase();
  if (!trimmed) return false;
  if (/(um+|uh+|えー+|あの+|well\.\.\.|let me think)$/.test(trimmed) && silenceMs < 1600) {
    return true;
  }
  return false;
}
