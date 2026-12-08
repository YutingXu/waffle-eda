"use strict";
// Sandboxed, MEMFS-only WebAssembly adapter for ngspice (docs/design/spice-models.md §8, §10).
// Security contract: lazy ngspice.wasm via api.assets.read, MEMFS only, strips FORBIDDEN_CARD/.control,
// fixed allowlist batch args, and clean fallback to built-in WaffleSpice when WASM is not bundled.
const Raw = require("./raw.js"), X = require("./export.js"), Vendor = require("./vendor.js");

const ASSET_NAME = "ngspice.wasm";
const {FORBIDDEN_CARD, CTRL_RE} = Vendor;
const unavail = msg => Object.assign(Error(msg), {code: "NGSPICE_WASM_UNAVAILABLE"});

function sanitizeDeck(text) {
  const {title, cards} = Vendor.joinCards(text, {skipTitle: true, checkTitleCtrl: true, checkCtrl: true});
  const head = title || "* Waffle SPICE test bench";
  const out = [head.startsWith("*") ? head : "* " + head], stripped = [];
  let inControl = false;
  for (const {text: tr} of cards) {
    if (/^\.control\b/i.test(tr)) { inControl = true; stripped.push(".control block"); continue; }
    if (/^\.endc\b/i.test(tr)) { inControl = false; continue; }
    if (inControl) continue;
    if (/^\.end\b/i.test(tr)) break;
    if (FORBIDDEN_CARD.test(tr)) { stripped.push(tr.split(/\s+/)[0]); continue; }
    out.push(tr);
  }
  return {lines: out, stripped};
}

function buildBatchDeck(text, analysis, options = {}) {
  const {lines, stripped} = sanitizeDeck(text), deck = lines.slice();
  if (!deck.some(l => /^\.(op|dc|ac|tran|noise)\b/i.test(l)) && analysis) {
    const card = String(X.analysisCard(analysis) || "").trim();
    if (!/^\.(op|dc|ac|tran|noise)\b/i.test(card) || /[\r\n$\\;`"']/.test(card) || CTRL_RE.test(card) || FORBIDDEN_CARD.test(card))
      throw Error("Invalid analysis card.");
    deck.push(card);
  }
  if (options.temp != null && !deck.some(l => /^\.temp\b/i.test(l))) {
    const t = Number(options.temp);
    if (!Number.isFinite(t)) throw Error("Invalid temperature setting.");
    deck.push(".temp " + t);
  }
  if (options.compat && ["ps", "lt", "hs", "ki"].includes(options.compat)) deck.push("* ngbehavior=" + options.compat);
  deck.push(".end");
  return {deck: deck.join("\n") + "\n", stripped};
}

function parseMeasures(stdout) {
  const out = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][\w.]*)\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\b/.exec(line);
    if (m && !/^(no\.|total|reference|temp|tnom|date|circuit|doing|binary|ascii|warning|error)$/i.test(m[1])) {
      const value = Number(m[2]);
      if (Number.isFinite(value)) out.push({name: m[1], value, ok: true});
    }
  }
  return out;
}

function parseFourier(stdout) {
  const blocks = [];
  let cur = null;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const head = /Fourier analysis for\s+([^:]+):/i.exec(line);
    if (head) { blocks.push(cur = {signal: head[1].trim(), freq: 0, dc: 0, thd: 0, harmonics: []}); continue; }
    if (!cur) continue;
    let m;
    if ((m = /DC component:\s*([+-]?\d\S*)/i.exec(line))) cur.dc = Number(m[1]);
    else if ((m = /Total Harmonic Distortion:\s*([+-]?\d\S*)\s*%/i.exec(line))) cur.thd = Number(m[1]);
    else if ((m = /^\s*(\d+)\s+([+-]?\d\S*)\s+([+-]?\d\S*)\s+([+-]?\d\S*)\s+([+-]?\d\S*)\s+([+-]?\d\S*)/.exec(line))) {
      const [, n, freq, mag, phase, normMag, normPhase] = m.map(Number);
      if (n === 0) cur.dc = mag;
      else { if (n === 1) cur.freq = freq; cur.harmonics.push({n, freq, mag, phase, normMag, normPhase}); }
    }
  }
  return blocks;
}

let cachedWasmBytes = undefined, cachedRuntime = null;
async function readAssetBytes(api) {
  if (cachedWasmBytes !== undefined) return cachedWasmBytes;
  try {
    const data = await api?.assets?.read?.(ASSET_NAME);
    if (data?.byteLength > 0 || data?.length > 0) return (cachedWasmBytes = data instanceof Uint8Array ? data : new Uint8Array(data));
  } catch {}
  return (cachedWasmBytes = null);
}
const available = async (api, runtimeFactory) => typeof runtimeFactory === "function" || !!((await readAssetBytes(api))?.byteLength > 0);
const resetCache = () => { cachedWasmBytes = undefined; cachedRuntime = null; };

async function run(api, text, analysis, design, options = {}) {
  const started = Date.now(), {deck, stripped} = buildBatchDeck(text, analysis, options);
  let rt = options.runtime || (typeof options.runtimeFactory === "function" ? await options.runtimeFactory() : null);
  if (!rt) {
    const bytes = await readAssetBytes(api);
    if (!bytes) throw unavail("Embedded ngspice WebAssembly module (" + ASSET_NAME + ") is not bundled in this build. Build it locally with scripts/build-ngspice-wasm.sh or use the Built-in solver or an external ngspice installation.");
    if (!cachedRuntime) {
      let glue = null; try { glue = require("./ngspice-wasm-glue.js"); } catch {}
      if (typeof glue?.createNgspice !== "function")
        throw unavail("ngspice WASM loader (ngspice-wasm-glue.js) is missing beside " + ASSET_NAME + ". Rebuild with scripts/build-ngspice-wasm.sh.");
      cachedRuntime = await glue.createNgspice({wasmBinary: bytes, noInitialRun: true, filesystem: "memfs"});
    }
    rt = cachedRuntime;
  }
  const out = await rt.runBatch(deck, ["-n", "-b", "-r", "/deck.raw", "/deck.cir"]);
  const stdout = String(out?.stdout || ""), stderr = String(out?.stderr || "");
  if (out?.exitCode !== 0 || !out?.rawBytes)
    throw Error("ngspice (WASM): " + (stderr.trim() || stdout.trim() || "simulation failed (exit " + out?.exitCode + ").").slice(0, 1200));
  const res = Raw.parse(out.rawBytes, "ngspice", analysis, design || {});
  res.engine = "ngspice-wasm";
  res.stats = {...(res.stats || {}), ms: Date.now() - started};
  res.warnings = [...(res.warnings || []), ...stripped.map(s => "Stripped untrusted directive for sandbox safety: " + s)];
  const measures = parseMeasures(stdout), fourier = parseFourier(stdout);
  if (measures.length) res.measures = measures;
  if (fourier.length) res.fourier = fourier;
  return res;
}

module.exports = {ASSET_NAME, available, run, sanitizeDeck, buildBatchDeck, parseMeasures, parseFourier, resetCache};
