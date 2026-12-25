const path = require("node:path");

// Parse only the edited buffer. Never load project config, plugins or the
// edited module. Coordinates are one-based UTF-16, like the editor.
function diagnose(file, source) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".json") {
    try { JSON.parse(source); return null; }
    catch (error) {
      const { visit, printParseErrorCode } = require("jsonc-parser");
      let first;
      visit(source, {
        onError(code, offset, length, line, column) {
          first ||= { file, line: line + 1, column: column + 1, message: printParseErrorCode(code) };
        },
      }, { disallowComments: true, allowTrailingComma: false });
      // JSON.parse remains authoritative even if the tolerant visitor
      // accepts an extension (for instance, a leading BOM).
      return first || { file, line: 1, column: 1, message: error.message };
    }
  }
  if (!/^\.(?:[cm]?[jt]s|[jt]sx)$/.test(ext)) return null;
  const plugins = [];
  if (ext.includes("ts")) plugins.push(["typescript", { dts: /\.d\.[cm]?ts$/i.test(file) }]);
  if (ext.endsWith("x")) plugins.push("jsx");
  try {
    require("@babel/parser").parse(source, {
      sourceType: /^\.m[jt]s$/.test(ext) ? "module" : ext === ".cjs" ? "commonjs" : "unambiguous",
      plugins,
    });
    return null;
  } catch (e) {
    if (!e.loc) throw e;
    return { file, line: e.loc.line, column: e.loc.column + 1, message: e.message.replace(/ \(\d+:\d+\)$/, "") };
  }
}

function describe({ file, line, column, message }) {
  return file + ":" + line + ":" + column + ": " + message;
}

module.exports = { diagnose, describe };
