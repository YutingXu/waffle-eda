"use strict";
// Sheet hierarchy, net identifier scopes, multi-channel repeats, bus ports, ERC checks,
// ECO net names, and Altium SchDoc hierarchy/bus/No-ERC import. Runs under Node and JSC.
const assert = require("node:assert/strict"), {loadApp, boardOf} = require("../support/project-test.cjs");
loadApp("model", "parts", "sch-objects", "hierarchy", "erc", "messages", "eco", "import-link", "sch-import");
const A = Waffle, S = WaffleSchObjects, H = WaffleHierarchy, E = WaffleERC, R = WaffleParts.catalogue.find(d => d.id === "std-r"); const add = (doc, it) => (doc.items.push(it), it);
const place = (doc, ref, x, y) => add(doc, {id: A.id(), kind: "part", def: R.id, ref, value: "10k", link: A.id(), x, y, angle: 0, pinNets: {}});
const pin = (part, n) => A.pins(part, R, "schematic").find(p => p.number === String(n)).at; const wire = (doc, ...points) => add(doc, {id: A.id(), kind: "wire", points});
const label = (doc, text, at) => add(doc, {id: A.id(), kind: "netlabel", x: at[0], y: at[1], text});
function design() {
  const p = A.project("Hier", WaffleParts.catalogue), top = p.documents[0], child = A.sheet("schematic", "Power"); top.name = "Top"; p.documents.push(child);
  const r1 = place(top, "R1", 0, 0), r2 = place(child, "R2", 0, 0);
  const sym = add(top, S.make("sheetsymbol", [40, -10], {name: "U_Power", sheet: child.id,
    entries: [{id: "vin", name: "VIN", side: "left", offset: 5.08, io: "input"}, {id: "vout", name: "VOUT", side: "left", offset: 10.16, io: "output"}]}));
  wire(top, pin(r1, 2), S.entryPoint(sym, sym.entries[0])); label(top, "SUPPLY", pin(r1, 2));
  add(child, S.make("port", pin(r2, 1), {text: "VIN", io: "input"})); add(child, S.make("port", pin(r2, 2), {text: "VOUT", io: "output"})); return {p, top, child, r1, r2, sym};
}

// 1. Instances, tree, parentOf, effectiveScope, hierarchical / flat / global scopes
{
  const {p, top, child, sym, r1, r2} = design(); A.validate(p);
  assert.deepEqual([H.instances(p).instances.map(i => [i.doc.name, i.depth]), H.tree(p).map(r => [r.doc.name, r.depth]),
    H.parentOf(p, child.id), H.parentOf(p, top.id), H.effectiveScope(p, "automatic")],
    [[["Top", 0], ["Power", 1]], [["Top", 0], ["Power", 1]], {doc: top, symbol: sym}, null, "hierarchical"]);
  const h = H.compile(p, {scope: "hierarchical"}); p.erc = {version: 1, scope: "hierarchical", checks: {}, matrix: {}}; const res = E.run(p);
  assert.deepEqual([h.netOf(top.id, r1.id, "2"), h.netOf(child.id, r2.id, "1"), h.netOf(child.id, r2.id, "2"), res.effectiveScope,
    [...res.messages].filter(m => /SUPPLY/.test(m.text) && /only one pin/.test(m.text)).length], ["SUPPLY", "SUPPLY", "VOUT", "hierarchical", 0]);
}
{
  const {p, top, child, r1, r2} = design(); assert.notEqual(H.compile(p, {scope: "flat"}).netOf(top.id, r1.id, "2"), H.compile(p, {scope: "flat"}).netOf(child.id, r2.id, "1"));
  const third = A.sheet("schematic", "Other"); p.documents.push(third); const r3 = place(third, "R3", 0, 0);
  add(third, S.make("port", pin(r3, 1), {text: "VOUT", io: "input"})); label(third, "SUPPLY", pin(r3, 2));
  const flat = H.compile(p, {scope: "flat"}), glob = H.compile(p, {scope: "global"});
  assert.deepEqual([flat.netOf(third.id, r3.id, "1"), glob.netOf(third.id, r3.id, "2")], [flat.netOf(child.id, r2.id, "2"), glob.netOf(top.id, r1.id, "2")]);
  assert.notEqual(flat.netOf(third.id, r3.id, "2"), flat.netOf(top.id, r1.id, "2")); assert.match(flat.netOf(third.id, r3.id, "2"), /^SUPPLY_/);
  p.erc = {version: 1, scope: "flat", checks: {}, matrix: {}}; assert.ok(E.run(p).messages.some(m => m.check === "duplicateNets" && /SUPPLY/.test(m.text)));
}

// 2. Multi-channel Repeat, bus-named ports, ERC hierarchy checks
{
  const p = A.project("Multi", WaffleParts.catalogue), top = p.documents[0], child = A.sheet("schematic", "Channel"); p.documents.push(child);
  const r = place(child, "R5", 0, 0); add(child, S.make("port", pin(r, 1), {text: "SIG", io: "input"})); label(child, "LOCAL", pin(r, 2));
  add(top, S.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,2)", sheet: child.id, entries: [{id: "s", name: "Repeat(SIG)", side: "left", offset: 5.08, io: "input"}]}));
  label(top, "SIG1", pin(place(top, "R1", 0, 0), 2)); label(top, "SIG2", pin(place(top, "R2", 0, 20), 2)); A.validate(p);
  const h = H.compile(p, {scope: "hierarchical"}), net = n => h.nets.find(x => x.name === n);
  assert.deepEqual([h.instances.filter(i => i.channel).map(i => i.channel.label), net("SIG1").pins.map(x => x.ref).sort(), net("SIG2").pins.map(x => x.ref).sort(),
    H.tree(p).map(x => [x.doc.name, x.channels])], [["CH1", "CH2"], ["R1", "R5_CH1"], ["R2", "R5_CH2"], [[top.name, 0], ["Channel", 2]]]);
  assert.ok(net("LOCAL_CH1") && net("LOCAL_CH2"));
  const ch2 = h.instances.find(i => i.channel?.label === "CH2"), chUp = H.parentOf(p, child.id, ch2.id);
  assert.deepEqual([chUp.doc, chUp.symbol.name, chUp.instance.doc], [top, "Repeat(CH,1,2)", top]);
}
{
  // parentOf with an instance id returns the parent symbol and copy above that copy, or falls back on unknown/mismatched ids.
  const p = A.project("UpCopies", WaffleParts.catalogue), top = p.documents[0], [other, mid, leaf] = ["Other", "Mid", "Leaf"].map(n => A.sheet("schematic", n));
  p.documents.push(other, mid, leaf);
  const sym = (on, name, sheet, y) => add(on, S.make("sheetsymbol", [10, y], {name, sheet: sheet.id, entries: []}));
  const sO = sym(top, "O", other, 0), sA = sym(top, "A", mid, 20), sB = sym(top, "B", mid, 40), sLO = sym(other, "LO", leaf, 0), sLM = sym(mid, "LM", leaf, 0);
  const insts = H.instances(p).instances, leafB = insts.find(i => i.doc === leaf && i.parent.symbol === sB), midB = insts.find(i => i.doc === mid && i.symbol === sB);
  const up1 = H.parentOf(p, leaf.id, leafB.id), up2 = H.parentOf(p, mid.id, up1.instance.id);
  assert.deepEqual([up1.doc, up1.symbol, up1.instance.id], [mid, sLM, midB.id]);
  assert.deepEqual([up2.doc, up2.symbol, up2.instance.doc], [top, sB, top]);
  assert.deepEqual(H.parentOf(p, leaf.id, "stale-id"), {doc: other, symbol: sLO});
  assert.deepEqual(H.parentOf(p, leaf.id, midB.id), {doc: other, symbol: sLO});
  assert.equal(H.parentOf(p, top.id, insts[0].id), null);
}
{
  const p = A.project("Bus", WaffleParts.catalogue), top = p.documents[0], child = A.sheet("schematic", "Mem"); p.documents.push(child);
  const c0 = place(child, "R10", 0, 0), c1 = place(child, "R11", 0, 20), t0 = place(top, "R1", 0, 0), t1 = place(top, "R2", 0, 20);
  label(child, "D0", pin(c0, 1)); label(child, "D1", pin(c1, 1)); label(top, "D0", pin(t0, 2)); label(top, "D1", pin(t1, 2));
  add(child, S.make("bus", [0, 0], {points: [[-20, -10], [-20, 30]]})); add(child, S.make("port", [-20, -10], {text: "D[0..1]", io: "bidirectional"}));
  add(top, S.make("sheetsymbol", [40, 0], {name: "U_Mem", sheet: child.id, entries: [{id: "d", name: "D[0..1]", side: "left", offset: 5.08, io: "bidirectional"}]}));
  const h = H.compile(p, {scope: "hierarchical"});
  assert.deepEqual([h.netOf(child.id, c0.id, "1"), h.netOf(child.id, c1.id, "1")], [h.netOf(top.id, t0.id, "2"), h.netOf(top.id, t1.id, "2")]);
  assert.ok(h.netOf(top.id, t0.id, "2") !== h.netOf(top.id, t1.id, "2") && !h.issues.filter(i => i.kind.startsWith("unmatched")).length);
}
{
  // Repeated hierarchical blocks with bus sheet entries stay strictly isolated per block and never short unrelated parent nets.
  const p = A.project("BusRepeat", WaffleParts.catalogue), top = p.documents[0], child = A.sheet("schematic", "Buf"); p.documents.push(child);
  const c0 = place(child, "R10", 0, 0), c1 = place(child, "R11", 0, 20);
  label(child, "D0", pin(c0, 1)); label(child, "D1", pin(c1, 1));
  add(child, S.make("bus", [0, 0], {points: [[-20, -10], [-20, 30]]})); add(child, S.make("port", [-20, -10], {text: "D[1..0]", io: "bidirectional"}));
  const b1 = add(top, S.make("sheetsymbol", [40, 0], {name: "BUF1", sheet: child.id, entries: [{id: "d1", name: "D[1..0]", side: "left", offset: 5.08, io: "bidirectional"}]}));
  const b2 = add(top, S.make("sheetsymbol", [40, 40], {name: "BUF2", sheet: child.id, entries: [{id: "d2", name: "D[1..0]", side: "left", offset: 5.08, io: "bidirectional"}]}));
  const e1 = S.entryPoint(b1, b1.entries[0]), e2 = S.entryPoint(b2, b2.entries[0]);
  add(top, S.make("bus", [0, 0], {points: [[20, e1[1]], e1]})); label(top, "A[1..0]", [20, e1[1]]);
  add(top, S.make("bus", [0, 0], {points: [[20, e2[1]], e2]})); label(top, "B[1..0]", [20, e2[1]]);
  const [ta0, ta1, tb0, tb1, td0] = ["A0", "A1", "B0", "B1", "D0"].map((name, k) => { const r = place(top, "R" + (k + 1), 0, k * 20); label(top, name, pin(r, 2)); return r; });
  const h = H.compile(p, {scope: "hierarchical"}), i1 = h.instances.find(i => i.symbol === b1), i2 = h.instances.find(i => i.symbol === b2);
  assert.deepEqual([h.netOf(child.id, c0.id, "1", i1.id), h.netOf(child.id, c1.id, "1", i1.id)], [h.netOf(top.id, ta0.id, "2"), h.netOf(top.id, ta1.id, "2")]);
  assert.deepEqual([h.netOf(child.id, c0.id, "1", i2.id), h.netOf(child.id, c1.id, "1", i2.id)], [h.netOf(top.id, tb0.id, "2"), h.netOf(top.id, tb1.id, "2")]);
  assert.equal(new Set([h.netOf(top.id, ta0.id, "2"), h.netOf(top.id, ta1.id, "2"), h.netOf(top.id, tb0.id, "2"), h.netOf(top.id, tb1.id, "2"), h.netOf(top.id, td0.id, "2")]).size, 5);
  // Bus slice onto a repeated block pairs by slot (A[3..2] -> D[1..0]).
  top.items.find(i => i.text === "B[1..0]").text = "A[3..2]";
  top.items.find(i => i.text === "B0").text = "A2"; top.items.find(i => i.text === "B1").text = "A3";
  const hs = H.compile(p, {scope: "hierarchical"});
  assert.deepEqual([hs.netOf(child.id, c0.id, "1", i2.id), hs.netOf(child.id, c1.id, "1", i2.id)], [hs.netOf(top.id, tb0.id, "2"), hs.netOf(top.id, tb1.id, "2")]);
  assert.notEqual(hs.netOf(child.id, c0.id, "1", i1.id), hs.netOf(child.id, c0.id, "1", i2.id));
}
{
  // ERC duplicateNets suppresses local labels already merged into the same hierarchical net, and treats hidden global power pins as global.
  const {p, top, child, r1} = design();
  top.items.find(i => i.text === "SUPPLY").text = "VIN";
  const other = A.sheet("schematic", "Other"); p.documents.push(other);
  const r3 = place(other, "R3", 0, 0); label(other, "VIN", pin(r3, 2));
  const ic = {id: "ic-hid", name: "IC", prefix: "U", value: "IC", footprint: R.footprint, symbol: {shapes: [], pins: [{number: "1", name: "IN", x: -5, y: 0, electrical: 4}, {number: "8", name: "VCC", x: 0, y: 0, electrical: 7, hidden: true}]}};
  p.library.push(ic);
  for (const [doc, ref] of [[top, "U1"], [other, "U2"]]) add(doc, {id: A.id(), kind: "part", def: ic.id, ref, value: "IC", link: A.id(), x: 80, y: 80, angle: 0, pinNets: {}});
  p.erc = {version: 1, scope: "hierarchical", checks: {}, matrix: {}};
  // With Other having an unmerged local VIN, Top reports only Other (not Child), and hidden global VCC produces no duplicateNets.
  let dups = E.run(p).messages.filter(m => m.check === "duplicateNets");
  assert.ok(!dups.some(m => m.net === "VCC"), "hidden global power pins do not trigger duplicateNets");
  const topDup = dups.find(m => m.document === "Top" && m.net === "VIN");
  assert.ok(topDup && topDup.text.includes("Other") && !topDup.text.includes("Power"), topDup?.text);
  // Once Other's local VIN is removed, Top's VIN + Child's port VIN are one merged net: zero duplicateNets.
  other.items = other.items.filter(i => i.text !== "VIN");
  assert.equal(E.run(p).messages.filter(m => m.check === "duplicateNets").length, 0);
  void r1;
}
{
  const {p, top, child, sym} = design();
  sym.entries.push({id: "x", name: "EN", side: "left", offset: 15.24, io: "input"}); add(child, S.make("port", [80, 80], {text: "PG", io: "output"}));
  add(top, S.make("sheetsymbol", [100, 0], {name: "U_Lost", sheet: "nope"})); add(child, S.make("sheetsymbol", [100, 0], {name: "U_Loop", sheet: top.id}));
  p.erc = {version: 1, scope: "automatic", checks: {}, matrix: {}}; const m = E.run(p).messages;
  for (const [chk, re] of [["unmatchedEntries", /EN on U_Power has no port/], ["unmatchedEntries", /Port PG on Power has no sheet entry/],
    ["missingSheet", /U_Lost/], ["hierarchyLoop", /U_Loop/]]) assert.ok(m.some(x => x.check === chk && re.test(x.text)), chk);
  assert.deepEqual([E.settings({erc: {scope: "hierarchical"}}).scope, E.stored({...E.defaults(), scope: "automatic"}).scope], ["hierarchical", "automatic"]);
}

// 3. ECO net names, dual-named Altium sheet net, SchDoc importer, channel & doubling limits
{
  const {p, r1, r2} = design(), board = boardOf(p);
  for (const s of [r1, r2]) board.items.push({id: A.id(), kind: "part", def: R.id, ref: s.ref, value: s.value, link: s.link, x: 0, y: 0, angle: 0, pinNets: {}});
  p.erc = {version: 1, scope: "hierarchical", checks: {}, matrix: {}};
  const rows = WaffleECO.preview(p, "*", board.id).eco.rows.filter(r => r.field === "net"), net = (ref, n) => rows.find(r => r.component === ref && r.pin === n)?.after;
  assert.deepEqual([net("R1", "2"), net("R2", "1"), net("R2", "2")], ["SUPPLY", "SUPPLY", "VOUT"]);
  const twice = A.project("Twice", WaffleParts.catalogue), sheet = twice.documents[0], pcb = boardOf(twice); const parts = [0, 20, 40].map((y, k) => place(sheet, "R" + (k + 1), 0, y));
  wire(sheet, pin(parts[0], 2), [15, 0], [15, 20], pin(parts[1], 2)); label(sheet, "DATA", [15, 0]); label(sheet, "SDRAM_DATA", [15, 20]);
  wire(sheet, pin(parts[2], 2), [15, 40]); label(sheet, "OTHER", [15, 40]);
  const plan = (...nets) => {
    pcb.items = parts.map((s, k) => ({id: "b" + k, kind: "part", def: R.id, ref: s.ref, value: s.value, link: s.link, x: 0, y: 20 * k, angle: 0, pinNets: {2: nets[k]}}));
    const {changes, issues} = WaffleECO.plan(twice, {board: pcb.id});
    return [changes.filter(c => /net/i.test(c.action)).map(c => c.action + " " + c.before + ">" + c.after), issues.filter(i => /conflicting/.test(i)).length];
  };
  assert.deepEqual(plan("SDRAM_DATA", "SDRAM_DATA", "OTHER"), [[], 2]); sheet.sourceName = "Twice.SchDoc";
  assert.deepEqual([plan("SDRAM_DATA", "SDRAM_DATA", "OTHER"), plan("DATA", "", "OTHER"), plan("DATA", "SDRAM_DATA", "OTHER")], [[[], 0], [["padNet >DATA"], 0], [[], 2]]);
  // OrCAD (.DSN) precedence (power/offsheet/port + local alias) resolves cleanly on empty and synced boards, while competing same-tier names stay conflicted.
  const dsn = A.project("OrCAD", WaffleParts.catalogue), ds = dsn.documents[0], dpcb = boardOf(dsn); ds.sourceName = "Board.DSN";
  const dp = [0, 20, 40, 60, 80, 100].map((y, k) => place(ds, "R" + (k + 1), 0, y));
  wire(ds, pin(dp[0], 2), [15, 0], [15, 20], pin(dp[1], 2)); add(ds, S.make("power", [15, 0], {text: "VBAT"})); label(ds, "CHG_OUT", [15, 20]);
  wire(ds, pin(dp[2], 2), [15, 40], [15, 60], pin(dp[3], 2)); add(ds, S.make("offsheet", [15, 40], {text: "PWRSEL"})); label(ds, "GPIO8", [15, 60]);
  ds.items.find(i => i.kind === "wire" && i.points[0][1] === 40).net = "PWRSEL";
  wire(ds, pin(dp[4], 2), [15, 80]); add(ds, S.make("port", [15, 80], {text: "PORT_TDI", io: "input"})); label(ds, "TDI", [15, 80]);
  const emptyPlan = WaffleECO.plan(dsn, {board: dpcb.id});
  assert.equal(emptyPlan.issues.filter(i => /conflicting/.test(i)).length, 0);
  assert.deepEqual(emptyPlan.changes.filter(c => c.action === "addNet").map(c => c.object).sort(), ["PWRSEL", "TDI", "VBAT"]);
  assert.equal(WaffleECO.execute(dsn, emptyPlan).failed, 0);
  assert.equal(WaffleECO.plan(dsn, {board: dpcb.id}).changes.length, 0);
  // Existing board with the alias name keeps it; splitting both names on the board stays conflicted; two power rails shorted stays conflicted.
  const bR1 = dpcb.items.find(i => i.ref === "R1"), bR2 = dpcb.items.find(i => i.ref === "R2");
  bR1.pinNets["2"] = "CHG_OUT"; bR2.pinNets["2"] = "CHG_OUT";
  assert.equal(WaffleECO.plan(dsn, {board: dpcb.id}).changes.filter(c => /net/i.test(c.action)).length, 0);
  bR2.pinNets["2"] = "VBAT";
  assert.equal(WaffleECO.plan(dsn, {board: dpcb.id}).issues.filter(i => /conflicting/.test(i)).length, 2);
  bR1.pinNets["2"] = "VBAT";
  wire(ds, pin(dp[5], 2), [15, 100]); add(ds, S.make("power", [15, 100], {text: "VCC"})); add(ds, S.make("power", [15, 100], {text: "GND"}));
  assert.ok(WaffleECO.plan(dsn, {board: dpcb.id}).issues.some(i => /R6 pin 2 has conflicting/.test(i)));
}
{
  const records = ["|HEADER=Protel for Windows - Schematic Capture Ascii File Version 5.0", "|RECORD=31|SHEETSTYLE=0",
    "|RECORD=15|LOCATION.X=100|LOCATION.Y=500|XSIZE=100|YSIZE=60|INDEXINSHEET=-1|OWNERPARTID=-1", "|RECORD=16|OWNERINDEX=1|SIDE=0|DISTANCEFROMTOP=2|NAME=VIN|IOTYPE=2|OWNERPARTID=-1",
    "|RECORD=16|OWNERINDEX=1|SIDE=1|DISTANCEFROMTOP=3|NAME=VOUT|IOTYPE=1|OWNERPARTID=-1",
    "|RECORD=32|OWNERINDEX=1|TEXT=U_Power|OWNERPARTID=-1", "|RECORD=33|OWNERINDEX=1|TEXT=Power.SchDoc|OWNERPARTID=-1", "|RECORD=26|LOCATIONCOUNT=2|X1=0|Y1=0|X2=200|Y2=0|OWNERPARTID=-1",
    "|RECORD=37|LOCATION.X=50|LOCATION.Y=-10|CORNER.X=60|CORNER.Y=0|OWNERPARTID=-1", "|RECORD=22|LOCATION.X=300|LOCATION.Y=300|OWNERPARTID=-1"].join("\n");
  const top = WaffleSCH.read("Top.SchDoc", null, records).documents[0], sym = top.items.find(i => i.kind === "sheetsymbol");
  assert.deepEqual([sym.name, sym.file, [sym.x, sym.y, sym.w, sym.h].map(v => +v.toFixed(3)), sym.entries.map(e => [e.name, e.side, +e.offset.toFixed(2), e.io]),
    top.items.filter(i => i.kind === "bus").length, S.busEntryEnd(top.items.find(i => i.kind === "busentry")).map(v => +v.toFixed(3))],
    ["U_Power", "Power.SchDoc", [25.4, -127, 25.4, 15.24], [["VIN", "left", 5.08, "input"], ["VOUT", "right", 7.62, "output"]], 1, [15.24, 0]]);
  assert.ok(top.items.some(i => i.kind === "noerc" && Math.abs(i.x - 76.2) < 1e-9) && !/No ERC markers|bus connectivity|hierarchical sheet symbols|sheet entries/.test(top.notes.join(" ")));
  const childDoc = WaffleSCH.read("Power.SchDoc", null, "|RECORD=31|SHEETSTYLE=0\n|RECORD=18|LOCATION.X=0|LOCATION.Y=0|NAME=VIN|WIDTH=50|STYLE=0").documents[0];
  const p = A.project("Imported", []); p.documents = [top, childDoc]; WaffleImportLink.reconcile(p, [top, childDoc]); A.validate(p);
  const h = H.compile(p, {scope: "automatic"}); assert.deepEqual([sym.sheet, h.effective, h.instances.length], [childDoc.id, "hierarchical", 2]);
}
{
  const {p, sym} = design(); sym.name = "Repeat(CH,1,257)"; const rej = H.compile(p, {scope: "hierarchical"}), issue = rej.issues.find(i => i.kind === "channelLimit");
  assert.ok(!rej.instances.filter(i => i.channel).length && issue?.item === sym && /256/.test(issue.text));
  assert.ok(E.run(p).messages.some(m => m.class === "Error" && m.check === "hierarchy" && m.text.includes(sym.name)));
  sym.name = "Repeat(CH,256,1)"; const ok = H.compile(p, {scope: "hierarchical"});
  assert.deepEqual([ok.instances.filter(i => i.channel).map(i => i.channel.number), ok.issues.some(i => i.kind === "channelLimit")], [Array.from({length: 256}, (_, i) => 256 - i), false]);
  const sheets = Array.from({length: 30}, (_, n) => ({...A.sheet("schematic", "S" + n), id: "s" + n}));
  sheets.forEach((d, n) => {
    if (sheets[n + 1]) d.items = [1, 2].map(k => ({id: "y" + n + "-" + k, kind: "sheetsymbol", name: "Y" + k, x: 0, y: 20 * k, w: 20, h: 10, sheet: "s" + (n + 1), entries: []}));
  });
  const dp = A.project("Doubling"); dp.documents = sheets; const dh = H.compile(dp, {scope: "hierarchical"});
  assert.deepEqual([dh.instances.length, dh.issues.filter(i => i.kind === "channelLimit").length], [16384, 1]); loadApp("multichannel");
  const m = design(), board = boardOf(m.p), opts = {board: board.id, removeExtras: true}; m.sym.name = "Repeat(CH,1,256)"; WaffleECO.update(m.p, opts);
  assert.equal(board.items.filter(i => i.kind === "part" && i.ref.startsWith("R2_CH")).length, 256);
  const earlier = WaffleECO.plan(m.p, opts); m.sym.name = "Repeat(CH,1,257)"; const before = JSON.stringify(board);
  assert.throws(() => WaffleECO.plan(m.p, opts), /Cannot expand .*256 channels/); assert.throws(() => WaffleECO.execute(m.p, earlier), /Cannot expand .*256 channels/);
  assert.equal(JSON.stringify(board), before);
}
console.log("hierarchy: ok");
