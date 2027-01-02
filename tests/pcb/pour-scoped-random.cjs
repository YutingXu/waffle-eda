"use strict";
// Randomised oracle for Issue #292 (scoped copper rules): edits objects in and out of every
// scope kind (InNet, InNetClass, InComponentClass, pad/via kind, keepout, room, near anchor,
// signals/tags, width/parameter comparisons, rule parameters/priorities, undo/redo) through the
// undo journal, and verifies byte-for-byte equality against a fresh full repour for:
//   1. Incremental worker mirror refills (liveWorkerSteps + scopeTable + scopeTouched + logJob)
//   2. Live tile previews (mirrorTileBoard, scheduleMirrorTileEdit, PourTiles patches, answer.all fallback)
//   3. Real WaffleLivePourClient <-> live-pour-worker.js row-delta transport (scoped-journal / journal)
// Run: node tests/pcb/pour-scoped-random.cjs [--quick]
const assert = require("node:assert/strict");
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const app = resolve(__dirname, "../../app");
const {appFileFrom} = require("../support/app-source-paths.cjs");
const {thread} = require("../support/packed-mirror.cjs");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "dfa.js",
  "query-exchange.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js"])
  require(appFileFrom(app, file));
const page = require("../support/follow.cjs").page({runs: true});
try { require(resolve(app, "engine-core.js")); } catch { /* JS core has identical integer geometry */ }

const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, PP = WafflePolygonPour, I = PP._internal;
const R = WaffleRules, Q = WaffleDesignQueryRecord, E = WaffleQueryExchange;
const DQ = WaffleDesignQuery, S = WaffleSignals, PR = WaffleProjectRules;
const quick = process.argv.includes("--quick");

function rng(seed) {
  return () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const pick = (r, list) => list[Math.floor(r() * list.length)];
let uid = 0;
const fresh = p => p + "-s" + (++uid);
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const defsCache = new WeakMap();
const defsOf = p => {
  let d = defsCache.get(p.library);
  if (!d) defsCache.set(p.library, d = new Map(p.library.map(x => [x.id, x])));
  return d;
};

function editor(project) {
  U.reset(); J.record(project);
  const history = [], future = [];
  return {
    get project() { return project; },
    edit(fn) { const before = U.mark(project); fn(project); U.checkpoint(history, future, before); J.record(project); },
    derive(fn) { fn(project); J.record(project); },
    go(n) {
      const ok = U.jump(history, future, U.mark(project), n);
      if (!ok) return false;
      project = J.root();
      return true;
    }
  };
}

function makeScopedBoard() {
  const project = A.project("Scoped random pours");
  const doc = project.documents.find(d => d.kind === "pcb");
  const sheet = project.documents.find(d => d.kind === "schematic");
  doc.outline = rect(0, 0, 80, 60);
  project.parameters = {MinTrace: {id: "p-min", unit: "mm", value: "0.25"}};

  const smdDef = {
    id: "fp-smd", kind: "component", name: "R0603",
    footprint: {name: "R0603", pads: [
      {number: "1", x: -.8, y: 0, w: .7, h: .9, shape: "rect", layer: "Top"},
      {number: "2", x: .8, y: 0, w: .7, h: .9, shape: "rect", layer: "Top"},
    ], shapes: []},
    parameters: {SeriesPins: "1-2"}
  };
  const thDef = {
    id: "fp-th", kind: "component", name: "HDR2",
    footprint: {name: "HDR2", pads: [
      {number: "1", x: -1.27, y: 0, diameter: 1.4, drill: .7, shape: "round", layer: "Multi"},
      {number: "2", x: 1.27, y: 0, diameter: 1.4, drill: .7, shape: "round", layer: "Multi"},
    ], shapes: []}
  };
  project.library.push(smdDef, thDef);

  doc.rooms = [
    {id: "hot-room", name: "HotRoom", points: rect(12, 10, 32, 30)},
    {id: "unused-room", name: "UnusedRoom", points: rect(55, 42, 72, 55)},
    {id: "auto-room", name: "AutoRoom", componentClass: "AutoRoomClass", points: rect(36, 10, 56, 28)},
  ];
  doc.componentClasses = {PowerParts: ["U_PWR", "R1"]};

  // Overlapping pours: Top GND & SIG (depends on earlier), Bottom GND & SIG
  doc.items = [
    Object.assign(PP.make(rect(2, 2, 78, 58), {layer: "Top", net: "GND", pourIndex: 0, clearance: null, removeDeadCopper: true}), {id: "poly-top-gnd"}),
    Object.assign(PP.make(rect(10, 8, 52, 42), {layer: "Top", net: "SIG", pourIndex: 1, clearance: .3, clearanceMode: "minimum", removeDeadCopper: false}), {id: "poly-top-sig"}),
    Object.assign(PP.make(rect(4, 4, 76, 56), {layer: "Bottom", net: "GND", pourIndex: 2, clearance: .1, clearanceMode: "minimum", removeDeadCopper: false}), {id: "poly-bot-gnd"}),
    Object.assign(PP.make(rect(28, 22, 70, 52), {layer: "Bottom", net: "PWR_A", pourIndex: 3, clearance: null, removeDeadCopper: false}), {id: "poly-bot-pwr"}),
    // Anchor for `near` distance rule + parts for InComponentClass & SeriesPins signals
    {id: "anchor-u1", kind: "part", def: thDef.id, layer: "Top", x: 20, y: 20, angle: 0, ref: "U1", pinNets: {1: "GND", 2: "SIG"}},
    {id: "part-pwr", kind: "part", def: smdDef.id, layer: "Top", x: 42, y: 18, angle: 0, ref: "U_PWR", pinNets: {1: "GND", 2: "PWR_A"}, parameters: {ComponentClass: "AutoRoomClass"}},
    {id: "part-series", kind: "part", def: smdDef.id, layer: "Top", x: 58, y: 14, angle: 0, ref: "R_SER", pinNets: {1: "SIG_SEED", 2: "SIG_BRIDGE"}},
    {id: "part-other", kind: "part", def: thDef.id, layer: "Top", x: 64, y: 34, angle: 0, ref: "R1", pinNets: {1: "SPECIAL_NET", 2: "GND"}},
    // Keyed tracks/vias across rooms, near-anchor radius, nets, keepout, width
    {id: "t-room", kind: "track", layer: "Top", net: "SIG", width: .2, points: [[15, 16], [28, 16]]},
    {id: "t-near", kind: "track", layer: "Top", net: "OTHER", width: .32, points: [[22, 22], [25, 22]]},
    {id: "t-width", kind: "track", layer: "Top", net: "OTHER", width: .18, points: [[34, 34], [46, 34]]},
    {id: "t-keepout", kind: "track", layer: "Top", net: "", width: .25, keepout: true, points: [[48, 14], [48, 26]]},
    {id: "t-sig", kind: "track", layer: "Top", net: "SIG_BRIDGE", width: .25, points: [[54, 18], [66, 18]]},
    {id: "v-hot", kind: "via", layer: "Multi", net: "PWR_A", x: 24, y: 26, diameter: .9, drill: .4},
    {id: "v-th", kind: "via", layer: "Multi", net: "SPECIAL_NET", x: 40, y: 24, diameter: 1.0, drill: .45},
    {id: "pad-free", kind: "pad", layer: "Top", net: "GND", x: 16, y: 40, w: 1.2, h: .8, shape: "rect"},
    // A drilled pad with a land on one layer (bored-pad-edit): a pour on another layer meets the hole.
    {id: "pad-hole", kind: "pad", layer: "Top", net: "OTHER", x: 23, y: 18, w: 1.2, h: 1.2, drill: .6, shape: "round"},
    {id: "cut-1", kind: "polygon", cutout: true, layer: "Top", points: rect(60, 44, 65, 48)},
  ];
  // Dense unchanged obstacles so preparation reuse / mending ratios are visible and verified
  for (let i = 0; i < 60; i++) {
    const x = 6 + (i % 10) * 7, y = 4 + Math.floor(i / 10) * 8.5;
    doc.items.push({id: "bg-t-" + i, kind: "track", layer: i % 2 ? "Bottom" : "Top", net: i % 5 === 0 ? "GND" : "BG" + (i % 6), width: .28, points: [[x, y], [x + 2.5, y + .6]]});
    doc.items.push({id: "bg-v-" + i, kind: "via", layer: "Multi", net: i % 4 === 0 ? "GND" : "BG" + (i % 6), x: x + 1.2, y: y + 2, diameter: .65, drill: .3});
  }
  sheet.items.push({id: "sym-pwr", kind: "part", def: smdDef.id, link: "L_PWR", x: 0, y: 0, parameters: {ComponentClass: "SheetClass"}});

  S.attach(project);
  S.edit(project, store => {
    store.tags.push({name: "Wide"});
    store.signals.push({id: "sig-crit", name: "CriticalSig", kind: "single", tags: ["Wide"], legs: [{nets: ["SIG_SEED"]}]});
  });

  PR.edit(project, book => {
    const templates = R.create().list;
    const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
    const connBase = book.list.find(r => r.type === "polygonConnect") || templates.find(r => r.type === "polygonConnect");
    const widthBase = book.list.find(r => r.type === "width") || templates.find(r => r.type === "width");
    base.gap = 0.2;
    base.priority = 20;
    const all = Q.selector("all");
    const anchoredNear = () => DQ.bind("object near U1 within 3.2 mm", DQ.context(project, doc)).record;
    const paramThin = () => DQ.bind("track where width < project.MinTrace", DQ.context(project, doc)).record;
    book.list.push(
      // Below the wider ones after it, and so below the least clearances of the two minimum pours too (rules.js replaces).
      {...base, id: "r-low", name: "Low", priority: 1, gap: 0.08, scope: Q.selector("net", "BG1"), scope2: all},
      {...base, id: "r-net", name: "Special Net", priority: 2, gap: 0.65, scope: Q.selector("net", "SPECIAL_NET"), scope2: all},
      {...base, id: "r-netclass", name: "HV Class", priority: 3, gap: 0.85, scope: Q.selector("netclass", "HighVolt"), scope2: all},
      {...base, id: "r-compclass", name: "Power Comp Class", priority: 4, gap: 0.75, scope: Q.selector("componentclass", "PowerParts"), scope2: all},
      {...base, id: "r-autoroom", name: "Auto Room Comp Class", priority: 5, gap: 0.6, scope: Q.selector("componentclass", "AutoRoom"), scope2: all},
      {...base, id: "r-via", name: "Via Kind", priority: 6, gap: 0.45, scope: Q.create("via"), scope2: all},
      {...base, id: "r-pad", name: "SMD Pad", priority: 7, gap: 0.5, scope: E.fromClassic("IsPad").scope, scope2: all},
      {...base, id: "r-keepout", name: "Keepout", priority: 8, gap: 0.95, scope: Q.create("keepout"), scope2: all},
      {...base, id: "r-room", name: "Hot Room", priority: 9, gap: 1.05, scope: E.fromClassic("InRoom('HotRoom')").scope, scope2: all},
      {...base, id: "r-near", name: "Near Anchor", priority: 10, gap: 0.9, scope: anchoredNear(), scope2: all},
      {...base, id: "r-param", name: "Thin Traces", priority: 11, gap: 0.55, scope: paramThin(), scope2: all},
      {...base, id: "r-signal", name: "Critical Signal", priority: 12, gap: 0.8, scope: Q.selector("signal", "CriticalSig"), scope2: all},
      {...base, id: "r-tag", name: "Wide Tag", priority: 13, gap: 0.7, scope: Q.selector("tag", "Wide"), scope2: all},
      {...connBase, id: "r-conn-comp", name: "Direct PowerParts", enabled: true, priority: 1,
        scope: Q.selector("componentclass", "PowerParts"), style: "direct"},
      {...connBase, id: "r-conn-via", name: "Relief Vias HV", enabled: true, priority: 2,
        scope: Q.selector("netclass", "HighVolt"), style: "relief", airGap: 0.3, conductorWidth: 0.25, angle: 45, kinds: {}},
      {...widthBase, id: "r-width-hv", name: "HV Width", enabled: true, priority: 1,
        scope: Q.selector("netclass", "HighVolt"), min: 0.2, preferred: 0.3, max: 1.0}
    );
  });
  R.store(doc, project, {...R.stored(doc, project), netClasses: {HighVolt: ["PWR_A", "PWR_B"]}});
  return project;
}

function holder() {
  const table = I.scopeTable();
  const hold = {log: null, unlisted: false};
  let jobs = 0;
  return (area, doc, defs, project, extra, unlisted = false) => {
    Object.assign(area, extra);
    const ids = area.changedItems instanceof Set && Array.isArray(area.dirtyBoxes) ? area.changedItems : null;
    const items = new Map();
    delete area.narrowed; delete area.since;
    if (ids) for (const i of doc.items) if (ids.has(i.id)) items.set(i.id, i);
    const touched = table ? I.scopeTouched(table, doc, defs, project, ids ? {ids, items} : null, {project, ruleSet: extra?.ruleSet}) : null;
    if (touched) { for (const id of touched) ids.add(id); area.narrowed = true; }
    hold.unlisted = unlisted;
    I.logJob(hold, area, ++jobs, doc, defs, id => { const k = doc.items.findIndex(i => i.id === id); return k < 0 ? null : k; });
  };
}

function keptMirror() {
  let mirror = null, order = 0, unlisted = false;
  const rows = new Map(), hold = holder(), basis = new Map(), clone = v => JSON.parse(JSON.stringify(v));
  return {
    of(doc, ids) {
      if (!mirror || !ids) {
        rows.clear();
        const copy = {};
        for (const k of Object.keys(doc)) if (k !== "items" && k !== "pcbDrawing") copy[k] = clone(doc[k]);
        mirror = {...copy, items: doc.items.map(i => { const m = clone(i); rows.set(i.id, m); return m; })};
        order++; basis.clear();
        return mirror;
      }
      if (mirror.items.length === doc.items.length && doc.items.every((i, k) => mirror.items[k].id === i.id)) {
        doc.items.forEach((i, k) => { if (ids.has(i.id)) { const m = clone(i); rows.set(i.id, m); mirror.items[k] = m; } });
      } else {
        mirror.items = doc.items.map(i => {
          let m = rows.get(i.id);
          if (!m || ids.has(i.id)) { m = clone(i); rows.set(i.id, m); }
          return m;
        });
        order++;
      }
      return mirror;
    },
    hold(area, board, defs, project, extra) {
      const at = new Map(board.items.map((i, k) => [i.id, k]));
      hold(area, board, defs, project, {basis, order, position: id => at.get(id), rowBoxes: Array.isArray(area.dirtyBoxes), ...extra}, unlisted);
      unlisted = false;
    },
    invalidateOuter() { unlisted = true; basis.clear(); }
  };
}

function workerRefill(ed, doc, mirror, area, mirrorSignatures, keeper, scoped) {
  const defs = defsOf(ed.project), polygons = {};
  let jobs = 0, v;
  for (let useArea = area; ; useArea = {sessions: area.sessions, dirtyBoxes: [], changedItems: new Set()}) {
    if (scoped && useArea.changedItems) mirror.items = mirror.items.slice();
    const project = {...ed.project, documents: ed.project.documents.map(d => d === doc ? mirror : d)};
    mirror.pcbDrawing = doc.pcbDrawing;
    if (doc.sourcePourSignature) mirror.sourcePourSignature = doc.sourcePourSignature;
    else delete mirror.sourcePourSignature;
    const held = I.heldRules(mirror, {project});
    keeper.hold(useArea, mirror, defs, project, {ruleSet: held.ruleSet});
    const g = I.liveWorkerSteps(mirror, defs, {project, known: new Set(), failed: {}, area: useArea, mirrorSignatures, ruleSet: held.ruleSet});
    let x = g.next();
    while (!x.done) x = x.value?.task ? g.next(I.core.solve(x.value.task)) : g.next();
    v = x.value; jobs++;
    assert.ok(!v.unsupported, "scoped board supported in liveWorkerSteps");
    if (v.drawing) ed.derive(() => {
      const drawing = doc.pcbDrawing ||= {annotations: {}};
      for (const key of ["importedPourSignature", "sourceHatchSignature", "pourSignatures", "pourSignatureVersion"]) {
        if (Object.hasOwn(v.drawing, key)) drawing[key] = v.drawing[key]; else delete drawing[key];
      }
      WaffleCopper.setUnverified(drawing, v.unverified);
      if (v.drawing.pours) drawing.pours = v.drawing.pours; else delete drawing.pours;
      if (v.stamp) doc.sourcePourSignature = v.stamp; else delete doc.sourcePourSignature;
    });
    Object.assign(polygons, v.stats?.polygons || {});
    if (!v.next?.length) break;
    assert.ok(jobs < 12, "dependency chain bounded");
  }
  return {jobs, polygons, failed: v.failed || []};
}

function scopedOps(docOf) {
  const nudge = (r, s = 3) => (r() - .5) * s;
  const mutableItems = ed => docOf(ed).items.filter(i => i.kind !== "polygon");
  const tracks = ed => docOf(ed).items.filter(i => i.kind === "track");
  const vias = ed => docOf(ed).items.filter(i => i.kind === "via");
  const parts = ed => docOf(ed).items.filter(i => i.kind === "part");
  const itemById = (ed, id) => docOf(ed).items.find(i => i.id === id);

  return [
    // InNet & InNetClass: flip net in/out of SPECIAL_NET, HighVolt (PWR_A/PWR_B), SIG_BRIDGE, GND
    ["net-toggle", (ed, r) => {
      const it = pick(r, [...tracks(ed), ...vias(ed)].filter(i => !/^bg-/.test(i.id)));
      if (!it) return false;
      ed.edit(() => { it.net = pick(r, ["SPECIAL_NET", "PWR_A", "PWR_B", "SIG_BRIDGE", "GND", "SIG", "OTHER"]); });
      return true;
    }],
    // InComponentClass via user doc.componentClasses
    ["comp-class-doc", (ed, r) => {
      const d = docOf(ed), p = pick(r, parts(ed));
      if (!p) return false;
      ed.edit(() => {
        const list = d.componentClasses.PowerParts = (d.componentClasses.PowerParts || []).slice();
        const k = list.indexOf(p.ref);
        if (k >= 0) list.splice(k, 1); else list.push(p.ref);
      });
      return true;
    }],
    // InComponentClass via part.ref & automatic room ComponentClass parameter
    ["comp-class-part", (ed, r) => {
      const p = pick(r, parts(ed));
      if (!p) return false;
      ed.edit(() => {
        if (r() < .5) p.ref = pick(r, ["U1", "U_PWR", "R1", "R_SER", "U_OTHER"]);
        else p.parameters = {...(p.parameters || {}), ComponentClass: p.parameters?.ComponentClass === "AutoRoomClass" ? "Plain" : "AutoRoomClass"};
      });
      return true;
    }],
    // Signal / Tag via SeriesPins pinNets & store signals/tags
    ["signal-pinNets", (ed, r) => {
      const p = itemById(ed, "part-series") || pick(r, parts(ed));
      if (!p) return false;
      ed.edit(() => {
        const alt = p.pinNets?.[1] === "SIG_SEED" ? "OTHER_SEED" : "SIG_SEED";
        p.pinNets = {1: alt, 2: pick(r, ["SIG_BRIDGE", "PWR_B", "OTHER"])};
      });
      return true;
    }],
    ["signal-store", (ed, r) => {
      ed.edit(proj => S.edit(proj, store => {
        const sig = store.signals[0];
        if (sig) sig.legs[0].nets[0] = sig.legs[0].nets[0] === "SIG_SEED" ? "OTHER" : "SIG_SEED";
      }));
      return true;
    }],
    // Keepout edits (property toggle + keepout item add/move)
    ["keepout-toggle", (ed, r) => {
      const it = pick(r, mutableItems(ed).filter(i => i.kind === "track" || i.kind === "via"));
      if (!it) return false;
      ed.edit(() => {
        const k = pick(r, [true, false, {tracks: true}, undefined]);
        if (k === undefined) delete it.keepout; else it.keepout = k;
      });
      return true;
    }],
    // Pad / Via kind edits + track width crossing project.MinTrace
    ["width-cross-param", (ed, r) => {
      const t = pick(r, tracks(ed));
      if (!t) return false;
      ed.edit(() => { t.width = pick(r, [.12, .18, .25, .32, .5]); });
      return true;
    }],
    ["via-pad-edit", (ed, r) => {
      const it = pick(r, docOf(ed).items.filter(i => i.kind === "via" || i.kind === "pad"));
      if (!it) return false;
      ed.edit(() => {
        if (it.kind === "via") { it.x += nudge(r, 4); it.y += nudge(r, 4); it.diameter = pick(r, [.65, .9, 1.2]); }
        else { it.x += nudge(r, 4); it.layer = pick(r, ["Top", "Bottom"]); }
      });
      return true;
    }],
    // A drilled pad moves, across the room and the anchor's reach too, loses its drill, or its land goes to another layer
    // or to all of them.
    ["bored-pad-edit", (ed, r) => {
      const it = itemById(ed, "pad-hole");
      ed.edit(() => {
        if (r() < .6) { it.x = 14 + r() * 24; it.y = 12 + r() * 20; }
        else { it.layer = pick(r, ["Top", "Bottom", "Inner 1", "Multi"]); it.drill = pick(r, [0, .6, 1]); }
      });
      return true;
    }],
    // Move items across InRoom('HotRoom') & near anchor reach
    ["move-across-room-near", (ed, r) => {
      const t = pick(r, [itemById(ed, "t-room"), itemById(ed, "t-near"), ...tracks(ed)].filter(Boolean));
      if (!t) return false;
      ed.edit(() => {
        const dx = nudge(r, 12), dy = nudge(r, 10);
        t.points = t.points.map(([x, y]) => [Math.max(4, Math.min(76, x + dx)), Math.max(4, Math.min(56, y + dy))]);
      });
      return true;
    }],
    // Move the `near` anchor U1 (touches unedited nearby tracks/vias via scopeTouched!)
    ["move-near-anchor", (ed, r) => {
      const u1 = itemById(ed, "anchor-u1");
      if (!u1) return false;
      ed.edit(() => {
        u1.x = Math.max(8, Math.min(70, u1.x + nudge(r, 8)));
        u1.y = Math.max(8, Math.min(50, u1.y + nudge(r, 8)));
      });
      return true;
    }],
    // Room geometry edits (HotRoom vs UnusedRoom)
    ["room-move", (ed, r) => {
      const d = docOf(ed), target = r() < .65 ? d.rooms.find(x => x.name === "HotRoom") : d.rooms.find(x => x.name === "UnusedRoom");
      if (!target) return false;
      ed.edit(() => {
        const dx = nudge(r, 6), dy = nudge(r, 6);
        target.points = target.points.map(([x, y]) => [x + dx, y + dy]);
      });
      return true;
    }],
    // Project parameter edit (`MinTrace`)
    ["param-edit", (ed, r) => {
      ed.edit(proj => { proj.parameters = {...(proj.parameters || {}), MinTrace: {...proj.parameters.MinTrace, value: pick(r, ["0.15", "0.25", "0.4"])}}; });
      return true;
    }],
    // Rule gap, enable, priority swap, netClasses & polygonConnect edits
    ["rule-param-priority", (ed, r) => {
      ed.edit(proj => {
        const d = docOf(ed), stored = R.stored(d, proj), hv = stored.netClasses?.HighVolt || ["PWR_A", "PWR_B"];
        const mode = Math.floor(r() * 4);
        if (mode === 3) {
          R.store(d, proj, {...stored, netClasses: {...stored.netClasses, HighVolt: hv.includes("SIG") ? ["PWR_A", "PWR_B"] : ["PWR_A", "PWR_B", "SIG"]}});
          return;
        }
        PR.edit(proj, book => {
          const cls = book.list.filter(x => x.type === "clearance" && !Q.isAll(x.scope));
          const target = pick(r, cls);
          if (!target) return;
          if (mode === 0) target.gap = pick(r, [0.35, 0.65, 0.95, 1.2]);
          else if (mode === 1) target.enabled = target.enabled === false;
          else if (mode === 2) target.priority = 1 + Math.floor(r() * 25);
          const conn = book.list.find(x => x.type === "polygonConnect");
          if (conn && r() < .35) conn.style = pick(r, ["direct", "relief"]);
        });
      });
      return true;
    }],
    // Add & delete items
    ["add-via-or-track", (ed, r) => {
      const d = docOf(ed);
      ed.edit(() => {
        if (r() < .5) d.items.push({id: fresh("v"), kind: "via", layer: "Multi", net: pick(r, ["SPECIAL_NET", "PWR_A", "GND", "OTHER"]), x: 10 + r() * 55, y: 10 + r() * 40, diameter: .8, drill: .35});
        else d.items.push({id: fresh("t"), kind: "track", layer: pick(r, ["Top", "Bottom"]), net: pick(r, ["SIG_BRIDGE", "PWR_A", "OTHER"]), width: pick(r, [.15, .3]), keepout: r() < .2, points: [[14 + r() * 35, 12 + r() * 30], [18 + r() * 35, 14 + r() * 30]]});
      });
      return true;
    }],
    ["delete-temp-item", (ed, r) => {
      const d = docOf(ed), cand = d.items.filter(i => /-s\d+$/.test(i.id));
      if (!cand.length) return false;
      const it = pick(r, cand);
      ed.edit(() => { d.items.splice(d.items.indexOf(it), 1); });
      return true;
    }],
    ["undo", ed => ed.go(-1)],
    ["redo", ed => ed.go(1)],
  ];
}

function assertTileCoverageExact(doc, defs, project) {
  const fresh = PP.repourAll(doc, defs, {project, reuse: false}).regions;
  const display = PP.displayPours(doc);
  const covers = (rings, x, y) => rings.reduce((inside, ring) => I.pointInRing(x, y, ring) === 1 ? !inside : inside, false);
  const previewAt = (regions, polyId, x, y) => {
    const onPour = regions.filter(r => r.polygon === polyId);
    const patch = onPour.find(r => r.patch)?.patch;
    if (patch?.rects.some(([l, t, r, b]) => x > l && x < r && y > t && y < b))
      return covers([...patch.tiles.values()].flat(), x, y);
    return onPour.some(r => !r.patch && covers(PP.rings(r), x, y));
  };
  let checkedPatches = 0;
  for (const r of display) {
    if (!r.patch) continue;
    checkedPatches++;
    const patch = r.patch;
    const {gx0, gy0, TS, cols, rows, S: scale, ox, oy} = patch.grid;
    for (const t of patch.shown) {
      const c = t % cols, row = (t - c) / cols;
      const x0 = (gx0 + c * TS) / scale + ox, y0 = (gy0 + row * TS) / scale + oy;
      const x1 = (gx0 + (c + 1) * TS) / scale + ox, y1 = (gy0 + (row + 1) * TS) / scale + oy;
      for (const fx of [0.23, 0.51, 0.79]) for (const fy of [0.27, 0.53, 0.81]) {
        const x = x0 + (x1 - x0) * fx, y = y0 + (y1 - y0) * fy;
        const pVal = previewAt(display, r.polygon, x, y);
        const fVal = previewAt(fresh, r.polygon, x, y);
        assert.equal(pVal, fVal, `tile preview matches full repour on ${r.polygon} at (${x.toFixed(2)}, ${y.toFixed(2)})`);
      }
    }
  }
  assert.ok(checkedPatches > 0, "at least one tile patch checked");
}

function runWorkerRandomOracle(seed, steps) {
  const proj = makeScopedBoard();
  const ed = editor(proj), docOf = e => e.project.documents.find(d => d.kind === "pcb");
  const keeper = keptMirror();
  const area = {sessions: new Map(), dirtyBoxes: null, changedItems: null};
  const mirrorSignatures = new WeakMap();
  const list = scopedOps(docOf), r = rng(seed);
  const stats = {mended: 0, stands: 0, full: 0, totalOps: new Set()};

  let at = J.changed(docOf(ed)).seq, boxes = new Map(), lastV = J.documentVersions(docOf(ed), ed.project, true);
  const stableVersions = (a, b) => !!a && !!b && a.floor === b.floor && a.outer === b.outer &&
    a.project === b.project && a.parameters === b.parameters && a.library === b.library && a.others === b.others;
  const snapshotBoxes = () => {
    const defs = defsOf(ed.project);
    boxes = new Map(docOf(ed).items.map(i => [i.id, I.itemBox(i, defs)]));
  };
  snapshotBoxes();

  const refill = step => {
    const doc = docOf(ed), defs = defsOf(ed.project), ch = J.changed(doc, at), curV = J.documentVersions(doc, ed.project, true);
    if (!area.sessions.size || !ch.ids || !stableVersions(lastV, curV)) { area.dirtyBoxes = null; area.changedItems = null; }
    else {
      const byId = new Map(doc.items.map(i => [i.id, i]));
      area.changedItems = new Set(ch.ids);
      area.dirtyBoxes = [];
      for (const id of ch.ids) for (const b of [boxes.get(id), byId.has(id) ? I.itemBox(byId.get(id), defs) : null]) if (b) {
        if (b.every(Number.isFinite)) area.dirtyBoxes.push(b); else { area.dirtyBoxes = null; break; }
      }
    }
    at = ch.seq;
    lastV = curV;
    const scoped = I.scopedWorkerSnapshot(doc, ed.project);
    const mirror = keeper.of(doc, area.changedItems);
    const w = workerRefill(ed, doc, mirror, area, mirrorSignatures, keeper, scoped);
    for (const s of Object.values(w.polygons)) {
      const p = s?.preparedItems;
      if (p) stats[p.mended ? "mended" : p.stands ? "stands" : "full"]++;
    }
    const regions = doc.pcbDrawing?.pours || [], signatures = doc.pcbDrawing?.pourSignatures;
    const full = PP.repourAll(doc, defs, {project: ed.project, reuse: false});
    assert.equal(w.failed.length, 0, `seed ${seed} step ${step}: no failed pours`);
    assert.deepEqual(PP.inspectCopper(doc, defs, {project: ed.project}).stale, [], `seed ${seed} step ${step}: stale empty`);
    assert.deepEqual(signatures, full.signatures, `seed ${seed} step ${step}: signatures match`);
    assert.deepEqual(regions.map(x => JSON.stringify(x)), full.regions.map(x => JSON.stringify(x)), `seed ${seed} step ${step}: copper byte-identical`);
    at = J.changed(doc, at).seq;
    lastV = J.documentVersions(doc, ed.project, true);
    snapshotBoxes();
  };

  refill(0);
  for (let s = 1; s <= steps; s++) {
    let op, guard = 0;
    do op = pick(r, list); while (!op[1](ed, r) && ++guard < 30);
    stats.totalOps.add(op[0]);
    if (s === steps || r() < .85) refill(s);
  }
  assert.ok(stats.mended + stats.stands > 0, "unchanged items kept prepared shapes under scoped rules: " + JSON.stringify(stats));
  console.log(`  scoped-worker seed ${seed}: ${steps} steps byte-identical (stands=${stats.stands}, mended=${stats.mended}, full=${stats.full}, ops=${stats.totalOps.size})`);
}

function makeLiveWorkerHarness({withRaf = false, onMessage} = {}) {
  const G = globalThis;
  const saved = {Worker: G.Worker, Pool: G.WaffleWorkerPool, Host: G.WaffleNavHost, doc: G.document, raf: G.requestAnimationFrame};
  const docListeners = new Map();
  const bootstrap = `
    const {parentPort, workerData:app} = require("node:worker_threads");
    const {readFileSync} = require("node:fs");
    const {resolve} = require("node:path");
    globalThis.importScripts = (...files) => {
      for (const file of files) new Function("require", "module", readFileSync(resolve(app,"packages","pcb-pours",file),"utf8"))();
    };
    globalThis.postMessage = data => parentPort.postMessage(data);
    importScripts("live-pour-worker.js");
    parentPort.on("message", data => globalThis.onmessage({data}));
  `;
  G.document = {baseURI: "https://waffle.test/app/index.html", ...(withRaf && {addEventListener(t, fn) { docListeners.set(t, fn); }})};
  G.Worker = Worker;
  if (withRaf) G.requestAnimationFrame = f => setTimeout(() => f(Date.now()), 4);
  G.WaffleWorkerPool = {start: file => WaffleWorkerPool.script(file), script(name) {
    assert.equal(name, "packages/pcb-pours/live-pour-worker.js");
    const w = thread(bootstrap, {workerData: app});
    const client = {postMessage(data) { w.postMessage(data); }, terminate() { return w.terminate(); }};
    w.on("message", data => onMessage ? onMessage(data, client) : client.onmessage?.({data}));
    w.on("error", e => client.onerror?.(e));
    return client;
  }};
  const project = makeScopedBoard(), board = project.documents.find(d => d.kind === "pcb"), defs = defsOf(project);
  let revision = 0, drag = null, sel = [];
  const listeners = new Set(), previous = [], future = [];
  const emit = source => { revision++; for (const fn of listeners) fn({source}); };
  const host = {
    project: () => project, doc: () => board, defs: () => defs, revision: () => revision,
    ...(withRaf && {drag: () => drag, selection: () => sel}),
    on(name, fn) { if (name === "change") listeners.add(fn); }, onEdit(f, o) { return this.on("change", f, o); },
    info() {},
    edit(fn) { const before = U.mark(project); fn(); U.checkpoint(previous, future, before); J.record(project); emit(); },
    derive(fn) { fn(); J.record(project); emit("pours"); }
  };
  const wait = (ms = 2) => new Promise(r => setTimeout(r, ms));
  const until = async (pred, msg) => { for (let k = 0; k < 2000 && !pred(); k++) await wait(2); assert.ok(pred(), msg); };
  const settleLive = async label => {
    await until(() => {
      page.jobs.get("exact-pour:" + board.id)?.run();
      return !PP.live.busy && !PP.tiles.busy && PP.stale(board, defs, {project}).length === 0;
    }, label);
    const ref = PP.repourAll(board, defs, {project, reuse: false});
    assert.deepEqual(board.pcbDrawing.pours.map(r => JSON.stringify(r)), ref.regions.map(r => JSON.stringify(r)), label + " byte-identical copper");
    assert.deepEqual(board.pcbDrawing.pourSignatures, ref.signatures, label + " signatures");
  };
  const cleanup = () => {
    drag = null;
    PP.tiles.useWorker(true); PP.live.reset(); U.reset();
    G.WaffleNavHost = saved.Host; G.WaffleWorkerPool = saved.Pool; G.Worker = saved.Worker; G.document = saved.doc;
    if (withRaf) G.requestAnimationFrame = saved.raf;
  };
  return {project, board, defs, host, previous, future, emit, docListeners, wait, until, settleLive,
    setDrag(v) { drag = v; }, setSelection(v) { sel = v; }, cleanup};
}

async function runLiveTileAndTransportTests() {
  PP.live.reset();
  U.reset();
  let holdResult = false, held = null;
  const H = makeLiveWorkerHarness({onMessage(data, client) {
    if (data.type === "result" && holdResult && !held) { held = () => client.onmessage?.({data}); return; }
    client.onmessage?.({data});
  }});
  const {project, board, defs, host, previous, future, emit, until, settleLive} = H;

  try {
    globalThis.WaffleNavHost = host;
    U.reset(project);
    PP.live.setMode("live");
    PP.live.useWorker(true);
    WaffleFollowHost.attach(host); PP.live.attach(host);
    PP.tiles.useWorker(false);
    PP.tiles.enable(true);
    PP.apply(board, defs, {project, reuse: false});
    assert.equal(PP.tiles.mirrorTileBoard?.(board, project) ?? true, true);
    await PP.tiles.rebuild();
    assert.ok(PP.tiles.state?.eligible, "scoped board builds eligible mirror tiles");

    // 1. Move `near` anchor U1: unedited track t-near inside reach must update in tile preview (without dropping tiles.state!)
    holdResult = true;
    const anchor = board.items.find(i => i.id === "anchor-u1");
    host.edit(() => { anchor.x += 1.5; anchor.y += 0.5; });
    assert.ok(PP.tiles.state, "moving near-anchor retains tile preview state");
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "anchor move renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("near anchor move");
    assert.equal(PP.live.last.transport.mode, "scoped-snapshot", "first edit seeds worker mirror");

    // 1b. Second near-anchor move reuses mirror via scoped-journal delta (1 row only)
    holdResult = true;
    host.edit(() => { anchor.x += 0.4; });
    assert.ok(PP.tiles.state, "subsequent near-anchor move keeps settled mirror tiles");
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "second anchor move renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("second near anchor move");
    assert.equal(PP.live.last.transport.mode, "scoped-journal", "anchor move uses scoped-journal row delta");
    assert.ok(PP.live.last.transport.rows <= 1, "only edited anchor row travelled");

    // 2. Coalesced burst: edit 1 moves anchor-u1 touching t-near, edit 2 moves distant bg-t-0 before tileRun executes!
    await PP.tiles.rebuild();
    holdResult = true;
    host.edit(() => { anchor.x -= 1.0; });
    host.edit(() => { const t = board.items.find(i => i.id === "bg-t-0"); t.points = [[6.5, 4.5], [9, 5]]; });
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "coalesced burst renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("coalesced anchor + distant move");
    assert.equal(PP.live.last.transport.mode, "scoped-journal", "coalesced edit uses scoped-journal row delta");
    assert.ok(PP.live.last.transport.rows <= 2, "only edited rows travelled");

    // 3. Structural part add & pinNets change under InSignal / HasTag / InComponentClass + non-move track.net / track.width edit
    await PP.tiles.rebuild();
    holdResult = true;
    host.edit(() => {
      const part = board.items.find(i => i.id === "part-series");
      part.pinNets = {1: "OTHER", 2: "SIG_BRIDGE"};
    });
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "signal bridge change renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("signal bridge pinNets change");

    await PP.tiles.rebuild();
    holdResult = true;
    host.edit(() => {
      board.items.push({id: "temp-part", kind: "part", def: "fp-smd", layer: "Top", x: 18, y: 14, angle: 0, ref: "U_PWR", pinNets: {1: "GND", 2: "SIG"}});
    });
    assert.ok(PP.tiles.state, "adding part with polygonConnect rules keeps mirror tiles");
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "added PowerParts component renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("structural part add");

    // 3b. Non-move keyed edit (track width/net/keepout crossing scoped rules) updates mirror tiles accurately
    await PP.tiles.rebuild();
    holdResult = true;
    host.edit(() => {
      const tr = board.items.find(i => i.id === "t-width");
      tr.width = 0.28; tr.net = "PWR_A";
    });
    assert.ok(PP.tiles.state, "non-move track edit retains tile preview state");
    page.jobs.get("live-pour-tiles")?.run();
    await until(() => !PP.tiles.busy && PP.displayPours(board).some(r => r.patch), "non-move track edit renders tile patch");
    assertTileCoverageExact(board, defs, project);
    holdResult = false;
    if (held) { const go = held; held = null; go(); }
    await settleLive("non-move track edit");

    // 4. Undo of delete (tests boardEdits insert delta in live-pour-client!)
    host.edit(() => {
      const k = board.items.findIndex(i => i.id === "temp-part");
      board.items.splice(k, 1);
    });
    await settleLive("delete temp part");
    assert.ok(U.jump(previous, future, U.mark(project), -1), "undo delete");
    emit("undo");
    await settleLive("undo delete temp part");
    assert.equal(PP.live.last.transport.mode, "scoped-journal", "undo-of-delete uses scoped-journal insert delta");

    // 5. Net-length rules (`net where length > 10`) load WaffleLength on worker and match signatures,
    //    and non-narrowable scopes (`answer.all` / `forced`) cleanly drop live tile preview and settle exact copper
    host.edit(() => PR.edit(project, book => {
      const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
      book.list.push({...base, id: "r-len", name: "Net Length", priority: 1, gap: 0.75,
        scope: Q.create("net where length > 10"), scope2: Q.selector("all")});
    }));
    host.edit(() => { board.items.find(i => i.id === "t-near").points = [[22, 22], [35, 22]]; });
    page.jobs.get("live-pour-tiles")?.run();
    await settleLive("net length rule settle");

    await PP.tiles.rebuild();
    assert.ok(PP.tiles.state?.eligible, "tiles active before pour-mask transition");
    // Moving anchor-u1 into near-reach of poly-bot-pwr flips poly-bot-pwr's own clearance rule mask -> drops tiles cleanly
    host.edit(() => { anchor.x = 26; anchor.y = 25; });
    page.jobs.get("live-pour-tiles")?.run();
    assert.equal(PP.tiles.state, null, "anchor entering another pour's near reach drops tile preview cleanly");
    await settleLive("anchor entering poly-bot-pwr reach");

    await PP.tiles.rebuild();
    assert.ok(PP.tiles.state?.eligible, "tiles active before forced-rule edit");
    host.edit(() => PR.edit(project, book => {
      const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
      book.list.push({...base, id: "r-forced", name: "Variant Plus Param", priority: 1, gap: 0.92,
        scope: DQ.bind("object where (layer.name = \"Top\") = (width < project.MinTrace)", DQ.context(project, board)).record,
        scope2: Q.selector("all")});
    }));
    page.jobs.get("live-pour-tiles")?.run();
    assert.equal(PP.tiles.state, null, "non-narrowable rule edit drops tile preview state immediately");
    host.edit(() => { board.items.find(i => i.id === "t-near").points = [[22, 22], [27, 22]]; });
    page.jobs.get("live-pour-tiles")?.run();
    await settleLive("forced non-narrowable fallback");
    assert.equal(PP.tiles.state, null, "forced non-narrowable rule stays off mirror tiles");
  } finally {
    H.cleanup();
  }
  console.log("  live tiles + worker transport: anchor moves, coalesced edits, signals, structural add, undo-delete & answer.all fallback ok");
}

async function runRegressionTests() {
  const G = globalThis;
  const copperCovers = (regs, x, y) => regs.some(r => {
    const rs = PP.rings(r);
    return I.pointInRing(x, y, rs[0]) === 1 && !rs.slice(1).some(h => I.pointInRing(x, y, h) === 1);
  });

  // 1. Earlier-pour InRoom / near / InPolygon clearance rules in tileBuildSteps
  {
    const base = makeScopedBoard();
    const doc = base.documents.find(d => d.kind === "pcb");
    const defs = defsOf(base);
    const runTileCheck = (id, rule, insidePt, gapPt) => {
      const p = JSON.parse(JSON.stringify(base)), d = p.documents.find(x => x.kind === "pcb");
      const df = defsOf(p);
      d.items = [
        Object.assign(PP.make(rect(14, 12, 24, 22), {layer: "Top", net: "SIG", pourIndex: 0, name: "EarlyPoly", clearance: null, removeDeadCopper: false}), {id: "poly-early"}),
        Object.assign(PP.make(rect(8, 8, 34, 28), {layer: "Top", net: "OTHER", pourIndex: 1, clearance: null, removeDeadCopper: false}), {id: "poly-later"}),
        d.items.find(i => i.id === "anchor-u1"),
        {id: "seed-other", kind: "via", layer: "Multi", net: "OTHER", x: 10, y: 10, diameter: .8, drill: .35},
      ];
      PR.edit(p, book => {
        book.list = book.list.filter(r => r.type === "clearance" && Q.isAll(r.scope));
        book.list[0].gap = 0.2; book.list[0].priority = 20;
        book.list.push(rule(p, d, book.list[0]));
      });
      const built = PP.tiles.build(d, df, {project: p});
      const laterSpec = built.specs.find(s => s.id === "poly-later");
      assert.equal(laterSpec.earlier.find(e => e.id === "poly-early")?.c, rule(p, d, {gap: 0}).gap, id + ": tileBuildSteps passes full earlier polygon");
      const eng = PP.tiles.engine();
      const laterOut = PP.tiles.message(eng, {op: "init", list: built.specs, order: built.ord, run: true}).msg.out["poly-later"];
      const coversTile = (x, y) => laterOut.tiles.some(t => t.rings.reduce((ins, ring) => I.pointInRing(x, y, ring) === 1 ? !ins : ins, false));
      const full = PP.repourAll(d, df, {project: p, reuse: false}).regions.filter(r => r.polygon === "poly-later");
      assert.equal(coversTile(...gapPt), false, id + ": gap point cleared in tile engine");
      assert.equal(coversTile(...insidePt), true, id + ": outside-gap point filled in tile engine");
      assert.equal(copperCovers(full, ...gapPt), false, id + ": matches repourAll inside gap");
      assert.equal(copperCovers(full, ...insidePt), true, id + ": matches repourAll outside gap");
    };
    runTileCheck("InRoom", (_p, _d, b) => ({...b, id: "r-room-early", name: "Early Room", priority: 1, gap: 1.15, scope: E.fromClassic("InRoom('HotRoom')").scope, scope2: Q.selector("all")}), [25.5, 17], [24.6, 17]);
    runTileCheck("near", (p, d, b) => ({...b, id: "r-near-early", name: "Early Near", priority: 1, gap: 1.3, scope: DQ.bind("object near U1 within 6 mm", DQ.context(p, d)).record, scope2: Q.selector("all")}), [25.6, 17], [24.8, 17]);
    runTileCheck("InNamedPolygon", (_p, _d, b) => ({...b, id: "r-poly-early", name: "Early Poly", priority: 1, gap: 0.95, scope: E.fromClassic("InNamedPolygon('EarlyPoly')").scope, scope2: Q.selector("all")}), [25.2, 17], [24.5, 17]);
    assert.ok(doc && defs);
  }

  // An edit undone before anything reads the board (seed 13's case): the journal has moved on and names no
  // changed object, and a rule that measures from an anchor still clears its copper in Repour All.
  {
    const ed = editor(makeScopedBoard()), doc = ed.project.documents.find(d => d.kind === "pcb"), item = id => doc.items.find(i => i.id === id);
    const copper = (d, project) => PP.repourAll(d, defsOf(project), {project, reuse: false}).regions.map(x => JSON.stringify(x));
    const stale = () => PP.inspectCopper(doc, defsOf(ed.project), {project: ed.project}).stale;
    ed.derive(() => { PP.apply(doc, defsOf(ed.project), {project: ed.project, reuse: false}); });
    const edits = {
      added: () => { doc.items.push({id: "far", kind: "track", layer: "Top", net: "OTHER", width: .2, points: [[60, 40], [62, 40]]}); },
      removed: () => { doc.items.splice(doc.items.indexOf(item("bg-t-50")), 1); },
      moved: () => { item("bg-t-50").points = item("bg-t-50").points.map(([x, y]) => [x + 1, y]); },
    };
    for (const [name, apply] of Object.entries(edits)) {
      assert.deepEqual(stale(), [], name + ": the copper is current before the edit");
      ed.edit(apply);
      assert.ok(ed.go(-1));
      assert.deepEqual(stale(), [], "an object " + name + " and the edit undone: the copper is current");
      const other = structuredClone(ed.project);
      assert.deepEqual(copper(doc, ed.project), copper(other.documents.find(d => d.kind === "pcb"), other), "an object " + name + " and the edit undone: Repour All makes the copper of a board just opened");
    }
  }

  // Another project is opened and its pours begin before the journal follows it: the run holds rules compiled
  // before that, and a rule that measures from an anchor still clears its copper (the board is the same one).
  {
    const made = async attach => {
      const project = makeScopedBoard(), doc = project.documents.find(d => d.kind === "pcb");
      U.reset();
      let slices = 0;
      const result = await PP.repourParallel(doc, defsOf(project), {project, reuse: false, beforeSlice() { if (!slices++ && attach) { U.reset(project); U.mark(project); assert.equal(J.root(), project); } }}, null);
      assert.ok(slices > 0, "the run gave way before it poured");
      return result.regions.map(x => JSON.stringify(x));
    };
    assert.deepEqual(await made(true), await made(false), "the journal begins to follow the board during a refill: the same copper");
    U.reset();
  }

  // 2. Rule-driven polygonConnect style: "auto" (top-level & kinds) + disabled ruleSet handling
  for (const kindAuto of [false, true]) {
    const project = makeScopedBoard();
    const doc = project.documents.find(d => d.kind === "pcb");
    const defs = defsOf(project);
    doc.items = [
      Object.assign(PP.make(rect(2, 2, 18, 18), {layer: "Top", net: "SIG_TEST", pourIndex: 0, connectStyle: "relief", viaConnectStyle: "direct", clearance: null, removeDeadCopper: false}), {id: "poly-corner"}),
      {id: "part-corner", kind: "part", def: "fp-smd", layer: "Top", x: 10, y: 10, angle: 0, ref: "U_CORNER", pinNets: {1: "SIG_TEST", 2: "OTHER"}},
      {id: "part-far", kind: "part", def: "fp-smd", layer: "Top", x: 70, y: 52, angle: 0, ref: "R_FAR", value: "10k", pinNets: {1: "SIG_TEST", 2: "OTHER"}},
    ];
    PR.edit(project, book => {
      const conn = book.list.find(r => r.type === "polygonConnect") || R.create().list.find(r => r.type === "polygonConnect");
      book.list = book.list.filter(r => r.type === "clearance" && Q.isAll(r.scope));
      book.keys = {ruleSets: [{name: "AutoSet", enabled: false}]};
      book.list.push({
        ...conn, id: "r-conn-auto", name: "Auto Connect Rule", enabled: true, priority: 1, set: "AutoSet",
        scope: Q.selector("all"),
        style: kindAuto ? "polygon" : "auto",
        kinds: kindAuto ? {smd: {style: "auto"}} : {}
      });
    });
    // Disabled ruleSet must be ignored across activeCopperRules consumers
    assert.equal(PP.tiles.build(doc, defs, {project}).auto, false, "disabled ruleSet ignored in tileBuildSteps auto");
    assert.equal(PP.needsScopeTrace(R.stored(doc, project)), false, "disabled ruleSet ignored in needsScopeTrace");

    // Enable the ruleSet -> rule-driven "auto" recognized everywhere
    PR.edit(project, book => { book.keys.ruleSets[0].enabled = true; });
    assert.equal(PP.tiles.build(doc, defs, {project}).auto, true, `rule-driven auto (kinds=${kindAuto}) detected in tileBuildSteps`);

    // sumBasisSteps must not reuse cached signature when distant part flips net power state
    const ed = editor(project), keeper = keptMirror(), area = {sessions: new Map(), dirtyBoxes: null, changedItems: null}, sigs = new WeakMap();
    const mirror0 = keeper.of(doc, null);
    workerRefill(ed, doc, mirror0, area, sigs, keeper, false);
    const beforePours = JSON.stringify(doc.pcbDrawing.pours);
    assert.equal(PP.connections(doc, defs, doc.items[0], {project})[0].style, "relief", "initially relief before power part flip");
    const far = doc.items.find(i => i.id === "part-far");
    ed.edit(() => { far.ref = "Q_FAR"; });
    assert.equal(PP.connections(doc, defs, doc.items[0], {project})[0].style, "direct", "transistor Q_FAR flips net to direct");
    const mirror1 = keeper.of(doc, new Set([far.id]));
    area.changedItems = new Set([far.id]);
    area.dirtyBoxes = [I.itemBox(far, defs)];
    workerRefill(ed, doc, mirror1, area, sigs, keeper, false);
    const fullAfter = PP.repourAll(doc, defs, {project, reuse: false});
    assert.notEqual(JSON.stringify(doc.pcbDrawing.pours), beforePours, `sumBasisSteps invalidated auto pour on distant power flip (kinds=${kindAuto})`);
    assert.deepEqual(doc.pcbDrawing.pours.map(r => JSON.stringify(r)), fullAfter.regions.map(r => JSON.stringify(r)), "sumBasisSteps matches repourAll");

    // tileDiffSteps relinks on part role change under rule-driven auto
    const st = PP.tiles.build(doc, defs, {project});
    st.mirror = true;
    far.value = "1mOhm";
    assert.equal(PP.tiles.diff(doc, defs, st, {project}, [far.id]), null, `tileDiffSteps relinks on partRoleChanged under rule-driven auto (kinds=${kindAuto})`);
    J.record(project, {doc, items: [far]});

    // folderPourDependencies (needsSheets) recognizes rule-driven auto
    const savedHost = G.WaffleNavHost;
    try {
      const folderHost = {project: () => project, doc: () => doc, defs: () => defs, derive() {}, on() {},
        folderProject: () => ({standalone: false, ownerReady: () => true, completeFor: k => k !== "erc"})};
      G.WaffleNavHost = folderHost;
      WaffleFollowHost.attach(folderHost); PP.live.attach(folderHost);
      assert.equal(PP.stateOf(doc, defs, {project}).reason, "project-members", `folderPourDependencies waits for sheets under rule-driven auto (kinds=${kindAuto})`);
      // Nor is a pour made before the sheets that say which nets a Board Outline Clearance rule is for.
      const kept = structuredClone(project.rules);
      const reason = source => {
        PR.edit(project, book => { book.list = [...book.list.filter(r => !["polygonConnect", "boardOutlineClearance"].includes(r.type)),
          {type: "boardOutlineClearance", id: "r-edge", name: "Edge", enabled: true, priority: 1, gap: 1, scope: {languageVersion: 1, source}}]; });
        return PP.stateOf(doc, defs, {project}).reason;
      };
      assert.notEqual(reason('object on layer "Top Layer"'), "project-members");
      assert.equal(reason('object in signal "SIG_TEST"'), "project-members", "a pour waits for the sheets a Board Outline Clearance rule reads");
      project.rules = kept;
    } finally {
      PP.live.reset();
      G.WaffleNavHost = savedHost;
    }
  }

  // 3. dragTick + edit invalidation on !st.eligible boards + poly.clearance != null poly-hole transition
  {
    const H = makeLiveWorkerHarness({withRaf: true});
    const {project, board, defs, host, docListeners, wait, until, settleLive} = H;

    try {
      PP.live.reset(); U.reset(project);
      G.WaffleNavHost = host;
      PP.live.setMode("live"); PP.live.useWorker(true); WaffleFollowHost.attach(host); PP.live.attach(host);
      PP.tiles.useWorker(false); PP.tiles.enable(true);

      // 3a. Forced scope -> dragTick builds !eligible state, dragVisible is false, edit drops stale state
      PR.edit(project, book => {
        const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
        book.list.push({...base, id: "r-forced-drag", name: "Forced Drag", priority: 1, gap: 0.7,
          scope: DQ.bind("object where (layer.name = \"Top\") = (width < project.MinTrace)", DQ.context(project, board)).record,
          scope2: Q.selector("all")});
      });
      PP.apply(board, defs, {project, reuse: false});
      PP.tiles.reset();
      H.setDrag({kind: "move", before: "snap"}); H.setSelection(["t-near"]);
      docListeners.get("pointermove")?.();
      await until(() => PP.tiles.state && !PP.tiles.busy, "dragTick built tiles.state on forced board");
      assert.equal(PP.tiles.state.eligible, false, "dragTick state marked ineligible");
      assert.equal(PP.tiles.dragVisible(board), false, "dragVisible false for !eligible mirror state");
      assert.equal(PP.tiles.patches.size, 0, "no patches emitted for !eligible board");

      // Cancel drag (no edit) -> dragTick forgets preview
      H.setDrag(null);
      await until(() => PP.tiles.state === null, "cancelled drag drops !eligible state");

      // Rebuild !eligible state, then commit edit -> scheduleMirrorTileEdit must call forgetTilePreview()
      await PP.tiles.rebuild();
      assert.equal(PP.tiles.state?.eligible, false, "rebuild on forced board marks !eligible");
      host.edit(() => { board.items.find(i => i.id === "t-near").points[0][0] += 0.3; });
      page.jobs.get("live-pour-tiles")?.run();
      assert.equal(PP.tiles.state, null, "scheduleMirrorTileEdit drops !eligible state instead of freezing");
      await settleLive("forced drag/edit cleanup");

      // Remove forced rule -> rebuild becomes eligible again
      host.edit(() => PR.edit(project, book => { book.list = book.list.filter(r => r.id !== "r-forced-drag"); }));
      await settleLive("forced rule removed");
      await PP.tiles.rebuild();
      assert.equal(PP.tiles.state?.eligible, true, "eligible tiles recover after !eligible cleanup");
      assert.equal(PP.tiles.dragVisible(board), true, "dragVisible true once eligible again");

      // 3b. poly.clearance != null poly-hole mask transition
      host.edit(() => {
        board.items = [
          Object.assign(PP.make(rect(5, 5, 45, 35), {layer: "Top", net: "GND", pourIndex: 0, clearance: 0.3, removeDeadCopper: false}), {id: "poly-explicit"}),
          {id: "anchor-hole", kind: "part", def: "fp-th", layer: "Top", x: 65, y: 45, angle: 0, ref: "U_HOLE", pinNets: {1: "GND", 2: "PWR_A"}},
          {id: "v-hole-test", kind: "via", layer: "Multi", net: "PWR_A", x: 20, y: 20, diameter: 1.0, drill: 0.6},
        ];
        PR.edit(project, book => {
          const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
          book.list = [{...base, priority: 20, gap: 0.25},
            {...base, id: "r-hole-near", name: "Hole Near", priority: 1, gap: 0.25, objects: {"poly-hole": 0.95},
              scope: DQ.bind("object near U_HOLE within 8 mm", DQ.context(project, board)).record, scope2: Q.selector("all")}];
        });
      });
      await settleLive("explicit clearance poly initial");
      await PP.tiles.rebuild();
      assert.ok(PP.tiles.state?.eligible, "explicit-clearance poly builds eligible tiles");
      host.edit(() => { const a = board.items.find(i => i.id === "anchor-hole"); a.x = 22; a.y = 22; });
      page.jobs.get("live-pour-tiles")?.run();
      assert.equal(PP.tiles.state, null, "poly-hole mask transition on poly.clearance != null drops tile preview");
      await settleLive("poly-hole transition on explicit clearance");

      // 3c. Rule-driven style: "auto" keeps tileRebuild ineligible and warmMirrorTiles off
      host.edit(() => {
        board.items = [
          Object.assign(PP.make(rect(2, 2, 25, 25), {layer: "Top", net: "SIG_AUTO", pourIndex: 0, connectStyle: "relief", viaConnectStyle: "direct", clearance: null, removeDeadCopper: false}), {id: "poly-auto-rule"}),
          {id: "part-auto-rule", kind: "part", def: "fp-smd", layer: "Top", x: 10, y: 10, angle: 0, ref: "U_AUTO", pinNets: {1: "SIG_AUTO", 2: "OTHER"}},
        ];
        PR.edit(project, book => {
          const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
          const conn = book.list.find(r => r.type === "polygonConnect") || R.create().list.find(r => r.type === "polygonConnect");
          book.list = [base, {...conn, id: "r-conn-auto-live", name: "Auto Live", enabled: true, priority: 1, scope: Q.selector("all"), style: "auto", kinds: {}}];
        });
      });
      page.jobs.get("live-pour-tiles")?.run();
      assert.equal(PP.tiles.state, null, "board replacement edit drops previous tile state");
      await settleLive("rule-driven auto initial settle");
      // Idle warmMirrorTiles must not build tiles under rule-driven auto
      await wait(40);
      assert.equal(PP.tiles.state, null, "warmMirrorTiles stays off under rule-driven style:auto");
      await PP.tiles.rebuild();
      assert.equal(PP.tiles.state?.eligible, false, "tileRebuild marks rule-driven style:auto ineligible");
      assert.equal(PP.tiles.dragVisible(board), false, "dragVisible false for rule-driven style:auto");
      // Edit on !eligible rule-driven style:auto board must also drop stale tiles.state
      host.edit(() => { board.items.find(i => i.id === "part-auto-rule").x += 0.5; });
      page.jobs.get("live-pour-tiles")?.run();
      assert.equal(PP.tiles.state, null, "scheduleMirrorTileEdit drops !eligible state on rule-driven auto board");
      await settleLive("rule-driven auto after edit");
      // dragTick on rule-driven style:auto board builds !eligible state without patches and cleans up on cancel
      H.setDrag({kind: "move", before: "snap"}); H.setSelection(["part-auto-rule"]);
      docListeners.get("pointermove")?.();
      await until(() => PP.tiles.state && !PP.tiles.busy, "dragTick built tiles.state on rule-driven auto board");
      assert.equal(PP.tiles.state.eligible, false, "dragTick marks rule-driven auto ineligible");
      assert.equal(PP.tiles.dragVisible(board), false, "dragVisible false while dragging rule-driven auto board");
      assert.equal(PP.tiles.patches.size, 0, "no patches while dragging rule-driven auto board");
      H.setDrag(null);
      await until(() => PP.tiles.state === null, "cancelled drag drops rule-driven auto !eligible state");
    } finally {
      H.cleanup();
    }
  }

  // 4. Sole-part move NOT triggering spurious out.components in WaffleRules.kit.membership + exception safety
  {
    const project = makeScopedBoard();
    const doc = project.documents.find(d => d.kind === "pcb");
    const defs = defsOf(project);
    doc.componentClasses = {SoloClass: ["U_SOLO"]};
    doc.items = [
      Object.assign(PP.make(rect(2, 2, 40, 30), {layer: "Top", net: "GND", pourIndex: 0}), {id: "p-solo"}),
      {id: "part-solo", kind: "part", def: "fp-smd", layer: "Top", x: 15, y: 15, angle: 0, ref: "U_SOLO", pinNets: {1: "GND", 2: "SIG"}},
    ];
    PR.edit(project, book => {
      const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
      book.list = [base, {...base, id: "r-solo-cc", name: "Solo Class", priority: 1, gap: 0.6, scope: Q.selector("componentclass", "SoloClass"), scope2: Q.selector("all")}];
    });
    const table = R.kit.membership(["clearance", "polygonConnect"], {boxes: true});
    const compiled = R.compiled(doc, {project, defs});
    assert.equal(table.update(doc, compiled, null).all, true);

    const solo = doc.items.find(i => i.id === "part-solo");
    solo.x += 3; solo.y -= 2;
    const ans = table.update(doc, compiled, {ids: new Set([solo.id]), items: new Map([[solo.id, solo]])});
    assert.equal(ans.all, false);
    assert.equal(ans.components.size, 0, "moving sole part with ref does not spuriously populate out.components");
    assert.deepEqual(I.scopeTouched(table, doc, defs, project, {ids: new Set([solo.id]), items: new Map([[solo.id, solo]])}, {project}), [], "scopeTouched scans no unedited items");

    // Delete sole part -> digest matches fresh table
    doc.items.splice(doc.items.indexOf(solo), 1);
    table.update(doc, compiled, {ids: new Set([solo.id]), items: new Map()});
    const fresh = R.kit.membership(["clearance", "polygonConnect"], {boxes: true});
    fresh.update(doc, compiled, null);
    assert.equal(table.digest(), fresh.digest(), "deleting sole part prunes componentMarks from digest cleanly");

    // Exception safety: throwing mid-update resets board so next update self-heals
    const badCompiled = {members: types => { const m = compiled.members(types); return {...m, objects: true, object: () => { throw Error("boom"); }}; }};
    assert.throws(() => table.update(doc, badCompiled, null), /boom/);
    const healed = table.update(doc, compiled, null);
    assert.equal(healed.all, true, "membership table self-heals after mid-update exception");
    assert.equal(healed.why, "first");
    assert.equal(table.digest(), fresh.digest(), "self-healed digest matches fresh table");
  }

  // 5. tileDiffSteps dragging an anchor item (record == null) under scoped polygonConnect
  {
    const savedHost = G.WaffleNavHost, savedEditor = WaffleKernelHost.get("editor");
    let rev = 1;
    try {
      const project = A.project("Anchor drag");
      const doc = project.documents.find(d => d.kind === "pcb");
      doc.outline = rect(0, 0, 80, 60);
      project.library.push({id: "fp-smd", kind: "component", name: "R0603", footprint: {name: "R0603", pads: [
        {number: "1", x: -.8, y: 0, w: .7, h: .9, shape: "rect", layer: "Top"},
        {number: "2", x: .8, y: 0, w: .7, h: .9, shape: "rect", layer: "Top"},
      ], shapes: []}});
      const defs = defsOf(project);
      doc.items = [
        Object.assign(PP.make(rect(2, 2, 40, 30), {layer: "Top", net: "GND", pourIndex: 0, connectStyle: "relief", clearance: null, removeDeadCopper: false}), {id: "poly-conn-drag"}),
        {id: "anchor-conn", kind: "part", def: "fp-smd", layer: "Top", x: 10, y: 15, angle: 0, ref: "U_CONN", pinNets: {1: "OTHER", 2: "OTHER"}},
        {id: "pad-drag", kind: "pad", layer: "Top", net: "GND", x: 25, y: 15, w: 1.4, h: 1.4, shape: "rect"},
      ];
      const baseRules = R.migrate(R.defaults());
      const conn = baseRules.list.find(r => r.type === "polygonConnect");
      baseRules.list = [baseRules.list.find(r => r.type === "clearance"),
        {...conn, id: "r-conn-near", name: "Near Connect", enabled: true, priority: 1, style: "direct",
          scope: DQ.bind("object near U_CONN within 3.5 mm", DQ.context(project, doc)).record}];
      project.rules = baseRules;
      U.reset(project); J.record(project);
      G.WaffleNavHost = {project: () => project, doc: () => doc, defs: () => defs, revision: () => rev,
        drag: () => ({kind: "move", before: "snap"}), derive() {}, on() {}};
      WaffleKernelHost.provide("editor", G.WaffleNavHost);
      WaffleFollowHost.attach(G.WaffleNavHost); PP.live.attach(G.WaffleNavHost);
      const st = PP.tiles.build(doc, defs, {project});
      const anchor = doc.items.find(i => i.id === "anchor-conn"), pad = doc.items.find(i => i.id === "pad-drag");
      // Frame 1 at rev=1: anchor at (12,15), pad at (24.9,15) -> outside 3.5mm -> relief (populates st.connect)
      anchor.x = 12; pad.x = 24.9;
      PP.tiles.diff(doc, defs, st, {project}, [anchor.id, pad.id]);
      const connect1 = st.connect;
      assert.ok(connect1, "frame 1 cached st.connect");
      // Frame 2 at SAME rev=1: move anchor into 3.5mm reach of pad -> st.connect must NOT stay stale
      anchor.x = 24; pad.x = 25;
      const d2 = PP.tiles.diff(doc, defs, st, {project}, [anchor.id, pad.id]);
      assert.notEqual(st.connect, connect1, "frame 2 anchor drag refreshes st.connect instead of serving stale frame-1 cache");
      const eng = PP.tiles.engine();
      PP.tiles.message(eng, {op: "init", list: st.specs, order: st.ord, run: true, quiet: true});
      const out = PP.tiles.message(eng, {op: "update", diffs: d2.diffs, order: st.ord, run: true}).msg.out["poly-conn-drag"];
      const covers = (x, y) => out.tiles.some(t => t.rings.reduce((ins, ring) => I.pointInRing(x, y, ring) === 1 ? !ins : ins, false));
      // Direct connect fills right next to pad edge (x = 25 + 0.7 + 0.1 = 25.8), whereas relief has an air gap there
      assert.equal(covers(25.8, 15.6), true, "frame 2 anchor drag refreshes st.connect to direct connect");
    } finally {
      PP.live.reset();
      U.reset();
      G.WaffleNavHost = savedHost; WaffleKernelHost.provide("editor", savedEditor);
    }
  }

  // 6. scopeTouched precomputed boxes/id-lookup fast paths + baseConnect reuse on pure non-part moves
  {
    const project = makeScopedBoard();
    const doc = project.documents.find(d => d.kind === "pcb");
    const defs = defsOf(project);
    const table = I.scopeTable();
    I.scopeTouched(table, doc, defs, project, null, {project});
    const anchor = doc.items.find(i => i.id === "anchor-u1");
    anchor.x += 1;
    const tNear = doc.items.find(i => i.id === "t-near");
    const nonAnchorItems = doc.items.filter(i => i.id !== anchor.id);
    const fakeBoxes = new Float64Array(nonAnchorItems.length * 4);
    for (let k = 0; k < nonAnchorItems.length; k++) {
      const b = nonAnchorItems[k] === tNear ? [20, 20, 22, 22] : [-100, -100, -99, -99];
      fakeBoxes.set(b, 4 * k);
    }
    const touched = I.scopeTouched(table, doc, defs, project,
      {ids: new Set([anchor.id]), items: new Map([[anchor.id, anchor]])},
      {project, rows: {items: nonAnchorItems, boxes: fakeBoxes}});
    assert.ok(touched.includes(tNear.id), "scopeTouched uses precomputed rows.boxes for box overlap");
    assert.ok(!touched.includes("bg-t-0"), "scopeTouched skips items outside precomputed rows.boxes");

    // ids-only fast path with options.position (objectAnchor scalar reference edit)
    const projectP = makeScopedBoard();
    const docP = projectP.documents.find(d => d.kind === "pcb");
    const defsP = defsOf(projectP);
    const u1 = docP.items.find(i => i.id === "anchor-u1");
    u1.parameters = {MaxW: "0.10 mm"};
    PR.edit(projectP, book => {
      const base = book.list.find(r => r.type === "clearance" && Q.isAll(r.scope));
      book.list = [base, {...base, id: "r-ref-u1", name: "Ref U1", priority: 1, gap: 0.65,
        scope: DQ.bind("track where width < U1.MaxW", DQ.context(projectP, docP)).record, scope2: Q.selector("all")}];
    });
    const tableP = I.scopeTable();
    I.scopeTouched(tableP, docP, defsP, projectP, null, {project: projectP});
    u1.parameters = {MaxW: "0.35 mm"};
    const tWidth = docP.items.find(i => i.id === "t-width");
    const pos = new Map(docP.items.map((it, i) => [it.id, i]));
    const touchedP = I.scopeTouched(tableP, docP, defsP, projectP,
      {ids: new Set([u1.id]), items: new Map([[u1.id, u1]])},
      {project: projectP, position: id => pos.get(id)});
    assert.ok(touchedP.includes(tWidth.id), "ids-only objectAnchor change resolves via options.position");

    // tileRun reuses st.baseConnect on pure non-part move when board has no near-anchor invalidating compile
    const H = makeLiveWorkerHarness();
    const {project: tp, board: tb, defs: td, host: th, until, settleLive} = H;
    try {
      PR.edit(tp, book => { book.list = book.list.filter(r => r.id !== "r-near"); });
      PP.apply(tb, td, {project: tp, reuse: false});
      globalThis.WaffleNavHost = th;
      U.reset(tp); J.record(tp);
      PP.live.setMode("live"); PP.live.useWorker(true); WaffleFollowHost.attach(th); PP.live.attach(th);
      PP.tiles.useWorker(false); PP.tiles.enable(true);
      await PP.tiles.rebuild();
      assert.ok(PP.tiles.state?.eligible && PP.tiles.state?.baseConnect, "scoped board without near has baseConnect");
      assert.equal(PP.tiles.state.connect, undefined, "initial state has no per-frame st.connect");
      th.edit(() => { tb.items.find(i => i.id === "bg-t-0").points = [[6.5, 4.5], [9, 5]]; });
      page.jobs.get("live-pour-tiles")?.run();
      await until(() => !PP.tiles.busy, "tileRun finished pure non-part move");
      assert.equal(PP.tiles.state.connect, undefined, "tileRun reused st.baseConnect without rebuilding st.connect");
      await settleLive("baseConnect reuse pure move");
    } finally {
      H.cleanup();
    }
  }

  console.log("  regression checks (earlier InRoom/near, rule auto, !eligible drag/edit, poly-hole clearance, sole-part membership, anchor drag connect, fast scopeTouched & baseConnect reuse) ok");
}

require("../support/async-suite.cjs")(async () => {
  const seeds = quick ? [1, 2] : [1, 2, 3, 4, 13];
  const steps = quick ? 20 : 45;
  for (const seed of seeds) runWorkerRandomOracle(seed, steps);
  await runLiveTileAndTransportTests();
  await runRegressionTests();
  console.log("pour-scoped-random: ok");
});
