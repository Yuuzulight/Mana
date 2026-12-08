import type { ManaBackendClient } from "../api/backendClient";
import { emitCompanionState, emitLipSync } from "../api/tauriBridge";
import { LipSyncAnalyzer } from "./lipSync";
import type { LocalPerformance } from "./performanceLibrary";

interface AudioTracks {
  vocal: ArrayBuffer;
  backing?: ArrayBuffer;
}

interface QueuedAudio {
  text: string;
  load: () => Promise<AudioTracks>;
  signal?: AbortSignal;
  finish?: (error?: unknown) => void;
}

/**
 * 1-ahead pipelined sentence TTS playback queue (port of StreamingReplyPlayer.cs
 * and streaming-chunk-queue.js, issue #331), with Web Audio lip-sync emission
 * and instant barge-in cancellation.
 */
export class StreamingTtsQueue {
  private readonly client: ManaBackendClient;
  private readonly lipSync = new LipSyncAnalyzer();
  private queue: QueuedAudio[] = [];
  private current: QueuedAudio | null = null;
  private playing = false;
  private aborted = false;
  private playbackEpoch = 0;
  private audioCtx: AudioContext | null = null;
  private stopAudio: (() => void) | null = null;

  constructor(client: ManaBackendClient) {
    this.client = client;
  }

  public enqueueSentence(sentence: string) {
    const clean = sentence.trim();
    if (!clean || this.aborted) return;
    // Start synthesizing immediately (1-ahead pipeline) while prior sentence plays
    const audioPromise = this.client.synthesize(clean).then(vocal => ({ vocal }));
    // The synthesis starts now even if its place in the queue is later.
    void audioPromise.catch(() => {});
    this.enqueue({ text: clean, load: () => audioPromise });
  }

  public playPerformance(performance: LocalPerformance, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    this.reset();
    return new Promise((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      this.enqueue({
        text: performance.title,
        signal,
        load: async () => {
          const [vocal, backing] = await Promise.all([performance.vocal.arrayBuffer(), performance.backing?.arrayBuffer()]);
          return { vocal, backing };
        },
        finish: error => {
          signal.removeEventListener("abort", cancel);
          if (error !== undefined) reject(error);
          else resolve();
        },
      });
    });
  }

  private enqueue(item: QueuedAudio) {
    this.queue.push(item);
    if (!this.playing) {
      void this.drain();
    }
  }

  public reset() {
    this.aborted = false;
  }

  public stopBargeIn() {
    this.aborted = true;
    this.playbackEpoch += 1;
    const cancellation = new DOMException("Playback interrupted.", "AbortError");
    for (const item of this.queue) item.finish?.(cancellation);
    this.current?.finish?.(cancellation);
    this.current = null;
    this.queue = [];
    this.stopAudio?.();
    this.playing = false;
    void emitLipSync(0, 0);
    void emitCompanionState({ state: "listening", caption: "" });
  }

  private async drain() {
    const epoch = this.playbackEpoch;
    this.playing = true;
    while (this.queue.length > 0 && this.playbackEpoch === epoch) {
      const item = this.queue.shift()!;
      this.current = item;
      try {
        item.signal?.throwIfAborted();
        const tracks = await item.load();
        item.signal?.throwIfAborted();
        if (this.playbackEpoch !== epoch) return;
        await this.playTracks(tracks, item.text, epoch, item.signal);
        item.finish?.();
      } catch (error) {
        item.finish?.(error);
      }
    }
    if (this.playbackEpoch !== epoch) return;
    this.current = null;
    this.playing = false;
    if (!this.aborted) {
      await emitLipSync(0, 0);
      await emitCompanionState({ state: "idle", caption: "" });
    }
  }

  private async playTracks(tracks: AudioTracks, caption: string, epoch: number, signal?: AbortSignal): Promise<void> {
    if (typeof window === "undefined" || typeof AudioContext === "undefined") {
      throw new Error("Audio playback is unavailable on this device.");
    }
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext();
    }
    if (this.audioCtx.state === "suspended") {
      await this.audioCtx.resume();
    }
    const context = this.audioCtx;
    const [vocal, backing] = await Promise.all([
      context.decodeAudioData(tracks.vocal.slice(0)),
      tracks.backing ? context.decodeAudioData(tracks.backing.slice(0)) : undefined,
    ]);
    signal?.throwIfAborted();
    if (this.playbackEpoch !== epoch) return;
    await emitCompanionState({ state: "talking", caption });
    signal?.throwIfAborted();
    if (this.playbackEpoch !== epoch) return;

    const vocalSource = context.createBufferSource();
    vocalSource.buffer = vocal;
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    vocalSource.connect(analyser);
    const mix = context.createGain();
    mix.gain.value = backing ? 0.5 : 1;
    analyser.connect(mix);
    mix.connect(context.destination);
    const sources = [vocalSource];
    if (backing) {
      const backingSource = context.createBufferSource();
      backingSource.buffer = backing;
      backingSource.connect(mix);
      sources.push(backingSource);
    }

    const bins = new Uint8Array(analyser.frequencyBinCount);
    await new Promise<void>((resolve, reject) => {
      let remaining = sources.length;
      let rafId: number | null = null;
      let vocalEnded = false;
      const tick = () => {
        if (vocalEnded) return;
        analyser.getByteFrequencyData(bins);
        const sample = this.lipSync.analyzeFrequencyBins(bins, context.sampleRate);
        void emitLipSync(sample.open, sample.form);
        rafId = requestAnimationFrame(tick);
      };
      const finish = () => {
        signal?.removeEventListener("abort", stop);
        if (rafId !== null) cancelAnimationFrame(rafId);
        for (const source of sources) {
          source.onended = null;
          source.disconnect();
        }
        analyser.disconnect();
        mix.disconnect();
        if (this.stopAudio === stop) this.stopAudio = null;
        resolve();
      };
      const stop = () => {
        for (const source of sources) {
          try { source.stop(); } catch { /* An unstarted or ended track needs no stop. */ }
        }
        finish();
      };
      this.stopAudio = stop;
      signal?.addEventListener("abort", stop, { once: true });
      for (const source of sources) {
        source.onended = () => {
          if (source === vocalSource) {
            vocalEnded = true;
            void emitLipSync(0, 0);
          }
          if (--remaining === 0) finish();
        };
      }
      try {
        const startTime = context.currentTime;
        for (const source of sources) source.start(startTime);
        rafId = requestAnimationFrame(tick);
      } catch (error) {
        reject(error);
        stop();
      }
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
