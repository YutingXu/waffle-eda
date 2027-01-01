"use strict";

const assert = require("node:assert/strict");
const now = typeof performance !== "undefined" ? () => performance.now()
  : typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();

// Check correctness in measure() before returning its timings. Only the explicit
// budget verdict can cause a retry. Recreate any state that cached results could affect.
function retryTiming(measure, overBudget, retry = measure) {
  const first = measure();
  const why = overBudget(first);
  if (!why) return first;

  const second = retry(first);
  const again = overBudget(second);
  if (again) assert.fail(why + " on the first attempt; " + again + " on the retry");
  console.log("timing retry passed after " + why);
  return second;
}

// A busy host can interrupt different pointer moves on each pass. Pair the two
// measurements by input so each move has one chance to confirm its timing.
function retrySamples(measure, overBudget) {
  return retryTiming(measure, overBudget, first => {
    const second = measure();
    assert.equal(second.length, first.length);
    return first.map((ms, index) => Math.min(ms, second[index]));
  });
}

// These operations are synchronous. The Node clock measures CPU spent on the
// test's thread, so scheduling delays do not count toward the throughput budget.
const cpuNow = typeof process.threadCpuUsage === "function" ? () => {
  const {user, system} = process.threadCpuUsage();
  return (user + system) / 1000;
} : now;

// Work that never changes and uses none of the app's code, but the same things as the app: objects, a map of cells, boxes,
// floating point and sorting. The usual runner takes REFERENCE_MS for it. (On ten runners, idle and busy, the plan of
// tests/pcb/designator-place.cjs took 68 to 168 ms, 2.5 times; divided by the reference it varied 1.9 times.)
const REFERENCE_MS = 12;
function reference() {
  const start = cpuNow();
  let seed = 1, sum = 0;
  const random = () => (seed = Math.imul(seed, 48271) >>> 0) / 4294967296;
  const boxes = Array.from({length: 12000}, (_, id) => {
    const x = random() * 400, y = random() * 400;
    return {id: "b" + id, x, y, box: [x, y, x + 1 + random() * 3, y + 1 + random() * 3]};
  });
  const cells = new Map(), cell = (x, y) => (y >> 2) * 128 + (x >> 2);
  for (const b of boxes) for (let j = b.box[1] >> 2; j <= b.box[3] >> 2; j++) for (let i = b.box[0] >> 2; i <= b.box[2] >> 2; i++) {
    const k = j * 128 + i;
    if (cells.has(k)) cells.get(k).push(b); else cells.set(k, [b]);
  }
  for (const b of boxes) for (const o of cells.get(cell(b.x, b.y))) {
    sum += Math.hypot(Math.max(0, o.box[0] - b.box[2], b.box[0] - o.box[2]), Math.max(0, o.box[1] - b.box[3], b.box[1] - o.box[3]));
  }
  boxes.sort((a, b) => a.x - b.x || a.y - b.y);
  assert.ok(sum > 0 && new Set(boxes.map(b => b.id)).size === boxes.length);
  return cpuNow() - start;
}
// How many times slower than usual this machine is now: from 1, so a fast one keeps the budget, to 3.
function slowness() {
  const rounds = Array.from({length: 15}, reference).slice(4).sort((a, b) => a - b);   // (the first four compile it)
  return Math.min(3, Math.max(1, rounds[5] / REFERENCE_MS));
}

// `measure` keeps within its budget, and its time does not grow as the square of its input: `small` is the same measure of
// an input `scale` times smaller, and the limit is twice what linear growth takes. The two are taken in turns, and the
// small one as often as makes it as long, so a slow or busy machine changes both alike.
// The budget is for the usual processor of GitHub's Linux runners. They are not all alike, and the neighbours on a processor
// slow a thread's own work too: when a measure is over the budget, slowness() says by how much the machine is slower, and
// the budget is as many times longer.
// JavaScriptCore has a wall clock only, on which a slower machine reads like slower code, so there it is three times as long:
// for code that became slower throughout.
function checkThroughput(measure, label, budget, small, scale = 8) {
  const result = retryTiming(() => measure(cpuNow), ({ms}) => {
    if (ms < budget) return "";
    const slower = cpuNow === now ? 3 : slowness(), limit = budget * slower;
    if (ms >= limit) return label + " " + ms.toFixed(1) + " ms (limit " + limit.toFixed(0) + " ms)";
    if (cpuNow !== now) console.log("  " + label + " " + ms.toFixed(1) + " ms, on a machine " + slower.toFixed(2) + " times slower than usual (limit " + limit.toFixed(0) + " ms)");
    return "";
  });
  // (The middle one of the rounds: an interruption, or code that is not compiled yet, falls into one half of a round.)
  const rounds = [];
  for (let start = now(); rounds.length < 5 || now() - start < 1500;) {
    let sum = 0;
    for (let i = 0; i < Math.round(scale); i++) sum += small(cpuNow).ms;
    rounds.push(measure(cpuNow).ms * Math.round(scale) / sum);
  }
  const grew = rounds.sort((a, b) => a - b)[rounds.length >> 1];
  const growth = label + " " + grew.toFixed(1) + " times as long for " + +scale.toFixed(1) + " times the input";
  assert.ok(grew < 2 * scale, growth);
  console.log("  " + growth);
  return result;
}

module.exports = {now, cpuNow, retryTiming, retrySamples, checkThroughput, slowness};
