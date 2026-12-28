"use strict";
// Real public boards in states nobody imports: no board of the corpora has a shelved pour, copper of no net, copper
// without a pour or a layer spelled by its display name. Each board is damaged so by seed, and two boards that are
// physically the same must get the same films, drill files, rule check and connectivity (variants.cjs observe).
// The two boards in tests/fixtures/import always run; the downloaded corpora run with --corpus, and are skipped when absent.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const H = require("./host.cjs"), V = require("./variants.cjs"), {random} = require("./boards.cjs");
const G = globalThis, CACHE = path.join(os.homedir(), ".cache/waffle/permissive-corpus");
const IN_REPO = ["tests/fixtures/import/demo.kicad_pcb", "tests/fixtures/import/demo-eagle.brd"].map(f => path.join(H.root, f));
// Permissively licensed boards with pours, small enough to fill many times.
const CACHED = ["eagle/infidel-sensor-smt/filaSens.brd", "eagle/magenc-board/MagEnc.brd", "eagle/bluecubemod-r2/BlueCubeModR2.brd", "kicad/navien/hardware/navien.kicad_pcb",
  "kicad/rp2040-minimal/RP2040_minimal.kicad_pcb", "kicad/hawk/hardware/hawk.kicad_pcb", "altium/fico-44/PCB/PCB_FICO-44.pcbdoc"].map(f => path.join(CACHE, f));

function open(file) {
  const bytes = new Uint8Array(fs.readFileSync(file)), model = G.WaffleTranslators.import([{name: path.basename(file), bytes}], {name: "Board", source_rules: "use"}).model;
  return H.reopen(G.WaffleImportExport.snapshot(model));
}
// A copy of the board after a change to its document.
function changed(p, change) { const q = JSON.parse(JSON.stringify(p)); G.WaffleSignals?.attach(q); change(H.boardOf(q), q); return q; }

// The pairs of boards that must look the same: {says, a, b, relation}.
function* pairs(p, r) {
  const pours = H.boardOf(p).items.filter(i => i.kind === "polygon" && !i.cutout && !i.shelved && (H.boardOf(p).pcbDrawing?.pours || []).some(x => x.polygon === i.id));
  if (pours.length) {
    const id = r.pick(pours).id, doc = H.boardOf(p).id;
    yield {relation: 4, says: "differ between a pour that is deleted and one that is shelved", a: H.mcp(p, "pour", {action: "shelve", polygon_ids: [id]}).project, b: H.mcp(p, "delete_items", {document_id: doc, ids: [id]}).project};
    const alone = net => changed(p, (d, q) => { d.items = d.items.filter(i => i.kind !== "polygon" || i.cutout); H.keepCopper(d, x => x.polygon === id); H.orphan(d, () => true, net); G.WafflePCBPours.storeSignature(d, H.defsOf(q), q); });
    yield {relation: 4, says: "differ between copper of no net and of a net nothing else has", a: alone("ALONE"), b: alone("")};
  }
  const kinds = [...new Set(H.boardOf(p).items.map(V.kindOf))].filter(k => k && k !== "via"), kind = r.pick(kinds);
  yield {relation: 5, says: "change when " + V.saysOf({way: "file", kind}), a: p, b: () => H.mcp(H.reopen(p, V.speller(kind)), "pour", {action: "repour"}).project};
}
function check(file, seed) {
  const fails = [], raw = open(file), p = H.mcp(raw, "pour", {action: "repour"}).project, name = path.basename(file), d = H.boardOf(p);
  const xs = d.outline.map(q => q[0]), ys = d.outline.map(q => q[1]), across = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const b = {outline: d.outline, inner: G.WaffleStackup.copperLayers(d, H.defsOf(p)).length - 2, pixel: Math.max(.04, across / 1500)};
  // Checking the rules is reading: the picture after it is the picture before it.
  const look = ["render", {format: "svg", width: 400, airwires: false}], [one, , two] = H.session(raw, [look, ["drc"], look]).answers;
  if (one.body !== two.body) fails.push({relation: 4, consumer: "DRC", says: "changes the board it reads", detail: `${name}: a picture of ${one.body.length} characters before, ${two.body.length} after`});
  for (const x of pairs(p, random(seed))) {
    let q; try { q = typeof x.b === "function" ? x.b() : x.b; } catch (e) { fails.push(V.refusal(e, x.says.replace("change when ", ""))); continue; }
    // (Copper of a net of its own is short to the net it touches; copper of no net is not.)
    const shortOnly = d => {
      const parts = d.split(", "), minus = parts.filter(s => s.startsWith("-")), plus = parts.filter(s => s.startsWith("+"));
      return minus.length > 0 && minus.length === plus.length && minus.every((s, i) => s.endsWith(" short") && "+" + s.slice(1, -5) === plus[i]);
    };
    const named = f => x.says.endsWith("nothing else has") && (f.consumer === "connectivity" && (/ALONE/.test(f.detail) || shortOnly(f.detail)) || f.consumer === "DRC" && f.detail.startsWith("-short "));
    for (const f of V.compare(V.observe(x.a, b), V.observe(q, b), "")) if (!named(f)) fails.push({...f, relation: x.relation, says: x.says, detail: `${name}: ${f.detail}`});
  }
  return fails;
}
const files = all => [...IN_REPO, ...(all ? CACHED.filter(f => fs.existsSync(f)) : [])];
module.exports = {files, check};
