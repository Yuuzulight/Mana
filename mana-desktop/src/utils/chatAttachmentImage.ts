const MAX_IMAGE_SIDE = 1280;
const MAX_IMAGE_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_LENGTH = 3_500_000;
const IMAGE_MIME_TYPES = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp",
  "image/x-ms-bmp", "image/avif", "image/x-icon", "image/vnd.microsoft.icon"
]);

export function clipboardImageFiles(clipboard: DataTransfer): File[] {
  if (clipboard.getData("text/plain").length > 0) return [];
  const items = Array.from(clipboard.items ?? []);
  const files = items.flatMap((item) => {
    if (item.kind !== "file" || !item.type.startsWith("image/")) return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
  return files.length ? files : Array.from(clipboard.files ?? []).filter((file) => file.type.startsWith("image/"));
}

export async function encodeChatImage(file: File): Promise<string> {
  if (!IMAGE_MIME_TYPES.has(file.type)) throw new Error("Choose a supported image, such as PNG, JPG, or WebP.");
  if (file.size > MAX_IMAGE_FILE_BYTES) throw new Error("Images must be 20 MB or smaller.");

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare the image.");

    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    if (!dataUrl.startsWith("data:image/jpeg;base64,") || dataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
      throw new Error("This image is too large to send. Try a smaller image.");
    }
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}
