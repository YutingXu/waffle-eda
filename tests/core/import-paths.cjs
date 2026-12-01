"use strict";
// Script paths written in app code resolve in three ways: importScripts() against the folder of
// the worker entry that is running, require() against the file that contains the call, and the
// embedded worker shims against either. A path rooted at the app folder ("../../<app path>")
// means the same file under all three from any two-level folder, so a module that another
// folder's worker can load must write its imports that way. A worker entry may also name files
// relative to itself. Runs under Node and under JavaScriptCore (scripts/test-jsc.sh import-paths).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {inventoryFrom} = require("../support/app-source-paths.cjs");

const app = path.join(__dirname, "../../app");
const known = new Set(inventoryFrom().values());
// The bundled worker sources at the app root repeat these modules as strings.
const sources = [...known].filter(f => f.endsWith(".js") && !/\.min\.|(?:^|\/)(?:vendor|pdfjs)\/|worker-source\.js$/.test(f)).sort();
// Generated at the app root by scripts/prepare-assets.py; a clean checkout may not have them yet.
const generated = /^(?:translator-worker-modules|translator-table|engine-(?:core|mvp|simd128))\.js$/;
const entry = f => /-worker\.js$/.test(f);
const resolve = (folder, name) => {
  const out = folder ? folder.split("/") : [];
  for (const part of name.split("/")) {
    if (part === "..") { if (!out.length) return null; out.pop(); }
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
};

const problems = [];
let calls = 0;
for (const file of sources) {
  const text = String(fs.readFileSync(path.join(app, file), "utf8"));
  if (!text.includes("importScripts") && !text.includes("require")) continue;
  const folder = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
  const depth = folder ? folder.split("/").length : 0;
  text.split("\n").forEach((line, index) => {
    const where = file + ":" + (index + 1);
    // One folder up is not the app folder any more: a joined path must climb to it.
    if (/\b(?:importScripts|require(?:\.resolve)?)\s*\(/.test(line) && /["'`]\.\.\/["'`]\s*\+/.test(line))
      problems.push(where + " joins a path onto \"../\"; app paths join onto \"../../\"");
    for (const call of line.matchAll(/\bimportScripts\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
      for (const literal of call[1].matchAll(/(["'])((?:\.\.?\/)[^"']*)\1/g)) {
        const name = literal[2];
        calls++;
        if (!entry(file)) {
          if (depth !== 2) problems.push(where + " calls importScripts outside a two-level folder");
          else if (!name.startsWith("../../")) problems.push(where + " imports " + name + "; write it from the app folder as ../../<path>");
        }
        if (!name.endsWith(".js")) continue; // a prefix joined to a computed path
        const target = resolve(folder, name);
        if (target == null || !(known.has(target) || generated.test(target)))
          problems.push(where + " imports " + name + ", which is not a file under app/");
      }
    }
  });
}
assert.ok(calls > 60, "the scan found the worker imports (" + calls + ")");
assert.deepEqual(problems, []);
console.log("import paths: " + calls + " worker imports are app-rooted and present");
