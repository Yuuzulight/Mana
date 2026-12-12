import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FileAudio, FileText, ImagePlus, Paperclip, X } from "lucide-react";
import formats from "../../../plugins/document-reader/attachment-formats.json";
import { MAX_REPLY_FILES, MAX_REPLY_IMAGES } from "../api/backendClient";
import { encodeChatImage } from "../utils/chatAttachmentImage";

const MAX_AUDIO_FILES = 2;
const documentExtensions = [...formats.documentExtensions, ...formats.utf8TextExtensions];
const audioExtensions = formats.audioExtensions;
const fileExtensions = [...documentExtensions, ...audioExtensions];
const fileExtensionSet = new Set(fileExtensions);
const audioExtensionSet = new Set(audioExtensions);
const nameOf = (path: string) => path.split(/[/\\]/).pop() || path;
const extensionOf = (path: string) => /\.([^.]+)$/.exec(nameOf(path).toLowerCase())?.[1] ?? "";

export const isAudioAttachment = (path: string) => audioExtensionSet.has(extensionOf(path));

interface DraftImage {
  id: number;
  name: string;
  dataUrl?: string;
}

export function useChatAttachments() {
  const [images, setImages] = useState<DraftImage[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [error, setError] = useState("");
  const imageQueue = useRef(Promise.resolve());
  const imageIds = useRef(new Set<number>());
  const nextImageId = useRef(0);
  const filePaths = useRef(new Set<string>());

  const removeImage = (id: number) => {
    imageIds.current.delete(id);
    setImages((items) => items.filter((item) => item.id !== id));
  };

  const removeFile = (path: string) => {
    filePaths.current.delete(path);
    setFiles([...filePaths.current]);
  };

  const addImages = (files: File[]) => {
    const remaining = MAX_REPLY_IMAGES - imageIds.current.size;
    setError(files.length > remaining ? `You can attach up to ${MAX_REPLY_IMAGES} images per message.` : "");
    const admitted = files.slice(0, remaining).map((file) => {
      const id = nextImageId.current++;
      imageIds.current.add(id);
      return { id, name: file.name || "Clipboard image", file };
    });
    setImages((items) => [...items, ...admitted.map(({ id, name }) => ({ id, name }))]);

    // Decode one image at a time so pasting several captures doesn't keep
    // multiple full-size bitmaps in memory.
    for (const { id, name, file } of admitted) {
      imageQueue.current = imageQueue.current.then(async () => {
        if (!imageIds.current.has(id)) return;
        try {
          const dataUrl = await encodeChatImage(file);
          setImages((items) => items.map((item) => item.id === id ? { ...item, dataUrl } : item));
        } catch (cause) {
          if (imageIds.current.has(id)) {
            removeImage(id);
            const message = cause instanceof Error ? cause.message : "Could not read image.";
            setError(`${name} · ${message}`);
          }
        }
      });
    }
  };

  const addFiles = (paths: string[]) => {
    const candidates = paths.filter((path) => fileExtensionSet.has(extensionOf(path)));
    let exceededFiles = false;
    let exceededAudio = false;
    let numAudio = [...filePaths.current].filter(isAudioAttachment).length;
    for (const path of candidates) {
      if (filePaths.current.has(path)) continue;
      const audio = isAudioAttachment(path);
      if (audio && numAudio >= MAX_AUDIO_FILES) {
        exceededAudio = true;
        continue;
      }
      if (filePaths.current.size >= MAX_REPLY_FILES) {
        exceededFiles = true;
        continue;
      }
      filePaths.current.add(path);
      if (audio) numAudio++;
    }
    setError([
      exceededAudio ? `You can attach up to ${MAX_AUDIO_FILES} audio files per message.` : "",
      exceededFiles ? `Documents and audio share ${MAX_REPLY_FILES} attachment slots per message.` : "",
      candidates.length !== paths.length ? "Some files were skipped because their format is unsupported." : "",
    ].filter(Boolean).join(" "));
    setFiles([...filePaths.current]);
  };

  const removeSent = (sentImages: DraftImage[], sentFiles: string[]) => {
    for (const image of sentImages) imageIds.current.delete(image.id);
    for (const path of sentFiles) filePaths.current.delete(path);
    setImages((items) => items.filter((item) => imageIds.current.has(item.id)));
    setFiles([...filePaths.current]);
  };

  return { images, files, error, addImages, addFiles, removeImage, removeFile, removeSent };
}

const attachmentButton = "flex items-center rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-2 hover:border-[var(--mana-accent)] disabled:opacity-50";

export function ChatAttachmentPicker({ onImages, onFiles, disabled }: {
  onImages: (files: File[]) => void;
  onFiles: (paths: string[]) => void;
  disabled: boolean;
}) {
  const [pickerOpening, setPickerOpening] = useState(false);
  const [pickerError, setPickerError] = useState("");

  const pickFiles = async () => {
    setPickerOpening(true);
    setPickerError("");
    try {
      const paths = await open({
        multiple: true,
        directory: false,
        filters: [
          { name: "Supported documents, text, and audio", extensions: fileExtensions },
          { name: "Audio", extensions: audioExtensions },
        ],
      });
      if (paths) onFiles(Array.isArray(paths) ? paths : [paths]);
    } catch {
      setPickerError("Could not open the file picker.");
    } finally {
      setPickerOpening(false);
    }
  };

  return (
    <div className="relative flex gap-1">
      <button type="button" className={attachmentButton} onClick={() => void pickFiles()}
        aria-label="Attach documents or audio" title={`Attach up to ${MAX_REPLY_FILES} documents or audio files`} disabled={disabled || pickerOpening}
      >
        <Paperclip className="w-4 h-4" />
      </button>
      <label className={`${attachmentButton} ${disabled ? "opacity-50" : "cursor-pointer focus-within:border-[var(--mana-accent)]"}`}
        title={`Attach up to ${MAX_REPLY_IMAGES} images`}
      >
        <ImagePlus className="w-4 h-4" />
        <input
          type="file"
          multiple
          accept="image/*"
          className="sr-only"
          aria-label="Attach images"
          disabled={disabled}
          onChange={(event) => {
            onImages(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          }}
        />
      </label>
      {pickerError && <p role="alert" className="absolute bottom-full w-48 bg-[var(--mana-panel)] text-[var(--mana-warn)]">{pickerError}</p>}
    </div>
  );
}

export function ChatAttachmentStrip({ images, files, onRemoveImage, onRemoveFile, disabled }: {
  images: DraftImage[];
  files: string[];
  onRemoveImage: (id: number) => void;
  onRemoveFile: (path: string) => void;
  disabled: boolean;
}) {
  if (images.length === 0 && files.length === 0) return null;
  const chip = "flex max-w-[250px] items-center gap-2 rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-1.5";
  const remover = "shrink-0 rounded p-1 hover:text-red-400 focus-visible:outline focus-visible:outline-[var(--mana-accent)] disabled:opacity-50";
  return (
    <ul aria-label="Draft attachments" className="mb-2 flex max-h-32 flex-wrap gap-2 overflow-y-auto text-[11px]">
      {images.map((image) => (
        <li key={image.id} className={chip}>
          {image.dataUrl ? <img src={image.dataUrl} alt="" className="h-8 w-8 shrink-0 rounded object-cover" /> : <ImagePlus className="w-4 h-4" />}
          <span className="truncate" title={image.name}>{image.name}{image.dataUrl ? "" : " · Preparing…"}</span>
          <button type="button" className={remover} aria-label={`Remove image ${image.name}`}
            disabled={disabled} onClick={() => onRemoveImage(image.id)}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </li>
      ))}
      {files.map((path) => {
        const name = nameOf(path);
        const audio = isAudioAttachment(path);
        const Icon = audio ? FileAudio : FileText;
        return (
          <li key={path} className={chip}>
            <Icon className="w-4 h-4 shrink-0" />
            <div className="min-w-0">
              <div className="truncate" title={path}>{name}</div>
              {audio && <div className="text-[var(--mana-muted)]" title="Up to 2 minutes and 16 MB per file">
                Transcribe locally
              </div>}
            </div>
            <button type="button" className={remover} aria-label={`Remove ${audio ? "audio" : "document"} ${name}`}
              disabled={disabled} onClick={() => onRemoveFile(path)}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
