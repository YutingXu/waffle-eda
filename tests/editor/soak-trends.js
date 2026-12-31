"use strict";

// Compare like-for-like post-GC checkpoints and active rendering over the final half of the run.
// The median of pairwise slopes resists transient pauses without hiding sustained growth.
const percentile = (values, q) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * q) - 1)];
const median = values => percentile(values, .5);
const CYCLE = 6;   // The rounds take turns: round N does what round N + 6 does (exercise() in browser-editing-soak.js).

function assess(samples, seconds, model, stepLimit) {
  const tail = samples.filter(s => s.t >= seconds / 2);
  const failures = [];
  if (tail.length < 5 || tail.at(-1).t - tail[0].t < seconds * .4) {
    return {failures: ["insufficient coverage of the final half"], tailSamples: tail.length};
  }
  const gaps = samples.map((s, i) => s.t - (samples[i - 1]?.t || 0));
  const maxGap = Math.max(...gaps);
  if (maxGap > (seconds === 300 ? 45 : 90)) failures.push("gap between measured editing checkpoints: " + maxGap.toFixed(1) + " seconds");
  const length = Math.floor(tail.length / 2), early = tail.slice(0, length), late = tail.slice(-length);
  const trends = {}, slower = [];
  function check(key, tolerance, enforce = true) {
    const slopes = [];
    for (let j = 1; j < tail.length; j++) for (let i = 0; i < j; i++) {
      slopes.push((tail[j][key] - tail[i][key]) / (tail[j].t - tail[i].t));
    }
    const from = median(early.map(s => s[key])), to = median(late.map(s => s[key]));
    const projectedGrowth = median(slopes) * (seconds / 2);
    trends[key] = {from, to, projectedGrowth, tolerance, enforced: enforce};
    if (enforce && (to - from > tolerance || projectedGrowth > tolerance)) failures.push(key + " increased beyond " + tolerance);
  }
  // What a frame takes depends on the round: one that follows a refill or a design check is slower. So only whole cycles are
  // compared, and rounds that do the same. Steady growth of G moves the two medians apart by half of G: one sign is over the
  // limit and the other over half of it. A step that stays can leave most pairs of rounds on one side of it and their
  // slopes at nothing, so from three cycles on the medians decide alone.
  function checkFrames(key) {
    const whole = length < CYCLE ? length : length - length % CYCLE, slopes = [];
    const from = median(tail.slice(0, whole).map(s => s[key])), to = median(tail.slice(-whole).map(s => s[key]));
    for (let j = 1; j < tail.length; j++) for (let i = 0; i < j; i++) {
      if (tail.length < 2 * CYCLE || (j - i) % CYCLE === 0) slopes.push((tail[j][key] - tail[i][key]) / (tail[j].t - tail[i].t));
    }
    const projectedGrowth = median(slopes) * (seconds / 2), tolerance = Math.max(2, .2 * from);
    trends[key] = {from, to, projectedGrowth, tolerance, enforced: true};
    const apart = to - from;
    if (apart > tolerance && (tail.length >= 3 * CYCLE || projectedGrowth > tolerance / 2) ||
        projectedGrowth > tolerance && apart > tolerance / 2) slower.push(key + " increased beyond " + tolerance);
  }
  check("heapMiB", 6);
  check("domNodes", 64);
  check("detachedNodes", 4);
  // A list or panel replaced but still held does not grow: it shows as a level, wherever the samples fall.
  const detached = median(tail.map(s => s.detachedNodes));
  if (detached > 32) failures.push("the page holds " + detached + " nodes it has replaced");
  // The journal's copy of the project (shadowBytes) stays as large as the project, which the edits do not enlarge.
  check("shadowBytes", 128 * 1024);
  // undoBytes is what the steps hold. Below both limits a new undoable edit deliberately adds storage. Test the store's upper
  // bounds at every checkpoint and its steady-state trend once the history has filled.
  // (A trimmed history is under its budget by up to one step.)
  const full = s => s.steps >= stepLimit || s.undoBytes >= .95 * s.undoBudget;
  check("undoBytes", 128 * 1024, full(tail[0]));
  if (samples.some(s => s.steps > stepLimit || (s.undoBytes > s.undoBudget && s.steps > 1))) {
    failures.push("undo store exceeded its configured retention bounds");
  }
  check("workers", 0);
  // A frame lasts whole screen refreshes, so its 95th percentile jumps between one and two on a machine near the
  // edge, and says nothing below it. The work inside a frame shows both; the mean also has what other processes draw.
  // workTop is the mean of a round's slowest tenth: unlike a percentile it has no edge, and one long stall shows in it.
  for (const key of ["workMean", "workTop", "frameMean"]) checkFrames(key);
  const frameP95 = percentile(tail.flatMap(s => s.frames), .95);
  if (frameP95 > 34) failures.push("sustained " + model + " pan p95 exceeds 34 ms");
  // Only the frames became slower: another program on the machine does that too, for a while. The caller goes on for one
  // more cycle and asks again. What the editor itself keeps or repeats is still there then.
  const again = slower.length > 0 && !failures.length;
  failures.push(...slower);
  const excess = Math.max(0, ...samples.map(s => s.undoBytes - s.undoBudget));
  const history = {budgetBytes: samples[0].undoBudget, stepLimit, peakSteps: Math.max(...samples.map(s => s.steps)),
    peakBytes: Math.max(...samples.map(s => s.undoBytes)), firstAtLimitSecond: samples.find(full)?.t ?? null};
  return {tailSamples: tail.length, firstTailSecond: tail[0].t, lastSecond: tail.at(-1).t,
    frameP95, maxGap, history, maxUndoExcessBytes: excess, trends, failures, again};
}

module.exports = {assess, percentile, CYCLE};
