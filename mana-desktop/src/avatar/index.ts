import { Live2DAvatarBackend } from "./live2dAdapter";
import { PngTuberAvatarBackend } from "./pngAdapter";
import { ManaPuppet2DBackend } from "./puppet2d";
import type { AvatarFormat, ManaAvatarBackend } from "./types";

export * from "./types";
export * from "./softParts";
export * from "./touchReactions";
export { ManaPuppet2DBackend, defaultManaPuppetDef, buildLatticeMesh } from "./puppet2d";
export { Live2DAvatarBackend } from "./live2dAdapter";
export { PngTuberAvatarBackend } from "./pngAdapter";

export function createAvatarBackend(
  format: AvatarFormat,
  options?: { webCoreUrl?: string | null }
): ManaAvatarBackend {
  if (format === "live2d" && options?.webCoreUrl) {
    return new Live2DAvatarBackend(options.webCoreUrl);
  }
  if (format === "png") {
    return new PngTuberAvatarBackend();
  }
  return new ManaPuppet2DBackend();
}
