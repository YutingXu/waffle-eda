"use strict";
// Shared helpers for tests/analysis/spice*.cjs suites (auto-excluded from suite inventory by suite-paths.py).
const assert = require("node:assert/strict");

function near(name, got, want, tol = 1e-4, abs = 0, rows = null) {
  const err = want === 0 ? Math.abs(got) : Math.abs(got - want) / Math.abs(want);
  if (rows) rows.push({name, got, want, err});
  assert.ok(Number.isFinite(got) && err <= (want === 0 ? abs : tol),
    name + ": got " + got + ", want " + want + " (err " + (Number.isFinite(err) ? err.toExponential(2) : err) + ")");
}

function solve(f, lo, hi) {
  for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (f(m) > 0) hi = m; else lo = m; }
  return (lo + hi) / 2;
}

const pin = (number, name, net) => ({number: String(number), ...(name != null ? {name} : {}), ...(net != null ? {net} : {})});
const comp = (id, ref, value, pins, extra) => ({id, ref, value, pins, ...extra});
const twoPin = (id, ref, value, a, b, extra) => comp(id, ref, value, [pin(1, "1", a), pin(2, "2", b)], extra);
const vsrc = (id, ref, value, net) => comp(id, ref, value, [pin(1, "+", net), pin(2, "-", "GND")]);
const divDeck = (r1, r2, extra = "") => `* div\nV1 in 0 10\nR1 in out ${r1}\nR2 out 0 ${r2}\n${extra ? extra + "\n" : ""}.op\n.end`;

const walkPanel = (v, f) => {
  if (Array.isArray(v)) v.forEach(x => walkPanel(x, f));
  else if (v && typeof v === "object") { f(v); walkPanel(v.children, f); }
};

module.exports = {near, solve, pin, comp, twoPin, vsrc, divDeck, walkPanel};
