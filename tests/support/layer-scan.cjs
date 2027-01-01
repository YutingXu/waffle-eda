"use strict";
// Shared layer-direction scanner for tests/core/layer-direction.cjs (app/shared, app/kernel)
// and tests/core/shell-direction.cjs (app/shell -> app/packages and app-root package references).
// Runs under Node and under JavaScriptCore.
const {appScripts, scan, GLOBAL} = require("./app-scripts.cjs");

const LAYERS = ["shared", "kernel", "shell", "packages"];
const layerOf = file => LAYERS.indexOf(file.split("/")[0]); // -1: a script outside the four layers (app root, extensions, locales)
const PATH = /^(?:\.{0,2}\/)*(?:app\/)?((?:shared|kernel|shell|packages)\/[\w./?=-]*)$/;

// The globals a parsed script defines: G.WaffleX = …, var WaffleX, function WaffleX, function* WaffleX. A const is the script's own.
const defines = tok => tok.filter((t, k) => t.t === "id" && GLOBAL.test(t.v) &&
  (tok[k - 1]?.v === "." && ["=", "??=", "||="].includes(tok[k + 1]?.v) ||
    ["var", "function"].includes(tok[k - 1]?.v) ||
    tok[k - 1]?.v === "*" && tok[k - 2]?.v === "function")).map(t => t.v);

// Global -> the first layer that defines it, and the globals defined in an enforced layer and also in a later layer.
function homesOf(definitions, enforced = ["shared", "kernel"]) {
  const layers = new Map(), homes = new Map(), twice = new Set();
  for (const [name, layer] of definitions) {
    let set = layers.get(name);
    if (!set) layers.set(name, set = new Set());
    set.add(layer);
  }
  for (const [name, set] of layers) {
    const sorted = [...set].sort((a, b) => a - b);
    homes.set(name, sorted[0]);
    if (sorted.length > 1 && sorted.slice(0, -1).some(l => enforced.includes(LAYERS[l]))) twice.add(name);
  }
  return {homes, twice};
}

// The uses of later layers in one parsed script: target -> its lines.
function upward(tok, layer, homes) {
  const uses = new Map();
  for (const {t, v, line} of tok) {
    const file = t === "str" ? PATH.exec(v)?.[1] : null;
    if (file ? layerOf(file) > layer : (t === "id" || t === "str") && homes.get(v) > layer) uses.set(file || v, [...uses.get(file || v) || [], line]);
  }
  return uses;
}

// Cached token stream per app file so ratchet runs parse app/ once across layer-direction and shell-direction.
let tokenCache = null;
function tokensOf(file) {
  if (!tokenCache) {
    const {source, memo} = appScripts();
    tokenCache = memo(f => scan(source(f)));
  }
  return tokenCache(file);
}

module.exports = {LAYERS, layerOf, PATH, defines, homesOf, upward, tokensOf};
