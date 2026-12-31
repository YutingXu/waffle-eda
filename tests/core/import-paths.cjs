"use strict";
// Worker importScripts/require paths must be app-rooted ("../../<app path>") and resolve to files under app/.
const {assert, eq, inventoryFrom} = require("../support/kernel-test.cjs"), fs = require("node:fs"), path = require("node:path");
const app = path.join(__dirname, "../../app"), known = new Set(inventoryFrom().values()), generated = /^(?:translator-worker-modules|translator-table|engine-(?:core|mvp|simd128))\.js$/;
const sources = [...known].filter(f => f.endsWith(".js") && !/\.min\.|(?:^|\/)(?:vendor|pdfjs)\/|worker-source\.js$/.test(f)).sort();
const resolve = (folder, name) => {
  const out = folder ? folder.split("/") : [];
  for (const p of name.split("/")) { if (p === "..") { if (!out.length) return null; out.pop(); } else if (p && p !== ".") out.push(p); }
  return out.join("/");
};
const problems = []; let calls = 0;
for (const file of sources) {
  const text = String(fs.readFileSync(path.join(app, file), "utf8"));
  if (!text.includes("importScripts") && !text.includes("require")) continue;
  const folder = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "", depth = folder ? folder.split("/").length : 0;
  text.split("\n").forEach((line, index) => {
    const where = file + ":" + (index + 1);
    if (/\b(?:importScripts|require(?:\.resolve)?)\s*\(/.test(line) && /["'`]\.\.\/["'`]\s*\+/.test(line)) problems.push(where + ' joins a path onto "../"; app paths join onto "../../"');
    for (const call of line.matchAll(/\bimportScripts\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g))
      for (const [, , name] of call[1].matchAll(/(["'])((?:\.\.?\/)[^"']*)\1/g)) {
        calls++;
        if (!/-worker\.js$/.test(file)) {
          if (depth !== 2) problems.push(where + " calls importScripts outside a two-level folder");
          else if (!name.startsWith("../../")) problems.push(where + " imports " + name + "; write ../../<path>");
        }
        if (!name.endsWith(".js")) continue;
        const target = resolve(folder, name);
        if (target == null || !(known.has(target) || generated.test(target))) problems.push(where + " missing " + name);
      }
  });
}
assert.ok(calls > 60, "worker imports: " + calls); eq(problems, []); console.log("import paths: " + calls + " worker imports ok");
