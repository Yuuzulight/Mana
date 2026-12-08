import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FileText, ImagePlus, Paperclip, X } from "lucide-react";
import formats from "../../../plugins/document-reader/attachment-formats.json";
import { MAX_REPLY_IMAGES } from "../api/backendClient";
import { encodeChatImage } from "../utils/chatAttachmentImage";

const MAX_DOCUMENTS = 4;
const documentExtensions = [...formats.documentExtensions, ...formats.utf8TextExtensions];
const documentExtensionSet = new Set(documentExtensions);
const nameOf = (path: string) => path.split(/[/\\]/).pop() || path;

interface DraftImage {
  id: number;
  name: string;
  dataUrl?: string;
}

export function useChatAttachments() {
  const [images, setImages] = useState<DraftImage[]>([]);
  const [documents, setDocuments] = useState<string[]>([]);
  const [error, setError] = useState("");
  const imageQueue = useRef(Promise.resolve());
  const imageIds = useRef(new Set<number>());
  const nextImageId = useRef(0);
  const documentPaths = useRef(new Set<string>());

  const removeImage = (id: number) => {
    imageIds.current.delete(id);
    setImages((items) => items.filter((item) => item.id !== id));
  };

  const removeDocument = (path: string) => {
    documentPaths.current.delete(path);
    setDocuments([...documentPaths.current]);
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

  const addDocuments = (paths: string[]) => {
    const candidates = paths.filter((path) => documentExtensionSet.has(/\.([^.]+)$/.exec(nameOf(path).toLowerCase())?.[1] ?? ""));
    const newPaths = [...new Set(candidates)].filter((path) => !documentPaths.current.has(path));
    const remaining = MAX_DOCUMENTS - documentPaths.current.size;
    setError(newPaths.length > remaining ? `You can attach up to ${MAX_DOCUMENTS} documents per message.`
      : candidates.length !== paths.length ? "Some files were skipped because their format is unsupported." : "");
    for (const path of newPaths.slice(0, remaining)) documentPaths.current.add(path);
    setDocuments([...documentPaths.current]);
  };

  const removeSent = (sentImages: DraftImage[], sentDocuments: string[]) => {
    for (const image of sentImages) imageIds.current.delete(image.id);
    for (const path of sentDocuments) documentPaths.current.delete(path);
    setImages((items) => items.filter((item) => imageIds.current.has(item.id)));
    setDocuments([...documentPaths.current]);
  };

  return { images, documents, error, addImages, addDocuments, removeImage, removeDocument, removeSent };
}

const attachmentButton = "flex items-center rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-2 hover:border-[var(--mana-accent)] disabled:opacity-50";

export function ChatAttachmentPicker({ onImages, onDocuments, disabled }: {
  onImages: (files: File[]) => void;
  onDocuments: (paths: string[]) => void;
  disabled: boolean;
}) {
  const [pickerOpening, setPickerOpening] = useState(false);
  const [pickerError, setPickerError] = useState("");

  const pickDocuments = async () => {
    setPickerOpening(true);
    setPickerError("");
    try {
      const paths = await open({
        multiple: true,
        directory: false,
        filters: [{ name: "Supported documents and text", extensions: documentExtensions }],
      });
      if (paths) onDocuments(Array.isArray(paths) ? paths : [paths]);
    } catch {
      setPickerError("Could not open the document picker.");
    } finally {
      setPickerOpening(false);
    }
  };

  return (
    <div className="relative flex gap-1">
      <button type="button" className={attachmentButton} onClick={() => void pickDocuments()}
        aria-label="Attach documents" title="Attach documents" disabled={disabled || pickerOpening}
      >
        <Paperclip className="w-4 h-4" />
      </button>
      <label className={`${attachmentButton} ${disabled ? "opacity-50" : "cursor-pointer focus-within:border-[var(--mana-accent)]"}`}
        title="Attach images"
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

export function ChatAttachmentStrip({ images, documents, onRemoveImage, onRemoveDocument, disabled }: {
  images: DraftImage[];
  documents: string[];
  onRemoveImage: (id: number) => void;
  onRemoveDocument: (path: string) => void;
  disabled: boolean;
}) {
  if (images.length === 0 && documents.length === 0) return null;
  const chip = "flex max-w-[250px] items-center gap-2 rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel2)] p-1.5";
  const remover = "shrink-0 rounded p-1 hover:text-red-400 focus-visible:outline focus-visible:outline-[var(--mana-accent)] disabled:opacity-50";
  return (
    <ul aria-label="Draft attachments" className="mb-2 flex flex-wrap gap-2 text-[11px]">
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
      {documents.map((path) => {
        const name = nameOf(path);
        return (
          <li key={path} className={chip}>
            <FileText className="w-4 h-4 shrink-0" />
            <span className="truncate" title={path}>{name}</span>
            <button type="button" className={remover} aria-label={`Remove document ${name}`}
              disabled={disabled} onClick={() => onRemoveDocument(path)}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
