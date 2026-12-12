interface PreviewBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PreviewPoint {
  x: number;
  y: number;
}

export function arcanaImageSource(base64: string | undefined): string | null {
  if (base64?.startsWith("iVBORw0KGgo")) return `data:image/png;base64,${base64}`;
  if (base64?.startsWith("/9j/")) return `data:image/jpeg;base64,${base64}`;
  return null;
}

// The preview centers the bitmap using object-fit: contain.
export function containedPreview(box: PreviewBounds, width: number, height: number): PreviewBounds | null {
  if (box.width <= 0 || box.height <= 0 || width <= 0 || height <= 0) return null;
  const scale = Math.min(box.width / width, box.height / height);
  const fittedWidth = width * scale;
  const fittedHeight = height * scale;
  return {
    left: box.left + (box.width - fittedWidth) / 2,
    top: box.top + (box.height - fittedHeight) / 2,
    width: fittedWidth,
    height: fittedHeight,
  };
}

export function toPreviewPoint(box: PreviewBounds, clientX: number, clientY: number, clamp = false): PreviewPoint | null {
  const x = (clientX - box.left) / box.width;
  const y = (clientY - box.top) / box.height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
  return { x: Math.max(0, Math.min(x, 1)), y: Math.max(0, Math.min(y, 1)) };
}

export function previewCropPixels(start: PreviewPoint, end: PreviewPoint, width: number, height: number) {
  // Round toward the selection so we never include a pixel outside the region.
  const x = Math.ceil(Math.min(start.x, end.x) * width);
  const y = Math.ceil(Math.min(start.y, end.y) * height);
  return {
    x,
    y,
    width: Math.floor(Math.max(start.x, end.x) * width) - x,
    height: Math.floor(Math.max(start.y, end.y) * height) - y,
  };
}

export async function cropArcanaPreview(image: HTMLImageElement, start: PreviewPoint, end: PreviewPoint): Promise<File> {
  const rect = previewCropPixels(start, end, image.naturalWidth, image.naturalHeight);
  if (rect.width < 2 || rect.height < 2) throw new Error("Drag over a larger area to capture it.");
  const canvas = document.createElement("canvas");
  // Bound the output to the size accepted by chat image encoding.
  const scale = Math.min(1, 1280 / Math.max(rect.width, rect.height));
  canvas.width = Math.max(1, Math.round(rect.width * scale));
  canvas.height = Math.max(1, Math.round(rect.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare the Arcana selection.");
  context.drawImage(image, rect.x, rect.y, rect.width, rect.height, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(new File([blob], "Arcana selection.png", { type: "image/png" }));
      else reject(new Error("Could not encode the Arcana selection."));
    }, "image/png");
  });
}
