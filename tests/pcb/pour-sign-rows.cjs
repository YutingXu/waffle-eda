"use strict";
// What each row gives a polygon's signature is kept between a board mirror's passes as the words its
// values mix (polygon-pour.js signRows, fastHasher record), and a pass reads only the changed rows
// again. Whatever is kept, the polygon's hash must be the one that mixing every row's values gives:
//   record     the words kept for a value, mixed later, are value() of it (numbers, strings, lists,
//              objects, nested; with and without project precision)
//   in place   the same rows but for the changed ones (replaced by another object, or the same
//              object named as changed), each giving as many words as before: the record is
//              written in place and returned, and only those rows are read
//   counts     a changed row that gives more or fewer values (none, too): the record is built again
//   strings    a changed row whose value is another string of the same length
//   shifted    rows added, removed and reordered: kept by row, read again where a row is new
//   loose      a value emitted for a row that was not asked for: no record (the caller signs whole)
// Each case runs twice: with the list of rows given whole, and with the rows read one by one against
// the list the record keeps (followRows, takeRow, signFollowed), as polygonBasisSteps reads them:
// that way no list is built while the rows come as kept.
const assert = require("node:assert/strict");
const paths = require("../support/app-source-paths.cjs");
for (const f of ["model", "parts", "sch-objects", "hierarchy", "board-shape", "stackup", "query", "viastack", "rooms", "component-classes", "pcb-pours", "polygon-pour", "rules"])
  require(paths.appFile(f + ".js"));
const I = WafflePolygonPour._internal;
let seed = 4242;
const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 4294967296, pick = n => Math.floor(rnd() * n);
const drain = g => { let r = g.next(); while (!r.done) r = g.next(); return r.value; };
// A value as rows give them: connect keys and styles (strings), relief numbers (a list), gaps (numbers).
const styles = ["relief", "direct", "none", "polygon", "thermal"];
function someValue(depth = 0) {
  const k = pick(depth > 1 ? 4 : 7);
  if (k === 0) return +(rnd() * 3).toFixed(4);
  if (k === 1) return styles[pick(styles.length)];
  if (k === 2) return "U" + pick(40) + "." + pick(9);
  if (k === 3) return [true, false, null, undefined][pick(4)];
  if (k === 4) return Array.from({length: pick(4)}, () => someValue(depth + 1));
  if (k === 5) return {width: rnd(), entries: pick(5), style: styles[pick(5)], sourceDrillTool: "ignored " + pick(9)};
  return -pick(1e6) / 7;
}
const valuesOf = () => Array.from({length: pick(4)}, () => someValue());
// The reference: every row's values through value(), in order.
const whole = (rows, given, precise) => { const h = I.fastHasher(precise); h.mix(7); for (const r of rows) for (const v of given.get(r)) h.value(v); return h.words(); };
// A pass as polygonBasisSteps makes it: returns {words, record, read} (read: the rows compute was asked for).
function pass(rows, given, old, dirty, precise) {
  const h = I.fastHasher(precise), read = [];
  h.mix(7);
  const record = drain(I.signRows(h, rows, dirty, old, function* (subset, emit) { for (const r of subset) { read.push(r); for (const v of given.get(r)) emit(r, v); } }));
  return {words: h.words(), record, read};
}
// The same pass with the rows taken one by one against the record's list. built: a list was made.
function followed(rows, given, old, dirty, precise) {
  const h = I.fastHasher(precise), read = [], F = I.followRows(old?.rows);
  h.mix(7);
  for (const r of rows) I.takeRow(F, r, !!(dirty && dirty(r)));
  const built = !!F.own;
  assert.deepEqual(I.followedRows(F), rows, "the rows followed are the rows given");
  const record = drain(I.signFollowed(h, F, dirty, old, function* (subset, emit) { for (const r of subset) { read.push(r); for (const v of given.get(r)) emit(r, v); } }));
  return {words: h.words(), record, read, built};
}
const forms = [["whole", pass], ["followed", followed]];

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

test("record: the words kept for a value, mixed later, are value() of it", () => {
  for (const precise of [false, true]) for (let n = 0; n < 400; n++) {
    const v = n < 8 ? [0, -0, NaN, Infinity, "", "a", [], {}][n] : someValue();
    const a = I.fastHasher(precise), b = I.fastHasher(precise), out = [];
    a.mix(n); b.mix(n);
    const start = b.words();
    a.value(v); b.record(v, out);
    assert.deepEqual(b.words(), start, "record mixes nothing");
    for (const x of Int32Array.from(out)) b.mix(x);
    assert.deepEqual(b.words(), a.words(), "value " + JSON.stringify(v) + (precise ? " (project precision)" : ""));
  }
});

test("in place: only the changed rows are read, and the record is the one kept", () => {
  for (const [form, pass] of forms) for (const precise of [false, true]) {
    const rows = Array.from({length: 60}, (_, k) => ({id: "r" + k})), given = new Map(rows.map(r => [r, valuesOf()]));
    let now = pass(rows, given, null, null, precise);
    assert.deepEqual(now.words, whole(rows, given, precise), "first pass");
    assert.equal(now.read.length, rows.length, "the first pass reads every row");
    let kept = 0;
    for (let step = 0; step < 60; step++) {
      // The mirror replaces a changed row by another object in the same place.
      const list = rows.slice(), changed = new Set();
      for (let q = 0, m = 1 + pick(3); q < m; q++) {
        const k = pick(list.length), was = list[k], row = {id: was.id}, values = given.get(was).map(v => typeof v === "number" ? v + 1 : typeof v === "string" ? v.replace(/.$/, c => c === "x" ? "y" : "x") : v);
        if (changed.has(was)) continue;
        // (a row the rules kit names changes what it gives and stays the object it was)
        if (q === 1) { changed.add(was); given.set(was, values); continue; }
        list[k] = row; changed.add(row); given.set(row, values);
      }
      const before = now.record, mixed = before.mixed, next = pass(list, given, before, r => changed.has(r), precise);
      assert.deepEqual(next.words, whole(list, given, precise), "step " + step + " (" + form + ")");
      if (form === "followed") assert.equal(next.built, false, "no list is built while the rows come as kept, step " + step);
      assert.deepEqual(new Set(next.read), changed, "only the changed rows are read, step " + step);
      if (next.record === before && next.record.mixed === mixed) kept++;
      assert.deepEqual(next.record.rows, list, "the record names the rows of this pass, step " + step);
      rows.splice(0, rows.length, ...list); now = next;
    }
    assert.equal(kept, 60, "every pass wrote the kept record in place: " + kept + " of 60");
  }
});

for (const [form, pass] of forms) test("counts and strings (" + form + "): a changed row that gives more, fewer or no values, or another string as long", () => {
  const rows = Array.from({length: 40}, (_, k) => ({id: "r" + k})), given = new Map(rows.map(r => [r, valuesOf()]));
  let now = pass(rows, given, null, null, true), rebuilt = 0;
  for (let step = 0; step < 80; step++) {
    const list = rows.slice(), k = pick(list.length), was = list[k], row = {id: was.id}, kind = step % 4;
    const values = kind === 0 ? [...given.get(was), someValue()] : kind === 1 ? given.get(was).slice(1) : kind === 2 ? [] : ["relief", "direct"][step % 8 < 4 ? 0 : 1].split().concat(given.get(was).slice(1));
    list[k] = row; given.set(row, values);
    const before = now.record, next = pass(list, given, before, r => r === row, true);
    assert.deepEqual(next.words, whole(list, given, true), "step " + step + " (kind " + kind + ")");
    assert.deepEqual(next.read, [row], "only the changed row is read, step " + step);
    assert.deepEqual(next.record.rows, list, "the record names the rows of this pass, step " + step);
    if (next.record !== before) rebuilt++;
    rows.splice(0, rows.length, ...list); now = next;
  }
  assert.ok(rebuilt > 10 && rebuilt < 80, "a row that gives another number of words builds the record again, one that gives as many does not: " + rebuilt + " of 80");
  // "relief" and "direct" are as long: the words differ, and so does the hash.
  const a = {id: "a"}, one = new Map([[a, ["relief"]]]), two = new Map([[a, ["direct"]]]);
  assert.notDeepEqual(pass([a], one, null, null, true).words, pass([a], two, null, null, true).words, "two strings as long as each other");
});

for (const [form, pass] of forms) test("shifted (" + form + "): rows added, removed and reordered are kept by row", () => {
  let rows = Array.from({length: 50}, (_, k) => ({id: "r" + k}));
  const given = new Map(rows.map(r => [r, valuesOf()]));
  let now = pass(rows, given, null, null, false);
  for (let step = 0; step < 60; step++) {
    const list = rows.slice(), fresh = new Set(), kind = step % 5;
    if (kind === 0) list.splice(pick(list.length), 1 + pick(2));
    else if (kind === 1) { const row = {id: "n" + step}; given.set(row, valuesOf()); fresh.add(row); list.splice(pick(list.length + 1), 0, row); }
    else if (kind === 2) list.push(...list.splice(pick(list.length), 2));
    else if (kind === 3) { const k = pick(list.length), row = {id: list[k].id}; given.set(row, valuesOf()); fresh.add(row); list[k] = row; list.splice(pick(list.length), 1); }
    else { const row = {id: "m" + step}; given.set(row, []); fresh.add(row); list.unshift(row); }
    const next = pass(list, given, now.record, r => fresh.has(r), false);
    assert.deepEqual(next.words, whole(list, given, false), "step " + step + " (kind " + kind + ")");
    assert.deepEqual(new Set(next.read), new Set([...fresh].filter(r => list.includes(r))), "only new rows are read, step " + step);
    rows = list; now = next;
  }
});

test("loose: a value for a row that was not asked for gives no record, and nothing is mixed", () => {
  const rows = [{id: "a"}, {id: "b"}], stray = {id: "c"}, h = I.fastHasher(false), before = h.words();
  const record = drain(I.signRows(h, rows, null, null, function* (subset, emit) { emit(subset[0], 1); emit(stray, 2); }));
  assert.equal(record, null);
  assert.deepEqual(h.words(), before, "the caller signs the list whole from where the hash was");
});

console.log(passed + " pour-sign-rows tests passed");
