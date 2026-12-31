"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleEditSummary && typeof require === "function") require("../../kernel/transactions/edit-summary.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Suggested DRC fixes (KiCad 10 style) and two extra checks.
//
// For common violations the Violation inspector (drc-inspector.js; click a marker) lists the
// fixes inline; the Messages row "Fix" button, the context menu and the Altium-style
// preference open the same list in a small popover, only on an explicit click (both are
// drc-fixes-ui.js, WaffleDRCFixesUI). Each
// fix shows a live preview on the board when its button is hovered or focused, with a verdict
// from a local re-check of the changed objects ("clears the violation" / "would still violate").
// Applying it is one undo step, after which the online DRC re-checks the region.
//
//   clearance      nudge the track away (a 45° bump around the conflict), or reduce its width
//                  when the width rule allows
//   width (min)    set the track to the minimum width
//   netAntennae    an unconnected track end (stub): delete the dangling segment or track
//   silkToMask     clip the overlay line where it crosses the pad's mask opening (board
//                  overlay lines, or the footprint's silk for all its instances)
//   annularRing    enlarge the via, the free pad or the footprint pad to the minimum ring
//   courtyard      add a courtyard (pads and body + 0.25 mm) to the footprint
//
// Extra checks (not in rules.js): netAntennae (track ends that touch nothing of their net)
// and courtyard (placed footprints without a courtyard), both warnings. drc-view.js merges
// them into batch and online results (augment, online). Missing Courtyard is off by default
// (Altium has no such check and many imported footprints have no courtyard): it runs when asked
// for by type or with Preferences › Design Checks › Report footprints without a courtyard
// (checks.courtyard; WaffleRules.checkSelected).
//
// Pure API (tests): checks(doc, defs), fixesFor(doc, defs, rules, v, unit) → [{id, label,
// detail, run(doc, lib), items: ids of the objects it changes, lib: the definition it edits}], preview(doc, defs, rules, v, fix, {project}) → {doc, defs, clears,
// remaining, introduced}, apply(doc, project, fix), augment(result, doc, defs), online(doc, defs, list).
globalThis.WaffleDRCFixes = (() => {
  const A = () => globalThis.Waffle, R = () => globalThis.WaffleRules, E = () => globalThis.WafflePCBEdit;
  const EXTRA = {netAntennae: {title: "Net Antennae", description: "Track ends that connect to nothing of their net (stubs)."},
    courtyard: {title: "Missing Courtyard", description: "Placed footprints without a courtyard outline."},
    obsoletePart: {title: "Obsolete Component", description: "Placed components whose library definition is marked obsolete."}};
  const FIXABLE = new Set(["clearance", "width", "netAntennae", "silkToMask", "annularRing", "courtyard"]);
  const clone = v => JSON.parse(JSON.stringify(v));
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const SILK = new Set(["Silk", "Bottom silk"]);
  function closest(p, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return {t, at: [a[0] + dx * t, a[1] + dy * t], d: Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t)};
  }
  // Math.hypot(u, v) <= L. Math.hypot is several times slower than u² + v², so the answer comes from
  // u² + v² when it is clearly on one side of L² (a 1e-9 relative margin, far above the rounding of
  // either), else from Math.hypot itself: the same answer either way.
  const within = (u, v, L) => {
    if (!(L > 1e-100 && L < 1e100)) return Math.hypot(u, v) <= L;
    const q = u * u + v * v, l2 = L * L;
    return q < l2 * (1 - 1e-9) ? true : q > l2 * (1 + 1e-9) ? false : Math.hypot(u, v) <= L;
  };
  // closest(p, a, b).d <= L, without the result object (the same arithmetic up to the comparison).
  function segWithin(p, a, b, L) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
    return within(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t, L);
  }
  const rot = (p, deg) => { const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c]; };
  // Pads of the board as world rectangles: {at, w, h, angle, net, layer, drill, part, number, pad}.
  function padsOf(doc, defs, items = doc.items) {
    const out = [];
    for (const i of items) {
      if (i.kind === "pad") out.push({at: [i.x, i.y], w: i.w || i.diameter || .5, h: i.h || i.diameter || .5, angle: i.angle || 0, net: i.net || "", layer: i.layer || "Top", drill: i.drill || 0, item: i});
      else if (i.kind === "part") {
        const d = A().placedDefinition(defs, i, doc); if (!d?.footprint) continue;
        for (const p of A().pins(i, d, "pcb")) out.push({at: p.at, w: p.w || p.diameter || .5, h: p.h || p.diameter || .5, angle: (p.angle || 0) + (i.angle || 0), net: i.pinNets?.[p.number] ?? p.net ?? "",
          layer: p.drill > 0 ? "Multi" : p.layer || i.layer || "Top", drill: p.drill || 0, part: i, number: String(p.number)});
      }
    }
    return out;
  }
  function contactsOf(doc, defs, item, copper) {
    const C = WaffleLandContours, PCB = WafflePCBAppearance;
    if (item.kind === "pad" || item.kind === "via") return C.placedCopper(item, null, copper).map(q => ({...q,kind:"contact",net:item.net || ""}));
    if (item.kind !== "part") return [];
    const pads = PCB.readDefinition(defs, item.def, doc, item)?.footprint?.pads || [];
    return pads.flatMap(p => C.placedCopper(p, item, copper).map(q => ({...q,kind:"contact",net:PCB.padNet(p,item) || ""})));
  }
  const inPoly = (poly, p) => globalThis.WaffleGeometry.inRing(p, poly);
  const inFlatRings = (rings, p) => {
    let odd = false;
    for (let k = 0; k < rings.length; k++) if (globalThis.WaffleGeometry.inFlatRing(p[0], p[1], rings[k])) odd = !odd;
    return odd;
  };
  const onLayer = (l, layer) => l === "Multi" || layer === "Multi" || l === layer;

  // ------------------------------------------------------------------ extra checks
  // names: the board's layer names (doc.layerNames): an imported Altium board keeps its courtyard
  // on a mechanical layer it calls "Top Courtyard" (Mechanical 4 on the PiDP-11 fixture).
  function hasCourtyard(fp, names = null) {
    return !!fp && (Array.isArray(fp.courtyard) || (fp.shapes || []).some(s => s.style === "courtyard" || /courtyard/i.test(s.layer || "") || /courtyard/i.test(names?.[s.layer] || "")));
  }
  // A loop over the whole board reads a row's fields once: a field of a packed row is a getter, several times the
  // cost of a plain object's in JavaScriptCore.
  const plain = row => globalThis.WafflePackedBoard.plain(row);
  const isTrack = i => i?.kind === "track" && globalThis.WafflePackedBoard.pointCount(i) > 1;
  // Track ends that touch no copper of their own net. → [{id, end: 0|1, at}]
  // items (default every object) and nets (default every net): the incremental engine re-checks the
  // nets an edit touched with only their objects. placed: row → its contacts, for those the caller has.
  function danglingEnds(doc, defs, items = doc.items, nets = null, placed = null) {
    const byNet = new Map(), add = (net, x) => { if (nets && !nets.has(net)) return; if (!byNet.has(net)) byNet.set(net, []); byNet.get(net).push(x); };
    const copper = WaffleLandContours.copperLookup(doc, defs);
    const contacts = row => { for (const c of placed?.get(row) ?? contactsOf(doc, defs, plain(row), copper)) add(c.net, c); };
    const lands = [];
    // (A track with its points and half its width, which each end of its net asks for.)
    for (const row of items) {
      const {kind} = row;
      if (kind === "via") contacts(row);
      else if (kind === "pad" || kind === "part") lands.push(row);
      if (kind === "via" || kind === "pad" || kind === "part") continue;
      const i = plain(row);
      if (isTrack(i)) add(i.net || "", {kind: "track", id: i.id, points: i.points, half: (i.width || 0) / 2, layer: i.layer || "Top"});
      else if (kind === "graphic" && i.fill && !i.keepout && !i.cutout && i.net && globalThis.WafflePackedBoard.pointCount(i) > 2) add(i.net, {kind: "area", poly: i.points, layer: i.layer || "Top"});
    }
    const PC = globalThis.WafflePCBPours;
    if (PC?.contours && globalThis.WaffleCopper) {
      for (const r of WaffleCopper.regions(doc)) {
        if (!r.net || nets && !nets.has(r.net)) continue;
        let rings;
        try { rings = PC.contours(r); } catch { /* silent: probe */ continue; }
        if (rings?.length) add(r.net, {kind: "pourArea", rings, box: r.bounds || null, layer: r.layer || "Top"});
      }
    }
    lands.forEach(contacts);
    const out = [];
    for (const [net, all] of byNet) {
      // Only whether some object of the net reaches an end matters, so a grid of the net's objects
      // (by a box that holds everything each test can accept) gives the same answer as the full scan.
      const near = reach(all);
      for (const x of all) {
        if (x.kind !== "track") continue;
        const w = x.half;
        // A loop with no per-track array or closure (allocation-heavy loops cost twice as much in
        // WebKit's JavaScriptCore as in V8 on this board).
        for (let end = 0; end < 2; end++) {
          const e = end ? x.points.at(-1) : x.points[0];
          if (!endTouches(x, w, e, end, near(e, w))) out.push({id: x.id, end, at: e, net});
        }
      }
    }
    return out;
  }
  const pourRingWithin = (rings, e, tol) => {
    const lim = tol * tol, px = e[0], py = e[1], d2 = globalThis.WaffleGeometry.pointSegmentDistanceSquared;
    for (let k = 0; k < rings.length; k++) {
      const q = rings[k], n = q.length >> 1;
      for (let i = 0, j = n - 1; i < n; j = i++) if (d2(px, py, q[2 * j], q[2 * j + 1], q[2 * i], q[2 * i + 1]) <= lim) return true;
    }
    return false;
  };
  const pourStampOf = doc => {
    const list = globalThis.WaffleCopper ? WaffleCopper.regions(doc) : null;
    if (!list?.length) return null;
    const P = globalThis.WafflePCBPours;
    return list.map(r => [r, r.layer || "", r.net || "", r.count || 0, P?.dataKey ? P.dataKey(r) : r.data]);
  };
  const samePourStamp = (a, b) => {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (x[0] !== y[0] || x[1] !== y[1] || x[2] !== y[2] || x[3] !== y[3] || x[4] !== y[4]) return false;
    }
    return true;
  };
  // Whether end e (0 first, 1 last) of track x touches some candidate of its net.
  function endTouches(x, w, e, end, cands) {
    for (let c = 0; c < cands.length; c++) {
      const y = cands[c];
      if (y === x) {
        // Its own other segments (a closed or folded track) count only away from this end.
        const pts = x.points, skip = end ? pts.length - 2 : 0;
        for (let k = 1; k < pts.length; k++) if (k - 1 !== skip && Math.abs(k - 1 - skip) > 1 && segWithin(e, pts[k - 1], pts[k], w + 1e-6)) return true;
        continue;
      }
      if (y.kind === "contact" && onLayer(y.layer, x.layer) &&
          WaffleResolvedLand.distance(y.land, e, y.at, y.angle, y.mirror) <= 1e-6) return true;
      if (y.kind === "area" && onLayer(y.layer, x.layer) && inPoly(y.poly, e)) return true;
      if (y.kind === "pourArea" && onLayer(y.layer, x.layer) && (!y.box || e[0] >= y.box[0] - w - 1e-5 && e[0] <= y.box[2] + w + 1e-5 && e[1] >= y.box[1] - w - 1e-5 && e[1] <= y.box[3] + w + 1e-5) && (inFlatRings(y.rings, e) || pourRingWithin(y.rings, e, w + 1e-6))) return true;
      if (y.kind === "track" && y.layer === x.layer) {
        const q = y.points, w2 = y.half;
        for (let k = 1; k < q.length; k++) if (segWithin(e, q[k - 1], q[k], w + w2 + 1e-6)) return true;
      }
    }
    return false;
  }
  // Candidates for an end e of a track of half-width w: every object whose reach box (grown by the
  // largest track half-width of the net) contains e. Small nets are scanned whole.
  function reach(list) {
    if (list.length < 48) return () => list;
    let grow = 0;
    for (const y of list) if (y.kind === "track") grow = Math.max(grow, y.half);
    // Boxes in one typed array and the grid as cell runs (counting sort, so each cell's indices stay
    // ascending): no per-object arrays, closures or Map entries.
    const m = list.length, B = new Float64Array(m * 4), fin = k => Number.isFinite(B[4 * k]) && Number.isFinite(B[4 * k + 1]) && Number.isFinite(B[4 * k + 2]) && Number.isFinite(B[4 * k + 3]);
    for (let k = 0; k < m; k++) {
      const y = list[k];
      let b0, b1, b2, b3;
      if (y.kind === "contact") [b0,b1,b2,b3] = WaffleLandContours.contactBox(y);
      else if (y.kind === "pourArea") {
        if (y.box) [b0, b1, b2, b3] = y.box;
        else { b0 = Infinity; b1 = Infinity; b2 = -Infinity; b3 = -Infinity; const q = y.rings[0]; for (let i = 0; i < q.length; i += 2) { b0 = Math.min(b0, q[i]); b1 = Math.min(b1, q[i + 1]); b2 = Math.max(b2, q[i]); b3 = Math.max(b3, q[i + 1]); } }
        b0 -= grow; b1 -= grow; b2 += grow; b3 += grow;
      } else {
        const pts = y.kind === "area" ? y.poly : y.points, g = y.kind === "track" ? y.half + grow : 0;
        b0 = Infinity; b1 = Infinity; b2 = -Infinity; b3 = -Infinity;
        for (const q of pts) {b0 = Math.min(b0, q[0] - g); b1 = Math.min(b1, q[1] - g); b2 = Math.max(b2, q[0] + g); b3 = Math.max(b3, q[1] + g);}
      }
      B[4 * k] = b0 - 1e-5; B[4 * k + 1] = b1 - 1e-5; B[4 * k + 2] = b2 + 1e-5; B[4 * k + 3] = b3 + 1e-5;
    }
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = 0; k < m; k++) if (fin(k)) {x0 = Math.min(x0, B[4 * k]); y0 = Math.min(y0, B[4 * k + 1]); x1 = Math.max(x1, B[4 * k + 2]); y1 = Math.max(y1, B[4 * k + 3]);}
    if (!(x1 >= x0 && y1 >= y0)) return () => list;
    const n = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(list.length / 2)))), cw = Math.max((x1 - x0) / n, 1e-9), ch = Math.max((y1 - y0) / n, 1e-9);
    const wide = [], span = new Int32Array(m * 4), start = new Int32Array(n * n + 1);
    const cx = v => Math.max(0, Math.min(n - 1, Math.floor((v - x0) / cw))), cy = v => Math.max(0, Math.min(n - 1, Math.floor((v - y0) / ch)));
    for (let k = 0; k < m; k++) {
      span[4 * k] = -1;
      if (!fin(k)) {wide.push(k); continue;}
      const a0 = cx(B[4 * k]), a1 = cx(B[4 * k + 2]), b0 = cy(B[4 * k + 1]), b1 = cy(B[4 * k + 3]);
      if ((a1 - a0 + 1) * (b1 - b0 + 1) > 64) {wide.push(k); continue;}
      span[4 * k] = a0; span[4 * k + 1] = a1; span[4 * k + 2] = b0; span[4 * k + 3] = b1;
      for (let i = a0; i <= a1; i++) for (let j = b0; j <= b1; j++) start[i * n + j + 1]++;
    }
    for (let c = 0; c < n * n; c++) start[c + 1] += start[c];
    const fill = start.slice(0, n * n), idx = new Int32Array(start[n * n]);
    for (let k = 0; k < m; k++) {
      const a0 = span[4 * k]; if (a0 < 0) continue;
      for (let i = a0, a1 = span[4 * k + 1]; i <= a1; i++) for (let j = span[4 * k + 2], b1 = span[4 * k + 3]; j <= b1; j++) idx[fill[i * n + j]++] = k;
    }
    return e => {
      if (!(e[0] >= x0 && e[0] <= x1 && e[1] >= y0 && e[1] <= y1)) return wide.map(k => list[k]);
      // Indices in list order, so the scan visits candidates in the same order as before: a cell's
      // indices and `wide` are each ascending (and disjoint), so a merge keeps that order.
      const key = cx(e[0]) * n + cy(e[1]), z = start[key + 1], out = [];
      for (let i = start[key], j = 0; i < z || j < wide.length;) {
        const k = j >= wide.length || i < z && idx[i] < wide[j] ? idx[i++] : wide[j++], b = 4 * k;
        if (e[0] >= B[b] && e[0] <= B[b + 2] && e[1] >= B[b + 1] && e[1] <= B[b + 3]) out.push(list[k]);
      }
      return out;
    };
  }
  // Net antennae of the given ends (one violation per stub end, or one per track that touches nothing).
  function antennae(ends, itemOf, label) {
    const out = [], both = new Map();
    for (const e of ends) both.set(e.id, (both.get(e.id) || 0) + 1);
    for (const e of ends) {
      const t = itemOf(e.id), whole = both.get(e.id) > 1;
      if (whole && e.end === 1) continue;
      out.push({type: "netAntennae", ruleId: "atrium-netAntennae", ruleName: "Net Antennae", typeTitle: "Net Antennae", source: "Net Antennae", warning: true,
        id: e.id, end: whole ? -1 : e.end, at: e.at, title: "Track (" + label(t.layer || "Top") + ")" + (e.net ? " " + e.net : ""),
        detail: whole ? "Unconnected track: neither end touches its net" : "Unconnected track end (stub)"});
    }
    return out;
  }
  function courtyardOf(doc, defs, i, court) {
    const d = defs.get(i.def), fp = A().placedFootprint(defs, i, doc);
    const origDef = d?.mirrorOf ? defs.get(d.mirrorOf) : null;
    const origFp = origDef ? (A().resolveFootprint ? A().resolveFootprint(origDef, i) : origDef.footprint) : null;
    if (!fp?.pads?.length || court(fp) || court(origFp)) return null;
    return {type: "courtyard", ruleId: "atrium-courtyard", ruleName: "Missing Courtyard", typeTitle: "Missing Courtyard", source: "Missing Courtyard", warning: true,
      id: i.id, at: [i.x, i.y], title: (i.ref || "Component") + " (" + (fp.name || d.name || i.def) + ")", detail: "Footprint has no courtyard"};
  }
  function obsoletePartOf(doc, defs, i) {
    const d = defs.get(i.def);
    const primary = d?.mirrorOf ? defs.get(d.mirrorOf) || d : d;
    if (!primary) return null;
    const life = globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(primary) : String(primary.state || "").trim().toLowerCase();
    if (life !== "obsolete") return null;
    return {type: "obsoletePart", ruleId: "atrium-obsoletePart", ruleName: "Obsolete Component", typeTitle: "Obsolete Component", source: "Obsolete Component", warning: true,
      id: i.id, at: [i.x, i.y], title: (i.ref || "Component") + " (" + (primary.name || i.def) + ")", detail: "Component is marked obsolete in the library"};
  }
  const labeller = () => { const labels = new Map(); return l => { let v = labels.get(l); if (v === undefined) labels.set(l, v = R()?.layerLabel?.(l) || l); return v; }; };
  const courter = doc => { const courts = new Map(); return fp => { if (!fp) return hasCourtyard(fp, doc.layerNames); let v = courts.get(fp); if (v === undefined) courts.set(fp, v = hasCourtyard(fp, doc.layerNames)); return v; }; };
  function checks(doc, defs, types = null) {
    const out = [];
    if (!types || types.includes("netAntennae")) {
      const byId = new Map();
      for (const i of doc.items) if (!byId.has(i.id)) byId.set(i.id, i);
      for (const v of antennae(danglingEnds(doc, defs), id => byId.get(id), labeller())) out.push(v);
    }
    if (!types || types.includes("courtyard")) {
      const court = courter(doc);
      for (const i of doc.items) if (i.kind === "part") { const v = courtyardOf(doc, defs, i, court); if (v) out.push(v); }
    }
    if (!types || types.includes("obsoletePart")) {
      for (const i of doc.items) if (i.kind === "part") { const v = obsoletePartOf(doc, defs, i); if (v) out.push(v); }
    }
    return out;
  }
  // The extras kept per board and re-checked per edit: the nets
  // of the changed objects (old and new nets) for net antennae, the changed components for courtyards.
  // update(doc, defs, journal) → the extras of the whole board; journal is {store, project, settle, board}: the
  // change journal (WaffleJournal, or a worker's mirror of it), which the engine reads from where its
  // last update ended as one summary of what changed (WaffleEditSummary): each edited object as it
  // was and as it is, with its nets and copper box. Without one, where the journal cannot say, or
  // after a change outside the objects, everything is checked again. Equal to checks() as a set
  // (tests/drc-fixes.cjs). The list returned is the engine's own and changes in place with the next
  // update: a caller that keeps findings copies them.
  function extras() {
    let st = null;
    const SMALL = 64, NONE = [];
    const COPPER = new Set(["part", "track", "via", "pad"]);
    const isLand = kind => kind === "part" || kind === "via" || kind === "pad";
    // The nets an object stands under for net antennae: a part, via or pad under each net its
    // placed copper carries (including footprint pad.net and pads omitted from pinNets, which carry ""),
    // a track under its net ("" for none), and a filled shape under its net when it has one.
    function copperNets(item, nets, kind = item.kind, lands = null) {
      if (lands) {
        if (!lands.length) return NONE;
        if (kind !== "part") return [lands[0].net];
        const out = new Set();
        for (const q of lands) out.add(q.net);
        return [...out];
      }
      return COPPER.has(kind) || kind === "graphic" && item.fill && !item.keepout && !item.cutout && nets[0] ? nets : NONE;
    }
    // What an end can touch of an object lies in its copper box, on the copper layers of this position (st.copper:
    // the edit summary's own reading of them can be from before the layer was first used).
    const reachBox = b => b && [b[0] - 1e-5, b[1] - 1e-5, b[2] + 1e-5, b[3] + 1e-5];
    const copperBox = (item, doc, defs, lands) => reachBox(globalThis.WaffleEditSummary.box("copper", item, doc, defs, st.copper, lands));
    const overlaps = (a, b) => !!a && !!b && a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
    // How far the copper box of an object stands out of the board's box of it (its extent).
    const beyond = (b, box) => b ? Math.max(b[0] - box[0], b[1] - box[1], box[2] - b[2], box[3] - b[3]) : Infinity;
    // The copper objects of the board by net (st.members). Where they are is asked of the board's objects
    // (WaffleSpatial.boardObjects), which has a box for each: the online engine's, or the extras' own (st.own). A
    // query is wider by the most an object's copper stands out of its box there (st.slack: vias and arcs do by a little).
    // One that stands out by more than SLACK is kept with its box (st.loose), and so is a polygon: its extent is its
    // poured copper, which can lie within the outline an end is compared with, and moves with a refill. An update that
    // asks makes an index of these boxes for itself (board.loose).
    const SLACK = 1;
    function index(id, item, nets, box, board) {
      for (const n of nets) { let m = st.members.get(n); if (!m) st.members.set(n, m = new Set()); m.add(id); }
      const out = box ? beyond(board.box(id), box) : 0;
      if (box && (item.kind === "polygon" || !(out <= SLACK))) st.loose.set(id, box);
      else st.slack = Math.max(st.slack, out);
      if (item.kind === "track") st.maxW = Math.max(st.maxW, (item.width || 0) / 2);
      if (box) { const a = st.area; a[0] = Math.min(a[0], box[0]); a[1] = Math.min(a[1], box[1]); a[2] = Math.max(a[2], box[2]); a[3] = Math.max(a[3], box[3]); }
    }
    function unindex(id, nets) {
      for (const n of nets) { const m = st.members.get(n); if (m) { m.delete(id); if (!m.size) st.members.delete(n); } }
      st.loose.delete(id);
    }
    // The objects of net n whose copper box meets b, of those want(id, item) asks for: fn(id, item). They come in the order of a grid of cells of 2, 16
    // and 128 mm, each object in the finest where it covers at most 64 (larger ones first of all): the coarsest
    // first, by the first cell the query meets the object in, then as they stand on the board, an edited object last
    // (st.late: id → its turn). Findings made again join the list in this order.
    const LEVELS = [2, 16, 128];
    function near(n, b, board, want, fn) {
      const members = st.members.get(n), found = [];
      if (!members) return;
      const visit = id => {
        if (!members.has(id) || !want(id, board.order.get(id))) return;
        let box = board.reach.get(id);
        if (box === undefined) board.reach.set(id, box = copperBox(board.order.get(id), board.doc, board.defs));
        if (!overlaps(box, b)) return;
        const level = LEVELS.findIndex(s => (Math.floor(box[2] / s) - Math.floor(box[0] / s) + 1) * (Math.floor(box[3] / s) - Math.floor(box[1] / s) + 1) <= 64), s = LEVELS[level];
        found.push({id, level: s ? level : LEVELS.length, x: s ? Math.floor(Math.max(b[0], box[0]) / s) : 0, y: s ? Math.floor(Math.max(b[1], box[1]) / s) : 0, late: st.late.get(id) ?? 0});
      };
      // (a large box, a pour's, holds objects of every net: the net's own can be fewer than its share of the board's)
      const size = q => (q[2] - q[0]) * (q[3] - q[1]);
      if (members.size < board.size() * size(b) / size(st.area)) for (const id of members) visit(id);
      else {
        board.loose ??= globalThis.WaffleSpatial.create([...st.loose.keys()], id => st.loose.get(id), LEVELS[0]);
        for (const id of board.loose.query(b)) visit(id);
        const w = st.slack;
        for (const id of board.near([b[0] - w, b[1] - w, b[2] + w, b[3] + w])) visit(id);
      }
      const rank = board.order.ranks();
      found.sort((p, q) => q.level - p.level || p.x - q.x || p.y - q.y || p.late - q.late || rank.get(p.id) - rank.get(q.id));
      for (const f of found) fn(f.id, board.order.get(f.id));
    }
    // The findings: st.out lists every one, and is the list update() returns. It is changed in place:
    // a finding joins at the end and leaves by the last one taking its place (st.at: finding → place),
    // so an update costs the findings it changed. byTrack, byPart and byObsolete say which are an object's.
    function add(v) { st.at.set(v, st.out.length); st.out.push(v); }
    function drop(v) {
      const k = st.at.get(v);
      if (k === undefined) return;
      const last = st.out.pop();
      if (last !== v) { st.out[k] = last; st.at.set(last, k); }
      st.at.delete(v);
    }
    function put(list) { for (const v of list) { let l = st.byTrack.get(v.id); if (!l) st.byTrack.set(v.id, l = []); l.push(v); add(v); } }
    function clearTrack(id) { const l = st.byTrack.get(id); if (!l) return; for (const v of l) drop(v); st.byTrack.delete(id); }
    // A part's courtyard and lifecycle findings, found again.
    function checkPart(doc, defs, id, part, court) {
      for (const by of [st.byPart, st.byObsolete]) { const v = by.get(id); if (v) { drop(v); by.delete(id); } }
      if (part?.kind !== "part") return;
      const v = courtyardOf(doc, defs, part, court); if (v) { st.byPart.set(id, v); add(v); }
      const ob = obsoletePartOf(doc, defs, part); if (ob) { st.byObsolete.set(id, ob); add(ob); }
    }
    // given: the board's objects at the journal's position (boardObjects); without them the extras keep their own.
    function full(doc, defs, cursor, given, inputs, later = false) {
      const keptAntennae = later && st ? [...st.byTrack.values()].flat() : null;
      st = {cursor, defs, inputs, pours: later && st ? st.pours : pourStampOf(doc), own: null, twice: false, members: new Map(), loose: new Map(), late: new Map(), turn: 0, slack: 0, area: [Infinity, Infinity, -Infinity, -Infinity], maxW: 0,
        byTrack: new Map(), byPart: new Map(), byObsolete: new Map(), out: [], at: new Map(), copper: WaffleLandContours.copperLookup(doc, defs),
        owedWhole: new Set(), owedLocal: new Map(), owedFull: later};
      const S = globalThis.WaffleEditSummary, court = courter(doc), seen = new Map(), boxes = new Map(), placed = new Map();
      const board = given || {box: id => boxes.get(id)};
      // Of two objects under one id the first counts (and every update checks the board again).
      for (const row of doc.items) {
        const i = plain(row), {id, kind} = i;
        if (seen.has(id)) { st.twice = true; continue; }
        seen.set(id, row);
        const lands = isLand(kind) ? contactsOf(doc, defs, i, st.copper) : null;
        if (lands) placed.set(row, lands);
        const nets = copperNets(i, S.netsOf(i), kind, lands), box = nets.length ? copperBox(i, doc, defs, lands) : null;
        if (!given) boxes.set(id, box);
        if (nets.length) index(id, i, nets, box, board);
        if (kind === "part") {
          const v = courtyardOf(doc, defs, i, court); if (v) st.byPart.set(id, v);
          const ob = obsoletePartOf(doc, defs, i); if (ob) st.byObsolete.set(id, ob);
        }
      }
      // The list starts as a full pass gives it: track ends, then courtyards, then lifecycle.
      if (!given) st.own = globalThis.WaffleSpatial.boardObjects(globalThis.WaffleSpatial.boardOrder(doc), boxes);
      if (later) { if (keptAntennae?.length) put(keptAntennae.filter(v => isTrack(seen.get(v.id)))); }
      else put(antennae(danglingEnds(doc, defs, doc.items, null, placed), id => seen.get(id), labeller()));
      for (const v of st.byPart.values()) add(v);
      for (const v of st.byObsolete.values()) add(v);
    }
    // The tracks of net n whose antenna status an edit with these boxes can change: those with an end in a box.
    function tracksNear(n, boxes, board, out) {
      const g = st.maxW + 1e-5;
      for (const b0 of boxes) {
        const b = [b0[0] - g, b0[1] - g, b0[2] + g, b0[3] + g];
        near(n, b, board, (id, i) => {
          if (out.has(id) || !isTrack(i) || (i.net || "") !== n) return false;
          const p = i.points, a = p[0], z = p.at(-1);
          return a[0] >= b[0] && a[0] <= b[2] && a[1] >= b[1] && a[1] <= b[3] || z[0] >= b[0] && z[0] <= b[2] && z[1] >= b[1] && z[1] <= b[3];
        }, id => out.add(id));
      }
    }
    function recheck(doc, defs, n, tracks, board, label) {
      if (!tracks.size) return;
      // Everything of the net an end of these tracks can touch, and the tracks themselves. An end of a
      // track of half-width w touches only copper within w of it, and an object's box holds its copper.
      const items = new Set(), liveTracks = new Set();
      for (const id of tracks) {
        const i = board.order.get(id);
        if (!isTrack(i) || (i.net || "") !== n) continue;
        liveTracks.add(id);
        const {points} = i, g = (i.width || 0) / 2 + 1e-5; items.add(i);
        for (const q of [points[0], points.at(-1)]) {
          const b = [q[0] - g, q[1] - g, q[0] + g, q[1] + g];
          near(n, b, board, () => true, (other, o) => items.add(o));
        }
      }
      if (!liveTracks.size) return;
      for (const id of liveTracks) clearTrack(id);
      const ends = danglingEnds(doc, defs, [...items], new Set([n])).filter(x => liveTracks.has(x.id));
      put(antennae(ends, id => board.order.get(id), label));
    }
    // What the extras read outside the objects: the library, the project, parameters and the board's own
    // fields (layer names, layer stack …). Length tuning's records are read by length tuning alone.
    const outsideMoved = o => o.library || o.project || o.parameters || [...o.keys].some(k => k !== "lengthTuning");
    function update(doc, defs, journal) {
      const E = globalThis.WaffleEditSummary, store = journal && (journal.store || globalThis.WaffleJournal);
      const env = store ? {store, project: journal.project, defs, settle: journal.settle !== false} : null;
      const S = env && st?.cursor ? E.of(doc, st.cursor, env) : null, cursor = S ? S.cursor : env ? E.cursor(doc, env) : null;
      // (st.loose is by the boxes of the board's objects it was found with: given ones or its own.)
      const inputs = R().kit.boardInputs(doc, defs, {layers: journal?.board?.layers});
      const later = journal?.copper === false, pours = later ? null : pourStampOf(doc);
      if (!st || st.twice || !journal?.board === !st.own || !S?.outside || defs !== st.defs || (!later && (st.owedFull || !samePourStamp(st.pours, pours))) || outsideMoved(S.outside) || R().kit.inputMoved(st.inputs, inputs))
        full(doc, defs, cursor, journal?.board, inputs, later);
      else if (S.objects.size || (!later && (st.owedWhole.size || st.owedLocal.size))) {
        // The board's objects at this position, and the reach boxes read of them in this update.
        if (st.own && S.objects.size) st.own.order.follow(S.objects, store.orderedItemChanges?.(doc, st.cursor.seq, id => st.own.order.has(id)) ?? null);
        const board = {...(journal.board || st.own), doc, defs, reach: new Map()};
        st.cursor = cursor;
        const whole = later ? st.owedWhole : new Set(st.owedWhole), local = later ? st.owedLocal : new Map(st.owedLocal), parts = new Set(), label = labeller();
        if (!later) { st.owedWhole.clear(); st.owedLocal.clear(); }
        // A net with few members is checked whole. Of a larger one, the tracks with an end in the
        // object's old or new box, and the object itself when it is a track.
        const note = (n, box, track) => {
          if ((st.members.get(n)?.size || 0) <= SMALL) { whole.add(n); return; }
          let l = local.get(n); if (!l) local.set(n, l = {boxes: [], tracks: new Set()});
          if (box) l.boxes.push(box);
          if (track != null) l.tracks.add(track);
        };
        for (const [id, o] of S.objects) {
          const was = o.was, live = o.now ? S.items.get(id) : null;
          const wasItem = was ? plain(was.item) : null, liveItem = live ? plain(live) : null;
          const wasLands = wasItem && isLand(wasItem.kind) ? contactsOf(doc, defs, wasItem, st.copper) : null;
          const nowLands = liveItem && isLand(liveItem.kind) ? contactsOf(doc, defs, liveItem, st.copper) : null;
          const wasNets = wasItem ? copperNets(wasItem, was.nets, wasItem.kind, wasLands) : NONE;
          const nowNets = liveItem ? copperNets(liveItem, o.now.nets, liveItem.kind, nowLands) : NONE;
          const wasBox = wasNets.length ? copperBox(wasItem, doc, defs, wasLands) : null;
          const nowBox = nowNets.length ? copperBox(liveItem, doc, defs, nowLands) : null;
          if (wasNets.length) unindex(id, wasNets);
          st.own?.set(id, live ? nowBox : undefined);
          st.late.set(id, ++st.turn);
          if (nowNets.length) index(id, live, nowNets, nowBox, board);
          if (later ? was?.kind === "track" && !isTrack(live) : (was?.kind === "track" || live?.kind === "track")) clearTrack(id);
          if (was?.kind === "part" || live?.kind === "part") parts.add(id);
          for (const n of wasNets) note(n, wasBox, null);
          for (const n of nowNets) note(n, nowBox, isTrack(live) ? id : null);
        }
        if (!later) {
          for (const n of whole) {
            const tracks = new Set();
            for (const id of st.members.get(n) || []) if (isTrack(board.order.get(id))) tracks.add(id);
            recheck(doc, defs, n, tracks, board, label);
          }
          for (const [n, l] of local) { if (whole.has(n)) continue; tracksNear(n, l.boxes, board, l.tracks); recheck(doc, defs, n, l.tracks, board, label); }
        }
        if (parts.size) {
          const court = courter(doc);
          for (const id of parts) checkPart(doc, defs, id, S.items.get(id), court);
        }
      } else st.cursor = cursor;
      return st.out;
    }
    return {update, reset() { st = null; }, state: () => st};
  }
  function augment(result, doc, defs, options = {}, findings) {
    if (!result || doc?.kind !== "pcb") return result;
    const {limit = Infinity} = options;
    const selected = Object.keys(EXTRA).filter(type =>
      !result.rules.some(r => r.id === "atrium-" + type) &&
      (globalThis.WaffleRules?.checkSelected(doc, type, options) ?? (options.types ? options.types.includes(type) : type !== "courtyard")));
    if (!selected.length) return result;
    const extra = findings ?? checks(doc, defs, selected);
    for (const [type, info] of Object.entries(EXTRA)) {
      if (!selected.includes(type)) continue;
      const id = "atrium-" + type;
      const warnings = extra.filter(v => v.type === type);
      if (type === "obsoletePart" && !warnings.length && !(options.types && options.types.includes(type))) continue;
      result.rules.push({id, type, name: info.title, description: info.title + " (" + info.description + ")", count: warnings.length});
      for (const v of warnings.slice(0, limit)) result.violations.push(v);
      result.total += warnings.length;
    }
    return result;
  }
  const mine = v => Object.hasOwn(EXTRA, v.type);
  // engine (optional, from extras()) with the journal it reads: only what the edits touched is checked again.
  function online(doc, defs, list, engine, journal) {
    try {
      if (engine) return list.filter(v => !mine(v)).concat(engine.update(doc, defs, journal));
      if (journal?.copper === false) {
        const live = new Map();
        for (const i of doc.items || []) if (!live.has(i.id)) live.set(i.id, i);
        return list.filter(v => !mine(v) || v.type === "netAntennae" && isTrack(live.get(v.id))).concat(checks(doc, defs, ["courtyard", "obsoletePart"]));
      }
      return list.filter(v => !mine(v)).concat(checks(doc, defs));
    } catch { engine?.reset(); return list; }
  }

  // ------------------------------------------------------------------ fixes
  const item = (doc, id) => doc.items.find(i => i.id === id);
  const libFor = (doc, defs, part) => { const d = defs.get(part.def); return d?.mirrorOf ? {def: defs.get(d.mirrorOf) || d, mirror: !!defs.get(d.mirrorOf)} : {def: d, mirror: false}; };
  // A 45° bump of track t at point c by delta along normal n, over half length F.
  function bump(t, c, n, delta, F) {
    const pts = t.points;
    let k = 1, best = Infinity;
    for (let j = 1; j < pts.length; j++) { const q = closest(c, pts[j - 1], pts[j]).d; if (q < best) { best = q; k = j; } }
    const a = pts[k - 1], b = pts[k], L = dist(a, b); if (L < 1e-9) return null;
    const u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L], s = closest(c, a, b).t * L;
    const s1 = s - F - delta, s2 = s + F + delta, at = x => [a[0] + u[0] * x, a[1] + u[1] * x];
    const off = (p, d) => [p[0] + n[0] * d, p[1] + n[1] * d];
    let mid;
    if (s1 > 1e-6 && s2 < L - 1e-6) mid = [at(s1), off(at(s - F), delta), off(at(s + F), delta), at(s2)];
    else {
      // Too short for a bump: move the whole segment, when neither end is a track end.
      if (k - 1 === 0 || k === pts.length - 1) return null;
      return {points: [...pts.slice(0, k - 1), off(a, delta), off(b, delta), ...pts.slice(k + 1)]};
    }
    return {points: [...pts.slice(0, k), ...mid, ...pts.slice(k)].map(p => [r4(p[0]), r4(p[1])])};
  }
  function otherPoint(doc, defs, v, t) {
    const o = v.otherId && v.otherId !== t.id ? item(doc, v.otherId) : v.id !== t.id ? item(doc, v.id) : null;
    if (!o) return {at: v.otherAt || v.at, size: .3};
    if (o.kind === "track" && o.points?.length > 1) {
      let best = null;
      for (let k = 1; k < o.points.length; k++) { const c = closest(v.at, o.points[k - 1], o.points[k]); if (!best || c.d < best.d) best = c; }
      return {at: best.at, size: (o.width || 0) / 2};
    }
    if (o.kind === "via") return {at: [o.x, o.y], size: (o.diameter || .6) / 2};
    if (o.kind === "part") {
      const pads = padsOf({items: [o]}, defs); let best = null;
      for (const p of pads) { const d = dist(p.at, v.at); if (!best || d < best.d) best = {d, p}; }
      return best ? {at: best.p.at, size: Math.max(best.p.w, best.p.h) / 2} : {at: [o.x, o.y], size: .5};
    }
    return {at: Number.isFinite(o.x) ? [o.x, o.y] : v.at, size: Math.max(o.w || 0, o.h || 0, o.diameter || 0) / 2 || .3};
  }
  function clearanceFixes(doc, defs, v, len) {
    const out = [];
    for (const id of [v.id, v.otherId]) {
      const t = id && item(doc, id);
      if (!t || t.kind !== "track" || t.locked || out.some(f => f.track === id)) continue;
      const o = otherPoint(doc, defs, v, t), deficit = Math.max(.005, (v.required ?? .2) - (v.actual ?? 0)) + .005;
      // Away from the other object, perpendicular to the segment at the conflict.
      let k = 1, best = Infinity;
      for (let j = 1; j < t.points.length; j++) { const q = closest(v.at, t.points[j - 1], t.points[j]).d; if (q < best) { best = q; k = j; } }
      const a = t.points[k - 1], b = t.points[k], L = dist(a, b) || 1, u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
      let n = [-u[1], u[0]];
      const on = closest(o.at, a, b).at, away = [on[0] - o.at[0], on[1] - o.at[1]];
      if (away[0] * n[0] + away[1] * n[1] < 0) n = [-n[0], -n[1]];
      const F = o.size + (t.width || 0) / 2 + (v.required ?? .2);
      for (const mult of [1, 1.6, 2.5]) {
        const delta = r4(deficit * mult), plan = bump(t, on, n, delta, F);
        if (!plan) break;
        out.push({id: "nudge-" + id + "-" + mult, track: id, label: "Nudge track " + len(delta), detail: "Moves the track away from the other object with a short 45° jog.", items: [id],
          run: d => { const x = item(d, id); if (x) x.points = plan.points; }});
      }
      const w = t.width || 0, w2 = r4(w - 2 * deficit);
      if (w2 > 0) out.push({id: "width-" + id, track: id, label: "Reduce width to " + len(w2), detail: "Narrows this track; the width rule must allow it.", items: [id],
        run: d => { const x = item(d, id); if (x) x.width = w2; }});
    }
    return out;
  }
  function stubFixes(doc, v) {
    const t = item(doc, v.id); if (!t || t.kind !== "track") return [];
    if (v.end < 0 || t.points.length < 3) return [{id: "delete-" + t.id, label: "Delete the unconnected track", detail: "Removes the track; nothing of its net is lost.", items: [t.id], run: d => { d.items = d.items.filter(i => i.id !== t.id); }}];
    return [{id: "trim-" + t.id, label: "Delete the stub segment", detail: "Removes the last segment, which leads nowhere.", items: [t.id],
      run: d => { const x = item(d, t.id); if (x) x.points = v.end ? x.points.slice(0, -1) : x.points.slice(1); }},
    {id: "delete-" + t.id, label: "Delete the whole track", detail: "Removes the track.", items: [t.id], run: d => { d.items = d.items.filter(i => i.id !== t.id); }}];
  }
  // Clips a polyline against a (rotated) rectangle; returns the pieces outside it.
  function clipOut(points, c, w, h, angle, minLen = 1e-6) {
    const toL = p => rot([p[0] - c[0], p[1] - c[1]], -angle), toW = q => { const p = rot(q, angle); return [r4(p[0] + c[0]), r4(p[1] + c[1])]; };
    const pieces = []; let cur = [];
    const ins = q => Math.abs(q[0]) < w / 2 - 1e-9 && Math.abs(q[1]) < h / 2 - 1e-9;
    for (let k = 1; k < points.length; k++) {
      const p = toL(points[k - 1]), q = toL(points[k]);
      // Parametric entry and exit of the box (Liang–Barsky).
      let t0 = 0, t1 = 1; const dx = q[0] - p[0], dy = q[1] - p[1];
      let hit = true;
      for (const [pp, qq] of [[-dx, p[0] + w / 2], [dx, w / 2 - p[0]], [-dy, p[1] + h / 2], [dy, h / 2 - p[1]]]) {
        if (Math.abs(pp) < 1e-12) { if (qq < 0) { hit = false; break; } continue; }
        const r = qq / pp; if (pp < 0) { if (r > t1) { hit = false; break; } if (r > t0) t0 = r; } else { if (r < t0) { hit = false; break; } if (r < t1) t1 = r; }
      }
      const at = t => [p[0] + dx * t, p[1] + dy * t];
      if (!cur.length) cur.push(toW(p));
      if (!hit || t1 - t0 < 1e-9 || (!ins(at((t0 + t1) / 2)) && t1 - t0 < 1e-9)) { cur.push(toW(q)); continue; }
      if (t0 > 1e-9) cur.push(toW(at(t0)));
      if (cur.length > 1) pieces.push(cur);
      cur = t1 < 1 - 1e-9 ? [toW(at(t1)), toW(q)] : [];
    }
    if (cur.length > 1) pieces.push(cur);
    return pieces.filter(pc => pc.length > 1 && pc.slice(1).reduce((s, p, i) => s + dist(p, pc[i]), 0) > minLen);
  }
  function silkFixes(doc, defs, rules, v) {
    const owner = item(doc, v.id), padOwner = item(doc, v.otherId); if (!owner || !padOwner) return [];
    const pads = padsOf({items: [padOwner]}, defs);
    let pad = null; for (const p of pads) if (!pad || dist(p.at, v.otherAt || v.at) < dist(pad.at, v.otherAt || v.at)) pad = p;
    if (!pad) return [];
    let exp = .1016; try { exp = R().expansion?.(doc, "solder", pad.item || {kind: "pad", number: pad.number, layer: pad.layer}, {parent: pad.part || null, rules}) ?? exp; } catch { /* default */ }
    if (!Number.isFinite(exp)) exp = .1016;
    const out = [];
    for (const mult of [1, 1.5]) {
      const grow = (Math.max(exp, 0) + (v.required ?? .1)) * mult + .01;
      if (owner.kind === "graphic" && owner.points?.length > 1 && SILK.has(owner.layer)) {
        const pieces = clipOut(owner.closed ? [...owner.points, owner.points[0]] : owner.points, pad.at, pad.w + 2 * (grow + (owner.width || 0) / 2), pad.h + 2 * (grow + (owner.width || 0) / 2), pad.angle, Math.max(.05, owner.width || 0));
        out.push({id: "clip-" + owner.id + "-" + mult, label: "Clip the overlay line" + (mult > 1 ? " (wider gap)" : ""), detail: "Cuts the line where it crosses the mask opening of the pad.", items: [owner.id],
          run: d => { const i = d.items.findIndex(x => x.id === owner.id); if (i < 0) return; const base = d.items[i], next = pieces.map((pts, k) => ({...base, id: k ? A().id() : base.id, points: pts, closed: false}));
            d.items.splice(i, 1, ...next); }});
      } else if (owner.kind === "part" && owner === padOwner) {
        const {def, mirror} = libFor(doc, defs, owner); if (!def?.footprint) continue;
        // The pad in the footprint's own frame.
        const local = A().pins({x: 0, y: 0, angle: 0, def: owner.def}, defs.get(owner.def), "pcb").find(p => String(p.number) === pad.number);
        if (!local) continue;
        const c = mirror ? [-local.at[0], local.at[1]] : local.at, ang = (mirror ? -1 : 1) * (local.angle || 0);
        out.push({id: "clipfp-" + def.id + "-" + mult, label: "Clip the footprint silk at pad " + pad.number + (mult > 1 ? " (wider gap)" : ""), detail: "Edits footprint " + (def.footprint.name || def.name) + ": every instance changes.",
          lib: def.id, run: (d, lib) => { const fp = lib.get(def.id).footprint; const next = [];
            for (const s of fp.shapes || []) {
              const silk = SILK.has(s.layer) || s.style === "silk";
              if (!silk || !s.points || s.points.length < 2 || s.fill) { next.push(s); continue; }
              const pts = s.closed ? [...s.points, s.points[0]] : s.points;
              for (const pc of clipOut(pts, c, pad.w + 2 * (grow + (s.width || 0) / 2), pad.h + 2 * (grow + (s.width || 0) / 2), ang, Math.max(.05, s.width || 0))) next.push({...s, points: pc, closed: false});
            }
            fp.shapes = next; }});
      }
    }
    return out;
  }
  // Every land of a via or pad on the board that is smaller than `size`, on any layer, grows to it.
  const raise = (doc, id, size, defs) => E().applyField(doc, null, [id], "minLand", size, defs);
  function ringFixes(doc, defs, v, len) {
    const o = item(doc, v.id), need = (v.required ?? .1) + .001; if (!o) return [];
    if (o.kind === "via") { const d = r4((o.drill || 0) + 2 * need); return [{id: "via-" + o.id, label: "Enlarge the via to " + len(d), detail: "Keeps the drill, grows every land that is smaller.", items: [o.id], run: x => raise(x, o.id, d, defs)}]; }
    if (o.kind === "pad") { const d = r4((o.drill || 0) + 2 * need); return [{id: "pad-" + o.id, label: "Enlarge the pad to " + len(d), detail: "Grows every side that is smaller.", items: [o.id], run: x => raise(x, o.id, d, defs)}]; }
    if (o.kind === "part") {
      const pads = padsOf({items: [o]}, defs); let pad = null; for (const p of pads) if (p.drill > 0 && (!pad || dist(p.at, v.at) < dist(pad.at, v.at))) pad = p;
      if (!pad) return [];
      const {def} = libFor(doc, defs, o), d = r4(pad.drill + 2 * need);
      return [{id: "fppad-" + def.id + "-" + pad.number, lib: def.id, label: "Enlarge pad " + pad.number + " to " + len(d), detail: "Edits footprint " + (def.footprint?.name || def.name) + ": every instance changes.",
        run: (x, lib) => { for (const p of lib.get(def.id).footprint.pads || []) if (String(p.number) === pad.number) E().raiseLands(p, d); }}];
    }
    return [];
  }
  function courtyardFixes(doc, defs, v, len) {
    const o = item(doc, v.id); if (!o || o.kind !== "part") return [];
    const {def} = libFor(doc, defs, o); const fp = def?.footprint; if (!fp) return [];
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    const add = p => { b = [Math.min(b[0], p[0]), Math.min(b[1], p[1]), Math.max(b[2], p[0]), Math.max(b[3], p[1])]; };
    for (const p of fp.pads || []) for (const s of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) { const q = rot([s[0] * (p.w || p.diameter || .5) / 2, s[1] * (p.h || p.diameter || .5) / 2], p.angle || 0); add([q[0] + p.x, q[1] + p.y]); }
    for (const s of fp.shapes || []) { if (s.points) s.points.forEach(add); else if (s.kind === "circle") { add([s.x - s.r, s.y - s.r]); add([s.x + s.r, s.y + s.r]); } }
    if (!Number.isFinite(b[0])) return [];
    const up = x => Math.ceil(x * 20 - 1e-9) / 20, dn = x => Math.floor(x * 20 + 1e-9) / 20, e = .25;
    const c = [r4(dn(b[0] - e)), r4(dn(b[1] - e)), r4(up(b[2] + e)), r4(up(b[3] + e))];
    return [{id: "court-" + def.id, lib: def.id, label: "Add a courtyard (" + len(c[2] - c[0]) + " × " + len(c[3] - c[1]) + ")", detail: "Adds the courtyard to footprint " + (fp.name || def.name) + " (pads and body + " + len(.25) + ").",
      run: (x, lib) => { const f = lib.get(def.id).footprint; f.courtyard = c; f.shapes = [...(f.shapes || []), {kind: "path", points: [[c[0], c[1]], [c[2], c[1]], [c[2], c[3]], [c[0], c[3]]], closed: true, layer: "Mechanical 15", style: "courtyard", width: .05}]; }}];
  }
  function fixesFor(doc, defs, rules, v, unit) {
    if (!v || !FIXABLE.has(v.type)) return [];
    const len = mm => Waffle.units.format(mm, unit, 3);
    try {
      if (v.type === "clearance") return v.stale ? [] : clearanceFixes(doc, defs, v, len);
      if (v.type === "width") { const t = item(doc, v.id); return t?.kind === "track" && v.limit === "min" && v.required > 0 ? [{id: "minw-" + t.id, label: "Set width to " + len(v.required) + " (minimum)", detail: "Widens the track to the rule's minimum.", items: [t.id], run: d => { const x = item(d, t.id); if (x) x.width = v.required; }}] : []; }
      if (v.type === "netAntennae") return stubFixes(doc, v);
      if (v.type === "silkToMask") return silkFixes(doc, defs, rules, v);
      if (v.type === "annularRing") return ringFixes(doc, defs, v, len);
      if (v.type === "courtyard") return courtyardFixes(doc, defs, v, len);
    } catch (e) { globalThis.console?.warn?.("DRC fix", e); }
    return [];
  }
  const hasFix = v => !!v && FIXABLE.has(v.type) && !v.stale && (v.type !== "width" || v.limit === "min");
  const LABEL = {clearance: "nudge the track or reduce its width", width: "set the minimum width", netAntennae: "delete the stub", silkToMask: "clip the silk",
    annularRing: "enlarge the land", courtyard: "add a courtyard"};
  function hint(v) { return hasFix(v) ? "Fix: " + LABEL[v.type] + " — click the marker" : ""; }
  const fixLabel = v => hasFix(v) ? LABEL[v.type] : "";

  // Runs a fix on copies and re-checks the region it changed.
  // A finding's identity across two checks of a board: its type and the objects, pads and poured copper it names (fix previews, run_drc's change).
  const findingKey = x => x.type + "|" + A().aboutKey(x);
  function preview(doc, defs, rules, v, fix) {
    const d = {...doc, items: doc.items.map(i => clone(i))}, lib = new Map();
    if (fix.lib) {
      const base = defs.get(fix.lib); lib.set(fix.lib, clone(base));
    }
    fix.run(d, lib);
    let defs2 = defs;
    if (lib.size) {
      defs2 = new Map(defs);
      for (const [id, def] of lib) {
        defs2.set(id, def);
        // Bottom-side mirrors of the edited footprint, regenerated as an edit does (board-edit.js).
        for (const [k, m] of defs) if (m?.mirrorOf === id) { try { defs2.set(k, {...m, footprint: A().pcbMirror.footprint(def.footprint, 0)}); } catch { /* keep */ } }
      }
    }
    const check = (dd, df) => {
      let list = [];
      const types = Object.hasOwn(EXTRA, v.type) ? [] : [v.type, ...(v.type === "clearance" || v.type === "width" || v.type === "netAntennae" ? ["clearance", "width"] : [])];
      try { if (types.length && R()?.drc) list = R().drc(dd, df, rules, {types: [...new Set(types)], limit: 2000}).violations; } catch { list = []; }
      try { list = list.concat(checks(dd, df)); } catch { /* none */ }
      return list;
    };
    const near = x => (x.at && v.at && dist(x.at, v.at) < 3) || x.id === v.id || x.id === v.otherId;
    const before = check(doc, defs).filter(near), after = check(d, defs2).filter(near);
    const had = new Set(before.map(findingKey));
    const remaining = after.filter(x => findingKey(x) === findingKey(v) || x.type === v.type && (x.id === v.id || x.id === v.otherId) && (!v.otherId || x.otherId === v.otherId || x.id === v.otherId));
    const introduced = after.filter(x => !had.has(findingKey(x)));
    return {doc: d, defs: defs2, lib, clears: !remaining.length, remaining, introduced, ok: !remaining.length && !introduced.length};
  }
  // Applies a fix to the live document (and library); call inside one editor edit.
  // What a fix changes, for the edit that applies it (the undo journal's hint): the object it names, by id
  // (a clipped line keeps its id and gains pieces after it), or the footprint it edits in the library.
  const touchedBy = (doc, fix) => [{doc, items: fix.items || [], ...(fix.lib ? {library: [fix.lib]} : {})}];
  function apply(doc, project, fix) {
    const lib = new Map();
    if (fix.lib) { const def = project.library.find(x => x.id === fix.lib); if (def) lib.set(fix.lib, def); }
    const r = fix.run(doc, lib);
    if (r && !r.changed) throw Object.assign(Error(E().resultText(r)), {quiet: true});
  }

  return Object.freeze({checks, extras, danglingEnds, hasCourtyard, augment, online, fixesFor, findingKey, preview, apply, hasFix, canFix: hasFix, hint, fixLabel, clipOut, EXTRA,
    // The popover and the inline list (drc-fixes-ui.js) read these too.
    padsOf, touchedBy, dist, LABEL});
})();
