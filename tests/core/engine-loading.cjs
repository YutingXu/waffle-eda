"use strict";
// Browser/classic-script Wasm engine loading: visibility suspension, forced modes, CSP block & SIMD->MVP fallback.
const {assert, eq, appFile} = require("../support/kernel-test.cjs"), fs = require("node:fs"), read = f => fs.readFileSync(appFile(f), "utf8");
function browser(settings = {}, missing, blocked = false) {
  const requested = [], compiled = [], G = {...settings}, wasm = Object.create(WebAssembly);
  if (blocked) wasm.compile = () => Promise.reject(Error("WebAssembly blocked by policy"));
  wasm.instantiate = (bytes, imports) => { compiled.push(bytes.length); return WebAssembly.instantiate(bytes, imports); };
  let sent; const request = new Promise(r => { sent = r; }), run = src => new Function("globalThis", "module", "WebAssembly", src)(G, undefined, wasm);
  G.document = {visibilityState: "visible", createElement: () => ({}), head: {append(script) {
    requested.push(script.src); sent();
    Promise.resolve().then(() => { if (script.src === missing) { script.onerror(); return; } run(read(script.src)); script.onload(); });
  }}};
  run(read("engine-core.js"));
  return {engine: G.WaffleEngine, requested, request, compiled, document: G.document};
}
require("../support/async-suite.cjs")(async () => {
  const pane = browser(), e = pane.engine, first = "engine-" + e.candidates[0] + ".js"; eq(pane.requested, []);
  pane.document.visibilityState = "hidden"; await e.loadBrowser(); eq(pane.requested, []);
  pane.document.visibilityState = "visible"; const load = e.loadBrowser(); assert.equal(load, e.loadBrowser());
  await pane.request; pane.document.visibilityState = "hidden"; await load; assert.equal(pane.compiled.length, 0);
  pane.document.visibilityState = "visible"; await e.loadBrowser(); eq([pane.requested, pane.compiled.length, e.variant], [[first], 1, e.candidates[0]]);
  const scalar = browser({ATRIUM_ENGINE_SIMD: "0"}); await scalar.engine.loadBrowser(); eq([scalar.requested, scalar.engine.variant], [["engine-mvp.js"], "mvp"]);
  const js = browser({ATRIUM_ENGINE: "js"}); await js.engine.loadBrowser(); eq([js.engine.pourSolve({}), js.requested.length], [null, 0]);
  const blocked = browser({}, null, true); await blocked.engine.loadBrowser(); eq([blocked.engine.available, blocked.requested], [false, []]);
  const failed = browser({ATRIUM_ENGINE_SIMD: "0"}, "engine-mvp.js"); await failed.engine.loadBrowser(); eq([failed.engine.airwires([], []), failed.engine.settled], [null, true]);
  if (e.candidates.includes("simd128")) {
    const fb = browser({}, "engine-simd128.js"); await fb.engine.loadBrowser(); eq([fb.requested, fb.engine.variant], [["engine-simd128.js", "engine-mvp.js"], "mvp"]);
  }
  console.log("engine loading: ok");
});
