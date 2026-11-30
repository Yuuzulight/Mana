// Downloads Live2D's official free "Hiyori" sample model into
// windows-native-launcher/assets/avatar/model/ (moved here from the retired
// Electron launcher, #479).
//
// This is Live2D Original Character sample data (Free Material License
// Agreement) and, like Cubism Core, must not be committed to the repo or
// redistributed by Mana -- every checkout that wants a default avatar fetches
// it once, directly from Live2D's own CDN, the same way the "Download"
// button on https://www.live2d.com/en/learn/sample/momose-hiyori/ does
// (see https://cubism.live2d.com/sample-data/js/download.js). Skips
// entirely if a model is already present, so it never clobbers a model you
// dropped in yourself.
//
// Run: node windows-native-launcher/scripts/fetch-sample-avatar.js
const fs = require("fs");
const https = require("https");
const path = require("path");
const { execFileSync } = require("child_process");

const ZIP_URL = "https://cubism.live2d.com/sample-data/bin/hiyori/hiyori_en.zip";
const AVATAR_DIR = path.join(__dirname, "..", "assets", "avatar");
const MODEL_DIR = path.join(AVATAR_DIR, "model");
const TMP_ZIP = path.join(MODEL_DIR, "_hiyori_download.zip");
// Live2D's zip ships both hiyori_free and hiyori_pro. Pro is the full rig
// (70 parameters vs 29, more physics and motions), so it's the one the
// launcher should find; hiyori_free moves beside it to test-models/ (the
// launcher's tests use it as a fixture) where the launcher doesn't look.
const TEST_MODELS_DIR = path.join(AVATAR_DIR, "test-models");

// First .model3.json anywhere under rootDir (ordinal order), like
// CubismModelLocator, or null.
function findModelJson(rootDir) {
  if (!fs.existsSync(rootDir)) return null;
  const matches = [];
  const pending = [rootDir];
  while (pending.length) {
    const dir = pending.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.name.toLowerCase().endsWith(".model3.json")) matches.push(full);
    }
  }
  return matches.sort()[0] || null;
}

if (findModelJson(MODEL_DIR)) {
  console.log(`A Live2D model is already present under ${MODEL_DIR}; skipping sample download.`);
  process.exit(0);
}

fs.mkdirSync(MODEL_DIR, { recursive: true });
console.log(`Downloading Live2D sample model (Hiyori) from ${ZIP_URL}`);

https
  .get(ZIP_URL, (response) => {
    if (response.statusCode !== 200) {
      console.error(`Download failed with status ${response.statusCode}`);
      process.exit(1);
    }
    const file = fs.createWriteStream(TMP_ZIP);
    response.pipe(file);
    file.on("finish", () => {
      file.close(() => {
        try {
          execFileSync("powershell.exe", [
            "-NoProfile",
            "-Command",
            `Expand-Archive -LiteralPath '${TMP_ZIP}' -DestinationPath '${MODEL_DIR}' -Force`,
          ]);
        } finally {
          fs.rmSync(TMP_ZIP, { force: true });
        }
        const free = path.join(MODEL_DIR, "hiyori_free");
        if (fs.existsSync(path.join(MODEL_DIR, "hiyori_pro")) && fs.existsSync(free)) {
          fs.mkdirSync(TEST_MODELS_DIR, { recursive: true });
          fs.rmSync(path.join(TEST_MODELS_DIR, "hiyori_free"), { recursive: true, force: true });
          fs.renameSync(free, path.join(TEST_MODELS_DIR, "hiyori_free"));
        }
        if (findModelJson(MODEL_DIR)) {
          console.log(`Sample avatar ready under ${MODEL_DIR}`);
        } else {
          console.error("Extracted the download but couldn't find a .model3.json -- check the zip contents.");
          process.exit(1);
        }
      });
    });
  })
  .on("error", (error) => {
    console.error(`Download failed: ${error.message}`);
    process.exit(1);
  });
