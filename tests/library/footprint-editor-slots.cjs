"use strict";
// Plated & non-plated slot controls in Footprint Editor and PCB Inspector (Issue #239 Task 3).
// Self-contained DOM harness (no external npm deps; works under Node and JSC).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

function makeDOM() {
  const attrsOf = new WeakMap();
  let doc;
  class Node {
    constructor(tag = "div") {
      this.tagName = String(tag).toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = doc;
      this.children = [];
      this.parentElement = null;
      this.dataset = {};
      this.style = {setProperty() {}, removeProperty() {}};
      this.classList = {
        _set: new Set(),
        add(...cs) { for (const c of cs) if (c) for (const s of String(c).split(/\s+/)) if (s) this._set.add(s); },
        remove(...cs) { for (const c of cs) this._set.delete(c); },
        contains(c) { return this._set.has(c); },
        toggle(c, f) { const on = f === undefined ? !this._set.has(c) : !!f; if (on) this._set.add(c); else this._set.delete(c); return on; }
      };
      this._listeners = new Map();
      this.value = "";
      this.checked = false;
      this.indeterminate = false;
      this.disabled = false;
      this.open = false;
      this.textContent = "";
      attrsOf.set(this, new Map());
    }
    get className() { return [...this.classList._set].join(" "); }
    set className(v) { this.classList._set = new Set(String(v || "").split(/\s+/).filter(Boolean)); }
    get firstChild() { return this.children[0] || null; }
    get lastChild() { return this.children.at(-1) || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get nextSibling() {
      const p = this.parentElement;
      if (!p) return null;
      const i = p.children.indexOf(this);
      return i >= 0 ? p.children[i + 1] || null : null;
    }
    setAttribute(k, v) {
      attrsOf.get(this).set(k, String(v));
      if (k === "class") this.className = v;
      if (k === "id") this.id = String(v);
    }
    getAttribute(k) { return attrsOf.get(this).has(k) ? attrsOf.get(this).get(k) : null; }
    removeAttribute(k) { attrsOf.get(this).delete(k); }
    hasAttribute(k) { return attrsOf.get(this).has(k); }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null || typeof n === "boolean") continue;
        if (typeof n === "string" || typeof n === "number") { this.textContent += String(n); continue; }
        if (n.parentElement) n.parentElement.removeChild(n);
        n.parentElement = this;
        this.children.push(n);
      }
    }
    removeChild(n) {
      const i = this.children.indexOf(n);
      if (i >= 0) { this.children.splice(i, 1); n.parentElement = null; }
      return n;
    }
    replaceWith(n) {
      const p = this.parentElement;
      if (!p) return;
      const i = p.children.indexOf(this);
      if (i < 0) return;
      if (n.parentElement) n.parentElement.removeChild(n);
      n.parentElement = p;
      p.children[i] = n;
      this.parentElement = null;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children.length = 0;
      this.textContent = "";
      this.append(...nodes);
    }
    remove() { this.parentElement?.removeChild(this); }
    add(opt) { this.append(opt); }
    addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn); }
    removeEventListener(t, fn) { const l = this._listeners.get(t); if (l) this._listeners.set(t, l.filter(x => x !== fn)); }
    dispatchEvent(e) {
      if (e.type === "change") this.onchange?.(e);
      if (e.type === "click") this.onclick?.(e);
      for (const fn of this._listeners.get(e.type) || []) fn(e);
      return true;
    }
    click() { this.onclick?.({target: this, preventDefault() {}, stopPropagation() {}}); }
    focus() {}
    blur() {}
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent({type: "close"}); }
    matches(sel) {
      if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
      return false;
    }
    closest(sel) {
      for (let n = this; n; n = n.parentElement) if (n.matches(sel)) return n;
      return null;
    }
    getBoundingClientRect() { return {left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400}; }
    getContext() { return new Proxy({}, {get: (_, k) => k === "canvas" ? this : () => {}}); }
    walk(out = []) {
      for (const c of this.children) { out.push(c); c.walk(out); }
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel) {
      const all = this.walk();
      if (sel.startsWith(".")) return all.filter(n => n.classList.contains(sel.slice(1)));
      const m = /^\[aria-label="([^"]+)"\]$/.exec(sel);
      if (m) return all.filter(n => n.getAttribute("aria-label") === m[1]);
      const m2 = /^\[aria-label="([^"]+)"\] button\[value="([^"]+)"\]$/.exec(sel);
      if (m2) {
        const g = all.find(n => n.getAttribute("aria-label") === m2[1]);
        return g ? g.walk().filter(n => n.tagName === "BUTTON" && n.value === m2[2]) : [];
      }
      if (/^[a-z0-9]+$/i.test(sel)) return all.filter(n => n.tagName === sel.toUpperCase());
      return [];
    }
  }
  const body = new Node("body");
  doc = {
    body,
    documentElement: new Node("html"),
    createElement: tag => new Node(tag),
    createElementNS: (_, tag) => new Node(tag),
    createTextNode: text => String(text ?? ""),
    getElementById: id => body.walk().find(n => n.id === id) || null,
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };
  body.ownerDocument = doc; doc.documentElement.ownerDocument = doc;
  const win = {
    document: doc,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: fn => fn(),
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
    Option: class { constructor(text, value) { const n = new Node("option"); n.textContent = String(text ?? ""); n.value = String(value ?? text ?? ""); return n; } }
  };
  return {doc, win, Node};
}

const {doc, win} = makeDOM();
globalThis.document = doc;
globalThis.window = win;
globalThis.Option = win.Option;
globalThis.ResizeObserver = win.ResizeObserver;
globalThis.requestAnimationFrame = win.requestAnimationFrame;
globalThis.WaffleCamera = {stopWheel() {}};

for (const m of [
  "model", "parts", "spatial", "pcb-appearance", "pcb-pours", "pcb-text-rich", "pcb-text",
  "board-shape", "board-shape-editing", "connectivity", "rules", "router", "autorouter",
  "nav-common", "keymap", "shortcut", "library-store", "library-panel", "footprint-wizard", "footprint-editor",
  "pcb-edit", "pcb-selection-inspector", "pcb-draw"
]) require(appFile(m));

const A = globalThis.Waffle;
const F = globalThis.WaffleFootprintEditor;
const L = globalThis.WaffleLibrary;

// Stub stage & palette launcher so Footprint Editor runs headlessly without a browser canvas.
L.ui.stage = (canvas, opts) => ({
  render() {}, fit() {}, zoom() {}, pan() {}, observe() {},
  scale: () => 20, toLocal: p => p, toScreen: p => p, view: {}
});
L.ui.paletteSurface = () => {};

const setVal = (el, val) => { assert.ok(el, "missing input"); el.value = String(val); el.dispatchEvent({type: "change"}); };
const setCheck = (el, checked) => { assert.ok(el, "missing checkbox"); el.checked = checked; el.dispatchEvent({type: "change"}); };

// ---------------- 1. Footprint Editor: padContains & padRectOf for holeOnly slots
{
  const slotH = {number: "", x: 0, y: 0, w: 1, h: 1, drill: 1, slotLength: 4, slotAngle: 0, plated: false, holeOnly: true};
  assert.equal(F.padContains(slotH, [1.8, 0]), true, "horizontal holeOnly slot hit near end");
  assert.equal(F.padContains(slotH, [0, .4]), true, "horizontal holeOnly slot hit across width");
  assert.equal(F.padContains(slotH, [2.5, 0]), false, "outside horizontal slot misses");
  assert.deepEqual(F.padRectOf(slotH), [-2, -.5, 2, .5], "padRectOf expands to horizontal slot length");

  const slotV = {...slotH, slotAngle: 90};
  assert.equal(F.padContains(slotV, [0, 1.8]), true, "90-deg slot hit along Y");
  assert.equal(F.padContains(slotV, [1.8, 0]), false, "90-deg slot misses along X");
  const rv = F.padRectOf(slotV);
  assert.ok(Math.abs(rv[0] + .5) < 1e-6 && Math.abs(rv[1] + 2) < 1e-6 && Math.abs(rv[2] - .5) < 1e-6 && Math.abs(rv[3] - 2) < 1e-6,
    "padRectOf expands to rotated slot length");

  // Implicit holeOnly (drill >= min(w, h), no holeOnly:true): never hit-tests or bounds against the invisible w x h land.
  const implicitSlot = {number: "", x: 0, y: 0, w: 4, h: 1, drill: 1, slotLength: 3, slotAngle: 90, plated: false};
  assert.equal(F.padContains(implicitSlot, [1.8, 0]), false, "implicit holeOnly 90-deg slot misses invisible w x h land at [1.8, 0]");
  assert.equal(F.padContains(implicitSlot, [0, 1.3]), true, "implicit holeOnly 90-deg slot hits along vertical slot");
  const ri = F.padRectOf(implicitSlot);
  assert.ok(Math.abs(ri[0] + .5) < 1e-6 && Math.abs(ri[1] + 1.5) < 1e-6 && Math.abs(ri[2] - .5) < 1e-6 && Math.abs(ri[3] - 1.5) < 1e-6,
    "padRectOf bounds implicit holeOnly slot strictly by slot capsule");

  const implicitRound = {number: "", x: 0, y: 0, w: 4, h: 1, drill: 1, plated: false};
  assert.equal(F.padContains(implicitRound, [1.8, 0]), false, "implicit holeOnly round pad misses invisible w x h land at [1.8, 0]");
  assert.equal(F.padContains(implicitRound, [.3, 0]), true, "implicit holeOnly round pad hits inside drill disc");
  assert.deepEqual(F.padRectOf(implicitRound), [-.5, -.5, .5, .5], "padRectOf bounds implicit holeOnly round pad by drill disc");
}

// ---------------- 2. Footprint Editor UI: NPTH detection, TH->NPTH preservation, Plated switch,
//                     Hole shape Round|Slot, Slot length (mm/mil/in), Slot angle, SMD cleanup,
//                     multi-select, New pad, and Pad array.
{
  const def = {
    id: "slot-fp-test", name: "USB_SHIELD", prefix: "J", value: "",
    footprint: {
      name: "USB_SHIELD",
      pads: [
        {number: "1", x: -2, y: 0, w: 3, h: 2.4, shape: "oval", layer: "Multi", drill: .8, plated: true},
        {number: "2", x: 2, y: 0, w: 3, h: 2.4, shape: "oval", layer: "Multi", drill: .8, plated: false},
        {number: "3", x: 0, y: 3, w: 1.2, h: .8, shape: "rect", drill: 0}
      ],
      shapes: []
    }
  };
  const ed = F.open({def, library: [def]});
  const dlg = ed.dialog;
  const props = () => dlg.querySelector(".fe-props");
  const byLabel = name => props().querySelector('[aria-label="' + name + '"]');
  const holeBtn = val => props().querySelector('[aria-label="Hole shape"] button[value="' + val + '"]');

  // Pad 2 is NPTH with copper ring: Type must read "npth" (not "th") and Plated switch must be off.
  ed.select([1]);
  assert.equal(byLabel("Type").value, "npth", "NPTH pad displays as npth in Type dropdown");
  assert.equal(byLabel("Plated").checked, false, "NPTH pad shows Plated switch off");
  assert.equal(holeBtn("round").getAttribute("aria-pressed"), "true");

  // Pad 1 is PTH: switching TH -> NPTH preserves drill (does not wipe copper ring).
  ed.select([0]);
  assert.equal(byLabel("Type").value, "th");
  assert.equal(byLabel("Plated").checked, true);
  setVal(byLabel("Type"), "npth");
  assert.equal(ed.draft.footprint.pads[0].drill, .8, "switching TH -> NPTH preserves drill size");
  assert.equal(ed.draft.footprint.pads[0].plated, false);
  assert.equal(byLabel("Plated").checked, false);

  // Toggle Plated switch back on.
  setCheck(byLabel("Plated"), true);
  assert.equal(ed.draft.footprint.pads[0].plated, true);
  assert.equal(byLabel("Type").value, "th");

  // Toggle Hole shape -> Slot; check Slot length parses mil via A.units.parse and Slot angle works.
  holeBtn("slot").click();
  assert.ok(ed.draft.footprint.pads[0].slotLength > .8, "Slot segment sets slotLength > drill");
  assert.equal(holeBtn("slot").getAttribute("aria-pressed"), "true");
  setVal(byLabel("Slot length"), "80mil");
  assert.equal(ed.draft.footprint.pads[0].slotLength, 2.032, "Slot length accepts mil units");
  setVal(byLabel("Slot angle °"), "45");
  assert.equal(ed.draft.footprint.pads[0].slotAngle, 45, "Slot angle stores degrees");
  assert.equal(L.validateDef(ed.draft, {footprintWarnings: false}).ok, true, "slotted footprint validates");

  // Switching slotted pad to SMD deletes slotLength, slotAngle, holeOnly so validateDef passes.
  ed.draft.footprint.pads[0].holeOnly = true;
  setVal(byLabel("Type"), "smd");
  assert.equal(ed.draft.footprint.pads[0].drill, 0);
  assert.equal(ed.draft.footprint.pads[0].slotLength, undefined);
  assert.equal(ed.draft.footprint.pads[0].slotAngle, undefined);
  assert.equal(ed.draft.footprint.pads[0].holeOnly, undefined);
  assert.equal(L.validateDef(ed.draft, {footprintWarnings: false}).ok, true, "SMD after slot validates");

  // Multi-select of plated + unplated drilled pads: indeterminate Plated switch, batch slot edit.
  setVal(byLabel("Type"), "th");
  ed.select([0, 1]);
  assert.equal(byLabel("Plated").indeterminate, true, "mixed plated/NPTH shows indeterminate switch");
  holeBtn("slot").click();
  assert.ok(ed.draft.footprint.pads[0].slotLength > .8 && ed.draft.footprint.pads[1].slotLength > .8,
    "multi-select Slot sets slotLength on every selected pad");
  setVal(byLabel("Slot length"), "2.4");
  assert.deepEqual(ed.draft.footprint.pads.slice(0, 2).map(p => p.slotLength), [2.4, 2.4]);
  holeBtn("round").click();
  assert.equal(ed.draft.footprint.pads[0].slotLength, undefined);
  assert.equal(ed.draft.footprint.pads[1].slotLength, undefined);

  // New pad tool updates template slot controls live.
  ed.setTool("pad");
  setVal(byLabel("Type"), "th");
  assert.ok(byLabel("Plated"), "switching New pad template to TH renders Plated and Hole shape");
  holeBtn("slot").click();
  assert.ok(byLabel("Slot length"), "switching New pad template to Slot renders Slot length");
  setVal(byLabel("Slot length"), "2.5");
  setVal(byLabel("Slot angle °"), "90");

  // Pad array copies template slot properties.
  ed.select([]);
  ed.setTool("array");
  assert.ok(byLabel("Slot length"), "Pad array template shows slot controls");
  const arr = F.padArray({number: "1", x: 0, y: 0, w: 3, h: 1.6, drill: .8, slotLength: 2.5, slotAngle: 90, plated: false}, {type: "linear", count: 2, dx: 4, dy: 0});
  assert.deepEqual(arr.map(p => [p.slotLength, p.slotAngle, p.plated]), [[2.5, 90, false], [2.5, 90, false]]);
  dlg.close();
}

// ---------------- 3. PCB Editor Inspector (Single Pad, Place Pad Tool, Multi-Select)
{
  const proj = A.project("PCB Slots UI");
  const board = proj.documents.find(d => d.kind === "pcb");
  const p1 = WafflePCBDraw.padItem([10, 10], {w: 3, h: 1.6, shape: "oval", drill: .8, net: "GND"});
  const p2 = WafflePCBDraw.padItem([16, 10], {w: 3, h: 1.6, shape: "oval", drill: .8, plated: false, net: "GND"});
  board.items.push(p1, p2);

  let tool = "select", sel = [], inspectCount = 0;
  const panel = doc.createElement("div");
  const host = {
    project: () => proj, doc: () => board, defs: () => new Map(),
    pcb: () => true, units: () => "mm", unit: () => "mm",
    unitValue: v => A.units.value(v, "mm"),
    parseLength: t => A.units.parse(t, "mm"),
    len: v => A.units.format(v, "mm"),
    copperLayers: () => ["Top", "Bottom"], layers: () => ["Top", "Bottom"],
    activeLayer: () => "Top",
    tool: () => tool, setTool: t => { tool = t; },
    selection: () => sel, select: ids => { sel = [...ids]; },
    canvas: () => doc.createElement("canvas"),
    edit: fn => { fn(); return true; },
    redraw() {}, info() {},
    inspect() { inspectCount++; },
    registerAction() {}, addRenderer() {}, on() {}
  };
  globalThis.WaffleNavHost = {
    ui: {
      section(parent, title) { const s = doc.createElement("section"); s.append(WaffleNavCommon.el("h3", title)); parent.append(s); return s; },
      row() {}, button: (t, fn) => WaffleNavCommon.button(t, fn)
    }
  };
  WafflePCBDraw.install(host);

  const renderSingle = () => {
    panel.replaceChildren();
    WafflePCBDraw.inspectItem(panel, p1);
  };
  renderSingle();
  const seg = v => panel.querySelector('[aria-label="Hole shape"] button[value="' + v + '"]');
  const inp = name => panel.querySelector('[aria-label="' + name + '"]');
  assert.equal(seg("round").getAttribute("aria-pressed"), "true");
  assert.equal(inp("Slot length (mm)"), null);
  const beforeInspect = inspectCount;
  seg("slot").click();
  assert.ok(inspectCount > beforeInspect, "Round -> Slot triggers H.inspect()");
  assert.ok(p1.slotLength > p1.drill);

  renderSingle();
  assert.equal(seg("slot").getAttribute("aria-pressed"), "true");
  setVal(inp("Slot length (mm)"), "100mil");
  assert.equal(p1.slotLength, 2.54, "PCB inspector Slot length parses mil");
  setVal(inp("Slot angle (°)"), "60");
  assert.equal(p1.slotAngle, 60);

  // Setting Hole to 0 clears drill, slotLength, slotAngle, plated, resets layer to Top, and triggers inspect().
  p1.plated = false;
  const beforeZero = inspectCount;
  setVal(inp("Hole (mm)"), "0");
  assert.ok(inspectCount > beforeZero, "Hole -> 0 triggers H.inspect()");
  assert.equal(p1.drill, undefined); assert.equal(p1.slotLength, undefined); assert.equal(p1.slotAngle, undefined);
  assert.equal(p1.plated, undefined); assert.equal(p1.layer, "Top");

  // Restore drill and verify multi-select inspector (generalized bool switch + slotLength optional clear + slotAngle).
  p1.drill = .8; p1.layer = "Multi";
  const multi = WafflePCBSelectionInspector.install(host, {
    el: WaffleNavCommon.el, button: WaffleNavCommon.button,
    isBottom: () => false, LABELS: {pad: "Pads"},
    plural: (n, w) => n + " " + w, guardLocked: () => true, changeSnap() {}
  });
  const numericOpts = [];
  const prevLazy = globalThis.WaffleLazy;
  globalThis.WaffleLazy = {numericField(el, opts) { numericOpts.push([el, opts]); }};
  try {
    sel = [p1.id, p2.id];
    panel.replaceChildren();
    multi.inspectMulti(panel, panel);
    const slotLenEl = inp("Slot length");
    const slotLenOpts = numericOpts.find(([el]) => el === slotLenEl)?.[1];
    assert.equal(slotLenOpts?.optional, true, "multi-select Slot length passes optional:true to numericField");
    const platedSwitch = inp("Plated");
    assert.ok(platedSwitch, "multi-select pads render Plated switch");
    assert.equal(platedSwitch.indeterminate, true, "mixed plated pads set indeterminate");
    setCheck(platedSwitch, false);
    assert.deepEqual([p1.plated, p2.plated], [false, false]);
    setVal(slotLenEl, "2.2");
    assert.deepEqual([p1.slotLength, p2.slotLength], [2.2, 2.2]);

    panel.replaceChildren();
    multi.inspectMulti(panel, panel);
    assert.ok(inp("Slot angle (°)"), "multi-select Slot angle appears once pads are slotted");
    setVal(inp("Slot angle (°)"), "45");
    assert.deepEqual([p1.slotAngle, p2.slotAngle], [45, 45]);
    // Clearing Slot length to empty string resets slots back to round holes.
    setVal(inp("Slot length"), "");
    assert.deepEqual([p1.slotLength, p2.slotLength], [undefined, undefined]);
    assert.deepEqual([p1.slotAngle, p2.slotAngle], [undefined, undefined]);
  } finally {
    globalThis.WaffleLazy = prevLazy;
  }

  // Place Pad tool inspector renders Hole shape, Slot length, Slot angle, and hides Plated when drill === 0.
  WafflePCBDraw.startAt("pcb-pad", [0, 0]);
  panel.replaceChildren();
  assert.equal(WafflePCBDraw.inspectTool(panel), true);
  assert.ok(inp("Plated"), "Place Pad shows Plated when drill > 0");
  assert.equal(seg("round").getAttribute("aria-pressed"), "true");
  seg("slot").click();
  panel.replaceChildren();
  WafflePCBDraw.inspectTool(panel);
  assert.ok(inp("Slot length (mm)"), "Place Pad tool renders Slot length when Slot is active");
  setVal(inp("Slot length (mm)"), "2.4");
  setVal(inp("Slot angle (°)"), "90");
  assert.equal(WafflePCBDraw.prefs.pad.slotLength, 2.4);
  assert.equal(WafflePCBDraw.prefs.pad.slotAngle, 90);
  setVal(inp("Hole (0 = SMD) (mm)"), "0");
  panel.replaceChildren();
  WafflePCBDraw.inspectTool(panel);
  assert.equal(inp("Plated"), null, "Place Pad hides Plated when drill === 0");
  assert.equal(seg("round"), null, "Place Pad hides Hole shape when drill === 0");
  assert.equal(WafflePCBDraw.prefs.pad.layer, "Top", "Place Pad drill=0 resets layer from Multi to Top via padDimensions");

  // Place Pad tool clamps Hole <= min(w, h) via padDimensions.
  setVal(inp("X size (mm)"), "1.2");
  setVal(inp("Y size (mm)"), "1.2");
  setVal(inp("Hole (0 = SMD) (mm)"), "2.0");
  assert.equal(WafflePCBDraw.prefs.pad.drill, 1.2, "Place Pad clamps drill to min(w, h)");
  assert.equal(WafflePCBDraw.prefs.pad.layer, "Multi", "Place Pad drill>0 sets layer to Multi");

  assert.doesNotThrow(() => A.validate(JSON.parse(JSON.stringify(proj))));
}

console.log("PASS footprint-editor-slots: Footprint Editor & PCB Inspector plated/non-plated slot workflows");
