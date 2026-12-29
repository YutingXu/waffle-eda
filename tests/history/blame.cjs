"use strict";
// Semantic blame (app/packages/history-diff-merge/blame.js): patch walk, KiCad lineage, Properties control.
const {ok, eq, deq, throws, rejects, load, lcg, denseBoard, saveGlobals} = require("../support/history-test.cjs"); load("model", "parts", "eco", "blame", "import-reports");
const E = globalThis.WaffleBlame.engine;
function hunks(oldText, newText) {
  const a = oldText.split("\n"), b = newText.split("\n"), out = [];
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue; }
    let ni = -1, nj = -1;
    search: for (let sp = 1; sp < 4000; sp++) for (let di = 0; di <= sp; di++) {
      const dj = sp - di;
      if (i + di <= a.length && j + dj <= b.length &&
        (i + di === a.length && j + dj === b.length || a[i + di] !== undefined && a[i + di] === b[j + dj])) { ni = i + di; nj = j + dj; break search; }
    }
    if (ni < 0) { ni = a.length; nj = b.length; }
    const rem = a.slice(i, ni), add = b.slice(j, nj); out.push([rem.length ? i + 1 : i, rem.length, add.length ? j + 1 : j, add.length, rem, add]); i = ni; j = nj;
  }
  return out;
}
function history(versions) {
  const commits = versions.map((_, k) => ({revision: String(k).padStart(40, "0"), author: "A" + k, date: "2026-01-0" + (k % 9 + 1) + "T00:00:00Z",
    subject: "v" + k, oldBlob: k ? "b" + (k - 1) : null, blob: "b" + k, parents: k ? [String(k - 1).padStart(40, "0")] : []})).reverse();
  const patches = new Map(versions.slice(1).map((v, k) => [commits[versions.length - 2 - k].revision, hunks(versions[k], v)]));
  const w = new E.Walk(commits, versions.at(-1)); while (!w.done) { const c = commits[w.next]; w.step(c.oldBlob ? patches.get(c.revision) : null); }
  return {w, commits, subject: i => commits[i].subject};
}
async function liveKiCadHistory() {
  const src = "Board.kicad_pcb", part = {id: "part", kind: "part", ref: "R5", value: "10k", pinNets: {1: "GND"}};
  const copy = {...part, id: "copy", ref: "R1", kicadSourceId: "original-part"}, track = {id: "track", kind: "track", net: "GND", width: .25};
  const board = {id: "pcb", kind: "pcb", items: [part, copy, track]}, oth = {id: "other", kind: "pcb", items: [{...part, id: "other-part"}]};
  const sheet = {id: "current-sheet", kind: "schematic", items: []}, project = {documents: [board, oth, sheet], library: []};
  const row = (id, sid) => ({type: "item", id, values: {kicadSourceId: sid}});
  const rows = [row(part.id, "original-part"), row(track.id, "original-track"), row("other-part", "original-part")];
  const files = [{name: src, documents: [board.id]}, {name: "Other.kicad_pcb", documents: [oth.id]}];
  const rev = (value, width) => ({documents: [{id: "revision", kind: "pcb", items: [
    {...part, id: "old-part", value, kicadSourceId: "original-part"}, {...track, id: "old-track", width, kicadSourceId: "original-track"}]}], library: []});
  const revisions = {a: rev("22k", .2), b: rev("10k", .25)}; let reads = 0, session = {};
  const host = {project: () => project, doc: () => sheet, fileSession: () => session, on() {}, registerAction() {}, edit: fn => fn()}; WaffleImportReports.attach(host);
  const remember = (fields = rows, inputs = files) =>
    WaffleImportReports.remember(session, {report: {translator: "kicad"}, provenance: {files: inputs, fields}}, [board.id, oth.id], inputs.map(f => f.name));
  const open = (fields, inputs) => { session = {}; session.imported = {id: remember(fields, inputs).scopeId}; };
  const reader = {
    async page(_s, _l, visit) {
      reads++; await visit({revision: "b", parents: ["a"], subject: "Edit design"}, "a", "b");
      await visit({revision: "a", parents: [], subject: "First design"}, null, "a"); return {checked: 2, head: "b"};
    }, async project(id) { return revisions[id]; }
  };
  globalThis.WaffleHost = {historyPath: src};
  const hist = (item, doc = board) => WaffleBlame.sourceHistory(reader, host, {docId: doc.id, item}, true);
  const unresolved = async (item, doc) => { const b = reads; await rejects(hist(item, doc), /no unique source identifier/); eq(reads, b); };
  try {
    open(); const saved = JSON.stringify(project);
    for (const [it, field, b, a] of [[part, "Value", "22k", "10k"], [track, "Width", "0.2", "0.25"]]) {
      const r = await hist(it); deq([r.working, r.entries.map(e => e.commit.subject), r.entries[0].fields], [[], ["Edit design", "First design"], [{field, before: b, after: a}]]);
    }
    eq(JSON.stringify(project), saved); await unresolved(copy); await unresolved(oth.items[0], oth); await unresolved({...part, id: "missing"});
    remember([row(copy.id, "original-part")]); await unresolved(copy); WaffleImportReports.discard(session.imported.id); await unresolved(part); await unresolved(copy);
    open([...rows, row(copy.id, "original-part")]); await unresolved(part); open([...rows, rows[0]]); await unresolved(part);
    open(rows, [...files, {...files[0]}]); await unresolved(part);
    session = {}; delete copy.kicadSourceId; part.kicadSourceId = "original-part"; deq((await hist(part)).entries.map(e => e.status), ["modified", "added"]);
    deq((await WaffleBlame.sourceHistory(reader, host, {net: "GND"}, true)).entries.map(e => e.objects.length), [2, 2]); revisions.b.documents[0].items[0].pinNets = {1: "VCC"};
    deq((await WaffleBlame.sourceHistory(reader, host, {net: "GND"}, true)).entries[0].objects.map(r => r.label), ["R5 left", "track"]);
  } finally { delete globalThis.WaffleHost; }
}
function run() {
  const mk = (sfx, x) => ({library: [{id: "lib" + sfx, name: "Connector", footprint: {name: "USB"}}],
    documents: [{id: "board" + sfx, kind: "pcb", items: [{id: "local" + sfx, kicadSourceId: "abcd1234", kind: "part", def: "lib" + sfx, link: "l" + sfx, ref: "J1", pinNets: {1: "USB"}, x}]}]});
  const a = mk("A", 12), b = mk("B", 12), tgt = {item: a.documents[0].items[0]}, get = (p, t = tgt) => E.sourceValue(p, t, true, "pcb");
  deq([E.fields(get(a), get(b)), [...get(a, {net: "USB"})]], [[], [...get(b, {net: "USB"})]]);
  b.documents[0].items[0].x = 15; deq(E.fields(get(a), get(b)), [{field: "X", before: "12", after: "15"}]);
  for (const mut of [() => b.documents[0].items.push({...b.documents[0].items[0], id: "other"}), () => { b.documents[0].items.pop(); delete b.documents[0].items[0].kicadSourceId; }]) {
    mut(); throws(() => get(b), /ambiguous/); throws(() => get(b, {net: "USB"}), /ambiguous/);
  }
  const S = WaffleECO.serialize, p = WaffleParts.example(), pcb = p.documents.find(d => d.kind === "pcb");
  const parts = pcb.items.filter(i => i.kind === "part"), track = pcb.items.find(i => i.kind === "track" && i.net), key = i => E.itemKey(pcb.id, i.id);
  const v = [S(p)];
  for (const fn of [() => { parts[0].x += 1; }, () => { parts[1].value = "47k"; }, () => pcb.items.push({id: "new-via", kind: "via", x: 1, y: 2, diameter: .6, drill: .3, layer: "Multi"}),
    () => { pcb.name = "Main board"; }, () => { track.width = .4; }]) { fn(); v.push(S(p)); }
  const {w, subject} = history(v); ok(w.done);
  deq([subject(w.last(key(parts[0])).i), subject(w.last(key(parts[1])).i), subject(w.last(key(track)).i), subject(w.last(E.itemKey(pcb.id, "new-via")).i),
    w.last(E.itemKey(pcb.id, "new-via")).status, w.last(key(parts[2])).status, w.last(key(pcb.items.at(-2))).status, subject(w.last("documents/" + pcb.id).i)],
    ["v1", "v2", "v5", "v3", "added", "created", "created", "v4"]);
  const h = E.history(w, {key: key(parts[1])}), origVal = WaffleParts.example().documents[1].items.find(i => i.id === parts[1].id).value;
  deq([h[0].status, h[0].fields, h.at(-1).status], ["modified", [{field: "Value", before: origVal, after: "47k"}], "created"]);
  const onNet = i => E.netsOf(i).has(track.net);
  deq(E.history(w, {net: track.net}).map(e => e.commit.subject), ["v5", onNet(parts[1]) && "v2", onNet(parts[0]) && "v1"].filter(Boolean));
  const qt = Waffle.project("Tags", WaffleParts.catalogue), sh = qt.documents.find(d => d.kind === "schematic");
  sh.items.push({id: "os", kind: "offsheet", x: 0, y: 0, text: "CLK"}, {id: "pw", kind: "power", x: 5, y: 0, text: "CLK"});
  const tv = [S(qt)]; sh.items[0].x += 2.54; tv.push(S(qt)); sh.items[1].y += 2.54; tv.push(S(qt)); deq(E.history(history(tv).w, {net: "CLK"}).map(e => e.commit.subject), ["v2", "v1"]);
  const q1 = WaffleParts.example(), b1 = q1.documents[1], t1 = S(q1), lines = t1.split("\n"), at = lines.findIndex(l => l.includes('"id":"' + b1.items[0].id + '"'));
  const obj = JSON.parse(lines[at].trim().replace(/,$/, ""));
  lines[at] = lines[at].replace(/\{.*\}/, "{" + Object.keys(obj).reverse().map(k => JSON.stringify(k) + ":" + JSON.stringify(obj[k])).join(",") + "}");
  const r1 = history([t1, lines.join("\n")]), k0 = E.itemKey(b1.id, b1.items[0].id);
  ok(r1.w.records.has(k0) && E.history(r1.w, {key: k0}).filter(e => e.status === "modified").length === 0 && r1.w.last(k0).status === "created");
  const q2 = WaffleParts.example(), b2 = q2.documents[1], m0 = JSON.stringify(q2); b2.items[0].x += 2; const r2 = history([m0, JSON.stringify(q2)]);
  deq([r2.w.last(E.itemKey(b2.id, b2.items[0].id)).status, r2.w.last(E.itemKey(b2.id, b2.items[1].id)).status], ["modified", "created"]);
  const sort = o => Array.isArray(o) ? o.map(sort) : o && typeof o === "object" ? Object.fromEntries(Object.keys(o).sort().map(k => [k, sort(o[k])])) : o;
  const pretty = x => JSON.stringify(sort(x), null, 2) + "\n", q3 = WaffleParts.example(), b3 = q3.documents[1], p0 = pretty(q3), y3 = b3.items[3].y; b3.items[3].y += 1;
  const r3 = history([p0, pretty(q3)]);
  deq([r3.w.last(E.itemKey(b3.id, b3.items[3].id)).status, E.history(r3.w, {key: E.itemKey(b3.id, b3.items[3].id)})[0].fields, r3.w.last(E.itemKey(b3.id, b3.items[2].id)).status],
    ["modified", [{field: "Y", before: String(y3), after: String(y3 + 1)}], "created"]);
  for (const space of [2, 4, "\t"]) {
    const lay = x => JSON.stringify(x, null, space) + "\n", q = {documents: [{id: "d", items: [{id: "p", kind: "part"}]}]}, sA = lay(q);
    q.documents[0].items[0].value = "47k"; const sB = lay(q); q.documents.push({id: "sheet", items: [{id: "new-part", kind: "part", value: "1u"}]});
    const rs = history([sA, sB, lay(q)]), edit = E.history(rs.w, {key: E.itemKey("d", "p")})[0];
    deq([rs.w.last(E.itemKey("sheet", "new-part")).status, edit.status, edit.fields], ["added", "modified", [{field: "Value", before: "—", after: "47k"}]]);
  }
  const {project: big, d} = denseBoard(160), bp = d.items.filter(i => i.kind === "part"), rnd = lcg(7), commits = [], patches = new Map(); let text = S(big);
  for (let k = 1; k < 200; k++) {
    const moved = Array.from({length: [1, 2, 3, 5, 40][rnd(5)]}, () => { const pt = bp[rnd(bp.length)]; pt.x = +(pt.x + .1).toFixed(3); return pt; });
    const next = text.split("\n"), hk = [];
    for (const pt of [...new Set(moved)]) {
      const idx = next.findIndex(l => l.includes('"id":"' + pt.id + '"')), upd = next[idx].replace(/"x":[-0-9.e]+/, '"x":' + pt.x);
      hk.push([idx + 1, 1, idx + 1, 1, [next[idx]], [upd]]); next[idx] = upd;
    }
    hk.sort((x, y) => x[2] - y[2]); text = next.join("\n");
    commits.unshift({revision: String(k).padStart(40, "0"), oldBlob: "b" + (k - 1), blob: "b" + k, subject: "c" + k, author: "P", date: "2026-01-01T00:00:00Z"});
    patches.set(commits[0].revision, hk);
  }
  commits.push({revision: "0".repeat(40), oldBlob: null, blob: "b0", subject: "c0"});
  const t2 = Date.now(), w2 = new E.Walk(commits, text); while (!w2.done) { const c = commits[w2.next]; w2.step(c.oldBlob ? patches.get(c.revision) : null); }
  ok(Date.now() - t2 < 3000); const one = bp.find(x => w2.records.has(E.itemKey(d.id, x.id)));
  ok(E.history(w2, {key: E.itemKey(d.id, one.id)}).every(e => e.status !== "modified" || e.fields.some(f => f.field === "X")));
}
async function inspectorControl() {
  const restore = saveGlobals(["WaffleHost", "WaffleNavCommon", "WaffleUI"]);
  const node = (tag, cls) => ({tag, className: cls || "", hidden: false, dataset: {}, attrs: {}, kids: [], textContent: "", isConnected: true,
    append(...k) { this.kids.push(...k); }, setAttribute(k, v) { this.attrs[k] = v; }, remove() { this.isConnected = false; },
    get text() { return this.textContent + this.kids.map(k => k.text ?? "").join(""); }});
  globalThis.WaffleNavCommon = {el: (tag, text, cls) => Object.assign(node(tag, cls), text != null ? {textContent: text} : {}), icon: name => ({tag: "svg", icon: name, text: ""})};
  globalThis.WaffleUI = {nativeButton: (_t, _a, cls, _ti, o) => Object.assign(node("button", "ui-button " + cls), {dataset: {variant: o.variant, size: o.size}})};
  const panel = {kids: [], querySelector: () => null, append(n) { this.kids.push(n); }}, host = {doc: () => ({id: "board"})}, item = {id: "r1", kind: "part", ref: "R1"}; let asked = 0;
  try {
    for (const [gen, commits, shown] of [[1, [{revision: "a"}], true], [2, [], false]]) {
      globalThis.WaffleHost = {historyPath: "Board.PrjPcb", projectGeneration: gen, historyQuery: async op => { asked++; eq(op, "sourceLog"); return {commits}; }};
      panel.kids = []; WaffleBlame.inspector(panel, host, item); const line = panel.kids[0]; ok(line?.hidden);
      await new Promise(r => setTimeout(r, 0)); eq(line.isConnected && !line.hidden, shown);
      const btn = line.kids[0]; deq([btn.dataset.variant, btn.dataset.size, btn.text], ["quiet", "sm", "Show history"]);
      ok(/\bui-button\b/.test(btn.className) && btn.kids.some(k => k.icon === "history"));
      const before = asked; panel.kids = []; WaffleBlame.inspector(panel, host, item);
      deq([asked, panel.kids.length], [before, shown ? 1 : 0]); if (shown) eq(panel.kids[0].hidden, false);
    }
    const now = Date.now; let commits = [], fail = false, clock = now(); Date.now = () => clock;
    globalThis.WaffleHost = {historyPath: "Board.PrjPcb", projectGeneration: 3, historyQuery: async () => { asked++; if (fail) throw Error("git busy"); return {commits}; }};
    const select = async () => { panel.kids = []; WaffleBlame.inspector(panel, host, item); await new Promise(r => setTimeout(r, 0)); return !!panel.kids[0]?.isConnected && !panel.kids[0].hidden; };
    try {
      eq(await select(), false); commits = [{revision: "b"}]; let b = asked; eq(await select(), false); eq(asked, b); clock += 16000; eq(await select(), true);
      globalThis.WaffleHost = {...globalThis.WaffleHost, projectGeneration: 4}; fail = true; eq(await select(), false); fail = false; b = asked; eq(await select(), true); eq(asked, b + 1);
    } finally { Date.now = now; }
    console.log("PASS semantic blame");
  } finally { restore(); }
}
require("../support/async-suite.cjs")(() => Promise.resolve().then(run).then(liveKiCadHistory).then(inspectorControl));
