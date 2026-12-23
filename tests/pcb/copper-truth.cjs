"use strict";
// Random small boards in untidy states, each consumer of copper held against one independent physical reference:
// the films, DRC, connectivity and the other outputs and analyses must agree on which copper is there.
// boards.cjs makes the boards, reference.cjs the truth, relations.cjs, variants.cjs and others.cjs what must hold.
// Known faults are listed in support/copper-truth/known-faults.json; one that no longer fails must leave the list.
//
//   node tests/pcb/copper-truth.cjs                  the default boards, about a minute
//   node tests/pcb/copper-truth.cjs --long[=600]     more boards
//   node tests/pcb/copper-truth.cjs --seed=17        one board, every failure of it shrunk and printed
//   node tests/pcb/copper-truth.cjs --corpus         the downloaded public boards too, damaged by seed (support/copper-truth/corpus.cjs)
const D = "./support/copper-truth/", B = require(D + "boards.cjs"), R = require(D + "relations.cjs"), V = require(D + "variants.cjs"), O = require(D + "others.cjs"), C = require(D + "corpus.cjs");
const {faults} = require(D + "known-faults.json");
const args = process.argv.slice(2), arg = name => { const a = args.find(x => x === "--" + name || x.startsWith("--" + name + "=")); return a && (a.split("=")[1] ?? true); };
const ONE = +arg("seed") || 0, LONG = arg("long"), COUNT = ONE || (LONG ? +LONG === 1 || LONG === true ? 600 : +LONG : 48), WAYS = 4;

const id = f => `${f.relation} ${f.consumer} ${f.says}`;
for (const k of faults) k.is = new RegExp("^(?:" + k.says + ")$");
const known = f => faults.filter(k => k.relation === f.relation && (!k.consumer || k.consumer.split("|").includes(f.consumer)) && k.is.test(f.says));

// Every relation on one recipe. list: the ways to say it again; only: a failure whose relation is asked alone.
async function check(b, list, only = null) {
  const p = await B.run(b), v = only?.relation === 5 ? null : R.survey(p, b), fails = v ? [...R.kept(v), ...R.plotted(v), ...R.clearances(v), ...R.joins(v), ...(!only || only.relation === 4 ? O.others(v) : [])] : [];
  const said = list.length ? await V.variants(p, b, list) : {fails: [], refused: []};
  return {fails: [...fails, ...said.fails], refused: said.refused};
}

// The fewest items, regions and steps that still fail the same way.
async function shrink(b, f) {
  const list = f.way ? [f.way] : [];
  const fails = async c => { try { return (await check(c, list, f)).fails.find(x => id(x) === id(f)); } catch { return null; } };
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
const sketch = b => [...b.items, ...b.regions.map(r => ({region: r.layer, ...r})), ...b.steps].map(o => "      " + JSON.stringify(o, (k, v) => typeof v === "number" ? Math.round(v * 1e4) / 1e4 : v)).join("\n");

async function main() {
  const met = new Map(), turns = new Map(), used = new Map(), states = new Map(), pairs = new Set(), seen = new Map(), refused = new Set();
  const record = (fails, b) => { for (const f of fails) { const s = seen.get(id(f)); if (s) s.count++; else seen.set(id(f), {f, b, count: 1}); } };
  const count = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  const wayKey = w => w.way + (w.kind ? " " + w.kind : "");
  for (let seed = 1; seed <= COUNT; seed++) {
    const r = B.random(seed), b = B.recipe(seed, B.deal(r, met), turns);
    // The ways tried least so far. They follow from the seeds before this one, which a replay deals again.
    const choice = V.ways(b).map(w => [w, (used.get(wayKey(w)) || 0) + r() * .9]).sort((x, y) => x[1] - y[1]), list = [];
    for (const [w] of choice) if (list.length < WAYS && !list.some(x => wayKey(x) === wayKey(w))) list.push(w);
    for (const w of list) count(used, wayKey(w));
    if (ONE && seed !== ONE) continue;
    for (const s of b.states) { count(states, s); for (const t of b.states) if (s < t) pairs.add(s + " + " + t); }
    let got;
    try { got = await check(b, list); } catch (e) { got = {fails: [{relation: 0, consumer: "the board", says: "stops with: " + e.message.slice(0, 200), detail: e.stack?.split("\n").slice(1, 4).join(" | ")}], refused: []}; }
    for (const w of got.refused) refused.add(w.kind);
    record(got.fails, b);
  }
  const files = ONE ? [] : C.files(arg("corpus"));
  for (const file of files) for (const seed of [1, 2]) record(C.check(file, seed), null);

  let bad = 0; const complain = text => { bad++; console.log("FAIL " + text); };
  const failing = new Set();
  for (const [name, s] of seen) {
    const list = known(s.f); for (const k of list) failing.add(k);
    if (list.length && !ONE) continue;
    if (!s.b) { complain(`relation ${name} (${s.count} times)\n    ${s.f.detail}`); continue; }
    const small = s.f.relation ? await shrink(s.b, s.f) : s;
    (list.length ? t => console.log("known " + list.map(k => k.id) + " " + t) : complain)(`relation ${name} (${s.count} times)\n    seed ${s.b.seed}: ${small.f.detail}${small.f.at ? ` at ${small.f.at.map(x => +x.toFixed(2))}` : ""}\n    smallest board, ${small.b.items.length + small.b.regions.length} objects:\n${sketch(small.b)}`);
  }
  if (!ONE) {
    for (const k of faults) if (LONG ? !failing.has(k) : ![...failing].some(o => o.id === k.id)) complain(`${k.id} no longer fails (${k.fault}). Remove it from known-faults.json: relation ${k.relation}, ${k.says}`);
    for (const s of B.STATES) if (!states.has(s)) complain("no board reached the state: " + s);
    const names = Object.keys(B.SCENES), missed = names.flatMap((a, i) => names.slice(i + 1).map(c => B.pairOf(a, c))).filter(k => !met.has(k));
    if (missed.length) complain("scenes that never met on a board: " + missed.join(", "));
  }
  console.log(`copper-truth: ${ONE ? "seed " + ONE : COUNT + " boards"}, ${files.length} public boards, ${states.size} states, ${pairs.size} pairs of states, ${used.size} ways to say a board, names refused for ${[...refused].join(", ") || "none"}; ${seen.size} kinds of failure, ${new Set([...failing].map(k => k.id)).size} known faults; ${bad ? bad + " failed" : "all passed"}`);
  process.exit(bad ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
