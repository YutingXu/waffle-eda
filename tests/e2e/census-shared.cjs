"use strict";
// What the census modules of the formats share (tests/e2e/census-eagle.cjs, census-easyeda.cjs): comparing
// numbers, points and angles, finding an object of the source in the imported model, and the accounting of
// census.cjs. No app code.
const TOL = 2e-3;
const close = (a, b, tol = TOL) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
const closeP = (p, q, tol = TOL) => !!p && !!q && close(p[0], q[0], tol) && close(p[1], q[1], tol);
const angleDiff = (a, b, period = 360) => { const d = ((a - b) % period + period) % period; return Math.min(d, period - d); };
const rad = a => a * Math.PI / 180;
const turn = (p, a) => { const c = Math.cos(rad(a)), s = Math.sin(rad(a)); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; };
const flipY = p => [p[0], -p[1]];
// Waffle: model.js world(): mirror local X (schematic parts), turn by angle, then offset.
const placeWaffle = (item, p) => { const q = turn(item.mirror ? [-p[0], p[1]] : p, item.angle || 0); return [q[0] + item.x, q[1] + item.y]; };

// ------------------------------------------------------------ results
const HELD = {held: true};
const lost = why => ({lost: why});
const outside = why => ({outside: why});
const fmt = v => typeof v === "number" ? String(Math.round(v * 1e4) / 1e4) : JSON.stringify(v);
const same = (v, model, what) => v === model ? HELD : lost(what + " is " + fmt(model) + ", source " + fmt(v));

// ------------------------------------------------------------ the model
// The first object of `list` that passes and that no other source object has taken.
function claim(ctx, list, test) {
  const hit = list.find(x => !ctx.claimed.has(x) && test(x));
  if (hit) ctx.claimed.add(hit);
  return hit || null;
}
function outlineSegments(doc) {
  const s = doc?.boardShape;
  return s ? [...(s.contour || []), ...(s.cutouts || []).flat()] : [];
}
const arcEnd = (a, ang) => [a.c[0] + a.r * Math.cos(rad(ang)), a.c[1] - a.r * Math.sin(rad(ang))];
const arcSweep = a => { const d = ((a.end - a.start) % 360 + 360) % 360; return a.ccw ? (d || 360) : -(((a.start - a.end) % 360 + 360) % 360 || 360); };
// A source line or arc on the outline: a line or arc segment of the board shape with the same ends.
function outlineWire(doc, p1, p2, curve) {
  for (const s of outlineSegments(doc)) {
    if (s.kind === "line" && (closeP(s.a, p1) && closeP(s.b, p2) || closeP(s.a, p2) && closeP(s.b, p1))) return {seg: s};
    if (s.kind === "arc") {
      const a = arcEnd(s, s.start), b = arcEnd(s, s.end), sw = arcSweep(s);
      if (closeP(a, p1) && closeP(b, p2)) return {seg: s, curve: sw};
      if (closeP(a, p2) && closeP(b, p1)) return {seg: s, curve: -sw};
    }
  }
  return null;
}
const endsMatch = (pts, p1, p2) => pts?.length >= 2 && (closeP(pts[0], p1) && closeP(pts.at(-1), p2) || closeP(pts[0], p2) && closeP(pts.at(-1), p1));
const ringMatch = (pts, ring) => pts && ring.every(q => pts.some(p => closeP(p, q)));

// ------------------------------------------------------------ accounting
// rule: {find(e, ctx) -> model target | null | {missing}, fields: {name: (value, e, ctx, target) -> result},
//        told: {field: RegExp} (a report reason or note that names the property; a lost result may carry its own), outside: {field: reason}, outsideKind: reason}
// how: {rules (or ruleOf(kind)), outside: {kind: reason}, reportOf(e, field) -> the Import Report's {status, reason} for the entry (field null) or
//       one of its fields, parentReportOf(e), notesOf(e) -> the notes that speak for its file,
//       speaks(e, note) -> whether a note that names the property can mean this object too,
//       outsideOf(e) -> why this one object is outside the design}
function accountRows(entries, ctx, {rules, ruleOf = kind => rules[kind], outside: OUTSIDE, reportOf, parentReportOf, notesOf, speaks = () => true, outsideOf = () => null}) {
  const rows = new Map();
  const row = id => { if (!rows.has(id)) rows.set(id, {id, pass: true, gating: true, metric: {source: 0, held: 0, reported: 0, outside: 0, lost: 0, unmapped: 0, unplaced: 0}, detail: []}); return rows.get(id); };
  const tally = (id, how, what) => {
    const r = row(id);
    r.metric.source++; r.metric[how]++;
    if (how === "lost" || how === "unmapped") { r.pass = false; if (r.detail.length < 8) r.detail.push(what); }
  };
  for (const e of entries) {
    const spec = ruleOf(e.kind) || {}, rep = reportOf(e, null), parentRep = spec.parentTold && parentReportOf(e);
    let target = null, findError = null;
    try { target = spec.find ? spec.find(e, ctx) : null; } catch (error) { findError = String(error?.message || error); }
    if (target?.missing) target = {...target};
    const found = target && !target.missing;
    // The object.
    const objOut = spec.outsideKind || OUTSIDE[e.kind] || outsideOf(e);
    const objLost = !found && !(rep && (rep.status === "dropped" || rep.status === "approximated")) && !objOut;
    if (found) tally(e.kind, "held");
    else if (rep && (rep.status === "dropped" || rep.status === "approximated")) tally(e.kind, "reported");
    else if (objOut) tally(e.kind, "outside");
    else tally(e.kind, "lost", e.id + ": " + (findError || target?.missing || "not in the model, and the Import Report " + (rep ? "says " + rep.status : "has no row for it")));
    // Its fields.
    for (const [name, value] of Object.entries(e.fields)) {
      const id = e.kind + "." + name;
      if (objOut || spec.outside?.[name]) { tally(id, "outside"); continue; }
      let res;
      const fn = spec.fields?.[name];
      try { res = fn ? fn(value, e, ctx, target) : {unmapped: true}; } catch (error) { res = lost("check failed: " + String(error?.message || error)); }
      if (res.held) { tally(id, "held"); continue; }
      if (res.outside) { tally(id, "outside"); continue; }
      const own = reportOf(e, name);
      const told = res.told || (typeof spec.told === "function" ? spec.told(e, name) : spec.told?.[name]);
      // Dropped says it for every field; an approximation only for the property its reason or a note names.
      const says = s => s && (s.status === "dropped" || s.status === "approximated" && told && told.test(s.reason));
      if (says(own) || says(parentRep) || told && notesOf(e).some(t => told.test(t) && speaks(e, t))) { tally(id, "reported"); continue; }
      if (objLost) { tally(id, "unplaced"); continue; }  // its object is the failure; the object row counts it once
      const what = e.id + " " + name + "=" + JSON.stringify(value).slice(0, 60) + ": ";
      if (res.unmapped) tally(id, "unmapped", what + "unmapped: the census has no check for this field" + (own ? " [report: " + own.status + "]" : ""));
      else tally(id, "lost", what + (res.lost || "lost") + (own ? " [report: " + own.status + "]" : ""));
    }
  }
  return [...rows.values()];
}

module.exports = {TOL, close, closeP, angleDiff, rad, turn, flipY, placeWaffle, HELD, lost, outside, fmt, same, claim, outlineSegments, arcEnd, arcSweep, outlineWire,
  endsMatch, ringMatch, accountRows};
