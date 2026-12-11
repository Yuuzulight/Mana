const assert = require("node:assert/strict");
const test = require("node:test");

const { documentExtensions, utf8TextExtensions } = require("../attachment-formats.json");
const { extractDocument } = require("../document-extract");

test("the additional attachment formats are returned as unchanged UTF-8 text", async () => {
  const samples = {
    json: '{"message":"こんにちは"}\n',
    jsonl: '{"state":"ready"}\n{"state":"done"}\n',
    tsv: "project\tstate\r\nMana\tready\r\n",
    yaml: "greeting: Mana\n",
    yml: "project: Mana\n",
    xml: '<note version="2">Mana</note>\n',
    log: "[INFO] Setup finished\n",
    html: "<!doctype html>\n<html><title>Mana</title></html>\n",
    htm: "<p>Mana</p>\n",
    css: ".mana { color: purple; }\n",
    js: 'throw new Error("Source files are only context");\n',
    jsx: "const heading = <h1>Mana</h1>;\n",
    ts: 'const greeting: string = "Mana";\n',
    tsx: 'const greeting: JSX.Element = <p>Mana</p>;\n',
    py: '    return "Mana"\n',
    rs: 'const GREETING: &str = "Mana";\n',
    cs: 'class Greeting { const string Name = "Mana"; }\n',
  };
  assert.deepEqual(new Set(utf8TextExtensions), new Set(Object.keys(samples)));
  assert.equal(
    new Set([...documentExtensions, ...utf8TextExtensions]).size,
    documentExtensions.length + utf8TextExtensions.length,
  );

  for (const [format, text] of Object.entries(samples)) {
    const filename = `example.${format.toUpperCase()}`;
    const buffer = Buffer.from(`\uFEFF${text}`);
    assert.deepEqual(await extractDocument(buffer, { filename }), {
      type: format,
      text,
      chars: text.length,
      fileName: filename,
      fileSize: buffer.length,
    });
  }
});

test("web sources stay inert and keep asset references and script tags as text", async () => {
  const html = [
    '<link rel="stylesheet" href="https://example.invalid/style.css">',
    '<img src="https://example.invalid/picture.png">',
    "<script>throw new Error('Attachment must not execute');</script>",
  ].join("\n");
  const css = '@import "https://example.invalid/style.css";\n.logo { background: url(icon.png); }';

  for (const [filename, content] of [["page.html", html], ["page.htm", html], ["page.css", css]]) {
    assert.equal((await extractDocument(Buffer.from(content), { filename })).text, content);
  }
});

test("text attachment extensions cannot disguise PDF or binary bytes", async () => {
  const invalidUtf8 = Buffer.from([0xc3, 0x28]);
  const hiddenBinary = Buffer.concat([Buffer.from("Text header\n".repeat(100)), Buffer.from([0])]);
  const renamedArchive = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00]);
  const renamedPdf = Buffer.from("\uFEFF%PDF-1.7\n1 0 obj\nendobj\n");

  await assert.rejects(extractDocument(invalidUtf8, { filename: "example.json" }), /valid UTF-8/i);
  await assert.rejects(extractDocument(hiddenBinary, { filename: "example.log" }), /non-text data/i);
  await assert.rejects(extractDocument(renamedArchive, { filename: "example.css" }), /non-text data/i);
  await assert.rejects(extractDocument(renamedPdf, { filename: "example.html" }), /different file format/i);
});

test("legacy binary Word files stay unsupported and empty source files fail clearly", async () => {
  assert.ok(![...documentExtensions, ...utf8TextExtensions].includes("doc"));
  const legacyWordHeader = Buffer.from("d0cf11e0a1b11ae1", "hex");
  await assert.rejects(extractDocument(legacyWordHeader, { filename: "example.doc" }), /unsupported document type/i);
  await assert.rejects(extractDocument(Buffer.from(" \t\r\n "), { filename: "example.py" }), /file is empty/i);
});
