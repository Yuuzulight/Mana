// Builds the Tauri updater's latest.json from a v2 release's signed bundles.
// usage: node scripts/make-updater-manifest.mjs <artifacts dir> <tag> > latest.json
// Each update bundle (NSIS setup .exe, macOS .app.tar.gz, .AppImage) sits
// next to its .sig; the platform comes from the bundle type and the path
// (artifact folders are named after the Rust target).
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "https://github.com/Yuuzulight/Mana";

function platformOf(sigPath) {
  const arch = /aarch64|arm64/i.test(sigPath) ? "aarch64" : "x86_64";
  if (/-setup\.exe\.sig$/i.test(sigPath)) return `windows-${arch}`;
  if (/\.app\.tar\.gz\.sig$/i.test(sigPath)) return `darwin-${arch}`;
  if (/\.AppImage\.sig$/i.test(sigPath)) return `linux-${arch}`;
  return null; // .msi.sig etc.: one bundle per platform is enough
}

export function buildManifest(sigPaths, tag, readSig) {
  const platforms = {};
  for (const sigPath of sigPaths) {
    const platform = platformOf(sigPath);
    if (!platform) continue;
    if (platforms[platform]) throw new Error(`two update bundles for ${platform}: ${sigPath}`);
    const asset = basename(sigPath).slice(0, -".sig".length);
    platforms[platform] = {
      signature: readSig(sigPath).trim(),
      url: `${REPO}/releases/download/${tag}/${asset}`,
    };
  }
  if (!Object.keys(platforms).length) throw new Error("no signed update bundles found");
  return {
    version: tag.replace(/^v/, ""),
    notes: `Mana ${tag}`,
    pub_date: new Date().toISOString(),
    platforms,
  };
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, tag] = process.argv.slice(2);
  if (!dir || !tag) {
    console.error("usage: make-updater-manifest.mjs <artifacts dir> <tag>");
    process.exit(2);
  }
  const sigs = walk(dir).filter((p) => p.endsWith(".sig"));
  const manifest = buildManifest(sigs, tag, (p) => readFileSync(p, "utf8"));
  process.stdout.write(JSON.stringify(manifest, null, 2) + "\n");
}
