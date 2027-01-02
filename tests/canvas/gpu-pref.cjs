"use strict";
// Board renderer choice (app/shell/canvas-host/canvas-gpu-pref.js): Preferences › Display › Renderer against what WebGL2 the
// page has. Automatic leaves software rasterizers (SwiftShader, llvmpipe, Microsoft Basic Render Driver) and
// contexts that fail failIfMajorPerformanceCaveat to the 2D renderer; GPU takes any WebGL2; 2D never loads
// canvas-gpu.js; without a page (headless, MCP) nothing is probed. The old experimental switch migrates.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh gpu-pref).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const src = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-pref.js"), "utf8");

function page({renderer = "Apple M2", caveat = false, webgl2 = true, prefs = {}, visible = true, idle = null, lost = false, queryError = false} = {}) {
  const values = {...prefs}, listeners = [], power = [], pages = [], need = [], requests = [];
  globalThis.WafflePrefs = {get: k => values[k], set: (k, v) => { values[k] = v; for (const f of listeners) f({key: k, value: v}); }, reset: ks => { for (const k of ks) delete values[k]; },
    on: (k, f) => listeners.push(f), registerPage: p => pages.push(p)};
  globalThis.WaffleLazy = {
    need: name => { need.push(name); return Promise.resolve(); },
    forAction: (a, k) => a === "gpu-renderer" ? [k === "schematic" ? "WaffleCanvasGPUSchematic" : "WaffleCanvasGPU"] : null
  };
  globalThis.WafflePower = {visible: () => visible, onChange: f => power.push(f)};
  globalThis.WaffleCanvas = {registerRenderer() {}, rendererFor: () => null, renderers: () => [], resizeBacking(c, w, h) { c.width = w; c.height = h; }};
  globalThis.WaffleIdle = idle;
  globalThis.WebGL2RenderingContext = webgl2 ? function () {} : undefined;
  const contexts = [];
  globalThis.document = {createElement: () => ({getContext(kind, o) {
    requests.push({...o, width:this.width, height:this.height});
    if (kind !== "webgl2" || !webgl2 || (caveat && o?.failIfMajorPerformanceCaveat)) return null;
    const gl = {RENDERER: 1, isContextLost: () => lost || !!gl.lost, getExtension: n => n === "WEBGL_debug_renderer_info" ? {UNMASKED_RENDERER_WEBGL: 2} : n === "WEBGL_lose_context" ? {loseContext() { gl.lost = true; }} : null,
      getParameter(p) { if (queryError) throw Error("renderer query failed"); return p === 2 ? (typeof renderer === "function" ? renderer(o?.powerPreference) : renderer) : "WebKit WebGL"; }};
    contexts.push(gl); return gl;
  }})};
  delete globalThis.WaffleCanvasGPU;
  new Function(src)();
  const show = next => { visible = next; for (const f of power) f({visible: next}); };
  return {P: globalThis.WaffleCanvasGPUPref, values, pages, need, contexts, requests, show};
}

// Hardware WebGL2: Automatic decides by AUTO_GPU; GPU uses it; 2D does not; the probe context is let go.
{
  const {P, need, pages, contexts, requests} = page();
  assert.deepEqual(requests, [], "loading renderer settings alone starts no GPU probe");
  assert.match(P.describe(), /No PCB view/);
  assert.match(P.decision().reason, /no PCB view/);
  assert.deepEqual(requests, []);
  P.request(() => true);
  const d = P.decision();
  assert.equal(d.mode, "auto"); assert.equal(d.software, false); assert.equal(d.device, "Apple M2");
  assert.equal(d.powerPreference, "low-power"); assert.equal(requests[0].powerPreference, "low-power");
  assert.deepEqual(requests[0], {powerPreference:"low-power",failIfMajorPerformanceCaveat:true,width:1,height:1});
  assert.equal(d.use, P.autoGPU); assert.equal(need.includes("WaffleCanvasGPU"), P.autoGPU, "canvas-gpu.js loads only when it is used");
  assert.ok(contexts.every(g => g.lost), "the probe context is released");
  assert.deepEqual(pages.map(p => p.id), ["display"], "minimal WafflePower without mode() registers only display");
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  P.request(() => true);
  assert.equal(P.decision().use, true); assert.ok(need.includes("WaffleCanvasGPU"));
  assert.equal(P.decision().powerPreference, "high-performance"); assert.equal(requests[1].powerPreference, "high-performance");
  globalThis.WafflePrefs.set("display.renderer", "2d");
  assert.equal(P.decision().use, false); assert.match(P.decision().reason, /set to 2D/);
  assert.match(P.describe(), /^2D: /);
}
// An explicit 2D choice starts no GPU probe or renderer. Foregrounding a hidden view only
// probes the current choice, then reuses the result through later visibility changes.
{
  const {P, need, requests, show} = page({visible: false, prefs: {"display.renderer": "2d"}});
  assert.match(P.describe(), /set to 2D/);
  show(true);
  P.request(() => true);
  assert.deepEqual(requests, []); assert.deepEqual(need, []);
  show(false);
  globalThis.WafflePrefs.set("display.renderer", "auto");
  P.request(() => true);
  assert.match(P.decision().reason, /window is hidden/);
  assert.deepEqual(requests, []); assert.deepEqual(need, []);
  show(true);
  P.request(() => true);
  assert.equal(P.decision().use, P.autoGPU);
  assert.equal(requests[0].powerPreference, "low-power");
  show(false); show(true);
  P.request(() => true);
  assert.equal(requests.length, 1);
}
// A deferred probe is canceled offscreen and skips a board that closed before it could start.
{
  const jobs = new Map(); let id = 0;
  const idle = {idle(fn) { jobs.set(++id, fn); return id; }, cancel(token) { jobs.delete(token); }};
  const {P, need, requests, show} = page({idle});
  let board = true;
  P.request(() => board);
  assert.equal(jobs.size, 1);
  show(false);
  assert.equal(jobs.size, 0);
  show(true);
  P.request(() => board);
  board = false;
  const task = jobs.get(id); jobs.delete(id); task();
  assert.deepEqual(requests, []); assert.deepEqual(need, []);
  board = true;
  P.request(() => board);
  const retry = jobs.get(id); jobs.delete(id); retry();
  assert.equal(need.includes("WaffleCanvasGPU"), P.autoGPU);
}
// On a machine with two adapters, the Automatic eligibility and the explicit override use
// their own context requests and device names.
{
  const {P, need} = page({renderer: power => power === "low-power" ? "llvmpipe" : "Metal GPU"});
  assert.equal(P.decision(true).use, false); assert.deepEqual(need, []);
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  assert.equal(P.decision(true).device, "Metal GPU"); assert.equal(P.decision().use, true);
  globalThis.WafflePrefs.set("display.renderer", "auto");
  assert.equal(P.decision().device, "llvmpipe"); assert.equal(P.decision().use, false);
}
// Software rasterizers: by name, or by failIfMajorPerformanceCaveat.
for (const renderer of ["Google SwiftShader", "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)", "llvmpipe (LLVM 15.0.7, 256 bits)",
  "Microsoft Basic Render Driver", "Mesa OffScreen", "softpipe"]) {
  const {P, need} = page({renderer});
  const d = P.decision(true);
  assert.equal(d.software, true, renderer); assert.equal(d.use, false, renderer); assert.match(d.reason, /not hardware-accelerated/);
  assert.ok(!need.includes("WaffleCanvasGPU"), renderer + ": canvas-gpu.js is not loaded");
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  assert.equal(P.decision(true).use, true, renderer + ": Renderer GPU still uses it");
}
{
  const {P,requests,contexts} = page({caveat:true});
  P.request(() => true);
  assert.equal(P.decision().use, false);
  assert.equal(requests.length,1,"Automatic makes one strict request");
  assert.equal(contexts.length,0,"a major caveat must not acquire a fallback adapter");
}
for (const failure of [{lost:true},{queryError:true}]) {
  const {P,contexts,requests} = page(failure);
  P.request(() => true);
  assert.equal(P.decision().use,false);
  assert.equal(requests.length,1);
  assert.ok(contexts[0].lost,"a rejected context is released");
}
// No WebGL2: 2D whatever the choice.
{
  const {P} = page({webgl2: false, prefs: {"display.renderer": "gpu"}});
  assert.equal(P.decision(true).use, false); assert.match(P.decision().reason, /WebGL2 is not available/);
}
// The experiment's switch becomes Renderer: GPU once.
{
  const {values} = page({prefs: {"experimental.gpuBoard": true}});
  assert.equal(values["display.renderer"], "gpu"); assert.ok(!("experimental.gpuBoard" in values));
}
// A loaded renderer still does not probe from status, preference changes or non-editor paints.
{
  const {requests} = page();
  const coreSource = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu-core.js"), "utf8");
  const gpuSource = fs.readFileSync(path.join(__dirname, "../../app/shell/canvas-host/canvas-gpu.js"), "utf8");
  require("../../app/kernel/model/layers.js");
  globalThis.WafflePCBAppearance = {};
  new Function(coreSource)();
  new Function(gpuSource)();
  const gpu = globalThis.WaffleCanvasGPU;
  assert.equal(gpu.status().shown, false, "PCB status() includes shown flag");
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  assert.equal(gpu.render({}, {kind:"schematic"}, new Map(), {editorPane:true}), false);
  assert.equal(gpu.render({}, {kind:"pcb"}, new Map(), {print:true}), false);
  assert.deepEqual(requests, []);
  delete globalThis.WaffleCanvasGPU;
  delete globalThis.WaffleCanvasGPUCore;
  delete globalThis.WafflePCBAppearance;
}
// Schematic requestSchematic(), cancel on hide/pref change, load-failure reporting & retry, and describe() precedence.
{
  const jobs = new Map(); let id = 0;
  const idle = {idle(fn) { jobs.set(++id, fn); return id; }, cancel(token) { jobs.delete(token); }};
  const {P, need, show} = page({idle});
  let sch = true;
  P.requestSchematic(() => sch);
  assert.equal(jobs.size, 1, "requestSchematic schedules idle load");
  show(false);
  assert.equal(jobs.size, 0, "hide cancels pending schematic request");
  show(true);
  P.requestSchematic(() => sch);
  const run = jobs.get(id); jobs.delete(id); run();
  assert.equal(need.includes("WaffleCanvasGPUSchematic"), P.autoGPU, "requestSchematic loads WaffleCanvasGPUSchematic");

  // describe() selects active doc renderer status and does not let schematic errors shadow active PCB GPU.
  let activeKind = "pcb", boardRefreshed = 0, schRefreshed = 0;
  const boardR = {kinds: ["pcb"], status: () => ({renderer: "gpu", reason: "", device: "Apple M2", shown: true}), refresh: () => { boardRefreshed++; }};
  const schR = {kinds: ["schematic"], status: () => ({renderer: "2d", reason: "schematic error", device: "Apple M2", shown: false}), refresh: () => { schRefreshed++; }};
  globalThis.WaffleCanvas = {rendererFor: k => k === "schematic" ? schR : boardR, renderers: () => [boardR, schR]};
  globalThis.WaffleNavHost = {doc: () => ({kind: activeKind}), redraw() {}};
  assert.match(P.describe(), /^GPU \(WebGL2, Apple M2\)$/, "active GPU PCB is not shadowed by schematic fallback reason");
  activeKind = "schematic";
  assert.equal(P.describe(), "2D: schematic error", "active schematic reports its own fallback reason");
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  assert.deepEqual([boardRefreshed, schRefreshed], [1, 1], "preference change refreshes both registered renderers once");
  delete globalThis.WaffleCanvas;
  delete globalThis.WaffleNavHost;
}
// Load failure records 2D reason in describe(), does NOT spin in a redraw retry loop, and allows retry after preference change.
{
  const {P} = page();
  let failLoad = true, calls = 0, redraws = 0;
  globalThis.WaffleLazy = {
    forAction: (a, k) => a === "gpu-renderer" ? [k === "schematic" ? "WaffleCanvasGPUSchematic" : "WaffleCanvasGPU"] : null,
    need: () => {
      calls++;
      return {then(ok) { return {catch(err) { if (failLoad) err(Error("offline")); else ok(); }}; }};
    }
  };
  globalThis.WaffleNavHost = {doc: () => ({kind: "schematic"}), redraw() {
    redraws++;
    if (redraws < 10) P.requestSchematic(() => true);
  }};
  P.requestSchematic(() => true);
  assert.equal(calls, 1, "failed lazy load does not re-trigger an infinite load loop on redraw");
  assert.match(P.describe(), /^2D:.*offline/, "failed lazy load surfaces reason instead of claiming GPU");
  P.requestSchematic(() => true);
  assert.equal(calls, 1, "repeated requestSchematic while failed does not retry before preference change");
  failLoad = false;
  globalThis.WafflePrefs.set("display.renderer", "gpu");
  P.requestSchematic(() => true);
  assert.equal(calls, 2, "preference change clears failure latch and allows retry");
  delete globalThis.WaffleNavHost;
}
// With a full WafflePower API, the Energy section registers alongside Display and renders cleanly.
{
  const {pages} = page();
  assert.deepEqual(pages.map(p => p.id), ["display"], "minimal mock omits Energy");
  let modeVal = "auto", efficientVal = false;
  const energyPages = [];
  globalThis.WafflePrefs = {get: () => "auto", set() {}, reset() {}, on() {}, registerPage: p => energyPages.push(p)};
  globalThis.WafflePower = {visible: () => true, onChange() {}, mode: () => modeVal, setMode: v => { modeVal = v; efficientVal = v === "always"; }, efficient: () => efficientVal, saver: () => "mac"};
  const node = (tag, cls, text) => ({tag, cls, textContent: text || "", dataset: {}, children: [], attrs: {},
    append(...xs) { this.children.push(...xs); }, setAttribute(k, v) { this.attrs[k] = v; }});
  globalThis.WaffleUI = {badge: t => node("span", "badge", t)};
  new Function(src)();
  assert.deepEqual(energyPages.map(p => p.id), ["display", "energy"]);
  const energy = energyPages.find(p => p.id === "energy");
  const root = node("div");
  energy.render(root, {group: (c, t) => { const g = node("section", "g", t); c.append(g); return g; }, el: node});
  const sel = root.children[0].children[0].children[1].children[0];
  assert.equal(sel.id, "prf-energy-efficiency");
  assert.equal(sel.value, "auto");
  sel.value = "always"; sel.onchange();
  assert.equal(modeVal, "always");
  delete globalThis.WaffleUI;
}
// Without a page nothing is probed and the board stays 2D.
{
  delete globalThis.document; delete globalThis.WafflePrefs; delete globalThis.WaffleLazy; delete globalThis.WafflePower; delete globalThis.WaffleCanvasGPUPref;
  new Function(src)();
  const d = globalThis.WaffleCanvasGPUPref.decision();
  assert.equal(d.use, false);
}
console.log("SHIM-OK gpu-pref");
