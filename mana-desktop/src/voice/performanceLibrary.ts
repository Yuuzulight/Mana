export type PerformanceKind = "humming" | "song";

export interface LocalPerformance {
  id: string;
  title: string;
  kind: PerformanceKind;
  vocal: Blob;
  backing?: Blob;
  duration: number;
  addedAt: number;
}

const TYPES = { wav: "audio/wav", mp3: "audio/mpeg", m4a: "audio/mp4" } as const;
const MAX_TRACK_BYTES = 64 * 1024 * 1024;
const MAX_LIBRARY_BYTES = 256 * 1024 * 1024;
const MAX_PERFORMANCES = 30;

type TrackExtension = keyof typeof TYPES;

function extensionOf(filename: string) {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return null;
  const extension = filename.slice(dot + 1).toLowerCase();
  return Object.prototype.hasOwnProperty.call(TYPES, extension) ? extension as TrackExtension : null;
}

export function matchesLocalTrackFormat(bytes: Uint8Array, extension: TrackExtension): boolean {
  const ascii = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
  if (extension === "wav") return ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE";
  if (extension === "m4a") return ascii(4, 4) === "ftyp";
  return ascii(0, 3) === "ID3" ||
    (bytes.length >= 4 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0);
}

function readDuration(blob: Blob): Promise<number> {
  const audio = document.createElement("audio");
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const finish = (duration?: number) => {
      clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
      if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) resolve(duration);
      else reject(new Error("Couldn't read this recording. Use a playable WAV, MP3, or M4A file."));
    };
    const timer = window.setTimeout(finish, 8000);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = () => finish();
    audio.src = url;
  });
}

export async function prepareLocalPerformance(
  { title, kind, vocal, backing }: { title: string; kind: PerformanceKind; vocal: File; backing?: File },
  durationOf = readDuration,
): Promise<LocalPerformance> {
  const cleanTitle = title.trim();
  if (!cleanTitle || cleanTitle.length > 80) throw new Error("Enter a title of up to 80 characters.");
  if (kind === "humming" && backing) throw new Error("Humming uses one recording.");
  const maxSeconds = kind === "humming" ? 30 : 360;
  async function readTrack(file: File) {
    const extension = extensionOf(file.name);
    if (!extension) throw new Error("Choose a WAV, MP3, or M4A recording.");
    if (!file.size || file.size > MAX_TRACK_BYTES) throw new Error("Each recording must be nonempty and 64 MB or smaller.");
    const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (!matchesLocalTrackFormat(bytes, extension)) throw new Error("The recording does not match its file extension.");
    const blob = new Blob([file], { type: TYPES[extension] });
    const duration = await durationOf(blob);
    if (!Number.isFinite(duration) || duration <= 0 || duration > maxSeconds) {
      throw new Error(kind === "humming" ? "Humming recordings can be up to 30 seconds." : "Songs can be up to 6 minutes.");
    }
    return { blob, duration };
  }
  const [vocalTrack, backingTrack] = await Promise.all([readTrack(vocal), backing ? readTrack(backing) : undefined]);
  return {
    id: crypto.randomUUID(),
    title: cleanTitle,
    kind,
    vocal: vocalTrack.blob,
    backing: backingTrack?.blob,
    duration: Math.max(vocalTrack.duration, backingTrack?.duration ?? 0),
    addedAt: Date.now(),
  };
}

async function withLibrary<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, done: (value: T) => void, fail: (error: Error) => void) => void,
): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("mana-local-performances", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("performances", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Couldn't open the recording library."));
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction("performances", mode);
      let result: T;
      let validationError: Error | undefined;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(validationError ?? transaction.error ?? new Error("Couldn't update the recording library."));
      transaction.onerror = () => reject(transaction.error ?? new Error("Couldn't read the recording library."));
      run(transaction.objectStore("performances"), value => { result = value; }, error => {
        validationError = error;
        transaction.abort();
      });
    });
  } finally {
    database.close();
  }
}

export function listLocalPerformances(): Promise<LocalPerformance[]> {
  return withLibrary("readonly", (store, done) => {
    const request = store.getAll();
    request.onsuccess = () => done((request.result as LocalPerformance[]).sort((a, b) => b.addedAt - a.addedAt));
  });
}

export function addLocalPerformance(performance: LocalPerformance): Promise<void> {
  return withLibrary("readwrite", (store, done, fail) => {
    const request = store.getAll();
    request.onsuccess = () => {
      const records = request.result as LocalPerformance[];
      const sizeOf = ({ vocal, backing }: LocalPerformance) => vocal.size + (backing?.size ?? 0);
      if (records.length >= MAX_PERFORMANCES ||
          records.reduce((bytes, record) => bytes + sizeOf(record), sizeOf(performance)) > MAX_LIBRARY_BYTES) {
        fail(new Error("The library holds up to 30 recordings and 256 MB. Remove a recording to make space."));
        return;
      }
      store.add(performance);
      done(undefined);
    };
  });
}

export function removeLocalPerformance(id: string): Promise<void> {
  return withLibrary("readwrite", (store, done) => {
    store.delete(id);
    done(undefined);
  });
}
