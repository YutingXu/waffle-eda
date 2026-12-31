"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
if (!globalThis.WafflePCBAppearance && typeof require === "function") require("../pcb-editing/pcb-appearance.js");
if (!globalThis.WaffleLandContours && typeof require === "function") require("../../kernel/geometry/land-contours.js");
// Design Insights for boards (insights.js is the engine). Each check is advice with a short why,
// tuned for few false positives; a one-click fix is offered where the change is unambiguous
// (one undo step). DRC owns the hard limits: where an enabled rule already reports a case
// (Return Path, Current Capacity, HDI vias, Differential Pairs Routing), the insight stays quiet.
//
//   neck          poured copper narrowing between two wider areas, the only path between them
//                 (distance transform of each poured island, merge tree of its maxima; heavy)
//   returnPlane   high-speed tracks over a void or split in their reference plane, and layer
//                 changes without a stitching via or capacitor nearby (si.js, return-path.js; heavy)
//   acuteAngle    track corners and junctions below 90° (acid traps); fix: cut the corner
//   stub          a branch off a high-speed net between its pads (a stub)
//   widthCurrent  track width below or within 20 % of the IPC-2152 width for the net's current; fix: widen
//   thermalCurrent relief spokes too thin for the net's current; fix: connect those pads directly
//   viaInPad      a via inside an SMD pad without fill (IPC-4761 V–VII); fix: mark it filled and capped
//   decap         a power pin's nearest decoupling capacitor far away
//   diffPair      uncoupled length close to the limit, or long without one; P/N length skew
//   crosstalk     long parallel runs with a high near-end crosstalk estimate (si.js; heavy)
//   silk          board silkscreen over exposed pads
//   ringMin       annular ring at the rule minimum (no margin for drill wander); fix: enlarge the via
//   edgeCopper    copper just above the board-outline clearance minimum
//   deadCopper    poured islands that touch nothing of their pour's net (dead copper kept: Remove Dead
//                 Copper off), each with its location; fix: turn Remove Dead Copper on
//   pourFailed    a pour whose last refill failed (core error, worker hang, time budget, a rule
//                 that cannot be applied): it is stale, with the copper it had, if any (polygon-pour.js failures)
globalThis.WaffleInsightsPCB = (() => {
  const G = globalThis, I = () => G.WaffleInsights;
  const I18N = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  // ")" is ")" after a placeholder (scripts/i18n-extract.py ends a define() table at the first "})").
  const t = I18N.define({
    "insights.neck.title": "Narrow neck in a pour",
    "insights.neck.message": "The {net} pour on {layer} narrows to {width} between two wider areas.",
    "insights.neck.current": " At {amps} A, IPC-2152 suggests at least {need} here.",
    "insights.neck.why": "All the current between the two areas, and the return current of the signals above them, has to squeeze through this neck: it has many times the resistance and inductance of the copper around it, heats first, and a thin bridge between wide copper is easily over-etched. Widen the gap the copper flows through, move what blocks it, or stitch both sides to another layer of the same net.",
    "insights.neck.pref_help": "Flag copper necks that may carry too little current.",
    "insights.neck.learn": "Planes and pours behave like wide, low-impedance conductors only where they are wide. A neck is found from the poured copper itself: the narrowest place on the widest path between two areas that are each much wider than the neck, when there is no other path between them. Parallel paths (a row of antipads, two bridges) are not reported. Threshold and sensitivity: Preferences › Design insights.",
    "insights.return.title": "Return path interrupted",
    "insights.return.void": "{net} runs {length} over a gap in its {ref} reference.",
    "insights.return.partial": "{net} runs {length} along the edge of its {ref} reference, partly off the copper.",
    "insights.return.split": "{net} crosses a split in its reference on {ref} ({from} → {to}).",
    "insights.return.straddle": "{net} straddles a split between two nets on {ref}.",
    "insights.return.via": "{net} changes layer {from} → {to} with no {ref} stitching via within {distance}.",
    "insights.return.cap": "{net} changes layer {from} → {to}; its reference changes net ({nets}) with no stitching capacitor within {distance}.",
    "insights.return.unassigned": "{net} changes layer {from} → {to} across an unassigned reference plane on {layers}; assign a board net to each plane layer to verify return-path stitching.",
    "insights.return.why": "A fast signal's return current flows in the reference plane right under the track. A gap or split forces it around: the loop area grows, the impedance jumps, and the signal radiates and couples into its neighbours. At a layer change the return current changes planes too; a stitching via (same net) or a capacitor (different nets) next to the signal via gives it a short path.",
    "insights.return.pref_help": "Flag gaps in the signal return path.",
    "insights.return.learn": "Checked for high-speed nets: differential pairs, nets with an impedance profile or a high-speed net class, and names such as CLK, USB, DDR, HDMI, PCIe, ETH or MIPI (Preferences › Design insights can include every signal net). The analysis is the board's own copper (Tools › Signal integrity). Nets covered by a Return Path design rule are left to DRC.",
    "insights.return.fix_via": "Add a {net} stitching via",
    "insights.acute.title": "Acute copper angle",
    "insights.acute.corner": "This {layer} track turns through a {angle}° corner.",
    "insights.acute.junction": "Tracks of {net} meet at {angle}° on {layer}.",
    "insights.acute.why": "Etchant pools in the narrow wedge of an acute angle (an acid trap) and can eat into the copper; the sharp corner also concentrates current and field. Use corners of 90° or more, or 45° bends.",
    "insights.acute.pref_help": "Flag sharp angles between copper segments.",
    "insights.acute.learn": "Junctions and corners narrower than the threshold angle are reported; Tools › DFM check checks the fab's limit. The fix replaces the corner with two obtuse bends.",
    "insights.acute.fix": "Cut the corner",
    "insights.stub.title": "Stub on a high-speed net",
    "insights.stub.message": "A {length} branch leaves {net} between its pads.",
    "insights.stub.why": "On a fast net every branch is a stub: the edge reflects from its open end and returns as ringing. Route through each pad in turn (daisy chain) or keep the branch much shorter than the rise time's length.",
    "insights.stub.pref_help": "Flag long branches with open ends.",
    "insights.stub.learn": "Reported for high-speed nets when a track joins the middle of another track of the same net away from any pad or via, and the branch is longer than the threshold.",
    "insights.width.title": "Track width for the current",
    "insights.width.below": "{net} is set to carry {amps} A; this {width} track is narrower than the {need} IPC-2152 suggests for a {rise} °C rise.",
    "insights.width.marginal": "{net} is set to carry {amps} A; this {width} track has only {margin} % margin over the {need} IPC-2152 width.",
    "insights.width.why": "Undersized copper heats, drops voltage and ages faster. A little margin covers etch tolerance, plating variation and neighbours that warm the track.",
    "insights.width.pref_help": "Compare track widths with expected current.",
    "insights.width.learn": "Currents come from Design › Design rules › Net currents (or Class currents). Widths use IPC-2152 with this board's copper thickness. Nets covered by a Current Capacity rule are checked by DRC below the limit; the insight only adds the marginal case.",
    "insights.width.fix": "Widen to {width}",
    "insights.thermal.title": "Thermal relief starves the current",
    "insights.thermal.message_one": "{count} relief pad on {net} ({label}) has spokes for about {spokes} of copper; the net is set to carry {amps} A ({need} by IPC-2152).", "insights.thermal.message": "{count} relief pads on {net} ({label}) have spokes for about {spokes} of copper; the net is set to carry {amps} A ({need} by IPC-2152).",
    "insights.thermal.why": "Relief spokes keep a pad easy to solder but are narrow conductors. A pin that carries the net's current through them heats and drops voltage at the joint.",
    "insights.thermal.pref_help": "Flag thermal spokes that may restrict current.",
    "insights.thermal.learn": "Spoke width and count come from the polygon connect style and its rules. Use a direct connection for high-current pins (as Auto does), more or wider spokes, or a pad override.",
    "insights.thermal.fix": "Connect these pads directly",
    "insights.vip.title": "Via in pad without fill",
    "insights.vip.message": "This via sits in pad {pad} and is not filled (IPC-4761 Type {type}).",
    "insights.vip.why": "An open via in an SMD pad wicks solder away from the joint and can leave voids under the part. Filled and capped vias (IPC-4761 Type VII) are flat and solderable; tell the fab with the via's fill type.",
    "insights.vip.pref_help": "Flag vias that can draw solder out of a pad.",
    "insights.vip.learn": "A via counts as in the pad when its centre is inside a footprint's SMD pad on the via's outer layer. HDI Vias rules with Require fill are reported by DRC instead.",
    "insights.vip.fix": "Mark filled and capped (Type VII)",
    "insights.decap.title": "Decoupling capacitor far from its pin",
    "insights.decap.message": "The nearest {net} decoupling capacitor ({cap}) is {distance} from {ref}-{pin}.",
    "insights.decap.why": "A decoupling capacitor works through the loop it forms with the pin: every millimetre of track and via adds inductance, so fast current pulses come from farther away and the supply rings. Put a small capacitor next to each power pin, with its own short via to ground.",
    "insights.decap.pref_help": "Flag capacitors too far from the power pin.",
    "insights.decap.learn": "For each power pin of an IC (U…, IC…), the capacitors (C…) between that net and a ground net are found and the nearest pad-to-pad distance compared with the threshold.",
    "insights.pair.title": "Differential pair coupling",
    "insights.pair.uncoupled": "{pair} runs {length} uncoupled ({max} allowed).",
    "insights.pair.uncoupled_free": "{pair} runs {length} uncoupled.",
    "insights.pair.skew": "{pair}: {p} and {n} differ by {skew} in length.",
    "insights.pair.why": "A differential pair rejects noise and keeps its impedance only while the two tracks stay together; uncoupled stretches and length skew turn part of the signal into common mode, which radiates.",
    "insights.pair.pref_help": "Flag pair spacing and length mismatch.",
    "insights.pair.learn": "From the signal integrity analysis of each pair (Design › Design rules › Differential pairs routing). Pairs over their max uncoupled length are reported by DRC; this tip appears from 80 % of it.",
    "insights.xtalk.title": "Long parallel run (crosstalk)",
    "insights.xtalk.message": "{victim} runs {length} beside {aggressor} ({gap} gap, {relation}): about {pct} % near-end crosstalk.",
    "insights.xtalk.same": "same layer",
    "insights.xtalk.adjacent": "adjacent layers",
    "insights.xtalk.why": "Tracks side by side couple through their mutual capacitance and inductance; the longer the run and the smaller the gap, the more of one signal appears on the other. Increase the gap (3× the height to the plane is a common rule), shorten the run, or route on layers at right angles.",
    "insights.xtalk.pref_help": "Flag parallel tracks likely to couple.",
    "insights.xtalk.learn": "A screening estimate from the signal integrity crosstalk model (Tools › Signal integrity), for high-speed nets only.",
    "insights.silk.title": "Silkscreen over a pad",
    "insights.silk.message": "Silkscreen crosses pad {pad}.",
    "insights.silk.why": "The fab clips silkscreen away from exposed copper, so the marking comes out broken, and ink left on a pad spoils the solder joint.",
    "insights.silk.pref_help": "Flag legend ink covering exposed pads.",
    "insights.silk.learn": "Board silkscreen lines and text over footprint and free pads on the same side. Tools › DFM check checks footprints' own silkscreen against the fab's limits.",
    "insights.ring.title": "Annular ring at the minimum",
    "insights.ring.message": "{what} ring {ring} is at the {min} minimum: no margin for drill wander.",
    "insights.ring.why": "Drills wander and holes come out a little larger than drawn. With no margin above the minimum, a small error breaks the ring out of the pad and weakens the joint to the track.",
    "insights.ring.pref_help": "Flag rings close to the fabrication minimum.",
    "insights.ring.learn": "Compared with the Minimum Annular Ring rule. The fix enlarges the via land to the minimum plus the margin.",
    "insights.ring.fix": "Enlarge to {diameter}",
    "insights.ring.via": "Via",
    "insights.ring.pad": "Pad",
    "insights.dead.title": "Dead copper in a pour",
    "insights.dead.message": "An island of the {name} pour ({area}) touches nothing on {net}.",
    "insights.dead.why": "Copper that connects to nothing of its net floats: it couples noise between the signals around it, can act as an antenna, and carries no current. Altium and most fabs expect it removed unless it is there on purpose (thieving, shielding stitched elsewhere).",
    "insights.dead.pref_help": "Flag copper left isolated after a pour.",
    "insights.dead.learn": "Reported for pours with a net whose Remove dead copper is off (Pours panel, or the pour's properties). Remove it there, stitch the island with a via, or keep it on purpose.",
    "insights.dead.fix": "Remove dead copper",
    "insights.pour.title": "Pour could not be refilled",
    "insights.pour.message": "The {name} pour kept its previous copper because {reason}. It stays stale until it repours.",
    "insights.pour.message_bare": "The {name} pour has no copper because {reason}.",
    "insights.pour.why": "Any copper shown for this pour is from before the last edits, so it may not clear new objects or connect new pads. Fabrication outputs fill the pour again first, and are not made if that fails too.",
    "insights.pour.pref_help": "Flag pours that need attention before export.",
    "insights.pour.learn": "A refill fails when a clearance, board outline clearance, polygon connect or width rule cannot be applied. Give the object the rule names a footprint, or a name no other object has. A refill also fails when its solve stops responding, runs past its time budget (60 s) or meets an internal error: simplify the outline or the objects in it, or raise its arc approximation. The other pours are refilled as usual. Use Repour all to try again.",
    "insights.edge.title": "Copper close to the board edge",
    "insights.edge.message": "Copper is {distance} from the board edge, {above} above the {min} minimum.",
    "insights.edge.why": "Board routing and V-scoring have a tolerance of a tenth of a millimetre or more; copper right at the clearance can be exposed or cracked when the board is separated.",
    "insights.edge.pref_help": "Flag copper near the fabrication edge clearance.",
    "insights.edge.learn": "Compared with the Board Outline Clearance rule plus the margin. Tools › DFM check also checks V-scores and mouse bites of a panel."
  });
  // A message with lengths in it, as parts: mm to 10 µm, mm3 to 1 µm.
  const U = G.Waffle.units, say = (key, args) => U.phrase(t, key, args), mm = v => U.length(v, 2), mm3 = v => U.length(v, 3);
  const N = v => String(Math.round(v * 100) / 100);
  const N3 = v => String(Math.round(v * 1000) / 1000);
  const layerName = WaffleLayers.name;
  const COPPER = /^(Top|Bottom|Inner \d+)$/;
  const SILK = /silk|overlay/i;
  // The kinds of object an area check asks the engine's index about (ctx.itemsIn).
  const TRACKS = ["track"], VIAS = ["via"], SILK_KINDS = ["graphic", "label"], HOLED = ["part", "pad", "via"], TRACKS_VIAS = ["track", "via"];

  // ---------------------------------------------------------------- fixes
  // Each fix is made here, from the values it needs: a fix lives as long as its finding is listed,
  // and a closure made inside a check would keep the check's whole pass (its context) alive with it.
  const itemOf = (doc, id, gone) => { const it = doc.items.find(i => i.id === id); if (!it) throw Error(gone); return it; };
  const viaFix = sug => ({label: t("insights.return.fix_via", {net: sug.net}), preview: {kind: "via", at: sug.at, diameter: sug.diameter},
    apply(doc, _project, _defs, touched) { const v = G.WaffleReturnPath.apply(doc, sug, {drill: G.WafflePref?.get?.("pcb.viaDrill", .3) ?? .3}); touched?.push({doc, items: [v]}); return [v.id]; }});
  const cornerFix = (id, at, idx) => ({label: t("insights.acute.fix"), apply(doc, _project, _defs, touched) {
    const it = doc.items.find(i => i.id === id), pts = it?.points;
    if (!pts || !pts[idx] || Math.hypot(pts[idx][0] - at[0], pts[idx][1] - at[1]) > 1e-6) throw Error("The track changed; check the board again.");
    const sameEnd = it.closed && pts.length > 2 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-9;
    const n = sameEnd ? pts.length - 1 : pts.length;
    const p = pts[idx], a = pts[(idx - 1 + n) % n], b = pts[(idx + 1) % n], la = Math.hypot(a[0] - p[0], a[1] - p[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const c = Math.min(.4 * la, .4 * lb, Math.max(2 * (+it.width || .2), .5));
    const q1 = [p[0] + (a[0] - p[0]) / la * c, p[1] + (a[1] - p[1]) / la * c].map(v => Math.round(v * 1e4) / 1e4);
    const q2 = [p[0] + (b[0] - p[0]) / lb * c, p[1] + (b[1] - p[1]) / lb * c].map(v => Math.round(v * 1e4) / 1e4);
    pts.splice(idx, 1, q1, q2);
    if (sameEnd && idx === 0) pts[pts.length - 1] = q1.slice();
    touched?.push({doc, items: [it]});
    return [id];
  }});
  const widthFix = (id, to) => ({label: say("insights.width.fix", {width: mm3(to)}), apply(doc, _project, _defs, touched) { const it = itemOf(doc, id, "The track is gone."); it.width = Math.round(to * 1e4) / 1e4; touched?.push({doc, items: [it]}); return [id]; }});
  const thermalFix = (id, keys) => ({label: t("insights.thermal.fix"), apply(doc, _project, _defs, touched) {
    const it = itemOf(doc, id, "The polygon is gone.");
    it.connectOverrides = {...(it.connectOverrides && typeof it.connectOverrides === "object" ? it.connectOverrides : {}), ...Object.fromEntries(keys.map(k => [k, "direct"]))};
    touched?.push({doc, items: [it]});
    return [id];
  }});
  const vipFix = id => ({label: t("insights.vip.fix"), apply(doc, _project, _defs, touched) { const it = itemOf(doc, id, "The via is gone."); it.ipc4761 = "VII"; it.viaInPad = true; touched?.push({doc, items: [it]}); return [id]; }});
  const ringFix = (id, to) => ({label: say("insights.ring.fix", {diameter: mm(to)}), apply(doc, _project, _defs, touched) { const it = itemOf(doc, id, "The via is gone."); it.diameter = to; touched?.push({doc, items: [it]}); return [id]; }});
  const deadFix = id => ({label: t("insights.dead.fix"), apply(doc, _project, _defs, touched) { const it = itemOf(doc, id, "The polygon is gone."); it.removeDeadCopper = true; touched?.push({doc, items: [it]}); return [id]; }});

  // ---------------------------------------------------------------- necks
  // Necks of one poured island (rings: Float64Array [x0,y0,x1,y1,…], outer ring first, then holes;
  // even-odd). A generator: yields between phases, returns [{at, a, b, width, sides:[wa, wb]}] or
  // null when the island is too large to resolve at the threshold.
  // Sorts a[0..n) ascending, stably (insertion below 32, else a bottom-up merge through t). The values are finite
  // (crossings of edges with finite ends on a row they cross): with a NaN the order would differ from Array sort's.
  function sortRow(a, t, n) {
    if (n < 32) {
      for (let i = 1; i < n; i++) { const v = a[i]; let j = i - 1; while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j--; } a[j + 1] = v; }
      return;
    }
    let src = a, dst = t;
    for (let w = 1; w < n; w *= 2) {
      for (let lo = 0; lo < n; lo += 2 * w) {
        const mid = Math.min(lo + w, n), hi = Math.min(lo + 2 * w, n);
        let i = lo, j = mid, k = lo;
        while (i < mid && j < hi) dst[k++] = src[j] < src[i] ? src[j++] : src[i++];
        while (i < mid) dst[k++] = src[i++];
        while (j < hi) dst[k++] = src[j++];
      }
      const s = src; src = dst; dst = s;
    }
    if (src !== a) a.set(src.subarray(0, n));
  }
  // Plain helpers keep necksOf's inner cell loops out of the generator's resumable state machine.
  function edt1d(g, d, v, z, len, INF) {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < len; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + g[v[k]]; }
  }
  function edtCols(inside, f, g, d, v, z, W, H, x0, x1, INF) {
    for (let x = x0; x < x1; x++) {
      for (let y = 0, idx = x; y < H; y++, idx += W) g[y] = inside[idx] ? INF : 0;
      edt1d(g, d, v, z, H, INF);
      for (let y = 0, idx = x; y < H; y++, idx += W) f[idx] = d[y];
    }
  }
  function edtRows(f, g, d, v, z, W, y0, y1, INF) {
    for (let y = y0; y < y1; y++) {
      const b = y * W;
      for (let x = 0; x < W; x++) g[x] = f[b + x];
      edt1d(g, d, v, z, W, INF);
      for (let x = 0; x < W; x++) f[b + x] = d[x];
    }
  }
  function mergeSlice(order, f, par, size, peak, NB, C, T, h, ratio, minSide, area, minArea, cands, k0, k1) {
    let lastF = -1, ws = 0;
    for (let k = k0; k < k1; k++) {
      const c = order[k];
      par[c] = c; size[c] = 1; peak[c] = c;
      const fc = f[c];
      if (fc !== lastF) { lastF = fc; ws = 2 * (Math.sqrt(fc) - .5) * h; }
      let ra = c;
      for (let q = 0; q < 8; q++) {
        const m = c + NB[q];
        if (m < 0 || m >= C || par[m] === -1) continue;
        let rb = m;
        while (par[rb] !== rb) { par[rb] = par[par[rb]]; rb = par[rb]; }
        if (ra === rb) continue;
        if (ws < T && size[ra] * area >= minArea && size[rb] * area >= minArea) {
          const wa = 2 * (Math.sqrt(f[peak[ra]]) - .5) * h, wb = 2 * (Math.sqrt(f[peak[rb]]) - .5) * h;
          const need = Math.max(ratio * Math.max(ws, h), minSide);
          if (wa >= need && wb >= need) cands.push({c, pa: peak[ra], pb: peak[rb], w: ws, sides: [wa, wb]});
        }
        let big, small;
        if (size[ra] >= size[rb]) { big = ra; small = rb; } else { big = rb; small = ra; }
        par[small] = big; size[big] += size[small];
        if (f[peak[small]] > f[peak[big]]) peak[big] = peak[small];
        ra = big;
      }
    }
  }
  function* necksOf(rings, T, o = {}) {
    const MAX = o.maxCells || 700000, ratio = o.ratio || 2.5, minSide = o.minSide || 2 * T, minArea = o.minArea || 2 * minSide * minSide, verify = o.verify ?? 12;
    // o.due(): whether it is time to yield (the Insights engine's clock). Without it the loops
    // yield after a fixed amount of work.
    const due = o.due, pause = every => due ? due() : every;
    // o.scratch: the arrays with an entry per cell, for the caller's next island (a pass checks one after
    // another); each may be longer than asked for, with what the last island left in it.
    const scratch = o.scratch || {}, cells = (name, Type, n) => scratch[name]?.length >= n ? scratch[name] : (scratch[name] = new Type(n));
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, E = 0;
    for (const r of rings) { for (let i = 0; i < r.length; i += 2) { const x = r[i], y = r[i + 1]; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } E += r.length >> 1; }
    const bw = x1 - x0, bh = y1 - y0;
    if (!(bw > 0 && bh > 0) || Math.min(bw, bh) < minSide) return [];
    const h = Math.max(T / 6, Math.sqrt(bw * bh / MAX));
    if (h > T / 2.5) return null;
    const W = Math.ceil(bw / h) + 3, H = Math.ceil(bh / h) + 3, ox = x0 - h, oy = y0 - h, C = W * H;
    // Edges, bucketed by the rows their y-extent touches (CSR), for the scanline fill and the nearest-edge search.
    const ex0 = new Float64Array(E), ey0 = new Float64Array(E), ex1 = new Float64Array(E), ey1 = new Float64Array(E);
    let e = 0;
    for (const r of rings) { const n = r.length >> 1; for (let i = 0, j = n - 1; i < n; j = i++) { ex0[e] = r[2 * j]; ey0[e] = r[2 * j + 1]; ex1[e] = r[2 * i]; ey1[e] = r[2 * i + 1]; e++; } }
    const rowOf = y => Math.min(H - 1, Math.max(0, Math.floor((y - oy) / h)));
    const start = new Int32Array(H + 1);
    if (due) yield;
    for (let k = 0; k < E; k++) { const a = rowOf(Math.min(ey0[k], ey1[k])), b = rowOf(Math.max(ey0[k], ey1[k])); for (let r = a; r <= b; r++) start[r + 1]++; if (due && (k & 4095) === 4095 && due()) yield; }
    for (let r = 0; r < H; r++) start[r + 1] += start[r];
    const fill = start.slice(0, H), list = new Int32Array(start[H]);
    for (let k = 0; k < E; k++) { const a = rowOf(Math.min(ey0[k], ey1[k])), b = rowOf(Math.max(ey0[k], ey1[k])); for (let r = a; r <= b; r++) list[fill[r]++] = k; if (due && (k & 4095) === 4095 && due()) yield; }
    yield;
    // Scanline fill at cell centres (even-odd). (A row's crossings in a Float64Array, sorted in place: a stable
    // sort, as Array sort is, without a number object for each comparison.)
    const inside = cells("inside", Uint8Array, C).fill(0, 0, C);
    let xs = new Float64Array(64), tmp = new Float64Array(64), nx = 0;
    for (let r = 0; r < H; r++) {
      const yc = oy + (r + .5) * h;
      nx = 0;
      for (let q = start[r]; q < start[r + 1]; q++) {
        const k = list[q], ya = ey0[k], yb = ey1[k];
        if ((ya <= yc) !== (yb <= yc)) {
          if (nx === xs.length) { const g = new Float64Array(2 * nx); g.set(xs); xs = g; tmp = new Float64Array(2 * nx); }
          xs[nx++] = ex0[k] + (yc - ya) / (yb - ya) * (ex1[k] - ex0[k]);
        }
      }
      sortRow(xs, tmp, nx);
      for (let q = 0; q + 1 < nx; q += 2) {
        const c0 = Math.max(0, Math.ceil((xs[q] - ox) / h - .5)), c1 = Math.min(W - 1, Math.floor((xs[q + 1] - ox) / h - .5));
        for (let c = c0; c <= c1; c++) inside[r * W + c] = 1;
      }
      if (pause((r & 127) === 127)) yield;
    }
    // Squared Euclidean distance (in cells) to the nearest outside cell centre (Felzenszwalb).
    const INF = 1e20, f = cells("f", Float64Array, C), n = Math.max(W, H), g = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
    if (due) yield;
    const colStep = due ? 64 : 256, rowStep = due ? 64 : 256;
    for (let x = 0; x < W; x += colStep) { edtCols(inside, f, g, d, v, z, W, H, x, Math.min(W, x + colStep), INF); if (due ? due() : x + colStep < W) yield; }
    for (let y = 0; y < H; y += rowStep) { edtRows(f, g, d, v, z, W, y, Math.min(H, y + rowStep), INF); if (due ? due() : y + rowStep < H) yield; }
    if (due) yield;
    // Cells in decreasing distance (counting sort on the integer squared distance).
    let maxF = 0, count = 0;
    for (let c = 0; c < C; c++) if (inside[c]) { count++; if (f[c] > maxF) maxF = f[c]; }
    if (!count) return [];
    let order;
    if (maxF < 4e6) {
      const bucket = new Int32Array(maxF + 2);
      for (let c = 0; c < C; c++) if (inside[c]) bucket[maxF - f[c] + 1]++;
      for (let k = 1; k < bucket.length; k++) bucket[k] += bucket[k - 1];
      order = cells("order", Int32Array, C);
      for (let c = 0; c < C; c++) if (inside[c]) order[bucket[maxF - f[c]]++] = c;
    } else {
      const all = [];
      for (let c = 0; c < C; c++) if (inside[c]) all.push(c);
      order = Int32Array.from(all.sort((a, b) => f[b] - f[a]));
    }
    yield;
    // Merge tree of the distance maxima: a cell joining two components that are each wide (peak width and
    // area) at a level narrower than T is a neck candidate (the saddle of the widest path between them).
    const par = cells("par", Int32Array, C).fill(-1, 0, C), size = cells("size", Int32Array, C), peak = cells("peak", Int32Array, C);
    const cands = [], area = h * h;
    // Neighbour offsets: the four sides first.
    const NB = Int32Array.of(-1, 1, -W, W, -W - 1, -W + 1, W - 1, W + 1);
    const mStep = due ? 4096 : 65536;
    for (let k = 0; k < count; k += mStep) {
      mergeSlice(order, f, par, size, peak, NB, C, T, h, ratio, minSide, area, minArea, cands, k, Math.min(count, k + mStep));
      if (due ? due() : k + mStep < count) yield;
    }
    if (!cands.length) return [];
    cands.sort((a, b) => a.w - b.w);
    // Keep a candidate only when it is the sole connection: a flood from one side, with a disk around
    // the saddle removed, must not reach the other side through any copper.
    // (the merge tree is done with: its arrays serve the floods)
    const seen = par.fill(0, 0, C), queue = size, out = [];
    let stamp = 0;
    for (const cd of cands.slice(0, verify)) {
      stamp++;
      const sx = cd.c % W, sy = (cd.c / W) | 0, rr = cd.w / 2 / h + 2.5, rr2 = rr * rr;
      let head = 0, tail = 0, reached = false;
      const pax = cd.pa % W - sx, pay = ((cd.pa / W) | 0) - sy, pbx = cd.pb % W - sx, pby = ((cd.pb / W) | 0) - sy;
      if (pax * pax + pay * pay <= rr2 || pbx * pbx + pby * pby <= rr2) continue;
      queue[tail++] = cd.pa; seen[cd.pa] = stamp;
      while (head < tail) {
        const c = queue[head++];
        if (c === cd.pb) { reached = true; break; }
        const cx = c % W, cy = (c / W) | 0;
        let m = c - 1;
        if (m >= 0 && inside[m] && seen[m] !== stamp) { const dx = cx - 1 - sx, dy = cy - sy; if (dx * dx + dy * dy > rr2) { seen[m] = stamp; queue[tail++] = m; } }
        m = c + 1;
        if (m < C && inside[m] && seen[m] !== stamp) { const dx = cx + 1 - sx, dy = cy - sy; if (dx * dx + dy * dy > rr2) { seen[m] = stamp; queue[tail++] = m; } }
        m = c - W;
        if (m >= 0 && inside[m] && seen[m] !== stamp) { const dx = cx - sx, dy = cy - 1 - sy; if (dx * dx + dy * dy > rr2) { seen[m] = stamp; queue[tail++] = m; } }
        m = c + W;
        if (m < C && inside[m] && seen[m] !== stamp) { const dx = cx - sx, dy = cy + 1 - sy; if (dx * dx + dy * dy > rr2) { seen[m] = stamp; queue[tail++] = m; } }
        if (due ? (head & 4095) === 4095 && due() : (head & 262143) === 262143) yield;
      }
      if (reached) continue;
      // A neck that is a long channel of even width is marked in its middle: walk the ridge of the distance
      // field both ways from the saddle while the width stays within 10 %, and take the middle of the walk.
      let mc = cd.c;
      {
        stamp++;
        const lo = f[cd.c] * .81 - 1e-9, hi = f[cd.c] * 1.21 + 1e-9;
        seen[cd.c] = stamp;
        const walk = () => {
          const path = [];
          let c = cd.c;
          for (let k = 0; k < 20000; k++) {
            let best = -1;
            for (let q = 0; q < 8; q++) {
              const m = c + NB[q];
              if (m < 0 || m >= C || !inside[m] || seen[m] === stamp || f[m] < lo || f[m] > hi) continue;
              if (best < 0 || f[m] > f[best]) best = m;
            }
            if (best < 0) break;
            // Mark the step's neighbourhood so the walk goes on along the channel, not back or sideways.
            for (let q = 0; q < 8; q++) { const m = c + NB[q]; if (m >= 0 && m < C) seen[m] = stamp; }
            path.push(best); c = best;
          }
          return path;
        };
        const a = walk(), b = walk(), line = [...a.reverse(), cd.c, ...b];
        mc = line[(line.length / 2) | 0];
      }
      const mx = mc % W, my = (mc / W) | 0;
      // The neck across: the nearest edge point, and the nearest one on the opposite side.
      const s = [ox + (mx + .5) * h, oy + (my + .5) * h], R = Math.ceil((cd.w / 2 + 3 * h) / h) + 1;
      let p1 = null, d1 = Infinity;
      const near = (visit) => { const r0 = Math.max(0, my - R), r1 = Math.min(H - 1, my + R); for (let r = r0; r <= r1; r++) for (let q = start[r]; q < start[r + 1]; q++) visit(list[q]); };
      const foot = k => { const a = [ex0[k], ey0[k]], b = [ex1[k], ey1[k]]; const r = I().geometry.segDist(s, a, b); return r; };
      near(k => { const r = foot(k); if (r.d < d1) { d1 = r.d; p1 = r.at; } });
      if (!p1) continue;
      let p2 = null, d2 = Infinity;
      const ux = p1[0] - s[0], uy = p1[1] - s[1], ul = Math.hypot(ux, uy) || 1;
      near(k => {
        const r = foot(k), vx = r.at[0] - s[0], vy = r.at[1] - s[1], vl = Math.hypot(vx, vy) || 1;
        if ((ux * vx + uy * vy) / (ul * vl) < -.5 && r.d < d2) { d2 = r.d; p2 = r.at; }
      });
      const width = p2 ? Math.hypot(p1[0] - p2[0], p1[1] - p2[1]) : 2 * d1;
      if (!(width < T)) continue;
      const at = p2 ? [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2] : s;
      if (out.some(x => Math.hypot(x.at[0] - at[0], x.at[1] - at[1]) < 1.5 * T)) continue;
      out.push({at, a: p1, b: p2 || [2 * s[0] - p1[0], 2 * s[1] - p1[1]], width, sides: cd.sides});
    }
    return out;
  }
  // What a check keeps per poured region (a repour replaces the region, and the old one is let go).
  const perRegion = (ctx, name) => { let m = ctx.memo.get(name); if (!m) ctx.memo.set(name, m = new WeakMap()); return m; };
  const locale = () => G.WaffleI18n?.locale?.() || "";
  // Every neck of the board's poured copper, memoised per region. The findings of a region are kept
  // with it and returned again while what they say is the same (the region's pour, its net's current).
  function* neckCheck(ctx) {
    const P = G.WafflePCBPours, regions = WaffleCopper.regions(ctx.doc), s = ctx.settings, out = [];
    if (!regions.length) return out;
    if (!P?.contours) { ctx.notes.push("Poured copper was not checked for necks (the pour module is not loaded)."); return out; }
    const key = "neck|" + s.width + "|" + s.ratio, memos = perRegion(ctx, "neck");
    const scratch = {};
    let skipped = 0;
    for (const reg of regions) {
      const poly = reg.polygon != null ? ctx.byId.get(reg.polygon) : null;
      if (poly && (poly.fillMode === "hatch" || poly.fillMode === "outline" || poly.cutout || poly.shelved)) continue;
      const net = poly?.net || reg.net || "";
      let memo = memos.get(reg);
      if (!memo || memo.key !== key) {
        const T = s.width, minSide = 2 * T, tol = Math.min(.01, Math.max(.002, T / 24));
        // Skip regions whose exact ring bounds already put them past necksOf's cell budget (or below
        // its minimum side when there are no arcs to bulge outward), before expanding true arcs.
        let rings = null, skip = 0;
        try {
          const c = P.heldField?.(reg, "arcs"), hasArcs = c ? !!c.arcs : !!reg.arcs?.length;
          if (P.runEntries) {
            const entries = P.runEntries(reg);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (let ei = 0; ei < entries.length; ei++) {
              const b = entries[ei].boxes;
              for (let j = 0; j < b.length; j += 4) {
                if (b[j] < x0) x0 = b[j];
                if (b[j + 1] < y0) y0 = b[j + 1];
                if (b[j + 2] > x1) x1 = b[j + 2];
                if (b[j + 3] > y1) y1 = b[j + 3];
              }
            }
            const bw = x1 - x0, bh = y1 - y0;
            if (!hasArcs) {
              if (!(bw > 0 && bh > 0) || Math.min(bw, bh) < minSide) skip = 1;
              else if (Math.max(T / 6, Math.sqrt(bw * bh / 700000)) > T / 2.5) skip = 2;
            } else if (bw > 4 * tol && bh > 4 * tol && Math.max(T / 6, Math.sqrt((bw - 4 * tol) * (bh - 4 * tol) / 700000)) > T / 2.5) {
              skip = 2;
            }
          }
          if (!skip) {
            rings = P.contours(reg);
            if (rings?.length && hasArcs && P.contourRingsSteps) rings = yield* P.contourRingsSteps(reg, tol, rings, ctx.due);
          }
        } catch { rings = null; skip = 0; }
        if (ctx.due()) yield;
        const necks = skip === 2 ? null : skip === 1 || !rings?.length ? [] : yield* necksOf(rings, T, {ratio: s.ratio, due: ctx.due, scratch});
        memo = {key, necks, sig: null, raw: null};
        memos.set(reg, memo);
        if (ctx.due()) yield;
      }
      if (memo.necks == null) { skipped++; continue; }
      const p0 = poly?.points?.[0] || [0, 0], layer = poly?.layer || reg.layer || "";
      // A pour with Remove Necks already cut every neck narrower than its width (it only has wider ones).
      const cut = poly?.fillMode !== "hatched" && +poly?.neckWidth > 0 ? +poly.neckWidth : 0;
      const amps = memo.necks.length ? ctx.currentOf(net) : 0;
      const sig = JSON.stringify([poly?.id ?? null, p0[0], p0[1], layer, net, cut, amps, ctx.thickness(layer), locale()]);
      if (memo.sig !== sig) {
        memo.sig = sig; memo.raw = [];
        for (const x of memo.necks) {
          if (x.width < cut) continue;
          const need = amps > 0 ? ctx.ipcWidth(amps, layer) : 0;
          const message = [say("insights.neck.message", {net: net || "copper", layer: layerName(layer), width: mm(x.width)}), amps > 0 && need > x.width ? say("insights.neck.current", {amps: N(amps), need: mm(need)}) : ""];
          memo.raw.push({objects: [poly?.id || "pour:" + layer + ":" + net], at: x.at, line: [x.a, x.b], net, layer, value: I().geometry.dist(x.a, x.b),
            severity: ctx.isPower(net) || ctx.isGround(net) || amps > 0 ? "advice" : "tip", message,
            sig: [layer, net, Math.round((x.at[0] - p0[0]) / 2), Math.round((x.at[1] - p0[1]) / 2), Math.round(x.width * 10)].join("|")});
        }
      }
      for (const x of memo.raw) out.push(x);
    }
    if (skipped) ctx.notes.push(skipped + " poured island" + (skipped === 1 ? " is" : "s are") + " too large to check for necks at " + s.width + " mm.");
    return out;
  }

  // ---------------------------------------------------------------- return path (si.js)
  // The analysis is kept from pass to pass (WaffleSI.kept, in ctx.memo). A check run whole reads
  // the whole board once, in slices (si.js contextSteps, netSteps), and keeps what each net gave;
  // an incremental pass hands it the edits (followed, from the checks' alsoNets), which mark what
  // they can change, and each net a check then asks about works out only that. The copper index of
  // each layer is kept between passes (ctx.memo) while that layer's copper is the same. The
  // analysis options are the return-path check's whichever check asks first.
  function siOptions(ctx) {
    const s = I().settingsFor(I().check("returnPlane"), ctx.opts);
    return {returnRadius: s.viaDistance ?? 2, capRadius: s.capDistance ?? 5, minVoid: s.minVoid ?? .3};
  }
  // What the kept analysis was started with: another answer to either starts it again.
  const siSig = ctx => JSON.stringify([siOptions(ctx), ctx.opts.inputStamps?.get("returnPlane")]);
  // The parts that are not fitted, which the active variant and the schematic say too.
  const leftOut = (project, doc, defs) => G.WaffleVariants ? G.WaffleVariants.leftOut(project, doc, defs).join() : "";
  const viewOf = ctx => ({itemsIn: (b, keep, kinds, any) => ctx.itemsIn(b, keep, kinds, any), netItems: n => ctx.netItemsOf(n), rank: ctx.rank, has: ctx.netHas});
  // The stitching via a missing-via row suggests (return-path.js), worked out with the analysis that
  // found the row (it reads only the board and the distance, not the pass).
  function suggester(ctx) {
    const distance = I().settingsFor(I().check("returnPlane"), ctx.opts).viaDistance, doc = ctx.doc;
    const f = (si, row) => { const RP = G.WaffleReturnPath; return RP?.suggest ? RP.suggest(si, row, {distance, outline: doc.outline}) : null; };
    // (the sites it tries: a kept suggestion stands while no changed copper comes near any of them)
    f.sites = (at, r) => G.WaffleReturnPath?.sites?.(at, r, {distance}) ?? null;
    f.reference = row => G.WaffleReturnPath?.reference?.(row) ?? null;
    return f;
  }
  // Where the kept analysis stands: the pass it followed last, and the edits and poured copper that pass saw.
  const at = (K, p) => { K.token = p.to; K.cursor = p.cursor; K.pours = p.pours; };
  // Steps that read the board into the kept analysis. Where the board left the pass's position before the reading was
  // done (pass.moved), what they read is not of the position K stands at, and an edit undone since leaves nothing to
  // follow it by: K is dropped, and the next pass starts it again. (The editor stops a pass its edits overtake, so
  // this is for a caller that steps on.) Asked after each slice: a net left part way has kept some of it already.
  function* reading(ctx, K, steps) {
    let s = null;
    try {
      for (;;) {
        s = steps.next();
        if (ctx.pass?.moved()) K.dead = true;
        if (s.done) return s.value;
        yield s.value;
      }
    } finally { if (s && !s.done) steps.return(); }
  }
  // The kept analysis brought to this pass by its edits: per check the nets to read again
  // ({ret, pair, xt}), or null when it cannot follow them (the check then runs whole, which starts
  // the analysis again).
  function followed(ctx, change) {
    const K = ctx.memo.get("si.kept"), p = ctx.pass;
    if (!K || K.dead || !p || !change) return null;
    if (K.followed?.token === p.to) return K.followed.sets;
    let sets = null;
    if (K.sig === siSig(ctx) && p.from && (K.token === p.from || K.prev === p.from)) {
      // A pass that stopped before it ended left the analysis ahead of the engine's findings: it follows what
      // changed since that pass, and the nets that pass was to read again are still to be read.
      const ahead = K.token !== p.from;
      try { const own = ahead ? p.since(K.cursor, K.pours) : change; sets = own && K.follow(own, viewOf(ctx)); } catch (e) { ctx.notes.push("Return paths: " + e.message); sets = null; }
      if (sets) {
        if (ahead) for (const k of Object.keys(sets)) for (const n of K.followed.sets[k]) sets[k].add(n); else K.prev = K.token;
        at(K, p);
      }
    }
    if (!sets || p.moved()) { K.dead = true; sets = null; }
    K.followed = {token: p.to, sets};
    return sets;
  }
  // The analysis for this pass: the kept one when it follows the pass, else a context of the whole
  // board (ctx._si) whose nets are kept as they are read (none headless: nothing follows a headless
  // pass).
  function* siContext(ctx) {
    if (ctx._siReady !== undefined) return ctx._siReady;
    const SI = G.WaffleSI;
    ctx._siReady = false;
    if (!SI?.contextSteps) { ctx.notes.push("Return paths were not checked (the signal integrity module is not loaded)."); return false; }
    const K = ctx.memo.get("si.kept");
    if (K && !K.dead && ctx.pass && (K.followed?.token === ctx.pass.to ? K.followed.sets : followed(ctx, ctx.change))) { ctx._siKept = K; return ctx._siReady = true; }
    let copper = ctx.memo.get("si.copper");
    if (!copper) ctx.memo.set("si.copper", copper = new Map());
    const o = {project: ctx.project, ...siOptions(ctx), copper};
    try {
      if (ctx.pass && SI.kept) {
        const k = SI.kept(ctx.doc, ctx.defs, {...o, suggest: suggester(ctx)});
        k.sig = siSig(ctx);
        k.start(ctx.doc.items);
        ctx._si = yield* reading(ctx, k, k.context());
        at(k, ctx.pass); k.prev = null; k.followed = {token: ctx.pass.to, sets: null};
        ctx.memo.set("si.kept", k);
        ctx._siKept = k;
      } else ctx._si = yield* SI.contextSteps(ctx.doc, ctx.defs, o);
    } catch (e) { ctx.notes.push("Return paths: " + e.message); return false; }
    return ctx._siReady = true;
  }
  function* siNet(ctx, net) {
    if (!(yield* siContext(ctx))) return null;
    ctx._siNets ??= new Map();
    if (!ctx._siNets.has(net)) {
      let r = null;
      try {
        if (ctx._si) { const K = ctx._siKept, steps = G.WaffleSI.netSteps(ctx._si, net, {keep: !!K}); r = yield* K ? reading(ctx, K, steps) : steps; K?.record(ctx._si, net, r); }
        else r = yield* reading(ctx, ctx._siKept, ctx._siKept.net(viewOf(ctx), net));
      } catch (e) { ctx.notes.push(net + ": " + e.message); r = null; }
      ctx._siNets.set(net, r);
    }
    return ctx._siNets.get(net);
  }
  // The reports and plane indexes are working data shared by this pass's SI checks.
  // Published findings and their fixes need only the completed output.
  function releaseSI(ctx) {
    delete ctx._siNets;
    delete ctx._si;
    delete ctx._siKept;
    delete ctx._siReady;
  }
  const trackNets = (ctx, nets) => {
    const out = [];
    for (const net of nets ? [...nets] : ctx.netNames()) if (ctx.netHasKind(net, "track")) out.push(net);
    return out.sort();
  };
  // The nets, beyond those of the edited objects, whose return path a change can alter: what the
  // kept analysis marks (si.js kept: the tracks a via or plated hole stitches or serves as an
  // antipad, the layer changes a via, a hole or a capacitor stitches, the tracks over drawn or
  // refilled copper that changed, the layer changes and suggested vias near a changed track).
  // null: every net (the analysis cannot follow the change, and starts again). Without the
  // analysis module nothing is found, and no net needs reading.
  const siSets = (ctx, change, which) => { const sets = followed(ctx, change); return sets ? sets[which] : G.WaffleSI?.kept ? null : new Set(); };
  const returnAlsoNets = (ctx, change) => siSets(ctx, change, "ret");
  function* returnCheck(ctx, scope) {
    const s = ctx.settings, out = [], nets = [];
    for (const n of trackNets(ctx, scope?.nets)) {
      if (ctx.highSpeed(n) && !ctx.ruleCovers("returnPath", {net: n})) nets.push(n);
      if (ctx.due()) yield;
    }
    if (!nets.length || !(yield* siContext(ctx))) return out;
    const RP = G.WaffleReturnPath;
    for (const net of nets) {
      const r = yield* siNet(ctx, net);
      yield;
      if (!r) continue;
      // Pieces of one gap along one track merge into one insight (the longest piece marks it).
      const groups = new Map();
      for (const e of r.events) {
        if (e.kind === "no-reference") continue;
        const k = [e.kind === "partial" ? "partial" : e.kind, e.id, e.ref, e.from || "", e.to || ""].join("|");
        let g = groups.get(k);
        if (!g) groups.set(k, g = {e, length: 0, best: e});
        g.length += e.length || 0;
        if ((e.length || 0) > (g.best.length || 0)) g.best = e;
      }
      // The gap of a split is the split itself: a short void next to a crossing of the same track is not reported twice.
      const crossingsByKey = new Map();
      for (const g of groups.values()) if (g.e.kind === "split-crossing") {
        const ck = g.e.id + "\0" + g.e.ref;
        let list = crossingsByKey.get(ck); if (!list) crossingsByKey.set(ck, list = []); list.push(g);
      }
      for (const g of groups.values()) {
        const e = g.best, kind = e.kind, length = g.length;
        const nearCrossings = (kind === "void" || kind === "partial") ? crossingsByKey.get(e.id + "\0" + e.ref) : null;
        if (nearCrossings && nearCrossings.some(c => I().geometry.dist(c.e.at, e.at) <= length / 2 + 1)) continue;
        if ((kind === "void") && length < s.minVoid) continue;
        if (kind === "partial" && length < s.minPartial) continue;
        const message = kind === "void" ? say("insights.return.void", {net, length: mm(length), ref: layerName(e.ref)})
          : kind === "partial" ? say("insights.return.partial", {net, length: mm(length), ref: layerName(e.ref)})
          : kind === "split-crossing" ? t("insights.return.split", {net, ref: layerName(e.ref), from: e.from, to: e.to})
          : t("insights.return.straddle", {net, ref: layerName(e.ref)});
        out.push({objects: [e.id], at: e.at, line: e.a && e.b && (e.a[0] !== e.b[0] || e.a[1] !== e.b[1]) ? [e.a, e.b] : null, net, layer: e.layer, value: length || null,
          severity: kind === "partial" ? "tip" : "advice", message, sig: [kind, e.ref, e.from || "", e.to || "", kind === "void" || kind === "partial" ? Math.round(length) : ""].join("|")});
      }
      const isRef = n => G.WaffleStackup ? G.WaffleStackup.isReferenceNet(n) : (typeof n === "string" && n.length > 0 && n !== "(plane)");
      for (const x of r.returns || []) {
        if (x.status === "ok" || (x.kind !== "missing-via" && x.kind !== "net-change" && x.kind !== "unassigned-plane")) continue;
        const allRefs = [...(x.refsFrom || []), ...(x.refsTo || [])];
        const refs = [...new Set(allRefs.map(q => q.net).filter(isRef))];
        let fix = null;
        if (x.kind === "missing-via" && RP?.suggest) {
          // (worked out with the analysis that found the row: si.js kept keeps it as row.sug)
          let sug = null;
          if ("sug" in x) sug = x.sug;
          else try { sug = RP.suggest(ctx._si, x, {distance: s.viaDistance, outline: ctx.doc.outline}); } catch { sug = null; }
          if (sug && isRef(sug.net)) fix = viaFix(sug);
        }
        const unassignedLayers = [...new Set(allRefs.filter(q => !isRef(q.net)).map(q => layerName(q.layer)))];
        const message = x.kind === "missing-via" ? say("insights.return.via", {net, from: layerName(x.from), to: layerName(x.to), ref: refs[0] || "reference", distance: mm(s.viaDistance)})
          : x.kind === "unassigned-plane" ? t("insights.return.unassigned", {net, from: layerName(x.from), to: layerName(x.to), layers: unassignedLayers.join(" / ") || "plane"})
          : say("insights.return.cap", {net, from: layerName(x.from), to: layerName(x.to), nets: refs.join(" / "), distance: mm(s.capDistance)});
        out.push({objects: [x.via], at: x.at, net, severity: "advice", message, fix, sig: [x.kind, x.from, x.to, (x.kind === "unassigned-plane" ? unassignedLayers : refs).join("/")].join("|")});
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- acute angles
  const tracksIn = (ctx, boxes) => ctx.itemsIn(boxes, null, TRACKS).filter(i => i.kind === "track" && Array.isArray(i.points) && i.points.length > 1 && COPPER.test(i.layer || "Top") && !i.keepout);
  function* acuteCheck(ctx, scope) {
    // (a pass over some boxes reads the tracks a hair around them once: those in them, and those that
    // meet an end in them)
    const boxes = scope?.boxes, search = ctx.areaBoxes(boxes), near = boxes ? tracksIn(ctx, boxes.map(b => ctx.grow(b, 2e-3))) : null;
    const s = ctx.settings, out = [], tracks = search ? near.filter(i => { const b = ctx.boxOf(i); return b && search.some(q => ctx.overlaps(b, q)); }) : tracksIn(ctx, null);
    const gen = WaffleLandContours.acuteAnglesGen(tracks, {
      near, boxes, dirty: scope?.dirty, limit: s.angle, due: () => ctx.due(),
      inBox: (p, b) => ctx.inArea(p, b)
    });
    let step = gen.next();
    while (!step.done) { yield; step = gen.next(); }
    for (const h of step.value) {
      const ang = Math.round(h.angle) >= h.limit ? Math.floor(h.angle) : Math.round(h.angle);
      if (h.kind === "corner") {
        out.push({objects: h.objects, at: h.at, net: h.net || null, layer: h.layer, value: ang,
          message: t("insights.acute.corner", {layer: layerName(h.layer), angle: ang}),
          sig: ["corner", h.index, Math.round(h.angle / 5), h.layer].join("|"),
          fix: cornerFix(h.track.id, h.at, h.index)});
      } else {
        out.push({objects: h.objects, at: h.at, net: h.net || null, layer: h.layer, value: ang,
          message: t("insights.acute.junction", {net: h.net || "(no net)", angle: ang, layer: layerName(h.layer)}),
          sig: ["junction", Math.round(h.angle / 5), h.layer].join("|")});
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- stubs on high-speed nets
  // The first track of `tracks` (in document order) that q lies on the interior of a segment of (a T),
  // not at its ends, on b's layer. Larger nets use a per-layer spatial index (WaffleSpatial preserves
  // insertion order, so the first matching track is identical to a linear scan).
  const TOUCH = .01;
  function teeHostLinear(ctx, tracks, b, q) {
    const x = q[0], y = q[1];
    for (let i = 0; i < tracks.length; i++) {
      const a = tracks[i];
      if (a === b || a.layer !== b.layer) continue;
      const pts = a.points;
      for (let k = 1; k < pts.length; k++) {
        const u = pts[k - 1], v = pts[k];
        if (x < Math.min(u[0], v[0]) - TOUCH || x > Math.max(u[0], v[0]) + TOUCH || y < Math.min(u[1], v[1]) - TOUCH || y > Math.max(u[1], v[1]) + TOUCH) continue;
        const r = ctx.segDist(q, u, v);
        if (r.d < TOUCH && r.t > .001 && r.t < .999) return a;
      }
    }
    return null;
  }
  function teeHostIndexed(ctx, layerGrids, b, q) {
    const g = layerGrids.get(b.layer);
    if (!g) return null;
    for (const seg of g.query([q[0] - TOUCH, q[1] - TOUCH, q[0] + TOUCH, q[1] + TOUCH])) {
      if (seg.track === b) continue;
      const r = ctx.segDist(q, seg.u, seg.v);
      if (r.d < TOUCH && r.t > .001 && r.t < .999) return seg.track;
    }
    return null;
  }
  function* stubCheck(ctx, scope) {
    const s = ctx.settings, out = [];
    for (const net of trackNets(ctx, scope?.nets)) {
      if (ctx.due()) yield;
      if (!ctx.highSpeed(net)) continue;
      const tracks = ctx.netItemsOf(net).filter(i => i.kind === "track" && Array.isArray(i.points) && i.points.length > 1);
      if (tracks.length < 2) continue;
      const stops = ctx.netItemsOf(net).filter(i => i.kind === "via" || i.kind === "pad").map(i => [i.x, i.y]);
      for (const p of ctx.netPads(net)) stops.push(p.at);
      const stopGrid = stops.length > 16 ? I().geometry.spatialIndex(stops, p => [p[0], p[1], p[0], p[1]], 1) : null;
      const atStop = stopGrid
        ? q => stopGrid.query([q[0] - .05, q[1] - .05, q[0] + .05, q[1] + .05]).some(x => Math.hypot(x[0] - q[0], x[1] - q[1]) < .05)
        : q => stops.some(x => Math.hypot(x[0] - q[0], x[1] - q[1]) < .05);
      let layerGrids = null;
      if (tracks.length > 8) {
        const byLayer = new Map();
        for (const tr of tracks) {
          let list = byLayer.get(tr.layer);
          if (!list) byLayer.set(tr.layer, list = []);
          const pts = tr.points;
          for (let k = 1; k < pts.length; k++) {
            const u = pts[k - 1], v = pts[k];
            list.push({track: tr, u, v, box: [Math.min(u[0], v[0]), Math.min(u[1], v[1]), Math.max(u[0], v[0]), Math.max(u[1], v[1])]});
          }
        }
        layerGrids = new Map();
        for (const [layer, segs] of byLayer) if (segs.length) layerGrids.set(layer, I().geometry.spatialIndex(segs, e => e.box, 2));
      }
      const len = tr => tr.points.reduce((L, p, k) => k ? L + Math.hypot(p[0] - tr.points[k - 1][0], p[1] - tr.points[k - 1][1]) : 0, 0);
      for (const b of tracks) for (const end of [0, b.points.length - 1]) {
        const q = b.points[end];
        if (atStop(q)) continue;
        const host = layerGrids ? teeHostIndexed(ctx, layerGrids, b, q) : teeHostLinear(ctx, tracks, b, q);
        if (!host) continue;
        const L = len(b);
        if (L < s.length) continue;
        out.push({objects: [b.id, host.id], at: q.slice(), net, layer: b.layer, value: L, message: say("insights.stub.message", {length: mm(L), net}), sig: ["stub", Math.round(L)].join("|")});
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- currents
  function widthCheck(ctx, scope) {
    const s = ctx.settings, out = [];
    for (const net of trackNets(ctx, scope?.nets)) {
      const amps = ctx.currentOf(net);
      if (!(amps > 0)) continue;
      const covered = ctx.ruleCovers("currentCapacity", {net});
      for (const tr of ctx.netItemsOf(net)) {
        if (tr.kind !== "track" || !COPPER.test(tr.layer || "Top") || !(tr.width > 0)) continue;
        const need = ctx.ipcWidth(amps, tr.layer || "Top", s.rise), w = +tr.width;
        if (!(need > 0)) continue;
        const below = w + 1e-6 < need, marginal = !below && w < need * (1 + s.margin / 100);
        if (!(below && !covered) && !marginal) continue;
        const to = Math.ceil(need * (1 + s.margin / 100 + .05) / .05) * .05, id = tr.id, p = tr.points, mid = p[(p.length / 2) | 0];
        out.push({objects: [id], at: p.length === 2 ? [(p[0][0] + p[1][0]) / 2, (p[0][1] + p[1][1]) / 2] : mid.slice(), net, layer: tr.layer, value: w, severity: below ? "advice" : "tip",
          message: below ? say("insights.width.below", {net, amps: N(amps), width: mm3(w), need: mm3(need), rise: N(s.rise)}) : say("insights.width.marginal", {net, amps: N(amps), width: mm3(w), margin: Math.round((w / need - 1) * 100), need: mm3(need)}),
          sig: [below ? "below" : "marginal", N3(w), N(amps)].join("|"),
          fix: widthFix(id, to)});
      }
    }
    return out;
  }
  function thermalCheck(ctx, scope) {
    const PP = G.WafflePolygonPour, out = [];
    if (!PP?.connections) return out;
    for (const poly of scope?.nets ? [...scope.nets].flatMap(n => ctx.netItemsOf(n)) : ctx.doc.items) {
      if (poly.kind !== "polygon" || !poly.net || poly.cutout || poly.keepout || (scope?.nets && !scope.nets.has(poly.net))) continue;
      const amps = ctx.currentOf(poly.net);
      if (!(amps > 0)) continue;
      let ds = [];
      try { ds = PP.connections(ctx.doc, ctx.defs, poly, {connect: ctx.connect, project: ctx.project}); } catch { ds = []; }
      const weak = [];
      for (const d of ds) {
        if (d.style !== "relief" || !(d.spokeWidth > 0)) continue;
        const total = d.spokeWidth * (d.entries || 4), need = ctx.ipcWidth(amps, d.layer || poly.layer, 10);
        if (total + 1e-6 < need) weak.push({d, total, need});
      }
      if (!weak.length) continue;
      weak.sort((a, b) => a.total - b.total);
      const w = weak[0], id = poly.id, keys = weak.map(x => x.d.key);
      out.push({objects: [id], at: w.d.at || [poly.points[0][0], poly.points[0][1]], net: poly.net, layer: poly.layer, value: w.total, severity: "advice",
        message: say(weak.length === 1 ? "insights.thermal.message_one" : "insights.thermal.message", {count: weak.length, net: poly.net, label: weak.slice(0, 3).map(x => x.d.label).join(", ") + (weak.length > 3 ? " …" : ""), spokes: mm(w.total), amps: N(amps), need: mm(w.need)}),
        sig: ["thermal", weak.length, N(w.total), N(amps)].join("|"),
        fix: thermalFix(id, keys)});
    }
    return out;
  }

  // ---------------------------------------------------------------- vias in pads
  const padContains = (p, q, grow = 0) => WaffleLandContours.padContains(p, q, grow);
  function vipCheck(ctx, scope) {
    const boxes = scope?.boxes, search = ctx.areaBoxes(boxes);
    const out = [], among = ctx.landsIn(search);
    const vias = ctx.itemsIn(search, null, VIAS, true);
    WaffleLandContours.viasUnderSmd(
      vias,
      (v, fn) => ctx.landsAt(among, [v.x - .01, v.y - .01, v.x + .01, v.y + .01], fn),
      {
        requirePart: true,
        inBounds: boxes ? p => boxes.some(b => ctx.inArea(p, b)) : null,
        skipVia: (v, filled) => filled || ctx.ruleCovers("hdiVias", {net: v.net || ""})
      },
      ({via: v, pad: hit}) => {
        const id = v.id, label = (hit.part.ref || "") + "-" + hit.number;
        out.push({objects: [id, hit.part.id], at: [v.x, v.y], land: (+v.diameter || .6) / 2, net: v.net || null, severity: "advice",
          subject: {pad: String(hit.number ?? "")},
          message: t("insights.vip.message", {pad: label, type: v.ipc4761 && v.ipc4761 !== "none" ? v.ipc4761 : "none"}),
          sig: ["vip", hit.number, v.ipc4761 || "none"].join("|"),
          fix: vipFix(id)});
        return false;
      }
    );
    return out;
  }

  // ---------------------------------------------------------------- decoupling
  // Exact 2D KD-tree for nearest decoupling capacitor (ties break by original index, matching linear scan).
  function kdSelect(pts, lo, hi, k, axis) {
    while (lo < hi) {
      const p = pts[(lo + hi) >> 1][axis];
      let i = lo, j = hi;
      while (i <= j) {
        while (pts[i][axis] < p) i++;
        while (pts[j][axis] > p) j--;
        if (i <= j) { const t = pts[i]; pts[i] = pts[j]; pts[j] = t; i++; j--; }
      }
      if (j < k) lo = i;
      if (k < i) hi = j;
    }
  }
  function kdBuild(pts, lo, hi, depth) {
    if (lo > hi) return null;
    const axis = depth & 1, mid = (lo + hi) >> 1;
    if (lo < hi) kdSelect(pts, lo, hi, mid, axis);
    return {p: pts[mid], axis, left: kdBuild(pts, lo, mid - 1, depth + 1), right: kdBuild(pts, mid + 1, hi, depth + 1)};
  }
  function kdNearest(root, q, dist) {
    let bestD = Infinity, bestIdx = Infinity, bestC = null;
    const visit = node => {
      if (!node) return;
      const p = node.p, d = dist(q, p.c.pad.at);
      if (d < bestD || (d === bestD && p.idx < bestIdx)) { bestD = d; bestIdx = p.idx; bestC = p.c; }
      const diff = q[node.axis] - p[node.axis];
      visit(diff <= 0 ? node.left : node.right);
      if (Math.abs(diff) <= bestD) visit(diff <= 0 ? node.right : node.left);
    };
    visit(root);
    return bestC ? {d: bestD, c: bestC} : null;
  }
  // Per supply net: each IC (U…, IC…, three pads or more) with pins on it, and the capacitors (C…, two
  // pads) between it and a ground. An edit of a part or pad concerns the nets of its pins, as they
  // were and as they are; only those nets' pads are placed.
  function decouplingOf(ctx, net, fits, supply = ctx.isPower(net)) {
    const caps = [], ics = [];
    if (supply) for (const part of ctx.netItemsOf(net).filter(i => i.kind === "part" && fits(i))) {
      const ref = part.ref || "", ic = /^(U|IC)\d/i.test(ref);
      if (!ic && !/^C\d/i.test(ref)) continue;
      const all = ctx.partPads(part);
      if (ic ? all.length < 3 : all.length !== 2) continue;
      const mine = all.filter(p => p.net === net);
      if (!mine.length) continue;
      if (ic) { ics.push({part, pins: mine}); continue; }
      // A capacitor between this supply and a ground: its pad on the supply.
      const [a, b] = all;
      for (const [x, y] of [[a, b], [b, a]]) if (x.net === net && ctx.isGround(y.net)) caps.push({part, pad: x});
    }
    // The capacitor nearest to a pin: {d, c}, or null.
    const tree = caps.length > 16 && caps.every(c => Number.isFinite(c.pad.at[0]) && Number.isFinite(c.pad.at[1]))
      ? kdBuild(caps.map((c, idx) => ({0: c.pad.at[0], 1: c.pad.at[1], idx, c})), 0, caps.length - 1, 0) : null;
    const nearest = pin => {
      if (tree && Number.isFinite(pin.at[0]) && Number.isFinite(pin.at[1])) return kdNearest(tree, pin.at, ctx.dist);
      let best = null;
      for (const c of caps) { const d = ctx.dist(pin.at, c.pad.at); if (!best || d < best.d) best = {d, c}; }
      return best;
    };
    return {caps, ics, nearest};
  }
  function decapCheck(ctx, scope) {
    const s = ctx.settings, out = [];
    if (!G.WaffleVariants) { ctx.notes.push("Decoupling capacitors were not checked (the assembly variants module is not loaded)."); return out; }
    const fits = G.WaffleVariants.fitter(ctx.project, ctx.doc, ctx.defs);
    for (const net of scope?.nets ?? ctx.netNames()) {
      const {caps, ics, nearest} = decouplingOf(ctx, net, fits);
      if (!caps.length) continue;
      for (const {part, pins} of ics) {
        let worst = null;
        for (const pin of pins) { const best = nearest(pin); if (best && (!worst || best.d > worst.d)) worst = {...best, pin}; }
        if (!worst || worst.d <= s.distance) continue;
        out.push({objects: [part.id, worst.c.part.id], at: worst.pin.at.slice(), net, value: worst.d, line: [worst.pin.at, worst.c.pad.at],
          message: say("insights.decap.message", {net, cap: worst.c.part.ref, distance: mm(worst.d), ref: part.ref, pin: worst.pin.number}), sig: ["decap", worst.pin.number, Math.round(worst.d / 2)].join("|")});
      }
    }
    return out;
  }
  /** The supply nets of a board: by their name, and those that a pin of an IC names or marks as its supply on the sheet (PVDD on DCBUS). */
  function suppliesOf(ctx) {
    const out = new Set(ctx.netNames().filter(ctx.isPower)), POWER = 7;
    const sheet = new Map(ctx.project.documents.flatMap(d => d.kind === "schematic" ? d.items : []).filter(i => i.kind === "part" && /^(U|IC)\d/i.test(i.ref || "")).map(i => [i.link || i.id, i]));
    for (const part of ctx.doc.items) for (const pin of part.kind === "part" && ctx.defs.get(sheet.get(part.link)?.def)?.symbol?.pins || []) {
      const net = part.pinNets?.[pin.number];
      if (net && !ctx.isGround(net) && !ctx.isGround(pin.name) && (pin.electrical === POWER || ctx.isPower(pin.name))) out.add(net);
    }
    return [...out].sort();
  }
  /** The decoupling of a board, the farthest first: each supply pin of an IC with its nearest capacitor, and each capacitor
   *  with its nearest supply pin. {supplies, limit, pins: [{part, pin, net, d?, cap?}], caps: [{part, pad, net, d?, to?, pin?}]}; no d: there is none on that net. */
  function decoupling(project, doc, defs) {
    if (!G.WaffleVariants) throw Error("The assembly variants module is not loaded.");
    const ctx = I().context(project, doc, defs), supplies = suppliesOf(ctx), fits = G.WaffleVariants.fitter(project, doc, defs), pins = [], caps = [], first = (a, b) => (b.d ?? Infinity) - (a.d ?? Infinity) || 0;
    for (const net of supplies) {
      const found = decouplingOf(ctx, net, fits, true);
      for (const {part, pins: own} of found.ics) for (const pin of own) { const best = found.nearest(pin); pins.push({part, pin, net, ...(best && {d: best.d, cap: best.c.part})}); }
      for (const {part, pad} of found.caps) {
        let best = null;
        for (const ic of found.ics) for (const pin of ic.pins) { const d = ctx.dist(pin.at, pad.at); if (!best || d < best.d) best = {d, to: ic.part, pin}; }
        caps.push({part, pad, net, ...best});
      }
    }
    return {supplies, limit: I().settingsFor(I().check("decap")).distance, pins: pins.sort(first), caps: caps.sort(first)};
  }

  // ---------------------------------------------------------------- differential pairs and crosstalk (si.js)
  const nearestSeg = (ctx, net, at) => {
    let best = null;
    for (const i of ctx.netItemsOf(net)) if (i.kind === "track") for (let k = 1; k < i.points.length; k++) { const d = ctx.segDist(at, i.points[k - 1], i.points[k]).d; if (!best || d < best.d) best = {d, id: i.id}; }
    return best?.id || null;
  };
  // A pair's findings stand under one of its nets each (uncoupled length under the positive net,
  // skew under the negative one), and both are found again whenever either net is asked about. So
  // an edit of one net concerns the other as well: the pair's earlier findings then go with it.
  // Where the pair's tracks run is split at the edges of the reference copper under them, and an
  // uncoupled run is marked where its pieces lie: a change of that copper (drawn, or a refill), or
  // of the partner beside a track, concerns the pair (si.js kept marks it), as it does the return path.
  function pairAlsoNets(ctx, change) { return siSets(ctx, change, "pair"); }
  function* pairCheck(ctx, scope) {
    const s = ctx.settings, out = [];
    for (const p of ctx.pairs) {
      if (!p.positive || !p.negative || (scope?.nets && !scope.nets.has(p.positive) && !scope.nets.has(p.negative))) continue;
      if (!ctx.netItemsOf(p.positive).some(i => i.kind === "track")) continue;
      const r = yield* siNet(ctx, p.positive);
      yield;
      const d = r?.diff;
      if (!d) continue;
      const max = d.maxUncoupled, unc = d.uncoupled;
      if (max != null ? unc > max * s.near && unc <= max + 1e-6 : unc > s.uncoupled) {
        const run = [...d.runs].sort((a, b) => b.length - a.length)[0], at = run ? run.points[(run.points.length / 2) | 0] : null;
        if (at) out.push({objects: ["pair:" + p.name, nearestSeg(ctx, run.role === "P" ? p.positive : p.negative, at)].filter(Boolean), at, net: p.positive, value: unc,
          line: run.points.length > 1 ? [run.points[0], run.points[run.points.length - 1]] : null,
          message: max != null ? say("insights.pair.uncoupled", {pair: p.name, length: mm(unc), max: mm(max)}) : say("insights.pair.uncoupled_free", {pair: p.name, length: mm(unc)}), sig: ["unc", Math.round(unc)].join("|")});
      }
      if (d.skew > s.skew && !ctx.ruleCovers("matchedLengths", {net: p.positive})) {
        const seg = ctx.netItemsOf(p.positive).find(i => i.kind === "track");
        if (seg) out.push({objects: ["pair:" + p.name, seg.id], at: seg.points[0].slice(), net: p.negative, value: d.skew, message: say("insights.pair.skew", {pair: p.name, p: mm(d.lengthP), n: mm(d.lengthN), skew: mm(d.skew)}), sig: ["skew", Math.round(d.skew)].join("|")});
      }
    }
    return out;
  }
  // Crosstalk is between two nets, and a pair is reported once, under the first of its nets (by
  // name) that reads it above the thresholds. So an edited track concerns the nets whose crosstalk
  // search meets its old or new place as well (si.js kept marks them), and a pair that a net left
  // as it is already reports is not reported again.
  const xtalkAlsoNets = (ctx, change) => siSets(ctx, change, "xt");
  function* xtalkCheck(ctx, scope) {
    const s = ctx.settings, out = [], seen = new Set(), nets = [];
    for (const x of scope?.kept || []) if (x.netPair) seen.add(x.netPair.join("\u0001"));
    for (const n of trackNets(ctx, scope?.nets)) { if (ctx.highSpeed(n)) nets.push(n); if (ctx.due()) yield; }
    if (!nets.length || !(yield* siContext(ctx))) return out;
    const pairKeys = new Set();
    for (const p of ctx.pairs) if (p.positive && p.negative) { pairKeys.add(p.positive + "\0" + p.negative); pairKeys.add(p.negative + "\0" + p.positive); }
    for (const net of nets) {
      const r = yield* siNet(ctx, net);
      yield;
      for (const x of r?.crosstalk || []) {
        if (!(x.nextPct >= s.next) || ctx.pairNets.has(x.aggressor) && G.WaffleRules && pairKeys.has(net + "\0" + x.aggressor)) continue;
        if (x.length < s.length) continue;
        const k = [net, x.aggressor].sort().join("\u0001");
        if (seen.has(k)) continue;
        seen.add(k);
        const st = [...x.stretches].sort((a, b) => b.kb - a.kb)[0], at = st ? [(st.a[0] + st.b[0]) / 2, (st.a[1] + st.b[1]) / 2] : null;
        if (!at) continue;
        out.push({objects: [nearestSeg(ctx, net, at), nearestSeg(ctx, x.aggressor, at)].filter(Boolean), at, net, netPair: [net, x.aggressor], value: x.nextPct, line: st ? [st.a, st.b] : null,
          message: say("insights.xtalk.message", {victim: net, aggressor: x.aggressor, length: mm(x.length), gap: mm(x.minGap), relation: t(x.relation === "adjacent" ? "insights.xtalk.adjacent" : "insights.xtalk.same"), pct: N(x.nextPct)}),
          sig: ["xt", [net, x.aggressor].sort().join("/"), x.relation, Math.round(x.nextPct)].join("|")});
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- silkscreen, rings, board edge
  function silkCheck(ctx, scope) {
    const out = [], silk = [];
    // Scoped: a label's marker is the pad's centre, up to the reach (3 mm) outside the label, so labels
    // that near reach the edited region are checked; each reads the lands its box meets in the order
    // of the grid of every land, so each finds the same first pad as a whole-board pass.
    const near = scope?.boxes ? scope.boxes.map(b => ctx.grow(b, 3)) : null;
    for (const i of ctx.itemsIn(near, null, SILK_KINDS, true)) {
      if (!(i.kind === "graphic" || i.kind === "label") || !SILK.test(i.layer || "")) continue;
      // The label's own box: the pads it is tested against are found from it and, where it has no lines, in it.
      const box = ctx.itemBox(i);
      if (!box || (near && !near.some(b => ctx.overlaps(box, b)))) continue;
      silk.push([i, box]);
    }
    if (!silk.length) return out;
    const ask = ([i, box]) => i.kind === "graphic" && Array.isArray(i.points) ? ctx.grow(box, (+i.width || .15) / 2) : box;
    const among = ctx.landsIn(near ? silk.map(ask) : null);
    for (const [i, box] of silk) {
      const face = /bottom/i.test(i.layer) ? "Bottom" : "Top", w = (+i.width || .15) / 2;
      const points = i.kind === "graphic" && Array.isArray(i.points) ? i.points : null;
      let hit = null;
      ctx.landsAt(among, ask([i, box]), p => {
        if (hit || (p.layer !== "Multi" && p.layer !== face)) return;
        if (points) {
          const edges = points.length + (i.closed && points.length > 2 ? 1 : 0);
          for (let k = 1; k < edges && !hit; k++) {
            const a = points[k - 1], b = points[k % points.length];
            // Retain the anchor projection as the marker when it is a valid witness.
            const {at} = ctx.segDist(p.at,a,b);
            const contact = padContains(p,at,w) ? at : WaffleLandContours.strokeContact(p,a,b,w);
            if (contact) hit = {p,at:contact};
          }
        } else if (padContains(p, [Math.max(box[0], Math.min(box[2], p.at[0])), Math.max(box[1], Math.min(box[3], p.at[1]))])) hit = {p, at: p.at};
      });
      if (!hit) continue;
      const label = hit.p.part ? (hit.p.part.ref || "") + "-" + hit.p.number : "#" + (hit.p.number || "");
      out.push({objects: [i.id, hit.p.id], at: hit.at.slice(), layer: i.layer, message: t("insights.silk.message", {pad: label}), sig: ["silk", hit.p.number, i.layer].join("|")});
    }
    return out;
  }
  function ringAreaInput(ctx, dirty, kinds) {
    const rules = ctx.compiledRules;
    // A rule can disappear from the compiled set when an anchor goes missing,
    // or return when a previously ambiguous reference becomes unique.
    const stamp = rules?.diagnostics.filter(d => d.type === "annularRing").map(d => d.ruleId).join("|") ?? null;
    if (!dirty?.size || !rules) return {stamp, changed: false};
    // A scope can read another item, for example a component used as the anchor of a distance query.
    const itemPrefix = "item:" + ctx.doc.id + "/";
    const changed = rules.byType.annularRing.some(r =>
      r.scopePlan.dependencies.some(dep => dep.startsWith(itemPrefix) && dirty.has(dep.slice(itemPrefix.length)) ||
        dep === "field:length" || kinds.has("part") && ["relation:componentclass", "relation:xsignal", "relation:xsignalclass", "relation:signal", "relation:tag"].includes(dep)) ||
      r.scopePlan.references?.some(ref => ref.target?.itemId && dirty.has(ref.target.itemId)));
    return {stamp, changed};
  }
  function ringCheck(ctx, scope) {
    const rules = ctx.compiledRules, kit = G.WaffleRules?.kit, out = [];
    if (!rules?.byType.annularRing.length || !kit) return out;
    const boxes = scope?.boxes, search = ctx.areaBoxes(boxes), margin = ctx.settings.margin;
    // Only the edited neighborhood is measured on an area pass. The rule is
    // compiled against the whole board, with the same hole subjects as DRC.
    const items = ctx.itemsIn(search, null, HOLED).filter(i => i.kind === "part" || i.kind === "pad" && i.drill > 0 && i.plated !== false ||
      i.kind === "via" && i.drill > 0 && !i.padStack && !i.stackMode);
    const {holes} = kit.extract(ctx.doc, ctx.defs, {items, holesOnly: true});
    const platedHoles = new Map();
    for (const hole of holes) if (hole.parent && hole.plated) platedHoles.set(hole.id, (platedHoles.get(hole.id) || 0) + 1);
    for (const hole of holes) {
      const {id, at, drill, net, item, parent, padIndex, padCount} = hole;
      if (!at.every(Number.isFinite) || boxes && !boxes.some(b => ctx.inArea(at, b))) continue;
      const via = hole.kind === "via";
      // The advisory measures the authored land, including for stacked pads.
      const fallback = hole.parent ? +item.diameter || .5 : 0;
      const d = via ? +item.diameter : Math.min(+item.w || fallback, +item.h || fallback);
      if (!(d > drill) || hole.plated === false) continue;
      const min = rules.first("annularRing", hole)?.min;
      if (!Number.isFinite(min) || min <= 0) continue;
      const slot = !via && hole.core?.length === 2 ? kit.slotRing(hole.core, drill / 2, [item], parent) : null;
      const ring = slot != null ? Math.max(0, slot) : (d - drill) / 2;
      if (ring + 1e-6 < min || ring >= min + margin - 1e-6) continue;
      const to = Math.ceil((drill + 2 * (min + margin)) * 100 - 1e-6) / 100;
      const subject = padIndex == null ? {ring} : {ring, padIndex, ...G.Waffle.footprintPadKeys(parent.def, item, padIndex, padCount)};
      // A pre-pad-specific dismissal only identifies a hole on a single-hole part.
      const legacyPartDismissal = platedHoles.get(id) === 1;
      out.push({objects: [id], at, land: d / 2, net: net || null, value: ring, subject, legacyPartDismissal,
        message: say("insights.ring.message", {what: t(via ? "insights.ring.via" : "insights.ring.pad"), ring: mm3(ring), min: mm3(min)}),
        sig: ["ring", N3(ring), N3(min)].join("|"),
        fix: via ? ringFix(id, to) : null});
    }
    return out;
  }
  // Islands of a pour with a net that link to nothing of that net (polygon-pour.js region.links),
  // each located at a point of the island (its outer ring's area centroid, else its first vertex).
  // The finding of a region is kept with it and returned again while its pour says the same.
  function deadCheck(ctx) {
    const P = G.WafflePCBPours, out = [], regions = WaffleCopper.regions(ctx.doc);
    if (!P?.contours) return out;
    const memos = perRegion(ctx, "dead");
    for (const reg of regions) {
      const poly = reg.polygon != null ? ctx.byId.get(reg.polygon) : null;
      if (!poly || poly.kind !== "polygon" || !poly.net || poly.shelved || poly.cutout || (reg.links || []).length) continue;
      const name = poly.name || (poly.net + " on " + layerName(poly.layer)), sig = JSON.stringify([poly.id, poly.net, poly.layer, name, locale()]);
      let memo = memos.get(reg);
      if (!memo || memo.sig !== sig) memos.set(reg, memo = {sig, raw: deadOf(reg, poly, name)});
      if (memo.raw) out.push(memo.raw);
    }
    return out;
  }
  function deadOf(reg, poly, name) {
    let rings;
    try { rings = G.WafflePCBPours.contours(reg); } catch { rings = null; }
    const r = rings?.[0];
    if (!r || r.length < 6) return null;
    let a = 0, cx = 0, cy = 0;
    for (let i = 0, n = r.length >> 1, j = n - 1; i < n; j = i++) { const c = r[2 * j] * r[2 * i + 1] - r[2 * i] * r[2 * j + 1]; a += c; cx += (r[2 * j] + r[2 * i]) * c; cy += (r[2 * j + 1] + r[2 * i + 1]) * c; }
    let area = Math.abs(a) / 2;
    for (const h of rings.slice(1)) { let s2 = 0; for (let i = 0, n = h.length >> 1, j = n - 1; i < n; j = i++) s2 += h[2 * j] * h[2 * i + 1] - h[2 * i] * h[2 * j + 1]; area -= Math.abs(s2) / 2; }
    const at = a ? [cx / (3 * a), cy / (3 * a)] : [r[0], r[1]];
    return {objects: [poly.id], at, net: poly.net, layer: poly.layer, value: area, message: say("insights.dead.message", {name, area: U.area(area), net: poly.net}),
      sig: ["dead", Math.round(at[0] * 2), Math.round(at[1] * 2)].join("|"), fix: deadFix(poly.id)};
  }
  // Polygons whose last refill failed (WafflePolygonPour.failures, by polygon id).
  function pourFailedCheck(ctx) {
    const f = G.WafflePolygonPour?.failures?.(ctx.doc) || {}, ids = Object.keys(f), out = [];
    if (!ids.length) return out;
    const poured = new Set(WaffleCopper.regions(ctx.doc).map(r => r.polygon));
    for (const id of ids) {
      const i = ctx.byId.get(id), x = f[id];
      if (!x || i?.kind !== "polygon") continue;
      const pts = (Array.isArray(i.points) ? i.points : i.outline || []).filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (!pts.length) continue;
      const at = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
      const name = i.name || ((i.net || "unnamed") + " on " + i.layer);
      out.push({objects: [i.id], at, net: i.net || null, value: 0, message: t(poured.has(id) ? "insights.pour.message" : "insights.pour.message_bare", {name, reason: x.reason}), sig: ["pour", x.reason].join("|")});
    }
    return out;
  }
  function edgeCheck(ctx, scope) {
    const s = ctx.settings, out = [], O = ctx.doc.outline;
    if (!Array.isArray(O) || O.length < 3) return out;
    let gap = null;
    try { const r = ctx.query?.("boardOutlineClearance", {}); gap = Number.isFinite(r?.gap) ? r.gap : null; } catch { gap = null; }
    if (gap == null) return out;
    const edges = [];
    const rings = [O];
    try { for (const h of G.WaffleBoardShape?.holes?.(ctx.doc) || []) if (Array.isArray(h) && h.length > 2) rings.push(h); } catch { /* outline only */ }
    for (const r of rings) for (let k = 0; k < r.length; k++) edges.push([r[k], r[(k + 1) % r.length]]);
    const g = I().geometry.spatialIndex(edges, e => [Math.min(e[0][0], e[1][0]), Math.min(e[0][1], e[1][1]), Math.max(e[0][0], e[1][0]), Math.max(e[0][1], e[1][1])], Math.max(4, gap + s.margin));
    const nearEdge = (a, b, half) => {
      const reach = Math.max(0, gap + s.margin + half);
      if (!Number.isFinite(reach)) return null;
      let best = null;
      for (const e of g.query([Math.min(a[0], b[0]) - reach, Math.min(a[1], b[1]) - reach, Math.max(a[0], b[0]) + reach, Math.max(a[1], b[1]) + reach])) {
        const d = ctx.segSeg(a, b, e[0], e[1]) - half;
        if (!best || d < best.d) best = {d, e};
      }
      return best;
    };
    const flag = (id, a, b, half, net) => {
      const r = nearEdge(a, b, half);
      if (!r || r.d + 1e-6 < gap || r.d >= gap + s.margin) return;
      const at = ctx.segDist(r.e[0], a, b).d < ctx.segDist(r.e[1], a, b).d ? ctx.segDist(r.e[0], a, b).at : ctx.segDist(r.e[1], a, b).at;
      const p = a === b ? a : ctx.segDist(at, a, b).at;
      out.push({objects: [id], at: p.slice(), net: net || null, value: r.d, message: say("insights.edge.message", {distance: mm(r.d), above: mm(r.d - gap), min: mm(gap)}), sig: ["edge", Math.round(r.d * 20)].join("|")});
    };
    for (const i of ctx.itemsIn(ctx.areaBoxes(scope?.boxes), null, TRACKS_VIAS)) {
      if (i.kind === "track" && COPPER.test(i.layer || "Top") && !i.keepout && Array.isArray(i.points)) {
        const done = out.length;
        for (let k = 1; k < i.points.length && out.length === done; k++) flag(i.id, i.points[k - 1], i.points[k], (+i.width || 0) / 2, i.net);
      } else if (i.kind === "via" && Number.isFinite(i.x)) flag(i.id, [i.x, i.y], [i.x, i.y], (+i.diameter || .6) / 2, i.net);
    }
    return out;
  }

  // ---------------------------------------------------------------- registry
  function install() {
    const R = I()?.register;
    if (!R) return false;
    R({id: "neck", kind: "pcb", severity: "advice", title: t("insights.neck.title"), why: t("insights.neck.why"), prefHelp: () => t("insights.neck.pref_help"), learnMore: t("insights.neck.learn"), scope: "pour", dirtyKinds: ["polygon"], heavy: true, copper: true, needs: ["WafflePolygonPour"],
      defaults: {width: {low: .3, normal: .5, high: .8}, ratio: 2.5}, settings: [{key: "width", label: "Neck narrower than", unit: "mm", min: .05, max: 5, step: .05}], run: neckCheck});
    R({id: "returnPlane", kind: "pcb", severity: "advice", title: t("insights.return.title"), why: t("insights.return.why"), prefHelp: () => t("insights.return.pref_help"), learnMore: t("insights.return.learn"), scope: "net", heavy: true,
      needs: ["WaffleSI", "WaffleReturnPath"], schematicInputs: true, inputStamp: leftOut, alsoNets: returnAlsoNets, follow: followed, copper: true,
      defaults: {viaDistance: {low: 3, normal: 2, high: 1}, capDistance: {low: 8, normal: 5, high: 3}, minVoid: {low: 1, normal: .3, high: .1}, minPartial: {low: 3, normal: 1, high: .5}},
      settings: [{key: "viaDistance", label: "Stitching via within", unit: "mm", min: .2, max: 20, step: .1}, {key: "capDistance", label: "Stitching capacitor within", unit: "mm", min: .5, max: 50, step: .5}],
      run: returnCheck});
    R({id: "acuteAngle", kind: "pcb", severity: "tip", title: t("insights.acute.title"), why: t("insights.acute.why"), prefHelp: () => t("insights.acute.pref_help"), learnMore: t("insights.acute.learn"), scope: "area", reach: 2e-3,
      defaults: {angle: {low: 60, normal: 80, high: 90}}, settings: [{key: "angle", label: "Angles below", unit: "°", min: 10, max: 135, step: 5}], run: acuteCheck});
    R({id: "stub", kind: "pcb", severity: "tip", title: t("insights.stub.title"), why: t("insights.stub.why"), prefHelp: () => t("insights.stub.pref_help"), learnMore: t("insights.stub.learn"), scope: "net",
      defaults: {length: {low: 5, normal: 2, high: 1}}, settings: [{key: "length", label: "Branches longer than", unit: "mm", min: .1, max: 50, step: .1}], run: stubCheck});
    R({id: "widthCurrent", kind: "pcb", severity: "tip", title: t("insights.width.title"), why: t("insights.width.why"), prefHelp: () => t("insights.width.pref_help"), learnMore: t("insights.width.learn"), scope: "net",
      defaults: {margin: {low: 10, normal: 20, high: 30}, rise: 10}, settings: [{key: "margin", label: "Margin over IPC-2152", unit: "%", min: 0, max: 200, step: 5}, {key: "rise", label: "Temperature rise", unit: "°C", min: 1, max: 100, step: 1}],
      run: widthCheck});
    R({id: "thermalCurrent", kind: "pcb", severity: "advice", title: t("insights.thermal.title"), why: t("insights.thermal.why"), prefHelp: () => t("insights.thermal.pref_help"), learnMore: t("insights.thermal.learn"), scope: "net", needs: ["WafflePolygonPour"], alsoKinds: ["part", "pad"],
      run: thermalCheck});
    R({id: "viaInPad", kind: "pcb", severity: "advice", title: t("insights.vip.title"), why: t("insights.vip.why"), prefHelp: () => t("insights.vip.pref_help"), learnMore: t("insights.vip.learn"), scope: "area", reach: 3, run: vipCheck});
    R({id: "decap", kind: "pcb", severity: "tip", title: t("insights.decap.title"), why: t("insights.decap.why"), prefHelp: () => t("insights.decap.pref_help"), learnMore: t("insights.decap.learn"), scope: "net", dirtyKinds: ["part", "pad"], needs: ["WaffleVariants"], schematicInputs: true, inputStamp: leftOut,
      defaults: {distance: {low: 10, normal: 5, high: 3}}, settings: [{key: "distance", label: "Capacitor farther than", unit: "mm", min: .5, max: 50, step: .5}], run: decapCheck});
    R({id: "diffPair", kind: "pcb", severity: "tip", title: t("insights.pair.title"), why: t("insights.pair.why"), prefHelp: () => t("insights.pair.pref_help"), learnMore: t("insights.pair.learn"), scope: "net", heavy: true, needs: ["WaffleSI"], alsoNets: pairAlsoNets, follow: followed, copper: true,
      defaults: {near: .8, uncoupled: {low: 10, normal: 5, high: 2.5}, skew: {low: 2.5, normal: 1, high: .5}},
      settings: [{key: "uncoupled", label: "Uncoupled longer than (no rule)", unit: "mm", min: .1, max: 100, step: .5}, {key: "skew", label: "Length skew above", unit: "mm", min: .01, max: 50, step: .05}], run: pairCheck});
    R({id: "crosstalk", kind: "pcb", severity: "tip", title: t("insights.xtalk.title"), why: t("insights.xtalk.why"), prefHelp: () => t("insights.xtalk.pref_help"), learnMore: t("insights.xtalk.learn"), scope: "net", heavy: true, needs: ["WaffleSI"], alsoNets: xtalkAlsoNets, follow: followed,
      defaults: {next: {low: 5, normal: 3, high: 2}, length: {low: 10, normal: 5, high: 3}},
      settings: [{key: "next", label: "Near-end crosstalk above", unit: "%", min: .1, max: 50, step: .5}, {key: "length", label: "Parallel runs longer than", unit: "mm", min: .5, max: 200, step: .5}], run: xtalkCheck});
    R({id: "silk", kind: "pcb", severity: "tip", title: t("insights.silk.title"), why: t("insights.silk.why"), prefHelp: () => t("insights.silk.pref_help"), learnMore: t("insights.silk.learn"), scope: "area", reach: 3, run: silkCheck});
    R({id: "ringMin", kind: "pcb", severity: "tip", title: t("insights.ring.title"), why: t("insights.ring.why"), prefHelp: () => t("insights.ring.pref_help"), learnMore: t("insights.ring.learn"), scope: "area", reach: 1, areaInput: ringAreaInput,
      defaults: {margin: {low: .025, normal: .05, high: .075}}, settings: [{key: "margin", label: "Margin above the minimum", unit: "mm", min: .005, max: .5, step: .005}], run: ringCheck});
    R({id: "deadCopper", kind: "pcb", severity: "advice", title: t("insights.dead.title"), why: t("insights.dead.why"), prefHelp: () => t("insights.dead.pref_help"), learnMore: t("insights.dead.learn"), scope: "pour", dirtyKinds: ["polygon"], copper: true, needs: ["WafflePolygonPour"], run: deadCheck});
    R({id: "pourFailed", kind: "pcb", severity: "advice", title: t("insights.pour.title"), why: t("insights.pour.why"), prefHelp: () => t("insights.pour.pref_help"), learnMore: t("insights.pour.learn"), scope: "doc", run: pourFailedCheck});
    R({id: "edgeCopper", kind: "pcb", severity: "tip", title: t("insights.edge.title"), why: t("insights.edge.why"), prefHelp: () => t("insights.edge.pref_help"), learnMore: t("insights.edge.learn"), scope: "area", reach: 3,
      defaults: {margin: {low: .1, normal: .2, high: .3}}, settings: [{key: "margin", label: "Margin above the minimum", unit: "mm", min: .01, max: 2, step: .05}], run: edgeCheck});
    return true;
  }
  install();
  return Object.freeze({necksOf, decoupling, install, releaseSI});
})();
