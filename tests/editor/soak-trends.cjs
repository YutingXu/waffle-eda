"use strict";
const assert = require("node:assert/strict");
const {assess} = require("./soak-trends.js");

// Unit tests for the gate using constructed numbers. The real browser workload is a separate CI job.
const rows = Array.from({length: 26}, (_, i) => ({
  t: i * 12, heapMiB: Math.min(i, 10) + 100, domNodes: 4000, detachedNodes: 2, workers: 0,
  steps: 500, undoBytes: 6e6, shadowBytes: 5e6, undoBudget: 64 * 1048576, frameP95: 16.7, frames: Array(24).fill(16.7), frameMean: 16.7, workMean: 5, workP95: 6
}));
const failures = values => assess(values, 300, "schematic", 500).failures;
assert.deepEqual(failures(rows), [], "warm-up growth is outside the final half");

for (const [metric, perSample] of Object.entries({
  heapMiB: 1, domNodes: 10, detachedNodes: .4, undoBytes: 20000, shadowBytes: 20000, workers: 1, frameMean: .5, workMean: .3, workP95: .3
})) {
  const growing = rows.map((s, i) => ({...s, [metric]: s[metric] + Math.max(0, i - 12) * perSample}));
  assert.ok(failures(growing).some(message => message.startsWith(metric + " increased")), metric);
}
assert.ok(failures(rows.map((s, i) => ({...s, detachedNodes: i % 6 === 1 ? 4 : 484}))).some(message => message.includes("it has replaced")), "a replaced list still held");
const trimmed = rows.map((s, i) => ({...s, steps: 40, undoBytes: .96 * s.undoBudget + i * 20000}));
assert.ok(failures(trimmed).some(message => message.startsWith("undoBytes increased")), "a history at its budget may not grow");
const buildingHistory = rows.map((s, i) => ({...s, steps: i + 1, undoBytes: s.undoBytes + i * 20000}));
assert.deepEqual(failures(buildingHistory), [], "normal undo history grows until a limit");
assert.ok(failures(rows.map(s => ({...s, undoBytes: s.undoBudget + 1}))).some(message => message.includes("bounds")));
// Rounds of a slow machine: two of the 24 frames, or one, took a second refresh, at the same work.
const refreshes = [33.3, 16.7, 50, 16.7, 16.7, 33.3, 33.3, 33.3, 33.3, 33.3, 16.7, 16.7, 33.3];
assert.deepEqual(failures(rows.map((s, i) => ({...s, frameP95: refreshes[i % 13], frameMean: refreshes[i % 13] > 17 ? 18.1 : 17.4}))), [], "frames at the edge of a refresh");
// Rounds that take turns: 14 of them hold the slower ones three times in the first half and four times in the second.
const work = values => [...rows.slice(0, 12), ...values.map((v, i) => ({...rows[12], t: 150 + i * 12, workP95: v}))];
assert.deepEqual(failures(work(Array.from({length: 14}, (_, i) => [10, 20, 12, 19, 11, 20][i % 6]))), [], "slower rounds that come in turn");
// Another program slowed six rounds; then the machine was quiet again. That asks for one more cycle, and passes with it.
const quiet = [13, 27, 12, 15, 12, 14], busy = quiet.map(v => v + 7);
const verdict = values => { const {failures: list, again} = assess(work(values), 300, "schematic", 500); return {again, failed: list.length > 0}; };
assert.deepEqual(verdict([...quiet, ...busy]), {again: true, failed: true}, "slower rounds at the end");
assert.deepEqual(verdict([...quiet, ...busy, ...quiet]), {again: false, failed: false}, "slower rounds that pass");
assert.deepEqual(verdict([...quiet, ...busy, ...busy]), {again: true, failed: true}, "slower rounds that stay");
assert.deepEqual(verdict(Array.from({length: 20}, (_, i) => i < 4 ? 20 : 28)), {again: true, failed: true}, "a step early in the final half");
assert.equal(assess(work([...quiet, ...busy]).map((s, i) => ({...s, heapMiB: 100 + i})), 300, "schematic", 500).again, false, "a growing heap is not asked about again");
const slow = rows.map(s => ({...s, frames: Array(24).fill(40), frameP95: 40}));
assert.ok(failures(slow).some(message => message.includes("pan p95")), "consistently slow frames");
assert.ok(failures(rows.slice(0, 13)).length, "missing tail");
assert.ok(failures([...rows.slice(0, 15), ...rows.slice(20)]).some(message => message.includes("gap")), "interrupted session");
console.log("PASS editing soak warm-up, retained resources, frame budgets and wall-clock coverage");
