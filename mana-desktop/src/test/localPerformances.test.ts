import { afterEach, expect, it, vi } from "vitest";
import type { ManaBackendClient } from "../api/backendClient";
import { emitLipSync } from "../api/tauriBridge";
import { matchesLocalTrackFormat, prepareLocalPerformance, type LocalPerformance } from "../voice/performanceLibrary";
import { StreamingTtsQueue } from "../voice/voicePipeline";

vi.mock("../api/tauriBridge", () => ({
  emitCompanionState: vi.fn().mockResolvedValue(undefined),
  emitLipSync: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function wavHeader() {
  return Uint8Array.of(82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69);
}

function localWav(name = "vocal.wav") {
  return Object.assign(new Blob([wavHeader()]), {
    name,
    slice: () => ({ arrayBuffer: async () => wavHeader().buffer }),
  }) as unknown as File;
}

it("validates a local WAV or compressed recording and distinguishes song and humming limits", async () => {
  expect(matchesLocalTrackFormat(wavHeader(), "wav")).toBe(true);
  expect(matchesLocalTrackFormat(wavHeader(), "mp3")).toBe(false);
  expect(matchesLocalTrackFormat(Uint8Array.of(73, 68, 51, 4), "mp3")).toBe(true);
  expect(matchesLocalTrackFormat(Uint8Array.of(0, 0, 0, 16, 102, 116, 121, 112), "m4a")).toBe(true);
  const item = await prepareLocalPerformance({
    title: " Demo ", kind: "song", vocal: localWav(), backing: localWav("backing.wav"),
  }, async () => 190);
  expect(item.title).toBe("Demo");
  expect(item.vocal.type).toBe("audio/wav");
  expect(item.backing?.size).toBe(12);
  await expect(prepareLocalPerformance({
    title: "Wrong format", kind: "song", vocal: localWav("vocal.mp3"),
  }, async () => 10)).rejects.toThrow("does not match");
  await expect(prepareLocalPerformance({
    title: "Long humming", kind: "humming", vocal: localWav(),
  }, async () => 31)).rejects.toThrow("30 seconds");
});

function playbackFixture() {
  const source = () => ({
    buffer: null as unknown, onended: null as (() => void) | null,
    connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn(),
  });
  const vocal = source();
  const backing = source();
  const speech = source();
  const analyser = { fftSize: 0, frequencyBinCount: 128, connect: vi.fn(), disconnect: vi.fn(), getByteFrequencyData: vi.fn() };
  const mixer = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 } };
  const destination = {};
  const decodeAudioData = vi.fn().mockResolvedValue({});
  const createBufferSource = vi.fn().mockReturnValueOnce(vocal).mockReturnValueOnce(backing).mockReturnValueOnce(speech);
  vi.stubGlobal("AudioContext", class {
    currentTime = 3;
    sampleRate = 48000;
    state = "running";
    destination = destination;
    decodeAudioData = decodeAudioData;
    createBufferSource = createBufferSource;
    createAnalyser = () => analyser;
    createGain = () => mixer;
  });
  vi.stubGlobal("requestAnimationFrame", vi.fn().mockReturnValue(1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const bytes = new ArrayBuffer(12);
  const track = { arrayBuffer: async () => bytes } as Blob;
  const performance: LocalPerformance = { id: "item", title: "Demo", kind: "song", vocal: track, backing: track, duration: 2, addedAt: 1 };
  const synthesize = vi.fn().mockResolvedValue(bytes);
  const queue = new StreamingTtsQueue({ synthesize } as unknown as ManaBackendClient);
  return { queue, performance, vocal, backing, speech, analyser, mixer, destination, synthesize, decodeAudioData };
}

it("starts both stems simultaneously and feeds only vocals to lip sync", async () => {
  const { queue, performance, vocal, backing, analyser, mixer, destination, synthesize } = playbackFixture();
  const done = queue.playPerformance(performance, new AbortController().signal);
  await vi.waitFor(() => expect(backing.start).toHaveBeenCalledWith(3));
  expect(vocal.start).toHaveBeenCalledWith(3);
  expect(vocal.connect).toHaveBeenCalledWith(analyser);
  expect(analyser.connect).toHaveBeenCalledWith(mixer);
  expect(backing.connect).toHaveBeenCalledExactlyOnceWith(mixer);
  expect(mixer.connect).toHaveBeenCalledWith(destination);
  expect(mixer.gain.value).toBe(0.5);
  expect(synthesize).not.toHaveBeenCalled();
  const frame = vi.mocked(requestAnimationFrame).mock.calls[0][0];
  frame(1);
  expect(analyser.getByteFrequencyData).toHaveBeenCalledOnce();
  const finished = vi.fn();
  void done.then(finished);
  vocal.onended?.();
  expect(emitLipSync).toHaveBeenLastCalledWith(0, 0);
  expect(finished).not.toHaveBeenCalled();
  backing.onended?.();
  await done;
  expect(vocal.disconnect).toHaveBeenCalledOnce();
  expect(backing.disconnect).toHaveBeenCalledOnce();
});

it("stopping a song releases both tracks and subsequent speech can use the shared queue", async () => {
  const { queue, performance, vocal, backing, speech, synthesize } = playbackFixture();
  const controller = new AbortController();
  const stopped = expect(queue.playPerformance(performance, controller.signal)).rejects.toHaveProperty("name", "AbortError");
  await vi.waitFor(() => expect(backing.start).toHaveBeenCalled());
  queue.enqueueSentence("Next speech");
  controller.abort();
  await stopped;
  expect(vocal.stop).toHaveBeenCalledOnce();
  expect(backing.stop).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(speech.start).toHaveBeenCalled());
  speech.onended?.();
  expect(synthesize).toHaveBeenCalledWith("Next speech");
});

it("barge-in cannot revive an interrupted recording after its audio finishes decoding", async () => {
  const { queue, performance, vocal, backing, decodeAudioData } = playbackFixture();
  let finishDecode!: (data: unknown) => void;
  decodeAudioData.mockImplementationOnce(() => new Promise(resolve => { finishDecode = resolve; }));
  const interrupted = expect(queue.playPerformance(performance, new AbortController().signal))
    .rejects.toHaveProperty("name", "AbortError");
  await vi.waitFor(() => expect(decodeAudioData).toHaveBeenCalledTimes(2));
  queue.stopBargeIn();
  await interrupted;
  queue.reset();
  queue.enqueueSentence("Next speech");
  await vi.waitFor(() => expect(vocal.start).toHaveBeenCalledOnce());
  finishDecode({});
  await Promise.resolve();
  await Promise.resolve();
  expect(backing.start).not.toHaveBeenCalled();
  vocal.onended?.();
});
