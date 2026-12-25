"use strict";

const path = require("node:path");
const fs = require("node:fs");

// Yuuzulight/Elysia c5d2fc96 include/elysia.h. Keep the allocation itself
// intact until Rust resets it, even when converting a row throws.
function loadNative(binary, directory, device, enabled) {
  const name = { win32: "elysia_ffi.dll", darwin: "libelysia_ffi.dylib",
    linux: "libelysia_ffi.so" }[process.platform];
  if (!enabled || !name || !fs.existsSync(binary)) return null;
  const file = path.join(path.dirname(binary), name);
  if (!fs.existsSync(file)) return null;
  let ffi, api, layout;
  try {
    ffi = require("koffi");
    const lib = ffi.load(file);
    layout = ffi.struct({ data: "void *", len: "size_t" });
    api = {};
    for (const [op, args] of Object.entries({
      open: "const char *, uint64_t, _Out_ void **",
      close: "void *",
      get: "void *, uint64_t, void *",
      put: "void *, uint64_t, uint64_t",
      delete: "void *, uint64_t",
      scan: "void *, uint64_t, uint64_t, void *",
      buffer_free: "void *",
    })) api[op] = lib.func("int32_t elysia_" + op + "(" + args + ")");
  } catch {
    return null;
  }

  // Scope the lock to one operation just like the CLI. Never retry an
  // operation via CLI after dispatch (a failed write may have committed).
  return function execute(op, args) {
    const check = status => {
      if (status !== 0) throw new Error("Elysia " + op + " failed (FFI " + status + ")");
    };
    const [first, last] = args.map(BigInt);
    const slot = [null];
    try {
      check(api.open(directory, BigInt(device), slot));
      const db = slot[0];
      if (op === "put") return check(api.put(db, first, last));
      if (op === "del") return check(api.delete(db, first));
      if (op === "get") {
        const value = new BigUint64Array(1);
        const status = api.get(db, first, value);
        if (status === 1) return null;
        check(status);
        return value[0];
      }
      if (op !== "scan") throw new Error("Unknown Elysia operation");
      const out = Buffer.alloc(ffi.sizeof(layout));
      try {
        check(api.scan(db, first, last, out));
        const { data, len } = ffi.decode(out, layout);
        const rows = [];
        let bytes = 0;
        for (let i = 0; i < len; i++) {
          const k = BigInt(ffi.decode(data, i * 16, "uint64_t"));
          const v = BigInt(ffi.decode(data, i * 16 + 8, "uint64_t"));
          bytes += String(k).length + String(v).length + 2;
          if (bytes > 10 * 1024 * 1024) throw new Error("Elysia scan failed (ERR_CHILD_PROCESS_STDIO_MAXBUFFER)");
          rows.push([k, v]);
        }
        return rows;
      } finally {
        check(api.buffer_free(out));
      }
    } finally {
      if (slot[0] != null) check(api.close(slot[0]));
    }
  };
}

module.exports = { loadNative };
