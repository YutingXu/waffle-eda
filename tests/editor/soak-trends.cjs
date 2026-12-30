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
const slow = rows.map(s => ({...s, frames: Array(24).fill(40), frameP95: 40}));
assert.ok(failures(slow).some(message => message.includes("pan p95")), "consistently slow frames");
assert.ok(failures(rows.slice(0, 13)).length, "missing tail");
assert.ok(failures([...rows.slice(0, 15), ...rows.slice(20)]).some(message => message.includes("gap")), "interrupted session");
console.log("PASS editing soak warm-up, retained resources, frame budgets and wall-clock coverage");
