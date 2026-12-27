"use strict";
// Who answers what: the change journal (WaffleJournal, app/kernel/journal/journal.js) and the undo steps kept from it
// (WaffleUndoStore, app/kernel/transactions/undo-store.js).
//  - the two share no name but the ones each needs of its own (create, use, currentInstance, stats);
//  - every member that app, MCP and native scripts read of either is there, also behind ?., where a wrong name would
//    be a silent undefined. A global is followed through the names one file gives it (const U = globalThis.WaffleUndoStore);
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

// (A worker's mirror of a design has two names more, for the scripts of that worker.)
const MIRROR = ["documentIndex", "itemPositions"];
const APIS = {WaffleUndoStore: U, WaffleJournal: J}, access = t => t?.t === "p" && (t.v === "." || t.v === "?.");
// [{line, name}] of the members a script reads that are not there, and how many it reads.
function unknown(source) {
  const tokens = scan(source), v = i => tokens[i]?.v, given = new Map(), bad = [];
  let reads = 0;
  // The global named at i, when nothing is read of it there: the names assigned from it stand for it in this file.
  const end = i => { while (v(i) === "globalThis" || v(i) === "G" || v(i) === "(" || v(i) === ")" || v(i) === "=>" || v(i) === ".") i++; return tokens[i]?.t === "id" ? i : -1; };
  const give = (name, of) => { if (!given.has(name)) given.set(name, new Set()); given.get(name).add(of); };
  // (A name taken out of an object, const {U} = x or ({p, U}) => …, is something else.)
  const taken = i => v(i + 1) === "}" && (v(i - 1) === "{" || v(i - 1) === ",") && (v(i + 2) === "=" || v(i + 2) === ")" && v(i + 3) === "=>");
  tokens.forEach((t, i) => {
    if (t.t === "id" && taken(i)) give(t.v, "other");
    if (t.t !== "id" || !["=", "||=", "??="].includes(v(i + 1)) || v(i - 1) === ".") return;
    const at = end(i + 2), name = at > 0 && !access(tokens[at + 1]) ? v(at) : null;
    give(t.v, Object.hasOwn(APIS, name) ? name : "other");
  });
  const check = (i, api, of) => {
    if (!access(tokens[i])) return;
    if (tokens[i + 1]?.t !== "id") return;
    reads++;
    const member = v(i + 1);
    if (!(member in api)) bad.push({line: tokens[i].line, name: of + "." + member});
    else if (member === "stats") { let k = i + 2; if (v(k) === "?.") k++; if (v(k) === "(" && v(k + 1) === ")") check(k + 2, api.stats(), of + ".stats()"); }
  };
  tokens.forEach((t, i) => {
    if (t.t !== "id") return;
    const direct = Object.hasOwn(APIS, t.v), names = given.get(t.v), of = direct ? t.v : names?.size === 1 && !names.has("other") && !access(tokens[i - 1]) ? [...names][0] : null;
    if (!of) return;
    check(v(i + 1) === "(" && v(i + 2) === ")" ? i + 3 : i + 1, APIS[of], of);
    // (UNDO ||= globalThis.WaffleUndoStore)?.mark(p): read through the brackets, when they are no call's.
    let open = i - 1;
    while (["globalThis", "G", ".", "=", "||=", "??="].includes(v(open)) || tokens[open]?.t === "id" && /=$/.test(v(open + 1))) open--;
    if (v(open) === "(" && v(i + 1) === ")" && !(tokens[open - 1]?.t === "id" && !/^(?:return|await|typeof)$/.test(v(open - 1)))) check(i + 2, APIS[of], of);
  });
  return {bad, reads};
}
// (The check sees a wrong name in each way it is written, and a right one is no finding.)
assert.deepEqual(unknown(`G.WaffleUndoStore?.record?.(p); const U = globalThis.WaffleUndoStore; U.mark(p); U?.changed(d);
  const J = () => G.WaffleJournal; J().stats().bytes; J().changed(d); WaffleJournal.stats().missed;
  let S; (S ||= globalThis.WaffleUndoStore)?.touch(p); f(S)?.sync; const Y = WaffleJournal; ({p, Y}) => Y.uLight;`).bad.map(b => b.name),
  ["WaffleUndoStore.record", "WaffleUndoStore.changed", "WaffleJournal.stats().bytes", "WaffleUndoStore.touch"]);

let reads = 0;
const wrong = [], walk = dir => fs.readdirSync(path.join(root, dir), {withFileTypes: true}).flatMap(e => e.isDirectory() ? e.name === "node_modules" ? [] : walk(dir + "/" + e.name) : /\.c?js$/.test(e.name) ? [dir + "/" + e.name] : []);
for (const file of ["app", "mcp", "native"].flatMap(walk)) {
  const source = read(path.join(root, file));
  if (!/WaffleUndoStore|WaffleJournal/.test(source) || /(?:^|-)source\.js$/.test(file)) continue;   // (a bundle holds the scripts themselves)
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
  early.sync(p); early.touch(p); early.record(p, {doc, items: []}); early.recordLater(p, {doc, items: []}); early.wrote({doc, fields: ["name"]});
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
