"use strict";
// Schematic place objects (sch-objects.js): stored formats and validation, connectivity
// through power ports and ports, buses, No ERC, hop-overs, part parameters, ERC, BOM,
// KiCad export and the placement tool state machine. Needs the sch-integration patches
// (model.js connectivity and validation hooks).
const assert = require("node:assert/strict");
const {load, defsOf: defsFor} = require("./support/helpers.cjs");
require("../../app/shell/prefs-theme-i18n/i18n.js");
load(["model", "kernel/runtime/project-session", "parts", "sch-objects", "sch-object-tools", "hierarchy", "erc", "messages", "bom", "kicad-export", "kicad-schematic", "sch-place"]);
const A = Waffle, S = WaffleSchObjects, E = WaffleERC;
const R = WaffleParts.catalogue.find(d => d.id === "std-r");
function blank(name = "SCH") {const p = A.project(name, WaffleParts.catalogue); return {p, sch:p.documents[0], pcb:p.documents[1]};}
function place(doc, ref, x, y) {const part = {id:A.id(), kind:"part", def:R.id, ref, value:"10k", link:A.id(), x, y, angle:0, pinNets:{}}; doc.items.push(part); return part;}
const pin = (part, n) => A.pins(part, R, "schematic").find(p => p.number === String(n)).at;
const add = (doc, item) => {doc.items.push(item); return item;};

// 1. Every new kind validates, round-trips through JSON and keeps old projects valid.
{
  const {p, sch} = blank();
  add(sch, S.make("power", [0, 0], {text:"GND", style:"gnd"}));
  add(sch, S.make("power", [10, 0], {text:"+3V3", style:"bar"}));
  add(sch, S.make("port", [20, 0], {text:"SDA", io:"bidirectional"}));
  add(sch, S.make("offsheet", [30, 0], {text:"CLK"}));
  add(sch, S.make("sheetsymbol", [40, 0], {name:"U_Power", sheet:"", entries:[{id:"e1", name:"VIN", side:"left", offset:2.54, io:"input"}]}));
  add(sch, S.make("bus", [0, 0], {points:[[0, 20], [20, 20]]}));
  add(sch, S.make("busentry", [5, 22.54], {}));
  add(sch, S.make("noerc", [50, 50]));
  add(sch, S.make("textframe", [0, 40], {w:20, h:10, text:"Hello world", note:true}));
  add(sch, S.make("image", [30, 40], {w:10, h:10, src:"data:image/png;base64,iVBORw0KGgo="}));
  sch.hopOvers = true;
  A.validate(A.clone(p));
  const bad = (mutate, why) => {const q = A.clone(p); mutate(q.documents[0]); assert.throws(() => A.validate(q), /Invalid Waffle editor model/, why);};
  bad(d => {d.items[0].style = "lightning";}, "unknown power style");
  bad(d => {d.items[0].direction = 5;}, "power direction");
  bad(d => {d.items[2].io = "sideways";}, "port io");
  bad(d => {d.items[4].entries[0].side = "inside";}, "entry side");
  bad(d => {d.items[5].points = [[0, 0]];}, "bus needs two points");
  bad(d => {d.items[9].src = "javascript:alert(1)";}, "images are data URLs");
  bad(d => {d.hopOvers = "yes";}, "hopOvers is boolean");
  bad(d => {d.items.push({id:"bad", kind:"harness", x:0, y:0});}, "unknown kinds stay invalid");
  // Older projects without any of these fields still validate.
  A.validate(WaffleParts.example());
}

// 2. Power ports are global net names: separate resistors joined only by GND ports.
{
  const {p, sch} = blank();
  const r1 = place(sch, "R1", 0, 0), r2 = place(sch, "R2", 30, 0);
  add(sch, S.make("power", pin(r1, 2), {text:"GND", style:"gnd"}));
  add(sch, S.make("power", pin(r2, 2), {text:"GND", style:"gnd"}));
  add(sch, S.make("port", pin(r1, 1), {text:"IN", io:"input"}));
  const c = A.connectivity(sch, defsFor(p));
  assert.equal(c.byPin.get(r1.id + "/2"), "GND");
  assert.equal(c.byPin.get(r2.id + "/2"), "GND");
  assert.equal(c.byPin.get(r1.id + "/1"), "IN");
  // The ERC graph sees the same nets as Waffle.connectivity.
  const g = E.graph(sch, defsFor(p));
  assert.deepEqual([...g.byPin].sort(), [...c.byPin].sort());
  assert.deepEqual(g.nets.map(n => [n.name, n.pins.length]), c.nets.map(n => [n.name, n.pins]));
  // Across sheets: a power port on another sheet joins the same net in the project compile.
  const other = A.sheet("schematic", "Two"); p.documents.push(other);
  const r3 = place(other, "R3", 0, 0); add(other, S.make("power", pin(r3, 1), {text:"GND", style:"gnd"}));
  const h = WaffleHierarchy.compile(p, {scope:"hierarchical"});
  assert.equal(h.netOf(other.id, r3.id, "1"), "GND");
  assert.equal(h.nets.find(n => n.name === "GND").pins.length, 3, "power ports are global in every scope");
  // BOM and the part list ignore power ports.
  const bom = WaffleBOM.collect(p);
  assert.deepEqual(bom.parts.map(e => e.item.ref).sort(), ["R1", "R2", "R3"]);
}

// 3. Bus labels do not name nets; bus members connect by name.
{
  const {p, sch} = blank();
  add(sch, S.make("bus", [0, 0], {points:[[0, 0], [20, 0]]}));
  add(sch, {id:A.id(), kind:"netlabel", x:5, y:0, text:"D[0..7]"});
  const r = place(sch, "R1", 40, 40);
  add(sch, {id:A.id(), kind:"netlabel", x:pin(r, 1)[0], y:pin(r, 1)[1], text:"D0"});
  const c = A.connectivity(sch, defsFor(p));
  assert.ok(!c.nets.some(n => n.name === "D[0..7]"));
  assert.equal(c.byPin.get(r.id + "/1"), "D0");
  assert.deepEqual(S.busMembers("D[0..3]"), ["D0", "D1", "D2", "D3"]);
  assert.deepEqual(S.busMembers("A[2..0]"), ["A2", "A1", "A0"]);
  assert.equal(S.isBus("D[0..7]"), true); assert.equal(S.isBus("D0"), false);
  // Bus entries geometry: 45° from the wire end to the bus.
  assert.deepEqual(S.busEntryEnd({x:0, y:0, angle:0}).map(v => +v.toFixed(4)), [2.54, -2.54]);
}

// 4. No ERC suppresses violations at its point; floating power ports are reported.
{
  const {p, sch} = blank();
  const r = place(sch, "R1", 0, 0);
  add(sch, S.make("noerc", pin(r, 1)));
  add(sch, S.make("power", [60, 60], {text:"VCC", style:"bar"}));
  const w = add(sch, {id:A.id(), kind:"wire", points:[pin(r, 2), [pin(r, 2)[0] + 10, pin(r, 2)[1]]]});
  add(sch, S.make("noerc", w.points[1]));
  const result = E.run(p);
  const texts = result.messages.map(m => m.text);
  assert.ok(!texts.some(t => /Unconnected pin R1-1/.test(t)), "No ERC on pin 1");
  assert.ok(!texts.some(t => /Unconnected wire end/.test(t)), "No ERC on the wire end");
  assert.ok(texts.some(t => /Floating power object VCC/.test(t)));
}

// 5. Hop-overs: an unjoined crossing hops; a junction or a shared point does not.
{
  const {sch} = blank();
  const h = add(sch, {id:"h", kind:"wire", points:[[0, 0], [20, 0]]});
  add(sch, {id:"v", kind:"wire", points:[[10, -10], [10, 10]]});
  add(sch, {id:"t", kind:"wire", points:[[15, 0], [15, 10]]});   // a T on h: no hop
  assert.equal(S.hops(sch), null, "off by default");
  sch.hopOvers = true;
  let map = S.hops(sch, true);
  assert.deepEqual([...map].map(([k, xs]) => [k, xs]), [["h/1", [10]]]);
  add(sch, {id:A.id(), kind:"junction", x:10, y:0});
  map = S.hops(sch, true);
  assert.equal(map.size, 0, "a junction joins the crossing");
  void h;
}

// 6. Part parameters: stored on the part, read by the BOM, visibility toggles.
{
  const {p, sch} = blank();
  const r = place(sch, "R1", 0, 0);
  r.parameters = {MPN:"RC0603FR-0710KL", Manufacturer:"Yageo"};
  r.paramShow = {MPN:true};
  A.validate(p);
  const entry = WaffleBOM.collect(p).parts.find(e => e.item === r || e.item?.id === r.id);
  assert.equal(entry.params.MPN, "RC0603FR-0710KL");
  assert.deepEqual(S.shownParams(r), ["MPN"]);
  const q = A.clone(p); q.documents[0].items[0].paramShow = {MPN:"yes"};
  assert.throws(() => A.validate(q), /Invalid Waffle editor model/);
}

// 7. Placement tool state machine (headless editor context).
{
  const {p, sch} = blank();
  let tool = "select";
  const ctx = {project:() => p, doc:() => sch, edit:fn => fn(), info() {}, draw() {}, setTool:t => {S.cancel(); tool = t;}, choose() {}, selectDocument() {}};
  S.command("sch-bus", ctx);
  assert.equal(tool, "sch-place");
  S.click([0, 0]); S.click([10, 5]);
  assert.equal(S.preview([20, 5]).kind, "bus");
  assert.equal(S.finish(), "Placed");
  const bus = sch.items.find(i => i.kind === "bus");
  assert.deepEqual(bus.points, [[0, 0], [10, 0], [10, 5]], "orthogonal corners like wires");
  S.command("sch-noerc", ctx); S.click([3, 3]);
  assert.ok(sch.items.some(i => i.kind === "noerc" && i.x === 3));
  S.command("sch-rect", ctx); S.click([0, 0]); S.click([10, 8]);
  const rect = sch.items.find(i => i.kind === "graphic" && i.closed);
  assert.equal(rect.points.length, 5);
  S.command("sch-arc", ctx); S.click([0, 0]); S.click([5, 0]); S.click([0, -5]);
  const arc = sch.items.filter(i => i.kind === "graphic").at(-1);
  assert.deepEqual(arc.points[0], [5, 0]); assert.deepEqual(arc.points.at(-1).map(v => Math.round(v)), [0, -5]);
  S.command("sch-bus-entry", ctx); WaffleSchPlace.transformCommand("rotate-cw", {...ctx, tool:"sch-place"}); S.click([2, 2]);
  assert.equal(sch.items.find(i => i.kind === "busentry").angle, 90);
  A.validate(p);
}

// 8. Sheet entries follow the child's ports; sync adds new ones and reports orphans.
{
  const {p, sch} = blank();
  const child = A.sheet("schematic", "Power"); p.documents.push(child);
  add(child, S.make("port", [0, 0], {text:"VIN", io:"input"}));
  add(child, S.make("port", [0, 5], {text:"VOUT", io:"output"}));
  const sym = S.make("sheetsymbol", [0, 0], {name:"U_Power", sheet:child.id});
  sym.entries = S.layoutEntries(S.portsOf(child)); S.fitSymbol(sym); add(sch, sym);
  assert.deepEqual(sym.entries.map(e => [e.name, e.side, e.io]), [["VIN", "left", "input"], ["VOUT", "right", "output"]]);
  add(child, S.make("port", [0, 10], {text:"EN", io:"input"}));
  sym.entries.push({id:"x", name:"OLD", side:"left", offset:20, io:"unspecified"});
  const r = S.syncEntries(sym, child);
  assert.deepEqual(r.added, ["EN"]); assert.deepEqual(r.unmatched, ["OLD"]);
  assert.deepEqual(S.entryPoint(sym, sym.entries[0]), [0, sym.entries[0].offset]);
  A.validate(p);
}

// 9. KiCad export maps power ports, ports, sheets, buses, No ERC and text frames.
{
  const {p, sch} = blank();
  const child = A.sheet("schematic", "Power"); p.documents.push(child);
  const r = place(sch, "R1", 0, 0);
  add(sch, S.make("power", pin(r, 2), {text:"GND", style:"gnd"}));
  add(sch, S.make("port", [40, 40], {text:"SDA", io:"bidirectional"}));
  add(sch, S.make("sheetsymbol", [60, 0], {name:"U_Power", sheet:child.id, entries:[{id:"e", name:"VIN", side:"left", offset:2.54, io:"input"}]}));
  add(sch, S.make("bus", [0, 0], {points:[[0, 50], [20, 50]]}));
  add(sch, S.make("busentry", [5, 52.54], {}));
  add(sch, S.make("noerc", pin(r, 1)));
  add(sch, S.make("textframe", [0, 60], {w:20, h:10, text:"Note"}));
  const out = WaffleKiCadSchematic.exportSheet(p, sch);
  const text = out.content;
  for (const needle of ['(lib_id "Atrium_Power:GND_gnd")', '(power)', '(global_label "SDA" (shape bidirectional)', '(sheet (at',
    '(property "Sheetfile" "Power.kicad_sch"', '(pin "VIN" input', '(bus (pts', '(bus_entry (at', '(no_connect (at', '(text_box "Note"'])
    assert.ok(text.includes(needle), "KiCad output has " + needle);
  assert.ok(!out.diagnostics.some(d => /Unsupported sheet item/.test(d)));
  // On the child, ports become hierarchical labels.
  add(child, S.make("port", [0, 0], {text:"VIN", io:"input"}));
  assert.ok(WaffleKiCadSchematic.exportSheet(p, child).content.includes('(hierarchical_label "VIN" (shape input)'));
}
{
  require("../../app/shell/workbench/edit-selection.js");
  const {p,sch}=blank("Move sheet symbol"), child=A.sheet("schematic","Child");
  p.documents.push(child);
  const symbol=add(sch,S.make("sheetsymbol",[0,0],{w:20.32,h:15.24,name:"Child",sheet:child.id,
    entries:[{id:"e",name:"VIN",side:"left",offset:5.08,io:"input"}]}));
  const entry=S.entryPoint(symbol,symbol.entries[0]);
  const wire=add(sch,{id:A.id(),kind:"wire",points:[entry,[entry[0]-10,entry[1]]]});
  add(sch,{id:A.id(),kind:"netlabel",x:entry[0]-10,y:entry[1],text:"VIN_PARENT"});
  const part=place(child,"R1",5.08,0);
  add(child,S.make("port",[0,0],{text:"VIN",io:"input"}));
  add(child,{id:A.id(),kind:"wire",points:[[0,0],pin(part,1)]});
  const defs=defsFor(p);
  const net=()=>WaffleHierarchy.compile(p,{defs,scope:"hierarchical"}).netOf(child.id,part.id,"1");
  assert.equal(net(),"VIN_PARENT");
  const drag=WaffleEditSelection.translation(sch,defs,[symbol]);
  drag.apply(10,0);drag.finish();
  assert.equal(net(),"VIN_PARENT","moving a sheet symbol keeps its entry connected");
  assert.ok(wire.points.some(at=>A.same(at,S.entryPoint(symbol,symbol.entries[0]))));
}
// Resize, reflow, fit and sync keep the parent's wires on the entries they move.
{
  function wired(side, offset) {
    const {p,sch}=blank("Entry edits"), child=A.sheet("schematic","Child");
    p.documents.push(child);
    const part=place(child,"R1",5.08,0);
    add(child,S.make("port",pin(part,1),{text:"EN",io:"input"}));
    const symbol=add(sch,S.make("sheetsymbol",[0,0],{w:40.64,h:20.32,name:"U_Child",sheet:child.id,entries:[{id:"e",name:"EN",side,offset,io:"input"}]}));
    const at=S.entryPoint(symbol,symbol.entries[0]), out={left:[-10,0],right:[10,0],top:[0,-10],bottom:[0,10]}[side], end=[at[0]+out[0],at[1]+out[1]];
    const wire=add(sch,{id:A.id(),kind:"wire",points:[at,end]});
    add(sch,{id:A.id(),kind:"netlabel",x:end[0],y:end[1],text:"EN_PARENT"});
    const defs=defsFor(p), net=()=>WaffleHierarchy.compile(p,{defs,scope:"hierarchical"}).netOf(child.id,part.id,"1");
    const onEntry=()=>wire.points.some(q=>A.same(q,S.entryPoint(symbol,symbol.entries[0])));
    assert.equal(net(),"EN_PARENT");
    return {sch,symbol,defs,net,onEntry,end,wire};
  }
  // Shrinking the width reflows a top entry from 17.78 to 10.16; its wire follows on every frame.
  let t=wired("top",17.78);
  const grip=S.grips(t.symbol).find(g=>g.u===1&&g.v===.5), size=S.resizeAt(t.symbol,grip.at,.1,t.sch,t.defs);
  size.move([20.32,grip.at[1]],2.54); size.move([12.7,grip.at[1]],2.54);
  assert.equal(t.symbol.entries[0].offset,10.16);
  assert.ok(t.onEntry(),"the wire ends on the reflowed entry"); assert.ok(size.affected.includes(t.wire));
  assert.equal(t.net(),"EN_PARENT","a resize keeps the child pin on the parent net");
  assert.equal(size.finish(),false);
  size.cancel();
  assert.equal(t.symbol.entries[0].offset,17.78); assert.ok(t.onEntry(),"cancel puts the wire back");
  // The Properties width field reflows through the same path.
  t=wired("top",17.78);
  S.resizeBox(t.sch,t.defs,t.symbol,"w",12.7);
  assert.ok(t.onEntry()); assert.equal(t.net(),"EN_PARENT");
  // Fit to entries narrows the symbol and moves a right-side entry.
  t=wired("right",5.08);
  S.withEntryWires(t.sch,t.defs,t.symbol,()=>S.fitSymbol(t.symbol,{snug:true}));
  assert.ok(t.symbol.w<40.64,"fit narrows the symbol");
  assert.ok(t.onEntry(),"the wire ends on the fitted entry"); assert.equal(t.net(),"EN_PARENT","fit keeps the parent net");
  assert.ok(A.same(t.wire.points.at(-1),t.end),"the far end stays on its label");
  // Properties · Entry side select reflows the entry and keeps attached wires & net connected.
  t = wired("left", 5.08);
  require(require("../support/app-source-paths.cjs").appFile("sch-object-inspector.js"));
  const edits = [];
  const {walk: walkNodes} = inspectSheet({documents: [t.sch]}, t.sch, t.defs, t.symbol, {
    edit: (fn, _label, touched) => { fn(); edits.push(typeof touched === "function" ? touched() : touched); }
  });
  const sideSel = walkNodes.find(n => n.attrs?.["aria-label"] === "Entry side");
  assert.ok(sideSel);
  sideSel.value = "right"; sideSel.onchange();
  assert.ok(t.onEntry(), "changing Entry side moves attached wire to the new entry point");
  assert.equal(t.net(), "EN_PARENT", "changing Entry side preserves the hierarchical net");
  assert.ok(edits[0]?.includes(t.symbol) && edits[0]?.includes(t.wire), "Entry side edit reports moved wires in touched items");
}
function inspectSheet(proj, sch, defs, sym, hostOverrides = {}) {
  const fields = new Map();
  const mkEl = (tag, text) => ({tag, text: text ?? "", value: "", children: [], attrs: {}, options: [],
    append(...xs) { this.children.push(...xs); }, add(o) { this.options.push(o); }, setAttribute(k, v) { this.attrs[k] = v; }});
  const oldOption = globalThis.Option;
  globalThis.Option = function (text, value) { return {text, value}; };
  const panel = mkEl("div");
  try {
    WaffleSchObjectInspector.inspector(panel, sym,
      {project: () => proj, doc: () => sch, defs: () => defs, unit: () => "mm", info() {}, edit: fn => fn(), ...hostOverrides},
      {el: mkEl, button: (label, fn) => Object.assign(mkEl("button", label), {onclick: fn}),
        field: (_s, label, _val, cb) => { fields.set(label, cb); return mkEl("input"); }, descend() {}, grid: 2.54});
  } finally { globalThis.Option = oldOption; }
  const walk = (n => { const out = []; const go = x => { out.push(x); (x.children || []).forEach(go); }; go(n); return out; })(panel);
  return {panel, walk, fields, buttons: walk.filter(n => n.tag === "button" && n.text !== "×")};
}
// A text frame's line and text colour are set beside its fill. One with rich text has the colours of its words in the text.
{
  const {p, sch} = blank("Frame colours"), frame = add(sch, S.make("textframe", [0, 0], {w:20, h:10, text:"Words"})), fields = () => inspectSheet(p, sch, defsFor(p), frame).fields;
  fields().get("Text colour")("#ffffff"); assert.deepEqual(frame.schPaint, {ink:S.INK.frame, textInk:"#ffffff"});
  fields().get("Line colour")("#ff0000"); assert.deepEqual(frame.schPaint, {ink:"#ff0000", textInk:"#ffffff"});
  frame.richText = {blocks:[]}; frame.schPaint = {ink:"#00ff00", size:2}; assert.equal(fields().has("Text colour"), false);
  fields().get("Line colour")("#0000ff"); assert.deepEqual(frame.schPaint, {ink:"#0000ff", textInk:S.INK.text, size:2});
}
// Sheet symbol inspector: "Create child sheet" depends on child existence, not entries.
{
  const {p, sch} = blank("Inspector child actions");
  const inspectButtons = sym => inspectSheet(p, sch, defsFor(p), sym).buttons;
  const labels = btns => btns.map(b => b.text);

  // 1. Entries present, no child sheet -> Create child sheet + Fit to entries; clicking creates and links child.
  const entries = [{id:"e1", name:"VIN", side:"left", offset:2.54, io:"input"}, {id:"e2", name:"VOUT", side:"right", offset:2.54, io:"output"}];
  const withEntriesNoChild = add(sch, S.make("sheetsymbol", [0, 0], {name:"U_Sensor", sheet:"", entries}));
  let btns = inspectButtons(withEntriesNoChild);
  assert.deepEqual(labels(btns), ["Create child sheet", "Fit to entries"]);
  btns.find(b => b.text === "Create child sheet").onclick();
  const created = p.documents.find(d => d.id === withEntriesNoChild.sheet);
  assert.ok(created && created.kind === "schematic" && created.name === "Sensor");
  assert.deepEqual(created.items.map(i => [i.kind, i.text, i.io]), [["port", "VIN", "input"], ["port", "VOUT", "output"]]);

  // 2. Entries present, matching child sheet -> Open + Sync entries + Fit to entries (no Create child sheet).
  assert.deepEqual(labels(inspectButtons(withEntriesNoChild)), ["Open Sensor", "Sync entries", "Fit to entries"]);

  // 3. No entries, matching child sheet -> Open + Sync entries (no Create child sheet).
  const noEntriesWithChild = add(sch, S.make("sheetsymbol", [30, 0], {name:"U_Empty", sheet:created.id, entries:[]}));
  assert.deepEqual(labels(inspectButtons(noEntriesWithChild)), ["Open Sensor", "Sync entries"]);

  // 4. No entries, no child sheet -> Create child sheet only.
  const noEntriesNoChild = add(sch, S.make("sheetsymbol", [60, 0], {name:"U_Blank", sheet:"", entries:[]}));
  assert.deepEqual(labels(inspectButtons(noEntriesNoChild)), ["Create child sheet"]);

  // 5. Entries present, dangling or self-referencing sheet id -> still offers Create child sheet.
  const dangling = add(sch, S.make("sheetsymbol", [90, 0], {name:"U_Missing", sheet:"missing-sheet-id", entries:[...entries]}));
  assert.deepEqual(labels(inspectButtons(dangling)), ["Create child sheet", "Fit to entries"]);
  const selfRef = add(sch, S.make("sheetsymbol", [120, 0], {name:"U_Self", sheet:sch.id, entries:[...entries]}));
  assert.deepEqual(labels(inspectButtons(selfRef)), ["Create child sheet", "Fit to entries"]);
}
// Sync matches Repeat(SIG) entries to the child's SIG port and keeps channels apart.
{
  const {p,sch}=blank("Repeat sync"), child=A.sheet("schematic","Channel");
  p.documents.push(child);
  const part=place(child,"R1",5.08,0);
  add(child,S.make("port",pin(part,1),{text:"SIG",io:"input"}));
  const symbol=add(sch,S.make("sheetsymbol",[0,0],{name:"Repeat(CH,1,2)",sheet:child.id,entries:[{id:"e",name:"Repeat(SIG)",side:"left",offset:2.54,io:"unspecified"}]}));
  const defs=defsFor(p);
  const nets=()=>WaffleHierarchy.compile(p,{defs,scope:"hierarchical"}).nets.filter(n=>n.pins.some(x=>x.part.id===part.id&&x.pin.number==="1")).map(n=>n.pins.length);
  assert.deepEqual(nets(),[1,1],"one SIG net per channel");
  assert.equal(S.entryPort("Repeat(SIG)"),"SIG"); assert.equal(S.entryPort("EN"),"EN");
  const r=S.syncEntries(symbol,child,sch,defs);
  assert.deepEqual(r,{added:[],unmatched:[]},"Repeat(SIG) already meets SIG");
  assert.deepEqual(symbol.entries.map(e=>[e.name,e.io]),[["Repeat(SIG)","input"]],"no plain SIG entry; the I/O type follows the port");
  assert.deepEqual(nets(),[1,1],"sync keeps the channels apart");
  assert.deepEqual(S.layoutEntries(S.portsOf(child),symbol.entries),[]);
}
// Child sheet resolution rejects PCB/self references; Repeat(SIG) child creation strips Repeat(); hierarchy/sync guard invalid targets.
{
  const {p, sch, pcb} = blank("Child sheet guards");
  const validChild = A.sheet("schematic", "Sub");
  p.documents.push(validChild);
  const sGood = S.make("sheetsymbol", [0, 0], {name:"U_Sub", sheet:validChild.id, entries:[{id:"e1", name:"IN", side:"left", offset:2.54, io:"input"}]});
  const sPcb = S.make("sheetsymbol", [30, 0], {name:"U_PCB", sheet:pcb.id, entries:[{id:"e2", name:"IN", side:"left", offset:2.54, io:"input"}]});
  const sSelf = S.make("sheetsymbol", [60, 0], {name:"U_Self", sheet:sch.id, entries:[{id:"e3", name:"IN", side:"left", offset:2.54, io:"input"}]});
  sch.items.push(sGood, sPcb, sSelf);
  assert.equal(A.childSheet(p, sch, sGood), validChild);
  assert.equal(A.childSheet(p, sch, sPcb), null, "PCB document is not a schematic child");
  assert.equal(A.childSheet(p, sch, sSelf), null, "self-reference is not a valid child");
  assert.equal(A.childSheet(p, sch, null), null);

  // Repeat(SIG) entries create SIG ports on Create child sheet.
  const repSym = add(sch, S.make("sheetsymbol", [90, 0], {name:"Repeat(CH,1,2)", sheet:"",
    entries:[{id:"r1", name:"Repeat(SIG)", side:"left", offset:2.54, io:"input"}, {id:"r2", name:"CLK", side:"top", offset:2.54, io:"input"}]}));
  inspectSheet(p, sch, defsFor(p), repSym).buttons.find(b => b.text === "Create child sheet").onclick();
  const repChild = A.childSheet(p, sch, repSym);
  assert.ok(repChild);
  assert.deepEqual(repChild.items.map(i => [i.kind, i.text]), [["port", "SIG"], ["port", "CLK"]]);

  // sch-hierarchy-down and sch-sync-entries reject PCB/self sheets and handle skipped edits.
  for (const badSym of [sPcb, sSelf]) {
    const infos = [], selectedDocs = [];
    S.command("sch-hierarchy-down", {project: () => p, doc: () => sch, selected: () => badSym,
      selectDocument: id => selectedDocs.push(id), info: m => infos.push(m)});
    assert.deepEqual(selectedDocs, []);
    assert.ok(infos.some(m => /missing/.test(m)), "hierarchy-down rejects " + badSym.name);

    const syncInfos = [];
    let edited = false;
    S.command("sch-sync-entries", {project: () => p, doc: () => sch, defs: () => defsFor(p),
      selected: () => badSym, edit: () => { edited = true; }, info: m => syncInfos.push(m)});
    assert.equal(edited, false);
    assert.ok(syncInfos.some(m => /child sheet exists/.test(m)), "sync-entries rejects " + badSym.name);
  }
  const skippedInfos = [];
  S.command("sch-sync-entries", {project: () => p, doc: () => sch, defs: () => defsFor(p),
    selected: () => sGood, edit: () => false, info: m => skippedInfos.push(m)});
  assert.deepEqual(skippedInfos, [], "aborted edit returns cleanly without throwing");

  // sch-hierarchy-up works headlessly without WaffleNavCommon/WaffleNavHost.
  {
    const upDocs = [], upChosen = [], upInfos = [];
    S.command("sch-hierarchy-up", {project: () => p, doc: () => repChild,
      selectDocument: id => upDocs.push(id), choose: (id, center) => upChosen.push([id, center]), info: m => upInfos.push(m)});
    assert.deepEqual([upDocs, upChosen], [[sch.id], [[repSym.id, true]]]);
    assert.match(upInfos[0], /Up to /);
    const topInfos = [];
    S.command("sch-hierarchy-up", {project: () => p, doc: () => sch, selectDocument: () => {}, info: m => topInfos.push(m)});
    assert.match(topInfos[0], /top of the hierarchy/);
  }

  // KiCad export ignores self/non-schematic child links and keeps root discovery intact.
  const isolated = A.project("SelfRefExport", WaffleParts.catalogue), [isoSch, isoPcb] = isolated.documents;
  add(isoSch, S.make("port", [0, 0], {text:"TOP_IO", io:"input"}));
  add(isoSch, S.make("sheetsymbol", [20, 0], {name:"Self", sheet:isoSch.id, file:"FallbackSelf", entries:[]}));
  add(isoSch, S.make("sheetsymbol", [50, 0], {name:"BoardRef", sheet:isoPcb.id, file:"FallbackBoard", entries:[]}));
  const ksch = WaffleKiCadSchematic.exportSheet(isolated, isoSch).content;
  assert.ok(ksch.includes('(global_label "TOP_IO"'), "self-ref does not mark root sheet as child");
  assert.ok(ksch.includes('(property "Sheetfile" "FallbackSelf.kicad_sch"'));
  assert.ok(ksch.includes('(property "Sheetfile" "FallbackBoard.kicad_sch"'));
  const kproj = WaffleKiCad.exportProject(isolated);
  assert.ok(kproj.files.some(f => f.name === "Board layout.kicad_sch"), "root sheet still resolves");
  assert.ok(!kproj.files.some(f => f.name === "Schematic.kicad_sch"), "root sheet exported as project root");
}
// Regressions: headless math redraw guard (#1), harnessconnector inspector fits once per edit (#2), directive rule delete by identity (#3).
{
  // #1: draw() math fallback without global dispatchEvent/Event must not throw; when present it dispatches atrium-theme.
  const prevMath = globalThis.WaffleMath, prevLazy = globalThis.WaffleLazy, prevDispatch = globalThis.dispatchEvent, prevEvent = globalThis.Event;
  try {
    delete globalThis.WaffleMath;
    const syncThenable = {then(fn) { fn(); return {catch() {}}; }};
    globalThis.WaffleLazy = {pending: () => false, need: () => syncThenable};
    const mathItem = {id:"m1", kind:"textframe", x:0, y:0, w:10, h:10, text:"x^2", math:true};
    delete globalThis.dispatchEvent;
    assert.doesNotThrow(() => S.draw({}, mathItem, {scale:1}));
    const events = [];
    if (typeof globalThis.Event !== "function") globalThis.Event = function (type) { this.type = type; };
    globalThis.dispatchEvent = ev => events.push(ev.type);
    S.draw({}, mathItem, {scale:1});
    assert.deepEqual(events, ["atrium-theme"]);
  } finally {
    if (prevMath === undefined) delete globalThis.WaffleMath; else globalThis.WaffleMath = prevMath;
    if (prevLazy === undefined) delete globalThis.WaffleLazy; else globalThis.WaffleLazy = prevLazy;
    if (prevDispatch === undefined) delete globalThis.dispatchEvent; else globalThis.dispatchEvent = prevDispatch;
    if (prevEvent === undefined) delete globalThis.Event; else globalThis.Event = prevEvent;
  }

  // #2: harnessconnector Pin side & Add entry each fit the connector once.
  const {p, sch} = blank("Inspector regressions");
  const prevHarness = globalThis.WaffleSchHarness, prevHarnessSlot = WaffleKernelHost.get("harness");
  let fits = 0;
  const mockHarness = {
    oppositeSide: s => s === "right" ? "left" : "right",
    hotspots: () => [], netSources: () => [], fitConnector() { fits++; }, reflow() {}
  };
  globalThis.WaffleSchHarness = mockHarness;
  WaffleKernelHost.provide("harness", mockHarness);
  try {
    const hc = {id:"hc1", kind:"harnessconnector", x:0, y:0, w:10, h:10, side:"right", harnessType:"SPI", entries:[]};
    const {fields, buttons} = inspectSheet(p, sch, defsFor(p), hc);
    fields.get("Pin side")("left");
    buttons.find(n => n.text === "Add entry").onclick();
    assert.deepEqual([fits, hc.side, hc.entries.length], [2, "left", 1]);
  } finally {
    if (prevHarness === undefined) delete globalThis.WaffleSchHarness; else globalThis.WaffleSchHarness = prevHarness;
    WaffleKernelHost.provide("harness", prevHarnessSlot);
  }

  // #3: directive rule delete filters by rule identity rather than stale closure index.
  const r0 = {type:"width", name:"R0", min:0.2}, r1 = {type:"clearance", name:"R1", gap:0.25}, r2 = {type:"length", name:"R2", max:50};
  const dir = add(sch, S.make("directive", [0, 0], {directiveKind:"rule", rules:[r0, r1, r2]}));
  const {walk: dirWalk} = inspectSheet(p, sch, defsFor(p), dir);
  const rmBtns = dirWalk.filter(n => n.tag === "button" && /^Remove rule /.test(n.attrs?.["aria-label"] || ""));
  assert.equal(rmBtns.length, 3);
  rmBtns[0].onclick();
  rmBtns[2].onclick();
  assert.deepEqual(dir.rules.map(r => r.name), ["R1"], "deleting first then third rule leaves only the second");

  // #4: bus draw(), box(), and hit() honor schPaint.ink and schPaint.width, with selection & explicit width precedence.
  const strokes = [];
  const recCtx = {
    strokeStyle: "", lineWidth: 0, lineCap: "",
    beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    stroke() { strokes.push({ink: this.strokeStyle, width: this.lineWidth, cap: this.lineCap}); }
  };
  const styledBus = {id:"b1", kind:"bus", points:[[0, 0], [10, 0]], schPaint:{ink:"#008000", width:1.2}};
  const explicitBus = {id:"b2", kind:"bus", points:[[0, 0], [10, 0]], width:0.9, schPaint:{ink:"#008000", width:1.2}};
  const plainBus = {id:"b3", kind:"bus", points:[[0, 0], [10, 0]]};
  S.draw(recCtx, styledBus, {scale:4});
  S.draw(recCtx, styledBus, {scale:4, selected:true});
  S.draw(recCtx, explicitBus, {scale:4});
  S.draw(recCtx, plainBus, {scale:4});
  assert.deepEqual(strokes, [
    {ink:"#008000", width:1.2, cap:"round"},
    {ink:S.INK.select, width:1.2, cap:"round"},
    {ink:"#008000", width:0.9, cap:"round"},
    {ink:S.INK.bus, width:0.6, cap:"round"}
  ], "bus draw honors schPaint.ink/width with selection, explicit width and default fallbacks");
  assert.deepEqual(S.box(styledBus).map(v => +v.toFixed(6)), [-0.8, -0.8, 10.8, 0.8], "bus box expands by schPaint.width / 2 + 0.2");
  assert.ok(Math.abs(S.hit(styledBus, [5, 0.6], 0.1)) < 1e-9, "bus hit uses schPaint.width / 2");
  assert.ok(Math.abs(S.hit(plainBus, [5, 0.3], 0.1)) < 1e-9, "plain bus hit falls back to default width / 2");

  // #5: invalid schPaint.width and non-string schPaint.ink fall back cleanly in box(), hit(), and draw().
  for (const badWidth of [-5, 0, Infinity, "bad", NaN]) {
    strokes.length = 0;
    const badBus = {id:"bBad", kind:"bus", points:[[0, 0], [10, 0]], schPaint:{ink:123, width:badWidth}};
    S.draw(recCtx, badBus, {scale:4});
    assert.deepEqual(strokes, [{ink:S.INK.bus, width:0.6, cap:"round"}], "invalid bus schPaint falls back in draw for width=" + String(badWidth));
    assert.deepEqual(S.box(badBus).map(v => +v.toFixed(6)), [-0.5, -0.5, 10.5, 0.5], "invalid bus schPaint falls back in box for width=" + String(badWidth));
    assert.ok(Math.abs(S.hit(badBus, [5, 0.3], 0.1)) < 1e-9, "invalid bus schPaint falls back in hit for width=" + String(badWidth));
  }
  strokes.length = 0;
  const fallbackToPaint = {id:"bFallback", kind:"bus", points:[[0, 0], [10, 0]], width:-2, schPaint:{ink:"#008000", width:1.2}};
  S.draw(recCtx, fallbackToPaint, {scale:4});
  assert.deepEqual(strokes, [{ink:"#008000", width:1.2, cap:"round"}], "invalid explicit bus width falls through to valid schPaint.width");
  assert.deepEqual(S.box(fallbackToPaint).map(v => +v.toFixed(6)), [-0.8, -0.8, 10.8, 0.8]);
  assert.ok(Math.abs(S.hit(fallbackToPaint, [5, 0.6], 0.1)) < 1e-9);
}
console.log("sch-objects: all checks passed");
