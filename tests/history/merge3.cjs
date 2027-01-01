"use strict";
// Semantic three-way merge (app/packages/history-diff-merge/merge3.js).
const H = require("../support/history-test.cjs");
const {ok, eq, neq, deq, throws, clone, load, pcbOf: pcb, schOf: sch, partOf: part, denseBoard} = H;
load("model", "parts", "eco", "spatial", "sch-objects", "hierarchy", "board-shape", "stackup", "rigid-flex",
  "pcb-pours", "pcb-appearance", "component-classes", "design-query-record", "query", "net-intent", "signals", "rules", "polygon-pour", "merge3");
const M = globalThis.WaffleMerge3, res = (r, side = "theirs", i = 0) => M.resolve(r, {[r.conflicts[i].id]: side});
const valid = (p, w) => { try { Waffle.validate(M.parse(M.serialize(p), "merged")); } catch (e) { H.assert.fail((w || "valid") + ": " + e.message); } };
function run() {
  const base = WaffleParts.example(), refs = pcb(base).items.filter(i => i.kind === "part").map(i => i.ref);
  ok(refs.length >= 3); const [r1, r2] = refs, pair = (b = base) => [clone(b), clone(b)];
  { // 1-2. Disjoint/identical/conflicting moves + UUIDv7 copy + native conflict.
    let [o, t] = pair(); part(o, r1).x += 5; part(t, r2).y += 7; let r = M.merge(base, o, t);
    deq([r.conflicts.length, part(r.project, r1).x, part(r.project, r2).y], [0, part(base, r1).x + 5, part(base, r2).y + 7]);
    ok(r.changes.some(c => c.side === "ours" && c.objectId === part(base, r1).id) && r.changes.some(c => c.side === "theirs" && c.objectId === part(base, r2).id));
    const both = clone(o); part(both, r2).y += 7; eq(M.merge(base, o, both).conflicts.length, 0);
    [o, t] = pair(); const orig = part(base, r1); part(o, r1).x += 5; part(t, r1).x -= 3; part(t, r1).angle = 90; part(o, r2).y += 1; r = M.merge(base, o, t); const c = r.conflicts[0];
    deq([r.conflicts.length, c.objectId, c.fields, c.status, c.docId], [1, orig.id, ["x"], "modified-both", pcb(base).id]);
    deq([c.ours.x, c.ours.angle, c.theirs.x, c.theirs.angle, part(r.project, r1).x, part(r.project, r2).y], [orig.x + 5, 90, orig.x - 3, 90, orig.x + 5, part(base, r2).y + 1]);
    eq(part(res(r), r1).x, orig.x - 3);
    const keepBoth = {[c.id]: "both"}, copyIds = new Map(), kept = M.resolve(r, keepBoth, copyIds), items = pcb(kept).items, idx = items.findIndex(i => i.id === orig.id), copy = items[idx + 1];
    eq(items.length, pcb(r.project).items.length + 1); ok(copy.x === c.theirs.x && items[idx].ref !== copy.ref && WaffleUUID.isV7(copy.id) && copy.id !== orig.id);
    eq(pcb(M.resolve(r, keepBoth, copyIds)).items[idx + 1].id, copy.id); [o, t] = pair(); part(o, r1).x += 5; part(t, r1).y -= 3; part(t, r1).value = "chosen independently";
    r = M.merge(base, o, t, {nativeConflicts: [{owner: pcb(base).id, id: orig.id, kind: "part", fields: ["at"]}]});
    deq([r.conflicts.length, r.conflicts[0].fields, part(r.project, r1).x, part(r.project, r1).y], [1, ["x", "y"], orig.x + 5, orig.y]);
    const pk = part(res(r), r1); deq([pk.x, pk.y, pk.value], [orig.x, orig.y - 3, "chosen independently"]);
  }
  { // 3-5. Net rename + added part, net tags, partial retarget, comments/deletes/fields, driver & serializer.
    const [o, t] = pair(), net = pcb(base).items.find(i => typeof i.net === "string" && i.net)?.net; ok(net);
    for (const d of o.documents) for (const i of d.items) {
      if (i.net === net) i.net = net + "_RENAMED";
      if (i.pinNets) for (const k of Object.keys(i.pinNets)) if (i.pinNets[k] === net) i.pinNets[k] = net + "_RENAMED";
      if ((i.kind === "netlabel" || i.kind === "power") && i.text === net) i.text = net + "_RENAMED";
    }
    const tmpl = clone(part(base, r1)); pcb(t).items.push({...tmpl, id: "added-part", ref: "R99", x: tmpl.x + 20, pinNets: {1: net, 2: "GND"}});
    const r = M.merge(base, o, t), merged = pcb(r.project).items.find(i => i.id === "added-part");
    deq([r.conflicts.length, r.renames.ours, merged.pinNets[1], pcb(r.project).items.at(-1).id], [0, {[net]: net + "_RENAMED"}, net + "_RENAMED", "added-part"]);
    ok(!pcb(r.project).items.some(i => i.net === net));
    const d = Waffle.project("Tag rename", WaffleParts.catalogue);
    sch(d).items.push({id: "nl", kind: "netlabel", x: 0, y: 0, text: "CLK"}, {id: "os", kind: "offsheet", x: 10, y: 0, text: "CLK"});
    const [to, tt] = pair(d); for (const i of sch(to).items) if (i.text === "CLK") i.text = "SYSCLK";
    sch(tt).items.push({id: "nl2", kind: "netlabel", x: 0, y: 5, text: "CLK"}, {id: "os2", kind: "offsheet", x: 10, y: 5, text: "CLK"}, {id: "pw2", kind: "power", x: 20, y: 5, text: "CLK"});
    const tr = M.merge(d, to, tt);
    deq([tr.renames.ours, ["nl", "os", "nl2", "os2", "pw2"].map(id => sch(tr.project).items.find(i => i.id === id).text)], [{CLK: "SYSCLK"}, Array(5).fill("SYSCLK")]);
    const pd = Waffle.project("Partial", WaffleParts.catalogue), mkT = id => ({id, kind: "track", layer: "Top", points: [[0, 0], [1, 0]], width: .2, net: "NET_A"});
    pcb(pd).items.push(mkT("retarget"), mkT("remove")); const [po, pt] = pair(pd);
    pcb(po).items[0].net = "NET_B"; pcb(po).items.pop(); pcb(pt).items.push({...clone(part(base, r1)), id: "new-part", ref: "R99", pinNets: {1: "NET_A"}});
    const pr = M.merge(pd, po, pt); deq([pr.conflicts.length, pcb(pr.project).items.find(i => i.id === "new-part").pinNets[1], pr.renames.ours], [0, "NET_A", {}]);
    const [co, ct] = pair(), gone = part(base, r2).id; co.review = [{id: "t1", text: "Check C1"}]; ct.review = [{id: "t2", text: "Move J1"}]; pcb(ct).name = "Board B";
    pcb(co).items = pcb(co).items.filter(i => i.id !== gone); part(ct, r2).value = "22k"; const cr = M.merge(base, co, ct);
    deq([cr.project.review.map(x => x.id), pcb(cr.project).name, cr.conflicts.length, cr.conflicts[0].status], [["t1", "t2"], "Board B", 1, "deleted-ours"]);
    ok(!pcb(cr.project).items.some(i => i.id === gone) && pcb(M.resolve(cr, {c1: "theirs"})).items.some(i => i.id === gone && i.value === "22k"));
    const [n1, n2] = pair(); n1.name = "A"; n2.name = "B"; const nr = M.merge(base, n1, n2);
    deq([nr.conflicts.length, nr.conflicts[0].path, M.resolve(nr, {c1: "theirs"}).name], [1, ["name"], "B"]);
    // A choice reads names, not stored IDs: a document's own field, and the part that a variant lists.
    const link = part(base, r1).link || part(base, r1).id, id = "0190a5e0-0000-7000-8000-000000000001";
    const named = (board, comment) => { const p = clone(base); pcb(p).name = board; p.variants = [{id, name: "Lite", parts: {[link]: {comment}}}]; return p; };
    deq(M.merge(named("Main", ""), named("Ours", "1k"), named("Theirs", "2k")).conflicts.map(c => [c.label, c.fields]).sort(),
      [["documents › Ours › name", null], ["variant Lite", [`parts.${r1}.comment`]]]);
    const [do1, dt1] = pair(); part(do1, r1).x += 1; part(dt1, r2).x += 1;
    const out = JSON.parse(WaffleMergeDriver("{}", [base, do1, dt1].map(p => JSON.stringify(p)).join("\u001e")));
    deq([out.conflicts.length, out.text], [0, WaffleECO.serialize(JSON.parse(out.text))]);
    const saved = globalThis.WaffleECO; delete globalThis.WaffleECO; try { eq(M.serialize(JSON.parse(out.text)), out.text); } finally { globalThis.WaffleECO = saved; }
    throws(() => WaffleMergeDriver("{}", "x\u001ey"), /base, ours and theirs/); throws(() => WaffleMergeDriver("{}", "{}\u001e{}\u001e{}"), /not a Waffle project/);
  }
  { // 7-8. Concurrent edits to one object + designator renumbering & domains.
    const id = part(base, r1).id; let [o, t] = pair(); part(o, r1).x += 3; part(t, r1).value = "47k"; let r = M.merge(base, o, t);
    deq([r.conflicts.length, part(r.project, r1).x, part(r.project, r1).value], [0, part(base, r1).x + 3, "47k"]); ok(r.changes.some(c => c.side === "both" && c.objectId === id));
    const pins = Object.keys(part(base, r1).pinNets || {});
    if (pins.length >= 2) {
      [o, t] = pair(); part(o, r1).pinNets[pins[0]] = "NET_OURS"; part(t, r1).pinNets[pins[1]] = "NET_THEIRS";
      r = M.merge(base, o, t); deq([r.conflicts.length, part(r.project, r1).pinNets[pins[0]], part(r.project, r1).pinNets[pins[1]]], [0, "NET_OURS", "NET_THEIRS"]);
    }
    [o, t] = pair(); part(o, r1).parameters = {...part(base, r1).parameters, MPN: "A-1", Tolerance: "1%"};
    part(t, r1).parameters = {...part(base, r1).parameters, MPN: "B-2", Power: "0.1W"}; r = M.merge(base, o, t);
    deq([r.conflicts.length, r.conflicts[0].fields], [1, ["parameters.MPN"]]);
    const pt = res(r, "theirs"), po = res(r, "ours"); deq([part(pt, r1).parameters.MPN, part(pt, r1).parameters.Tolerance, part(pt, r1).parameters.Power], ["B-2", "1%", "0.1W"]);
    deq([part(po, r1).parameters.MPN, part(po, r1).parameters.Tolerance, part(po, r1).parameters.Power], ["A-1", "1%", "0.1W"]);
    [o, t] = pair(); pcb(o).items = pcb(o).items.filter(i => i.id !== id); pcb(t).items = pcb(t).items.filter(i => i.id !== id); eq(M.merge(base, o, t).conflicts.length, 0);
    [o, t] = pair(); pcb(o).items = pcb(o).items.filter(i => i.id !== id); part(t, r1).x += 1; r = M.merge(base, o, t);
    deq([r.conflicts.length, r.conflicts[0].status], [1, "deleted-ours"]);
    ok(!part(M.resolve(r, {}), r1) && part(res(r), r1).x === part(base, r1).x + 1); for (const p of [M.resolve(r, {}), res(r)]) valid(p);
    const tr = pcb(base).items.find(i => i.kind === "track");
    if (tr) {
      [o, t] = pair(); const tk = p => pcb(p).items.find(i => i.id === tr.id);
      tk(o).points = tk(o).points.map(q => [q[0] + 1, q[1]]); tk(t).points = tk(t).points.map(q => [q[0], q[1] + 1]);
      r = M.merge(base, o, t); deq([r.conflicts.length, r.conflicts[0].fields], [1, ["points"]]); tk(t).points = clone(tk(o).points); eq(M.merge(base, o, t).conflicts.length, 0);
    }
    const add = (p, k, pid, ref, ex = {}) => (k === "pcb" ? pcb(p) : sch(p)).items.push({...clone(part(base, r1, k)), id: pid, ref, ...ex});
    [o, t] = pair(); add(o, "schematic", "o-sch", "R90"); add(o, "pcb", "o-pcb", "R90", {x: 1});
    add(t, "schematic", "t-sch", "R90"); add(t, "pcb", "t-pcb", "R90", {x: 2}); add(o, "schematic", "o-u", "U90", {gate: "A"});
    add(t, "schematic", "t-u", "U90", {gate: "B"}); add(o, "schematic", "o-q", "R?"); add(t, "schematic", "t-q", "R?"); add(o, "schematic", "o-91", "R91");
    r = M.merge(base, o, t); const byId = new Map(r.project.documents.flatMap(d => d.items).map(i => [i.id, i]));
    deq([r.conflicts.length, r.renumbered.map(x => [x.from, x.to, x.ids.sort()]), ["o-sch", "o-pcb", "t-sch", "t-pcb", "t-u", "t-q"].map(k => byId.get(k).ref)],
      [0, [["R90", "R92", ["t-pcb", "t-sch"]]], ["R90", "R90", "R92", "R92", "U90", "R?"]]);
    ok(r.changes.some(c => c.status === "renumbered" && c.from === "R90" && c.to === "R92"));
    deq(JSON.parse(WaffleMergeDriver("{}", [base, o, t].map(p => JSON.stringify(p)).join("\u001e"))).renumbered, [{from: "R90", to: "R92"}]);
    eq(M.merge(base, o, t, {renumber: false}).renumbered.length, 0);
    const solo = clone(base); add(solo, "schematic", "s1", "R95"); add(solo, "schematic", "s2", "R95"); eq(M.merge(base, solo, clone(base)).renumbered.length, 0);
    const dm = Waffle.project("Domains", WaffleParts.catalogue), [do2, dt2] = pair(dm);
    sch(do2).items.push({...part(base, r1, "schematic"), id: "our-sheet-part", ref: "R7", link: "ours"});
    sch(dt2).items.push({...part(base, r1, "schematic"), id: "their-sheet-part", ref: "R7", link: "theirs"});
    const pl = {...part(base, r1), id: "board-part", ref: "R7", link: "board-only"}; pcb(dt2).items.push(pl);
    const dr = M.merge(dm, do2, dt2); deq([pcb(dr.project).items[0].ref, dr.renumbered.map(row => row.ids)], ["R7", [["their-sheet-part"]]]);
    pl.link = "theirs"; eq(pcb(M.merge(dm, do2, dt2).project).items[0].ref, "R8");
  }
  { // 9. Cross-sheet moves & deletes; 10. 35x35 exhaustive cross-document matrix.
    const d = Waffle.project("Moves", WaffleParts.catalogue), first = sch(d), lbl = (id, x, text = id) => ({id, kind: "label", x, y: 0, text}); first.id = "sheet-a";
    first.items.push(lbl("K", 0, "Keep"), lbl("L", 1, "Note"));
    d.documents.push({...clone(first), id: "sheet-b", name: "B", items: [lbl("P", 5, "Before"), lbl("Q", 6, "After")]}, {...clone(first), id: "sheet-c", name: "C", items: []});
    const doc = (p, id) => p.documents.find(x => x.id === id), where = p => p.documents.filter(x => x.items.some(i => i.id === "L")).map(x => x.id);
    const move = (p, to, at = doc(p, to).items.length, x) => {
      const from = p.documents.find(u => u.items.some(i => i.id === "L")), it = from.items.find(i => i.id === "L");
      from.items = from.items.filter(i => i !== it); if (x != null) it.x = x; doc(p, to).items.splice(at, 0, it);
    };
    const m9 = (fnO, fnT) => { const [o, t] = pair(d); fnO(o); fnT(t); const r = M.merge(d, o, t); valid(r.project); return r; };
    let r = m9(o => move(o, "sheet-b", 1), t => move(t, "sheet-c")), c = r.conflicts[0];
    deq([where(r.project), doc(r.project, "sheet-b").items.map(i => i.id), r.conflicts.length, c.objectId, c.status, c.fields, c.docId, c.documents],
      [["sheet-b"], ["P", "L", "Q"], 1, "L", "modified-both", ["document"], "sheet-b", {base: "sheet-a", ours: "sheet-b", theirs: "sheet-c"}]);
    ok(!Object.keys(c.ours).some(k => k.startsWith("\u0000")) && !Object.keys(c.sides.theirs).some(k => k.startsWith("\u0000")));
    const pk = res(r), kp = res(r, "both"); deq([where(pk), where(kp), doc(kp, "sheet-c").items.length], [["sheet-c"], ["sheet-b"], 1]);
    neq(doc(kp, "sheet-c").items[0].id, "L"); valid(pk); valid(kp);
    r = m9(o => { doc(o, "sheet-a").items = doc(o, "sheet-a").items.filter(i => i.id !== "L"); }, t => move(t, "sheet-b", 0, 9));
    deq([where(r.project), r.conflicts.map(x => [x.objectId, x.status])], [[], [["L", "deleted-ours"]]]);
    const bk = res(r); valid(bk); deq([where(bk), doc(bk, "sheet-b").items.find(i => i.id === "L").x], [["sheet-b"], 9]);
    r = m9(o => move(o, "sheet-b", 0, 9), t => { doc(t, "sheet-a").items = doc(t, "sheet-a").items.filter(i => i.id !== "L"); });
    deq([where(r.project), r.conflicts.map(x => x.status), where(res(r))], [["sheet-b"], ["deleted-theirs"], []]);
    r = m9(o => move(o, "sheet-c"), t => { doc(t, "sheet-a").items.find(i => i.id === "L").text = "Edited"; });
    deq([r.conflicts.length, where(r.project), doc(r.project, "sheet-c").items[0].text], [0, ["sheet-c"], "Edited"]); ok(r.changes.some(x => x.objectId === "L" && x.docId === "sheet-c"));
    r = m9(o => move(o, "sheet-c"), t => move(t, "sheet-c")); deq([where(r.project), r.conflicts.length], [["sheet-c"], 0]);
    r = m9(o => move(o, "sheet-b", 0, 9), t => { t.documents = t.documents.filter(x => x.id !== "sheet-b"); });
    deq([r.conflicts.map(x => [x.objectId, x.status, x.fields, x.documents]), where(r.project), doc(r.project, "sheet-b").items.map(i => i.id)],
      [[["L", "deleted-theirs", ["document"], {base: "sheet-a", ours: "sheet-b", theirs: "sheet-a"}]], ["sheet-b"], ["L"]]);
    let s = res(r); valid(s); deq([where(s), doc(s, "sheet-b"), doc(s, "sheet-a").items.find(i => i.id === "L").x], [["sheet-a"], undefined, 9]);
    r = m9(o => move(o, "sheet-b"), t => { t.documents = t.documents.filter(x => x.id !== "sheet-a" && x.id !== "sheet-b"); });
    deq([r.conflicts.map(x => [x.objectId, x.status, x.documents]), where(r.project), where(res(r, "ours"))],
      [[["L", "deleted-theirs", {base: "sheet-a", ours: "sheet-b", theirs: undefined}]], ["sheet-b"], ["sheet-b"]]);
    s = res(r); valid(s); deq([where(s), s.documents.map(x => x.id).filter(id => id.startsWith("sheet-"))], [[], ["sheet-c"]]);
    r = m9(o => { move(o, "sheet-b"); doc(o, "sheet-b").name = "B2"; }, t => { t.documents = t.documents.filter(x => x.id !== "sheet-b"); });
    deq(r.conflicts.map(x => [x.objectId, x.status]), [["sheet-b", "deleted-theirs"], ["L", "deleted-theirs"]]);
    for (const a of ["ours", "theirs"]) for (const b of ["ours", "theirs"]) {
      s = M.resolve(r, {[r.conflicts[0].id]: a, [r.conflicts[1].id]: b}); deq(where(s), [b === "ours" ? "sheet-b" : "sheet-a"]); valid(s);
    }
    r = m9(o => { move(o, "sheet-c"); doc(o, "sheet-c").name = "Ours"; }, t => { doc(t, "sheet-c").name = "Theirs"; });
    deq(r.conflicts.map(x => x.path.slice(1).map(p => p.id || p)), [["sheet-c", "name"]]); for (const a of ["ours", "theirs"]) deq(where(res(r, a)), ["sheet-c"]);
    const dm = Waffle.project("Matrix", WaffleParts.catalogue), f1 = sch(dm);
    dm.documents = dm.documents.filter(x => x.kind === "schematic"); Object.assign(f1, {id: "sheet-a", items: [lbl("K", 0), lbl("L", 1), lbl("M", 2)]});
    dm.documents.push({...clone(f1), id: "sheet-b", name: "B", items: [lbl("P", 5), lbl("Q", 6)]},
      {...clone(f1), id: "sheet-c", name: "C", items: [lbl("R", 7)]}, {...clone(f1), id: "sheet-d", name: "D", items: []});
    const find = (p, id) => p.documents.flatMap(x => x.items.filter(i => i.id === id).map(i => [x.id, i]));
    const moveTo = (to, at) => p => { const [[fr, it]] = find(p, "L"); doc(p, fr).items = doc(p, fr).items.filter(i => i !== it); doc(p, to).items.splice(at ?? doc(p, to).items.length, 0, it); };
    const iOps = {unchanged: () => {}, edit: (p, s) => { find(p, "L")[0][1].text = s; }, moveB: moveTo("sheet-b", 1), moveC: moveTo("sheet-c"),
      delete: p => { for (const x of p.documents) x.items = x.items.filter(i => i.id !== "L"); }};
    const drop = (...ids) => p => { p.documents = p.documents.filter(x => !ids.includes(x.id)); };
    const sOps = {none: () => {}, delA: drop("sheet-a"), delB: drop("sheet-b"), delC: drop("sheet-c"), delAB: drop("sheet-a", "sheet-b"),
      delAC: drop("sheet-a", "sheet-c"), renameB: p => { if (doc(p, "sheet-b")) doc(p, "sheet-b").name = "Renamed"; }};
    const side = (nm, it, sh) => { const p = clone(dm); iOps[it](p, nm); sOps[sh](p); return p; };
    const once = (p, w) => { const seen = new Set(); for (const x of p.documents) for (const i of x.items) { ok(!seen.has(i.id), w); seen.add(i.id); } };
    const at = p => find(p, "L").map(([x, i]) => [x, i.text]), same = (a, b) => JSON.stringify(a) === JSON.stringify(b), baseAt = at(dm)[0];
    let combos = 0, conflicted = 0;
    for (const oi of Object.keys(iOps)) for (const os of Object.keys(sOps)) for (const ti of Object.keys(iOps)) for (const ts of Object.keys(sOps)) {
      const w = oi + "+" + os + "/" + ti + "+" + ts, O = side("ours", oi, os), T = side("theirs", ti, ts), mr = M.merge(dm, O, T); combos++; valid(mr.project, w); once(mr.project, w);
      const ov = at(O)[0], tv = at(T)[0], got = at(mr.project), cf = mr.conflicts.find(x => x.objectId === "L");
      const shOf = x => x.documents || {base: baseAt[0], ours: ov?.[0], theirs: tv?.[0]};
      if (cf) {
        conflicted++; eq(!!cf.documents, [ov, tv].some(x => x && x[0] !== baseAt[0]), w);
        deq([shOf(cf), got], [{base: "sheet-a", ours: ov?.[0], theirs: tv?.[0]}, cf.ours === undefined ? [] : [[shOf(cf).ours, cf.ours.text]]], w);
      } else if (!ov || !tv) {
        ok(!ov && !tv || same(ov || tv, baseAt) || mr.conflicts.some(x => x.path.length === 2 && x.path[1].id === (ov || tv)?.[0]), w); deq(got, ov && !same(ov, baseAt) ? [ov] : [], w);
      } else {
        const sh = ov[0] !== baseAt[0] ? ov[0] : tv[0], text = ov[1] !== baseAt[1] ? ov[1] : tv[1];
        ok((ov[0] === baseAt[0] || tv[0] === baseAt[0] || ov[0] === tv[0]) && (ov[1] === baseAt[1] || tv[1] === baseAt[1] || ov[1] === tv[1]) &&
          (doc(O, sh) && doc(T, sh) || !doc(dm, sh)), w); deq(got, [[sh, text]], w);
      }
      const ids = mr.conflicts.map(x => x.id), opts = mr.conflicts.map(x => x.both ? ["ours", "theirs", "both"] : ["ours", "theirs"]);
      const pick = (k, ch) => {
        if (k === ids.length) {
          const p = M.resolve(mr, ch); valid(p, w); once(p, w); if (!cf) return; const choice = ch[cf.id], S = shOf(cf);
          deq(at(p), choice === "both" ? [[S.ours, cf.ours.text]] : cf[choice] === undefined ? [] : [[S[choice], cf[choice].text]]);
          if (choice === "both") ok(p.documents.find(x => x.id === S.theirs)?.items.some(i => i.id !== "L" && i.text === cf.theirs.text)); return;
        }
        for (const opt of opts[k]) pick(k + 1, {...ch, [ids[k]]: opt});
      };
      pick(0, {});
    }
    eq(combos, 1225); console.log("merge3: matrix " + combos + " merges, " + conflicted + " conflicts");
  }
  { // 12. Rigid-flex boards (named scenarios + 400 random merges).
    const S = WaffleStackup, RF = WaffleRigidFlex, none = new Map(), copperOf = d => d.stackup.layers.filter(S.isCopper);
    const W = 60, H2 = 20, line = (x, y0 = 0, y1 = H2) => ({a: [x, y0], b: [x, y1]}), regionAt = (d, x) => RF.regionsResolved(d).regionAt([x, H2 / 2]).id;
    const flat = () => {
      const p = Waffle.project("Rigid-flex", []), d = pcb(p), stack = S.preset(4); p.documents = [d]; d.outline = [[0, 0], [W, 0], [W, H2], [0, H2]]; delete stack.derived;
      d.stackup = clone({...stack, substacks: [{id: "flex", name: "Flex 2L", flex: true, layers: S.flexLayers(["Top", "Bottom"], copperOf({stackup: stack}))}]}); return p;
    };
    const rigidFlex = () => { const p = flat(), d = pcb(p); RF.splitRegion(d, line(20)); RF.splitRegion(d, line(40)); RF.assignStack(d, regionAt(d, 30), "flex"); return p; };
    let count = 0;
    const innerFlex = d => {
      const id = "inner-" + ++count, rows = d.stackup.substacks ||= [], more = rows.filter(s => /^Inner/.test(s.name)).length;
      rows.push({id, name: "Inner flex" + (more ? " " + (more + 1) : ""), flex: true, layers: S.flexLayers(["Inner 1", "Inner 2"], copperOf(d))}); S.touch(d); return id;
    };
    const twoLayers = d => { const pl = S.plan(d, none, S.preset(2).layers.map(l => S.isCopper(l) ? {...l, source: l.key} : l), {}); deq(pl.problems, []); S.apply(d, none, pl); };
    const sound = (pr, w) => {
      const d = pcb(pr), st = d.stackup, ids = new Set(["main", ...(S.normalize(st).substacks || []).map(s => s.id)]), reg = st.regions?.length ? RF.regions(d) : [];
      for (const r of st.regions || []) ok(ids.has(r.stack), w); ok(reg.filter(r => r.fixed).length < 2, w);
      if (reg.length) for (let x = .37; x < W; x += .97) for (const y of [.53, 7.1, 13.3, 19.6])
        if (WaffleGeometry.inRing([x, y], d.outline)) eq(reg.filter(r => WaffleGeometry.inRing([x, y], r.points)).length, 1, w);
      for (const l of ["substacks", "regions", "bends", "stiffeners"]) eq(new Set((st[l] || []).map(r => r.name)).size, (st[l] || []).length, w);
    };
    const branches = (w, b, ours, theirs, exp) => {
      const [o, t] = pair(b); ours(pcb(o)); theirs(pcb(t)); const r = M.merge(b, o, t), whole = r.conflicts.filter(c => c.path.at(-1) === "stackup");
      if (exp != null) deq(r.conflicts.map(c => [c.label, c.reason || ""]), exp ? [["Layer stack", exp]] : [], w); sound(r.project, w);
      if (whole.length) {
        deq([r.conflicts.filter(c => c.path.includes("stackup")).length, whole[0].both], [1, false]); const oth = r.conflicts.filter(c => c !== whole[0]);
        for (const s of ["ours", "theirs"]) for (const s2 of oth.length ? ["ours", "theirs"] : [s])
          sound(M.resolve(r, {[whole[0].id]: s, ...Object.fromEntries(oth.map(c => [c.id, s2]))}), w);
      }
      return {r, o, t, stack: s => pcb(s ? res(r, s) : r.project).stackup};
    };
    const split = x => d => RF.splitRegion(d, line(x)), bend = x => d => RF.addBend(d, {...line(x), radius: 3});
    const m1 = branches("both split", flat(), split(20), d => { split(40)(d); d.stackup.layers.find(l => l.key === "Top").thickness = .07; bend(10)(d); }, "Board regions overlap.");
    deq([m1.stack("ours").regions, m1.stack("theirs").regions], [pcb(m1.o).stackup.regions, pcb(m1.t).stackup.regions]);
    for (const s of ["ours", "theirs"]) deq([m1.stack(s).layers.find(l => l.key === "Top").thickness, m1.stack(s).bends.length], [.07, 1]);
    branches("split rev", flat(), split(40), split(20), "Board regions overlap.");
    const lost = "Inner flex: copper layer GND must share a copper layer of the main stack.", usesInner = d => RF.assignStack(d, regionAt(d, 10), innerFlex(d));
    branches("inner/2L", rigidFlex(), usesInner, twoLayers, lost); branches("2L/inner", rigidFlex(), twoLayers, usesInner, lost);
    branches("del sub", flat(), d => { delete d.stackup.substacks; S.touch(d); }, d => { split(20)(d); RF.assignStack(d, regionAt(d, 10), "flex"); });
    branches("both fix", rigidFlex(), d => RF.fixRegion(d, regionAt(d, 10), true), d => RF.fixRegion(d, regionAt(d, 50), true), "More than one region is set to stay flat.");
    eq(branches("apart", rigidFlex(), split(10), split(50), "").stack().regions.length, 5);
    const m2 = branches("bends", rigidFlex(), d => { bend(26)(d); RF.addStiffener(d, {side: "Top", points: [[1, 1], [5, 1], [5, 5]], thickness: .2}); },
      d => { bend(33)(d); RF.addStiffener(d, {side: "Bottom", points: [[51, 1], [55, 1], [55, 5]], thickness: .2}); }, "");
    deq([[m2.stack().bends, m2.stack().stiffeners].map(rs => rs.map(r => r.name)), m2.r.renumbered.map(r => [r.noun, r.from, r.to]), m2.r.changes.find(c => c.status === "renumbered").label],
      [[["Bend 1", "Bend 2"], ["Stiffener 1", "Stiffener 2"]], [["bend", "Bend 1", "Bend 2"], ["stiffener", "Stiffener 1", "Stiffener 2"]], "bend Bend 1 → Bend 2"]);
    const b0 = flat(), [fo, ft] = pair(b0), saved = globalThis.WaffleRigidFlex; for (const p of [b0, fo, ft]) delete pcb(p).stackup.substacks;
    pcb(fo).stackup.layers[2].thickness = .05; pcb(ft).stackup.main = {name: "Core", flex: false}; delete globalThis.WaffleRigidFlex; eq(M.merge(b0, fo, ft).conflicts.length, 0);
    const flex = flat(), [fa, fb] = pair(flex); pcb(fa).stackup.layers[2].thickness = .05; pcb(fb).stackup.main = {name: "Core", flex: false};
    throws(() => M.merge(flex, fa, fb), /needs the rigid-flex module/); globalThis.WaffleRigidFlex = saved;
    let seed = 20261224, conf = 0; const rnd = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed / 2 ** 32 * n); };
    const EDITS = [d => split(3 + rnd(54) + .5)(d), d => bend(2 + rnd(56))(d), d => { if (copperOf(d).length === 4) usesInner(d); },
      d => { if (copperOf(d).length === 4 && !(d.stackup.substacks || []).some(s => s.layers.some(l => /^Inner/.test(l.key)))) twoLayers(d); },
      d => { const g = RF.regions(d)[rnd(RF.regions(d).length)]; if (g.stack === "main") RF.fixRegion(d, g.id, true); },
      d => { const g = RF.regions(d)[rnd(RF.regions(d).length)], s = d.stackup.substacks || []; RF.assignStack(d, g.id, s.length && rnd(3) ? s[rnd(s.length)].id : "main"); },
      d => { const g = RF.regions(d); if (g.length > 1) RF.mergeRegions(d, g.slice(0, 2).map(r => r.id)); },
      d => { const g = RF.regions(d); if (!g[0].implicit) RF.setRegions(d, g.map((r, i) => i === 0 ? {...r, name: "Head " + rnd(3) + " " + r.id.slice(-4)} : r)); },
      d => { const u = new Set((d.stackup.regions || []).map(r => r.stack)); d.stackup.substacks = (d.stackup.substacks || []).filter(s => u.has(s.id)); S.touch(d); },
      d => { d.stackup.layers[2].thickness = [.018, .035, .07][rnd(3)]; S.touch(d); }, d => { const w = 45 + 10 * rnd(3); d.outline = [[0, 0], [w, 0], [w, H2], [0, H2]]; }];
    const edits = n => d => { for (let i = 0; i < n; i++) EDITS[rnd(EDITS.length)](d); };
    for (let i = 0; i < 400; i++) if (branches("rnd " + i, i % 3 ? rigidFlex() : flat(), edits(1 + rnd(3)), edits(1 + rnd(3))).r.conflicts.length) conf++;
    ok(conf > 40 && conf < 360);
  }
  { // 11, rules, pours, 6. 20k labels, rule board sets, pour copperBasis, 25.6k board speed.
    const d = Waffle.project("Moves", WaffleParts.catalogue), first = sch(d), N = 20000; d.documents = d.documents.filter(x => x.kind === "schematic"); first.id = "sheet-a";
    for (let i = 0; i < N; i++) first.items.push({id: "L" + i, kind: "label", x: i % 100, y: Math.floor(i / 100), text: "t" + i});
    d.documents.push({...clone(first), id: "sheet-b", name: "B", items: []});
    const [o, t] = pair(d); o.documents[1].items.push(...o.documents[0].items.splice(0, N / 2).reverse()); t.documents[0].items[3].text = "edited";
    const t0 = Date.now(), r = M.merge(d, o, t);
    deq([r.conflicts.length, r.project.documents.map(x => x.items.length), r.project.documents[1].items.slice(-4).map(i => [i.id, i.text])],
      [0, [N / 2, N / 2], [["L3", "edited"], ["L2", "t2"], ["L1", "t1"], ["L0", "t0"]]]); ok(Date.now() - t0 < 20000);
    const dr = clone(base), rule = {id: "r1", type: "clearance", name: "Clearance", enabled: true, priority: 1, gap: .2};
    dr.rules = {format: "atrium-rules", version: 3, units: "mm", list: [rule, {...rule, id: "r2", name: "Two", boards: ["a", "b"]}]};
    const [ro, rt] = pair(dr); ro.rules.list[0].exceptBoards = ["a"]; rt.rules.list[0].exceptBoards = ["b"]; ro.rules.list[1].boards = ["b"]; rt.rules.list[1].boards = ["a", "b", "c"];
    let rr = M.merge(dr, ro, rt);
    deq([rr.conflicts.length, rr.project.rules.list[0].exceptBoards.slice().sort(), rr.project.rules.list[1].boards.slice().sort()], [0, ["a", "b"], ["b", "c"]]);
    rt.rules.list[1].boards = ["a"]; eq(M.merge(dr, ro, rt).conflicts.length, 1); ro.rules.list[0].gap = .3; rt.rules.list[0].gap = .4; rt.rules.list[1].boards = ["a", "b"];
    rr = M.merge(dr, ro, rt); deq([rr.conflicts.length, rr.project.rules.list[0].exceptBoards.slice().sort()], [1, ["a", "b"]]);
    const P = WafflePolygonPour, {project: pd} = require("../support/stitched-ground.cjs").board(), defs = new Map(pd.library.map(x => [x.id, x]));
    const row = (p, id) => pcb(p).items.find(i => i.id === id), repour = p => P.apply(pcb(p), defs, {project: p, reuse: false}), stale = p => P.stale(pcb(p), defs, {project: p});
    const saved = p => { const s = clone(p); delete pcb(s).pcbDrawing.pourSignatures; delete pcb(s).pcbDrawing.pourSignatureVersion; return s; };
    const {pourSignatures} = pcb(pd).pcbDrawing;
    pcb(pd).pcbDrawing.pours = [WafflePCBPours.region([[[2, 2], [10, 2], [10, 18], [2, 18]]], "Bottom", "GND", {polygon: "pour-gnd", source: "altium"})];
    row(pd, "pour-gnd").copperBasis = P.copperBases(pcb(pd), pourSignatures, ["pour-gnd"]).get("pour-gnd");
    const [po, pt] = pair(pd); repour(po); row(pt, "s1").y += 3; repour(pt);
    const files = [pd, po, pt].map(saved), [b, ob, tb] = files.map(p => row(p, "pour-gnd").copperBasis);
    deq(files.map(stale), [[], [], []]); ok(ob.inputs === b.inputs && ob.contours !== b.contours && tb.inputs !== b.inputs && tb.contours !== ob.contours);
    let pr = M.merge(...files);
    deq([pr.conflicts.map(c => c.path.at(-1)), row(pr.project, "pour-gnd").copperBasis, stale(pr.project), P.outputCopper(pcb(pr.project), defs, {project: pr.project}).state],
      [["pours"], ob, ["pour-gnd"], "filled"]);
    pr = M.merge(files[0], files[2], files[1]); deq([row(pr.project, "pour-gnd").copperBasis, stale(pr.project), stale(res(pr))], [tb, [], ["pour-gnd"]]);
    row(files[1], "pour-gnd").name = "One"; row(files[2], "pour-gnd").name = "Two";
    const ch = M.merge(...files).conflicts.find(c => c.objectId === "pour-gnd"); deq([ch.fields, ch.ours.copperBasis, ch.theirs.copperBasis], [["name"], ob, tb]);
    { // Oracle parity: O(N) collection ordering, renumber, and resolve("both") match naive references.
      const naiveOrder = (oIds, tIds, mergedSet) => {
        const order = oIds.filter(id => mergedSet.has(id));
        const placed = new Set(order);
        tIds.forEach((id, n) => {
          if (placed.has(id) || !mergedSet.has(id)) return;
          let at = -1;
          for (let k = n - 1; k >= 0 && at < 0; k--) at = order.indexOf(tIds[k]);
          if (at < 0) {
            let next = -1;
            for (let k = n + 1; k < tIds.length && next < 0; k++) next = order.indexOf(tIds[k]);
            at = next < 0 ? order.length - 1 : next - 1;
          }
          order.splice(at + 1, 0, id); placed.add(id);
        });
        for (const id of mergedSet) if (!placed.has(id)) order.push(id);
        return order;
      };
      const rnd = H.lcg(42);
      const mk = items => ({format: "atrium", version: 1, name: "o", library: [], documents: [{id: "d1", kind: "pcb", name: "B", items}]});
      for (let trial = 0; trial < 150; trial++) {
        const nBase = trial < 5 ? trial : 1 + rnd(14);
        const baseItems = [], oursItems = [], theirsItems = [];
        for (let i = 0; i < nBase; i++) baseItems.push({id: "b" + i, kind: "via", x: i, y: 0, diameter: 0.6, drill: 0.3});
        for (const it of baseItems) {
          if (rnd(3) !== 0) oursItems.push({...it});
          if (rnd(3) !== 0) theirsItems.push({...it});
        }
        // Random insertions on both sides at front, middle, and end.
        const addO = rnd(5), addT = rnd(7);
        for (let i = 0; i < addO; i++) oursItems.splice(rnd(oursItems.length + 1), 0, {id: "oa" + i, kind: "via", x: 100 + i, y: 0, diameter: 0.6, drill: 0.3});
        for (let i = 0; i < addT; i++) theirsItems.splice(rnd(theirsItems.length + 1), 0, {id: "ta" + i, kind: "via", x: 200 + i, y: 0, diameter: 0.6, drill: 0.3});
        // Permute theirs occasionally.
        if (trial % 4 === 0) for (let i = theirsItems.length - 1; i > 0; i--) { const j = rnd(i + 1); [theirsItems[i], theirsItems[j]] = [theirsItems[j], theirsItems[i]]; }
        const r = M.merge(mk(baseItems), mk(oursItems), mk(theirsItems));
        const actualIds = r.project.documents[0].items.map(x => x.id);
        const mergedSet = new Set(actualIds);
        const expectedIds = naiveOrder(oursItems.map(x => x.id), theirsItems.map(x => x.id), mergedSet);
        deq(actualIds, expectedIds, "collection order parity trial " + trial);
      }
      // Resolve parity with gaps in refs (R1, R2, R4, R5...), mixed choices ("ours"/"theirs"/"both") and deletions.
      const bParts = [
        {id: "p1", kind: "part", ref: "R1", x: 0, y: 0, def: "d"},
        {id: "p2", kind: "part", ref: "R2", x: 1, y: 0, def: "d"},
        {id: "p4", kind: "part", ref: "R4", x: 2, y: 0, def: "d"},
        {id: "p5", kind: "part", ref: "R5", x: 3, y: 0, def: "d"},
        {id: "p6", kind: "part", ref: "R6", x: 4, y: 0, def: "d"},
      ];
      const oParts = bParts.map((p, i) => i === 2 ? {...p, x: 20} : {...p, y: 1});
      const tParts = bParts.filter((_, i) => i !== 2).map(p => ({...p, y: 2}));
      const r = M.merge(mk(bParts), mk(oParts), mk(tParts));
      const byObj = new Map(r.conflicts.map(c => [c.objectId, c.id]));
      const resolved = M.resolve(r, {
        [byObj.get("p1")]: "both",   // takes gap R3!
        [byObj.get("p2")]: "both",   // skips R3..R6, takes R7!
        [byObj.get("p4")]: "theirs", // deleted on theirs -> frees R4!
        [byObj.get("p5")]: "both",   // skips R6, R7 -> takes R8 (start=5)!
        [byObj.get("p6")]: "theirs", // keeps R6 with y=2
      });
      const refs = resolved.documents[0].items.map(x => x.ref);
      deq(refs, ["R1", "R3", "R2", "R7", "R5", "R8", "R6"], "resolve ref-gap parity");
      eq(resolved.documents[0].items.find(x => x.id === "p6").y, 2);
      // Bulk resolve("both") scaling: 1000 conflicts on 2000 parts must finish well inside linear time.
      const N2 = 2000, C = 1000, bb = [], oo = [], tt = [];
      for (let i = 0; i < N2; i++) {
        bb.push({id: "k" + i, kind: "part", ref: "R" + (i + 1), x: i, y: 0, def: "d"});
        oo.push({id: "k" + i, kind: "part", ref: "R" + (i + 1), x: i, y: i < C ? 1 : 0, def: "d"});
        tt.push({id: "k" + i, kind: "part", ref: "R" + (i + 1), x: i, y: i < C ? 2 : 0, def: "d"});
      }
      const bulk = M.merge(mk(bb), mk(oo), mk(tt));
      const pickAll = Object.fromEntries(bulk.conflicts.map(c => [c.id, "both"]));
      const t2 = Date.now(), out = M.resolve(bulk, pickAll), ms = Date.now() - t2;
      const outItems = out.documents[0].items;
      eq(outItems.length, N2 + C);
      eq(new Set(outItems.map(x => x.ref)).size, N2 + C, "every resolved copy gets a distinct ref");
      ok(ms < 2000, "bulk resolve(both) stayed linear (" + ms + " ms)");
      // Container part (keyed sub-array bodies3d) with field-level ref conflict interleaved with "both" conflicts.
      {
        const cBase = [
          {id: "p0", kind: "part", ref: "R1", x: 0, y: 0, def: "d"},
          {id: "p1", kind: "part", ref: "R10", x: 5, y: 0, def: "d", bodies3d: [{id: "b1", file: "a.step"}]},
          {id: "p2", kind: "part", ref: "R19", x: 10, y: 0, def: "d"},
        ];
        const cOurs = [
          {id: "p0", kind: "part", ref: "R1", x: 0, y: 1, def: "d"},
          {id: "p1", kind: "part", ref: "R15", x: 5, y: 0, def: "d", bodies3d: [{id: "b1", file: "a.step"}]},
          {id: "p2", kind: "part", ref: "R19", x: 10, y: 1, def: "d"},
        ];
        const cTheirs = [
          {id: "p0", kind: "part", ref: "R1", x: 0, y: 2, def: "d"},
          {id: "p1", kind: "part", ref: "R20", x: 5, y: 0, def: "d", bodies3d: [{id: "b1", file: "a.step"}]},
          {id: "p2", kind: "part", ref: "R19", x: 10, y: 2, def: "d"},
        ];
        const cr = M.merge(mk(cBase), mk(cOurs), mk(cTheirs));
        const cMap = new Map(cr.conflicts.map(c => [c.path.map(s => typeof s === "object" ? s.id : s).join("."), c.id]));
        const cRes = M.resolve(cr, {
          [cMap.get("documents.d1.items.p0")]: "both",
          [cMap.get("documents.d1.items.p1.ref")]: "theirs",
          [cMap.get("documents.d1.items.p2")]: "both",
        });
        deq(cRes.documents[0].items.map(x => x.ref), ["R1", "R2", "R20", "R19", "R21"],
          "field-level ref conflict on container part updates ref index so subsequent both gets R21");
        // Also verify vacating a ref on a container part makes it available to a later "both".
        const cRes2 = M.resolve(cr, {
          [cMap.get("documents.d1.items.p0")]: "both",
          [cMap.get("documents.d1.items.p1.ref")]: "theirs",
        });
        eq(cRes2.documents[0].items.find(x => x.id === "p1").ref, "R20");
      }
      // Interleaved deletions + "both" conflicts on the same stem must stay subquadratic and match naive oracle.
      {
        const M2 = 2000, ib = [], io = [], it = [];
        for (let i = 0; i < M2; i++) {
          ib.push({id: "x" + i, kind: "part", ref: "R" + (i + 1), x: i, y: 0, def: "d"});
          io.push({id: "x" + i, kind: "part", ref: "R" + (i + 1), x: i, y: 1, def: "d"});
          if (i % 2 === 1) it.push({id: "x" + i, kind: "part", ref: "R" + (i + 1), x: i, y: 2, def: "d"});
        }
        const ir = M.merge(mk(ib), mk(io), mk(it));
        const ichoices = {};
        for (const c of ir.conflicts) ichoices[c.id] = c.status === "deleted-theirs" ? "theirs" : "both";
        const t3 = Date.now(), iout = M.resolve(ir, ichoices), ims = Date.now() - t3;
        const irefs = iout.documents[0].items.map(x => x.ref);
        eq(irefs.length, M2, "1000 deleted + 1000 both -> 2000 parts");
        eq(new Set(irefs).size, M2, "every interleaved resolved ref is unique");
        ok(ims < 2000, "interleaved delete+both stayed subquadratic (" + ims + " ms)");
      }
      // Round 2 regression: collection() ordering with reordered anchors & leading theirs-only runs,
      // plus resolve() reverse-order multi-after flush and non-string keyed path entries.
      {
        const ordBase = [{id: "a", kind: "part", ref: "R1", x: 0, y: 0, def: "d"}, {id: "b", kind: "part", ref: "R2", x: 1, y: 0, def: "d"}];
        const ordOurs = [{id: "a", kind: "part", ref: "R1", x: 1, y: 0, def: "d"}, {id: "b", kind: "part", ref: "R2", x: 1, y: 0, def: "d"}];
        const ordTheirs = [
          {id: "x0", kind: "part", ref: "R3", x: 2, y: 0, def: "d"},
          {id: "x1", kind: "part", ref: "R4", x: 3, y: 0, def: "d"},
          {id: "b", kind: "part", ref: "R2", x: 1, y: 0, def: "d"},
          {id: "y0", kind: "part", ref: "R5", x: 4, y: 0, def: "d"},
          {id: "a", kind: "part", ref: "R1", x: 0, y: 0, def: "d"},
          {id: "z0", kind: "part", ref: "R6", x: 5, y: 0, def: "d"},
        ];
        const or = M.merge(mk(ordBase), mk(ordOurs), mk(ordTheirs));
        deq(or.project.documents[0].items.map(i => i.id), ["a", "z0", "x0", "x1", "b", "y0"],
          "collection() places leading theirs-only run before first kept successor and chains trailing runs");

        // Resolve with crafted numeric-ID entry + repeated same-slot "both" (reverse flush matches splice).
        const synth = {
          project: mk([{id: 1, kind: "part", ref: "R1", x: 0, y: 0, def: "d"}]),
          conflicts: [
            {id: "c1", path: ["documents", {id: "d1"}, "items", {id: 1}], both: true,
              ours: {id: 1, kind: "part", ref: "R1", x: 1, y: 0, def: "d"},
              theirs: {id: 1, kind: "part", ref: "R1", x: 2, y: 0, def: "d"}},
            {id: "c2", path: ["documents", {id: "d1"}, "items", {id: 1}], both: true,
              ours: {id: 1, kind: "part", ref: "R1", x: 1, y: 0, def: "d"},
              theirs: {id: 1, kind: "part", ref: "R1", x: 3, y: 0, def: "d"}},
          ],
        };
        const sres = M.resolve(synth, {c1: "both", c2: "both"}, new Map([["c1", "copy1"], ["c2", "copy2"]]));
        deq(sres.documents[0].items.map(i => [i.id, i.x, i.ref]), [[1, 1, "R1"], ["copy2", 3, "R3"], ["copy1", 2, "R2"]],
          "numeric-id slot resolves in place and repeated same-slot both matches splice(idx+1, 0, after) order");

        // Replacing an entry with an id-less value must evict the old id from byId so a later conflict cannot overwrite the slot.
        const evict = {
          project: mk([{id: "old", kind: "part", ref: "R1", x: 0, y: 0, def: "d"}]),
          conflicts: [
            {id: "e1", path: ["documents", {id: "d1"}, "items", {id: "old"}], ours: {kind: "part", ref: "R1", x: 5, y: 0, def: "d"}, theirs: {id: "old", kind: "part", ref: "R1", x: 6, y: 0, def: "d"}},
            {id: "e2", path: ["documents", {id: "d1"}, "items", {id: "old"}], ours: {id: "old", kind: "part", ref: "R2", x: 9, y: 0, def: "d"}, theirs: {id: "old", kind: "part", ref: "R2", x: 10, y: 0, def: "d"}},
          ],
        };
        const eres = M.resolve(evict, {e1: "ours", e2: "ours"});
        deq(eres.documents[0].items.map(i => [i.id ?? null, i.x]), [[null, 5], ["old", 9]],
          "replacing an item with an id-less value evicts old id from byId");
      }
    }
    const {project: big} = denseBoard(160, {id: null}), [bo, bt] = pair(big), pts = i => i.documents[0].items.filter(x => x.kind === "part");
    pts(bo).slice(0, 200).forEach(p => { p.x += 1; }); pts(bt).slice(200, 400).forEach(p => { p.y += 1; });
    const t1 = Date.now(), br = M.merge(big, bo, bt); deq([br.conflicts.length, br.stats.changes], [0, 400]); ok(Date.now() - t1 < 20000);
  }
  console.log("PASS three-way merge");
}
require("../support/async-suite.cjs")(() => Promise.resolve().then(run));
