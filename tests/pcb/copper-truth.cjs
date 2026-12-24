"use strict";
// Random small boards in untidy states, each consumer of copper held against one independent physical reference:
// the films, DRC, connectivity and the other outputs and analyses must agree on which copper is there.
// boards.cjs makes the boards, reference.cjs the truth, relations.cjs, variants.cjs and others.cjs what must hold.
// Known faults are listed in support/copper-truth/known-faults.json, each with a small fixed board that shows it: an entry
// whose board no longer fails must leave the list. The random boards only look for failures that are not listed.
// Not covered: arcs, net ties, IPC-2581, ODB++, IPC-D-356 and printed output.
//
//   node tests/pcb/copper-truth.cjs                  the default boards, about a minute
//   node tests/pcb/copper-truth.cjs --long[=600]     more boards
//   node tests/pcb/copper-truth.cjs --from=1000      other boards: seeds 1001 and up
//   node tests/pcb/copper-truth.cjs --seed=17        one board, every failure of it shrunk and printed (after the --from it was found with)
//   node tests/pcb/copper-truth.cjs --corpus         the downloaded public boards too, damaged by seed (support/copper-truth/corpus.cjs)
const D = "./support/copper-truth/", B = require(D + "boards.cjs"), R = require(D + "relations.cjs"), V = require(D + "variants.cjs"), O = require(D + "others.cjs"), C = require(D + "corpus.cjs");
const {faults} = require(D + "known-faults.json");
const args = process.argv.slice(2), arg = name => { const a = args.find(x => x === "--" + name || x.startsWith("--" + name + "=")); return a && (a.split("=")[1] ?? true); };
const ONE = +arg("seed") || 0, FROM = +arg("from") || 0, LONG = arg("long"), LAST = ONE || FROM + (LONG ? +LONG || 600 : 48), WAYS = 4;

const id = f => `${f.relation} ${f.consumer} ${f.says}`;
for (const k of faults) k.is = new RegExp("^(?:" + k.says + ")$");
const known = f => faults.filter(k => k.relation === f.relation && (!k.consumer || k.consumer.split("|").includes(f.consumer)) && k.is.test(f.says));

// Every relation on one recipe. list: the ways to say it again; only: a failure whose relation is asked alone.
async function check(b, list, only = null) {
  const p = await B.run(b), v = only?.relation === 5 ? null : R.survey(p, b), fails = v ? [...R.kept(v), ...R.dated(v), ...R.plotted(v), ...R.filling(v), ...R.clearances(v), ...R.joins(v), ...(!only || only.relation === 4 ? O.others(v) : [])] : [];
  return [...fails, ...(list.length ? await V.variants(p, b, list) : [])];
}

// The fewest items, regions and steps that still fail the same way.
async function shrink(b, f) {
  const list = f.way ? [f.way] : [];
  const fails = async c => { try { return (await check(c, list, f)).find(x => id(x) === id(f)); } catch { return null; } };
  let best = b, seen = f;
  for (let again = true; again;) {
    again = false;
    for (const part of ["items", "regions", "steps"]) for (let i = best[part].length - 1; i >= 0; i--) {
      const less = {...best, [part]: best[part].filter((_, k) => k !== i)}, still = await fails(less);
      if (still) { best = less; seen = still; again = true; }
    }
  }
  return {b: best, f: seen};
}
// The board of a listed fault, {scene: its choices}, and for relation 5 the way it is said again.
async function shows(k) {
  const b = B.recipe(k.seed || 1, Object.keys(k.board), undefined, k.board), list = k.way ? V.ways(b).filter(w => w.way === k.way[0] && w.kind === k.way[1]).slice(0, 1) : [];
  b.of = `${k.id} (${k.consumer})`;
  return {b, fails: await check(b, list, k)};
}
// The command that makes a board again: its scenes follow from the seeds before it.
const replay = b => b.of ? "the board of " + b.of + " in known-faults.json" : `node tests/pcb/copper-truth.cjs${FROM ? " --from=" + FROM : ""} --seed=${b.seed}`;
const sketch = b => [...b.items, ...b.regions.map(r => ({region: r.layer, ...r})), ...b.steps].map(o => "      " + JSON.stringify(o, (k, v) => typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v)).join("\n");

async function main() {
  const met = new Map(), turns = new Map(), used = new Map(), states = new Map(), pairs = new Set(), seen = new Map(), failing = new Set(), elsewhere = new Map();
  const record = (fails, b) => { for (const f of fails) { const s = seen.get(id(f)); if (s) s.count++; else seen.set(id(f), {f, b, count: 1}); } };
  const count = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  const wayKey = w => w.way + (w.kind ? " " + w.kind : "");
  for (let seed = FROM + 1; seed <= LAST; seed++) {
    const r = B.random(seed), b = B.recipe(seed, B.deal(r, met), turns);
    // The ways tried least so far. They follow from the seeds before this one, which a replay deals again.
    const choice = V.ways(b).map(w => [w, (used.get(wayKey(w)) || 0) + r() * .9]).sort((x, y) => x[1] - y[1]), list = [];
    for (const [w] of choice) if (list.length < WAYS && !list.some(x => wayKey(x) === wayKey(w))) list.push(w);
    for (const w of list) count(used, wayKey(w));
    if (ONE && seed !== ONE) continue;
    for (const s of b.states) { count(states, s); for (const t of b.states) if (s < t) pairs.add(s + " + " + t); }
    let got;
    try { got = await check(b, list); } catch (e) { got = [{relation: 0, consumer: "the board", says: "stops with: " + e.message.slice(0, 200), detail: e.stack?.split("\n").slice(1, 4).join(" | ")}]; }
    record(got, b);
  }
  if (!ONE) for (const k of faults) if (k.board) { const {b, fails} = await shows(k); if (fails.some(f => known(f).includes(k))) failing.add(k); record(fails, b); }
  const files = ONE ? [] : C.files(arg("corpus"));
  for (const file of files) for (const seed of [1, 2]) record(C.check(file, seed), null);

  let bad = 0; const complain = text => { bad++; console.log("FAIL " + text); };
  for (const [name, s] of seen) {
    const list = known(s.f); for (const k of list) if (!k.board && !s.b) failing.add(k); else if (s.b && !s.b.of) elsewhere.set(k, s.b);
    if (list.length && !ONE) continue;
    if (!s.b) { complain(`relation ${name} (${s.count} times)\n    ${s.f.detail}`); continue; }
    const small = s.f.relation ? await shrink(s.b, s.f) : s;
    (list.length ? t => console.log("known " + list.map(k => k.id) + " " + t) : complain)(`relation ${name} (${s.count} times)\n    ${replay(s.b)}: ${small.f.detail}${small.f.at ? ` at ${small.f.at.map(x => +x.toFixed(2))}` : ""}\n    smallest board, ${small.b.items.length + small.b.regions.length} objects:\n${sketch(small.b)}`);
  }
  if (!ONE) {
    // A consumer that sees less copper may stop failing too: an entry goes only when nothing else says otherwise.
    const news = bad;
    for (const k of faults) if (!failing.has(k)) complain(`${k.id} (${k.fault}): relation ${k.relation}, ${k.says}\n    ` + (elsewhere.has(k) ? `its own board no longer fails, but another does (${replay(elsewhere.get(k))}): it is not fixed, or its board no longer shows it`
      : news ? "no longer fails, but the failures above are new: settle them before this entry goes" : "no longer fails: remove it from known-faults.json"));
    for (const s of B.STATES) if ((states.get(s) || 0) < (s.startsWith("beside ") ? 2 : 1)) complain(`${states.get(s) || 0} boards reached the state: ${s}`);
    const names = Object.keys(B.SCENES), missed = names.flatMap((a, i) => names.slice(i + 1).map(c => B.pairOf(a, c))).filter(k => !met.has(k));
    if (missed.length) complain("scenes that never met on a board: " + missed.join(", "));
  }
  console.log(`copper-truth: ${ONE ? "seed " + ONE : LAST - FROM + " boards from seed " + (FROM + 1)}, ${files.length} public boards, ${states.size} states, ${pairs.size} pairs of states, ${used.size} ways to say a board; ${seen.size} kinds of failure, ${failing.size} listed faults seen; ${bad ? bad + " failed" : "all passed"}`);
  if (bad) process.exitCode = 1;
}
require("../support/async-suite.cjs")(main, {exit: true});
