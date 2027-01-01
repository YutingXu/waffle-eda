"use strict";
// The EasyEDA census rules (tests/e2e/census-easyeda.cjs) can fail. One kind of model field at a time (the width of
// every track, the justify of every label) is broken in the designs of the census, and every row that says "held"
// must be rejected by one of these at least. Then the Import Report is silenced, and every row that says "reported"
// must turn to lost. A rule that passes whatever the model holds would hide the losses it is there to find.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const root = path.join(__dirname, "../..");
require("../e2e/modules.cjs").load(root);
const Census = require("../e2e/census-easyeda.cjs");

const designs = Census.FIXTURES.map(({id, files}) => {
  const set = files.map(p => ({name: path.basename(p), bytes: new Uint8Array(fs.readFileSync(path.join(root, p)))})), result = WaffleTranslators.import(set, {name: id, source_rules: "use"}), entries = Census.census(set);
  const rows = imported => new Map(Census.account(entries, imported, set).map(r => [r.id, r]));
  const text = JSON.stringify(result.model), base = rows({model: JSON.parse(text), report: result.report});
  for (const r of base.values()) assert.ok(r.pass, id + " " + r.id + ": " + r.detail.join("; "));
  return {id, report: result.report, entries, kinds: new Set(entries.map(e => e.kind)), model: () => JSON.parse(text), rows, base};
});

// Every object of a model that has fields of its own: [what it is, object].
function* objects(model) {
  const inside = function* (name, o) {
    yield [name, o];
    for (const [k, v] of Object.entries(o)) {
      if (k === "parameters" || k === "pinNets" || k === "paramShow" || k === "objects") yield [name + "." + k, v];
      if (k === "parameters" && name.endsWith("schPaint")) for (const x of Object.values(v)) yield [name + ".parameter", x];
      if (["boardLabels", "hiddenBoardLabels", "shapes", "pads", "pins", "layers", "contour"].includes(k) && Array.isArray(v)) for (const x of v) yield* inside(name + "." + k, x);
      if (["schPaint", "ref", "value", "regionShape", "boardShape", "stackup", "footprint", "symbol", "schDrawing"].includes(k) && v && typeof v === "object") yield* inside(name + "." + k, v);
      if (k === "cutouts") for (const ring of v) for (const x of ring) yield* inside(name + ".cutouts", x);
    }
  };
  for (const r of model.rules?.list || []) yield* inside("rule." + r.type, r);
  for (const d of model.library) yield* inside("library", d);
  for (const d of model.documents) { yield* inside(d.kind, d); for (const i of d.items) yield* inside(d.kind + "." + i.kind, i); }
}
const LINKS = new Set(["id", "kind", "def", "type", "version", "format"]);
// Another value of the same kind; what holds further objects stays, for they are broken on their own.
const broken = v => typeof v === "number" ? v + .77 : typeof v === "string" ? v + "?" : typeof v === "boolean" ? !v : v === undefined ? true :
  Array.isArray(v) && typeof v[0] === "number" ? v.map(x => x + .77) : Array.isArray(v) && Array.isArray(v[0]) && typeof v[0][0] === "number" ? [broken(v[0]), ...v.slice(1)] : v;
const fields = new Map();
for (const d of designs) for (const [what, o] of objects(d.model())) for (const [k, v] of Object.entries(o)) if (!LINKS.has(k)) fields.set(what + "\0" + k, fields.get(what + "\0" + k) || typeof v === "boolean");

// What a broken model turns: an object that is gone is lost, or is now one more that the report speaks for.
const rejected = new Set();
const note = (d, model) => { for (const [id, r] of d.rows({model, report: d.report})) if (r.metric.lost > 0 || d.kinds.has(id) && r.metric.reported > d.base.get(id).metric.reported) rejected.add(id); };
for (const [key, flag] of fields) for (const d of designs) {
  const [what, field] = key.split("\0"), model = d.model();
  let changed = false;
  for (const [name, o] of objects(model)) if (name === what && (flag || Object.hasOwn(o, field))) { const v = broken(o[field]); changed ||= v !== o[field]; o[field] = v; }
  if (changed) note(d, model);
}
// The keys of a dictionary, and documents that are not there at all.
for (const d of designs) for (const dictionary of ["pinNets", "parameters", "paramShow"]) {
  const model = d.model();
  for (const [name, o] of objects(model)) if (name.endsWith("." + dictionary)) for (const [k, v] of Object.entries(o)) { delete o[k]; o[k + "?"] = v; }
  note(d, model);
}
for (const d of designs) { const model = d.model(); model.documents = []; model.rules = null; note(d, model); }
const never = new Set();
for (const d of designs) for (const [id, r] of d.base) if (r.metric.held > 0 && !rejected.has(id)) never.add(id);
// The fields that place an object are compared by finding it, so the row of the object speaks for them.
for (const d of designs) for (const e of d.entries) for (const f of Object.keys(e.fields)) if (rejected.has(e.kind) && Census.placing(e.kind, f)) never.delete(e.kind + "." + f);
assert.deepEqual([...never], [], "rows that hold whatever the model says");

// Telling the user is what lets a loss pass, unless the row has a reason to be outside a design besides.
const told = new Set(), silent = new Set();
for (const d of designs) {
  const model = d.model(); delete model.importNotes; for (const doc of model.documents) delete doc.notes;
  for (const [id, r] of d.rows({model, report: {kinds: [], notes: []}})) {
    if (!d.base.get(id).metric.reported) continue;
    told.add(id); if (r.metric.lost + r.metric.unplaced > 0 || r.metric.outside > d.base.get(id).metric.outside) silent.add(id);
  }
}
assert.deepEqual([...told].filter(id => !silent.has(id)), [], "reported rows that pass without the report");
// A note speaks for as many objects as it counts.
const uncounted = d => d.rows({model: d.model(), report: {...d.report, notes: d.report.notes.map(n => n.replace(/ \(\d+\)$/, ""))}});
const short = new Set(designs.flatMap(d => [...uncounted(d).values()].filter(r => r.metric.lost).map(r => r.id)));
for (const id of ["pro-sch/POLY.strokeStyle", "pro-sch/ATTR.keyVisible"]) assert.ok(short.has(id), id + " needs a note that counts it; short are " + [...short].join(", "));
const held = new Set(designs.flatMap(d => [...d.base.values()].filter(r => r.metric.held > 0).map(r => r.id)));
console.log("PASS EasyEDA census rules: " + held.size + " held rows reject a broken model (" + fields.size + " kinds of field), " + told.size + " reported rows need the report");
