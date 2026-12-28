"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// api.simulation.channel() (app/kernel/runtime/api-calls.js): one net's routed copper with what a channel model needs,
// for the Signal Integrity extension and any other: the stack-up, vias, parts and the tracks beside it.
(() => {
  const {register, toPlain, pinRows, plain} = globalThis.WaffleAPICalls;
  const segD = (p, a, b) => WaffleGeometry.pointSegmentDistance(p, a, b);
  const LIMITS = {neighbours: 5, tracks: 20000, neighbourTracks: 4000, neighbourWork: 2e7}; // neighbourWork: segment-pair tests
  function channel({project, defs: D, doc: d}, {net: name, ...o}) {
    const ST = globalThis.WaffleStackup, IM = globalThis.WaffleImpedance, NI = globalThis.WaffleNetIntent;
    const round = x => Math.round(x * 1e6) / 1e6;
    let stackup = null;
    if (ST) {
      if (!NI) throw Error("simulation.channel needs the net intent module (net-intent.js) for the reference layers.");
      // (each layer's references: the layers that carry return copper on either side, as si_analysis reads them)
      const st = ST.get(d, D), layers = st.layers || [], copper = ST.referenceCopper(WaffleCopper.regions(d), d.items, NI.isSupply, d.outline);
      let z = 0, er = 0, h = 0;
      const out = [];
      for (const l of layers) {
        const t = Number(l.thickness) || 0;
        if (l.type === "Signal" || l.type === "Plane") {
          const g = IM?.geometry ? IM.geometry(layers, l.key, ST.references(layers, l.key, copper)) : null;
          out.push({key: l.key, name: l.name, type: l.type, z: round(z + t / 2), t, geometry: g ? toPlain(g) : null});
        } else if (l.type === "Dielectric" || l.type === "Adhesive") { er += (Number(l.dk) || 4.2) * t; h += t; }
        z += t;
      }
      stackup = {thickness: round(z), er: h > 0 ? round(er / h) : 4.2, derived: !!st.derived, layers: out};
    }
    const items = d.items, tracks = [], vias = [], parts = [];
    for (const i of items) {
      if (i.kind === "track" && i.net === name && Array.isArray(i.points)) tracks.push({id: i.id, layer: i.layer, width: i.width || 0, points: i.points.map(p => [p[0], p[1]])});
      else if (i.kind === "via" && i.net === name) vias.push({id: i.id, x: i.x, y: i.y, drill: i.drill || 0, diameter: i.diameter || 0, from: i.fromLayer || "Top", to: i.toLayer || "Bottom",
        backdrill: plain(i.backdrill) ? toPlain(i.backdrill) : null});
    }
    if (tracks.length > LIMITS.tracks) throw Error("Net " + name + " has more than " + LIMITS.tracks + " tracks.");
    // The Width rule's impedance profile per track: its cross-section as DRC and the Layer Stack Manager solve it
    // (the profile's references, etch and coplanar ground gap), in stackup.profiles[id][layer]; track.profile = id.
    const RL = globalThis.WaffleRules;
    let diffPair = null;
    if (RL?.diffPairs) {
      try {
        const pairs = RL.diffPairs(d, {project}) || [];
        const hit = pairs.find(x => x && (x.positive === name || x.negative === name));
        if (hit) diffPair = {name: hit.name, mate: hit.positive === name ? hit.negative : hit.positive, role: hit.positive === name ? "P" : "N"};
      } catch { diffPair = null; } // silent: probe: rules that cannot be read name no pair
    }
    if (stackup && ST.profileValues && RL?.resolver && tracks.length) {
      const profiles = {};
      let q = null; try { q = RL.resolver(d, {project}); } catch { q = null; } // silent: probe: then no track has a profile
      for (const t of tracks) {
        let id = null;
        try {
          id = (diffPair ? q?.("diffPairsRouting", {pairName: diffPair.name, layer: t.layer})?.impedance?.profile : null)
            || q?.("width", {net: name, layer: t.layer})?.impedance?.profile || null;
        } catch { id = null; } // silent: probe: this track has no profile
        if (!id) continue;
        if (!profiles[id] || !(t.layer in profiles[id])) {
          let v = null; try { v = ST.profileValues(d, id, t.layer, D); } catch { v = null; } // silent: probe: the profile has no values here
          const {w, s, ...geom} = v?.geom || {};
          (profiles[id] ||= {})[t.layer] = v?.geom ? toPlain(geom) : null;
        }
        if (profiles[id][t.layer]) t.profile = id;
      }
      if (tracks.some(t => t.profile)) stackup.profiles = profiles;
    }
    const VS = globalThis.WaffleViaStubs;
    if (VS && vias.length) {
      try {
        const rows = new Map(VS.report(d, D).rows.map(r => [r.id, r]));
        for (const v of vias) {
          const r = rows.get(v.id);
          if (r) v.stub = {top: r.stubTop, bottom: r.stubBottom, residual: r.residual ?? null, residualTop: r.residualTop ?? null, residualBottom: r.residualBottom ?? null, used: r.used || [], status: r.status};
        }
      } catch {} // silent: probe: vias without stub lengths
    }
    const SG = globalThis.WaffleSignals;
    if (!SG) throw Error("simulation.channel needs the signal model (signals.js) for the pin pairs of series parts.");
    const pads = [];
    for (const i of items) {
      if (i.kind !== "part") continue;
      const pn = i.pinNets ? Object.values(i.pinNets) : [];
      if (!pn.includes(name)) continue;
      const def = D.get(i.def), pins = pinRows(d, i, def);
      // series: the pin pairs a signal passes through, by the rule length tuning and xSignals follow (not `through`,
      // a per-xSignal choice). rails: the pairs that end on a rail, with the rail's voltage where its net gives one
      // (0 for a ground), so that a model need not read either from the net's name.
      const pairs = SG.channelPairs(i, Waffle.placedDefinition(D, i, d), project.signals);
      const volts = n => (NI?.isGround?.(n) ? 0 : NI?.voltage?.(n) ?? null);
      parts.push({id: i.id, ref: i.ref, value: i.value || "", def: i.def, defName: def?.name || "", parameters: plain(i.parameters) ? toPlain(i.parameters) : {},
        pins: pins.map(p => ({pin: String(p.number), name: p.name || "", net: p.net || "", x: p.x, y: p.y, layer: p.layer, w: p.w, h: p.h})),
        series: pairs.series.map(([a, b]) => [String(a), String(b)]),
        rails: pairs.rails.map(([a, b]) => ({signal: String(a), rail: String(b), volts: volts(i.pinNets?.[b])}))});
      for (const p of pins) if (p.net === name) pads.push({part: i.id, ref: i.ref, pin: String(p.number), name: p.name || "", x: p.x, y: p.y, w: p.w, h: p.h, layer: p.layer, shape: p.shape});
    }
    const neighbours = [];
    let work = 0, truncated = false;
    const reach = Math.max(0, Math.min(LIMITS.neighbours, Number(o.neighbours) || 0));
    if (reach > 0 && tracks.length) {
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const t of tracks) for (const [x, y] of t.points) { bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y); }
      const own2 = tracks.map(t => ({layer: t.layer, w: t.width, pts: t.points}));
      const close = (t, w) => own2.some(s => s.layer === t.layer && s.pts.some((p, k) => k > 0 && t.points.some((q, j) => {
        if (++work > LIMITS.neighbourWork) { truncated = true; return true; }
        const lim = reach + (s.w + w) / 2;
        if (segD(q, s.pts[k - 1], p) <= lim) return true;
        return j > 0 && (segD(s.pts[k - 1], t.points[j - 1], q) <= lim || segD(p, t.points[j - 1], q) <= lim);
      })));
      const near = b => b && b[0] <= bx1 + reach + 1 && b[2] >= bx0 - reach - 1 && b[1] <= by1 + reach + 1 && b[3] >= by0 - reach - 1;
      for (const i of d.items) {
        if (i.kind !== "track" || i.net === name || !i.net || !Array.isArray(i.points) || neighbours.length >= LIMITS.neighbourTracks) continue;
        if (truncated) break;
        const box = Waffle.bounds(i.points), r = (i.width || 0) / 2;
        if (!near(box && [box[0] - r, box[1] - r, box[2] + r, box[3] + r])) continue;
        if (close(i, i.width || 0) && !truncated) neighbours.push({net: i.net, id: i.id, layer: i.layer, width: i.width || 0, points: i.points.map(p => [p[0], p[1]])});
      }
    }
    return {net: name, ...(diffPair ? {diffPair} : {}), doc: {id: d.id, name: d.name}, stackup, tracks, vias, pads, parts, neighbours, neighboursTruncated: truncated, clearance: Number(o.clearance) > 0 ? Number(o.clearance) : 0.25};
  }
  // Modules load on first use. Without the via stubs the vias have no stub lengths.
  function ready() {
    const L = globalThis.WaffleLazy, missing = ["WaffleStackup", "WaffleImpedance", "WaffleRules", "WaffleNetIntent", "WaffleSignals"].filter(g => !globalThis[g]);
    const stubs = !globalThis.WaffleViaStubs && L?.modules?.().includes("WaffleViaStubs");
    if (!L?.need || !missing.length && !stubs) return;
    return Promise.all([
      missing.length && L.need(missing),
      stubs && L.need("WaffleViaStubs").catch(() => null) // silent: probe: read without them
    ]);
  }
  register("si", "analysis", {"simulation.channel": {name: "channel reading", engine: "WaffleRules", ready, run: (R, design, o) => channel(design, o)}});
})();
