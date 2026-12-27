"use strict";
// Copper text prints more than its own row says: another object's field ({R1.Value}), the board's name ({Sheet.Name}),
// a project parameter (.Rating), a schematic part's value. The persistent DRC worker (the real client, mirror and
// bundled worker), whose certificate store is built between edits, gives the Clearance findings of a fresh clone of
// the project after each: a value and a rule changed before one check, in each shape a rule edit reaches the worker
// in; the board renamed; and random edits of texts' sources, of rules and of other objects.
// Run: node tests/checks/drc-text-fields.cjs [seed] [steps]
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
const {thread} = require("../support/packed-mirror.cjs");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const app = resolve(__dirname, "../../app"), {appFileFrom} = require("../support/app-source-paths.cjs");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js", "parts.js", "note-fields.js"])
  require(appFileFrom(app, file));
require(resolve(app, "drc-worker-source.js"));
globalThis.document = {baseURI: "https://waffle.test/app/index.html"};
const Now = Date, U = WaffleUndoStore, J = WaffleJournal, R = WaffleRules, SEED = +(process.argv[2] || 0), STEPS = +(process.argv[3] || 40);

// A board of tracks and parts under labels and footprint texts that show fields, and its worker.
function bench() {
  const project = Waffle.project("Text"), doc = project.documents.find(d => d.kind === "pcb"), sch = project.documents.find(d => d.kind !== "pcb");
  const resistor = WaffleParts.catalogue.find(d => d.id === "std-r"), lettered = structuredClone(resistor);
  lettered.id = "lettered";
  lettered.footprint.shapes = [...(lettered.footprint.shapes || []), {kind: "text", layer: "Top", text: "{R1.Value}", x: 0, y: 1.6, size: 1}, {kind: "text", layer: "Top", text: "{R2.Value}", x: 0, y: -2, size: 1}];
  project.library = [resistor, lettered]; project.parameters = {Rating: "11"};
  const defs = new Map(project.library.map(d => [d.id, d]));
  const part = (id, ref, def, x, y, value) => ({id, kind: "part", def, ref, value, x, y, angle: 0, layer: "Top", pinNets: {"1": "A", "2": "B"}});
  doc.name = "Main"; doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.items.push(part("u1", "R1", "std-r", 30, 20, "8888"), part("u2", "R2", "std-r", 34, 20, "b"), part("u3", "R3", "lettered", 10, 20, "5"), part("u4", "R4", "lettered", 20, 20, "6"));
  for (const [k, text] of ["{R1.Value}", "{R2.Value}", "{Sheet.Name}", ".Rating", "{R7.Value}", "{R1.Value}{Project.Name}", "AB"].entries())
    doc.items.push({id: "l" + k, kind: "label", layer: k % 5 === 4 ? "Bottom" : "Top", text, x: 4 + k * 5, y: 10 + k % 2 * 4, size: 2, net: ""});
  for (let k = 0; k < 70; k++) {
    const x = 3 + k % 35, y = 8 + Math.floor(k / 35) * 5;
    doc.items.push({id: "t" + k, kind: "track", layer: k % 6 ? "Top" : "Bottom", net: ["A", "B", "C", "GND"][k % 4], width: .1, points: [[x, y], [x, y + .6 + k % 5 * .6]]});
  }
  sch.items.push({id: "s7", kind: "part", def: "std-r", ref: "R7", value: "8888", x: 5, y: 5, angle: 0});
  doc.items.push(WafflePolygonPour.make([[1, 1], [39, 1], [39, 29], [1, 29]], {id: "pour", net: "GND", layer: "Top", clearance: .2}));
  WaffleSignals.attach(project);
  const book = structuredClone(WaffleProjectRules.book(project));
  book.list.find(r => r.type === "clearance").gap = .3; project.rules = book;
  WafflePolygonPour.apply(doc, defs, {project, reuse: false});
  const past = [], next = [], workers = [], modes = {};
  U.reset(); U.mark(project);
  const client = WaffleLivePourClient.create(() => {
    const worker = thread(`
      const {parentPort, workerData} = require("node:worker_threads");
      globalThis.postMessage = msg => parentPort.postMessage(msg);
      new Function("require", "module", workerData)();
      // (the worker's date, which {Sheet.CurrentDate} prints: a day the test sets)
      const Now = Date; let day = null;
      globalThis.Date = class extends Now { constructor(...a) { super(...a.length || !day ? a : [day]); } };
      parentPort.on("message", data => { if (data.day) day = data.day; else globalThis.onmessage({data}); });
    `, {later: true, workerData: WaffleDRCWorkerSource}), port = {postMessage: data => worker.postMessage(data), terminate: () => worker.terminate()};
    workers.push(worker);
    worker.on("message", data => port.onmessage?.({data})); worker.on("error", error => port.onerror?.(error));
    return port;
  });
  const ask = operation => {
    const version = J.documentVersions(doc, project, true), outer = [version.floor, version.outer, version.project, version.parameters, version.library].join("/");
    return client.check(doc, defs, project, J, () => true, {operation, version, outer, preferences: {}, checkPours: true, seedOnline: true, budget: 30});
  };
  const names = list => list.filter(v => v.type === "clearance" && v.what !== "Keep-out").map(v => [v.id, v.otherId, v.title, v.actual.toFixed(6), v.required].join(" ")).sort();
  const clone = () => {
    const p = structuredClone(project), d = p.documents.find(x => x.id === doc.id);
    return R.drc(d, new Map(p.library.map(x => [x.id, x])), R.stored(d, p), {project: p, types: ["clearance"], checkMode: "online", limit: Infinity}).violations;
  };
  return {project, doc, sch, modes, item: id => doc.items.find(i => i.id === id),
    edit(fn) { U.checkpoint(past, next, U.mark(project)); fn(); J.record(project); },
    undo() { if (past.length) U.jump(past, next, U.mark(project), -1); },
    certificates: () => ask("certificates"),
    today(day) { // for the worker and the clone here, until close()
      for (const worker of workers) worker.postMessage({day});
      globalThis.Date = class extends Now { constructor(...a) { super(...a.length ? a : [day]); } };
    },
    async check(what) {
      const r = await ask("online"), have = names(r.violations);
      modes[r.mode] = (modes[r.mode] || 0) + 1;
      assert.deepEqual(have, names(clone()), what);
      return have;
    },
    close() { globalThis.Date = Now; client.close(); return Promise.all(workers.map(w => w.terminate())); }
  };
}
const clearance = project => project.rules.list.findIndex(r => r.type === "clearance");
const RULE = {
  "the list replaced": (p, gap) => { p.rules.list = p.rules.list.map((r, k) => k === clearance(p) ? {...r, gap} : r); },
  "its row replaced": (p, gap) => { const k = clearance(p); p.rules.list[k] = {...p.rules.list[k], gap}; },
  "its row edited in place": (p, gap) => { p.rules.list[clearance(p)].gap = gap; }
};
require("../support/async-suite.cjs")(async () => {
  {
    const b = bench();
    try {
      let gap = .3;
      await b.check("opened"); await b.certificates();
      // Fewer strokes, more, and as many.
      for (const [shape, set] of Object.entries(RULE)) for (const value of ["11", "8888", "b", "d"]) {
        const what = shape + " and the value " + value + " before one check";
        b.edit(() => { b.item("u1").value = value; set(b.project, gap = gap === .3 ? .35 : .3); });
        await b.check(what); await b.certificates();
        b.edit(() => { b.item("t3").width = b.item("t3").width === .1 ? .11 : .1; });
        await b.check(what + ", then a track"); await b.certificates();
      }
      console.log("ok - a shown value and a Clearance rule changed before one check, in each shape of a rule edit");
      const named = list => list.filter(x => x.includes("{Sheet.Name}")).length, seen = new Set();
      for (const [name, rule] of [["1", false], ["Board 8888", false], ["1", true], ["Main", true]]) {
        const what = "the board renamed " + name + (rule ? " with a rule edit" : "");
        b.edit(() => { b.doc.name = name; if (rule) RULE["the list replaced"](b.project, gap = gap === .3 ? .35 : .3); });
        seen.add(named(await b.check(what)));
        b.edit(() => { b.item("t4").width = b.item("t4").width === .1 ? .11 : .1; });
        await b.check(what + ", then a track"); await b.certificates();
      }
      assert.ok(seen.size > 1, "the name's findings follow it");
      // Two sources at once: an object a text names, and the board's name, which no object does.
      b.edit(() => { b.item("u1").value = "8888"; b.doc.name = "1"; RULE["the list replaced"](b.project, gap = gap === .3 ? .35 : .3); });
      await b.check("a value, the board's name and a rule"); await b.certificates();
      console.log("ok - a board renamed after its certificates were built");
      // The same ink under other text: a finding names the text as it is now.
      const near = list => list.some(x => / ?l0 /.test(x) && x.includes("{R1.Value}"));
      assert.ok(near(await b.check("before the text")), "a finding names the text");
      b.edit(() => { b.item("l0").text = "8888"; });
      assert.ok(!near(await b.check("the field replaced by its value")), "and then the value");
      await b.certificates();
      // A text's places in the store are given to the next object: tracks where it was, and one of another text.
      b.edit(() => { b.doc.items.splice(b.doc.items.findIndex(i => i.id === "l0"), 1); });
      await b.check("a text removed");
      b.edit(() => { for (let k = 0; k < 20; k++) b.doc.items.push({id: "n" + k, kind: "track", layer: "Top", net: "N" + k, width: .1, points: [[4 + k * .4, 18], [4 + k * .4, 19]]}); });
      await b.check("tracks added after it");
      b.edit(() => { b.project.name = "7"; });
      await b.check("the project renamed after it");
      b.edit(() => { b.doc.items.push({id: "l9", kind: "label", layer: "Top", text: "{R1.Value}", x: 5, y: 18, size: 1, net: ""}); });
      await b.check("a text added");
      b.edit(() => { b.item("u1").value = "11"; RULE["its row replaced"](b.project, .2); });
      await b.check("its value and a rule");
      // An object's own row edited in the step that changes what it shows: the row found for its text is the edited one.
      const shown = {"a text moved": () => { b.item("l9").x = 9; }, "a text deleted": () => { b.doc.items.splice(b.doc.items.findIndex(i => i.id === "l9"), 1); }, "a part with text moved": () => { b.item("u3").x = 14; }};
      for (const [what, own] of Object.entries(shown)) for (const value of ["1", "8888"]) {
        b.edit(() => { own(); b.item("u1").value = value; });
        await b.check(what + " and its value " + value); await b.certificates();
        b.undo(); await b.check(what + " and its value " + value + ", undone"); await b.certificates();
      }
      // A new day, and a value beside it.
      b.edit(() => { b.item("l2").text = "{Sheet.CurrentDate}"; b.item("l2").size = 1; b.item("l2").x = 5; });
      await b.check("a date"); await b.certificates();
      b.today("2111-11-11T12:00:00Z");
      b.edit(() => { b.item("u1").value = "8888"; });
      await b.check("another day and a value"); await b.certificates();
      // A rule's scope reads a field that is not in the ink.
      b.edit(() => { const rule = b.project.rules.list[clearance(b.project)]; b.project.rules.list = [...b.project.rules.list.map(r => r === rule ? {...r, priority: 2} : r), {...rule, id: "locked", name: "Locked", priority: 1, gap: .5, scope: {kind: "query", value: "object where locked"}}]; });
      const loose = await b.check("a rule for locked objects"); await b.certificates();
      b.edit(() => { b.item("l9").locked = true; });
      assert.notDeepEqual(await b.check("a text locked"), loose, "the rule holds for it");
      b.edit(() => { RULE["the list replaced"](b.project, .22); });
      await b.check("a rule edited after it");
      console.log("ok - copper texts replaced, removed, added and moved with the value they show, and under a rule that reads a field of theirs");
    } finally { await b.close(); }
  }
  const modes = {};
  for (const seed of SEED ? [SEED] : [1, 2, 3]) {
    let s = seed;
    const rnd = () => (s = (Math.imul(s, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648, pick = list => list[Math.floor(rnd() * list.length)];
    const VALUES = ["11", "8888", "b", "d", "", "1", "10k", "6", "9", " "], b = bench();
    let added = 0;
    const EDITS = {
      value: () => { const i = b.item(pick(["u1", "u2"])); if (i) i.value = pick(VALUES); },
      other: () => { b.sch.items.find(i => i.id === "s7").value = pick(VALUES); },
      board: () => { b.doc.name = pick(["Main", "1", "8888"]); },
      project: () => { b.project.name = pick(["Text", "1", "8888"]); },
      parameter: () => { b.project.parameters = {Rating: pick(VALUES)}; },
      rename: () => { const i = b.item("u1"); if (i) i.ref = i.ref === "R1" ? "R9" : "R1"; },
      remove: () => { const k = b.doc.items.findIndex(i => i.id === "u2"); if (k >= 0) b.doc.items.splice(k, 1); },
      label: () => { const i = b.item(pick(["l0", "l1", "l2"])); if (i) i.x = 4 + rnd() * 20; },
      turn: () => { const i = b.item(pick(["u3", "u4"])); if (i) i.angle = pick([0, 90, 180]); },
      gone: () => { const k = b.doc.items.findIndex(i => i.id === pick(["l1", "l3", "u4"])); if (k >= 0) b.doc.items.splice(k, 1); },
      add: () => { b.doc.items.push(rnd() < .5 ? {id: "n" + ++added, kind: "label", layer: "Top", text: pick(["{R1.Value}", "{Sheet.Name}", "88"]), x: 4 + rnd() * 25, y: 9 + rnd() * 8, size: 1.5, net: ""} :
        {id: "n" + ++added, kind: "track", layer: "Top", net: "A", width: .1, points: [[4 + rnd() * 25, 9], [4 + rnd() * 25, 14]]}); },
      track: () => { b.item("t" + Math.floor(rnd() * 70)).width = .08 + rnd() * .1; }
    };
    try {
      await b.check("opened"); await b.certificates();
      for (let n = 0; n < STEPS; n++) {
        const what = [];
        do {
          const op = rnd() < .15 ? "undo" : rnd() < .5 ? pick(["value", "other", "board", "project", "parameter"]) : pick(Object.keys(EDITS));
          what.push(op);
          if (op === "undo") b.undo(); else b.edit(EDITS[op]);
        } while (rnd() < .4);
        if (rnd() < .35) { const shape = pick(Object.keys(RULE)), gap = pick([.2, .3, .35, .4]); what.push(shape + " " + gap); b.edit(() => RULE[shape](b.project, gap)); }
        if (rnd() < .3) await b.certificates();
        await b.check("seed " + seed + ", step " + n + ": " + what.join(", "));
        if (rnd() < .8) await b.certificates();
      }
    } finally { await b.close(); }
    for (const [mode, n] of Object.entries(b.modes)) modes[mode] = (modes[mode] || 0) + n;
  }
  assert.ok(modes.incremental > 0 && (SEED || modes.rules > 0), "edits and rules reached the store: " + JSON.stringify(modes));
  console.log("ok - random edits of what copper texts show, with rule edits among them: " + JSON.stringify(modes));
});
