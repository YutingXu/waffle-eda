"use strict";
// Product 3D view (app/packages/assemblies/assembly-3d.js):
//   - 20 copies of a board sharing one mesh buffer (cpuBytes 1x, uniqueMeshes 1)
//   - Picking across moved, turned, and nested boards (1st click module, 2nd click board inside module; solid beats translucent enclosure)
//   - Bidirectional selection with tab.choose
//   - Toolbar controls (Fit, Top, Bottom, Clearance editing set_clearance in 1 undo step)
//   - Clearance findings shown at their 3D location (projected pins + board tinting)
//   - Child enclosures, folded flex, flat/table cables, and W8 loose parts in scene
//   - Unplaced boards listed as "No position" (never drawn at origin); empty state with "Place first board at origin" when 0 boards posed
//   - Properties sections(tab, instance): Fit, Position, nested read-only, and Seat from connection
// Runs under Node and scripts/test-jsc.sh.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
const {appFile} = require("../support/app-source-paths.cjs");

// Minimal DOM + UIKit harness so assembly-3d.js runs identically in Node and JavaScriptCore.
function makeEl(tag, cls = "", text = "") {
  const listeners = new Map(), attrs = new Map(), style = {}, dataset = {};
  const node = {
    tagName: tag.toUpperCase(), className: cls, textContent: text, value: "", disabled: false, tabIndex: 0,
    title: "", children: [], parentNode: null, style, dataset,
    clientWidth: 800, clientHeight: 500, width: 800, height: 500,
    classList: {
      add(...cs) { const s = new Set(String(node.className || "").split(/\s+/).filter(Boolean)); for (const c of cs) if (c) s.add(c); node.className = [...s].join(" "); },
      remove(...cs) { const s = new Set(String(node.className || "").split(/\s+/).filter(Boolean)); for (const c of cs) s.delete(c); node.className = [...s].join(" "); },
      contains(c) { return String(node.className || "").split(/\s+/).includes(c); },
      toggle(c, force) { const has = this.contains(c); const next = force !== undefined ? !!force : !has; if (next) this.add(c); else this.remove(c); return next; }
    },
    append(...kids) { for (const k of kids) if (k != null) { if (typeof k === "string") this.textContent += k; else { k.parentNode = this; this.children.push(k); } } },
    replaceChildren(...kids) { this.children.length = 0; this.textContent = ""; this.append(...kids); },
    remove() { if (this.parentNode) { const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null; } },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    removeEventListener(type, fn) { const l = listeners.get(type); if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
    dispatch(type, ev = {}) { for (const fn of [...(listeners.get(type) || [])]) fn({type, target: this, preventDefault() {}, ...ev}); },
    click() { this.dispatch("click"); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const parts = String(sel).trim().split(/\s+/).filter(Boolean);
      const matchOne = (n, part) => {
        if (part.startsWith(".")) return String(n.className || "").split(/\s+/).includes(part.slice(1));
        return n.tagName.toLowerCase() === part.toLowerCase();
      };
      const matchChain = (n, idx) => {
        if (!matchOne(n, parts[idx])) return false;
        if (idx === 0) return true;
        for (let p = n.parentNode; p && p !== this; p = p.parentNode) if (matchChain(p, idx - 1)) return true;
        return false;
      };
      const out = [];
      const walk = n => { for (const c of n.children) { if (matchChain(c, parts.length - 1)) out.push(c); walk(c); } };
      walk(this);
      return out;
    },
    getBoundingClientRect() { return {left: 0, top: 0, width: this.clientWidth, height: this.clientHeight}; },
    getContext() { return null; }
  };
  return node;
}
globalThis.document = {createElement: tag => makeEl(tag), activeElement: null};
globalThis.WaffleI18n = {text: s => s, define: map => (k, vars) => String(map[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => vars?.[n] ?? "")};
globalThis.WaffleLazy = {numericField() {}};
globalThis.WafflePointerDrag = {
  follow(handle, down, {move, end}) {
    const onMove = e => move?.(e), onUp = e => { handle.removeEventListener("pointermove", onMove); handle.removeEventListener("pointerup", onUp); end?.(e); };
    handle.addEventListener("pointermove", onMove); handle.addEventListener("pointerup", onUp);
    return () => { handle.removeEventListener("pointermove", onMove); handle.removeEventListener("pointerup", onUp); };
  }
};
globalThis.WaffleUIKit = {
  keepFocus: (box, draw) => draw(),
  el: (tag, cls, text) => makeEl(tag, cls || "", text || ""),
  button(label, opts = {}) {
    const b = makeEl("button", "ui-button", label || ""); b.disabled = !!opts.disabled;
    if (opts.variant) b.dataset.variant = opts.variant;
    if (opts.run) b.addEventListener("click", () => { if (!b.disabled) opts.run(); });
    return b;
  },
  menuButton(label, items) {
    const b = makeEl("button", "ui-button", label);
    b.items = items;
    return b;
  },
  field(opts = {}) {
    const wrap = makeEl("span", "ui-field-measure"), inp = makeEl("input", "ui-field");
    inp.value = String(opts.value ?? ""); inp.disabled = !!opts.disabled;
    if (opts.label) inp.setAttribute("aria-label", opts.label);
    if (opts.onInput) inp.addEventListener("input", () => opts.onInput(inp.value));
    wrap.append(inp);
    return wrap;
  },
  select(options, opts = {}) {
    const s = makeEl("select", "ui-field"); s.value = String(opts.value ?? ""); s.disabled = !!opts.disabled;
    if (opts.label) s.setAttribute("aria-label", opts.label);
    for (const [v, label] of options) { const o = makeEl("option", "", label); o.value = v; s.append(o); }
    if (opts.onChange) s.addEventListener("change", () => opts.onChange(s.value));
    return s;
  },
  slider(opts = {}) {
    const inp = makeEl("input", "ui-slider");
    inp.type = "range"; inp.min = String(opts.min ?? 0); inp.max = String(opts.max ?? 100); inp.step = String(opts.step ?? 1); inp.value = String(opts.value ?? 0);
    inp.disabled = !!opts.disabled;
    if (opts.label) inp.setAttribute("aria-label", opts.label);
    if (opts.onInput) inp.addEventListener("input", () => opts.onInput(Number(inp.value), inp));
    if (opts.onChange) inp.addEventListener("change", () => opts.onChange(Number(inp.value), inp));
    return inp;
  },
  toolbar(items) {
    const bar = makeEl("div", "ui-toolbar");
    for (const it of items) if (it !== "|" && it !== "->") bar.append(it);
    return bar;
  },
  section(title, opts = {}, ...content) {
    const s = makeEl("section", "ui-section"), head = makeEl("div", "ui-section-head", title);
    for (const a of opts.actions || []) head.append(a);
    s.append(head, ...content);
    return s;
  },
  propRow(caption, value) {
    const r = makeEl("div", "ui-prop-row"); r.append(makeEl("span", "", caption), typeof value === "string" ? makeEl("span", "ui-prop-value", value) : value);
    return r;
  },
  row(opts = {}) {
    const r = makeEl("div", "ui-row", opts.title || "");
    if (opts.selected) r.setAttribute("aria-selected", "true");
    if (opts.run) r.addEventListener("click", opts.run);
    for (const a of opts.actions || []) r.append(a);
    return r;
  },
  list(rows) { const l = makeEl("div", "ui-list"); l.append(...rows); return l; },
  badge(text, tone) { const b = makeEl("span", "ui-badge", text); if (tone) b.dataset.tone = tone; return b; },
  dot(tone) { const d = makeEl("span", "ui-dot"); if (tone) d.dataset.tone = tone; return d; },
  notice(text, opts = {}) { const n = makeEl("div", "ui-notice", text); if (opts.tone) n.dataset.tone = opts.tone; return n; },
  empty(opts = {}) { const e = makeEl("div", "ui-empty", opts.title || ""); for (const a of opts.actions || []) e.append(a); return e; }
};

for (const m of ["project-session", "findings", "waivers", "assembly-findings", "step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step", "part-models", "view3d", "assembly-cable-route", "assembly-fit", "assembly-jobs", "assembly-form", "assembly-3d"]) {
  require(appFile(m + ".js"));
}
const reader = require("../support/assembly-reader.cjs");
const A = globalThis.Waffle, S = globalThis.WaffleAssembly, F = globalThis.WaffleAssemblyFit, V3 = globalThis.WaffleAssembly3D, J = globalThis.WaffleAssemblyJobs;
const {boardOf, idOf, contact, publish} = D;

function makeTab(product, owners, {variant = null} = {}) {
  const r = reader(owners), listeners = new Set(), editLog = [], needLog = [], infoLog = [];
  const state = {model: S.read(product), variant, reading: null, report: null, boards: [], missing: [], readAt: 1,
    quantities: null, jobs: null, fit: null, variants: null, before: null, view: "3d", filter: "all", build: 1, gap: 1, chosen: null};
  const emit = keys => { const set = new Set(keys); for (const fn of listeners) fn(set); };
  let rev = 1;
  const host = {project: () => product, revision: () => rev, bump: () => ++rev, info: msg => infoLog.push(msg)};
  const tab = {
    host, reader: r, state, signal: new AbortController().signal, editLog, needLog, infoLog, lastEdit: Promise.resolve(),
    set(v) { Object.assign(state, v); emit(Object.keys(v)); },
    choose(c) { state.chosen = c; emit(["chosen"]); },
    edit(edits) {
      editLog.push(edits);
      const p = (async () => {
        const {rows} = await r.ask("assembly.edit", {product: J.given(product), edits});
        for (const [k, row] of Object.entries(rows)) if (row) product[k] = row; else delete product[k];
        state.model = S.read(product);
        state.fit = null;
        const rep = await r.ask("assembly.report", {product: J.given(product), variant: state.variant?.id ?? null});
        state.report = rep.report; state.boards = rep.boards;
        emit(["model", "report", "boards", "fit"]);
        return true;
      })();
      tab.lastEdit = p;
      return p;
    },
    need(name) { needLog.push(name); },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async sync() {
      await r.load(J.given(product));
      const rep = await r.ask("assembly.report", {product: J.given(product), variant: state.variant?.id ?? null});
      state.model = S.read(product); state.report = rep.report; state.boards = rep.boards;
    }
  };
  return tab;
}
const findBtn = (root, label) => root.querySelectorAll("button").find(b => b.textContent === label);
const allText = n => [n.textContent || "", ...(n.children || []).map(allText)].join(" ");

require("../support/async-suite.cjs")(async () => {
  // ---- 1. 20 copies of one board share ONE mesh buffer (cpuBytes 1x, uniqueMeshes 1) + Clearance toolbar edit in 1 undo step
  {
    const def = D.component("U", ["1"]);
    const card = D.project("Tile", [D.placed(def, "U1", 10, 10, {"1": "N"})], [def]);
    boardOf(card).outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    const p1 = A.project("OneTile"), p20 = A.project("TwentyTiles");
    S.edit(p1, {op: "add_board", name: "T1", project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
    S.edit(p1, {op: "place", instance: idOf(p1, "instance", "T1"), pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    for (let i = 0; i < 20; i++) {
      S.edit(p20, {op: "add_board", name: "T" + (i + 1), project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
      S.edit(p20, {op: "place", instance: idOf(p20, "instance", "T" + (i + 1)), pose: {datum: null, on: null, at: [i * 30, 0, 0], turn: [0, 0, 0]}});
    }
    const tab1 = makeTab(p1, [card]), tab20 = makeTab(p20, [card]);
    await tab1.sync(); await tab20.sync();
    let meshCalls = 0;
    const origAsk = tab20.reader.ask;
    tab20.reader.ask = (w, inp, o) => { if (w === "assembly.meshes") meshCalls++; return origAsk(w, inp, o); };
    const el1 = makeEl("div"), el20 = makeEl("div");
    const v1 = V3.open(el1, tab1), v20 = V3.open(el20, tab20);
    await v1.ready(); await v20.ready();
    assert.equal(meshCalls, 1, "assembly.meshes called ONCE for 20 identical board copies");
    assert.equal(v20.stats().uniqueMeshes, 1);
    assert.equal(v20.stats().cpuBytes, v1.stats().cpuBytes, "20 copies use exact 1x mesh CPU bytes");
    assert.equal(v20.stats().instances, v1.stats().instances * 20, "20x instances drawn from shared batches");
    assert.equal(v20.scene().batches.length, v1.scene().batches.length, "same number of GPU/CPU batches");

    // Toolbar: Top, Bottom, Fit, Apart slider, and Clearance -> 1 set_clearance edit (1 undo step).
    findBtn(el20, "Top").click();
    assert.deepEqual([v20.camera().yaw, v20.camera().pitch], [-90, 90]);
    findBtn(el20, "Bottom").click();
    assert.deepEqual([v20.camera().yaw, v20.camera().pitch], [90, -90]);
    findBtn(el20, "Fit").click();
    assert.ok(v20.camera().dist > 0);
    const apartSlider = el20.querySelector(".asm-apart-slider");
    assert.ok(apartSlider, "toolbar renders Apart slider");
    const origSpan = v20.scene().box[3] - v20.scene().box[0];
    apartSlider.value = "50"; apartSlider.dispatch("input");
    const explodedSpan = v20.scene().box[3] - v20.scene().box[0];
    assert.ok(explodedSpan > origSpan, "Apart slider spreads boards apart in 3D scene");
    apartSlider.value = "0"; apartSlider.dispatch("input");
    assert.ok(Math.abs((v20.scene().box[3] - v20.scene().box[0]) - origSpan) < 1e-6, "returning Apart slider to 0 restores positions");
    const gapInput = el20.querySelector(".asm-mm input");
    assert.ok(gapInput, "toolbar renders clearance input inside .asm-mm");
    gapInput.value = "2.5"; gapInput.dispatch("change");
    await tab20.lastEdit;
    assert.equal(tab20.editLog.length, 1, "clearance change is 1 edit (1 undo step)");
    assert.deepEqual(tab20.editLog[0], [{op: "set_clearance", gap: 2.5, severity: "warning"}]);
    assert.equal(globalThis.WaffleProjectRules.betweenBoards(p20).gap, 2.5);
    v1.close(); v20.close();
  }

  // ---- 2. Empty state ("Place first board at origin") & unplaced "No position" list (never drawn at origin!)
  {
    const card = D.project("Plate", []); boardOf(card).outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
    const p = A.project("Unplaced");
    S.edit(p, {op: "add_board", name: "First", project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
    S.edit(p, {op: "add_board", name: "Second", project: D.about(card), pcb: boardOf(card).id, revision: "working", variant: null});
    const tab = makeTab(p, [card]); await tab.sync();
    const el = makeEl("div"), v = V3.open(el, tab); await v.ready();
    assert.equal(v.scene(), null, "0 posed boards: nothing drawn at origin");
    const placeFirstBtn = findBtn(el, "Place first board at origin");
    assert.ok(placeFirstBtn, "empty state renders Place first board at origin button");
    placeFirstBtn.click();
    await tab.lastEdit;
    await v.rebuild();
    assert.equal(tab.editLog.length, 1);
    assert.deepEqual(tab.editLog[0][0].pose, {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]});
    assert.ok(v.scene() && v.stats().instances === 1, "only the 1 placed board is drawn; unplaced Second is never drawn at origin");
    assert.ok(el.querySelectorAll(".ui-section-head").some(h => h.textContent.includes("No position")), "unplaced Second listed under No position");
    assert.ok(el.querySelectorAll(".ui-row").some(r => r.textContent.includes("Second")), "unplaced board name shown");
    v.close();
  }

  // ---- 3. Picking moved/turned board + translucent enclosure + clearance findings pins + bidirectional tab.choose + Properties sections (Fit, Position, Seat)
  {
    const pA = D.project("Base", [{...D.land("1", 10, 10, "N"), layer: "Top"}, {...D.land("2", 16, 10, "N"), layer: "Top"}]);
    boardOf(pA).outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    const encStep = globalThis.WaffleSTEP.export(D.project("Enc", []), null, {deterministic: true});
    boardOf(pA).mcad = {enclosure: {name: "Lid", text: encStep, offset: [0, 0, 0], rz: 0}};
    publish(pA, "J", [contact("1", "", boardOf(pA).items[0].id), contact("2", "", boardOf(pA).items[1].id)]);
    const pB = D.project("Moved", [{...D.land("1", 10, 10, "N"), layer: "Bottom"}, {...D.land("2", 16, 10, "N"), layer: "Bottom"}]);
    boardOf(pB).outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
    publish(pB, "J", [contact("1", "", boardOf(pB).items[0].id), contact("2", "", boardOf(pB).items[1].id)]);

    const prod = A.project("PickAndFit");
    S.edit(prod, {op: "add_board", name: "Base", project: D.about(pA), pcb: boardOf(pA).id, revision: "working", variant: null});
    S.edit(prod, {op: "add_board", name: "Moved", project: D.about(pB), pcb: boardOf(pB).id, revision: "working", variant: null});
    const baseId = idOf(prod, "instance", "Base"), movedId = idOf(prod, "instance", "Moved");
    const kids = D.load(prod, [pA, pB]);
    const [fA, fB] = [D.faceOf(pA, "J"), D.faceOf(pB, "J")];
    S.edit(prod, {op: "connect", name: "M1", from: [baseId, fA.id], to: [movedId, fB.id], pins: fA.contacts.map((c, i) => ({from: c.id, to: fB.contacts[i].id}))}, kids);
    // Place Base at origin, Moved rotated 90 degrees about X and translated to (80, 0, 20).
    S.edit(prod, {op: "place", instance: baseId, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
    S.edit(prod, {op: "place", instance: movedId, pose: {datum: null, on: null, at: [80, 0, 20], turn: [90, 0, 0]}});
    const tab = makeTab(prod, [pA, pB]); await tab.sync();
    const el = makeEl("div"), v = V3.open(el, tab); await v.ready();
    // Ray straight onto the moved/turned board at (95, -5, 10): hits Moved (solid board), misses origin!
    const hitMoved = V3.pickScene(v.scene(), [95, -50, 10], [0, 1, 0]);
    assert.equal(hitMoved.inst?.id, movedId, "picking hits moved & 90°-rotated board at its transformed world position");
    // Ray onto Base at (15, -10, 50) looking down through its translucent enclosure hits Base solid board!
    const hitBase = V3.pickScene(v.scene(), [15, -10, 50], [0, 0, -1]);
    assert.equal(hitBase.inst?.id, baseId, "solid board wins over translucent enclosure");
    assert.equal(hitBase.inst?.kind, "board");

    // Bidirectional selection: tab.choose updates 3D tint; clicking a clearance finding pin selects offending board!
    tab.choose({kind: "instance", id: movedId});
    const movedInst = v.scene().batches.flatMap(b => b.instances).find(x => x.id === movedId);
    const tintedRgba = [...movedInst.rgba];
    tab.choose(null);
    assert.notDeepEqual(movedInst.rgba, tintedRgba, "tab.choose visibly tints selected board in 3D");

    // Clearance finding pin at 3D location:
    tab.set({fit: {complete: true, gap: 1, mates: [{mate: idOf(prod, "mate", "M1"), height: [2.5, 2.5], compression: 0}],
      findings: [{kind: "boards-collide", severity: "Error", text: "Base and Moved collide.", at: [15, -10, 1], ends: [{instance: baseId}, {instance: movedId}]}]}});
    v.renderNow();
    assert.equal(v.stats().pins, 1, "clearance finding rendered as 3D-projected pin");
    const pinBtn = el.querySelectorAll("button").find(b => b.title === "Base and Moved collide.");
    assert.ok(pinBtn, "finding pin carries finding text");
    pinBtn.click();
    assert.deepEqual(tab.state.chosen, {kind: "instance", id: baseId}, "clicking finding pin selects offending board");

    // Properties sections(tab, instance): .asm-cols wrapper holding [Position, Fit], plus Seat from connection!
    const secs = V3.sections(tab, movedId);
    assert.equal(secs.length, 1, "returns single .asm-cols wrapper");
    assert.equal(secs[0].className, "asm-cols");
    const [posSec, fitSec] = secs[0].children;
    assert.ok(posSec && fitSec, ".asm-cols contains Position and Fit sections");
    assert.ok(allText(fitSec).includes("Base and Moved collide"), "Fit section shows clearance finding");
    assert.ok(allText(fitSec).includes("2.5 mm"), "Fit section shows mate height");
    const seatBtn = findBtn(posSec, "Seat");
    assert.ok(seatBtn, "Position section includes Seat from connection button");
    const beforeEdits = tab.editLog.length;
    seatBtn.click();
    for (let k = 0; k < 6; k++) await Promise.resolve();
    await tab.lastEdit;
    assert.equal(tab.editLog.length, beforeEdits + 1, "Seat commits one place edit");
    assert.equal(tab.editLog.at(-1)[0].op, "place");
    assert.equal(tab.editLog.at(-1)[0].instance, movedId);

    // Seat session guard: bumping authored revision while assembly.seat is in flight suppresses stale place edit!
    const origSeatAsk = tab.reader.ask;
    let releaseSeat = null;
    tab.reader.ask = (w, inp, o) => {
      if (w !== "assembly.seat") return origSeatAsk(w, inp, o);
      return new Promise(resolve => { releaseSeat = () => resolve(origSeatAsk(w, inp, o)); });
    };
    const staleBefore = tab.editLog.length;
    seatBtn.click();
    assert.ok(releaseSeat, "Seat started async assembly.seat request");
    tab.host.bump();
    releaseSeat();
    for (let k = 0; k < 8; k++) await Promise.resolve();
    assert.equal(tab.editLog.length, staleBefore, "stale Seat response after revision change commits no edit");
    assert.equal(tab.infoLog.at(-1), "assembly.changed", "and says so");
    tab.reader.ask = origSeatAsk;

    // Finding 6: Waived clearance findings do NOT render 3D danger pins, danger toolbar badge, Fit danger badge, or red board tints!
    S.edit(prod, {op: "place", instance: movedId, pose: {datum: null, on: null, at: [5, 0, 0], turn: [0, 0, 0]}});
    const realFit = F.clearance(prod, D.load(prod, [pA, pB]), {variant: null});
    const collideRaws = realFit.findings.filter(f => f.kind === "boards-collide" || f.kind === "boards-close");
    assert.ok(collideRaws.length >= 1, "real clearance reports boards-collide");
    tab.set({fit: realFit});
    v.renderNow();
    const unwaivedPins = v.stats().pins;
    assert.ok(unwaivedPins >= 1, "unwaived collision renders pin(s)");
    const baseInst = v.scene().batches.flatMap(b => b.instances).find(x => x.id === baseId && x.kind === "board");
    const dangerRgba = [...baseInst.rgba];
    assert.ok(el.querySelectorAll(".ui-badge").some(b => b.dataset.tone === "danger"), "toolbar shows danger badge before waiver");
    const waivedEntries = [];
    for (const raw of realFit.findings) {
      const fv = globalThis.WaffleAssemblyFindings.finding(raw);
      if (fv && !fv.final) { globalThis.WaffleWaivers.waive(prod, fv, {note: "Intentional mechanical overlap"}); waivedEntries.push({violation: fv}); }
    }
    tab.set({findings: {active: [], waived: waivedEntries}});
    v.renderNow();
    assert.equal(v.stats().pins, 0, "waived clearance findings hide all 3D pins");
    assert.equal(el.querySelectorAll(".ui-badge").some(b => b.dataset.tone === "danger"), false, "waived findings clear toolbar danger badge");
    assert.notDeepEqual(baseInst.rgba, dangerRgba, "waived findings clear red danger tint on board");
    assert.ok(allText(V3.sections(tab, baseId)[0].children[1]).includes("Clear"), "Fit section shows Clear when findings are waived");

    // Finding 9: Seat refusal (circular dependency: Moved stands on Base -> seating Base refuses) is caught cleanly via tab.host.info with zero unhandled Promise rejection!
    S.edit(prod, {op: "place", instance: movedId, pose: {datum: null, on: {instance: baseId, contact: fA.contacts[0].id}, at: [0, 0, 2], turn: [0, 0, 0]}});
    await tab.sync();
    let unhandled = null;
    const onUnhandled = err => { unhandled = err; };
    if (typeof process !== "undefined" && process.on) process.on("unhandledRejection", onUnhandled);
    try {
      const baseSecs = V3.sections(tab, baseId);
      const baseSeatBtn = findBtn(baseSecs[0].children[0], "Seat");
      assert.ok(baseSeatBtn, "Base Position section has Seat button");
      tab.infoLog.length = 0;
      baseSeatBtn.click();
      await new Promise(r => setTimeout(r, 20));
      assert.equal(unhandled, null, "Seat refusal causes no unhandled Promise rejection");
      assert.ok(tab.infoLog.some(msg => /stands on|Place/i.test(msg)), "Seat refusal surfaced via tab.host.info: " + JSON.stringify(tab.infoLog));
    } finally {
      if (typeof process !== "undefined" && process.off) process.off("unhandledRejection", onUnhandled);
    }
    v.close();
  }

  // ---- 4. Routed flat ribbon cable + W8 loose part in 3D scene & picking + Finding 7 (loose-part collision pin selects {kind:"part"})
  {
    const C = require("../support/cable-demo.cjs"), TEN = C.header(10);
    const bA = C.board("A", TEN), bB = C.board("B", TEN);
    const rc = C.product({A: bA, B: bB});
    rc.place("A", [0, 0, 0]).place("B", [90, 0, 0]); rc.describe("A", {entry: "up"}); rc.describe("B", {entry: "up"});
    const runId = rc.cable("W1", {kind: "ribbon"}, [["A", {face: "back", stripe: "first", along: 0}], ["B", {face: "back", stripe: "first", along: 110}]]);
    S.edit(rc.p, {op: "add_part", name: "Spacer", part: {comment: "Brass", mpn: "SP-1", manufacturer: "Keystone"}, quantity: 1,
      pose: {datum: null, on: null, at: [45, -10, 5], turn: [0, 0, 0]}, body: {shape: "box", size: [4, 4, 6]}}, rc.children);
    const partId = idOf(rc.p, "part", "Spacer");
    const tab = makeTab(rc.p, [bA, bB]); await tab.sync();
    const el = makeEl("div"), v = V3.open(el, tab); await v.ready();
    assert.ok(v.scene().batches.some(b => b.kind === "strip"), "routed ribbon strip present in 3D scene");
    assert.ok(v.scene().batches.some(b => b.kind === "socket"), "IDC sockets present in 3D scene");
    assert.ok(v.scene().batches.some(b => b.kind === "part"), "W8 loose part present in 3D scene");
    const cableInst = v.scene().batches.flatMap(b => b.instances).find(x => x.kind === "strip");
    assert.deepEqual(V3.nextPickTarget(cableInst, null), {kind: "run", id: runId}, "clicking a cable selects its run");
    const partInst = v.scene().batches.flatMap(b => b.instances).find(x => x.kind === "part");
    assert.deepEqual(V3.nextPickTarget(partInst, null), {kind: "part", id: partId}, "clicking a loose part selects its part");
    // Finding 7: clicking a 3D clearance pin for a loose-part collision selects {kind: "part", id: partId}.
    tab.set({fit: {complete: true, gap: 1, mates: [],
      findings: [{kind: "boards-collide", key: "loose-hit", severity: "Error", text: "Spacer collides with A.", at: [45, -10, 5],
        ends: [{instance: partId, part: partId, loose: true}, {instance: idOf(rc.p, "instance", "A")}]}]}});
    v.renderNow();
    const loosePin = el.querySelectorAll("button").find(b => b.title === "Spacer collides with A.");
    assert.ok(loosePin, "loose-part collision pin rendered");
    loosePin.click();
    assert.deepEqual(tab.state.chosen, {kind: "part", id: partId}, "clicking loose-part collision pin selects {kind: part}");
    v.close();
  }

  // ---- 5. Nested module 1st-click module / 2nd-click board + Finding 8 (folded overlays 1..N & module Fit section) + Finding 11 (variant passed to reader.models)
  {
    N.modules(true);
    const d = N.build();
    const tab = makeTab(d.product, d.owners, {variant: {id: d.ids.us, name: "US"}});
    const modelCalls = [];
    tab.reader.models = async (product, opts) => { modelCalls.push(opts); return {models: 0, enclosures: 0}; };
    await tab.sync();
    const el = makeEl("div"), v = V3.open(el, tab); await v.ready();
    assert.ok(modelCalls.length >= 1 && modelCalls[0].variant === d.ids.us, "assembly-3d passes active variant to reader.models");
    assert.ok(v.stats().instances >= 10, "nested product builds all boards");
    const nestedPath = d.ids.modules[0] + "/" + d.inside.carrier;
    const nestedInst = v.scene().batches.flatMap(b => b.instances).find(x => x.id === nestedPath);
    assert.ok(nestedInst, "nested board present in 3D scene");
    // 1st click chooses module; 2nd click chooses board inside module!
    const click1 = V3.nextPickTarget(nestedInst, null);
    assert.deepEqual(click1, {kind: "instance", id: d.ids.modules[0]}, "1st click on board inside module selects module");
    const click2 = V3.nextPickTarget(nestedInst, click1);
    assert.deepEqual(click2, {kind: "instance", id: nestedPath}, "2nd click advances into board inside module");
    // Nested board Position section is read-only and names the deciding module!
    const nestedSecs = V3.sections(tab, nestedPath);
    assert.equal(nestedSecs.length, 1);
    assert.equal(nestedSecs[0].className, "asm-cols");
    const [nestedPos] = nestedSecs[0].children;
    assert.ok(allText(nestedPos).includes("Decided in"), "nested board Position section names deciding module");
    assert.equal(findBtn(nestedPos, "Clear position"), undefined, "nested board Position section has no edit button");

    // Finding 8a: Folded module finding tints AND places pins on ALL copies 1..4 (not just copy 1)!
    const carrierPaths = d.ids.modules.map(m => m + "/" + d.inside.carrier);
    const carrierInsts = carrierPaths.map(p => v.scene().batches.flatMap(b => b.instances).find(x => x.id === p && x.kind === "board"));
    const baseColors = carrierInsts.map(x => [...x.rgba]);
    const p1Pos = F.poses(d.product, d.children, {variant: d.ids.us}).matrices.get(carrierPaths[0]).slice(12, 15);
    tab.set({fit: {complete: true, gap: 1, mates: [], findings: [{
      kind: "boards-collide", key: "folded-mod-hit", severity: "Error", text: "Sensor module: Carrier and Sensor collide. At 4 places.",
      at: p1Pos, owner: {project: d.module.id, name: "Sensor module", path: d.ids.modules[0]}, places: d.ids.modules,
      ends: [{instance: carrierPaths[0]}, {instance: d.ids.modules[0] + "/" + d.inside.sensor}]
    }]}});
    v.renderNow();
    for (let i = 0; i < 4; i++) {
      assert.notDeepEqual(carrierInsts[i].rgba, baseColors[i], "folded finding tints copy " + (i + 1) + " of 4 in 3D");
    }
    assert.equal(v.stats().pins, 4, "folded finding renders 3D pins on ALL 4 module copies");
    assert.ok(allText(V3.sections(tab, carrierPaths[2])[0].children[1]).includes("Sensor module: Carrier and Sensor collide"), "Fit section on copy 3 board shows folded finding");

    // Finding 8b: Unfolded collision between mod1/carrier and Backplane shows on parent module mod1 Fit section (NOT Clear!), while mod2 stays Clear!
    tab.set({fit: {complete: true, gap: 1, mates: [], findings: [{
      kind: "boards-collide", key: "mod1-vs-bp", severity: "Error", text: "Module 1 › Carrier collides with Backplane.",
      at: p1Pos, ends: [{instance: carrierPaths[0]}, {instance: d.ids.backplane}]
    }]}});
    const mod1Fit = V3.sections(tab, d.ids.modules[0])[0].children[1], mod2Fit = V3.sections(tab, d.ids.modules[1])[0].children[1];
    assert.ok(mod1Fit.querySelectorAll(".ui-badge").some(b => b.dataset.tone === "danger"), "Module 1 Fit section reports danger badge for child-board collision");
    assert.equal(allText(mod1Fit).includes("Clear"), false, "Module 1 Fit section does NOT falsely report Clear");
    assert.ok(allText(mod2Fit).includes("Clear"), "Unaffected Module 2 Fit section still reports Clear");
    // The position that US has of its own is the one that the scene has, and the section shows and changes that one. The base design keeps its own.
    const {reference, us} = d.ids, base = JSON.stringify(d.product["assembly." + reference].pose), panel = () => V3.sections(tab, reference)[0].children[0];
    d.edit({op: "choose", id: reference, variant: us, values: {pose: {datum: null, on: null, at: [11, 0, 0], turn: [0, 0, 0]}}}); await tab.sync();
    const x = panel().querySelectorAll("input")[0];
    assert.equal(x.value, "11");
    x.value = "12"; x.dispatch("change"); await tab.lastEdit;
    const kept = () => { const {pose, choices} = d.product["assembly." + reference]; return [JSON.stringify(pose) === base, choices[us].pose?.at[0]]; };
    assert.deepEqual(kept(), [true, 12]);
    findBtn(panel(), "Clear position").click(); await tab.lastEdit;
    assert.deepEqual(kept(), [true, undefined], "without it, US has the position of the base design");
    v.hide(); v.show(); v.close();
  }

  console.log("PASS assembly-3d: 20-copy mesh sharing, moved/nested picking, toolbar & clearance edit, findings pins, unplaced/empty state, cables, and Fit/Position/Seat sections");
});
