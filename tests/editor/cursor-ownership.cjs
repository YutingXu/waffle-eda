"use strict";
// Canvas cursor ownership (#361): editor.js applyCanvasCursor is the only writer of a workspace canvas cursor;
// every other module takes a slot through host.setCursor / host.clearCursor. The behaviour is tested through
// the real host in tests/editor/browser-cursor-ownership.js.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const app = path.resolve(__dirname, "../../app");
// The library editors draw on their own canvases; pdf.js (and the worker bundle built from it) on its own pages.
const OWN_CANVAS = new Set(["packages/library/symbol-editor.js", "packages/library/footprint-editor.js", "datasheet-worker-source.js"]);
const writes = /\.style\.cursor\b|setProperty\(\s*["']cursor["']/g;
const found = {};
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name), rel = path.relative(app, full).split(path.sep).join("/");
    if (entry.isDirectory()) { if (entry.name !== "pdfjs" && entry.name !== "vendor") walk(full); continue; }
    if (!/\.(c|m)?js$/.test(entry.name) || OWN_CANVAS.has(rel)) continue;
    const n = (fs.readFileSync(full, "utf8").match(writes) || []).length;
    if (n) found[rel] = n;
  }
})(app);
// applyCanvasCursor compares, then writes: two references.
assert.deepEqual(found, {"shell/workbench/editor.js": 2}, "only editor.js applyCanvasCursor writes a canvas cursor; route others through host.setCursor/clearCursor");
console.log("PASS canvas cursor single owner across app/ (#361)");
