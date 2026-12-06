import assert from "node:assert/strict";
import test from "node:test";
import { buildManifest } from "./make-updater-manifest.mjs";

const sig = (p) => `sig-of:${p}\n`;

test("maps each platform's update bundle to its release asset", () => {
  const m = buildManifest(
    [
      "dist/mana-v2-x86_64-pc-windows-msvc/Mana_2.0.0-rc.2_x64-setup.exe.sig",
      "dist/mana-v2-x86_64-pc-windows-msvc/Mana_2.0.0-rc.2_x64_en-US.msi.sig",
      "dist/mana-v2-aarch64-apple-darwin/Mana.app.tar.gz.sig",
      "dist/mana-v2-x86_64-unknown-linux-gnu/Mana_2.0.0-rc.2_amd64.AppImage.sig",
    ],
    "v2.0.0-rc.2",
    sig,
  );
  assert.equal(m.version, "2.0.0-rc.2");
  assert.deepEqual(Object.keys(m.platforms).sort(), ["darwin-aarch64", "linux-x86_64", "windows-x86_64"]);
  assert.deepEqual(m.platforms["windows-x86_64"], {
    signature: "sig-of:dist/mana-v2-x86_64-pc-windows-msvc/Mana_2.0.0-rc.2_x64-setup.exe.sig",
    url: "https://github.com/Yuuzulight/Mana/releases/download/v2.0.0-rc.2/Mana_2.0.0-rc.2_x64-setup.exe",
  });
  assert.equal(
    m.platforms["darwin-aarch64"].url,
    "https://github.com/Yuuzulight/Mana/releases/download/v2.0.0-rc.2/Mana.app.tar.gz",
  );
});

test("refuses an empty or ambiguous set", () => {
  assert.throws(() => buildManifest(["a/Mana_x64_en-US.msi.sig"], "v2.0.0", sig), /no signed update bundles/);
  assert.throws(
    () => buildManifest(["a/Mana_1_x64-setup.exe.sig", "b/Mana_2_x64-setup.exe.sig"], "v2.0.0", sig),
    /two update bundles for windows-x86_64/,
  );
});
