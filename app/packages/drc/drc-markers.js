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
// pointer). View → DRC markers hides them all. Choosing a violation in Messages zooms to it.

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
  // One copy for every window of the profile: the editor passes the store in (host.shared, theme.js).
  let visible = true, shared = null;

  // ------------------------------------------------------------------ geometry
  const glyph = v => v.otherId && v.otherId !== v.id || PAIRED.has(v.type) ? "x" : "o";
  const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  function boxOf(s) {
    if (s.kind === "line") { let b = null; for (const p of s.points) b = C().union(b, [p[0], p[1], p[0], p[1]]); return C().grow(b, (s.width || 0) / 2); }
    if (s.kind === "circle") return [s.at[0] - s.r, s.at[1] - s.r, s.at[0] + s.r, s.at[1] + s.r];
    if (s.kind === "pad") { const r = Math.hypot(s.w, s.h) / 2; return [s.at[0] - r, s.at[1] - r, s.at[0] + r, s.at[1] + r]; }
    return s.box;
  }
  // The primitive of `item` a violation points at: tracks and vias themselves, the pad of a
  // part nearest the violation point, else the part's box.
  function shapeOf(doc, defs, item, at, partPins) {
    if (!item) return null;
    if (item.kind === "track" || Array.isArray(item.points) && item.points.length > 1 && !item.fill)
      return {kind: "line", points: item.points, width: item.width || 0, layer: item.layer || "Top", item, closed: !!item.closed};
    if (item.kind === "via") return {kind: "circle", at: [item.x, item.y], r: (item.diameter || .6) / 2, layer: "Multi", item};
    if (item.kind === "part") {
      const def = defs?.get?.(item.def);
      if (at && def) {
        let best = null, bd = Infinity;
        try {
          let pins = partPins?.get(item);
          if (!pins) {
            pins = A().pins(item, def, "pcb");
            partPins?.set(item, pins);
          }
          for (const p of pins) {
            const d = near(p.at, at);
            if (d < bd) { bd = d; best = p; }
          }
        } catch { best = null; }
        const reach = best ? Math.hypot(best.w || 0, best.h || 0) / 2 + 0.5 : 0;
        if (best && bd <= reach) return {kind: "pad", at: best.at.slice(), w: best.w || best.diameter || .5, h: best.h || best.diameter || .5, angle: (best.angle || 0) + (item.angle || 0),
          shape: String(best.shape || "round").toLowerCase(), layer: best.drill > 0 ? "Multi" : best.layer || item.layer || "Top", item};
      }
      const b = C().itemBox(doc, defs, item);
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
  function shapes(doc, defs, v, ids = itemIndex(doc), partPins) {
    const out = [];
    const a = v.id && ids.get(v.id), b = v.otherId && v.otherId !== v.id && ids.get(v.otherId);
    const s1 = shapeOf(doc, defs, a, v.at || v.otherAt, partPins), s2 = shapeOf(doc, defs, b, v.otherAt || v.at, partPins);
    if (s1) out.push(s1); if (s2) out.push(s2);
    return out;
  }
  // World box of a violation: its objects and points.
  function boundsOf(all, v) {
    let b = null;
    for (const s of all) b = C().union(b, boxOf(s));
    for (const p of [v.at, v.otherAt]) if (p) b = C().union(b, [p[0], p[1], p[0], p[1]]);
    return b;
  }
  function box(doc, defs, v, ids) { return boundsOf(shapes(doc, defs, v, ids), v); }
  function cachedBox(doc, defs, v, rev = null, preferPrior = false) {
    if (!v) return null;
    const g = geometry(doc, defs, rev);
    if (preferPrior) {
      const prev = g.latest[v.waived ? "waived" : "active"], s = prev?.byFinding?.get(v);
      if (s !== undefined && prev.columns.table === prev) {
        const at = prev.box.subarray(4 * s, 4 * s + 4);
        if (at[0] === at[0]) return [...at];
      }
      if ((v.id && !g.ids.has(v.id)) || (v.otherId && !g.ids.has(v.otherId))) return null;
    }
    return box(doc, defs, v, g.ids);
  }
  // In coarse overview, adding or removing a finding in a cell can retire or restore a singleton's
  // outline in that cell; check whether any touched cell's joint bounds reach `view`.
  function cellDamageReaches(canvas, doc, boxes, view) {
    if (!view || !boxes?.length) return true;
    const index = canvas && paneEligibility.get(canvas)?.get(doc)?.index;
    if (!index) return true;
    const {cell, columns} = index;
    for (const b of boxes) {
      if (reaches(b, view)) return true;
      const x0 = Math.floor(b[0] / cell), x1 = Math.floor(b[2] / cell);
      const y0 = Math.floor(b[1] / cell), y1 = Math.floor(b[3] / cell);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) return true;
      for (let x = x0; x <= x1; x++) {
        const col = columns.get(x);
        if (!col) continue;
        for (let y = y0; y <= y1; y++) {
          const bin = col.get(y);
          if (bin && reaches(bin.bounds, view)) return true;
        }
      }
    }
    return false;
  }

  // ------------------------------------------------------------------ visibility and filter
  const shown = (s, hidden) => !hidden || !hidden.size || s.layer === "Multi" || !hidden.has(s.layer);
  const reaches = (box, view) => !view || box && box[0] <= view[2] && box[1] <= view[3] && box[2] >= view[0] && box[3] >= view[1];
  // {v, shapes, live} for each violation to draw; live is false for filtered-out objects.
  // `rev` (the editor's revision) keeps the findings' table between frames; `view` (a world box) leaves out
  // the rows that cannot reach it. owner: the pane's answers (eligibilityFor).
  function visibleList(doc, defs, list, o = {}, owner = null, kind = "active", pass = {}) {
    const t = tableOf(doc, defs, list, o, pass, kind === "waived" ? o.waivedChange : o.change), out = [];
    if (!t) return out;
    const states = statesOf(owner, kind, t), {view = null, focused = null} = o, slots = t.outOfSlotOrder ? [] : null;
    for (let k = 0; k < t.found.length; k++) {
      if (!t.drawn[k] || listedOut(t.found[k], focused) || !boxReaches(t, k, view)) continue;
      const state = stateAt(t, k, states, o);
      if (state !== HIDDEN) { out.push(viewAt(t, k, state, o.hidden, pass)); if (slots) slots.push(k); }
    }
    if (slots && out.length > 1) {
      const idx = slots.map((_, i) => i).sort((a, b) => t.order[slots[a]] - t.order[slots[b]]);
      return idx.map(i => out[i]);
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
    const next = {items: doc.items, length: doc.items.length, ids: itemIndex(doc), lists: new WeakMap(), published: new WeakMap(), latest: {}, found: new WeakMap(), layers: [null, "Multi"], defs, store, outer, library, seq: ch?.seq};
    if (rev != null) boards.set(doc, next);
    return next;
  }
  function makeRow(doc, defs, ids, v, partPins) {
    const all = shapes(doc, defs, v, ids, partPins);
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
    const row = makeRow(doc, t.defs, t.ids, v, pass.pins ??= new Map());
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
  const HIDDEN = 1, DIM = 2, LIVE = 3, NEAR = 64, MAX_EDIT_LOG = 32, MAX_EDIT_SLOTS = 2048, ORDER_STEP = 65536;
  let stamps = 0, placeSets = 0;
  const makeColumns = (cap, editBase = 0) => ({cap, drawn: new Uint8Array(cap), box: new Float64Array(4 * cap), layer: new Uint16Array(2 * cap), print: new Float64Array(cap), stamp: new Uint32Array(cap), order: new Float64Array(cap), maxOrder: 0, edits: [], editBase, table: null});
  function recordEdits(columns, at, slots) {
    if (!slots.length) return;
    columns.edits.push({at, slots});
    let total = 0;
    for (const e of columns.edits) total += e.slots.length;
    while (columns.edits.length > MAX_EDIT_LOG || total > MAX_EDIT_SLOTS) {
      const dropped = columns.edits.shift();
      total -= dropped.slots.length;
      columns.editBase = dropped.at;
    }
  }
  function addItemSlot(byItem, id, s) {
    if (!id) return;
    const cur = byItem.get(id);
    if (cur === undefined) byItem.set(id, s);
    else if (typeof cur === "number") { if (cur !== s) byItem.set(id, new Set([cur, s])); }
    else cur.add(s);
  }
  function removeItemSlot(byItem, id, s) {
    if (!id) return;
    const cur = byItem.get(id);
    if (cur === undefined) return;
    if (cur === s) byItem.delete(id);
    else if (typeof cur !== "number") {
      cur.delete(s);
      if (!cur.size) byItem.delete(id);
      else if (cur.size === 1) byItem.set(id, cur.values().next().value);
    }
  }
  const boxReaches = ({box}, k, view) => !view || box[k *= 4] <= view[2] && box[k + 1] <= view[3] && box[k + 2] >= view[0] && box[k + 3] >= view[1];
  const boxAt = (t, k) => {
    if (t.columns.table !== t) { const v = t.found[k]; return v ? box(t.doc, t.defs, v, t.ids) : null; }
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
        else if (++missed > NEAR) { index = new Map(); earlier.forEach((v, i) => { if (v) index.set(v, i); }); k -= missed; continue; }
      }
      if (j >= 0) { out[k] = j; next = j + 1; }
    }
    return out;
  }
  function planDeltaOrders(c, list, change, previewIds, pushed) {
    if (!change || !(change.keptOrdered || change.ordered) || !c || c.list !== change.from || c.columns.table !== c || !c.byFinding || !c.byItem) return null;
    if (previewIds || c.previewIds || pushed?.length) return null;
    const gone = change.gone || NONE, added = change.added || NONE, moved = change.moved || NONE;
    if (c.used + added.length > c.columns.cap || c.tombstones + gone.length > list.length + 256) return null;
    if (list.length !== c.liveCount - gone.length + added.length) return null;
    const goneSet = gone.length ? new Set() : null;
    for (let i = 0; i < gone.length; i++) {
      const v = gone[i];
      if (!c.byFinding.has(v) || goneSet.has(v)) return null;
      goneSet.add(v);
    }
    if (!added.length && !moved.length) return {addedKeys: NONE, movedKeys: NONE, maxOrder: c.columns.maxOrder, outOfOrder: false};
    const at = change.addedAt, movedAt = change.movedAt, tailBase = list.length - added.length;
    const addedSet = added.length ? new Set() : null;
    if (added.length) {
      if (at) {
        if (at.length !== added.length) return null;
        for (let i = 0; i < added.length; i++) {
          const p = at[i], v = added[i];
          if (p < 0 || p >= list.length || (i > 0 && p <= at[i - 1]) || list[p] !== v || c.byFinding.has(v) || addedSet.has(v)) return null;
          addedSet.add(v);
        }
      } else if (change.ordered) {
        for (let i = 0; i < added.length; i++) {
          const v = added[i];
          if (list[tailBase + i] !== v || c.byFinding.has(v) || addedSet.has(v)) return null;
          addedSet.add(v);
        }
      } else return null;
    }
    const movedSet = moved.length ? new Set() : null;
    if (moved.length) {
      if (!movedAt || movedAt.length !== moved.length) return null;
      for (let i = 0; i < moved.length; i++) {
        const p = movedAt[i], v = moved[i];
        if (p < 0 || p >= list.length || (i > 0 && p <= movedAt[i - 1]) || list[p] !== v || !c.byFinding.has(v) || goneSet?.has(v) || movedSet.has(v)) return null;
        movedSet.add(v);
      }
    }
    // Merge added and moved placements in ascending list index so contiguous runs share one midpoint interval.
    const placed = [];
    for (let i = 0; i < added.length; i++) placed.push({pos: at ? at[i] : tailBase + i, idx: i, isMoved: false});
    for (let i = 0; i < moved.length; i++) placed.push({pos: movedAt[i], idx: i, isMoved: true});
    if (added.length && moved.length) placed.sort((a, b) => a.pos - b.pos);
    const order = c.columns.order, addedKeys = added.length ? new Float64Array(added.length) : NONE;
    const movedKeys = moved.length ? new Float64Array(moved.length) : NONE;
    let maxOrder = c.columns.maxOrder, outOfOrder = false;
    for (let start = 0; start < placed.length;) {
      let end = start;
      while (end + 1 < placed.length && placed[end + 1].pos === placed[end].pos + 1) end++;
      const firstIdx = placed[start].pos, lastIdx = placed[end].pos, runLen = end - start + 1;
      const prevV = firstIdx > 0 ? list[firstIdx - 1] : null, nextV = lastIdx + 1 < list.length ? list[lastIdx + 1] : null;
      let lo = 0;
      if (prevV) {
        const ps = c.byFinding.get(prevV);
        if (ps === undefined || goneSet?.has(prevV) || movedSet?.has(prevV)) return null;
        lo = order[ps];
      }
      if (!nextV) {
        for (let j = 0; j < runLen; j++) {
          maxOrder += ORDER_STEP;
          const item = placed[start + j];
          (item.isMoved ? movedKeys : addedKeys)[item.idx] = maxOrder;
          if (item.isMoved) outOfOrder = true;
        }
      } else {
        const ns = c.byFinding.get(nextV);
        if (ns === undefined || goneSet?.has(nextV) || movedSet?.has(nextV)) return null;
        const hi = order[ns];
        if (!(hi > lo)) return null;
        outOfOrder = true;
        const step = (hi - lo) / (runLen + 1);
        let prevKey = lo;
        for (let j = 0; j < runLen; j++) {
          const val = lo + step * (j + 1);
          if (!(val > prevKey && val < hi)) return null;
          const item = placed[start + j];
          (item.isMoved ? movedKeys : addedKeys)[item.idx] = prevKey = val;
        }
      }
      start = end + 1;
    }
    return {addedKeys, movedKeys, maxOrder, outOfOrder};
  }
  // Only live DRC publications carry a snapshot identity. Ad-hoc lists may change entries in place.
  function tableOf(doc, defs, list, {rev = null, preview = null, publication = null, pushed = null}, pass, change = null) {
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
    // Incremental delta path: tombstone removed slots, append added slots with midpoint order keys,
    // and re-place only dirty-object slots.
    const deltaPlan = publication ? planDeltaOrders(c, list, change, previewIds, pushed) : null;
    if (deltaPlan) {
      const stamp = ++stamps, {columns, found, byFinding, byItem} = c, {drawn, box, layer, print: prints, stamp: stamped, order} = columns;
      const gone = change.gone || NONE, added = change.added || NONE, moved = change.moved || NONE, touched = [];
      let used = c.used, tombstones = c.tombstones;
      const t = {doc, defs, g, ids, seq: g.seq, preview, previewIds, publication, passing: null, columns, drawn, box, layer, print: prints, stamp: stamped, order,
        found, list, used, liveCount: list.length, tombstones, outOfSlotOrder: !!(c.outOfSlotOrder || deltaPlan.outOfOrder), byFinding, byItem, places: c.places, was: c.was, from: c.from};
      for (const v of gone) {
        const s = byFinding.get(v);
        byFinding.delete(v);
        removeItemSlot(byItem, v.id, s);
        if (v.otherId && v.otherId !== v.id) removeItemSlot(byItem, v.otherId, s);
        found[s] = null; drawn[s] = 0; stamped[s] = stamp;
        tombstones++; touched.push(s);
      }
      for (let i = 0; i < moved.length; i++) {
        const s = byFinding.get(moved[i]);
        order[s] = deltaPlan.movedKeys[i];
        touched.push(s);
      }
      for (let i = 0; i < added.length; i++) {
        const v = added[i], s = used++;
        found[s] = v; order[s] = deltaPlan.addedKeys[i]; byFinding.set(v, s);
        addItemSlot(byItem, v.id, s);
        if (v.otherId && v.otherId !== v.id) addItemSlot(byItem, v.otherId, s);
        const draws = v && v.type !== "unrouted" ? 1 : 0;
        drawn[s] = draws; prints[s] = draws ? pointPrint(v) : 0; stamped[s] = stamp;
        if (draws) place(t, s, v, pass);
        touched.push(s);
      }
      columns.maxOrder = deltaPlan.maxOrder;
      if (dirty?.size) {
        for (const id of dirty) {
          const slots = byItem.get(id);
          if (slots === undefined) continue;
          const visit = s => {
            if (stamped[s] === stamp) return;
            const v = found[s];
            if (!v) return;
            const draws = v.type !== "unrouted" ? 1 : 0;
            drawn[s] = draws; prints[s] = draws ? pointPrint(v) : 0; stamped[s] = stamp;
            if (draws) place(t, s, v, pass);
            touched.push(s);
          };
          if (typeof slots === "number") visit(slots);
          else for (const s of slots) visit(s);
        }
      }
      t.used = used; t.tombstones = tombstones;
      recordEdits(columns, stamp, touched);
      lists.set(list, t); columns.table = t; g.latest[kind] = t;
      return t;
    }
    const n = list.length, from = c && placesIn(c.found, list), stay = c && !from && !c.tombstones && !c.outOfSlotOrder, stamp = ++stamps;
    const indexed = !!publication && !previewIds && !pushed?.length;
    const cap = stay ? c.columns.cap : indexed ? Math.max(n + 64, n + (n >> 2)) : n;
    const columns = stay ? c.columns : makeColumns(cap, stamp), {drawn, box, layer, print: prints, stamp: stamped, order} = columns;
    const byFinding = stay ? c.byFinding : indexed ? new Map() : null, byItem = stay ? c.byItem : indexed ? new Map() : null;
    const t = {doc, defs, g, ids, seq: g.seq, preview, previewIds, publication, passing: previewIds && new Map(), columns, drawn, box, layer, print: prints, stamp: stamped, order,
      list, used: n, liveCount: n, tombstones: 0, outOfSlotOrder: stay ? !!c.outOfSlotOrder : false, byFinding, byItem,
      ...(stay ? {found: c.found, places: c.places, was: c.was, from: c.from} : {found: list.slice(), places: ++placeSets, was: c?.places, from})};
    const touched = stay ? [] : null;
    // Each violation still selects its own nearest pad. The transformed footprint
    // is shared only inside this pass, including when a live drag bypasses Undo.
    for (let k = 0; k < n; k++) {
      const v = list[k], j = stay ? k : from ? from[k] : -1, draws = v && v.type !== "unrouted" ? 1 : 0, print = draws && pointPrint(v);
      if (!stay) {
        order[k] = (k + 1) * ORDER_STEP;
        if (indexed && v) {
          byFinding.set(v, k);
          addItemSlot(byItem, v.id, k);
          if (v.otherId && v.otherId !== v.id) addItemSlot(byItem, v.otherId, k);
        }
      }
      if (j >= 0 && c.drawn[j] === draws && (!draws || c.print[j] === print && !dirty?.has(v.id) && !dirty?.has(v.otherId))) {
        if (stay) continue;
        t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = c.stamp[j];
        t.layer[2 * k] = c.layer[2 * j]; t.layer[2 * k + 1] = c.layer[2 * j + 1];
        for (let m = 0; m < 4; m++) t.box[4 * k + m] = c.box[4 * j + m];
        continue;
      }
      t.drawn[k] = draws; t.print[k] = print; t.stamp[k] = stamp;
      if (draws) place(t, k, v, pass);
      if (touched) touched.push(k);
    }
    if (!stay) columns.maxOrder = n * ORDER_STEP;
    if (touched?.length) recordEdits(columns, stamp, touched);
    lists.set(list, t); columns.table = t;
    if (publication) g.latest[kind] = t;
    return t;
  }
  function place(t, k, v, pass) {
    const all = shapes(t.doc, t.defs, v, t.ids, pass.pins ??= new Map()), box = boundsOf(all, v), {layers} = t.g;
    for (let m = 0; m < 4; m++) t.box[4 * k + m] = box ? box[m] : NaN;
    t.layer[2 * k] = t.layer[2 * k + 1] = 0;
    for (const s of all) {
      let code = layers.indexOf(s.layer);
      if (code < 0) code = layers.push(s.layer) - 1;
      t.layer[2 * k + (s.item.id === v.id ? 0 : 1)] = code;
    }
  }
  // A pane's answers for a table's findings (0: not asked yet), kept while the pane's filters are (owner,
  // eligibilityFor): carried to the next publication's places, and asked again where a pass made a place anew.
  function statesOf(owner, kind, t) {
    if (!t) return null;
    const old = owner?.states[kind], cap = t.columns.cap, n = t.found.length, same = old?.places === t.places;
    const bytes = same ? old.bytes : new Uint8Array(cap);
    if (same) {
      if (old.at !== stamps) {
        if (old.at >= t.columns.editBase) {
          for (const e of t.columns.edits) if (e.at > old.at) for (const s of e.slots) bytes[s] = 0;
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
  function stateAt(t, k, states, {hidden = null, selectable = null}) {
    if (states[k]) return states[k];
    const a = t.layer[2 * k], b = t.layer[2 * k + 1], v = t.found[k], {layers} = t.g;
    const drawn = code => code && (layers[code] === "Multi" || !hidden.has(layers[code]));
    const picks = id => { try { return selectable(t.ids.get(id)) !== false; } catch { return true; } };
    return states[k] = !a && !b ? LIVE : hidden?.size && !drawn(a) && !drawn(b) ? HIDDEN
      : !selectable || a && picks(v.id) || b && picks(v.otherId) ? LIVE : DIM;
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
  // When active/waived stay in the same slot pool (places), only slots edited since prior.at are updated.
  function removeCellSlot(index, i, dirtyBins) {
    index.anchorless.delete(i); index.listed.delete(i);
    const bin = index.slotBin[i];
    if (!bin) return;
    index.slotBin[i] = null;
    const {prev, next, columns, cells} = index, p = prev[i], nx = next[i];
    if (p >= 0) next[p] = nx; else bin.first = nx;
    if (nx >= 0) prev[nx] = p; else bin.last = p;
    prev[i] = next[i] = -1;
    if (bin.first < 0) {
      const col = columns.get(bin.x);
      if (col) { col.delete(bin.y); if (!col.size) columns.delete(bin.x); }
      const pos = bin.cellPos, tail = cells.pop();
      if (tail !== bin) { cells[pos] = tail; tail.cellPos = pos; }
      dirtyBins.delete(bin);
    } else dirtyBins.add(bin);
  }
  const cmpSlot = (index, a, b) => {
    const c = index.count;
    if (a < c) return b < c ? index.active.order[a] - index.active.order[b] : -1;
    return b < c ? 1 : index.waived.order[a - c] - index.waived.order[b - c];
  };
  function insertCellSlot(index, i, t, k, dirtyBins) {
    if (!t.drawn[k] || !t.found[k]) return;
    // Listed findings (LISTED) stay out of the cells and their cached groups: whether one draws
    // depends on the focus, which changes without a new index. cellGroups adds the focused one.
    if (LISTED.has(t.found[k].type)) { index.listed.add(i); return; }
    const at = index.at(i);
    if (!at) { index.anchorless.add(i); return; }
    const {cell, columns, cells, prev, next, slotBin} = index;
    const x = Math.floor(at[0] / cell), y = Math.floor(at[1] / cell);
    let column = columns.get(x);
    if (!column) columns.set(x, column = new Map());
    let bin = column.get(y);
    if (!bin) {
      bin = {x, y, first: i, last: i, witness: -1, bounds: [Infinity, Infinity, -Infinity, -Infinity], group: null, relevant: false, cellPos: cells.length};
      prev[i] = next[i] = -1;
      column.set(y, bin); cells.push(bin);
    } else if (cmpSlot(index, i, bin.last) > 0) {
      next[bin.last] = i; prev[i] = bin.last; next[i] = -1; bin.last = i;
    } else {
      let cur = bin.first;
      while (cur >= 0 && cmpSlot(index, cur, i) < 0) cur = next[cur];
      if (cur < 0) { next[bin.last] = i; prev[i] = bin.last; next[i] = -1; bin.last = i; }
      else {
        const p = prev[cur];
        prev[i] = p; next[i] = cur; prev[cur] = i;
        if (p >= 0) next[p] = i; else bin.first = i;
      }
    }
    slotBin[i] = bin;
    if (dirtyBins) { dirtyBins.add(bin); return; }
    // On a later band, the pane may already have filtered all members.
    // Build those groups in the same pass, without consulting a new object (undefined: one is not asked yet).
    if (bin.group !== undefined) {
      if (!index.state(i)) bin.group = undefined;
      else if (index.shown(i)) { if (bin.group) bin.group.add(i); else bin.group = new CellGroup(index, bin, i); }
    }
    // Union is only a rejection bound. Long objects and gaps between objects
    // still use their own boxes before a whole cell is admitted.
    const b = t.box, m = 4 * k, a = bin.bounds;
    if (b[m] < a[0]) a[0] = b[m]; if (b[m + 1] < a[1]) a[1] = b[m + 1];
    if (b[m + 2] > a[2]) a[2] = b[m + 2]; if (b[m + 3] > a[3]) a[3] = b[m + 3];
  }
  function cellIndex(owner, active, waived, cell) {
    const prior = owner.index;
    if (prior?.active === active && prior.waived === waived && prior.cell === cell) return prior;
    const states = statesOf(owner, "active", active), waivedStates = statesOf(owner, "waived", waived);
    const activePlaces = active ? active.places : 0, waivedPlaces = waived ? waived.places : 0;
    if (prior && prior.cell === cell && prior.activePlaces === activePlaces && prior.waivedPlaces === waivedPlaces &&
        (!active || prior.stampAt >= active.columns.editBase) && (!waived || prior.stampAt >= waived.columns.editBase)) {
      const prevAt = prior.stampAt, count = prior.count, dirtyBins = new Set();
      prior.active = active; prior.waived = waived; prior.states = states; prior.waivedStates = waivedStates; prior.stampAt = stamps;
      // Two passes: remove every edited slot first so re-inserting never compares against another
      // moved slot still sitting at its pre-move position with its new order key.
      const seen = new Set(), activeSlots = [], waivedSlots = [];
      if (active) for (const e of active.columns.edits) if (e.at > prevAt) for (const s of e.slots) if (!seen.has(s)) { seen.add(s); activeSlots.push(s); }
      if (waived) for (const e of waived.columns.edits) if (e.at > prevAt) for (const s of e.slots) { const i = count + s; if (!seen.has(i)) { seen.add(i); waivedSlots.push(s); } }
      for (const s of activeSlots) removeCellSlot(prior, s, dirtyBins);
      for (const s of waivedSlots) removeCellSlot(prior, count + s, dirtyBins);
      for (const s of activeSlots) insertCellSlot(prior, s, active, s, dirtyBins);
      for (const s of waivedSlots) insertCellSlot(prior, count + s, waived, s, dirtyBins);
      for (const bin of dirtyBins) {
        bin.witness = -1; bin.group = undefined;
        const a = bin.bounds;
        a[0] = Infinity; a[1] = Infinity; a[2] = -Infinity; a[3] = -Infinity;
        for (let i = bin.first; i >= 0; i = prior.next[i]) {
          const t = i < count ? active : waived, k = i < count ? i : i - count, b = t.box, m = 4 * k;
          if (b[m] < a[0]) a[0] = b[m]; if (b[m + 1] < a[1]) a[1] = b[m + 1];
          if (b[m + 2] > a[2]) a[2] = b[m + 2]; if (b[m + 3] > a[3]) a[3] = b[m + 3];
        }
      }
      return prior;
    }
    const count = active ? active.columns.cap : 0, totalCap = count + (waived ? waived.columns.cap : 0);
    const next = new Int32Array(totalCap).fill(-1), prev = new Int32Array(totalCap).fill(-1), slotBin = new Array(totalCap).fill(null);
    const columns = new Map(), cells = [], anchorless = new Set(), listed = new Set();
    const index = owner.index = {
      active, waived, activePlaces, waivedPlaces, stampAt: stamps, states, waivedStates, cell, cells, columns, count, next, prev, slotBin, anchorless, listed,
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
    if (active) for (let k = 0; k < active.found.length; k++) insertCellSlot(index, k, active, k, null);
    if (waived) for (let k = 0; k < waived.found.length; k++) insertCellSlot(index, count + k, waived, k, null);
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
    let focus = -1;
    if (o.focused && LISTED.has(o.focused.type)) for (const i of listed) if (index.v(i) === o.focused) { focus = i; break; }
    let hasRows = false;
    if (focus >= 0) {
      const at = index.at(focus), bin = at && columns.get(Math.floor(at[0] / cell))?.get(Math.floor(at[1] / cell));
      if (bin?.relevant || index.reaches(focus, view)) {
        if (!at) { if (index.ask(focus, o)) { hasRows = true; if (focus < count) loose.push(focus); } }
        else {
          const own = [...(bin ? chain(bin.first) : []), focus].sort((a, b) => cmpSlot(index, a, b)), group = gather(bin, own);
          const slot = bin ? groups.indexOf(bin.group) : -1;
          if (slot >= 0) groups.splice(slot, 1);
          if (group) { group.own = own; groups.push(group); }
        }
      }
    }
    // A hidden early member must not reorder a cell ahead of an earlier
    // eligible member in another cell. Ties follow active rows then waivers.
    groups.sort((a, b) => cmpSlot(index, a.first, b.first));
    hasRows ||= groups.length > 0;
    for (const i of anchorless) {
      if (!index.reaches(i, view) || !index.ask(i, o)) continue;
      hasRows = true;
      if (i < count) loose.push(i);
    }
    if (loose.length > 1) loose.sort((a, b) => cmpSlot(index, a, b));
    return {groups, loose, hasRows};
  }
  function coarsePlan(doc, defs, list, o, frame, z, cell, owner) {
    const pass = {}, active = tableOf(doc, defs, list, o, pass, o.change), exceptions = tableOf(doc, defs, o.waived, o, pass, o.waivedChange);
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
  // drc-view.js renderer: null when markers are off.
  function renderFor(host, doc, list, {focused = null, hover = null, waived = null, publication = null, preview = false, change = null, waivedChange = null} = {}) {
    if (!list?.length && !waived?.length && boards.has(doc)) boards.get(doc).latest = {};
    if (!visible || !list?.length && !waived?.length) return null;
    return {overlay: overlay(doc, host.defs(), list || NONE, {host, focused, hover, waived, publication, ...(preview ? {preview} : null), ...(change ? {change} : null), ...(waivedChange ? {waivedChange} : null), unit: host.units?.() || "mm", rev: revOf(host)})};
  }

  // ------------------------------------------------------------------ pointer
  // The live marker under a screen point of a pane, within the drawn marker's reach (P.hit). Markers
  // merged on screen answer as one: the group's worst (and first) violation; F8 still steps through each.
  function markerAt(host, pane, list, clientX, clientY, waived, publication) { return groupAt(host, pane, list, clientX, clientY, waived, publication)?.v || null; }
  // The same marker as a group, with lazily projected world boxes for the hover card. only(v): the findings that count.
  function groupAt(host, pane, list, clientX, clientY, waived, publication = null, focused = null, hover = null, only = null, change = null, waivedChange = null) {
    if (!visible || !list?.length && !waived?.length) return null;
    const doc = host.docById?.(pane.docId) || host.doc();
    if (doc?.kind !== "pcb") return null;
    const b = pane.canvas.getBoundingClientRect();
    const frame = P.paneFrame(pane, b);
    const plan = markerPlan(doc, host.defs(), list || NONE, {host, rev: revOf(host), waived, publication, focused, hover, ...(change ? {change} : null), ...(waivedChange ? {waivedChange} : null)}, frame);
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
    // A length reads "0.15 mm", its unit after a non-breaking space; a rule's own unit (°, Ω) keeps its form.
    const spaced = (x, u) => u != null ? fmtVal(x, unit, u) : fmtVal(x, unit, u).replace(/(\d)(mm|mil)$/, "$1\u00a0$2");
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

  // ------------------------------------------------------------------ host
  function showVisible(host) {
    C()?.setChecked("drc-markers", visible); host?.invalidate?.();
    if (!visible) { setLine(null); releaseLayers(); }
  }
  function setVisible(on, host) {
    const set = () => { visible = !!on; };
    if (shared) shared.change(set); else set();
    showVisible(host);
    host?.info?.(visible ? "DRC markers shown." : "DRC markers hidden. Messages still lists the violations.");
  }
  function attach(host) {
    shared = host.shared?.("atrium-drc-markers", {changed: () => showVisible(host), text: () => JSON.stringify({visible}),
      read(text) { visible = JSON.parse(text || "{}").visible !== false; }});
    shared?.sync();
    host.registerAction("drc-markers", () => setVisible(!visible, host));
    C()?.setChecked("drc-markers", visible);
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({overviewStats: () => ({...layerStats}), COLORS, glyph, severity, shapes, box, cachedBox, cellDamageReaches, visibleList, overlay, renderFor, markerAt, groupAt, describe, statusText, shortObject, zoom, fly, pick:(...args) => globalThis.WaffleDRCView.pick(...args),
    hovered, clicked, clickedEmpty, setLine, visible: () => visible, setVisible, lightShort, attach});
})();
