"use strict";
// A placed part on an alternate footprint (part.footprintName) must give every output and tool the same answer as
// the same footprint baked in as the definition's default. One real board (pidp11 I/O expander), three variants:
//   alternate: def.footprint is the original, def.footprints adds a shifted ALT copy, and each part names ALT;
//   baked:     the ALT copy is the default;
//   control:   ALT is listed but no part names it, so a probe that ignores the choice must differ from baked.
// Every probe must give alternate === baked, and baked !== control (the probe can see the footprint at all).
// Run with Node 18+ (node tests/pcb/placed-footprint-differential.cjs).
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const ROOT = path.resolve(__dirname, "../..");
globalThis.CFB = require(path.join(ROOT, "app/shared/encoding-crypto/vendor/cfb.min.js"));
const af = require("../support/app-source-paths.cjs").appFile;
for (const f of ["model", "parts", "spatial", "sch-objects", "hierarchy", "board-shape", "board-shape-sources", "stackup", "impedance", "pcb-pours", "pcb-appearance",
  "zip", "vectorize", "pcb-text-rich", "pcb-text", "rigid-flex", "altium-rules", "pcb-draw", "component-classes", "net-intent", "signals", "rules", "viastack",
  "polygon-pour", "import-link", "source-file", "sch-import", "pcb-import", "io", "variants", "zipjs-deflate", "odb-eda", "erc", "export-easyeda-pro",
  "export-easyeda-standard", "connectivity", "bom", "altium-rule-conversion", "import-rules", "fab-outputs", "odb", "ipc2581", "kicad-export", "altium-export", "export-eagle", "export-easyeda", "sexpr", "import-formats", "import-eagle", "import-easyeda-log", "import-easyeda", "import-easyeda-pro",
  "netlist", "length-tuning", "autorouter", "fanout", "teardrops", "designator-place", "designator-plan", "dxf", "mcad", "mcad-idx", "arrange",
  "router", "bus-route", "route-suggest", "dfa", "design-query-geometry", "diagnostics", "drc-pours"]) require(af(f + ".js"));

const FIX = path.join(ROOT, "tests/fixtures/altium/pidp11-io-expander");
const FILES = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"];
const sources = FILES.map(name => [name, new Uint8Array(fs.readFileSync(path.join(FIX, name)))]);
// Imported once: every variant is a copy, so generated ids are the same in all of them.
let imported;
function importProject() {
  if (!imported) {
    imported = Waffle.project("PiDP"); imported.documents = []; imported.library = [];
    for (const [name, bytes] of sources) { const r = WaffleAltiumIO.read(name, bytes); imported.documents.push(...(r.documents || [])); imported.library.push(...(r.library || [])); }
    WaffleImportLink.reconcile(imported, imported.documents);
  }
  return structuredClone(imported);
}
// A copy of the footprint that no output can mistake for the original: moved pads, larger drills and pads,
// moved artwork and one extra keep-out.
function shifted(fp) {
  const alt = structuredClone(fp); alt.name = "ALT_" + (fp.name || "fp");
  for (const pd of alt.pads || []) { pd.x = (pd.x || 0) + .37; pd.y = (pd.y || 0) - .23; if (pd.drill > 0) pd.drill = +(pd.drill * 1.25).toFixed(4); pd.w = (pd.w || 1) * 1.1; }
  for (const s of alt.shapes || []) { if (Array.isArray(s.points)) s.points = s.points.map(([x, y]) => [x + .37, y - .23]); if (Number.isFinite(s.x)) { s.x += .37; s.y -= .23; } }
  (alt.shapes ||= []).push({kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: [[-.2, -.2], [.2, -.2], [.2, .2], [-.2, .2]]});
  return alt;
}
function variant(kind) {
  const p = importProject(), pcb = p.documents.find(d => d.kind === "pcb");
  const used = new Set(pcb.items.filter(i => i.kind === "part").map(i => i.def));
  for (const def of p.library) if (used.has(def.id) && def.footprint) {
    const alt = shifted(def.footprint);
    if (kind === "baked") { def.footprint = alt; def.footprints = [alt]; } else def.footprints = [def.footprint, alt];
  }
  if (kind === "alternate") for (const i of pcb.items) if (i.kind === "part") {
    const def = p.library.find(d => d.id === i.def);
    if (def?.footprints) i.footprintName = def.footprints[1].name;
  }
  return {p, pcb, defs: new Map(p.library.map(d => [d.id, d]))};
}

const DATE = new Date(Date.UTC(2026, 5, 15, 12));
const text = x => typeof x === "string" ? x : x instanceof Uint8Array ? Buffer.from(x).toString("base64")
  : JSON.stringify(x, (k, v) => v instanceof Map ? [...v] : v instanceof Set ? [...v] : ArrayBuffer.isView(v) ? Array.from(v) : v);
// Generated ids differ from run to run.
const scrub = s => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "U");
// EasyEDA Pro names footprints and devices by a hash of their key, and a part on an alternate footprint keys
// its footprint by name as well: compare the members in written order with each id replaced by its order of
// first appearance.
function proMembers(files) {
  const ids = new Map(), id = h => ids.get(h) ?? (ids.set(h, "#" + ids.size), ids.get(h));
  return [...WaffleZip.unzip(files[0].bytes)].map(([name, bytes]) => name + "\n" + Buffer.from(bytes).toString("utf8"))
    .join("\n").replace(/\b[0-9a-f]{32}\b/g, id);
}
const round = v => JSON.parse(JSON.stringify(v, (k, x) => typeof x === "number" ? +x.toFixed(4) : x));
const firstPart = pcb => pcb.items.filter(i => i.kind === "part").sort((a, b) => String(a.ref).localeCompare(String(b.ref)))[0];

const probes = {
  "fabrication outputs": ({p, pcb}) => Object.fromEntries(WaffleFabOutputs.build(p, pcb.id, {date: DATE}).files.map(f => [f.name, text(f.content)])),
  "ODB++": ({p, pcb}) => {
    const data = WaffleODBData; let files;
    globalThis.WaffleODBData = {...data, electrical(...a) { const w = data.electrical(...a); return {...w, write(out, root) { const st = w.write(out, root); files = out; return st; }}; }};
    try { WaffleODB.build(p, pcb.id, {origin: "absolute"}); } finally { globalThis.WaffleODBData = data; }
    return Object.fromEntries([...files].map(([k, v]) => [k, text(v)]));
  },
  "IPC-2581": ({p, pcb}) => { const r = WaffleIPC2581.build(p, pcb.id, {date: DATE}); return text(r?.content ?? r); },
  "KiCad board": ({p, pcb}) => WaffleKiCad.exportBoard(p, pcb).content,
  "Altium board": ({p, pcb}) => { const r = WaffleAltiumExport.exportBoard(p, pcb); return {content: r.content, counts: r.counts, diagnostics: r.diagnostics}; },
  "EAGLE": ({p}) => text(WaffleEagleExport.export(p, {}, {add() {}, note() {}})),
  "EasyEDA Pro": ({p, pcb}) => proMembers(WaffleEasyEDAExport.export(p, {edition: "pro", scope: "document", documentId: pcb.id, date: DATE}, {add() {}}).files),
  "EasyEDA Standard": ({p, pcb}) => text(WaffleEasyEDAExport.export(p, {edition: "standard", scope: "document", documentId: pcb.id}, {add() {}}).files),
  "DXF": ({pcb, defs}) => text(WaffleDXF.exportBoard(pcb, defs, {layers: ["Top", "Bottom", "Silk", "Bottom silk"]})),
  "MCAD snapshot": ({p, pcb}) => { const s = WaffleMCAD.snapshot(p, pcb); delete s.time; delete s.created; return round(s); },
  "netlist": ({p, pcb}) => WaffleNetlist.kicad(WaffleNetlist.extract(p, {source: "pcb", board: pcb.id})),
  "connectivity": ({p, pcb, defs}) => { const r = WaffleConnectivity.inspect(pcb, defs, {project: p}); return {nets: r.nets?.length, unrouted: r.unrouted?.length ?? r.ratsnest?.length, shorts: r.shorts, opens: r.opens}; },
  "DRC": ({p, pcb, defs}) => WaffleRules.drc(pcb, defs, WaffleRules.effective ? WaffleRules.effective(pcb, p) : WaffleRules.defaults(), {project: p, limit: 100000})
    .violations.map(v => [v.type, v.title, v.at?.map(n => +n.toFixed(3))]).sort(),
  "keep-out check": ({pcb, defs}) => WafflePCBDraw.keepoutViolations(pcb, defs, {limit: Infinity}).map(v => v.id + v.title).sort(),
  "net lengths": ({pcb, defs}) => round([...WaffleLength.netLengths(pcb, defs)]),
  "teardrops": ({pcb, defs}) => round(WaffleTeardrops.plan(pcb, defs, {}).add ?? WaffleTeardrops.plan(pcb, defs, {})),
  "fanout": ({pcb, defs}) => round(WaffleFanout.plan(pcb, defs, {parts: [firstPart(pcb).id]})),
  // (The designators of locked parts stay where they are.)
  "designator placement": ({pcb, defs}) => {
    for (const i of pcb.items) if (i.kind === "part") i.locked = false;
    return round(WaffleDesignatorPlan.run(pcb, defs, {}).moves);
  },
  "component classes member table": ({pcb, defs}) => [...WaffleComponentClasses.memberInfo(pcb, defs)].map(([ref, row]) => [ref, row.fp]),
  // Arrange packs parts unlocked and moved off the board by their boxes, clear of the fixed parts' boxes, and pulls them
  // toward fixed parts on the same nets.
  "arrange": ({pcb, defs}) => {
    const parts = pcb.items.filter(i => i.kind === "part").sort((a, b) => String(a.ref).localeCompare(String(b.ref))).slice(0, 6);
    for (const i of parts) { i.x += 500; i.locked = false; }
    return round(WaffleArrange.plan(pcb, defs, {ids: parts.map(i => i.id), region: "board"}).moves);
  },
  // A GND pour on both outer layers over the board: its copper clears the placed pads, and the pour check
  // measures against them.
  "pours": ({pcb, defs}) => {
    const b = Waffle.bounds(pcb.outline?.length ? pcb.outline : pcb.items.filter(i => Number.isFinite(i.x)).map(i => [i.x, i.y]));
    const ring = [[b[0] - 1, b[1] - 1], [b[2] + 1, b[1] - 1], [b[2] + 1, b[3] + 1], [b[0] - 1, b[3] + 1]];
    pcb.items = pcb.items.filter(i => i.kind !== "polygon");
    for (const layer of ["Top", "Bottom"]) pcb.items.push({...WafflePolygonPour.make(ring, {net: "GND", layer, pourIndex: 0, removeDeadCopper: false}), id: "probe-pour-" + layer});
    const rules = {...WaffleRules.defaults(), defaults: {...WaffleRules.defaults().defaults, clearance: .2}};
    pcb.rules = rules;
    const r = WafflePolygonPour.repourAll(pcb, defs, {reuse: false});
    pcb.pcbDrawing = {...(pcb.pcbDrawing || {}), pours: r.regions};
    return {regions: round(r.regions), violations: WaffleDRCPours.verify(pcb, defs, rules).violations.map(v => [v.title, +(+v.actual).toFixed(4)])};
  },
  // Re-routing a bus starts from each member's pad as it is now, on the part's placed footprint.
  "bus reroute": ({p, pcb, defs}) => {
    const part = pcb.items.find(i => i.kind === "part" && i.ref === "D1") || pcb.items.find(i => i.kind === "part" && Object.values(i.pinNets || {}).filter(Boolean).length >= 2);
    if (!part) return null;
    const pins = Object.entries(part.pinNets).filter(([, n]) => n).slice(0, 2);
    const rec = {members: pins.map(([pad, net]) => ({net, part: part.id, pad, at: [0, 0]})), ids: [], nets: pins.map(([, n]) => n), layer: part.layer || "Top",
      clicks: [{kind: "click", at: [part.x, part.y - 4]}]};
    const {ms, ...r} = WaffleBusRoute.reroutePlan(pcb, defs, rec, {project: p}).r;
    return round({...r, plan: {...r.plan, add: r.plan.add.map(({id, ...i}) => i)}});
  },
  // Design query distances between parts measure their placed footprints. Without body or courtyard artwork
  // (dropped here from the non-mirror definitions) a part's extent is its pad bounds.
  "design query distances": ({pcb, defs}) => {
    const bare = f => f && {...f, shapes: (f.shapes || []).filter(s => !s.style && !/^Mechanical 1[35]$/.test(s.layer || ""))};
    const view = new Map([...defs].map(([id, d]) => [id, d.mirrorOf ? d : {...d, footprint: bare(d.footprint), ...(d.footprints ? {footprints: d.footprints.map(bare)} : {})}]));
    const g = WaffleDesignQueryGeometry.create({doc: pcb, defs: view}), parts = pcb.items.filter(i => i.kind === "part");
    return round(parts.slice(1, 12).map((q, n) => g.distanceMm({id: parts[n].id}, {id: q.id})));
  },
  // The route suggestion's board window takes each part by the reach of its placed footprint.
  "route suggest window": ({p, pcb, defs}) => {
    globalThis.WaffleNavHost = {doc: () => pcb, defs: () => defs, project: () => p};
    try {
      const b = Waffle.bounds(pcb.items.filter(i => i.kind === "part").map(i => [i.x, i.y])), out = [];
      for (let x = b[0]; x <= b[2]; x += 3) for (let y = b[1]; y <= b[3]; y += 3)
        out.push(WaffleRouteSuggest._build({from: [x, y], to: [x, y], net: "GND"}).items.filter(i => i.kind === "part").map(i => i.ref).sort().join(","));
      return out;
    } finally { delete globalThis.WaffleNavHost; }
  },
};

const results = [];
for (const [name, probe] of Object.entries(probes)) {
  const run = kind => scrub(text(probe(variant(kind))));
  const alternate = run("alternate"), baked = run("baked"), control = run("control");
  assert.equal(alternate, baked, name + ": a part on an alternate footprint gives the same result as that footprint as the default");
  results.push([name, control !== baked]);
}
const blind = results.filter(([, power]) => !power).map(([name]) => name);
assert.deepEqual(blind, [], "every probe sees the footprint (the control, which ignores the alternate, differs)");
console.log("placed-footprint-differential: " + results.length + " outputs and tools agree for alternate and default footprints");

// A mirror definition saved by an older release (legacy mirrorSig) stores its pad polygon unmirrored; the owner
// reads it corrected. Every probe gives the legacy definition the same result as that corrected footprint
// stored as-is under a current signature, and differs from the stored pads read without the correction.
const {nativeCAD} = require("../support/native-cad.cjs");
function legacyVariant(kind) {
  const p = nativeCAD("saved-mirror"), pcb = p.documents.find(d => d.kind === "pcb"), defs = new Map(p.library.map(d => [d.id, d]));
  const part = pcb.items.find(i => i.kind === "part"), saved = defs.get(part.def);
  if (kind !== "legacy") {
    const corrected = Waffle.placedFootprint(defs, part, pcb);
    if (kind === "baked") saved.footprint = corrected;
    saved.mirrorSig = "current";
  }
  return {p, pcb, defs};
}
{
  const {pcb, defs} = legacyVariant("legacy"), part = pcb.items.find(i => i.kind === "part");
  assert.notDeepEqual(Waffle.placedFootprint(defs, part, pcb), defs.get(part.def).footprint, "the fixture's legacy mirror needs the correction");
}
// Without an undo store (as in a worker), the correction is read once per definition and inner-layer count:
// the same inputs give the same object, with or without the board.
{
  assert.equal(globalThis.WaffleJournal, undefined, "this test runs without an undo store");
  const {pcb, defs} = legacyVariant("legacy"), part = pcb.items.find(i => i.kind === "part");
  const mirror = Waffle.pcbMirror, derive = mirror.footprint;
  let derived = 0;
  mirror.footprint = (...a) => (derived++, derive(...a));
  try {
    const first = Waffle.placedFootprint(defs, part, pcb), loose = Waffle.placedFootprint(defs, part);
    for (let n = 0; n < 50; n++) {
      assert.equal(Waffle.placedFootprint(defs, part, pcb), first, "one object for the part on its board");
      assert.equal(Waffle.placedFootprint(defs, part), loose, "one object for the part without its board");
      assert.equal(Waffle.placedDefinition(defs, part, pcb).footprint, first, "the placed definition carries the same footprint");
    }
    assert.ok(derived <= 2, "100 reads derive the mirror at most once per inner-layer count (" + derived + ")");
  } finally { mirror.footprint = derive; }
}
const legacy = [];
for (const [name, probe] of Object.entries(probes)) {
  let out;
  try { out = Object.fromEntries(["legacy", "baked", "stored"].map(kind => [kind, scrub(text(probe(legacyVariant(kind))))])); }
  catch (e) { legacy.push([name, "error: " + e.message]); continue; }
  assert.equal(out.legacy, out.baked, name + ": a legacy mirror reads as its corrected footprint");
  legacy.push([name, out.stored !== out.baked]);
}
// The fixture's correction is a pad polygon: the outputs that write pad shapes, and the pour that clears them,
// see it. On main's code the KiCad board, Altium board, both EasyEDA writers and the pours read the stored pads.
assert.deepEqual(legacy.filter(([, power]) => power !== true && power !== false), [], "every probe runs on the legacy mirror");
assert.deepEqual(legacy.filter(([, power]) => power === true).map(([name]) => name),
  ["fabrication outputs", "ODB++", "IPC-2581", "KiCad board", "Altium board", "EasyEDA Pro", "EasyEDA Standard", "pours"], "the outputs that write or clear pad shapes see the correction");
console.log("legacy mirror: " + legacy.length + " outputs and tools read the corrected footprint");
