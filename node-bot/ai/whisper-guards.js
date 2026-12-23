const fs = require("node:fs/promises");
const { BASE_WHISPER_PROMPT, AUTO_WHISPER_PROMPT } = require("../whisper-prompt");

// Only bypass decoding when every PCM16 sample is within one quantization
// step of zero. A whole-clip RMS threshold could erase a short quiet command.
// Unknown, truncated or ambiguous WAVs stay on the normal decoder path.
function silentPcm16(wav) {
  if (wav.length < 44 || wav.toString("latin1", 0, 4) !== "RIFF" ||
      wav.toString("latin1", 8, 12) !== "WAVE" || wav.readUInt32LE(4) + 8 !== wav.length) return false;
  let alignment = 0;
  let data = false;
  let pos = 12;
  while (pos + 8 <= wav.length) {
    const id = wav.toString("latin1", pos, pos + 4);
    const size = wav.readUInt32LE(pos + 4);
    pos += 8;
    const end = pos + size;
    if (end > wav.length) return false;
    if (id === "fmt ") {
      if (alignment || size < 16 || wav.readUInt16LE(pos) !== 1 || wav.readUInt16LE(pos + 14) !== 16) return false;
      alignment = wav.readUInt16LE(pos + 12);
      if (!alignment || alignment !== wav.readUInt16LE(pos + 2) * 2 || !wav.readUInt32LE(pos + 4)) return false;
      if (wav.readUInt32LE(pos + 8) !== wav.readUInt32LE(pos + 4) * alignment) return false;
    } else if (id === "data") {
      if (!alignment || !size || size % alignment) return false;
      data = true;
      for (let i = pos; i < end; i += 2) {
        if (Math.abs(wav.readInt16LE(i)) > 1) return false;
      }
    }
    pos = end + (size & 1);
  }
  return data && pos === wav.length;
}

async function silentUpload(filePath) {
  // Bound the extra read for long dictation and imported recordings.
  const stat = await fs.stat(filePath);
  return stat.size <= 8 * 1024 * 1024 && silentPcm16(await fs.readFile(filePath));
}

function rejectPromptEcho(text, prompt) {
  const normalize = value => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  // Match only complete primers, longest first. Retain the original spelling
  // of speech outside the echo, including mixed-script commands.
  const base = [BASE_WHISPER_PROMPT, AUTO_WHISPER_PROMPT].find(p => prompt.startsWith(p));
  for (const seed of new Set([prompt, base])) {
    if (!seed) continue;
    const normalized = normalize(seed);
    if (normalized.length < 32) continue;
    if (normalize(text) === normalized) return "";
    const words = seed.match(/[\p{L}\p{N}]+/gu);
    if (!words) continue;
    const pattern = words.join("[^\\p{L}\\p{N}]+");
    const echo = new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])[.!?。！？]*`, "giu");
    text = text.replace(echo, "").trim();
  }
  return text;
}

module.exports = { silentPcm16, silentUpload, rejectPromptEcho };
