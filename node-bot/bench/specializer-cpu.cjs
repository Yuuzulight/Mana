"use strict";
// Trusted broker inside the same zero-capability job as the CLI. No shell,
// network inference, user-selected flags or general command execution.
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { requests } = require("./specializer-tiny");
const mode = process.argv[4];
const coding = ["coding", "probe", "probe-fixture"].includes(mode);
const order = coding ? JSON.parse(fs.readFileSync("order.json")) : null;
const exe = require("node:path").resolve("aether-cli.exe");
function hash(file) {
  const h = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const b = Buffer.alloc(256 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, b, 0, b.length, null))) h.update(b.subarray(0, n));
    return h.digest("hex");
  } finally { fs.closeSync(fd); }
}
const socket = require("node:net").connect(Number(process.argv[3]), "127.0.0.1");
socket.once("connect", () => process.exit(71));
socket.once("error", error => {
  if (!["EACCES", "ETIMEDOUT"].includes(error.code)) process.exit(72);
  for (const file of ["model.gguf", exe]) {
    try { fs.closeSync(fs.openSync(file, "r+")); process.exit(73); }
    catch (e) { if (!["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e; }
  }
  console.log(JSON.stringify({ pid: process.pid, denied: error.code, exe, model: hash("model.gguf"), image: hash(exe), writeDenied: true }));
  if (mode === "probe-files") {
    // Hash-only mode has no command handler and cannot spawn a model.
    process.stdin.once("data", () => process.exit(76));
    process.stdin.resume();
    return;
  }
  let index = 0;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { route, body } = JSON.parse(line);
    if (coding && order[index] !== createHash("sha256").update(body).digest("hex")) process.exit(74);
    const args = coding ? JSON.parse(body) : requests[index];
    index++;
    if (route !== "generate" || !args || JSON.stringify(args) !== body) process.exit(74);
    if (mode === "probe-fixture") {
      const output = { prompt_tokens: [151644, 882, 198, 22, 151645, 198, 151644, 77091, 198],
        generated_tokens: [22, 151645], generated_text: "7", device: "Aether CPU Reference Backend",
        vram_allocated_bytes: 0, moe_h2d_transfers: 0, mapped_model_bytes: 491400032 };
      if (process.argv[5] === "bad") output.generated_tokens.pop();
      const result = { pid: process.pid, code: 0, stderr: "", stdout: Buffer.from(JSON.stringify(output)).toString("base64") };
      return setTimeout(() => console.log(JSON.stringify(result)), 1500);
    }
    const names = ["out", "err"].map(label => label + index);
    const fds = names.map(name => fs.openSync(name, "wx"));
    const child = spawn(exe, args, { stdio: ["ignore", ...fds], timeout: coding ? 60000 : 5000, windowsHide: true });
    fds.forEach(fd => fs.closeSync(fd));
    child.once("close", code => {
      const [stdout, stderr] = names.map(name => {
        if (fs.statSync(name).size > (coding ? 32768 : 16384)) process.exit(75);
        return fs.readFileSync(name, "base64");
      });
      console.log(JSON.stringify({ pid: child.pid, code, stdout, stderr }));
    });
  });
});
