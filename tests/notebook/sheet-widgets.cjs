"use strict";
const {assert, eq, deq, ok, load, clone, mockCanvasCtx} = require("../support/format2-test.cjs");
load("model", "project-session", "calculators", "review-comments", "collab-crdt", "widget-catalogue", "sheet-widgets", "extension-widgets");
const W = WaffleSheetWidgets, A = Waffle, C = WaffleCollabCRDT, d = A.sheet("schematic", "Notes"), p = A.project(); p.documents = [d]; p.library = [];
const make = (type, o) => { const i = W.make(type, [2, 4], o); d.items.push(i); return i; };
const [todo, table, map, power, bode, cal, link] = [["todo", {argument: "Review the rail"}], ["table"], ["pin-map"], ["power-budget"], ["bode"], ["calculator"], ["link"]].map(a => make(...a));
eq(Object.keys(W.types).length, 7); d.items.forEach(i => ok(W.valid(i)));
const invalidBoard = A.project("Widget validation"); invalidBoard.documents[1].items.push(clone(todo)); assert.throws(() => A.validate(invalidBoard));
const uniState = n => ({rows: Array.from({length: n}, () => ({text: "電".repeat(3000)}))}), assetRef = {sha256: "a".repeat(64), mediaType: "image/png", byteLength: 100};
const fbView = W.storedFallback(W.make("ext.example.preview", [0, 0], {fallback: {type: "image", assetRef, alt: "Connector pin arrangement"}})), t = todo.widget.state.rows[0];
deq([W.stateOK(uniState(7)), W.stateOK(uniState(8)), fbView.rows[0].cells[0].text, Object.isFrozen(fbView.fallback.assetRef),
  Object.isFrozen(assetRef), fbView.fallback.assetRef !== assetRef, W.view(p, d, todo).rows[0].checked],
[true, false, "Connector pin arrangement", true, false, true, false]);
t.assignee = "Alex"; t.due = "2028-04-01"; W.setDone(p, todo, t.id, true); ok(W.view(p, d, todo).rows[0].checked); t.threadId = "review";
const review = {thread: () => ({status: "open"}), setStatus(_p, id, st) { deq([id, st], ["review", "resolved"]); }};
eq(W.checked(p, t, {reviews: review}), false); W.setDone(p, todo, t.id, true, {reviews: review}); delete t.threadId;
const s = table.widget.state, k0 = W.keyFor(s.columns[0].id), k1 = W.keyFor(s.columns[1].id);
s.rows[0][k0] = {kind: "field", expression: "R1.Value"}; s.rows[0][k1] = {kind: "calculation", documentId: d.id, blockId: "calc"};
const values = {revision: 1, fields: {resolve: () => ({text: "10 kΩ"})},
  calculation: () => ({result: {ok: true, display: "10 mA", dimensions: [0, 0, 0, 1, 0, 0, 0], value: .01}})};
p.library.push({id: "D", name: "IC", symbol: {shapes: [], pins: [{number: "1", name: "VDD", x: 0, y: 0, electrical: 7}, {number: "2", name: "IN", x: 10, y: 0, electrical: 0}]}});
d.items.push({id: "ic", kind: "part", def: "D", x: 0, y: 0, ref: "U1", value: "IC",
  parameters: {"Power rail": "VDD", "Supply current": "15 mA", "Output current rating": "20 mA"}});
map.widget.state.part = {docId: d.id, itemId: "ic"};
power.widget.state.sources.push({id: "source", rail: "VDD", use: "load", input: {kind: "calculation", documentId: d.id, blockId: "calc"}});
const out = W.view(p, d, power, values).rows[1].cells;
deq([W.view(p, d, table, values).rows[1].cells, W.view(p, d, table, {}).rows[1].cells[1].token, W.view(p, d, table, values).rows.every(Object.isFrozen),
  W.view(p, d, map).rows[2].cells[2].text, out[1].text, out[3].text, W.view(p, d, power, {}).rows[1].cells[3].text,
  W.view(p, d, cal).rows[0].cells[1].text, WaffleCalc.calculate("led_resistor", {supply: 5, forward: 2, current: 10}).values.resistance],
[[{text: "10 kΩ"}, {text: "10 mA"}], "broken", true, "Input", "25 mA", "Over rating", "1 unavailable", WaffleCalc.calculate("voltage_divider", {}).rows[0].text, 300]);
assert.throws(() => WaffleCalc.calculate("led_resistor", {supply: 1, forward: 2, current: 10}));
cal.widget.state = {calculator: "rclc", r: 1000, c: 100}; link.widget.state.url = "javascript:alert(1)"; bode.widget.state.probe = "OUT";
const trace = W.bodeResult({x: [10, 100, 1000], signals: {OUT: {db: [-1, -6, -12], phase: [-4, -20, -55]}}}, "OUT");
deq([W.view(p, d, cal).rows.length, W.view(p, d, link).rows[0].cells[0].token, W.safeURL("https://secrets@example.org/"),
  W.view(p, d, bode, {bode: () => trace}).plot.points.length], [2, "broken", null, 3]);
for (const k of ["role", "math", "richText", "calculation"]) ok(!W.valid({...todo, [k]: true}));
d.items.push({id: "wire", kind: "wire", points: [[0, 0], [10, 0]]}); const defs = new Map(p.library.map(x => [x.id, x]));
deq(A.connectivity(d, defs), A.connectivity({...d, items: d.items.filter(i => !i.widget)}, defs));
const a = C.create({replica: "a", project: p}), b = C.create({replica: "b", project: p}), ad = clone(a.project()), bd = clone(b.project());
const wRows = (prj, i = 0) => prj.documents[0].items[i].widget.state.rows;
wRows(ad)[0].assignee = "Mira"; wRows(ad).push({id: "alice-new", text: "Review A", done: false}); wRows(bd)[0].done = false; wRows(bd).push({id: "bob-new", text: "Review B", done: false});
wRows(ad, 1)[0][k0] = {kind: "literal", text: "left"}; wRows(bd, 1)[0][k1] = {kind: "literal", text: "right"};
const ba = a.commit(ad), bb = b.commit(bd), touched = a.receive(bb).touched; b.receive(ba);
const m0 = wRows(a.project()), m1 = wRows(a.project(), 1), target = clone(p); a.patch(target, touched);
deq([touched.has(todo.id), touched.has(table.id), C.canon(a.project()) === C.canon(b.project()), m0.length, m0[0].assignee, m0[0].done,
  m1[0][k0].text, m1[0][k1].text, wRows(target).length, C.canon(C.create({replica: "c", snapshot: a.snapshot()}).project())],
[true, true, true, 3, "Mira", false, "left", "right", 3, C.canon(a.project())]);
b.receive(a.undo()); const undone = wRows(a.project()); deq([undone.map(r => r.id), undone[0].assignee, undone[0].done], [[t.id, "bob-new"], "Alex", false]);
b.receive(a.redo()); const del = clone(a.project()), edit = clone(b.project()); wRows(del).shift(); wRows(edit)[0].text = "Edited as removed";
const da = a.commit(del), eb = b.commit(edit); a.receive(eb); b.receive(da);
ok(C.canon(a.project()) === C.canon(b.project()) && !wRows(a.project()).some(r => r.id === t.id));
for (const type of ["todo", "link", "bode"]) {
  const item = W.make(type, [0, 0]), m1 = mockCanvasCtx(), m2 = mockCanvasCtx();
  W.draw(m1.ctx, W.storedFallback({...item, widget: {...item.widget, fallback: {type: "text", text: "Stored fallback for " + type}}}), {x: 0, y: 0, w: 60, h: 30, scale: 4});
  const j1 = m1.texts.map(x => x.text).join(" | "), inv = W.view(p, d, {...item, text: "Invalid widget", widget: {type, state: null}}); eq(inv.invalid, true);
  W.draw(m2.ctx, inv, {x: 0, y: 0, w: 60, h: 30, scale: 4}); const j2 = m2.texts.map(x => x.text).join(" | ");
  ok(j1.includes("Stored fallback for " + type) && !j1.includes("Add a datasheet") && !j1.includes("Awaiting AC sweep")
    && !m1.ops.some(op => op.startsWith("beginActual:☐") || op.startsWith("beginActual:☑"))
    && j2.includes("Widget unavailable") && j2.includes("Invalid widget") && !j2.includes("Add a datasheet") && !j2.includes("Awaiting AC sweep"));
}
for (const paper of ["#1a1c20", "#123"]) {
  const dm = mockCanvasCtx(); W.draw(dm.ctx, W.view(p, d, todo), {x: 0, y: 0, w: 60, h: 24, scale: 4, theme: {paper}});
  const ti = dm.texts.findIndex(x => x.text === "To-do list"), bi = dm.texts.findIndex(x => /^\d+\/\d+$/.test(x.text));
  ok(dm.texts.some(x => x.text === "To-do list" && x.fill === "#e8ecf1") && ti >= 0 && bi > ti); let depth = 0, ad = null;
  for (const op of dm.ops) { if (op === "save") depth++; else if (op === "restore") { assert.notEqual(ad, depth); depth--; }
    else if (op.startsWith("beginActual:")) ad = depth; else if (op === "endActual") { eq(ad, depth); ad = null; } } eq(ad, null);
}
console.log("sheet-widgets: built-ins, circuit isolation, stable list and property merges, snapshot rejoin, personal undo and deletion passed");
require("../support/async-suite.cjs")(async () => {
  let provider, project = A.project("Notes"); const host = {project: () => project, doc: () => project.documents[0], edit: fn => fn(), setTool() {}, select() {}, canvas: () => null};
  const context = {host, kind: "schematic", docId: host.doc().id, point: [2, 4], selection: []};
  globalThis.WafflePalette = {registerProvider: (_, entries) => { provider = entries; }}; WaffleWidgetCatalogue.attach();
  globalThis.WaffleLazy = {need: async () => (require("../../app/packages/widgets/sheet-widget-runtime.js"), WaffleSheetWidgetRuntime)};
  const insert = () => provider(context).find(e => e.key === "widget:todo").run({context});
  for (const phase of ["runtime loading", "insertion pending"]) { const first = project, pending = insert(); project = clone(first);
    await assert.rejects(pending, /sheet changed/, phase); deq([first.documents[0].items.length, host.doc().items.length], [0, 0]); }
  await insert(); eq(host.doc().items[0].widget.type, "todo");
  // M6 + R10: doneEdit spec and sheet-widget-editor default scope includes items: [itemId]
  {
    const revRow = {id: "r1", text: "Check", threadId: "t1"}, plainRow = {id: "r2", text: "Plain", done: false};
    deq(W.doneEdit(todo, plainRow), {touched: [todo], scope: undefined, ctx: undefined});
    const revSpec = W.doneEdit(todo, revRow);
    deq([revSpec.touched, revSpec.scope], [WaffleReviewComments.REVIEW_TOUCHED, WaffleReviewComments.REVIEW_SCOPE]);
    const prev = {doc: globalThis.document, raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame,
      NC: globalThis.WaffleNavCommon, Shell: globalThis.WaffleShell, Lazy: globalThis.WaffleLazy,
      UIKit: globalThis.WaffleUIKit, Runtime: globalThis.WaffleSheetWidgetRuntime};
    try {
      const scopes = [], inputs = [];
      const mk = (tag = "div") => {
        const el = {tagName: tag.toUpperCase(), children: [], dataset: {}, style: {}, attrs: {}, classList: {add() {}},
          append(...c) { this.children.push(...c.filter(Boolean)); },
          prepend(...c) { this.children.unshift(...c.filter(Boolean)); },
          replaceChildren(...c) { this.children = c.filter(Boolean); },
          setAttribute(k, v) { this.attrs[k] = String(v); },
          addEventListener() {}, querySelector() { return {textContent: ""}; }
        };
        if (tag === "input") inputs.push(el);
        return el;
      };
      globalThis.document = {documentElement: {dataset: {}}, createElement: mk};
      globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {};
      globalThis.WaffleNavCommon = {el: (tag, text, cls) => Object.assign(mk(tag), {textContent: text || "", className: cls || ""})};
      globalThis.WaffleUIKit = {
        statusLine: () => mk("div"), redraw: (_c, fn) => fn(),
        list: items => Object.assign(mk("div"), {children: items}),
        row: opts => Object.assign(mk("div"), opts),
        section: (_t, _o, ...c) => Object.assign(mk("section"), {children: c}),
        propRow: (_l, c) => Object.assign(mk("div"), {children: [c]}),
        iconButton: () => mk("button"), button: () => mk("button")
      };
      globalThis.WaffleShell = {dialog: () => ({open: true, close() { this.open = false; }})};
      globalThis.WaffleLazy = {modules: () => [], need: async name => name === "WaffleUIKit" ? globalThis.WaffleUIKit : null};
      globalThis.WaffleSheetWidgetRuntime = {prepare: async () => W.view(p, d, link), preparedView: () => null};
      delete globalThis.WaffleSheetWidgetEditor;
      require("../../app/packages/widgets/sheet-widget-editor.js");
      const edHost = {project: () => p, doc: () => d, revision: () => 1, defs: () => new Map(),
        edit(fn, _label, _touched, scope) { scopes.push(scope); fn(); return true; }, on: () => () => {}};
      await WaffleSheetWidgetEditor.open(link.id, edHost);
      const captionInput = inputs.find(i => i.type === "text");
      captionInput.value = "Updated caption";
      captionInput.onchange();
      deq(scopes[0], {documents: [d.id], items: [link.id]}, "M6: widget edit default scope must narrow to items: [itemId]");
    } finally {
      for (const [k, v] of [["document", prev.doc], ["requestAnimationFrame", prev.raf], ["cancelAnimationFrame", prev.caf],
        ["WaffleNavCommon", prev.NC], ["WaffleShell", prev.Shell], ["WaffleLazy", prev.Lazy],
        ["WaffleUIKit", prev.UIKit], ["WaffleSheetWidgetRuntime", prev.Runtime]]) {
        if (v === undefined) delete globalThis[k]; else globalThis[k] = v;
      }
    }
  }
});
