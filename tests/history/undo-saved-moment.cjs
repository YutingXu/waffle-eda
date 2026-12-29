"use strict";
// Saved moments of the undo journal (savedMark, savedChanges, savedView).
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh undo-saved-moment).
const H = require("../support/history-test.cjs"), {ok, eq, deq, json, mulberry, makeBoard} = H, {U, J, setBudget} = H.loadUndo(64);
const snapshot = p => new Map(p.documents.map(d => [d.id, json(d)]));
function run(n, steps, seed, label, {inPlace = false} = {}) {
  const r = mulberry(seed), pick = a => a[Math.floor(r() * a.length)], p = makeBoard(n, "simple"), history = [], future = [], doc = id => p.documents.find(d => d.id === id);
  let uid = 0, saved = null, checked = 0, unknown = 0; U.reset(); J.touch(p); J.sync(p);
  const go = (k, tip) => { const here = U.mark(p), t = tip ? U.adopt(history, future, here, tip) : U.jump(history, future, here, k); if (t) { J.touch(p, undefined, true); J.sync(); } return t; };
  const mv = (d, dx) => { const i = pick(d.items); if (i.points) i.points = i.points.map(q => [q[0] + dx, q[1]]); else i.x = (i.x ?? 0) + dx; return {doc: d, items: [i]}; };
  const ops = [["move", () => mv(doc(pick(["b", "b", "s"])), 1)], ["move back", () => mv(doc("b"), -1)],
    ["rename", () => { const d = doc(pick(["b", "s"])); d.name = d.name === "Board" ? "Board 2" : d.name === "Board 2" ? "Board" : d.name + "!"; return {doc: d, fields: ["name"]}; }],
    ["grid", () => { const d = doc("b"); d.grid = d.grid === .5 ? 1 : .5; return {doc: d, fields: ["grid"]}; }],
    ...(inPlace ? [] : [
      ["add", () => { const d = doc(pick(["b", "s"])), v = {id: "n" + ++uid, kind: "via", x: uid, y: 2}; d.items.splice(Math.floor(r() * (d.items.length + 1)), 0, v); return {doc: d, items: [v]}; }],
      ["remove", () => { const d = doc(pick(["b", "s"])); if (d.items.length < 2) return null; const i = pick(d.items); d.items.splice(d.items.indexOf(i), 1); return {doc: d, items: [i]}; }],
      ["replace", () => { const d = doc("b"), k = Math.floor(r() * d.items.length), was = d.items[k], now = {...was, note: "r" + ++uid}; d.items[k] = now; return {doc: d, items: [was, now]}; }],
      ["doc+", () => { if (p.documents.length > 3) return null; p.documents.push({id: "x" + ++uid, kind: "drawing", name: "Extra", items: [{id: "q" + uid, kind: "note"}]}); return undefined; }],
      ["doc-", () => { if (p.documents.length < 3) return null; p.documents.splice(2, 1); return undefined; }]])];
  const take = () => { saved = {mark: U.savedMark(p), docs: snapshot(p)}; for (const d of p.documents) eq(U.savedView(saved.mark).doc(d.id), d); eq(U.savedChanges(saved.mark).size, 0); };
  const check = where => {
    const changed = U.savedChanges(saved.mark); if (!changed) { unknown++; eq(U.savedView(saved.mark), null); return; }
    const now = snapshot(p), view = U.savedView(saved.mark); ok(view);
    for (const [id, text] of saved.docs) { eq(changed.has(id), now.get(id) !== text, where + " " + id); eq(json(view.doc(id)), text, where + " view " + id); }
    for (const id of now.keys()) if (!saved.docs.has(id)) deq([changed.has(id), view.doc(id)], [true, null]); checked++;
  };
  take();
  for (let k = 0; k < steps; k++) {
    const x = r();
    if (x < .12 && history.length) go(-1 - Math.floor(r() * 3)); else if (x < .2 && future.length) go(1 + Math.floor(r() * 2));
    else if (x < .24 && U.branches().length) go(0, pick(pick(U.branches()).trees));
    else { const [name, apply] = pick(ops), before = U.mark(p), hint = apply(); if (hint === null) continue; U.checkpoint(history, future, before, name); J.record(p, hint); }
    if (r() < .08) take(); check(label + " step " + k);
  }
  eq(unknown, 0); console.log("ok - " + label + ": " + checked + " checks"); U.reset();
}
run(6, 400, 3, "a few objects"); run(6, 300, 5, "in place only", {inPlace: true}); run(1200, 200, 9, "thousands of objects");
{
  const p = makeBoard(4, "simple"); U.reset(); J.touch(p); J.sync(p); const m = U.savedMark(p); U.reset(); J.touch(p); J.sync(p); deq([U.savedChanges(m), U.savedView(m)], [null, null]);
  const history = [], future = [], m2 = U.savedMark(p), big = "x".repeat(600000), half = "y".repeat(300000); setBudget(4);
  const rec = (idx, note, lbl) => { const b = U.mark(p), it = p.documents[0].items[idx]; it.note = note; U.checkpoint(history, future, b, lbl); J.record(p, {doc: p.documents[0], items: [it]}); };
  for (let k = 0; k < 20; k++) rec(0, big + k, "big"); ok(history.length < 20 && U.savedChanges(m2) === null);
  const marks = []; let heldAt = 0;
  for (let k = 0; k < 24; k++) {
    rec(1, half + k, "note"); marks.push({mark: U.savedMark(p), docs: snapshot(p)});
    for (const entry of marks) {
      const held = entry.mark.pos >= history[0].pos, changed = U.savedChanges(entry.mark); eq(changed !== null, held);
      if (held && entry.mark.pos === history[0].pos) { heldAt++; eq(json(U.savedView(entry.mark).doc("b")), entry.docs.get("b")); }
    }
  }
  ok(heldAt > 4); const m3 = U.savedMark(p), b = U.mark(p); p.documents[1].name = "Renamed";
  U.checkpoint(history, future, b, "rename"); J.record(p, {doc: p.documents[1], fields: ["name"]});
  deq([[...U.savedChanges(m3)], U.savedView(m3).doc("s").name], [["s"], "Sheet"]); setBudget(64); U.reset();
}
console.log("PASS saved moments");
