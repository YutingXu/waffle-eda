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

// `measure` keeps within its budget, and its time does not grow as the square of its input: `small` is the same measure of
// an input `scale` times smaller, and the limit is twice what linear growth takes. The two are taken in turns, and the
// small one as often as makes it as long, so a slow or busy machine changes both alike.
// The budget itself needs a clock of the thread's own work. JavaScriptCore has a wall clock only, on which a slower machine
// reads like slower code, so there it is three times as long: for code that became slower throughout.
function checkThroughput(measure, label, budget, small, scale = 8) {
  const limit = cpuNow === now ? 3 * budget : budget;
  const result = retryTiming(() => measure(cpuNow), ({ms}) => ms < limit ? "" : label + " " + ms.toFixed(1) + " ms (limit " + limit + " ms)");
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

module.exports = {now, cpuNow, retryTiming, retrySamples, checkThroughput};
