"use strict";
// Power-plane proposals: which ground and supply nets get a plane or pour on which copper
// layer, from the layer stack and each net's current, and the polygon pours to create.
//
// plan(doc, defs, {project, stackup, nets, currents, rise, outerGround}) -> {copper, nets,
//   assignments:[{layer, net, kind:"plane"|"pour", region:"board"|"local", points, pourIndex,
//   reason, current, width, exists}], notes, summary}
//   copper    the board's copper layers top to bottom (WaffleStackup, else the routing layers)
//   nets      ground nets (GND, AGND, VSS …) and supply nets (VCC, +3V3 …) on the board's pads
//   current   per net: currents{} argument, else the rules' netCurrents/classCurrents, else an
//             estimate (0.25 A per supply pin, 0.5–3 A; ground carries the supplies' sum)
//   width     IPC-2152 track width for that current (WaffleCalc track_width, Brooks & Adam fit,
//             10 °C rise). A supply whose track would be wider than 1 mm, carries 2 A or more, or
//             reaches 8 pins gets copper.
// Layer rules (overridable per layer with stackup: {LAYER: NET | "signal"}):
//   2 layers   Bottom: ground over the whole board; Top: ground flood (outerGround, default on)
//              and local supply pours around each supply that needs copper.
//   4+ layers  Plane-type layers first, else inner layers: the inner layer next to Top is
//              ground; the next is the main supply with the other supplies as local split
//              pours; 6+ layers repeat ground on the inner layer next to Bottom. Outer layers
//              get a ground flood only with outerGround: true.
// apply(doc, defs, plan, {select}) adds the chosen polygons and pours them with
// WafflePolygonPour (public API: make, apply); on a Plane-type inner layer (kind "plane") each is a
// plane pour (powerPlane). Existing pours of the same net and layer are kept.
globalThis.WafflePlanePlanner = (() => {
  const fail = m => { throw Error(m); };
  const round = (v, d = 3) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d + 0 : v);
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  // net-intent.js (isGround) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const GROUND_RE = /^(?:[ADPSC]?GND\w*|GND\w*|VSS\w*|0V|EARTH\w*|CHASSIS\w*)$/i;
  const GROUND = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isGround ? N.isGround(String(n ?? "")) : GROUND_RE.test(n); }};
  // net-intent.js (isRail) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const SUPPLY_RE = /^(?:VDD\w*|VCC\w*|VEE\w*|VBAT\w*|VBUS\w*|VIN\w*|VSYS|VREF\w*|AVDD\w*|DVDD\w*|PWR\w*|\+?\d+V\d*\w*|\d+V\d+|V\d+(?:V\d+)?|[+-]\d+(?:\.\d+)?V\w*)$/i;
  const SUPPLY = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isRail ? N.isRail(String(n ?? "")) : SUPPLY_RE.test(n); }};
  const COPPER_KEY = /^(?:Top|Bottom|Inner (?:[1-9]|[12]\d|30))$/;
  const OZ = 0.035;
  const isGround = n => GROUND.test(n || "");
  const isSupply = n => !!n && !isGround(n) && SUPPLY.test(n);

  function copperLayers(doc, defs) {
    const S = globalThis.WaffleStackup;
    if (S?.get) {
      try {
        const st = S.get(doc, defs);
        const list = (st.layers || []).filter(l => (l.type === "Signal" || l.type === "Plane") && l.key).map(l => ({key: l.key, type: l.type, thickness: +l.thickness || OZ, name: l.name || l.key}));
        if (list.length) return list;
      } catch { /* derived below */ }
    }
    const AR = globalThis.WaffleAutorouter;
    const keys = AR?.boardLayers ? AR.boardLayers(doc, defs) : ["Top", "Bottom"];
    return keys.map(key => ({key, type: "Signal", thickness: OZ, name: key}));
  }
  function netPads(doc, defs) {
    const pads = new Map();
    const world = globalThis.Waffle?.world || ((p, it) => [p[0] + it.x, p[1] + it.y]);
    for (const i of doc.items) {
      if (i.kind !== "part") continue;
      const def = defs.get(i.def), fp = Waffle.placedFootprint(defs, i, doc);
      for (const p of fp?.pads || []) {
        const n = i.pinNets?.[p.number];
        if (!n) continue;
        let l = pads.get(n); if (!l) pads.set(n, l = []);
        l.push(world([p.x, p.y], i));
      }
    }
    return pads;
  }
  function currentOf(net, pins, o, rules, supplies) {
    if (o.currents && Number.isFinite(o.currents[net])) return {value: o.currents[net], source: "given"};
    const nc = rules?.netCurrents || {}, cc = rules?.classCurrents || {}, classes = rules?.netClasses || {};
    if (Number.isFinite(nc[net])) return {value: nc[net], source: "rules"};
    let best = 0;
    for (const [c, members] of Object.entries(classes)) if (Number.isFinite(cc[c]) && (members || []).includes(net)) best = Math.max(best, cc[c]);
    if (best > 0) return {value: best, source: "rules"};
    if (isGround(net)) return {value: Math.min(10, Math.max(1, supplies)), source: "estimate"};
    return {value: Math.min(3, Math.max(0.5, 0.25 * pins)), source: "estimate"};
  }
  // IPC-2152 width through WaffleCalc (Brooks & Adam). A missing calculator or IPC-2152 module is an error: an
  // IPC-2221 fallback once hid that MCP never loaded IPC-2152 and returned wider tracks (#239).
  const MISSING = "Track widths need the calculators module (calculators.js), which is not loaded.";
  function trackWidth(current, rise, copperMm, internal) {
    const C = globalThis.WaffleCalc || fail(MISSING);
    const r = C.calculate("track_width", {current, rise, copper: Math.max(0.25, Math.min(6, copperMm / OZ)), layer: internal ? "internal" : "external"});
    return {width: r.values.width, method: "IPC-2152 (Brooks & Adam, WaffleCalc)"};
  }
  const rect = b => [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
  function localRegion(points, outlineBox, grow = 2) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const b = [Math.max(outlineBox[0], x0 - grow), Math.max(outlineBox[1], y0 - grow), Math.min(outlineBox[2], x1 + grow), Math.min(outlineBox[3], y1 + grow)];
    return b[2] > b[0] && b[3] > b[1] ? rect(b.map(v => round(v, 3))) : null;
  }

  function plan(doc, defs, o = {}) {
    if (!doc || doc.kind !== "pcb") fail("Choose a PCB layout to plan planes for.");
    const outline = Array.isArray(doc.outline) && doc.outline.length >= 3 ? doc.outline.map(p => [+p[0], +p[1]]) : null;
    if (!outline) fail("Set the board outline first: planes follow the board shape.");
    const polyArea = pts => {
      let a = 0;
      for (let i = 0, n = pts.length; i < n; i++) {
        const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % n];
        a += x1 * y2 - x2 * y1;
      }
      return Math.abs(a) * 0.5;
    };
    let customRegion = null;
    if (o.region != null) {
      if (!Array.isArray(o.region) || o.region.length < 3 || o.region.some(p => !Array.isArray(p) || p.length !== 2 || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1]))) {
        fail("region must be a polygon [[x, y], ...] with at least 3 finite vertices in mm.");
      }
      customRegion = o.region.map(p => [round(+p[0]), round(+p[1])]);
      if (polyArea(customRegion) <= 1e-6) fail("region polygon has zero area (collinear or degenerate vertices).");
    }
    const basePoly = customRegion || outline;
    const ob = basePoly.reduce((b, [x, y]) => [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)], [Infinity, Infinity, -Infinity, -Infinity]);
    const copper = copperLayers(doc, defs), keys = copper.map(l => l.key);
    const keepouts = [];
    for (const ko of o.keepouts || []) {
      if (!ko || !Array.isArray(ko.points) || ko.points.length < 3 || ko.points.some(p => !Array.isArray(p) || p.length !== 2 || !Number.isFinite(+p[0]) || !Number.isFinite(+p[1]))) {
        fail("Each keepout requires points: [[x, y], ...] with at least 3 finite vertices in mm.");
      }
      if (ko.layer != null && ko.layers != null) fail("Specify either keepout.layer or keepout.layers, not both.");
      const pts = ko.points.map(p => [round(+p[0]), round(+p[1])]);
      if (polyArea(pts) <= 1e-6) fail("keepout polygon has zero area (collinear or degenerate vertices).");
      let koLayers = null;
      if (ko.layer != null) koLayers = [ko.layer];
      else if (Array.isArray(ko.layers) && ko.layers.length) koLayers = [...ko.layers];
      if (koLayers) {
        for (const l of koLayers) if (!COPPER_KEY.test(l) || !keys.includes(l)) fail("keepout names " + l + ", which is not a copper layer of this board (" + keys.join(", ") + ").");
      }
      keepouts.push({points: pts, layers: koLayers});
    }
    const rules = globalThis.WaffleRules?.effective?.(doc, o.project) ?? null;
    const pads = netPads(doc, defs), rise = Number.isFinite(o.rise) ? o.rise : 10;
    let names = [...pads.keys()].filter(n => isGround(n) || isSupply(n));
    if (o.nets) { for (const n of o.nets) if (!pads.has(n)) fail("No pad on this board is on the requested net."); names = o.nets.slice(); }
    const grounds = names.filter(isGround).sort((a, b) => pads.get(b).length - pads.get(a).length || natural(a, b));
    const supplies = names.filter(n => !isGround(n)).sort((a, b) => pads.get(b).length - pads.get(a).length || natural(a, b));
    const notes = [];
    const nets = [];
    let supplySum = 0;
    for (const n of supplies) {
      const pins = pads.get(n).length, cur = currentOf(n, pins, o, rules, 0), outer = copper[0];
      const w = trackWidth(cur.value, rise, outer.thickness, false);
      const needs = w.width > 1 || cur.value >= 2 || pins >= 8;
      supplySum += cur.value;
      nets.push({net: n, ground: false, pins, current: cur.value, current_source: cur.source, width: w.width, method: w.method, needs});
    }
    for (const n of grounds) {
      const pins = pads.get(n).length, cur = currentOf(n, pins, o, rules, supplySum);
      const w = trackWidth(cur.value, rise, copper[0].thickness, false);
      nets.push({net: n, ground: true, pins, current: cur.value, current_source: cur.source, width: w.width, method: w.method, needs: true});
    }
    if (!nets.length) notes.push("No ground or supply nets were found on the board's pads.");
    const info = n => nets.find(x => x.net === n);
    const out = [];
    const existing = new Set(doc.items.filter(i => i.kind === "polygon").map(i => i.layer + "\u0000" + (i.net || "")));
    let index = 0;
    const add = (layer, net, region, reason, points, pourIndex) => {
      const x = info(net), kind = copper.find(l => l.key === layer)?.type === "Plane" ? "plane" : "pour";
      out.push({index: index++, layer, net, kind, region: !points && customRegion ? "custom" : region, reason, points: points || basePoly.map(p => [round(p[0]), round(p[1])]), pourIndex,
        current: x ? round(x.current, 3) : null, width: x ? round(x.width, 3) : null, exists: existing.has(layer + "\u0000" + net)});
    };
    const overrides = new Map(Object.entries(o.stackup || {}));
    for (const k of overrides.keys()) if (!COPPER_KEY.test(k) || !keys.includes(k)) fail("stackup names " + k + ", which is not a copper layer of this board (" + keys.join(", ") + ").");
    const g = grounds[0] || null, mainSupply = supplies[0] || null;
    const needy = supplies.filter(n => info(n).needs);
    const localSupplies = (layer, start, skip) => {
      let k = start;
      for (const n of needy) {
        if (n === skip) continue;
        const pts = localRegion(pads.get(n), ob);
        if (pts) add(layer, n, "local", "split pour around the " + pads.get(n).length + (pads.get(n).length === 1 ? " pad" : " pads") + " of this supply", pts, k++);
      }
    };
    const used = new Set();
    // Explicit assignments first.
    for (const [layer, net] of overrides) {
      used.add(layer);
      if (net === "signal" || net == null || net === "") continue;
      if (!pads.has(net)) fail("stackup assigns a net with no pads on this board to " + layer + ".");
      add(layer, net, "board", "assigned in the request", null, 10);
    }
    const free = keys.filter(k => !used.has(k));
    if (keys.length <= 2) {
      if (g && free.includes("Bottom")) add("Bottom", g, "board", "ground reference under the whole board (two-layer board)", null, 10);
      if (free.includes("Top")) {
        localSupplies("Top", 1, null);
        if (g && o.outerGround !== false) add("Top", g, "board", "ground flood around the top-side routing", null, 20);
      }
      if (needy.length && !free.includes("Top")) notes.push("Supplies that need copper have no free outer layer; route them as wide tracks.");
    } else {
      const inner = free.filter(k => /^Inner/.test(k));
      const planes = inner.filter(k => copper.find(l => l.key === k)?.type === "Plane");
      const orderInner = [...planes, ...inner.filter(k => !planes.includes(k))].sort((a, b) => keys.indexOf(a) - keys.indexOf(b));
      const gl = orderInner[0], pl = orderInner.find(k => k !== gl && (orderInner.length < 3 || k !== orderInner[orderInner.length - 1])) || orderInner[1];
      if (g && gl) add(gl, g, "board", "ground plane next to the top layer (return path for Top signals)", null, 10);
      if (pl) {
        if (mainSupply) add(pl, mainSupply, "board", "main supply plane (" + pads.get(mainSupply).length + (pads.get(mainSupply).length === 1 ? " pad" : " pads") + ")", null, 10);
        localSupplies(pl, 1, mainSupply);
      }
      if (keys.length >= 6 && g) {
        const last = orderInner[orderInner.length - 1];
        if (last && last !== gl && last !== pl) add(last, g, "board", "second ground plane next to the bottom layer", null, 10);
      }
      if (o.outerGround === true && g) for (const k of ["Top", "Bottom"]) if (free.includes(k)) add(k, g, "board", "ground flood on the outer layer", null, 20);
      if (!inner.length) notes.push("The stack has no free inner layers; nothing was assigned automatically.");
    }
    if (out.some(a => a.exists)) notes.push("Layers that already have a pour of that net are listed but left alone.");
    const created = out.filter(a => !a.exists).length;
    const summary = created ? "Proposed " + created + " pour" + (created === 1 ? "" : "s") + " on " + new Set(out.filter(a => !a.exists).map(a => a.layer)).size + " of " + keys.length + " copper layers." : "No new planes or pours to propose.";
    return {copper: copper.map(l => ({key: l.key, type: l.type, copper_mm: round(l.thickness, 4)})), nets: nets.map(n => ({...n, current: round(n.current, 3), width: round(n.width, 3)})),
      assignments: out, keepouts, notes, summary, rise};
  }

  /** Create the selected assignments' polygons (indexes, default all new) and pour them. */
  function apply(doc, defs, planned, o = {}) {
    const PP = globalThis.WafflePolygonPour || fail("Polygon pours are unavailable in this build.");
    const pick = o.select ? new Set(o.select) : null, ids = [], cutoutIds = [], layersTouched = new Set();
    for (const a of planned.assignments) {
      if (a.exists || (pick && !pick.has(a.index))) continue;
      // On a Plane-type layer the pour is an internal plane (antipads and thermals from the drill),
      // numbered by the pour engine for its layer.
      let plane = {};
      if (a.kind === "plane" && /^Inner /.test(a.layer)) {
        const source = PP.planeSource(doc, a.layer) || fail("All 16 internal plane numbers are used by other layers, so " + a.layer + " cannot hold an internal plane.");
        plane = {powerPlane: {sourceLayer: source}};
      }
      const item = PP.make(a.points.map(p => p.slice()), {layer: a.layer, net: a.net, name: (a.region === "local" ? "Split " : "Plane ") + a.net + " " + a.layer, pourIndex: a.pourIndex, ...plane});
      doc.items.push(item);
      ids.push(item.id);
      layersTouched.add(a.layer);
    }
    for (const ko of planned.keepouts || []) {
      const targetLayers = ko.layers?.length ? ko.layers : [...layersTouched];
      for (const layer of targetLayers) {
        const cut = PP.make(ko.points.map(p => p.slice()), {layer, cutout: true, name: "Plane keep-out " + layer});
        doc.items.push(cut);
        cutoutIds.push(cut.id);
      }
    }
    let pours = null;
    if (ids.length || cutoutIds.length) {
      const targetIds = PP.affected ? PP.affected(doc, [...ids, ...cutoutIds], defs) : ids;
      const toPour = targetIds.length ? targetIds : ids;
      if (toPour.length) {
        pours = PP.repourWithin(doc, defs, toPour, {project: o.project, onProgress: o.onProgress});
      }
    }
    return {polygons: ids, cutouts: cutoutIds, regions: pours?.regions || 0, pours};
  }

  // MCP / AI result: net names are design text, under untrusted_design_text.
  function summary(p, made = null) {
    return {copper: p.copper, summary: p.summary, notes: p.notes, rise_c: p.rise,
      assignments: p.assignments.map(a => ({index: a.index, layer: a.layer, kind: a.kind, region: a.region, pour_index: a.pourIndex, current_a: a.current, track_width_mm: a.width, exists: a.exists, vertices: a.points.length})),
      nets: p.nets.map((n, k) => ({index: k, ground: n.ground, pins: n.pins, current_a: n.current, current_source: n.current_source, track_width_mm: n.width, method: n.method, needs_copper: n.needs})),
      ...(p.keepouts?.length ? {keepouts: p.keepouts.length} : {}),
      ...(made ? {created: made.polygons.length, ...(made.cutouts?.length ? {cutouts_created: made.cutouts.length} : {}), regions: made.regions, ...globalThis.WafflePolygonPour.unfilled(made.pours)} : {}),
      untrusted_design_text: {assignment_nets: p.assignments.map(a => a.net), net_names: p.nets.map(n => n.net), reasons: p.assignments.map(a => a.reason)}};
  }
  /** MCP op: a = {document_id, stackup, nets, currents, rise, outer_ground, region, keepouts, mode}. */
  function headless(a, h) {
    const planOnly = a.mode === "plan", p = planOnly ? h.project() : h.mutable(), doc = h.board(p, a.document_id), defs = h.defsOf(p);
    const planned = plan(doc, defs, {project: p, stackup: a.stackup, nets: a.nets, currents: a.currents, rise: a.rise, outerGround: a.outer_ground, region: a.region, keepouts: a.keepouts});
    let made = null;
    if (!planOnly) { made = apply(doc, defs, planned, {select: a.assignments, project: p}); if (made.polygons.length || made.cutouts?.length) h.touched(); }
    return {document_id: doc.id, mode: planOnly ? "plan" : a.mode || "proposal", ...summary(planned, made)};
  }
  // The editor loads the calculators (and IPC-2152 with them) here, before the first plan, rather than with the
  // placement bundle that holds this file. Headless hosts load them as this module's dependencies (mcp/commands.py).
  async function ready() {
    if (globalThis.WaffleCalc && globalThis.WaffleIPC2152) return;
    if (!globalThis.WaffleLazy?.need) fail(MISSING);
    try { await globalThis.WaffleLazy.need("WaffleCalc"); } catch (e) { fail("Track widths need the calculators module (calculators.js), which could not be loaded: " + (e?.message || e)); }
  }
  return Object.freeze({ready, plan, apply, summary, headless, trackWidth, isGround, isSupply});
})();
