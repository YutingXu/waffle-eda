"use strict";
// Ownership boundary between WaffleJournal (journal.js) and WaffleUndoStore (undo-store.js).
const fs = require("node:fs"), path = require("node:path"), {scan} = require("../support/app-scripts.cjs");
const {ok, deq, throws, load, appFile} = require("../support/history-test.cjs"); load("undo-store");
const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, root = path.join(__dirname, "../.."), read = f => String(fs.readFileSync(f, "utf8"));
const own = new Set(["create", "use", "currentInstance", "stats"]), MIRROR = ["documentIndex", "itemPositions"], APIS = {WaffleUndoStore: U, WaffleJournal: J};
deq([Object.keys(U).filter(k => k in J && !own.has(k)), Object.keys(U.stats()).filter(k => k in J.stats()), J.changedSides], [[], [], undefined]);
const ALLOW_UNDO = new Set([
  "app/kernel/transactions/undo-store.js", "app/lazy.js", "app/packages/calculations/numeric-fields.js", "app/packages/collab-ui/collab-presence.js",
  "app/packages/history-diff-merge/git-picker.js", "app/packages/history-diff-merge/history-panel.js", "app/packages/history-diff-merge/history-session.js",
  "app/packages/history-diff-merge/history-view.js", "app/packages/history-diff-merge/visual-history-commands.js", "app/packages/history-diff-merge/visual-history.js",
  "app/shell/canvas-host/canvas-input.js", "app/shell/navigation/doc-tabs.js", "app/shell/project-io-staging/folder-project-ui.js",
  "app/shell/project-io-staging/links-desktop.js", "app/shell/workbench/editor-demand.js", "app/shell/workbench/editor.js",
  "native/tests/macos-harness/component-undo.js", "native/tests/macos-harness/memory-probes.js"
]);
const access = t => t?.t === "p" && (t.v === "." || t.v === "?.");
function unknown(source) {
  const tokens = scan(source), v = i => tokens[i]?.v, bad = [], scopes = [new Map()], declDepth = [], exprScopes = []; let reads = 0, pending = null;
  const lookup = name => Object.hasOwn(APIS, name) ? name : scopes.findLast(s => s.has(name))?.get(name) ?? null;
  const assign = (name, val, decl) => { ((!decl && scopes.findLast(m => m.has(name))) || scopes.at(-1)).set(name, val); };
  const rhsKind = start => {
    let i = start; if (v(i) === "(" && v(i + 1) === ")" && v(i + 2) === "=>") i += 3; while (v(i) === "(") i++;
    for (let k = i; k < tokens.length && ![";", ",", ")", "}", "\n"].includes(v(k)); k++) {
      if (v(k) === "&&") { i = k + 1; while (v(i) === "(") i++; } else if (["=", "||=", "??=", "=>", "{"].includes(v(k))) break;
    }
    while (v(i) === "globalThis" || v(i) === "G" || v(i) === ".") i++;
    if (tokens[i]?.t !== "id" || (tokens[i + 1] && ![";", ",", ")", "}"].includes(v(i + 1)))) return "other";
    const kind = lookup(v(i)); return kind && Object.hasOwn(APIS, kind) ? kind : "other";
  };
  const check = (i, api, of) => {
    if (!access(tokens[i]) || tokens[i + 1]?.t !== "id") return; reads++; const m = v(i + 1);
    if (!(m in api)) bad.push({line: tokens[i].line, name: of + "." + m});
    else if (m === "stats") { let k = i + 2; if (v(k) === "?.") k++; if (v(k) === "(" && v(k + 1) === ")") check(k + 2, api.stats(), of + ".stats()"); }
  };
  const collectParams = open => {
    const names = []; let d = 0;
    for (let k = open; k < tokens.length; k++) {
      if (v(k) === "(") d++; else if (v(k) === ")") { if (--d === 0) return {names, close: k}; }
      else if (tokens[k].t === "id" && v(k - 1) !== "." && v(k + 1) !== ":") names.push(v(k));
    } return null;
  };
  const inDecl = () => declDepth.length > 0 && declDepth.at(-1) === scopes.length;
  const popExpr = cmp => { while (exprScopes.length && cmp(exprScopes.at(-1), scopes.length)) { scopes.pop(); exprScopes.pop(); } };
  const pushParams = (names, body) => { if (v(body) === "{") pending = {names, bodyAt: body}; else { scopes.push(new Map(names.map(n => [n, "other"]))); exprScopes.push(scopes.length); } };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.t === "p") {
      if (t.v === "{") { const m = new Map(); if (pending?.bodyAt === i) { for (const n of pending.names) m.set(n, "other"); pending = null; } scopes.push(m); }
      else if (t.v === "}") { popExpr((a, b) => a >= b); if (scopes.length > 1) scopes.pop(); if (declDepth.length && declDepth.at(-1) > scopes.length) declDepth.pop(); }
      else if (t.v === ";") { if (inDecl()) declDepth.pop(); popExpr((a, b) => a === b); }
      else if (t.v === "," || t.v === ")") popExpr((a, b) => a === b);
      else if (t.v === "(") { const p = collectParams(i); if (p && v(p.close + 1) === "=>") pushParams(p.names, p.close + 2); }
      continue;
    }
    if (t.t !== "id") continue;
    if (t.v === "const" || t.v === "let" || t.v === "var") { declDepth.push(scopes.length); continue; }
    if (t.v === "function") {
      const k = i + 1 + (tokens[i + 1]?.t === "id"), p = v(k) === "(" && collectParams(k);
      if (p && v(p.close + 1) === "{") pending = {names: p.names, bodyAt: p.close + 1}; continue;
    }
    if (v(i + 1) === "=>") { pushParams([t.v], i + 2); continue; }
    if (inDecl() && ["{", "[", ",", ":"].includes(v(i - 1)) && v(i + 1) !== ":" && ["}", "]", ",", "="].includes(v(i + 1)) &&
      (v(i + 1) !== "=" || v(i - 1) === "{" || v(i - 1) === "[")) scopes.at(-1).set(t.v, "other");
    if (["=", "||=", "??="].includes(v(i + 1)) && v(i - 1) !== ".") { assign(t.v, rhsKind(i + 2), inDecl()); continue; }
    const direct = Object.hasOwn(APIS, t.v), of = direct ? t.v : !access(tokens[i - 1]) && v(i + 1) !== ":" ? lookup(t.v) : null;
    if (!of || !Object.hasOwn(APIS, of)) continue;
    if (of === "WaffleUndoStore" && !access(tokens[i + 1]) && !(v(i + 1) === "(" && v(i + 2) === ")")) {
      let prev = i - 1; while (prev >= 0 && (v(prev) === "." || v(prev) === "globalThis" || v(prev) === "G")) prev--;
      if (v(prev) === ":" && v(prev - 1) === "journal") bad.push({line: t.line, name: "journal:WaffleUndoStore"});
      else if ((v(prev) === "||" || v(prev) === "??") && /(?:store|journal)$/i.test(v(prev - 1) || "")) bad.push({line: t.line, name: v(prev - 1) + " " + v(prev) + " WaffleUndoStore"});
      else if (direct && v(prev) === "," && (v(i + 1) === "," || v(i + 1) === ")")) bad.push({line: t.line, name: "arg:WaffleUndoStore"});
    }
    check(v(i + 1) === "(" && v(i + 2) === ")" ? i + 3 : i + 1, APIS[of], of);
    let open = i - 1; while (["globalThis", "G", ".", "=", "||=", "??="].includes(v(open)) || tokens[open]?.t === "id" && /=$/.test(v(open + 1))) open--;
    if (v(open) === "(" && v(i + 1) === ")" && !(tokens[open - 1]?.t === "id" && !/^(?:return|await|typeof)$/.test(v(open - 1)))) check(i + 2, APIS[of], of);
  }
  return {bad, reads};
}
deq(unknown(`G.WaffleUndoStore?.record?.(p); const U = globalThis.WaffleUndoStore; U.mark(p); U?.changed(d);
  const J = () => G.WaffleJournal; J().stats().bytes; J().changed(d); WaffleJournal.stats().missed;
  let S; (S ||= globalThis.WaffleUndoStore)?.touch(p); f(S)?.sync; function other() { const U = uniforms; return U.uLight; }
  function arrow({U}) { return U.uLight; } const badJ = () => U; badJ()?.recordedChanges(d);
  const a = env.store || G.WaffleUndoStore; const b = (journal ?? globalThis.WaffleUndoStore);
  const c = {journal: globalThis.WaffleUndoStore}; defer(defs, globalThis.WaffleUndoStore, stage);`).bad.map(b => b.name),
  ["WaffleUndoStore.record", "WaffleUndoStore.changed", "WaffleJournal.stats().bytes", "WaffleUndoStore.touch",
    "WaffleUndoStore.recordedChanges", "store || WaffleUndoStore", "journal ?? WaffleUndoStore", "journal:WaffleUndoStore", "arg:WaffleUndoStore"]);
let reads = 0; const wrong = [];
const walk = dir => fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(e =>
  e.isDirectory() ? (e.name === "node_modules" ? [] : walk(dir + "/" + e.name)) : /\.c?js$/.test(e.name) ? [dir + "/" + e.name] : []);
for (const file of ["app", "mcp", "native"].flatMap(walk)) {
  const src = read(path.join(root, file)); if (!/WaffleUndoStore|WaffleJournal/.test(src) || /(?:^|-)source\.js$/.test(file)) continue;
  if (/\bWaffleUndoStore\b/.test(src) && !ALLOW_UNDO.has(file)) wrong.push(file + ": unexpected WaffleUndoStore");
  const found = unknown(src), worker = /-worker\.js$/.test(file); reads += found.reads;
  wrong.push(...found.bad.filter(b => !(worker && MIRROR.some(k => b.name === "WaffleJournal." + k))).map(b => file + ":" + b.line + " " + b.name));
}
deq(wrong, []); ok(reads > 200);
const p1 = {name: "One", library: [], documents: []}, p2 = {name: "Two", library: [], documents: []}, a = U.create(), b = U.create();
U.use(a); J.record(p1); U.use(b); J.record(p2); ok(J.root() === p2 && J.currentInstance() === b.journal); U.use(a); ok(J.root() === p1 && J.currentInstance() === a.journal);
a.dispose(); ok(J.root() === null && J.currentInstance() === U.currentInstance().journal && a.journal.root() === null); b.dispose();
{
  const kept = globalThis.WaffleJournal, file = require.resolve(appFile("journal.js")); delete require.cache[file]; globalThis.WaffleJournal = undefined; require(file);
  const early = globalThis.WaffleJournal, doc = {id: "d", kind: "pcb", items: []}, p = {name: "Early", library: [], documents: [doc]};
  globalThis.WaffleJournal = kept; WaffleKernelHost.provide("journal", kept);
  early.sync(p); early.touch(p); early.record(p, {doc, items: []}); early.recordLater(p, {doc, items: []}); early.wrote({doc, fields: ["name"]});
  deq([early.peerPatch(p, () => 42), early.root(), early.documentVersions(doc, p), early.recordedChanges(doc, 0).ids, early.unrecorded(), early.stats().full], [42, null, null, null, false, 0]);
}
const fixed = globalThis.WaffleFixedJournal, names = {...a.journal, documentIndex: () => 0, itemPositions: () => 0};
throws(() => fixed({root: () => p1, recordedChange: () => null}), /no recordedChange/);
for (const k of read(appFile("fixed-journal.js")).match(/new Set\(\[([^\]]*)/)[1].match(/\w+(?=")/g)) ok(k in names, k);
const mirror = fixed({root: () => p1}); ok(globalThis.WaffleJournal === J && mirror.root() === p1 && mirror.changed === undefined);

// WaffleJournal.changedIds() (journal-diff.js): same-length swap, in-place .id rename, own-property undefined,
// falsy metadata arrays, in-place table cell mutations, document-mode deletion, and asymmetric pcbDrawing.
{
  ok(globalThis.WaffleJournalDiff, "journal-diff.js is loaded with WaffleJournal");
  const makeProj = () => ({
    name: "ChangedIds", library: [],
    documents: [
      {id: "doc-sch", kind: "schematic", name: "Sheet", items: [{id: "w0", kind: "wire", points: [[0, 0], [10, 0]]}]},
      {id: "doc-pcb", kind: "pcb", name: "Board", items: [
        {id: "t0", kind: "track", layer: "Top", width: .25, points: [[0, 0], [5, 0]]},
        {id: "v1", kind: "via", x: 5, y: 0, diameter: .6}
      ]}
    ]
  });
  // Same-length swap: remove "t0" and push brand-new "t-swap" (items.length unchanged).
  U.reset();
  const p = makeProj(), board = p.documents[1], startPos = U.mark(p).pos;
  board.items.splice(board.items.findIndex(i => i.id === "t0"), 1);
  board.items.push({id: "t-swap", kind: "via", x: 1, y: 2, diameter: .6});
  deq(J.changedIds(startPos, ["t-swap"]), ["t-swap"], "same-length swap detects newly added id in onlyIds");
  deq(J.changedIds(startPos, ["t0"]), ["t0"], "same-length swap detects removed id in onlyIds");
  deq(J.changedIds(startPos, ["v1"]), [], "unchanged item is not reported by onlyIds");

  // In-place .id rename (shadow before record and committed log record after record).
  U.reset();
  const p2 = makeProj(), board2 = p2.documents[1], pos2 = U.mark(p2).pos, v1 = board2.items.find(i => i.id === "v1");
  v1.id = "v1-renamed";
  const allRenamed = new Set(J.changedIds(pos2));
  ok(allRenamed.has("v1") && allRenamed.has("v1-renamed"), "in-place .id rename reports both old shadow id and new live id");
  deq(J.changedIds(pos2, ["v1"]), ["v1"], "onlyIds catches old shadow id after in-place .id rename");
  deq(J.changedIds(pos2, ["v1-renamed"]), ["v1-renamed"], "onlyIds catches new live id after in-place .id rename");
  J.record(p2, {doc: board2, items: [v1]});
  deq(J.changedIds(pos2, ["v1"]), ["v1"], "committed log entry retains old shadow id for changedIds(onlyIds)");
  deq(J.changedIds(pos2, ["v1-renamed"]), ["v1-renamed"], "committed log entry reports new live id for changedIds(onlyIds)");

  // Own-property `doc.pcbDrawing = undefined` mutation is detected by sameDocMeta in changedIds().
  U.reset();
  const p3 = makeProj(), board3 = p3.documents[1];
  board3.pcbDrawing = {annotations: {note: "authored"}};
  const pos3 = U.mark(p3).pos;
  board3.pcbDrawing = undefined;
  ok(Object.hasOwn(board3, "pcbDrawing"), "pcbDrawing remains an own property set to undefined");
  ok(J.changedIds(pos3).includes(board3.id), "changedIds() detects doc.pcbDrawing = undefined own-property mutation");
  deq(J.changedIds(pos3, [board3.id]), [board3.id], "changedIds(onlyIds) detects doc.pcbDrawing = undefined");

  // Falsy metadata array elements (e.g. doc.origin = [0, 0]) do not falsely flag an untouched PCB.
  U.reset();
  const p4 = makeProj(), sch4 = p4.documents[0], board4 = p4.documents[1];
  board4.origin = [0, 0];
  const pos4 = U.mark(p4).pos;
  sch4.items[0].points[0] = [9, 9];
  const ch4 = J.changedIds(pos4);
  ok(ch4.includes(sch4.items[0].id) && !ch4.includes(board4.id), "untouched PCB with origin: [0, 0] is NOT reported");
  deq(J.changedIds(pos4, [board4.id]), []);
  deq(J.changedIds(pos4, {documents: [board4.id]}), []);

  // In-place table cell mutation before sync() is detected by changedIds() (never bypassed by liveTables cache).
  U.reset();
  const p5 = makeProj(), sch5 = p5.documents[0];
  const tbl = {id: "tbl1", kind: "textframe", x: 0, y: 0, width: 20, height: 10, widget: {type: "table", state: {tableVersion: 1, cells: [{row: 0, col: 0, text: "before"}]}}};
  sch5.items.push(tbl);
  const pos5 = U.mark(p5).pos;
  tbl.widget.state.cells[0].text = "mutated";
  deq(J.changedIds(pos5), ["tbl1"]);
  deq(J.changedIds(pos5, ["tbl1"]), ["tbl1"]);
  deq(J.changedIds(pos5, {documents: id => id === sch5.id}), [sch5.id]);

  // Document-mode changedIds({documents}) catches item deletion inside a blocked doc without scanning unlocked docs.
  U.reset();
  const p5b = makeProj(), sch5b = p5b.documents[0], board5b = p5b.documents[1], pos5b = U.mark(p5b).pos;
  board5b.items = board5b.items.filter(i => i.id !== "v1");
  deq(J.changedIds(pos5b, {documents: id => id === board5b.id}), [board5b.id]);
  deq(J.changedIds(pos5b, {documents: id => id === sch5b.id}), []);

  // Asymmetric samePcbDraw: doc.pcbDrawing = null -> {} and null -> delete (before and after sync).
  U.reset();
  const p6 = makeProj(), board6 = p6.documents[1];
  board6.pcbDrawing = null;
  const pos6 = U.mark(p6).pos;
  board6.pcbDrawing = {};
  ok(J.changedIds(pos6).includes(board6.id));
  deq(J.changedIds(pos6, [board6.id]), [board6.id]);
  J.record(p6);
  ok(J.changedIds(pos6).includes(board6.id));
  deq(J.changedIds(pos6, {documents: [board6.id]}), [board6.id]);
  board6.pcbDrawing = null; J.record(p6);
  const pos6Del = U.mark(p6).pos;
  delete board6.pcbDrawing;
  ok(J.changedIds(pos6Del).includes(board6.id));
  deq(J.changedIds(pos6Del, {documents: [board6.id]}), [board6.id]);
  J.record(p6);
  ok(J.changedIds(pos6Del).includes(board6.id));
  deq(J.changedIds(pos6Del, {documents: [board6.id]}), [board6.id]);
  U.reset();
}
console.log("PASS journal and undo steps: " + reads + " reads");
