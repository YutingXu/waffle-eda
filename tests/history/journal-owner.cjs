"use strict";
// Who answers what: the change journal (WaffleJournal, app/kernel/journal/journal.js) and the undo steps kept from it
// (WaffleUndoStore, app/kernel/transactions/undo-store.js).
//  - the two share no name but the ones each needs of its own (create, use, currentInstance, stats);
//  - only the few files that own undo steps, history or authored-edit hooks may name WaffleUndoStore at all;
//  - every member that app, MCP and native scripts read of either is there, also behind ?., where a wrong name would
//    be a silent undefined. Aliases are followed within their own lexical scope (function/block), including transitive
//    arrow aliases such as `const journal = () => UNDO`, and passing WaffleUndoStore where a journal is expected fails;
//  - the journal in front is always the one of the undo instance in front;
//  - a fixed journal (a worker's, an export's) has only names a journal has, and does not take an open project's place.
// Run: node tests/history/journal-owner.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {scan} = require("../support/app-scripts.cjs"), {appFile} = require("../support/app-source-paths.cjs");
require(appFile("undo-store.js"));
const U = globalThis.WaffleUndoStore, J = globalThis.WaffleJournal, root = path.join(__dirname, "../.."), read = f => String(fs.readFileSync(f, "utf8"));

const own = new Set(["create", "use", "currentInstance", "stats"]);
assert.deepEqual(Object.keys(U).filter(k => k in J && !own.has(k)), []);
assert.deepEqual(Object.keys(U.stats()).filter(k => k in J.stats()), []);
assert.equal(J.changedSides, undefined, "changedSides was removed (no reader)");

// The only files in app, mcp and native allowed to name WaffleUndoStore (undo steps, history, authored-edit hooks, lazy loader).
const ALLOW_UNDO = new Set([
  "app/kernel/transactions/undo-store.js",
  "app/lazy.js",
  "app/packages/calculations/numeric-fields.js",
  "app/packages/collab-ui/collab-presence.js",
  "app/packages/history-diff-merge/git-picker.js",
  "app/packages/history-diff-merge/history-panel.js",
  "app/packages/history-diff-merge/history-session.js",
  "app/packages/history-diff-merge/history-view.js",
  "app/packages/history-diff-merge/visual-history-commands.js",
  "app/packages/history-diff-merge/visual-history.js",
  "app/shell/canvas-host/canvas-input.js",
  "app/shell/navigation/doc-tabs.js",
  "app/shell/project-io-staging/folder-project-ui.js",
  "app/shell/project-io-staging/links-desktop.js",
  "app/shell/workbench/editor-demand.js",
  "app/shell/workbench/editor.js",
  "native/tests/macos-harness/component-undo.js",
  "native/tests/macos-harness/memory-probes.js"
]);

// (A worker's mirror of a design has two names more, for the scripts of that worker.)
const MIRROR = ["documentIndex", "itemPositions"];
const APIS = {WaffleUndoStore: U, WaffleJournal: J}, access = t => t?.t === "p" && (t.v === "." || t.v === "?.");

// [{line, name}] of wrong member reads or undo-store-as-journal handoffs, and how many reads were checked.
function unknown(source) {
  const tokens = scan(source), v = i => tokens[i]?.v, bad = [];
  let reads = 0;
  const scopes = [new Map()];
  // pendingParams: parameter names collected from `function f(...)` or `(...) =>` to shadow in the next scope.
  let pendingParams = null;
  const lookup = name => {
    if (Object.hasOwn(APIS, name)) return name;
    for (let s = scopes.length - 1; s >= 0; s--) if (scopes[s].has(name)) return scopes[s].get(name);
    return null;
  };
  const setHere = (name, val) => scopes[scopes.length - 1].set(name, val);
  const assign = (name, val, declared) => {
    if (declared) { setHere(name, val); return; }
    for (let s = scopes.length - 1; s >= 0; s--) if (scopes[s].has(name)) { scopes[s].set(name, val); return; }
    setHere(name, val);
  };
  // Resolve the RHS of an assignment when nothing is read of it: skips globalThis/G, parens, () =>, and `X && ...`.
  const rhsKind = start => {
    let i = start;
    if (v(i) === "(" && v(i + 1) === ")" && v(i + 2) === "=>") i += 3;
    while (v(i) === "(") i++;
    // Handle `UNDO && globalThis.WaffleJournal` (take the right operand of `&&`).
    let last = -1, k = i;
    while (k < tokens.length && ![";", ",", ")", "}", "\n"].includes(v(k))) {
      if (v(k) === "&&") { i = k + 1; while (v(i) === "(") i++; }
      else if (["=", "||=", "??=", "=>", "{"].includes(v(k))) break;
      k++;
    }
    while (v(i) === "globalThis" || v(i) === "G" || v(i) === ".") i++;
    if (tokens[i]?.t !== "id") return "other";
    last = i;
    if (tokens[last + 1] && ![";", ",", ")", "}"].includes(v(last + 1))) return "other";
    const kind = lookup(v(last));
    return kind && Object.hasOwn(APIS, kind) ? kind : "other";
  };
  const check = (i, api, of) => {
    if (!access(tokens[i])) return;
    if (tokens[i + 1]?.t !== "id") return;
    reads++;
    const member = v(i + 1);
    if (!(member in api)) bad.push({line: tokens[i].line, name: of + "." + member});
    else if (member === "stats") { let k = i + 2; if (v(k) === "?.") k++; if (v(k) === "(" && v(k + 1) === ")") check(k + 2, api.stats(), of + ".stats()"); }
  };
  // Collect parameter ids of `function (...)` or `(...) =>` so they shadow any outer alias inside that function.
  const collectParams = openParen => {
    const names = [];
    let depth = 0;
    for (let k = openParen; k < tokens.length; k++) {
      if (v(k) === "(") depth++;
      else if (v(k) === ")") { if (--depth === 0) return {names, close: k}; }
      else if (tokens[k].t === "id" && v(k - 1) !== "." && v(k + 1) !== ":") names.push(v(k));
    }
    return null;
  };
  const isArrowParam = i => {
    if (v(i) !== "(") return null;
    const p = collectParams(i);
    if (p && v(p.close + 1) === "=>") return p;
    return null;
  };
  // Track whether we're inside a `const`/`let`/`var` declaration statement (until `;` at current brace depth).
  const declDepth = [];
  const inDecl = () => declDepth.length > 0 && declDepth[declDepth.length - 1] === scopes.length;
  // Single-expression arrow functions `x => ...` push a tiny temporary scope popped at `;`, `,`, `)`, `}`.
  const exprScopes = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.t === "p" && t.v === "{") {
      const m = new Map();
      if (pendingParams && pendingParams.bodyAt === i) { for (const n of pendingParams.names) m.set(n, "other"); pendingParams = null; }
      scopes.push(m);
      continue;
    }
    if (t.t === "p" && t.v === "}") {
      while (exprScopes.length && exprScopes[exprScopes.length - 1] >= scopes.length) { scopes.pop(); exprScopes.pop(); }
      if (scopes.length > 1) scopes.pop();
      if (declDepth.length && declDepth[declDepth.length - 1] > scopes.length) declDepth.pop();
      continue;
    }
    if (t.t === "p" && t.v === ";") {
      if (inDecl()) declDepth.pop();
      while (exprScopes.length && exprScopes[exprScopes.length - 1] === scopes.length) { scopes.pop(); exprScopes.pop(); }
      continue;
    }
    if (t.t === "p" && (t.v === "," || t.v === ")")) {
      while (exprScopes.length && exprScopes[exprScopes.length - 1] === scopes.length) { scopes.pop(); exprScopes.pop(); }
    }
    if (t.t === "id" && (t.v === "const" || t.v === "let" || t.v === "var")) {
      declDepth.push(scopes.length);
      continue;
    }
    if (t.t === "id" && t.v === "function") {
      let k = i + 1;
      if (tokens[k]?.t === "id") k++;
      if (v(k) === "(") { const p = collectParams(k); if (p && v(p.close + 1) === "{") pendingParams = {names: p.names, bodyAt: p.close + 1}; }
      continue;
    }
    if (t.t === "p" && t.v === "(") {
      const p = isArrowParam(i);
      if (p) {
        if (v(p.close + 2) === "{") pendingParams = {names: p.names, bodyAt: p.close + 2};
        else {
          const m = new Map();
          for (const n of p.names) m.set(n, "other");
          scopes.push(m); exprScopes.push(scopes.length);
        }
      }
      continue;
    }
    if (t.t === "id" && v(i + 1) === "=>") {
      if (v(i + 2) === "{") pendingParams = {names: [t.v], bodyAt: i + 2};
      else { const m = new Map([[t.v, "other"]]); scopes.push(m); exprScopes.push(scopes.length); }
      continue;
    }
    if (t.t !== "id") continue;

    // Destructuring declarations `const { U } = ...` or `const [U] = ...` shadow outer aliases.
    if (inDecl() && (v(i - 1) === "{" || v(i - 1) === "[" || v(i - 1) === "," || v(i - 1) === ":") && v(i + 1) !== ":") {
      if (v(i + 1) === "}" || v(i + 1) === "]" || v(i + 1) === "," || v(i + 1) === "=") {
        if (v(i + 1) !== "=" || v(i - 1) === "{" || v(i - 1) === "[") setHere(t.v, "other");
      }
    }

    // Track alias assignments (`const U = WaffleUndoStore`, `S ||= globalThis.WaffleUndoStore`, `const journal = () => UNDO`).
    if (["=", "||=", "??="].includes(v(i + 1)) && v(i - 1) !== ".") {
      assign(t.v, rhsKind(i + 2), inDecl());
      continue;
    }

    // Check member reads on WaffleUndoStore, WaffleJournal, or an in-scope alias.
    const direct = Object.hasOwn(APIS, t.v), of = direct ? t.v : !access(tokens[i - 1]) && v(i + 1) !== ":" ? lookup(t.v) : null;
    if (!of || !Object.hasOwn(APIS, of)) continue;

    // Bare WaffleUndoStore handed where a journal is expected: `journal: WaffleUndoStore`, `store || WaffleUndoStore`, `(journal ?? WaffleUndoStore)`, or `, globalThis.WaffleUndoStore,`
    if (of === "WaffleUndoStore" && !access(tokens[i + 1]) && !(v(i + 1) === "(" && v(i + 2) === ")")) {
      let prev = i - 1;
      while (prev >= 0 && (v(prev) === "." || v(prev) === "globalThis" || v(prev) === "G")) prev--;
      if (v(prev) === ":" && v(prev - 1) === "journal") bad.push({line: t.line, name: "journal:WaffleUndoStore"});
      else if ((v(prev) === "||" || v(prev) === "??") && /(?:store|journal)$/i.test(v(prev - 1) || "")) bad.push({line: t.line, name: v(prev - 1) + " " + v(prev) + " WaffleUndoStore"});
      else if (direct && v(prev) === "," && (v(i + 1) === "," || v(i + 1) === ")")) bad.push({line: t.line, name: "arg:WaffleUndoStore"});
    }

    check(v(i + 1) === "(" && v(i + 2) === ")" ? i + 3 : i + 1, APIS[of], of);
    // (UNDO ||= globalThis.WaffleUndoStore)?.mark(p): read through the brackets, when they are no call's.
    let open = i - 1;
    while (["globalThis", "G", ".", "=", "||=", "??="].includes(v(open)) || tokens[open]?.t === "id" && /=$/.test(v(open + 1))) open--;
    if (v(open) === "(" && v(i + 1) === ")" && !(tokens[open - 1]?.t === "id" && !/^(?:return|await|typeof)$/.test(v(open - 1)))) check(i + 2, APIS[of], of);
  }
  return {bad, reads};
}

// (The check sees a wrong name in each way it is written, respects function scopes, and catches store-as-journal handoffs.)
assert.deepEqual(unknown(`G.WaffleUndoStore?.record?.(p); const U = globalThis.WaffleUndoStore; U.mark(p); U?.changed(d);
  const J = () => G.WaffleJournal; J().stats().bytes; J().changed(d); WaffleJournal.stats().missed;
  let S; (S ||= globalThis.WaffleUndoStore)?.touch(p); f(S)?.sync;
  function other() { const U = uniforms; return U.uLight; }
  function arrow({U}) { return U.uLight; }
  const badJ = () => U; badJ()?.recordedChanges(d);
  const a = env.store || G.WaffleUndoStore;
  const b = (journal ?? globalThis.WaffleUndoStore);
  const c = {journal: globalThis.WaffleUndoStore};
  defer(defs, globalThis.WaffleUndoStore, stage);`).bad.map(b => b.name),
  ["WaffleUndoStore.record", "WaffleUndoStore.changed", "WaffleJournal.stats().bytes", "WaffleUndoStore.touch",
    "WaffleUndoStore.recordedChanges", "store || WaffleUndoStore", "journal ?? WaffleUndoStore",
    "journal:WaffleUndoStore", "arg:WaffleUndoStore"]);

let reads = 0;
const wrong = [], walk = dir => fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(e => e.isDirectory() ? e.name === "node_modules" ? [] : walk(dir + "/" + e.name) : /\.c?js$/.test(e.name) ? [dir + "/" + e.name] : []);
for (const file of ["app", "mcp", "native"].flatMap(walk)) {
  const source = read(path.join(root, file));
  if (!/WaffleUndoStore|WaffleJournal/.test(source) || /(?:^|-)source\.js$/.test(file)) continue;   // (a bundle holds the scripts themselves)
  if (/\bWaffleUndoStore\b/.test(source) && !ALLOW_UNDO.has(file)) wrong.push(file + ": unexpected reference to WaffleUndoStore");
  const found = unknown(source), worker = /-worker\.js$/.test(file);
  reads += found.reads;
  wrong.push(...found.bad.filter(b => !(worker && MIRROR.some(k => b.name === "WaffleJournal." + k))).map(b => file + ":" + b.line + " " + b.name));
}
assert.deepEqual(wrong, [], "read of the one that has it");
assert.ok(reads > 200, "reads found: " + reads);

// The two of an instance come to the front, and go, together.
const p1 = {name: "One", library: [], documents: []}, p2 = {name: "Two", library: [], documents: []}, a = U.create(), b = U.create();
U.use(a); J.record(p1); U.use(b); J.record(p2);
assert.equal(J.root(), p2); assert.equal(J.currentInstance(), b.journal);
U.use(a);
assert.equal(J.root(), p1); assert.equal(J.currentInstance(), a.journal);
a.dispose();
assert.equal(J.root(), null); assert.equal(J.currentInstance(), U.currentInstance().journal); assert.equal(a.journal.root(), null);
b.dispose();

// Between the two scripts the journal is there and holds nothing: whoever asks early costs no baseline, and is told so.
{
  const kept = globalThis.WaffleJournal, file = require.resolve(appFile("journal.js"));
  delete require.cache[file]; globalThis.WaffleJournal = undefined; require(file);
  const early = globalThis.WaffleJournal, doc = {id: "d", kind: "pcb", items: []}, p = {name: "Early", library: [], documents: [doc]};
  globalThis.WaffleJournal = kept;
  WaffleKernelHost.provide("journal", kept);
  early.sync(p); early.touch(p); early.record(p, {doc, items: []}); early.recordLater(p, {doc, items: []}); early.wrote({doc, fields: ["name"]});
  assert.equal(early.peerPatch(p, () => 42), 42);
  assert.deepEqual([early.root(), early.documentVersions(doc, p), early.recordedChanges(doc, 0).ids, early.unrecorded(), early.stats().full], [null, null, null, false, 0]);
}

const fixed = globalThis.WaffleFixedJournal, names = {...a.journal, documentIndex: () => 0, itemPositions: () => 0};
assert.throws(() => fixed({root: () => p1, recordedChange: () => null}), /no recordedChange/);
for (const k of read(appFile("fixed-journal.js")).match(/new Set\(\[([^\]]*)/)[1].match(/\w+(?=")/g)) assert.ok(k in names, "a journal has " + k);
const mirror = fixed({root: () => p1});
assert.equal(globalThis.WaffleJournal, J, "the open project's journal stays in front");
assert.equal(mirror.root(), p1);
assert.equal(mirror.changed, undefined);
console.log("PASS journal and undo steps: " + reads + " reads name what is there, and the two change together");
