"use strict";
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
// DRC violation markers on the board (loaded by drc-view.js).
//
// Quiet, click-driven feedback (Altium's hover pop-up over the board is what users found
// counter-intuitive, so it is off by default):
//   - Each violation draws a marker in its severity colour with a shape cue, so colour is not
//     the only signal: a ring for errors, a triangle for warnings, a dashed ring for waived
//     violations. Markers grow with zoom within an on-screen range (problem-marks.js), staying
//     smaller than a via close up, in thin strokes (problem-marks.js STROKE). Inside it an X marks a conflict between two objects (clearance, short, hole
//     to hole …), a dot a single-object rule (width, hole size, annular ring …).
//   - The objects involved get a subtle outline in the same colour at half strength; a dashed detail
//     line joins the two closest points.
//   - Footprint findings (Missing Courtyard) are listed, not drawn, until one is chosen (LISTED).
//   - Hovering a marker emphasises it and its objects a little, and writes one quiet line
//     in the status bar ("Clearance 0.186 < 0.2 mm · A2.2 ↔ Track A1 · click for details").
//     After a rest, the small problem card (problem-hover.js) says what it is beside the marker,
//     clear of the marker and its objects, and goes as soon as the pointer or the camera moves.
//   - Clicking a marker (or F8 / Shift+F8) opens the pinned Violation inspector in the
//     Properties pane (drc-inspector.js, lazy): rule, actual and required values, the objects,
//     Fix with a preview and Waive…. Escape or a click on empty board closes it.
//
// Markers follow layer visibility (a violation whose objects are all on hidden layers is
// not drawn) and the selection filter (filtered-out objects draw dimmed and ignore the
// pointer). View → Overlays → Problem markers hides them all (problem-marks.js). Choosing a violation in Messages zooms to it.

globalThis.WaffleDRCMarkers = (() => {
  const C = () => globalThis.WaffleNavCommon, A = () => globalThis.Waffle, R = () => globalThis.WaffleRules;
  // Canvas palette (problem-marks.js BOARD: the board canvas is dark in every theme). Severity first;
  // ring is the focus ring of the pinned violation, halo the dark edge that keeps glyphs readable on copper.
  const P = globalThis.WaffleProblemMarks, B = P.BOARD, S = P.STROKE, planFor = P.register();
  const COLORS = Object.freeze({error: B.error, warning: B.warning, waived: B.waived, halo: B.halo, ring: B.ring, dim: B.dim,
    overlay: B.error, marker: B.error, detail: B.error});
  // error | warning | waived. Waived rows come from drc-view.js with a `waived` waiver attached.
  const severity = v => v?.waived ? "waived" : v?.warning || v?.type === "unrouted" ? "warning" : "error";
  const RANK = {error: 3, warning: 2, waived: 1};
  const PAIRED = new Set(["clearance", "short", "holeToHole", "silkToSilk", "silkToMask", "boardOutlineClearance", "dfaSpacing", "returnPathVia", "diffPairsRouting", "componentClearance"]);
  // Findings about a footprint in the library rather than about its place on the board (Missing
  // Courtyard): every placement of the footprint would carry the same marker, so they stay in Messages
  // and draw on the board only while one is chosen there (focused).
  const LISTED = new Set(["courtyard"]);
  const listedOut = (v, focused) => LISTED.has(v.type) && v !== focused;

  // ------------------------------------------------------------------ geometry
  const glyph = v => v.otherId && v.otherId !== v.id || PAIRED.has(v.type) ? "x" : "o";
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function unionLine(pts, hw, b) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const px = pts[i][0], py = pts[i][1];
      if (px < x0) x0 = px; if (py < y0) y0 = py; if (px > x1) x1 = px; if (py > y1) y1 = py;
    }
    if (x0 === Infinity) return false;
    if (x0 - hw < b[0]) b[0] = x0 - hw; if (y0 - hw < b[1]) b[1] = y0 - hw;
    if (x1 + hw > b[2]) b[2] = x1 + hw; if (y1 + hw > b[3]) b[3] = y1 + hw;
    return true;
  }
  function unionCircle(x, y, r, b) {
    if (x - r < b[0]) b[0] = x - r; if (y - r < b[1]) b[1] = y - r;
    if (x + r > b[2]) b[2] = x + r; if (y + r > b[3]) b[3] = y + r;
  }
  function boxOf(s) {
    if (s.kind === "line") {
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      return unionLine(s.points, (s.width || 0) / 2, b) ? b : null;
    }
    if (s.kind === "circle") return [s.at[0] - s.r, s.at[1] - s.r, s.at[0] + s.r, s.at[1] + s.r];
    if (s.kind === "pad") { const r = Math.hypot(s.w, s.h) / 2; return [s.at[0] - r, s.at[1] - r, s.at[0] + r, s.at[1] + r]; }
    return s.box;
  }
  // Local footprint points and box cached per footprint definition (cleared when geometry() resets).
  function footprintPoints(fp, cache) {
    let entry = cache?.get(fp);
    if (entry !== undefined) return entry;
    const raw = [];
    for (const s of fp.shapes || []) {
      if (s.points) for (let i = 0; i < s.points.length; i++) raw.push(s.points[i][0], s.points[i][1]);
      else if (s.kind === "circle") raw.push(s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r);
      else raw.push(s.x, s.y);
    }
    for (const p of fp.pads || []) {
      const hw = p.w / 2, hh = p.h / 2, ang = (p.angle || 0) * Math.PI / 180;
      const c = Math.cos(ang), s = Math.sin(ang), m = p.mirror ? -1 : 1, px = p.x, py = p.y;
      for (let k = 0; k < 4; k++) {
        const cx = (k === 1 || k === 2 ? hw : -hw) * m, cy = k >= 2 ? hh : -hh;
        raw.push(cx * c - cy * s + px, cx * s + cy * c + py);
      }
    }
    for (const p of fp.pins || []) raw.push(p.x, p.y);
    const pts = Float64Array.from(raw);
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      const x = pts[i], y = pts[i + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
    }
    entry = {pts, box: x0 === Infinity ? null : [x0, y0, x1, y1]};
    cache?.set(fp, entry);
    return entry;
  }
  function partBox(doc, defs, item, def, partBoxes, defPts) {
    if (partBoxes?.has(item)) return partBoxes.get(item);
    let b = null;
    const fp = doc?.kind === "pcb" && def && !item.footprintName && !def.footprints?.length ? def.footprint : null;
    if (fp && !(fp.parts > 1 || fp.alternate || (Array.isArray(fp.displayModes) && fp.displayModes.length > 1))) {
      const {pts, box: lb} = footprintPoints(fp, defPts);
      if (!pts.length) b = Number.isFinite(item.x) && Number.isFinite(item.y) ? [item.x, item.y, item.x, item.y] : null;
      else if (!(item.angle || 0)) {
        if (lb && Number.isFinite(item.x) && Number.isFinite(item.y))
          b = item.mirror ? [-lb[2] + item.x, lb[1] + item.y, -lb[0] + item.x, lb[3] + item.y]
            : [lb[0] + item.x, lb[1] + item.y, lb[2] + item.x, lb[3] + item.y];
      } else {
        const ang = item.angle * Math.PI / 180, c = Math.cos(ang), s = Math.sin(ang), m = item.mirror ? -1 : 1, ox = item.x, oy = item.y;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let i = 0; i < pts.length; i += 2) {
          const u = pts[i] * m, y = pts[i + 1], wx = u * c - y * s + ox, wy = u * s + y * c + oy;
          if (!Number.isFinite(wx) || !Number.isFinite(wy)) continue;
          if (wx < x0) x0 = wx; if (wy < y0) y0 = wy; if (wx > x1) x1 = wx; if (wy > y1) y1 = wy;
        }
        b = x0 === Infinity ? null : [x0, y0, x1, y1];
      }
    } else b = C().itemBox(doc, defs, item);
    partBoxes?.set(item, b);
    return b;
  }
  function nearestPad(item, def, at, partPins) {
    if (!at || !def) return null;
    let best = null, bd = Infinity;
    try {
      let pins = partPins?.get(item);
      if (!pins) { pins = A().pins(item, def, "pcb"); partPins?.set(item, pins); }
      for (let i = 0; i < pins.length; i++) {
        const p = pins[i], d = near(p.at, at);
        if (d < bd) { bd = d; best = p; }
      }
    } catch { return null; }
    const reach = best ? Math.hypot(best.w || 0, best.h || 0) / 2 + 0.5 : 0;
    return best && bd <= reach ? best : null;
  }
  // The primitive of `item` a violation points at: tracks and vias themselves, the pad of a
  // part nearest the violation point, else the part's box.
  function shapeOf(doc, defs, item, at, partPins, partBoxes, defPts) {
    if (!item) return null;
    if (item.kind === "track" || Array.isArray(item.points) && item.points.length > 1 && !item.fill)
      return {kind: "line", points: item.points, width: item.width || 0, layer: item.layer || "Top", item, closed: !!item.closed};
    if (item.kind === "via") return {kind: "circle", at: [item.x, item.y], r: (item.diameter || .6) / 2, layer: "Multi", item};
    if (item.kind === "part") {
      const def = defs?.get?.(item.def), best = nearestPad(item, def, at, partPins);
      if (best) return {kind: "pad", at: best.at.slice(), w: best.w || best.diameter || .5, h: best.h || best.diameter || .5, angle: (best.angle || 0) + (item.angle || 0),
        shape: String(best.shape || "round").toLowerCase(), layer: best.drill > 0 ? "Multi" : best.layer || item.layer || "Top", item};
      const b = partBox(doc, defs, item, def, partBoxes, defPts);
      return b ? {kind: "box", box: b, layer: item.layer || "Top", item} : null;
    }
    if (Array.isArray(item.points) && item.points.length > 2) return {kind: "line", points: item.points, width: item.width || 0, layer: item.layer || "Top", item, closed: true};
    if (Number.isFinite(item.x)) { const r = Math.max(item.w || 0, item.h || 0, item.diameter || 0) / 2 || .3; return {kind: "circle", at: [item.x, item.y], r, layer: item.layer || "Top", item}; }
    return null;
  }
  function itemIndex(doc) {
    const ids = new Map();
    for (const i of doc.items) ids.set(i.id, i);
    return ids;
  }
  function shapes(doc, defs, v, ids = itemIndex(doc), partPins, partBoxes, defPts) {
    const out = [];
    const a = v.id && ids.get(v.id), b = v.otherId && v.otherId !== v.id && ids.get(v.otherId);
    const s1 = shapeOf(doc, defs, a, v.at || v.otherAt, partPins, partBoxes, defPts), s2 = shapeOf(doc, defs, b, v.otherAt || v.at, partPins, partBoxes, defPts);
    if (s1) out.push(s1); if (s2) out.push(s2);
    return out;
  }
  // World box of a violation: its objects and points.
  function boundsOf(all, v) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < all.length; i++) {
      const b = boxOf(all[i]);
      if (!b) continue;
      if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1];
      if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3];
    }
    const p0 = v.at, p1 = v.otherAt;
    if (p0) { if (p0[0] < x0) x0 = p0[0]; if (p0[1] < y0) y0 = p0[1]; if (p0[0] > x1) x1 = p0[0]; if (p0[1] > y1) y1 = p0[1]; }
    if (p1) { if (p1[0] < x0) x0 = p1[0]; if (p1[1] < y0) y0 = p1[1]; if (p1[0] > x1) x1 = p1[0]; if (p1[1] > y1) y1 = p1[1]; }
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }
  function box(doc, defs, v, ids) { return boundsOf(shapes(doc, defs, v, ids), v); }

  // ------------------------------------------------------------------ visibility and filter
  const shown = (s, hidden) => !hidden || !hidden.size || s.layer === "Multi" || !hidden.has(s.layer);
  const reaches = (box, view) => !view || box && box[0] <= view[2] && box[1] <= view[3] && box[2] >= view[0] && box[3] >= view[1];
  // {v, shapes, live} for each violation to draw; live is false for filtered-out objects.
  // `rev` (the editor's revision) keeps the findings' table between frames; `view` (a world box) leaves out
  // the rows that cannot reach it. owner: the pane's answers (eligibilityFor).
  function visibleList(doc, defs, list, o = {}, owner = null, kind = "active", pass = {}) {
    const t = tableOf(doc, defs, list, o, pass), out = [];
    if (!t) return out;
    const states = statesOf(owner, kind, t), {view = null, focused = null} = o;
    for (let k = 0; k < t.found.length; k++) {
      if (!t.drawn[k] || listedOut(t.found[k], focused) || !boxReaches(t, k, view)) continue;
      const state = stateAt(t, k, states, o);
      if (state !== HIDDEN) out.push(viewAt(t, k, state, o.hidden, pass));
    }
    return out;
  }
  const scoreFor = (v, state) => (state === LIVE ? 8 : 0) + (v.waived ? 0 : 4) + RANK[severity(v)];
  // A finding drawn with its objects: its row and what the pane shows of it.
  function viewAt(t, k, state, hidden, pass) {
    const row = rowAt(t, k, pass), v = row.v;
    return {v, shapes: hidden?.size ? row.all.filter(s => shown(s, hidden)) : row.all, live: state === LIVE, row,
      sev: severity(v), score: scoreFor(v, state), cross: glyph(v) === "x"};
  }
  // The journal proves which object geometry changed between two paints. A full rebuild also
  // replaces the per-list caches, including those belonging to inactive panes and waived rows.
  const outerOf = v => (globalThis.WaffleJournal?.outerOf ?? globalThis.WaffleFixedJournal?.outerOf)?.(v);
  const boards = new WeakMap();
  function geometry(doc, defs, rev) {
    const undo = rev != null && globalThis.WaffleJournal;
    const version = undo?.documentVersions?.(doc);
    const store = (version || !undo?.documentVersions && undo?.root?.()?.documents?.includes(doc)) ? undo : null;
    const prior = rev != null && boards.get(doc), outer = version ? outerOf(version) : store?.outer?.(), library = version?.library;
    const same = store && outer != null && prior && prior.items === doc.items && prior.length === doc.items.length &&
      prior.defs === defs && prior.store === store && prior.outer === outer && prior.library === library;
    if (same && version && prior.seq === version.seq && prior.seq >= version.floor) return prior;
    const ch = store?.recordedChanges?.(doc, prior?.seq);
    if (same && ch?.ids) {
      // A rename, replacement or ambiguous ID can change the last object an ID resolves to.
      let valid = !ch.ids.size || prior.ids.size === doc.items.length;
      for (const id of ch.ids) if (prior.ids.get(id) !== ch.items.get(id)) { valid = false; break; }
      if (valid) { prior.seq = ch.seq; return prior; }
    }
    const next = {items: doc.items, length: doc.items.length, ids: itemIndex(doc), lists: new WeakMap(), published: new WeakMap(), latest: {}, found: new WeakMap(),
      layers: [null, "Multi"], layerMap: new Map([["Multi", 1]]), defPts: new WeakMap(), defs, store, outer, library, seq: ch?.seq};
    if (rev != null) boards.set(doc, next);
    return next;
  }
  function makeRow(doc, defs, ids, v, partPins, partBoxes, defPts) {
    const all = shapes(doc, defs, v, ids, partPins, partBoxes, defPts);
    return {v, all, box: boundsOf(all, v), id: v.id, other: v.otherId, x: v.at?.[0], y: v.at?.[1], ox: v.otherAt?.[0], oy: v.otherAt?.[1],
      type: v.type, warning: v.warning, waived: v.waived, value: v.delay?.actual ?? v.actual};
  }
  // The row of a finding, made when it is drawn with its objects and kept with the finding (g.found: finding ->
  // {row, seq}, the journal place the row was last known right at) unless the journal moved one of its objects
  // since. A new publication is a new list, but the check keeps the finding objects it did not replace
  // (drc-view.js adopt()), and so their rows.
  function rowAt(t, k, pass) {
    const v = t.found[k], {g, doc} = t;
    // (the row of an object a drag moves stands for this pass alone)
    const passing = t.previewIds && (t.previewIds.has(v.id) || t.previewIds.has(v.otherId)), held = passing ? t.passing.get(v) : g.found.get(v);
    if (held && (passing || unmoved(g, doc, held, pass)) && current(held.row, v)) return held.row;
    const row = makeRow(doc, t.defs, t.ids, v, pass.pins ??= new Map(), pass.boxes ??= new Map(), g.defPts);
    (passing ? t.passing : g.found).set(v, {row, seq: g.seq});
    layerStats.rows++;
    return row;
  }
  function unmoved(g, doc, held, pass) {
    if (held.seq === g.seq) return true;
    const since = pass.since ??= new Map();
    let ids = since.get(held.seq);
    if (ids === undefined) since.set(held.seq, ids = g.store?.recordedChanges(doc, held.seq)?.ids ?? null);
    if (!ids || ids.has(held.row.id) || ids.has(held.row.other)) return false;
    held.seq = g.seq;
    return true;
  }
  // Whether a row still says what its finding does: DRC results can be reordered, replaced, or have
  // their points edited in place independently of the board.
  const samePoint = (p, x, y) => p ? x === p[0] && y === p[1] : x === undefined && y === undefined;
  const current = (r, v) => r.v === v && r.id === v.id && r.other === v.otherId && samePoint(v.at, r.x, r.y) && samePoint(v.otherAt, r.ox, r.oy) &&
    r.type === v.type && r.warning === v.warning && r.waived === v.waived && r.value === (v.delay?.actual ?? v.actual);
  // A board can hold a finding for every object, and a frame draws few of them with their objects: what a
  // list's findings share is kept in columns, a place per finding, and rows are made of those drawn (rowAt).
  //   found   the findings          drawn   0: a ratsnest line, not a marker
  //   box     the world box (NaN: none)     layer   the layers of its first and second object (0: none)
  //   print   where its points were         stamp   the pass that made the place (a pane's answers follow it)
  // places names the set of places; was and from, the set it was carried from and each finding's place there.
  // A list of the same findings in the same order (another publication, a drag preview) goes on in the columns it
  // finds: they say what the last table to write them does (columns.table), and an earlier one is not read again.
  const HIDDEN = 1, DIM = 2, LIVE = 3, NEAR = 64, LOG_MAX = 8;
  let stamps = 0, placeSets = 0;
  const makeColumns = (n, cap = n) => ({cap, drawn: new Uint8Array(cap), box: new Float64Array(4 * cap), layer: new Uint16Array(2 * cap), print: new Float64Array(cap), stamp: new Uint32Array(cap), log: [], logFloor: 0});
  const boxReaches = ({box}, k, view) => !view || box[k *= 4] <= view[2] && box[k + 1] <= view[3] && box[k + 2] >= view[0] && box[k + 3] >= view[1];
  const boxAt = (t, k) => {
    if (t.columns.table !== t) return box(t.doc, t.defs, t.found[k], t.ids);
    const at = t.box.subarray(4 * k, 4 * k + 4);
    return at[0] === at[0] ? [...at] : null;
  };
  // One number for the finding's points: any of them moved in place gives another.
  const pointPrint = ({at, otherAt}) => (at ? at[0] + at[1] * Math.SQRT2 : 1e6) + (otherAt ? (otherAt[0] + otherAt[1] * Math.E) * Math.PI : 1e7);
  // Each finding's place in the earlier list (-1: not there), or null when every one stands where it stood.
  // A publication keeps most findings in their order, so each is looked for just after the one before it, and
  // by an index of the earlier list only once many in a row are not found there.
  function placesIn(earlier, list) {
    const n = list.length;
    let k = 0, next = 0, missed = 0, index = null;
    if (earlier.length === n) { while (k < n && earlier[k] === list[k]) k++; if (k === n) return null; }
    const out = new Int32Array(n).fill(-1);
    for (k = 0; k < n; k++) {
      let j = -1;
      if (index) j = index.get(list[k]) ?? -1;
      else {
        for (let w = next, end = Math.min(next + NEAR, earlier.length); w < end; w++) if (earlier[w] === list[k]) { j = w; break; }
        if (j >= 0) missed = 0;
        else if (++missed > NEAR) { index = new Map(); for (let i = 0; i < earlier.length; i++) if (earlier[i]) index.set(earlier[i], i); k -= missed; continue; }
      }
      if (j >= 0) { out[k] = j; next = j + 1; }
    }
    return out;
  }
  function addSlotId(map, id, k) {
    if (!id) return;
    const cur = map.get(id);
    if (cur === undefined) map.set(id, k);
    else if (typeof cur === "number") { if (cur !== k) map.set(id, [cur, k]); }
    else cur.push(k);
  }
  function removeSlotId(map, id, k) {
    const cur = id && map.get(id);
    if (cur === k) { map.delete(id); return; }
    if (!Array.isArray(cur)) return;
    const i = cur.indexOf(k);
    if (i >= 0) { cur.splice(i, 1); if (!cur.length) map.delete(id); else if (cur.length === 1) map.set(id, cur[0]); }
  }
  function recordColumnLog(columns, at, slots) {
    columns.log.push({at, slots});
    if (columns.log.length > LOG_MAX) columns.logFloor = columns.log.shift().at;
  }
  function ensureSlotMaps(c) {
    if (c.slotOf) return c;
    const slotOf = c.slotOf = new Map(), byItemId = c.byItemId = new Map();
    for (let k = 0; k < c.found.length; k++) {
      const v = c.found[k];
      if (!v) continue;
      slotOf.set(v, k); addSlotId(byItemId, v.id, k);
      if (v.otherId && v.otherId !== v.id) addSlotId(byItemId, v.otherId, k);
    }
    return c;
  }
  function refreshDirtySlots(t, dirty, stamp, pass, out) {
    if (!dirty?.size) return;
    const touched = new Set();
    for (const id of dirty) {
      const slots = t.byItemId.get(id);
      if (slots === undefined) continue;
      if (typeof slots === "number") touched.add(slots);
      else for (let i = 0; i < slots.length; i++) touched.add(slots[i]);
    }
    for (const k of touched) {
      const v = t.found[k];
      if (!v) continue;
      const draws = v.type !== "unrouted" ? 1 : 0, print = draws && pointPrint(v);
      t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = stamp;
      if (draws) place(t, k, v, pass);
      out.push(k);
    }
  }
  function makeInPlaceTable(c, doc, defs, g, ids, list, publication, liveCount) {
    const columns = c.columns;
    return {doc, defs, g, ids, seq: g.seq, preview: null, previewIds: null, publication, passing: null, columns,
      drawn: columns.drawn, box: columns.box, layer: columns.layer, print: columns.print, stamp: columns.stamp,
      found: c.found, cap: columns.cap, liveCount, list, slotOf: c.slotOf, byItemId: c.byItemId,
      places: c.places, was: c.was, from: c.from};
  }
  // In-place incremental update for committed published tables given a small journal edit or exact tail-append delta.
  function patchTable(c, doc, defs, g, ids, list, publication, dirty, kind, stamp, pass) {
    if (dirty?.size > 256) return null;
    if (c.publication === publication && c.list === list && dirty?.size) {
      ensureSlotMaps(c);
      const t = makeInPlaceTable(c, doc, defs, g, ids, list, publication, c.liveCount), changedSlots = [];
      refreshDirtySlots(t, dirty, stamp, pass, changedSlots);
      recordColumnLog(c.columns, stamp, changedSlots);
      return t;
    }
    const delta = kind === "waived" ? publication.waivedDelta : publication.delta;
    if (!delta?.exact || !delta.tail || delta.from !== c.list) return null;
    const gone = delta.gone, added = delta.added, replaced = delta.replaced || [], n = list.length, nextLen = c.found.length + added.length;
    if (nextLen > c.cap || (nextLen - n) * 3 > c.cap || gone.length + added.length + replaced.length > Math.max(64, c.found.length >> 2)) return null;
    ensureSlotMaps(c);
    const goneSlots = new Array(gone.length), goneSet = new Set();
    for (let i = 0; i < gone.length; i++) {
      const k = c.slotOf.get(gone[i]);
      if (k === undefined || goneSet.has(k)) return null;
      goneSlots[i] = k; goneSet.add(k);
    }
    const repSlots = replaced.length ? new Array(replaced.length) : null, addSeen = new Set();
    for (let i = 0; i < replaced.length; i++) {
      const [old, next] = replaced[i], ok = c.slotOf.get(old), nk = c.slotOf.get(next);
      if (ok === undefined || !goneSet.has(ok) || addSeen.has(next) || (nk !== undefined && !goneSet.has(nk))) return null;
      repSlots[i] = ok; addSeen.add(next);
    }
    for (let i = 0; i < added.length; i++) {
      const v = added[i], k = c.slotOf.get(v);
      if (addSeen.has(v) || (k !== undefined && !goneSet.has(k))) return null;
      addSeen.add(v);
    }
    const t = makeInPlaceTable(c, doc, defs, g, ids, list, publication, n), changedSlots = [], movedData = new Map();
    for (const v of addSeen) {
      const k = c.slotOf.get(v);
      if (k !== undefined && !dirty?.has(v.id) && !dirty?.has(v.otherId))
        movedData.set(v, [t.drawn[k], t.print[k], t.layer[2 * k], t.layer[2 * k + 1], t.box[4 * k], t.box[4 * k + 1], t.box[4 * k + 2], t.box[4 * k + 3]]);
    }
    for (let i = 0; i < gone.length; i++) {
      const v = gone[i], k = goneSlots[i];
      removeSlotId(t.byItemId, v.id, k);
      if (v.otherId && v.otherId !== v.id) removeSlotId(t.byItemId, v.otherId, k);
      t.slotOf.delete(v); t.found[k] = null; t.drawn[k] = 0; t.stamp[k] = stamp;
      changedSlots.push(k);
    }
    refreshDirtySlots(t, dirty, stamp, pass, changedSlots);
    const fill = (k, v) => {
      t.found[k] = v; t.slotOf.set(v, k);
      addSlotId(t.byItemId, v.id, k);
      if (v.otherId && v.otherId !== v.id) addSlotId(t.byItemId, v.otherId, k);
      const saved = movedData.get(v);
      if (saved) {
        t.drawn[k] = saved[0]; t.print[k] = saved[1]; t.stamp[k] = stamp;
        t.layer[2 * k] = saved[2]; t.layer[2 * k + 1] = saved[3];
        t.box[4 * k] = saved[4]; t.box[4 * k + 1] = saved[5]; t.box[4 * k + 2] = saved[6]; t.box[4 * k + 3] = saved[7];
      } else {
        const draws = v && v.type !== "unrouted" ? 1 : 0, print = draws && pointPrint(v);
        t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = stamp;
        if (draws) place(t, k, v, pass);
      }
      changedSlots.push(k);
    };
    for (let i = 0; i < replaced.length; i++) fill(repSlots[i], replaced[i][1]);
    for (let i = 0; i < added.length; i++) fill(t.found.length, added[i]);
    recordColumnLog(c.columns, stamp, changedSlots);
    return t;
  }
  // Only live DRC publications carry a snapshot identity. Ad-hoc lists may change entries in place.
  function tableOf(doc, defs, list, {rev = null, preview = null, publication = null, pushed = null}, pass) {
    if (!list?.length) return null;
    // Some hosts expose a live drag without identifying the objects it moves: skip the committed board cache without wiping it.
    if (preview === true) { rev = null; preview = null; }
    const g = geometry(doc, defs, rev), lists = publication ? g.published : g.lists, held = lists.get(list)?.columns.table, kind = list[0]?.waived ? "waived" : "active";
    if (publication && held?.publication === publication && held.seq === g.seq && !preview && !held.preview && !pushed?.length) return held;
    // The places of this list, or those of the publication before it, unless the journal cannot say what moved since.
    let c = held || publication && g.latest[kind] || null;
    const changed = c && c.seq !== g.seq ? g.store?.recordedChanges(doc, c.seq) : null;
    if (c && c.seq !== g.seq && !changed?.ids) c = null;
    const previewIds = preview instanceof Set || pushed?.length
      ? new Set([...(preview instanceof Set ? preview : []), ...(pushed || []).map(i => i?.id).filter(Boolean)]) : null;
    const dirty = previewIds || c?.previewIds ? new Set([...(changed?.ids || []), ...(c?.previewIds || []), ...(previewIds || [])]) : changed?.ids;
    const pushedMap = pushed?.length ? new Map(pushed.filter(i => i?.id).map(i => [i.id, i])) : null;
    const ids = pushedMap?.size ? {get: id => pushedMap.get(id) ?? g.ids.get(id)} : g.ids;
    const n = list.length, stamp = ++stamps, committed = !!(publication && !preview && !previewIds && !pushed?.length);
    if (committed && c && c === g.latest[kind] && !c.preview && !c.previewIds) {
      const patched = patchTable(c, doc, defs, g, ids, list, publication, dirty, kind, stamp, pass);
      if (patched) { lists.set(list, patched); patched.columns.table = patched; g.latest[kind] = patched; return patched; }
    }
    const densePrev = c && c.liveCount === c.found.length;
    const from = c && !publication?.batch ? placesIn(c.found, list) : null;
    const stay = !!(c && !publication?.batch && densePrev && !from && !(previewIds && !c.previewIds));
    const cap = stay ? c.columns.cap : (committed && n >= 64 ? Math.max(n + 64, n + (n >> 2)) : n);
    const columns = stay ? c.columns : makeColumns(n, cap), {drawn, box, layer, print: prints, stamp: stamped} = columns;
    const found = stay ? c.found : list.slice();
    const t = {doc, defs, g, ids, seq: g.seq, preview, previewIds, publication, passing: previewIds && new Map(), columns, drawn, box, layer, print: prints, stamp: stamped,
      cap, liveCount: n, list, slotOf: stay ? c.slotOf : null, byItemId: stay ? c.byItemId : null,
      ...(stay ? {found, places: c.places, was: c.was, from: c.from} : {found, places: ++placeSets, was: c?.places, from})};
    const changedSlots = stay ? [] : null;
    for (let k = 0; k < n; k++) {
      const v = list[k], j = stay ? k : from ? from[k] : -1, draws = v && v.type !== "unrouted" ? 1 : 0, print = draws && pointPrint(v);
      if (j >= 0 && c.drawn[j] === draws && (!draws || c.print[j] === print && !dirty?.has(v.id) && !dirty?.has(v.otherId))) {
        if (stay) continue;
        t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = c.stamp[j];
        t.layer[2 * k] = c.layer[2 * j]; t.layer[2 * k + 1] = c.layer[2 * j + 1];
        for (let m = 0; m < 4; m++) t.box[4 * k + m] = c.box[4 * j + m];
        continue;
      }
      t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = stamp;
      if (draws) place(t, k, v, pass);
      if (changedSlots) changedSlots.push(k);
    }
    if (changedSlots) recordColumnLog(columns, stamp, changedSlots);
    lists.set(list, t); columns.table = t;
    if (committed) g.latest[kind] = t;
    return t;
  }
  function layerCode(g, name) {
    let code = g.layerMap.get(name);
    if (code === undefined) { code = g.layers.push(name) - 1; g.layerMap.set(name, code); }
    return code;
  }
  function placeItem(t, item, at, pass, b) {
    if (!item) return null;
    if (item.kind === "track" || Array.isArray(item.points) && item.points.length > 1 && !item.fill) { unionLine(item.points, (item.width || 0) / 2, b); return item.layer || "Top"; }
    if (item.kind === "via") { unionCircle(item.x, item.y, (item.diameter || .6) / 2, b); return "Multi"; }
    if (item.kind === "part") {
      const def = t.defs?.get?.(item.def), best = nearestPad(item, def, at, pass.pins ??= new Map());
      if (best) {
        unionCircle(best.at[0], best.at[1], Math.hypot(best.w || best.diameter || .5, best.h || best.diameter || .5) / 2, b);
        return best.drill > 0 ? "Multi" : best.layer || item.layer || "Top";
      }
      const pb = partBox(t.doc, t.defs, item, def, pass.boxes ??= new Map(), t.g.defPts);
      if (!pb) return null;
      if (pb[0] < b[0]) b[0] = pb[0]; if (pb[1] < b[1]) b[1] = pb[1]; if (pb[2] > b[2]) b[2] = pb[2]; if (pb[3] > b[3]) b[3] = pb[3];
      return item.layer || "Top";
    }
    if (Array.isArray(item.points) && item.points.length > 2) { unionLine(item.points, (item.width || 0) / 2, b); return item.layer || "Top"; }
    if (Number.isFinite(item.x)) { unionCircle(item.x, item.y, Math.max(item.w || 0, item.h || 0, item.diameter || 0) / 2 || .3, b); return item.layer || "Top"; }
    return null;
  }
  const PLACE_BOX = [0, 0, 0, 0];
  function place(t, k, v, pass) {
    const b = PLACE_BOX;
    b[0] = Infinity; b[1] = Infinity; b[2] = -Infinity; b[3] = -Infinity;
    const a = v.id && t.ids.get(v.id), other = v.otherId && v.otherId !== v.id && t.ids.get(v.otherId);
    const l1 = placeItem(t, a, v.at || v.otherAt, pass, b);
    const l2 = placeItem(t, other, v.otherAt || v.at, pass, b);
    const p0 = v.at, p1 = v.otherAt;
    if (p0) { if (p0[0] < b[0]) b[0] = p0[0]; if (p0[1] < b[1]) b[1] = p0[1]; if (p0[0] > b[2]) b[2] = p0[0]; if (p0[1] > b[3]) b[3] = p0[1]; }
    if (p1) { if (p1[0] < b[0]) b[0] = p1[0]; if (p1[1] < b[1]) b[1] = p1[1]; if (p1[0] > b[2]) b[2] = p1[0]; if (p1[1] > b[3]) b[3] = p1[1]; }
    const off = 4 * k;
    if (b[0] === Infinity) { t.box[off] = t.box[off + 1] = t.box[off + 2] = t.box[off + 3] = NaN; }
    else { t.box[off] = b[0]; t.box[off + 1] = b[1]; t.box[off + 2] = b[2]; t.box[off + 3] = b[3]; }
    t.layer[2 * k] = l1 ? layerCode(t.g, l1) : 0;
    t.layer[2 * k + 1] = l2 ? layerCode(t.g, l2) : 0;
  }
  // A pane's answers for a table's findings (0: not asked yet), kept while the pane's filters are (owner,
  // eligibilityFor): carried to the next publication's places, and asked again where a pass made a place anew.
  function statesOf(owner, kind, t) {
    if (!t) return null;
    const old = owner?.states[kind], n = t.found.length, cap = t.cap || n, same = old?.places === t.places && old.bytes.length >= cap;
    const bytes = same ? old.bytes : new Uint8Array(cap);
    if (same) {
      if (old.at !== stamps) {
        const log = t.columns.log;
        if (t.columns.logFloor <= old.at && log.length) {
          for (let i = 0; i < log.length; i++) {
            if (log[i].at <= old.at) continue;
            const slots = log[i].slots;
            for (let j = 0; j < slots.length; j++) bytes[slots[j]] = 0;
          }
        } else {
          for (let k = 0; k < n; k++) if (t.stamp[k] > old.at) bytes[k] = 0;
        }
      }
    } else if (old && t.from && old.places === t.was)
      for (let k = 0; k < n; k++) if (t.from[k] >= 0 && t.stamp[k] <= old.at) bytes[k] = old.bytes[t.from[k]];
    if (owner) owner.states[kind] = {places: t.places, bytes, at: stamps};
    return bytes;
  }
  // Whether the pane shows a finding: not when every object of it is on a hidden layer, and dimmed when the
  // selection filter takes none of them.
  function picksId(t, selectable, id) {
    try { return selectable(t.ids.get(id)) !== false; } catch { return true; }
  }
  function stateAt(t, k, states, {hidden = null, selectable = null}) {
    const s = states[k];
    if (s) return s;
    const a = t.layer[2 * k], b = t.layer[2 * k + 1];
    if (!a && !b) return states[k] = LIVE;
    if (hidden?.size) {
      const layers = t.g.layers;
      const aShown = a && (layers[a] === "Multi" || !hidden.has(layers[a]));
      const bShown = b && (layers[b] === "Multi" || !hidden.has(layers[b]));
      if (!aShown && !bShown) return states[k] = HIDDEN;
    }
    if (!selectable) return states[k] = LIVE;
    const v = t.found[k];
    return states[k] = (a && picksId(t, selectable, v.id)) || (b && picksId(t, selectable, v.otherId)) ? LIVE : DIM;
  }
  const itemGeoSig = i => i.id + ":" + (i.points ? JSON.stringify(i.points) : [i.x, i.y, i.angle, i.w, i.h].join(","));
  function context(host, doc, defs, frame) {
    const opts = frame.options, edit = globalThis.WafflePCBEdit, filter = edit?.filters?.pcb, O = globalThis.WaffleDRCOnline, fs = opts && frame.selectable;
    const drag = (!opts || opts.transientGeometry) && host?.drag?.(), dp = drag && (drag.preview || host?.dragPreview?.());
    const affected = drag ? (O?.dragItems ? O.dragItems(drag, doc, host?.selection?.()) : drag.translation?.affected || (drag.item ? [drag.item] : [])) : [];
    const pushed = dp ? (O?.dragOverlay ? O.dragOverlay(dp) : dp.pushed?.length ? dp.pushed : null) : null;
    const preview = drag?.before ? (affected.length || pushed?.length || dp?.hidden?.length ? new Set([...affected.map(i => i.id), ...(pushed || []).map(i => i.id), ...(dp?.hidden || [])].filter(Boolean)) : true) : null;
    const previewKey = !drag?.before ? null : preview === true ? true
      : affected.length + (pushed?.length || 0) <= 64 ? [...affected, ...(pushed || [])].map(itemGeoSig).join(";") + "|" + (dp?.hidden ? [...dp.hidden].join(",") : "")
      : drag.lastDelta ? drag.lastDelta.join(",") + "|" + affected.length + "|" + (pushed?.length || 0) : Symbol();
    let hidden = null;
    if (!fs) try { hidden = host?.hiddenLayers?.() || null; } catch { /* no visibility provider */ }
    const layers = !fs && host?.captureViewState?.()?.layers, f = JSON.stringify(filter);
    return {preview, pushed, previewKey, hidden: fs ? opts.hidden : hidden,
      selectable: fs ? (i => frame.selectable(i, doc, opts, defs) && (!filter || edit.allows(i, filter, "pcb"))) : host?.selectable && (i => host.selectable(i)),
      visual: fs ? [opts.layer, opts.layerMode, f] : layers ? [layers.active, layers.mode, f] : null};
  }

  // ------------------------------------------------------------------ drawing
  function padPath(ctx,s,grow){
    const L=WaffleResolvedLand,land=L.geometry(s),g=land&&WaffleLandContours.expand(land,grow);
    ctx.beginPath();
    if(!g)return;
    ctx.save();ctx.translate(s.at[0],s.at[1]);ctx.rotate(Waffle.rad(g.angle));
    if(g.shape==="circle")ctx.arc(0,0,g.w/2,0,Math.PI*2);
    else if(g.shape==="ellipse"&&ctx.ellipse)ctx.ellipse(0,0,g.w/2,g.h/2,0,0,Math.PI*2);
    else if(g.shape==="rect")ctx.rect(-g.w/2,-g.h/2,g.w,g.h);
    else if(g.r>0&&ctx.roundRect)ctx.roundRect(-g.w/2,-g.h/2,g.w,g.h,g.r);
    else{
      const pts=WaffleLandContours.outline(g);
      ctx.moveTo(...pts[0]);for(let i=1;i<pts.length;i++)ctx.lineTo(...pts[i]);ctx.closePath();
    }
    ctx.restore();
  }
  // A subtle outline around an offending primitive: a soft band along tracks, a thin ring
  // around pads and vias, a dashed box around a part. Hovered or pinned: a little stronger.
  // Half strength at rest: the marker already says where; the ring only says which object.
  const OUTLINE_ALPHA = .5;
  function outline(ctx, s, px, color, hot) {
    ctx.strokeStyle = color; ctx.setLineDash([]);
    if (s.kind === "line") {
      ctx.globalAlpha *= hot ? .5 : .3;
      ctx.lineWidth = (s.width || 0) + (hot ? 6 : 4) * px; ctx.beginPath(); ctx.moveTo(s.points[0][0], s.points[0][1]);
      for (let k = 1; k < s.points.length; k++) ctx.lineTo(s.points[k][0], s.points[k][1]);
      if (s.closed) ctx.closePath();
      ctx.stroke();
      return;
    }
    ctx.globalAlpha *= hot ? 1 : OUTLINE_ALPHA; ctx.lineWidth = (hot ? 2 : 1) * px;
    if (s.kind === "circle") { ctx.beginPath(); ctx.arc(s.at[0], s.at[1], Math.max(s.r, 3 * px) + 1.5 * px, 0, Math.PI * 2); ctx.stroke(); }
    else if (s.kind === "pad") { padPath(ctx, s, 1.5 * px); ctx.stroke(); }
    else if (s.kind === "box") { ctx.setLineDash([5 * px, 3 * px]); ctx.strokeRect(s.box[0], s.box[1], s.box[2] - s.box[0], s.box[3] - s.box[1]); ctx.setLineDash([]); }
  }
  // One severity outline and one interior. Sparse markers and retained batches both append them.
  function appendMarkerBorder(path, at, r, sev) {
    if (sev === "warning") {
      const h = r * 1.2;
      path.moveTo(at[0], at[1] - h); path.lineTo(at[0] + h * .95, at[1] + h * .62); path.lineTo(at[0] - h * .95, at[1] + h * .62); path.closePath();
    } else { path.moveTo(at[0] + r, at[1]); path.arc(at[0], at[1], r, 0, Math.PI * 2); }
  }
  function appendMarkerInterior(path, at, r, sev, px, cross) {
    const inner = sev === "warning" ? r * .45 : r * .5, cy = sev === "warning" ? at[1] + r * .12 : at[1];
    if (cross) { const k = inner * .9; path.moveTo(at[0] - k, cy - k); path.lineTo(at[0] + k, cy + k); path.moveTo(at[0] + k, cy - k); path.lineTo(at[0] - k, cy + k); }
    else { const d = Math.max(r * .22, 1.2 * px); path.moveTo(at[0] + d, cy); path.arc(at[0], cy, d, 0, Math.PI * 2); }
  }
  // The marker outline for a severity: ring (error), triangle (warning), ring drawn dashed (waived).
  // z: P.size() for the frame's scale (the marker's radius and stroke factor).
  function drawMarker(ctx, v, at, z, {hot = false, pinned = false, live = true} = {}) {
    const px = z.px, w = z.w, sev = severity(v), r = z.r * (hot || pinned ? 1.2 : 1), color = live ? COLORS[sev] : COLORS.dim;
    if (pinned) { ctx.lineWidth = 1.5 * px * w; ctx.strokeStyle = COLORS.ring; ctx.beginPath(); ctx.arc(at[0], at[1], r + 4 * px * w, 0, Math.PI * 2); ctx.stroke(); }
    ctx.setLineDash(sev === "waived" ? [2.5 * px * w, 2 * px * w] : []);
    ctx.beginPath(); appendMarkerBorder(ctx, at, r, sev);
    ctx.lineWidth = S.halo * px * w; ctx.strokeStyle = COLORS.halo; ctx.stroke();
    ctx.lineWidth = (hot || pinned ? S.hot : S.line) * px * w; ctx.strokeStyle = color; ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color; ctx.strokeStyle = color;
    const cross = glyph(v) === "x" && sev !== "waived";
    ctx.beginPath(); appendMarkerInterior(ctx, at, r, sev, px, cross); if (cross) ctx.stroke(); else ctx.fill();
  }
  const fmtVal = (x, unit, u) => { try { return R().units.formatValue(x, unit, u, true); } catch { return u != null ? String(Math.round((+x) * 100) / 100) + u : (+x).toFixed(3) + " mm"; } };
  function valueText(v, unit) {
    if (v.delay) return (v.delay.actual).toFixed(v.what === "Phase skew" ? 2 : 1) + " ps";
    if (v.actual == null) return "";
    return fmtVal(v.actual, unit, v.unit);
  }
  const LOD_ROWS = 250, PADDING = P.MAX * 4 + 12;
  // Layer and selection eligibility, kept against the pane's filters: a byte per finding (statesOf). An edit
  // or a DRC reply asks again only about the findings it changed. Newly exposed findings are resolved only
  // when their world bounds reach the current viewport. The exact scale and viewport still decide every cell
  // winner and draw order.
  // One state per pane, held under its board as well (pane -> board -> state): the stamp names the board,
  // so a closed board the pane last showed is not kept alive by the pane, which outlives it.
  const paneEligibility = new WeakMap();
  function eligibilityFor(canvas, stamp, doc, seq) {
    if (!canvas || !stamp) return null;
    const old = paneEligibility.get(canvas)?.get(doc);
    if (old?.stamp.length === stamp.length && stamp.every((v, i) => v === old.stamp[i])) {
      if (old.seq !== seq) {
        // An object the journal recorded may now answer the pane's filter differently: forget its
        // answer, or every answer when the journal cannot say which objects changed.
        const changed = old.seq != null && seq != null ? globalThis.WaffleJournal?.recordedChanges?.(doc, old.seq) : null;
        if (changed?.ids && changed.items) for (const id of changed.ids) { const item = changed.items.get(id); if (item) old.allowed.delete(item); }
        else old.allowed = new WeakMap();
        old.seq = seq;
      }
      return old;
    }
    const state = {stamp, seq, states: {}, allowed: new WeakMap(), index: null};
    paneEligibility.set(canvas, new WeakMap([[doc, state]]));
    return state;
  }
  // No active findings (the waived ones may still draw): one list, so its plan is kept between calls.
  const NONE = Object.freeze([]);
  function markerPlan(doc, defs, list, o, frame) {
    if (o.host) o = {...o, ...context(o.host, doc, defs, frame)};
    // A board opened from a folder and not yet edited has no journal yet: its clean folder's verified versions
    // keep the plan (as drc-view.js reads them), or every frame would make the rows of every finding again.
    const U = globalThis.WaffleJournal, v = U?.documentVersions?.(doc) ?? U?.verifiedDocumentVersions?.(doc, o.host?.project?.());
    // The painter and the pointer must describe the same board with the same key: a board with no
    // waived findings has no waived list, whichever way a caller spells that.
    const pKey = o.previewKey ?? (o.pushed?.length ? o.pushed : o.preview instanceof Set ? o.preview : null);
    const outer = v && outerOf(v);
    const input = o.publication && v && o.preview !== true && (o.visual || !o.selectable) && !o.view ?
      [doc, o.publication, list, o.waived || null, defs, v.seq, v.floor, outer, v.library, v.pours,
        pKey, ...(o.visual || []), ...(o.hidden || [])] : null;
    const stamp = input && [...input, o.focused, o.hover];
    return planFor(doc, frame, stamp, () => {
      // Eligibility outlives a publication and an edit: only the pane's filters reset it.
      const eligibility = input && eligibilityFor(frame.canvas, [doc, defs, outer, v.library, ...(o.visual || []), ...(o.hidden || [])], doc, v.seq);
      const q = {...o, view: o.view || frame.worldViewport?.(null, PADDING)};
      if (o.selectable && (eligibility || o.publication && (list?.length || 0) + (o.waived?.length || 0) > LOD_ROWS)) {
        const allowed = eligibility?.allowed || new Map();
        q.selectable = item => {
          if (!allowed.has(item)) allowed.set(item, o.selectable(item));
          return allowed.get(item);
        };
      }
      const cell = P.pcbCell(frame);
      const z = P.size(frame.scale, "pcb");
      if (cell) { const cp = coarsePlan(doc, defs, list, q, frame, z, cell, eligibility || {states: {}}); return o.preview ? {...cp, preview: true} : cp; }
      if (eligibility) eligibility.index = null;
      const pass = {}, rows = visibleList(doc, defs, list, q, eligibility, "active", pass);
      const waived = visibleList(doc, defs, o.waived, q, eligibility, "waived", pass);
      const overview = rows.length + waived.length > LOD_ROWS && !!frame.worldToScreen;
      const detail = overview ? null : detailMarks(rows, waived, o, z, frame.scale);
      return {rows, waived, overview, ...(o.preview ? {preview: true} : null), ...(overview ? overviewMarks(rows, waived, o, z, frame.scale) : {marks: detail})};
    });
  }
  function overlay(doc, defs, list, o = {}) {
    const paint = (ctx, a) => {
      const plan = markerPlan(doc, defs, list, o, a);
      const {rows} = plan;
      if (!(plan.hasRows ?? (rows.length || plan.waived.length))) return;
      const clip = a.area && a.worldViewport?.(a.area, PADDING);
      if (plan.overview) {
        // A damage strip uses the whole view's cell winners and outline style order.
        const strips = clip && (a.damageRects?.length > 1 ? a.damageRects.map(rect => a.worldViewport(rect, PADDING)) : [clip]);
        const retain = !plan.preview && (!plan.cell || plan.grouped);
        if (!retain || !retainedOverview(ctx, a, plan, o)) drawOverview(ctx, a, rows, o, plan, strips);
        return;
      }
      if (!clip) drawRows(ctx, a, rows, o, plan.marks);
      else drawRows(ctx, a, rows.filter(r => reaches(r.row.box, clip)), o,
        plan.marks.filter(({at: [x, y]}) => x >= clip[0] && x <= clip[2] && y >= clip[1] && y <= clip[3]));
    };
    paint.panDamage = (frame, dx, dy) => {
      if (!P.pcbCell(frame) || (list?.length || 0) + (o.waived?.length || 0) < 2) return [];
      const radius = P.hit(P.size(frame.scale, "pcb").screen * 1.2) + 2;
      const {clustered, index} = markerPlan(doc, defs, list, o, frame);
      return P.groupPanDamage(clustered, frame, index.at, index.score, radius, dx, dy);
    };
    return paint;
  }
  // A whole-frame overview is drawn into a transparent layer kept per canvas, then composited.
  // Every whole frame takes this path, so a frame that reuses the layer (same rows, camera,
  // hover and focus) equals one that redraws it: ~1,000 markers cost one image copy instead of
  // their strokes. When an edit rebuilds a few rows, only the pixel rows of their old and new
  // areas are redrawn, from the markers that reach them: a stroke path's antialiasing can depend
  // on its other contours along a scanline (up to a pixel's whole coverage), much less above or
  // below it: Chrome's patched rows stay within two levels of a whole layer (canvas-damage.js). The
  // layer is redrawn whole once frames have stopped for 250 ms. Gesture strips (`area`) draw directly; the exact
  // frame after the gesture uses the layer.
  let layers = new WeakMap();
  const PREFIX = 13, PATCH_ROWS = 16, layerStats = {whole: 0, patched: 0, reused: 0, rows: 0}, held = new Set();
  // Hidden markers keep no surfaces (they count against the browser's canvas memory).
  function releaseLayers() { for (const c of held) c.width = c.height = 1; held.clear(); layers = new WeakMap(); }
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  function retainedOverview(ctx, a, plan, o) {
    const target = ctx.canvas, m = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
    if (a.area || !m || !target?.width || !target.height || typeof OffscreenCanvas !== "function" || globalThis.WaffleCanvasGPU?.overlays?.()) return false;
    // A cell plan draws its cells' glyphs and, with their objects, the findings that stand alone or are inspected.
    const {rows, waived} = plan, first = plan.cell ? "cells" : waived.length;
    const key = [target.width, target.height, m.a, m.b, m.c, m.d, m.e, m.f, a.scale, ctx.globalAlpha, o.focused, o.hover, first];
    const items = plan.cell ? [...plan.outlines, ...plan.single.map(m => m.row), ...plan.inspect] : [...waived, ...rows];
    // A paired finding can switch from one visible primitive to the other at the same shape count.
    for (const r of items) key.push(r.row, r.live, r.shapes.length === r.row.all.length ? null : r.shapes[0]);
    if (plan.cell) for (const m of plan.ordinary) key.push(m.at[0], m.at[1], markerStyle(m));
    let L = layers.get(target);
    const changed = L && !L.stale ? changedRows(L, key) : null;
    if (!changed || changed.length) {
      let c = L?.canvas;
      try { c ||= new OffscreenCanvas(target.width, target.height); } catch { return false; }
      held.add(c);
      if (c.width !== target.width) c.width = target.width;
      if (c.height !== target.height) c.height = target.height;
      const g = c.getContext("2d");
      if (!g) return false;
      // A new group can retire an unchanged singleton's entire outline, including remote track geometry.
      const patched = !plan.cell && !!changed && patchLayer(g, a, m, ctx.globalAlpha, L.items, items, changed, waived.length, o, plan);
      layerStats[patched ? "patched" : "whole"]++;
      if (!patched) {
        g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, c.width, c.height);
        g.setTransform(m); g.globalAlpha = ctx.globalAlpha;
        drawOverview(g, a, rows, o, plan);
        g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1;
      }
      if (L?.timer) clearTimeout(L.timer);
      layers.set(target, L = {canvas: c, key, items, inexact: patched || !!(changed && L.inexact), stale: false, used: 0, timer: 0});
    } else layerStats.reused++;
    L.used = clock();
    if (L.inexact) settleLayer(L);
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = "source-over";
    ctx.drawImage(L.canvas, 0, 0);
    ctx.restore();
    return true;
  }
  // The rows (indices into the layer's items) whose entries changed: [] for none, null when the
  // camera, focus or list length changed or more than PATCH_ROWS rows did (the layer is redrawn).
  function changedRows(L, key) {
    if (L.key.length !== key.length) return null;
    for (let n = 0; n < PREFIX; n++) if (L.key[n] !== key[n]) return null;
    const out = [];
    for (let n = PREFIX; n < key.length; n++) {
      if (L.key[n] === key[n]) continue;
      const j = (n - PREFIX) / 3 | 0;
      if (out.at(-1) !== j) out.push(j);
      if (out.length > PATCH_ROWS) return null;
    }
    return out;
  }
  // Redraws the old and new areas of the changed rows into the layer; false when it cannot.
  function patchLayer(g, a, m, alpha, before, after, changed, waivedCount, o, plan) {
    const z = P.size(a.scale, "pcb");
    const grow = Math.max(40, z.screen + Math.SQRT2 * overviewCell(z) + 6) / a.scale, boxes = [];
    for (const j of changed) for (const r of [before[j], after[j]]) {
      const b = r?.row?.box;
      if (!b) return false;
      boxes.push([b[0] - grow, b[1] - grow, b[2] + grow, b[3] + grow]);
    }
    const W = g.canvas.width, H = g.canvas.height;
    // Whole rows of pixels: a stroke path's antialiasing can change along the scanlines of an edit.
    const bands = boxes.map(b => {
      const ys = [];
      for (const x of [b[0], b[2]]) for (const y of [b[1], b[3]]) ys.push(m.b * x + m.d * y + m.f);
      return [Math.max(0, Math.floor(Math.min(...ys))), Math.min(H, Math.ceil(Math.max(...ys)))];
    }).filter(([y, b]) => b > y).sort((p, q) => p[0] - q[0]), rects = [];
    for (const [y, b] of bands) { const last = rects.at(-1); if (last && y <= last[3]) last[3] = Math.max(last[3], b); else rects.push([0, y, W, b]); }
    if (rects.reduce((n, r) => n + r[3] - r[1], 0) > H * .35) return false;
    let scratch;
    try { scratch = new OffscreenCanvas(W, H); } catch { return false; }
    const s = scratch.getContext("2d");
    if (!s) return false;
    // Project the padded box on both axes, since the view may be rotated.
    const span = q => { const ys = []; for (const x of [q[0] - grow, q[2] + grow]) for (const y of [q[1] - grow, q[3] + grow]) ys.push(m.b * x + m.d * y + m.f); return [Math.min(...ys), Math.max(...ys)]; };
    const spans = after.map(r => r.row.box ? span(r.row.box) : null);
    for (const [x, y, r, b] of rects) {
      const pick = (from, to) => { const out = []; for (let k = from; k < to; k++) { const q = spans[k]; if (q && q[0] <= b && q[1] >= y) out.push(after[k]); } return out; };
      s.setTransform(1, 0, 0, 1, 0, 0); s.clearRect(0, 0, W, H);
      s.setTransform(m); s.globalAlpha = alpha;
      const rows = pick(waivedCount, after.length), waived = pick(0, waivedCount), included = new Set([...rows, ...waived]);
      drawOverview(s, a, rows, o, plan, null, r => included.has(r));
      s.setTransform(1, 0, 0, 1, 0, 0); s.globalAlpha = 1;
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalAlpha = 1; g.clearRect(x, y, r - x, b - y);
      g.drawImage(scratch, x, y, r - x, b - y, x, y, r - x, b - y);
    }
    scratch.width = scratch.height = 1;
    return true;
  }
  // Once frames have stopped for 250 ms the layer is redrawn whole on the next frame.
  function settleLayer(L) {
    if (L.timer || typeof setTimeout !== "function") return;
    const check = () => {
      const quiet = clock() - L.used;
      if (quiet < 250) { L.timer = setTimeout(check, 260 - quiet); return; }
      L.timer = 0; L.stale = true;
      globalThis.WaffleNavHost?.redraw?.();
    };
    L.timer = setTimeout(check, 260);
  }
  // Close markers merged (problem-marks.js cluster): errors outrank warnings, warnings waived ones.
  const RANK_OF = {error: 0, warning: 1, waived: 2}, atOf = r => r.v.at || r.v.otherAt;
  // A cell's findings, by their places in the index: the best of those the pane shows (rep, drawn at its
  // anchor), how many they are, and span, the world box of their anchors, the only places the glyph can be drawn.
  class CellGroup {
    constructor(index, bin, i) {
      const at = index.at(i);
      this.index = index; this.bin = bin; this.first = this.rep = i; this.at = at; this.score = index.score(i); this.count = 1;
      this.span = [at[0], at[1], at[0], at[1]];
      this.own = null;
    }
    add(i) {
      const at = this.index.at(i), score = this.index.score(i), s = this.span;
      if (at[0] < s[0]) s[0] = at[0]; else if (at[0] > s[2]) s[2] = at[0];
      if (at[1] < s[1]) s[1] = at[1]; else if (at[1] > s[3]) s[3] = at[1];
      if (score > this.score) { this.rep = i; this.at = at; this.score = score; }
      this.count++;
    }
    get members() { return {length: this.count, [Symbol.iterator]: () => this.walk()}; }
    // In list order; own: the places of a cell that a chosen listed finding joined.
    *walk() {
      const {index, bin, own} = this;
      if (own) for (const i of own) { if (index.shown(i)) yield i; }
      else for (let i = bin.first; i >= 0; i = index.next[i]) if (index.shown(i)) yield i;
    }
  }
  // Every finding of the active list, then of the waived one, by the world cell of its anchor. The cells hold
  // for the publication, whatever the camera shows; which of them a view admits is cellGroups'.
  // When active/waived updated in place within capacity (stable slots), only the changed slots' bins are updated.
  const HOME_LISTED = 1, HOME_ANCHORLESS = 2;
  function bisect(arr, val) { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < val) lo = mid + 1; else hi = mid; } return lo; }
  function editSorted(arr, val, add) { const i = bisect(arr, val); if (add) { if (arr[i] !== val) arr.splice(i, 0, val); } else if (arr[i] === val) arr.splice(i, 1); }
  function unlinkBin(bin, i, next) {
    let prev = -1, cur = bin.first;
    while (cur >= 0 && cur !== i) { prev = cur; cur = next[cur]; }
    if (cur !== i) return;
    if (prev < 0) bin.first = next[i]; else next[prev] = next[i];
    if (bin.last === i) bin.last = prev;
    next[i] = -1;
  }
  function linkBinSorted(bin, i, next) {
    if (bin.first < 0) { bin.first = bin.last = i; next[i] = -1; return; }
    if (i > bin.last) { next[bin.last] = i; bin.last = i; next[i] = -1; return; }
    let prev = -1, cur = bin.first;
    while (cur >= 0 && cur < i) { prev = cur; cur = next[cur]; }
    if (prev < 0) bin.first = i; else next[prev] = i;
    next[i] = cur; if (cur < 0) bin.last = i;
  }
  function refreshBin(index, bin) {
    const {next, count} = index, a = bin.bounds;
    a[0] = Infinity; a[1] = Infinity; a[2] = -Infinity; a[3] = -Infinity; bin.witness = -1;
    let group = null;
    for (let i = bin.first; i >= 0; i = next[i]) {
      const t = i < count ? index.active : index.waived, m = 4 * (i < count ? i : i - count), b = t.box;
      if (b[m] < a[0]) a[0] = b[m]; if (b[m + 1] < a[1]) a[1] = b[m + 1]; if (b[m + 2] > a[2]) a[2] = b[m + 2]; if (b[m + 3] > a[3]) a[3] = b[m + 3];
      if (group !== undefined) {
        if (!index.state(i)) group = undefined;
        else if (index.shown(i)) group = group ? (group.add(i), group) : new CellGroup(index, bin, i);
      }
    }
    bin.group = group;
  }
  function patchCellIndex(prior, active, waived, states, waivedStates, cell) {
    const count = prior.count, changed = new Set();
    if (active) for (const e of active.columns.log) if (e.at > prior.stamp) for (let j = 0; j < e.slots.length; j++) changed.add(e.slots[j]);
    if (waived) for (const e of waived.columns.log) if (e.at > prior.stamp) for (let j = 0; j < e.slots.length; j++) changed.add(count + e.slots[j]);
    prior.active = active; prior.waived = waived; prior.states = states; prior.waivedStates = waivedStates; prior.stamp = stamps;
    if (!changed.size) return prior;
    const {columns, cells, next, anchorless, listed, slotHome} = prior, dirtyBins = new Set();
    for (const i of changed) {
      const home = slotHome[i];
      if (home === HOME_LISTED) editSorted(listed, i, false);
      else if (home === HOME_ANCHORLESS) editSorted(anchorless, i, false);
      else if (home) { unlinkBin(home, i, next); dirtyBins.add(home); }
      slotHome[i] = null; next[i] = -1;
      const t = i < count ? active : waived, k = i < count ? i : i - count;
      if (!t || k >= t.found.length || !t.drawn[k] || !t.found[k]) continue;
      if (LISTED.has(t.found[k].type)) { editSorted(listed, i, true); slotHome[i] = HOME_LISTED; continue; }
      const at = prior.at(i);
      if (!at) { editSorted(anchorless, i, true); slotHome[i] = HOME_ANCHORLESS; continue; }
      const x = Math.floor(at[0] / cell), y = Math.floor(at[1] / cell);
      let column = columns.get(x); if (!column) columns.set(x, column = new Map());
      let bin = column.get(y);
      if (!bin) { bin = {x, y, cellIdx: cells.length, first: -1, last: -1, witness: -1, bounds: [Infinity, Infinity, -Infinity, -Infinity], group: null, relevant: false}; column.set(y, bin); cells.push(bin); }
      linkBinSorted(bin, i, next); slotHome[i] = bin; dirtyBins.add(bin);
    }
    for (const bin of dirtyBins) {
      if (bin.first < 0) {
        const column = columns.get(bin.x); if (column) { column.delete(bin.y); if (!column.size) columns.delete(bin.x); }
        const ci = bin.cellIdx; if (ci >= 0) { const last = cells.pop(); if (ci < cells.length) { cells[ci] = last; last.cellIdx = ci; } bin.cellIdx = -1; }
      } else refreshBin(prior, bin);
    }
    return prior;
  }
  function cellIndex(owner, active, waived, cell) {
    const prior = owner.index;
    if (prior?.active === active && prior.waived === waived && prior.cell === cell) return prior;
    const activePlaces = active?.places || 0, waivedPlaces = waived?.places || 0;
    const activeCap = active?.cap || active?.found.length || 0, waivedCap = waived?.cap || waived?.found.length || 0;
    const states = statesOf(owner, "active", active), waivedStates = statesOf(owner, "waived", waived);
    if (prior && prior.cell === cell && prior.activePlaces === activePlaces && prior.waivedPlaces === waivedPlaces &&
        prior.activeCap === activeCap && prior.waivedCap === waivedCap &&
        (!active || active.columns.logFloor <= prior.stamp) && (!waived || waived.columns.logFloor <= prior.stamp))
      return patchCellIndex(prior, active, waived, states, waivedStates, cell);
    const count = activeCap, total = count + waivedCap;
    const next = new Int32Array(total).fill(-1), slotHome = new Array(total).fill(null);
    const columns = new Map(), cells = [], anchorless = [], listed = [];
    const index = owner.index = {
      active, waived, states, waivedStates, activePlaces, waivedPlaces, activeCap, waivedCap, stamp: stamps,
      cell, cells, columns, count, next, slotHome, anchorless, listed,
      v: i => i < count ? index.active.found[i] : index.waived.found[i - count],
      at: i => { const v = index.v(i); return v.at || v.otherAt; },
      state: i => i < count ? index.states[i] : index.waivedStates[i - count],
      shown: i => index.state(i) !== HIDDEN,
      score: i => scoreFor(index.v(i), index.state(i)),
      box: i => i < count ? boxAt(index.active, i) : boxAt(index.waived, i - count),
      reaches: (i, view) => i < count ? boxReaches(index.active, i, view) : boxReaches(index.waived, i - count, view),
      ask: (i, o) => (i < count ? stateAt(index.active, i, index.states, o) : stateAt(index.waived, i - count, index.waivedStates, o)) !== HIDDEN,
      view: (i, o, pass) => i < count ? viewAt(index.active, i, index.states[i], o.hidden, pass) : viewAt(index.waived, i - count, index.waivedStates[i - count], o.hidden, pass)
    };
    const placeInto = (t, base) => {
      if (!t) return;
      for (let k = 0, len = t.found.length; k < len; k++) {
        if (!t.drawn[k] || !t.found[k]) continue;
        const i = base + k;
        if (LISTED.has(t.found[k].type)) { listed.push(i); slotHome[i] = HOME_LISTED; continue; }
        const at = index.at(i);
        if (!at) { anchorless.push(i); slotHome[i] = HOME_ANCHORLESS; continue; }
        const x = Math.floor(at[0] / cell), y = Math.floor(at[1] / cell);
        let column = columns.get(x); if (!column) columns.set(x, column = new Map());
        let bin = column.get(y);
        if (!bin) { bin = {x, y, cellIdx: cells.length, first: i, last: i, witness: -1, bounds: [Infinity, Infinity, -Infinity, -Infinity], group: null, relevant: false}; column.set(y, bin); cells.push(bin); }
        else { next[bin.last] = i; bin.last = i; }
        slotHome[i] = bin;
        if (bin.group !== undefined) {
          if (!index.state(i)) bin.group = undefined;
          else if (index.shown(i)) bin.group = bin.group ? (bin.group.add(i), bin.group) : new CellGroup(index, bin, i);
        }
        const b = t.box, m = 4 * k, a = bin.bounds;
        if (b[m] < a[0]) a[0] = b[m]; if (b[m + 1] < a[1]) a[1] = b[m + 1]; if (b[m + 2] > a[2]) a[2] = b[m + 2]; if (b[m + 3] > a[3]) a[3] = b[m + 3];
      }
    };
    placeInto(active, 0);
    placeInto(waived, count);
    return index;
  }
  // The cells a view admits (one with a finding whose own box reaches it), and the findings without an anchor.
  function cellGroups(index, o) {
    const {cells, columns, cell, count, next, anchorless, listed} = index, {view} = o, groups = [], loose = [];
    const gather = (bin, order) => {
      let group = null;
      for (const i of order) if (index.ask(i, o)) { if (group) group.add(i); else group = new CellGroup(index, bin, i); }
      return group;
    };
    const chain = function* (i) { for (; i >= 0; i = next[i]) yield i; };
    for (const bin of cells) {
      bin.relevant = false;
      if (!reaches(bin.bounds, view)) continue;
      if (bin.witness < 0 || !index.reaches(bin.witness, view)) {
        bin.witness = bin.first;
        while (bin.witness >= 0 && !index.reaches(bin.witness, view)) bin.witness = next[bin.witness];
        if (bin.witness < 0) continue;
      }
      bin.relevant = true;
      if (bin.group === undefined) bin.group = gather(bin, chain(bin.first));
      if (bin.group) groups.push(bin.group);
    }
    // The focused listed finding, if any, joins its cell for this plan only (a new group object: the
    // cached cell group stays without it).
    const focus = o.focused && LISTED.has(o.focused.type) ? listed.find(i => index.v(i) === o.focused) ?? -1 : -1;
    let hasRows = false;
    if (focus >= 0) {
      const at = index.at(focus), bin = at && columns.get(Math.floor(at[0] / cell))?.get(Math.floor(at[1] / cell));
      if (bin?.relevant || index.reaches(focus, view)) {
        if (!at) { if (index.ask(focus, o)) { hasRows = true; if (focus < count) loose.push(focus); } }
        else {
          const own = [...(bin ? chain(bin.first) : []), focus].sort((a, b) => a - b), group = gather(bin, own);
          const slot = bin ? groups.indexOf(bin.group) : -1;
          if (slot >= 0) groups.splice(slot, 1);
          if (group) { group.own = own; groups.push(group); }
        }
      }
    }
    // A hidden early member must not reorder a cell ahead of an earlier
    // eligible member in another cell. Ties follow active rows then waivers.
    groups.sort((a, b) => a.first - b.first);
    hasRows ||= groups.length > 0;
    for (const i of anchorless) {
      if (!index.reaches(i, view) || !index.ask(i, o)) continue;
      hasRows = true;
      if (i < count) loose.push(i);
    }
    return {groups, loose, hasRows};
  }
  function coarsePlan(doc, defs, list, o, frame, z, cell, owner) {
    const pass = {}, active = tableOf(doc, defs, list, o, pass), exceptions = tableOf(doc, defs, o.waived, o, pass);
    const index = cellIndex(owner, active, exceptions, cell), {groups, loose, hasRows} = cellGroups(index, o);
    const view = i => index.view(i, o, pass), outlines = loose.map(view);
    const ordinary = [], single = [], inspected = [];
    const inspect = [], clustered = [], reach = P.hit(z.screen * 1.2);
    const mark = (row, i, members) => ({row, score: row.score, v: row.v, at: index.at(i), live: row.live,
      members, reach, n: 1, hot: row.v === o.hover, pinned: row.v === o.focused});
    // A glyph alone needs no row: its finding, and what the pane says of it.
    const glyphOf = i => { const v = index.v(i), score = index.score(i); return {v, score, live: score >= 8, cross: glyph(v) === "x"}; };
    const sought = [o.hover, o.focused].map(v => v && atOf({v})).filter(Boolean).map(at => columnCell(at, cell));
    let distant = false;
    const screen = P.screenBox(frame);
    for (const group of groups) {
      if (group.count === 1) {
        const row = view(group.rep), m = mark(row, group.rep, group.members);
        if (m.hot || m.pinned) { inspect.push(row); inspected.push(m); }
        else { single.push(m); if (!row.v.waived) outlines.push(row); }
        continue;
      }
      // A group is in the plan when an object of a member reaches the view, but its glyph is drawn at a
      // member's anchor. With every anchor outside the padded view the glyph is off screen at this
      // camera and at the one a pan step came from: the group keeps its representative, and has no
      // pan damage. On a board of long tracks and pours most groups in a close view are like this,
      // and looking for a visible member would project each of theirs.
      const near = reaches(group.span, o.view);
      if (near) clustered.push(group); else distant = true;
      const best = near ? P.visibleWinner(group, frame, index.at, index.score, 0, 0, screen) : group.rep, v = index.v(best);
      if (v !== o.hover && v !== o.focused) ordinary.push(mark(glyphOf(best), best, group.members));
      if (sought.length && sought.includes(columnCell(group.at, cell))) for (const i of group.members) {
        const w = index.v(i);
        if (w !== o.hover && w !== o.focused) continue;
        const row = view(i);
        inspect.push(row); inspected.push(mark(row, i, group.members));
      }
    }
    // Painting singles first and sorting group styles by severity keeps overlap ties deterministic,
    // even when a proxy changes at a distant edge. The picker uses this same order.
    ordinary.sort((a, b) => markerStyle(a) - markerStyle(b));
    inspected.sort((a, b) => Number(a.pinned) - Number(b.pinned));
    return {index, hasRows, overview: true, cell, grouped: distant || clustered.length > 0, clustered, ordinary, single, outlines, inspected, inspect,
      marks: [...single, ...ordinary, ...inspected]};
  }
  const columnCell = (at, cell) => Math.floor(at[0] / cell) + "," + Math.floor(at[1] / cell);
  const mergeAt = (rows, scale) => P.cluster(rows, atOf, scale, "pcb", r => RANK_OF[severity(r.v)]);
  function detailMarks(rows, waived, o, z, scale) {
    const asMark = c => {
      const f = c.members.find(r => r.v === o.focused), row = f || c.rep, v = row.v;
      const hot = c.members.some(m => m.v === o.hover), pinned = !!f;
      return {row, v, members: c.members, at: f ? atOf(f) : c.at,
        live: row.live, n: c.members.length, hot, pinned, reach: P.hit(z.screen * 1.2)};
    };
    const live = mergeAt([...rows.filter(r => r.live), ...waived.filter(r => r.live)], scale).map(asMark);
    const dim = mergeAt([...waived.filter(r => !r.live), ...rows.filter(r => !r.live)], scale).map(asMark);
    const marks = [...live.filter(m => m.v.waived), ...dim, ...live.filter(m => !m.v.waived)];
    return [...marks.filter(m => !m.hot && !m.pinned), ...marks.filter(m => m.hot || m.pinned)];
  }
  function drawRows(ctx, a, rows, o, marks) {
    const {scale} = a, px = 1 / scale, z = P.size(scale, "pcb"), hotRows = [];
    const ordered = rows.filter(r => r.v === o.focused || r.v === o.hover ? (hotRows.push(r), false) : true).concat(hotRows);
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    // Offending primitives: a subtle outline; hovered or pinned ones a little stronger (drawn last).
    const drawn = new Set();
    for (const {v, shapes: sh, live} of ordered) {
      const hot = v === o.focused || v === o.hover;
      for (const s of sh) {
        const k = (s.item?.id || "") + (s.kind === "pad" ? "@" + s.at[0] + "," + s.at[1] : "") + (hot ? "!" : "");
        if (drawn.has(k)) continue; drawn.add(k);
        ctx.save(); ctx.globalAlpha = live ? 1 : .5; outline(ctx, s, px, live ? COLORS[severity(v)] : COLORS.dim, hot); ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
    // Detail lines between the two closest points, one per violation.
    for (const {v, live} of ordered) {
      if (!(v.otherAt && v.at && near(v.at, v.otherAt) > 1e-6)) continue;
      const hot = v === o.hover || v === o.focused;
      ctx.globalAlpha = live ? (hot ? 1 : .6) : .35; ctx.strokeStyle = COLORS[severity(v)]; ctx.lineWidth = (hot ? 1.5 : 1) * px; ctx.setLineDash([4 * px, 3 * px]);
      ctx.beginPath(); ctx.moveTo(v.at[0], v.at[1]); ctx.lineTo(v.otherAt[0], v.otherAt[1]); ctx.stroke(); ctx.setLineDash([]);
    }
    for (const m of marks) {
      const {v, at, live, hot, pinned} = m;
      ctx.globalAlpha = v.waived ? .75 : live ? 1 : .45;
      drawMarker(ctx, v, at, z, {hot, pinned, live});
      P.count(ctx, a, at[0], at[1], z, m.n, {ink: live ? COLORS[severity(v)] : COLORS.dim, halo: COLORS.halo});
      // The pinned (inspected) violation carries its measured value; the others stay quiet.
      const text = pinned && live ? valueText(v, o.unit || "mm") : "";
      if (text) {
        ctx.save(); ctx.translate(at[0] + z.r * 1.92, at[1] - z.r * 1.56); ctx.scale(px, px);
        if (P.mirrored(ctx, a)) ctx.scale(-1, 1);
        ctx.font = "600 " + Math.round(Math.max(11, z.screen * 1.1)) + "px system-ui, sans-serif"; ctx.textBaseline = "bottom";
        ctx.lineWidth = 3; ctx.strokeStyle = COLORS.halo; ctx.strokeText(text, 0, 0); ctx.fillStyle = COLORS.ring; ctx.fillText(text, 0, 0);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    }
    ctx.restore();
  }
  // The overview of many violations: one marker per cell of 12 px or more (it widens as markers grow
  // with zoom; the most severe, live first) and every
  // stroke style batched into one path, so a frame costs a few dozen canvas calls instead of
  // thousands. Pads outline as rings. The hovered and pinned violations draw in full on top.
  const overviewCell = z => Math.max(12, z.screen * 1.7);
  function markerBorders(path, st, r) {
    for (const at of st.list) appendMarkerBorder(path, at, r, st.sev);
  }
  function markerGlyphs(path, st, r, px) {
    for (const at of st.list) appendMarkerInterior(path, at, r, st.sev, px, st.x);
  }
  // A track outline may move while every marker stays in place until DRC publishes again.
  // Retain one pair of world-space paths per style. The ordered, filtered cell winners decide
  // reuse on every paint, including a pan strip, zoom, waiver, hover or selection filter change.
  const markerPaths = new WeakMap();
  function pathsFor(ctx, key, st, r, px) {
    if (!ctx.canvas || typeof Path2D !== "function") return null;
    let styles = markerPaths.get(ctx);
    if (!styles) markerPaths.set(ctx, styles = new Map());
    const prev = styles.get(key);
    if (prev?.r === r && prev.xy.length === 2 * st.list.length &&
        st.list.every((at, i) => prev.xy[2 * i] === at[0] && prev.xy[2 * i + 1] === at[1])) return prev;
    const border = new Path2D(), glyph = new Path2D(), xy = [];
    markerBorders(border, st, r); markerGlyphs(glyph, st, r, px);
    for (const at of st.list) xy.push(at[0], at[1]);
    const next = {border, glyph, xy, r};
    styles.set(key, next);
    return next;
  }
  const severityAt = [null, "waived", "warning", "error"];
  const markerStyle = ({score, row}) => (score << 1) + Number(row.cross);
  const padKeys = new WeakMap();
  function outlineKey(shape, published) {
    const id = String(shape.item?.id || "");
    if (shape.kind !== "pad") return id;
    if (!published) return id + "@" + shape.at[0] + "," + shape.at[1];
    let key = padKeys.get(shape);
    if (key === undefined) padKeys.set(shape, key = id + "@" + shape.at[0] + "," + shape.at[1]);
    return key;
  }
  function overviewMarks(rows, waived, o, z, scale) {
    const priority = r => r.score + (r.v === o.focused ? 32 : r.v === o.hover ? 16 : 0);
    const cells = P.cells([...waived, ...rows], atOf, scale, overviewCell(z), priority);
    const ordinary = [], hot = [], reach = P.hit(z.screen * 1.2);
    for (const c of cells) {
      const row = c.rep, v = row.v, pinned = v === o.focused, hovered = v === o.hover;
      c.row = row; c.v = v; c.live = row.live; c.reach = reach;
      c.score &= 15; c.n = c.members.length; c.pinned = pinned; c.hot = hovered;
      (pinned || hovered ? hot : ordinary).push(c);
    }
    return {marks: [...ordinary, ...hot], ordinary, hot, onTop: new Set(hot.map(m => m.row))};
  }
  function drawOverview(ctx, a, rows, o, plan, strips = null, included = null) {
    const px = 1 / a.scale, hot = [], drawn = new Set();
    const lineStyles = new Map(), fixedStyles = [], groups = [], z = P.size(a.scale, "pcb");
    const inDamage = row => (!included || included(row)) && (!strips || strips.some(box => reaches(row.row.box, box)));
    // An ordinary glyph is ink around its anchor only (no count, no value), well inside a strip's
    // padding: a strip takes the glyphs anchored in it, not every glyph whose objects reach it. On a
    // board of long tracks and pours those are most of the view, and the strip is a few pixels.
    const glyphIn = m => {
      if (included && !included(m.row)) return false;
      if (!strips) return true;
      const x = m.at[0], y = m.at[1];
      for (const s of strips) if (x >= s[0] && x <= s[2] && y >= s[1] && y <= s[3]) return true;
      return false;
    };
    if (plan.cell) {
      if (plan.outlines.length || plan.single.length)
        drawRows(ctx, a, plan.outlines.filter(inDamage), o, plan.single.filter(glyphIn));
      drawOverviewGlyphs(ctx, z, px, plan.ordinary, glyphIn);
      if (plan.inspected.length) drawRows(ctx, a, plan.inspect.filter(inDamage), o, plan.inspected.filter(m => inDamage(m.row)));
      return;
    }
    // Even a clipped outline fixes its style's place in the stroke order.
    const push = (slots, slot, kind, color, alpha, width, shape, draw) => {
      let group = slots[slot];
      if (!group) { group = slots[slot] = {kind, color, alpha, width, list: []}; groups.push(group); }
      if (draw) group.list.push(shape);
    };
    for (const r of rows) {
      const {v, live, sev} = r;
      if (plan.hot.length && plan.onTop.has(r)) { if (inDamage(r)) hot.push(r); continue; }
      const tag = live ? r.score & 3 : 0, color = live ? COLORS[sev] : COLORS.dim;
      const draw = inDamage(r);
      for (const shape of r.shapes) {
        const key = outlineKey(shape, o.publication);
        if (drawn.has(key)) continue; drawn.add(key);
        if (shape.kind === "line") {
          const width = (shape.width || 0) + 4 * px;
          let slots = lineStyles.get(width);
          if (!slots) lineStyles.set(width, slots = []);
          push(slots, tag, "line", color, r.live ? .3 : .15, width, shape, draw);
        } else {
          const box = shape.kind === "box";
          push(fixedStyles, tag + (box ? 4 : 0), box ? "box" : "ring", color, r.live ? OUTLINE_ALPHA : OUTLINE_ALPHA / 2, px, shape, draw);
        }
      }
      if (v.otherAt && v.at && near(v.at, v.otherAt) > 1e-6) push(fixedStyles, tag + 8, "detail", color, live ? .6 : .35, px, v, draw);
    }
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.setLineDash([]);
    for (const g of groups) {
      if (!g.list.length) continue;
      ctx.globalAlpha = g.alpha; ctx.strokeStyle = g.color; ctx.lineWidth = g.width; ctx.beginPath();
      if (g.kind === "line") for (const s of g.list) { ctx.moveTo(s.points[0][0], s.points[0][1]); for (let k = 1; k < s.points.length; k++) ctx.lineTo(s.points[k][0], s.points[k][1]); if (s.closed) ctx.closePath(); }
      else if (g.kind === "ring") for (const s of g.list) {
        const r = (s.kind === "pad" ? Math.hypot(s.w, s.h) / 2 : Math.max(s.r, 3 * px)) + 1.5 * px;
        ctx.moveTo(s.at[0] + r, s.at[1]); ctx.arc(s.at[0], s.at[1], r, 0, Math.PI * 2);
      }
      else if (g.kind === "box") { ctx.setLineDash([5 * px, 3 * px]); for (const s of g.list) ctx.rect(s.box[0], s.box[1], s.box[2] - s.box[0], s.box[3] - s.box[1]); }
      else { ctx.setLineDash([4 * px, 3 * px]); for (const v of g.list) { ctx.moveTo(v.at[0], v.at[1]); ctx.lineTo(v.otherAt[0], v.otherAt[1]); } }
      ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();
    drawOverviewGlyphs(ctx, z, px, plan.ordinary, glyphIn);
    if (plan.hot.length) drawRows(ctx, a, hot, o, plan.hot.filter(m => inDamage(m.row)));
  }
  // Markers by style: halo, outline and glyph, each one path.
  function drawOverviewGlyphs(ctx, z, px, ordinary, glyphIn) {
    if (!ordinary.length) return;
    ctx.save(); ctx.lineCap = "round"; ctx.lineJoin = "round";
    const styles = new Map();
    for (const mark of ordinary) {
      const {row, score, at} = mark;
      const rank = score & 3, sev = severityAt[rank];
      const live = row.live, waived = !(score & 4), x = row.cross, key = markerStyle(mark);
      let st = styles.get(key);
      if (!st) styles.set(key, st = {sev, x: x && sev !== "waived", live, waived, list: []});
      if (glyphIn(mark)) st.list.push(at);
    }
    const {r, w} = z;
    for (const [key, st] of styles) {
      if (!st.list.length) continue;
      const paths = pathsFor(ctx, key, st, r, px), color = st.live ? COLORS[st.sev] : COLORS.dim;
      ctx.globalAlpha = st.waived ? .75 : st.live ? 1 : .45;
      ctx.setLineDash(st.sev === "waived" ? [2.5 * px * w, 2 * px * w] : []);
      if (!paths) { ctx.beginPath(); markerBorders(ctx, st, r); }
      ctx.lineWidth = S.halo * px * w; ctx.strokeStyle = COLORS.halo;
      if (paths) ctx.stroke(paths.border); else ctx.stroke();
      ctx.lineWidth = S.line * px * w; ctx.strokeStyle = color;
      if (paths) ctx.stroke(paths.border); else ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = color;
      if (paths) { if (st.x) ctx.stroke(paths.glyph); else ctx.fill(paths.glyph); }
      else { ctx.beginPath(); markerGlyphs(ctx, st, r, px); if (st.x) ctx.stroke(); else ctx.fill(); }
    }
    ctx.restore();
  }
  const revOf = host => { try { return host?.revision?.() ?? null; } catch { return null; } };
  // Whether a small exact change of a board's published findings can show in one of its panes. left: those no longer
  // published, came: those that are, or that moved in the list (drc-view.js diffLists). A finding shows where its box
  // reaches a pane's view, and in an overview where the box of its cell does: the cell draws a finding alone in it with
  // its objects. True when a place is not known. The box of a finding that came unseen is kept for when it leaves.
  const CHANGE_MAX = 64, unseen = new WeakMap();
  function changeShows(host, doc, left, came) {
    if (left.length + came.length > CHANGE_MAX) return true;
    const defs = host.defs(), g = geometry(doc, defs, revOf(host)), arrived = came.map(v => box(doc, defs, v, g.ids));
    const boxes = arrived.concat(left.map(v => {
      const t = g.latest[v.waived ? "waived" : "active"], k = !t || t.columns.table !== t ? -1 : t.slotOf ? t.slotOf.get(v) ?? -1 : t.found.indexOf(v);
      return k < 0 ? unseen.get(v) : boxAt(t, k);
    }));
    for (const {docId, view, canvas} of host.panes?.() || []) if (docId === doc.id) {
      const seen = view?.worldViewport?.(null, PADDING), cells = () => paneEligibility.get(canvas)?.get(doc)?.index;
      if (!seen || boxes.some(b => !b || reaches(b, seen)) || P.pcbCell({scale: view.scale?.(), worldToScreen: view.worldToScreen}) && boxes.some(b => cellsReach(cells(), b, seen))) return true;
    }
    came.forEach((v, k) => unseen.set(v, arrived[k])); return false;
  }
  function cellsReach(index, b, view) {
    const [x0, y0, x1, y1] = b.map(n => Math.floor(n / index?.cell));
    if (!((x1 - x0 + 1) * (y1 - y0 + 1) <= CHANGE_MAX)) return true; // (also without an index)
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) if (reaches(index.columns.get(x)?.get(y)?.bounds, view)) return true;
    return false;
  }
  // drc-view.js renderer: null when markers are off.
  function renderFor(host, doc, list, {focused = null, hover = null, waived = null, publication = null, preview = false} = {}) {
    if (!list?.length && !waived?.length && boards.has(doc)) boards.get(doc).latest = {};
    if (!P.visible()) { releaseLayers(); return null; }
    if (!list?.length && !waived?.length) return null;
    return {overlay: overlay(doc, host.defs(), list || NONE, {host, focused, hover, waived, publication, ...(preview ? {preview} : null), unit: host.units?.() || "mm", rev: revOf(host)})};
  }

  // ------------------------------------------------------------------ pointer
  // The live marker under a screen point of a pane, within the drawn marker's reach (P.hit). Markers
  // merged on screen answer as one: the group's worst (and first) violation; F8 still steps through each.
  function markerAt(host, pane, list, clientX, clientY, waived, publication) { return groupAt(host, pane, list, clientX, clientY, waived, publication)?.v || null; }
  // The same marker as a group, with lazily projected world boxes for the hover card. only(v): the findings that count.
  function groupAt(host, pane, list, clientX, clientY, waived, publication = null, focused = null, hover = null, only = null) {
    if (!P.visible() || !list?.length && !waived?.length) return null;
    const doc = host.docById?.(pane.docId) || host.doc();
    if (doc?.kind !== "pcb") return null;
    const b = pane.canvas.getBoundingClientRect();
    const frame = P.paneFrame(pane, b);
    const plan = markerPlan(doc, host.defs(), list || NONE, {host, rev: revOf(host), waived, publication, focused, hover}, frame);
    const mark = P.pick(plan, clientX - b.left, clientY - b.top);
    if (!mark) return null;
    const {index} = plan, of = index ? index.v : r => r.v, takes = x => !only || only(of(x));
    const rows = (index ? [...mark.members].filter(i => index.state(i) === LIVE) : mark.members.filter(r => r.live)).filter(takes);
    const members = rows.map(of);
    if (only && !members.length) return null;
    return {v: only && !only(mark.v) ? members[0] : mark.v, members, at: mark.at, reach: mark.reach,
      get boxes() { return rows.map(index ? index.box : r => r.row.box).filter(Boolean); },
      get findings() { return members.map(v => WaffleDRCFindings.fromDRC(v, doc.id)); }};
  }
  // Tooltip text: {title, measured, objects[], where}.
  function describe(v, unit = "mm") {
    const T = R()?.types?.[v.type], rule = T?.title || v.typeTitle || v.type;
    // A value reads "0.15 mm", its unit after a non-breaking space; ° and % stand at the number.
    const spaced = (x, u) => fmtVal(x, unit, u).replace(/(\d)(\p{L}+)$/u, "$1\u00a0$2");
    const f = x => spaced(x), fv = x => spaced(x, v.unit);
    const detail = Waffle.units.told(v, "detail", unit);
    let measured = "";
    if (v.delay) measured = "Measured " + v.delay.actual.toFixed(2) + " ps · required " + (v.delay.limit === "max" ? "≤ " : "≥ ") + v.delay.required.toFixed(2) + " ps" + (v.delay.target != null ? " (target " + v.delay.target.toFixed(1) + " ps)" : "");
    else if (v.actual != null && v.required != null) measured = "Measured " + (v.what ? v.what.toLowerCase() + " " : "") + fv(v.actual) + " · required " + (v.limit === "max" ? "≤ " : "≥ ") + fv(v.required) + (v.target != null ? " (target " + fv(v.target) + ")" : "");
    else if (detail) measured = detail + (v.actual != null ? " " + fv(v.actual) : "");
    else if (v.actual != null) measured = "Measured " + fv(v.actual);
    const objects = Waffle.units.told(v, "title", unit).split(/\s+↔\s+/).filter(Boolean);
    const at = v.at || v.otherAt;
    return {title: (v.ruleName || rule) + " · " + rule, measured, detail: detail !== measured ? detail : "", objects,
      where: at ? "at " + f(at[0]) + ", " + f(at[1]) : ""};
  }
  // ------------------------------------------------------------------ status line and clicks
  // "Pad A2-2 (Multi-Layer) A2" → "A2.2"; "Track (Top Layer) GND" → "Track GND".
  function shortObject(text) {
    const m = /^(.*?) \(([^)]*)\)(?: (.+))?$/.exec(String(text || "").trim());
    if (!m) return String(text || "").trim();
    const what = m[1], net = m[3] || "", pad = /^Pad (.+)-([^-]+)$/.exec(what);
    return pad ? pad[1] + "." + pad[2] : what + (net ? " " + net : "");
  }
  // One quiet status-bar line: "Clearance 0.186 < 0.2 mm · A2.2 ↔ Track A1 · click for details".
  function statusText(v, unit = "mm", {hint = true} = {}) {
    if (!v) return "";
    const rule = R()?.types?.[v.type]?.title || v.typeTitle || v.ruleName || v.type;
    const n = x => { try { return String(R().units.value(x, unit)); } catch { return String(+x.toFixed(4)); } };
    let value = "";
    if (v.delay) value = v.delay.actual.toFixed(1) + (v.delay.limit === "max" ? " > " : " < ") + v.delay.required.toFixed(1) + " ps";
    else if (v.actual != null && v.required != null) value = v.unit
      ? fmtVal(v.actual, unit, "") + (v.limit === "max" ? " > " : " < ") + fmtVal(v.required, unit, v.unit)
      : n(v.actual) + (v.limit === "max" ? " > " : " < ") + n(v.required) + " " + (unit === "mil" ? "mil" : "mm");
    else if (v.detail) value = Waffle.units.told(v, "detail", unit);
    const objects = Waffle.units.told(v, "title", unit).split(/\s+↔\s+/).filter(Boolean).map(shortObject).join(" ↔ ");
    return [(v.waived ? "Waived · " : "") + rule + (value ? " " + value : ""), objects, hint ? "click for details" : ""].filter(Boolean).join(" · ");
  }
  const setLine = text => P.hoverStatus("drc", text);
  // While routing, dragging or placing, feedback stays inline (the router's conflict halo):
  // no text over the board and no status line in place of the tool's own prompt.
  const busy = host => { try { return host?.tool?.() !== "select" || !!host?.liveRoute?.() || !!host?.drag?.(); } catch { return false; } };
  // Pointer over the board (drc-view.js): v is the marker under the pointer or null.
  function hovered(host, v) {
    setLine(!v || busy(host) ? null : statusText(v, host?.units?.() || "mm"));
  }
  // Left click on a marker in the Select tool (drc-view.js has pinned it). Returns true when the
  // click was taken (the editor then does not select the copper under the marker).
  let click = 0;
  function clicked(host, v) {
    const serial = ++click, doc = host.doc?.(), canvas = host.canvas?.();
    inspector(host).then(I => {
      if (serial === click && host.doc?.() === doc && host.canvas?.() === canvas) I?.open(host, v);
    }, err => host.info?.(err.message));
    return true;
  }
  // A click on the board away from any marker closes the inspector.
  function clickedEmpty() { click++; globalThis.WaffleDRCInspector?.close?.({reason: "canvas"}); }
  function inspector(host) {
    if (globalThis.WaffleDRCInspector) return Promise.resolve(WaffleDRCInspector);
    const L = globalThis.WaffleLazy;
    return L?.modules?.().includes("WaffleDRCInspector") ? L.need("WaffleDRCInspector").then(() => globalThis.WaffleDRCInspector) : Promise.resolve(null);
  }
  function violationBox(host, v) {
    const doc = host?.doc?.();
    if (!doc || doc.kind !== "pcb" || !v) return null;
    const defs = host.defs();
    return box(doc, defs, v, geometry(doc, defs, revOf(host)).ids);
  }
  // Zoom the active view to a violation (Messages row chosen).
  function zoom(host, v) {
    const b = violationBox(host, v);
    if (!b) return false;
    host.zoomTo?.(C().grow(b, Math.max(.5, .25 * Math.max(b[2] - b[0], b[3] - b[1]))));
    return true;
  }

  // Fly the camera to a violation (next / previous violation): at least `min` mm in view so the
  // neighbourhood stays readable. Uses WaffleCamera (view history, animated fly-to) when loaded.
  function fly(host, v, {min = 4} = {}) {
    const raw = violationBox(host, v);
    if (!raw) return false;
    const cx = (raw[0] + raw[2]) / 2, cy = (raw[1] + raw[3]) / 2, hw = Math.max((raw[2] - raw[0]) / 2 * 1.3, min / 2), hh = Math.max((raw[3] - raw[1]) / 2 * 1.3, min / 2);
    const b = [cx - hw, cy - hh, cx + hw, cy + hh], Cam = globalThis.WaffleCamera, view = host.view?.(), canvas = host.canvas?.();
    if (typeof Cam?.flyTo === "function" && view?.camera && C()?.cameraFor) {
      try {
        const to = C().cameraFor(b, canvas?.clientWidth || 800, canvas?.clientHeight || 600, view.camera());
        if (Number.isFinite(to?.cx) && Number.isFinite(to?.cy) && Number.isFinite(to?.scale)) { Cam.settle?.(); Cam.flyTo(to, {view}); return true; }
      } catch { /* fall back to a jump */ }
    }
    host.zoomTo?.(b);
    return true;
  }

  // A chosen short lights its copper: every object of its island that carries one of its nets
  // (connectivity-live.js copperOf), outlined through the Filter's highlight (query-view.js applyIds, without
  // selecting, zooming or dimming), pads of a part as their pads. Choosing another finding, or none,
  // takes the light away again unless the Filter was applied since. While the last connectivity pass is
  // not of the board as it is, it asks again after a moment.
  // The light follows edits: after each, once the connectivity pass has the edit, only the objects it
  // changed are lit or put out (query-view.js amendIds), while the island's copper stands; when the island
  // itself changed, its copper is read again. A short whose objects no longer touch lights nothing.
  let lit = null;
  const following = new WeakSet();
  function lightShort(host, v) {
    const Q = globalThis.WaffleQueryView, doc = host?.doc?.();
    if (lit && (lit.v !== v || lit.doc !== doc)) {
      clearTimeout(lit.timer);
      if (lit.applied && Q?.owner?.() === lit) Q.clear(true);
      lit = null;
    }
    // (a short of poured copper is none of connectivity's: it has no island to light)
    if (!v || v.type !== "short" || v.poured || !v.subject?.nets || doc?.kind !== "pcb" || lit) return;
    if (typeof host.on === "function" && !following.has(host)) {
      following.add(host);
      host.on("change", () => {if (lit?.host === host && lit.copper !== false) {clearTimeout(lit.timer); lit.tries = 0; lit.go();}});
    }
    const mine = lit = {v, doc, host, copper:null, applied:false, timer:0, tries:0, go:null};
    const subOf = e => ({id:e.id, at:e.at.slice(), w:e.box[2] - e.box[0], h:e.box[3] - e.box[1], ownerId:e.id});
    const padded = e => e.at && e.box.every(Number.isFinite);
    const go = mine.go = () => {
      if (lit !== mine || host.doc() !== doc) return;
      const live = globalThis.WaffleConnectivityLive, Q = globalThis.WaffleQueryView, U = globalThis.WaffleJournal;
      const copper = live?.copperOf?.(doc, host.defs(), U, v, mine.copper || undefined);
      if (!copper || !Q) {
        if (++mine.tries > 40) return;
        if (!Q && globalThis.WaffleLazy?.modules?.().includes("WaffleQueryView")) globalThis.WaffleLazy.need("WaffleQueryView").then(go, () => {});
        else mine.timer = setTimeout(go, Math.min(250, 16 << mine.tries));
        return;
      }
      // (the Filter was applied since: the light is not ours to change)
      if (mine.applied && Q.owner?.() !== mine) {mine.copper = false; return;}
      if (!Array.isArray(copper)) {
        const changes = new Map();
        for (const [id, list] of copper.edited) {
          const item = copper.items.get(id), part = item?.kind === "part";
          changes.set(id, {in:!!item && !part && list.length > 0, subs:part ? list.filter(padded).map(subOf) : []});
        }
        if (mine.applied && !Q.amendIds(mine, changes)) {mine.copper = false; return;}
        mine.copper = copper;
        return;
      }
      const ids = new Set(), subs = [], items = U?.documentItems?.(doc, host.project?.())?.byId || itemIndex(doc);
      for (const e of copper) {
        const item = items.get(e.id);
        if (!item) continue;
        if (item.kind !== "part") ids.add(e.id);
        else if (padded(e)) subs.push(subOf(e));
      }
      mine.copper = copper;
      if (ids.size || subs.length) {Q.applyIds(doc.id, [...ids], subs, {select:false, zoom:false, mask:false, highlight:true}, {owner:mine}); mine.applied = true;}
      else if (mine.applied) {Q.clear(true); mine.applied = false;}
    };
    go();
  }

  return Object.freeze({overviewStats: () => ({...layerStats}), COLORS, glyph, severity, shapes, box, visibleList, overlay, renderFor, changeShows, markerAt, groupAt, describe, statusText, shortObject, zoom, fly, pick:(...args) => globalThis.WaffleDRCView.pick(...args),
    hovered, clicked, clickedEmpty, setLine, lightShort});
})();
