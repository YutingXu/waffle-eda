"use strict";
// WaffleSIEngine: driver → channel → receiver simulation for one routed net.
//
//   plan(input)                 endpoints, models, the channel graph and the cross-sections to solve
//   solveList(plan, opts)       the field-solver geometries the run needs (single lines and, with
//                               crosstalk, coupled pairs), keyed so results can be cached
//   run(plan, solved, opts)     generator: yields {progress, stage} between chunks; returns the result
//   simulate(plan, solved, o)   the same, drained (headless and tests)
//
// input: {nets: [channel records from api.simulation.channel], library: key -> parsed IBIS,
//         assign: {partId: {model, component, pins: {pin: selector choice}}}, driver: "U1.7",
//         generic: {vcc, ron, rise, ccomp}, ideal: {rs, v0, v1, rise} (an ideal source driver)}
// Line parameters come from the field solver per cross-section (Z0, delay per mm, and R and G per
// mm at the edge's knee frequency 0.35/tr for lossy runs). A line shorter than one time step
// becomes a lumped pi section (L = Z0·Td, C = Td/Z0).
(function () {
  // Extension code sees no globalThis (the sandbox shadows it); headless hosts load the files as globals.
  const req = name => (typeof require === "function" ? require(name) : null);
  const G = typeof globalThis === "object" && globalThis ? globalThis : {};
  const S = G.WaffleSISolver || req("./solver.js");
  const IB = G.WaffleIBIS || req("./ibis.js");
  const CH = G.WaffleSIChannel || req("./channel.js");
  const GND = -1, C0 = 299.792458; // mm/ns
  const NP = 8.685889638; // dB per neper
  const CORNERS = ["typ", "min", "max"];
  const DEFAULT_LIMITS = Object.freeze({overshootPct: 15, undershootPct: 15, ringbackV: 0, crosstalkPct: 5, settleNs: null});

  const isPassive = p => /^(R|C|L|FB|RN|RP|CN|LN)\d/i.test(p.ref || "") && p.pins.length === 2;
  // A resistor network by its reference (the prefixes the host's pairing rule reads as one). Only these are left
  // out when they have no pairs: CN1 is as often a connector, and a choke or a three-pad part keeps its pins as
  // endpoints, as before.
  const NETWORK = /^(RN|RA|RP|RR)\d/i;
  const kindOf = p => { const k = String(p.ref || "").match(/^[A-Za-z]+/)?.[0].toUpperCase() || ""; return k === "FB" ? "L" : k[0]; };
  // A part's elements as pin pairs: a two-pin passive is one; a part with more pins has one per pair in the
  // host's `series` and `rails` (none for a bussed resistor network). A `rails` pair is [signal pin, rail pin] and
  // carries rail: true and the rail's volts: the host says which end is the rail and what it is at, whatever the
  // net is called. null: not such a part, or an older host that sends no `series`.
  function elementsOf(p) {
    if (isPassive(p)) return [p.pins];
    if (p.pins.length <= 2 || !Array.isArray(p.series)) return null;
    const pin = n => p.pins.find(x => x.pin === String(n)), network = NETWORK.test(p.ref || "");
    const list = l => (Array.isArray(l) ? l : []);
    const pairs = [...list(p.series).map(([a, b]) => [pin(a), pin(b)]), ...list(p.rails).map(r => Object.assign([pin(r.signal), pin(r.rail)], {rail: true, volts: r.volts}))].filter(([a, b]) => a && b);
    return pairs.length || network ? pairs : null; // pairs that name no pin of the part: its pins stay endpoints
  }
  // The pins of a network element in reports, so that the elements of RN1 can be told apart.
  const elementPins = s => (s.part.pins.length > 2 ? {pins: s.pins} : {});

  // Nets reached through series parts (to fetch before planning).
  function seriesNets(rec, have = []) {
    const out = [];
    for (const p of rec.parts || []) for (const pair of elementsOf(p) || []) {
      const on = pair.filter(x => x.net === rec.net), other = pair.find(x => x.net !== rec.net);
      if (on.length === 1 && !pair.rail && other?.net && !CH.isRail(other.net) && !have.includes(other.net) && !out.includes(other.net)) out.push(other.net);
    }
    return out;
  }

  // Library-level IBIS model binding (def.ibisModel or def.models SI entry).
  function defIbisModel(def) {
    if (!def || typeof def !== "object") return null;
    let raw = def.ibisModel;
    if (!raw && Array.isArray(def.models)) {
      const si = def.models.find(m => m && typeof m === "object" && /^si$/i.test(m.type || "") && m.current)
        || def.models.find(m => m && typeof m === "object" && /^si$/i.test(m.type || ""));
      if (si) {
        const p = si.parameters && typeof si.parameters === "object" ? si.parameters : {};
        raw = {file: p.file || si.dataFiles?.[0]?.entity || "", component: p.component || "",
          model: p.model || (!p.component && si.name && si.name !== (p.file || si.dataFiles?.[0]?.entity) ? si.name : ""),
          text: p.text || si.text || "", pinMap: si.pinMap || {}};
      }
    }
    if (!raw) return null;
    if (typeof raw === "string") { const s = raw.trim(); return s ? {file: s, component: "", model: "", text: "", pinMap: {}} : null; }
    if (typeof raw !== "object") return null;
    const pinMap = {};
    if (raw.pinMap && typeof raw.pinMap === "object") {
      for (const [k, v] of Object.entries(raw.pinMap)) {
        const kk = String(k ?? "").trim();
        const vv = Array.isArray(v) ? String(v.find(x => String(x ?? "").trim()) ?? "").trim() : String(v ?? "").trim();
        if (kk && vv) pinMap[kk] = vv;
      }
    }
    const file = String(raw.file || "").trim(), component = String(raw.component || "").trim();
    const model = String(raw.model || "").trim(), text = typeof raw.text === "string" ? raw.text : "";
    if (!file && !component && !model && !text.trim() && !Object.keys(pinMap).length) return null;
    return {file, component, model, text, pinMap};
  }

  function lookupPinModel(ibis, compName, e, choice, warnings) {
    let pm = null;
    try { pm = IB.pinModel(ibis, compName, e.pin, {choice}); } catch (err) { warnings.push(e.ref + ": " + err.message); }
    if (!pm && e.name) {
      const c = IB.component(ibis, compName);
      const hit = c && [...c.pins.values()].find(x => x.signal.toLowerCase() === String(e.name).toLowerCase());
      if (hit) pm = IB.pinModel(ibis, compName, hit.pin, {choice});
    }
    return pm;
  }
  const viaLC = (e, er, clear) => {
    const v = e.via, drill = v.drill || 0.3, d1 = v.diameter || drill + 0.3;
    return {L: CH.viaL(e.length, drill), C: CH.viaC(e.length, d1, d1 + 2 * clear, er)};
  };
  const stampVia = (c, a, b, L, C) => { c.C(a, GND, C / 2, "via"); c.C(b, GND, C / 2, "via"); c.L(a, b, L, "via"); };
  const stampStub = (c, a, L, C) => { const s = c.node("stub"); c.L(a, s, L, "stub"); c.C(s, GND, C, "stub"); };

  // ------------------------------------------------------------------ plan
  function plan(input) {
    const recs = input.nets || [input];
    if (!recs.length || !recs[0]) throw Error("No routed net to simulate.");
    const names = new Set(recs.map(r => r.net));
    const g = CH.graph({nets: recs});
    const warnings = [...g.warnings];
    if (!g.edges.some(e => e.kind === "track")) throw Error("Net " + recs[0].net + " has no routed tracks.");
    for (const p of g.unrouted) warnings.push("Pin " + p.ref + "." + p.pin + " (" + p.net + ") is not reached by the routing and is left out.");
    const padNode = new Map(g.pads.filter(p => p.nodeId !== undefined).map(p => [p.part + "/" + p.pin, p.nodeId]));
    const parts = new Map();
    for (const r of recs) for (const p of r.parts || []) if (!parts.has(p.id)) parts.set(p.id, p);
    const defsMap = input.defs instanceof Map ? input.defs : new Map((Array.isArray(input.defs) ? input.defs : []).map(d => [d.id, d]));
    const parsedInline = new Map();
    const series = [], shunts = [], endpoints = [];
    for (const p of parts.values()) {
      const pins = p.pins.filter(x => names.has(x.net) && padNode.has(p.id + "/" + x.pin));
      if (!pins.length) continue;
      const elements = elementsOf(p);
      if (elements) {
        if (!elements.length) { warnings.push(p.ref + " has no pin pairs (it reads as a bussed network; a SeriesPins parameter can name its pairs); it is left out."); continue; }
        const kind = kindOf(p), val = CH.value(p.value), warn = w => { if (!warnings.includes(w)) warnings.push(w); };
        for (const pair of elements) {
          const on = pair.filter(x => pins.includes(x)), other = pair.find(x => !on.includes(x));
          if (!on.length) continue;
          if (on.length === 2) {
            if (!(val > 0) && !(kind === "R" && val === 0)) warn(p.ref + " (" + (p.value || "no value") + ") has no usable value; it is treated as a short.");
            series.push({part: p, pins: on.map(x => x.pin), kind, value: val, a: padNode.get(p.id + "/" + on[0].pin), b: padNode.get(p.id + "/" + on[1].pin)});
          } else if (pair.rail ? other === pair[1] : CH.isRail(other.net)) {
            if (!(val > 0)) warn(p.ref + " (" + (p.value || "no value") + ") has no usable value; it is left out.");
            const v = pair.rail && Number.isFinite(pair.volts) ? pair.volts : CH.railVoltage(other.net);
            if (pair.rail && v == null && !CH.isRail(other.net) && !/VTT|VREF/i.test(other.net)) warn(other.net + " is a rail of unknown voltage; " + p.ref + " is taken to pull to the driver's supply.");
            shunts.push({part: p, pins: [on[0].pin, other.pin], kind, value: val, node: padNode.get(p.id + "/" + on[0].pin), rail: other.net, v});
          } else warnings.push(p.ref + (isPassive(p) ? "" : " (" + pair[0].pin + "-" + pair[1].pin + ")") + " connects " + on[0].net + " to " + (other.net || "nothing") + ", which is not simulated; it is left out.");
        }
        for (const x of pins) if (!elements.some(pair => pair.includes(x))) warnings.push(p.ref + "." + x.pin + " (" + x.net + ") is in no series pin pair of " + p.ref + "; it is left out.");
        continue;
      }
      for (const pin of pins) endpoints.push({part: p, ref: p.ref, pin: pin.pin, name: pin.name, net: pin.net, node: padNode.get(p.id + "/" + pin.pin), x: pin.x, y: pin.y});
    }
    endpoints.sort((a, b) => a.ref.localeCompare(b.ref, undefined, {numeric: true}) || String(a.pin).localeCompare(String(b.pin), undefined, {numeric: true}));
    if (!endpoints.length) throw Error("Net " + recs[0].net + " has no component pins to drive or receive (only passives).");
    // Models (per-part assignment takes precedence; otherwise fall back to library def.ibisModel).
    for (const e of endpoints) {
      const a = input.assign?.[e.part.id];
      e.source = "generic";
      if (a && a.model) {
        const ibis = input.library?.(a.model);
        if (!ibis) warnings.push(e.ref + ": the IBIS file " + (a.name || a.model) + " is not in the project; a generic model is used.");
        else {
          const pm = lookupPinModel(ibis, a.component, e, a.pins?.[e.pin], warnings);
          if (!pm) warnings.push(e.ref + "." + e.pin + " is not in IBIS component " + (a.component || "") + "; a generic model is used.");
          else if (pm.special) { e.special = pm.special; }
          else if (!pm.model) warnings.push(e.ref + "." + e.pin + ": model " + pm.pin.model + " is missing; a generic model is used.");
          else { e.ibis = ibis; e.model = pm.model; e.pinModel = pm; e.component = a.component; e.file = a.name || a.model; e.source = "ibis"; }
        }
      } else {
        const def = defsMap.get(e.part.def) || (e.part.ibisModel ? {ibisModel: e.part.ibisModel} : null);
        const ib = defIbisModel(def);
        if (ib) {
          let ibis = (ib.file && input.library?.(ib.file)) || (ib.model && input.library?.(ib.model)) || null;
          if (!ibis && ib.text) {
            const key = ib.text;
            if (!parsedInline.has(key)) {
              try { parsedInline.set(key, IB.parse(ib.text, ib.file || ib.component || "library.ibs")); }
              catch (err) { parsedInline.set(key, null); warnings.push(e.ref + ": library IBIS model " + (ib.file || ib.component || "") + ": " + err.message); }
            }
            ibis = parsedInline.get(key);
          }
          if (!ibis) {
            if (ib.file || ib.component || ib.model) warnings.push(e.ref + ": library IBIS file " + (ib.file || ib.model || ib.component) + " is not loaded; a generic model is used.");
          } else {
            const compName = ib.component || ibis.components[0]?.name || "";
            const mapped = ib.pinMap?.[e.pin] ?? (e.name ? ib.pinMap?.[e.name] : undefined);
            let pm = null;
            if (mapped) {
              const directMod = ibis.models.get(String(mapped).toLowerCase());
              if (directMod) {
                pm = {pin: {pin: String(e.pin), signal: e.name || "", model: directMod.name}, model: directMod, choices: null};
              } else {
                try { pm = IB.pinModel(ibis, compName, mapped); } catch {}
                if (!pm) { try { pm = IB.pinModel(ibis, compName, e.pin, {choice: mapped}); } catch (err) { warnings.push(e.ref + ": " + err.message); } }
              }
            }
            if (!pm && compName) pm = lookupPinModel(ibis, compName, e, ib.model || undefined, warnings);
            if (!pm && ib.model) {
              const directMod = ibis.models.get(ib.model.toLowerCase());
              if (directMod) pm = {pin: {pin: String(e.pin), signal: e.name || "", model: directMod.name}, model: directMod, choices: null};
            }
            if (!pm) warnings.push(e.ref + "." + e.pin + " is not in library IBIS component " + compName + "; a generic model is used.");
            else if (pm.special) { e.special = pm.special; }
            else if (!pm.model) warnings.push(e.ref + "." + e.pin + ": library IBIS model " + pm.pin.model + " is missing; a generic model is used.");
            else {
              const compObj = compName ? IB.component(ibis, compName) : null;
              e.ibis = ibis; e.model = pm.model; e.pinModel = pm; e.component = compObj?.name || ""; e.file = ib.file || e.component || ib.model; e.source = "ibis"; e.modelSource = "library";
            }
          }
        }
      }
      // Unassigned pins get a generic I/O buffer (it can drive, e.g. a connector fed from off-board).
      if (!e.model) e.model = input.diffGeneric ? IB.genericDiff(input.generic || {}) : IB.generic({...(input.generic || {}), type: "i/o"});
      e.canDrive = IB.DRIVERS.has(e.model.type);
    }
    const live = endpoints.filter(e => !e.special);
    const pickAutoDriver = list =>
      list.find(e => e.source === "ibis" && /^(output|3-state|output_ecl|3-state_ecl)(_diff)?$/i.test(e.model.type))
      || list.find(e => e.source === "ibis" && e.canDrive)
      || list.find(e => e.canDrive && /^U|^IC/i.test(e.ref))
      || list.find(e => e.canDrive);
    let driver = null;
    if (input.driver) {
      const [ref, pin] = String(input.driver).split(".");
      const byRef = live.filter(e => e.ref === ref);
      driver = pin != null ? byRef.find(e => String(e.pin) === pin) : (pickAutoDriver(byRef) || byRef[0]);
      if (!driver) throw Error("Driver " + input.driver + " is not a pin on " + [...names].join(", ") + ".");
    }
    if (!driver) driver = pickAutoDriver(live);
    if (!driver) throw Error("No pin on the net can drive it. Assign an output or I/O IBIS model, or choose the driver.");
    if (!driver.canDrive) throw Error("Pin " + driver.ref + "." + driver.pin + " cannot drive the net: its model " + driver.model.name + " is " + driver.model.type + ". Choose another driver.");
    const receivers = live.filter(e => e !== driver);
    return {nets: [...names], net: recs[0].net, graph: g, endpoints, driver, receivers, series, shunts, warnings, ideal: input.ideal || null, generic: input.generic || {}};
  }

  // Edge time (s) of the driver at a corner: 10-90 % of the pullup coefficient.
  function edgeTime(b) {
    const e = b.edges?.rise;
    if (!e) return 1e-9;
    const cross = lvl => { for (let i = 1; i < e.t.length; i++) if (e.ku[i] >= lvl) { const f = (lvl - e.ku[i - 1]) / ((e.ku[i] - e.ku[i - 1]) || 1); return e.t[i - 1] + f * (e.t[i] - e.t[i - 1]); } return e.t[e.t.length - 1]; };
    return Math.max(10e-12, cross(0.9) - cross(0.1));
  }
  function buffers(p, corner, preDrv) {
    const map = new Map();
    for (const e of p.endpoints) if (!e.special) map.set(e, e === p.driver && preDrv ? preDrv : IB.buffer(e.model, corner, {vcc: p.generic.vcc}));
    return map;
  }
  function maxEdgeLen(p, corners, tr, drvBufs) {
    let max = 0;
    for (const c of corners) {
      if (p.ideal) { max = Math.max(max, tr); continue; }
      const b = IB.buffer(p.driver.model, c, {vcc: p.generic.vcc});
      drvBufs?.set(c, b);
      const e = b.edges?.rise;
      max = Math.max(max, e ? e.t[e.t.length - 1] : tr);
    }
    return max || tr;
  }

  // ------------------------------------------------------------------ field-solver jobs
  function solveList(p, opts = {}) {
    const corners = opts.corners || ["typ"];
    let tr = Infinity;
    if (p.ideal) tr = p.ideal.rise || 1e-10;
    else for (const c of corners) tr = Math.min(tr, edgeTime(IB.buffer(p.driver.model, c, {vcc: p.generic.vcc})));
    const fGHz = Math.min(20, Math.max(0.05, 0.35 / tr / 1e9));
    p.tr = tr; p.fGHz = fGHz;
    const jobs = new Map(), missing = [];
    for (const x of CH.crossSections(p.graph)) {
      if (x.geometry) jobs.set(x.key, {key: x.key, geometry: x.geometry, layer: x.layer, width: x.width, fGHz: opts.loss === false ? undefined : Math.round(fGHz * 1000) / 1000});
      else missing.push(x.layer);
    }
    p.missing = missing;
    p.victims = [];
    if (opts.crosstalk && opts.crosstalk.enabled !== false) {
      const rec = p.graph.recs[0];
      const list = CH.coupling(rec, {maxGap: opts.crosstalk.maxGap ?? 0.5, minLength: opts.crosstalk.minLength ?? 1}).filter(v => !p.nets.includes(v.net)).slice(0, opts.crosstalk.maxVictims ?? 4);
      for (const v of list) {
        const key = CH.xsKey(v.layer, v.width, v.gap, v.profile), geom = CH.solverGeometry(p.graph.stackup, v.layer, v.width, v.gap, v.profile);
        if (!geom) continue;
        v.key = key; p.victims.push(v);
        if (!jobs.has(key)) jobs.set(key, {key, geometry: geom, coupled: true, quality: "fast"});
      }
    }
    return [...jobs.values()];
  }
  // Line parameters per mm from a field-solver result.
  function lineParams(r, loss) {
    if (!r || r.ok === false) return null;
    const z = r.z0 ?? r.z, d = r.delay; // ps/mm
    const R = loss ? 2 * z * ((r.alpha_c || 0) / NP) : 0, G = loss ? 2 * ((r.alpha_d || 0) / NP) / z : 0;
    return {z, delay: d * 1e-12, R, G};
  }
  const FALLBACK_Z = 100, FALLBACK_DELAY = 6.6e-12; // no reference plane: an estimate only

  // ------------------------------------------------------------------ circuit
  function stampLine(c, a, b, z, td, R, G, dt, tag, onSection, onLumped) {
    if (td < dt) {
      // Lumped pi section.
      const L = z * td, C = td / z;
      c.C(a, GND, C / 2, tag); c.C(b, GND, C / 2, tag);
      if (R > 0) { const m = c.node(tag + ":r"); c.R(a, m, R, tag); c.L(m, b, L, tag); } else c.L(a, b, L, tag);
      if (G > 0) { c.R(a, GND, 2 / G, tag); c.R(b, GND, 2 / G, tag); }
      if (onLumped) onLumped();
      return;
    }
    if (!(R > 0.002 * z) && !(G * z > 0.002)) { c.T(a, b, z, td, tag); if (onSection) onSection(); return; }
    const k = Math.max(1, Math.min(6, Math.ceil(R / (0.1 * z)), Math.floor(td / dt)));
    const rs = R / k, gs = G / k;
    // a -R/2- [T] -R- [T] - … -R/2- b, with the shunt conductance after each section.
    let prev = a;
    for (let i = 0; i < k; i++) {
      const x = c.node(tag + ":s" + i), y = c.node(tag + ":t" + i);
      c.R(prev, x, (i ? rs : rs / 2) || 1e-6, tag);
      c.T(x, y, z, td / k, tag); if (onSection) onSection();
      if (gs > 0) c.R(y, GND, 1 / gs, tag);
      prev = y;
    }
    c.R(prev, b, rs / 2 || 1e-6, tag);
  }
  function stampCoupledLine(c, aP, bP, aN, bN, ze, zo, te, to, R, G, dt, tag) {
    const tMin = Math.min(te, to);
    if (!(te > 0 && to > 0) || tMin < dt) {
      const lSelf = Math.max(1e-12, 0.5 * (ze * te + zo * to));
      const cGnd = Math.max(0, te / ze), cMut = Math.max(0, 0.5 * (to / zo - te / ze));
      if (cGnd > 0) { c.C(aP, GND, cGnd / 2, tag); c.C(bP, GND, cGnd / 2, tag); c.C(aN, GND, cGnd / 2, tag); c.C(bN, GND, cGnd / 2, tag); }
      if (cMut > 0) { c.C(aP, aN, cMut / 2, tag); c.C(bP, bN, cMut / 2, tag); }
      if (R > 0) {
        const mP = c.node(tag + ":rp"), mN = c.node(tag + ":rn");
        c.R(aP, mP, R, tag); c.L(mP, bP, lSelf, tag);
        c.R(aN, mN, R, tag); c.L(mN, bN, lSelf, tag);
      } else {
        c.L(aP, bP, lSelf, tag); c.L(aN, bN, lSelf, tag);
      }
      if (G > 0) { c.R(aP, GND, 2 / G, tag); c.R(bP, GND, 2 / G, tag); c.R(aN, GND, 2 / G, tag); c.R(bN, GND, 2 / G, tag); }
      return;
    }
    if (!(R > 0.002 * zo) && !(G * zo > 0.002)) { c.T2(aP, bP, aN, bN, ze, zo, te, to, tag); return; }
    const k = Math.max(1, Math.min(6, Math.ceil(R / (0.1 * zo)), Math.floor(tMin / dt)));
    const rs = R / k, gs = G / k;
    let prevP = aP, prevN = aN;
    for (let i = 0; i < k; i++) {
      const xP = c.node(tag + ":xp" + i), yP = c.node(tag + ":yp" + i);
      const xN = c.node(tag + ":xn" + i), yN = c.node(tag + ":yn" + i);
      const rIn = (i ? rs : rs / 2) || 1e-6;
      c.R(prevP, xP, rIn, tag); c.R(prevN, xN, rIn, tag);
      c.T2(xP, yP, xN, yN, ze, zo, te / k, to / k, tag);
      if (gs > 0) { c.R(yP, GND, 1 / gs, tag); c.R(yN, GND, 1 / gs, tag); }
      prevP = yP; prevN = yN;
    }
    c.R(prevP, bP, rs / 2 || 1e-6, tag);
    c.R(prevN, bN, rs / 2 || 1e-6, tag);
  }
  function attachEndpoint(c, e, padNode, p, b, o, stim, vcc) {
    let pad = padNode;
    if (e === p.driver && o.seriesR > 0) { const q = c.node("series-R:" + e.ref + "." + e.pin); c.R(q, pad, o.seriesR, "what-if series R"); pad = q; }
    if (e !== p.driver && o.parallel && o.parallel.r > 0 && (!o.parallel.ref || o.parallel.ref === e.ref)) c.V(padNode, o.parallel.r, () => o.parallel.v ?? 0, "what-if parallel R");
    const pkg = e.pinModel?.pkg || {R: 0, L: 0, C: 0}, pkgc = e.ibis && e.component && e.pinModel?.pin?.pin && o.corner !== "typ" ? (IB.pinModel(e.ibis, e.component, e.pinModel.pin.pin, {corner: o.corner, choice: e.pinModel.choice})?.pkg || pkg) : pkg;
    let die = pad;
    if (pkgc.C > 0) c.C(pad, GND, pkgc.C, "C_pkg");
    if (pkgc.R > 0 || pkgc.L > 0) {
      die = c.node(e.ref + "." + e.pin + ":die");
      if (pkgc.L > 0) { const m = pkgc.R > 0 ? c.node("pkg:" + e.ref + "." + e.pin) : die; if (pkgc.R > 0) c.R(pad, m, pkgc.R, "R_pkg"); c.L(m, die, pkgc.L, "L_pkg"); }
      else c.R(pad, die, pkgc.R, "R_pkg");
    }
    if (e !== p.driver && o.thevenin && o.thevenin.rHigh > 0 && o.thevenin.rLow > 0 && (!o.thevenin.ref || o.thevenin.ref === e.ref)) {
      c.V(padNode, o.thevenin.rHigh, () => o.thevenin.vcc ?? vcc, "what-if thevenin high");
      c.R(padNode, GND, o.thevenin.rLow, "what-if thevenin low");
    }
    if (e !== p.driver && o.acTerm && o.acTerm.r > 0 && o.acTerm.c > 0 && (!o.acTerm.ref || o.acTerm.ref === e.ref)) {
      const m = c.node("ac-term:" + e.ref + "." + e.pin);
      c.R(padNode, m, o.acTerm.r, "what-if AC R");
      c.C(m, GND, o.acTerm.c, "what-if AC C");
    }
    if (e === p.driver && p.ideal) {
      const id = p.ideal, wave = idealWaveSource(stim, id);
      c.V(pad, id.rs || 1e-3, wave, "ideal source");
      return {pad: padNode, die: pad};
    }
    if (b.ccomp > 0) c.C(die, GND, b.ccomp, "C_comp");
    // Stamp On-Die Termination (ODT) from IBIS [Rgnd]/[Rpower]/[Rac]/[Cac] when present.
    if (b.odt) {
      if (b.odt.rgnd > 0) c.R(die, GND, b.odt.rgnd, "ODT Rgnd");
      if (b.odt.rpower > 0) c.V(die, b.odt.rpower, () => b.refs.vpu, "ODT Rpower");
      if (b.odt.rac > 0 && b.odt.cac > 0) { const om = c.node("odt-ac:" + e.ref + "." + e.pin); c.R(die, om, b.odt.rac, "ODT Rac"); c.C(om, GND, b.odt.cac, "ODT Cac"); }
    }
    if (e === p.driver) c.D(die, driverDevice(b, stim), e.ref + "." + e.pin);
    else if (b.pc !== undefined) c.D(die, {i: v => b.current(v, 0, 0)}, e.ref + "." + e.pin);
    return {pad: padNode, die};
  }
  function stampSeries(c, a, b, s) {
    if (s.kind === "C" && s.value > 0) { c.C(a, b, s.value, s.part.ref); c.R(a, b, 1e9, s.part.ref); }
    else if (s.kind === "L" && s.value > 0) c.L(a, b, s.value, s.part.ref);
    else c.R(a, b, s.value > 0 ? s.value : 1e-3, s.part.ref);
  }
  function stampShunt(c, nd, s, vcc) {
    const rail = s.v ?? (/VTT|VREF/i.test(s.rail) ? vcc / 2 : vcc);
    if (s.kind === "R" && s.value > 0) c.V(nd, s.value, () => rail, s.part.ref);
    else if (s.kind === "C" && s.value > 0) c.C(nd, GND, s.value, s.part.ref);
  }
  // o: {corner, buffers, dt, stim: {edges: [{t, rise}]}, couple: victim, seriesR, parallel: {r, v}, solved, loss, refload}
  function build(p, o) {
    const S0 = S, c = new S0.Circuit(), g = p.graph;
    const node = g.nodes.map(nd => c.node("n" + nd.id + (nd.pads.length ? ":" + nd.pads[0] : "")));
    const dt = o.dt, info = {lines: [], vias: [], lumped: 0, sections: 0};
    const er = g.stackup?.er || 4.2, clear = g.recs[0].clearance ?? 0.25;
    let dist = null;
    const couple = o.couple || null;
    if (couple) dist = CH.distances(g, p.driver.node);
    const line = (a, b, z, td, R, G, tag) => stampLine(c, a, b, z, td, R, G, dt, tag, () => info.sections++, () => info.lumped++);
    for (const e of g.edges) {
      if (e.kind === "track") {
        const key = CH.xsKey(e.layer, e.width, null, e.profile), lp = lineParams(o.solved.get(key), o.loss);
        const z = lp?.z ?? FALLBACK_Z, d = lp?.delay ?? FALLBACK_DELAY, td = e.length * d;
        const tag = "L" + info.lines.length;
        info.lines.push({layer: e.layer, width: e.width, length: e.length, z, delayPs: d * 1e12 * e.length, coupled: e.coupled, fallback: !lp, tracks: [...new Set(e.segs.map(s => s.track))]});
        if (couple && e.coupled) {
          const cp = o.solved.get(couple.key);
          if (cp && cp.ok !== false && cp.zodd > 0 && cp.zeven > 0) {
            const [n1, f1] = dist[e.a] <= dist[e.b] ? [node[e.a], node[e.b]] : [node[e.b], node[e.a]];
            const vn = c.node("victim-near"), vf = c.node("victim-far");
            const te = e.length * Math.sqrt(cp.eeffEven) / C0 * 1e-9, to = e.length * Math.sqrt(cp.eeffOdd) / C0 * 1e-9;
            const zt = o.victimTermination > 0 ? o.victimTermination : Math.sqrt(cp.zodd * cp.zeven);
            if (Math.min(te, to) >= dt) {
              c.T2(n1, f1, vn, vf, cp.zeven, cp.zodd, te, to, tag);
              c.R(vn, GND, zt, "victim near"); c.R(vf, GND, zt, "victim far");
              info.victim = {near: vn, far: vf, zt, ze: cp.zeven, zo: cp.zodd, te, to, length: e.length};
              continue;
            }
            info.victimTooShort = true;
          }
        }
        line(node[e.a], node[e.b], z, td, lp ? lp.R * e.length : 0, lp ? lp.G * e.length : 0, tag);
      } else if (e.kind === "via" || e.kind === "stub") {
        const {L, C} = viaLC(e, er, clear);
        if (e.kind === "via") stampVia(c, node[e.a], node[e.b], L, C);
        else stampStub(c, node[e.a], L, C);
        info.vias.push({id: e.via.id, kind: e.kind, from: e.from, to: e.to, side: e.side, length: e.length, L, C});
      }
    }
    for (const s of p.series) stampSeries(c, node[s.a], node[s.b], s);
    const db = o.buffers.get(p.driver), vcc = db?.vcc ?? p.generic.vcc ?? 3.3;
    for (const s of p.shunts) stampShunt(c, node[s.node], s, vcc);
    // Endpoints: package, die, buffer.
    const probes = new Map();
    for (const e of p.endpoints) {
      if (e.special) continue;
      probes.set(e, attachEndpoint(c, e, node[e.node], p, o.buffers.get(e), o, o.stim, vcc));
    }
    return {c, probes, info};
  }
  function activeEdgeIndex(edges, t) {
    const n = edges.length;
    if (!n || t < edges[0].t) return -1;
    if (t >= edges[n - 1].t) return n - 1;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (edges[mid].t <= t) lo = mid; else hi = mid - 1; }
    return lo;
  }
  function edgeFinder(edges) {
    const n = edges.length;
    let last = 0;
    return t => {
      if (!n || t < edges[0].t) return -1;
      if (last >= 0 && last < n && edges[last].t <= t && (last + 1 === n || t < edges[last + 1].t)) return last;
      if (last + 1 < n && edges[last + 1].t <= t && (last + 2 === n || t < edges[last + 2].t)) return ++last;
      return (last = activeEdgeIndex(edges, t));
    };
  }
  function idealWaveSource(stim, id) {
    if (stim.static) return () => (stim.static === "high" ? id.v1 : id.v0);
    const edges = stim.edges || [], find = edgeFinder(edges), rise = id.rise || 1e-10;
    const init = edges[0]?.rise === false ? id.v1 : id.v0;
    return t => {
      const idx = find(t);
      if (idx < 0) return init;
      const e = edges[idx], f = Math.min(1, (t - e.t) / rise);
      return e.rise ? id.v0 + (id.v1 - id.v0) * f : id.v1 + (id.v0 - id.v1) * f;
    };
  }
  // The driver as a time-varying device. stim.edges: [{t, rise}] (or a static state {static: "high"|"low"}).
  function driverDevice(b, stim) {
    const tab = (e, tau) => {
      const t = e.t, n = t.length;
      if (tau <= t[0]) return [e.ku[0], e.kd[0]];
      if (tau >= t[n - 1]) return [e.ku[n - 1], e.kd[n - 1]];
      let lo = 0, hi = n - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] > tau) hi = m; else lo = m; }
      const f = (tau - t[lo]) / (t[hi] - t[lo]);
      return [e.ku[lo] + (e.ku[hi] - e.ku[lo]) * f, e.kd[lo] + (e.kd[hi] - e.kd[lo]) * f];
    };
    const edges = stim.edges || [], find = edgeFinder(edges);
    const init = edges[0]?.rise === false ? [1, 0] : [0, 1];
    const K = t => {
      if (stim.static) return stim.static === "high" ? [1, 0] : [0, 1];
      const idx = find(t);
      if (idx < 0) return init;
      const e = edges[idx];
      return tab(e.rise ? b.edges.rise : b.edges.fall, t - e.t);
    };
    return {i: (v, t) => { const [ku, kd] = K(t); return b.current(v, ku, kd); }};
  }

  // ------------------------------------------------------------------ stimulus and timing
  // Maximal-length LFSR bit sequence (order 7: x^7 + x^6 + 1, order 9: x^9 + x^5 + 1).
  function prbsBits(order = 7, count) {
    const n = order === 9 ? 9 : 7, tap = n === 9 ? 5 : 6;
    const maxLen = (1 << n) - 1, len = Math.max(8, Math.min(511, count || (n === 9 ? 127 : 63)));
    let reg = (1 << n) - 1;
    const bits = [];
    for (let i = 0; i < len; i++) {
      bits.push(reg & 1);
      const fb = ((reg >> (n - 1)) ^ (reg >> (tap - 1))) & 1;
      reg = ((reg << 1) | fb) & maxLen;
    }
    return bits;
  }
  function bitsToEdges(bits, start, ui) {
    const edges = [];
    let prev = bits[0] ? 1 : 0;
    for (let i = 1; i < bits.length; i++) {
      const b = bits[i] ? 1 : 0;
      if (b !== prev) { edges.push({t: start + i * ui, rise: b === 1}); prev = b; }
    }
    if (!edges.length) edges.push({t: start, rise: true});
    return edges;
  }
  function invertStim(stim, skew = 0) {
    if (stim.static) return {static: stim.static === "high" ? "low" : "high", edges: []};
    return {...stim, edges: stim.edges.map(e => ({t: Math.max(0, e.t + skew), rise: !e.rise}))};
  }
  function stimulus(o, tr, span) {
    const s = o.stimulus || {}, start = s.delay ?? 0.2e-9, type = s.type || "rise";
    if (type === "fall") return {type, edges: [{t: start, rise: false}]};
    if (type === "pulse") { const w = s.width ?? Math.max(4 * tr, span / 2); return {type, edges: [{t: start, rise: true}, {t: start + w, rise: false}], width: w}; }
    if (type === "clock") {
      const period = 1 / (s.freq || 100e6), edges = [];
      for (let k = 0, t = start; k < 400 && t < span; k++, t += period / 2) edges.push({t, rise: k % 2 === 0});
      return {type, edges, period, ui: period / 2};
    }
    if (type === "prbs7" || type === "prbs9" || type === "pattern") {
      const ui = s.ui > 0 ? s.ui : s.bitRate > 0 ? 1 / s.bitRate : 1 / (2 * (s.freq || 250e6));
      const bits = type === "pattern"
        ? String(s.bits || "1011001010").replace(/[^01]/g, "").split("").map(Number)
        : prbsBits(type === "prbs9" ? 9 : 7, s.bitCount || (type === "prbs9" ? 95 : 63));
      const edges = bitsToEdges(bits.length >= 2 ? bits : [0, 1, 0, 1], start, ui);
      return {type, edges, ui, period: 2 * ui, bits, bitCount: bits.length, start};
    }
    return {type: "rise", edges: [{t: start, rise: true}]};
  }

  function planFlightTime(p, solved) {
    let flight = 0, totalLen = 0;
    for (const e of p.graph.edges) if (e.kind === "track") {
      const lp = lineParams(solved.get(CH.xsKey(e.layer, e.width, null, e.profile)), false);
      flight += e.length * (lp?.delay ?? FALLBACK_DELAY);
      totalLen += e.length;
    }
    return {flight, totalLen};
  }
  function computeTiming(flight, tr, edgeLen, opts, maxDefault = 100e-9) {
    let tstop = opts.tstop || Math.min(maxDefault, Math.max(3e-9, 0.2e-9 + edgeLen + 12 * flight + 2e-9));
    const stim = stimulus(opts, tr, tstop);
    if (stim.type === "pulse" && !opts.tstop) tstop = Math.min(200e-9, stim.edges[1].t + edgeLen + 12 * flight + 2e-9);
    if (stim.type === "clock" && !opts.tstop) tstop = Math.min(200e-9, 0.2e-9 + 3 * stim.period);
    if ((stim.type === "prbs7" || stim.type === "prbs9" || stim.type === "pattern") && !opts.tstop) {
      tstop = Math.min(500e-9, (stim.start || 0.2e-9) + (stim.bitCount + 2) * stim.ui + 4 * flight);
    }
    if (stim.type === "clock") stim.edges = stim.edges.filter(e => e.t < tstop);
    return {tstop, stim};
  }

  // ------------------------------------------------------------------ run
  function* run(p, solved, opts = {}) {
    const corners = (opts.corners || ["typ"]).filter(c => CORNERS.includes(c));
    const loss = opts.loss !== false, limits = {...DEFAULT_LIMITS, ...(opts.limits || {})};
    const started = Date.now();
    const warnings = [...p.warnings];
    if (p.tr === undefined) solveList(p, opts);
    if (p.missing?.length) warnings.push("No reference plane next to " + [...new Set(p.missing)].join(", ") + ": " + FALLBACK_Z + " Ω and " + FALLBACK_DELAY * 1e12 + " ps/mm are assumed there.");
    for (const [k, r] of solved) if (r && r.ok === false) warnings.push("The field solver failed for " + k + ": " + (r.error || "no result") + ".");
    // Time step: a fraction of the fastest edge; the stop time covers the round trips.
    const tr = p.tr || 1e-9;
    let dt = opts.dt || Math.min(20e-12, Math.max(0.25e-12, tr / 30));
    for (const v of p.victims || []) {
      const cp = solved.get(v.key);
      if (cp?.eeffOdd) { const t = Math.min(v.longest, v.length) * Math.sqrt(Math.min(cp.eeffOdd, cp.eeffEven)) / C0 * 1e-9; if (t > 0 && t < dt && t > 0.25e-12) dt = t; }
    }
    const {flight} = planFlightTime(p, solved);
    const drvBufs = new Map(), edgeLen = maxEdgeLen(p, corners, tr, drvBufs);
    const {tstop, stim} = computeTiming(flight, tr, edgeLen, opts, 100e-9);
    const out = {net: p.net, nets: p.nets, corners, dt, tstop, tr, fGHz: p.fGHz, stimulus: {type: stim.type, edges: stim.edges.map(e => ({t: e.t, rise: e.rise})), period: stim.period},
      driver: describe(p.driver), receivers: p.receivers.map(describe), waves: [], metrics: [], crosstalk: [], violations: [], warnings, channel: null, stats: {corners: {}}};
    const probeList = [p.driver, ...p.receivers];
    for (let ci = 0; ci < corners.length; ci++) {
      const corner = corners[ci], bufs = buffers(p, corner, drvBufs.get(corner));
      for (const b of bufs.values()) for (const w of b.warnings) if (!warnings.includes(w)) warnings.push(w);
      const B = build(p, {corner, buffers: bufs, dt, stim, solved, loss, seriesR: opts.seriesR, parallel: opts.parallel, thevenin: opts.thevenin, acTerm: opts.acTerm});
      if (!out.channel) out.channel = {lines: B.info.lines, vias: B.info.vias, lumped: B.info.lumped, sections: B.info.sections,
        series: p.series.map(s => ({ref: s.part.ref, ...elementPins(s), kind: s.kind, value: s.value})), shunts: p.shunts.map(s => ({ref: s.part.ref, ...elementPins(s), kind: s.kind, value: s.value, rail: s.rail}))};
      const nodes = probeList.map(e => B.probes.get(e)?.pad ?? -1);
      const gen = S.run(B.c, {dt, tstop, probes: nodes, chunk: 1500});
      let r;
      for (;;) { const x = gen.next(); if (x.done) { r = x.value; break; } yield {stage: "simulate " + corner, progress: (ci + x.value.progress) / (corners.length + 1)}; }
      out.stats.corners[corner] = r.stats;
      if (!out.t) out.t = r.t;
      probeList.forEach((e, j) => out.waves.push({corner, probe: e.ref + "." + e.pin, role: e === p.driver ? "driver" : "receiver", v: r.v[j]}));
      // Settled levels: DC with the driver held low and held high.
      const levels = {};
      for (const st of ["low", "high"]) {
        const D = build(p, {corner, buffers: bufs, dt, stim: {static: st, edges: []}, solved, loss, seriesR: opts.seriesR, parallel: opts.parallel, thevenin: opts.thevenin, acTerm: opts.acTerm});
        const v = S.dc(D.c);
        levels[st] = probeList.map(e => v[D.probes.get(e).pad]);
      }
      // Timing reference: the driver into its IBIS reference load (Rref, Cref, Vref) at Vmeas.
      const db = bufs.get(p.driver);
      let tref = null;
      if (!p.ideal) {
        tref = opts._trefCache?.get(corner);
        if (!tref) { tref = referenceTimes(db, stim, dt); opts._trefCache?.set(corner, tref); }
      }
      if (tref && (tref.rise == null || tref.fall == null)) { const w = "The driver's reference load (Rref, Cref, Vref) never reaches Vmeas at " + corner + "; flight times there are measured from the start of the edge."; if (!warnings.includes(w)) warnings.push(w); }
      probeList.forEach((e, j) => {
        const bt = bufs.get(e) || db, id = p.ideal;
        // An ideal source has no IBIS thresholds: 30/70 % of the source swing, Vmeas at mid-swing of each probe.
        const th = id ? {vinl: opts.vinl ?? id.v0 + 0.3 * (id.v1 - id.v0), vinh: opts.vinh ?? id.v0 + 0.7 * (id.v1 - id.v0), vmeas: (levels.low[0] + levels.high[0]) / 2}
          : {vinl: opts.vinl ?? bt?.thresholds.vinl, vinh: opts.vinh ?? bt?.thresholds.vinh, vmeas: db?.thresholds.vmeas ?? 1.65};
        stim.edges.forEach((ed, k) => {
          if ((stim.type === "clock" || stim.type === "prbs7" || stim.type === "prbs9" || stim.type === "pattern") && k > 3) return;
          const t1 = stim.edges[k + 1]?.t ?? tstop;
          const m = S.measure(r.t, r.v[j], {edge: ed.rise ? "rise" : "fall", t0: ed.t, t1, vlow: levels.low[j], vhigh: levels.high[j], vinl: th.vinl, vinh: th.vinh, vmeas: th.vmeas,
            tref: tref && (ed.rise ? tref.rise : tref.fall) != null ? ed.t + (ed.rise ? tref.rise : tref.fall) : undefined, settle: opts.settleBand ?? 0.05});
          const vm = id ? k => (levels.low[k] + levels.high[k]) / 2 : () => th.vmeas;
          const drvMeas = j === 0 ? null : S.crossings(r.t, r.v[0], vm(0), ed.rise ? 1 : -1, ed.t)[0];
          const rxMeas = S.crossings(r.t, r.v[j], vm(j), ed.rise ? 1 : -1, ed.t)[0];
          out.metrics.push({corner, probe: e.ref + "." + e.pin, ref: e.ref, partId: e.part.id, role: j === 0 ? "driver" : "receiver", edge: m.edge, edgeIndex: k, ...m,
            vinl: th.vinl, vinh: th.vinh, vmeas: th.vmeas, delay: drvMeas != null && rxMeas != null ? rxMeas - drvMeas : null, x: e.x, y: e.y});
        });
      });
    }
    // Crosstalk on the fastest corner.
    if (p.victims?.length && !opts.noCrosstalk) {
      const corner = corners.includes("max") ? "max" : corners[0], bufs = buffers(p, corner);
      const stimX = {type: "rise", edges: [{t: 0.2e-9, rise: true}]};
      let k = 0;
      for (const v of p.victims) {
        const cp = solved.get(v.key);
        if (!cp || cp.ok === false) continue;
        const seg = p.graph.recs[0].tracks.find(t => t.id === v.track), pts = seg?.points;
        const segLen = pts ? Math.hypot(pts[v.seg + 1][0] - pts[v.seg][0], pts[v.seg + 1][1] - pts[v.seg][1]) : v.longest;
        const want = Math.min(v.length, segLen), from = Math.max(0, Math.min(v.from, segLen - want));
        const pg = {...p, graph: CH.graph({nets: p.graph.recs}, {couple: {track: v.track, seg: v.seg, from, to: from + want}})};
        const pads = new Map(pg.graph.pads.filter(x => x.nodeId !== undefined).map(x => [x.part + "/" + x.pin, x.nodeId]));
        pg.endpoints = p.endpoints.map(e => ({...e, node: pads.get(e.part.id + "/" + e.pin)}));
        const remap = e => pg.endpoints[p.endpoints.indexOf(e)];
        pg.driver = remap(p.driver); pg.receivers = p.receivers.map(remap);
        pg.series = p.series.map(s => ({...s, a: pads.get(s.part.id + "/" + s.pins[0]), b: pads.get(s.part.id + "/" + s.pins[1])}));
        pg.shunts = p.shunts.map(s => ({...s, node: pads.get(s.part.id + "/" + s.pins[0])}));
        const bmap = new Map(); for (const [e, b] of bufs) bmap.set(remap(e), b);
        const B = build(pg, {corner, buffers: bmap, dt, stim: p.ideal ? opts.xstim || stimX : stimX, solved, loss, couple: v, victimTermination: opts.crosstalk?.termination});
        if (!B.info.victim) { warnings.push("The coupled run with " + v.net + " is too short to simulate with this time step."); continue; }
        const r = S.simulate(B.c, {dt, tstop, probes: [B.info.victim.near, B.info.victim.far, B.probes.get(pg.driver).pad]});
        const next = S.peak(r.t, r.v[0]), fext = S.peak(r.t, r.v[1]);
        const swing = Math.abs((r.v[2][r.v[2].length - 1]) - r.v[2][0]) || 1;
        // Closed-form screening values for comparison (weak coupling, matched victim).
        const ze = cp.zeven, zo = cp.zodd, kb = (ze - zo) / (2 * (ze + zo));
        const dTd = Math.abs(Math.sqrt(cp.eeffOdd) - Math.sqrt(cp.eeffEven)) * B.info.victim.length / C0 * 1e-9;
        out.crosstalk.push({victim: v.net, layer: v.layer, length: v.length, simulatedLength: B.info.victim.length, gap: v.gap, runs: v.runs.length, zeven: ze, zodd: zo,
          next: next.v, tNext: next.t, fext: fext.v, tFext: fext.t, nextPct: 100 * Math.abs(next.v) / swing, fextPct: 100 * Math.abs(fext.v) / swing, kb, dTdPs: dTd * 1e12, corner, termination: B.info.victim.zt});
        yield {stage: "crosstalk", progress: (corners.length + (++k) / p.victims.length) / (corners.length + 1)};
      }
    }
    // Violations.
    for (const m of out.metrics) {
      if (m.role !== "receiver") continue;
      const at = m.probe + " (" + m.corner + ", " + m.edge + ")";
      const row = (cls, text) => out.violations.push({class: cls, text: "Net " + p.net + ": " + text + " at " + at + ".", probe: m.probe, partId: m.partId, point: m.x != null ? [m.x, m.y] : null, corner: m.corner});
      if (m.overshootPct > limits.overshootPct) row("Warning", "overshoot " + fmt(m.overshoot, "V") + " (" + m.overshootPct.toFixed(1) + " % of the swing)");
      if (m.swing && 100 * m.undershoot / Math.abs(m.swing) > limits.undershootPct) row("Warning", "undershoot " + fmt(m.undershoot, "V"));
      if (!m.reachesVinh) row("Error", "the signal does not cross " + (m.edge === "rise" ? "Vinh " + fmt(m.vinh, "V") : "Vinl " + fmt(m.vinl, "V")));
      else if (m.ringback != null && m.ringback < limits.ringbackV) row("Error", "ringback re-enters the threshold region by " + fmt(-m.ringback, "V"));
      if (!m.monotonic) row("Warning", "the edge is not monotonic between Vinl and Vinh");
      if (limits.settleNs != null && (m.settle == null || m.settle > limits.settleNs * 1e-9)) row("Warning", m.settle == null ? "the signal does not settle" : "settling takes " + fmt(m.settle, "s"));
    }
    for (const x of out.crosstalk) if (Math.max(x.nextPct, x.fextPct) > limits.crosstalkPct)
      out.violations.push({class: "Warning", text: "Net " + p.net + " couples into " + x.victim + ": NEXT " + fmt(x.next, "V") + ", FEXT " + fmt(x.fext, "V") + " (" + Math.max(x.nextPct, x.fextPct).toFixed(1) + " % of the swing).", probe: x.victim, partId: null, point: null});
    out.stats.ms = Date.now() - started;
    return out;
  }
  function describe(e) {
    return {ref: e.ref, pin: e.pin, name: e.name, partId: e.part.id, model: e.model?.name, type: e.model?.type, source: e.source, component: e.component || null, file: e.file || null, x: e.x, y: e.y};
  }
  // Times from each edge's start to Vmeas into the reference load (or 50 Ω to the mid rail).
  function referenceTimes(b, stim, dt) {
    if (!b?.edges) return null;
    const out = {};
    for (const rise of [true, false]) {
      const c = new S.Circuit(), d = c.node("die");
      if (b.ccomp > 0) c.C(d, GND, b.ccomp);
      const vref = b.thresholds.vref ?? (b.vcc + b.vgnd) / 2, rref = b.thresholds.rref > 0 ? b.thresholds.rref : 50;
      c.V(d, rref, () => vref);
      if (b.thresholds.cref > 0) c.C(d, GND, b.thresholds.cref);
      c.D(d, driverDevice(b, {edges: [{t: 0, rise}]}));
      const e = rise ? b.edges.rise : b.edges.fall, span = (e.t[e.t.length - 1] || 1e-9) * 1.5 + 1e-9;
      const r = S.simulate(c, {dt: Math.min(dt, span / 400), tstop: span, probes: [d]});
      out[rise ? "rise" : "fall"] = S.crossings(r.t, r.v[0], b.thresholds.vmeas, rise ? 1 : -1)[0] ?? null;
    }
    return out;
  }
  const fmt = (x, u) => {
    if (x == null || !Number.isFinite(x)) return "—";
    const a = Math.abs(x);
    const [k, pfx] = a === 0 ? [1, ""] : a >= 1 ? [1, ""] : a >= 1e-3 ? [1e3, "m"] : a >= 1e-6 ? [1e6, "µ"] : a >= 1e-9 ? [1e9, "n"] : [1e12, "p"];
    return String(Number((x * k).toPrecision(3))) + " " + pfx + u;
  };

  function simulate(p, solved, opts) { return drain(run(p, solved, opts)); }

  // ------------------------------------------------------------------ termination sweeps
  // Score: the worst of overshoot, undershoot and ringback (as % of the swing) over the receivers,
  // with a large penalty when a receiver misses a threshold or the edge is not monotonic.
  function score(res) {
    let worst = 0, bad = false;
    for (const m of res.metrics) {
      if (m.role !== "receiver") continue;
      const sw = Math.abs(m.swing) || 1;
      worst = Math.max(worst, m.overshootPct, 100 * m.undershoot / sw);
      if (!m.reachesVinh || (m.ringback != null && m.ringback < 0)) bad = true;
      if (!m.monotonic) worst += 10;
    }
    return bad ? 1000 + worst : worst;
  }
  function summarizeRxMetrics(res) {
    const rx = res.metrics.filter(m => m.role === "receiver" && m.edgeIndex === 0);
    const worst = (f, d = 0) => rx.reduce((a, m) => Math.max(a, f(m) ?? d), -Infinity);
    return {
      overshootPct: worst(m => m.overshootPct),
      undershootPct: worst(m => (m.swing ? 100 * m.undershoot / Math.abs(m.swing) : 0)),
      ringback: rx.reduce((a, m) => Math.min(a, m.ringback ?? Infinity), Infinity),
      delay: worst(m => m.delay, 0),
      settle: worst(m => m.settle ?? Infinity, 0),
      monotonic: rx.every(m => m.monotonic),
      reaches: rx.every(m => m.reachesVinh),
      swing: rx.reduce((a, m) => Math.min(a, Math.abs(m.swing)), Infinity)
    };
  }
  function* sweep(p, solved, opts = {}) {
    const kind = opts.kind || "series";
    const values = opts.values || (kind === "series" ? [0, 5, 10, 15, 20, 22, 27, 33, 39, 47, 56, 68, 82, 100] : [0, 330, 220, 150, 100, 75, 68, 50, 39]);
    const base = {...opts.sim, corners: ["typ"], noCrosstalk: true, _trefCache: new Map()};
    const rows = [];
    let k = 0;
    for (const v of values) {
      const o = kind === "series" ? {...base, seriesR: v} : {...base, parallel: v > 0 ? {r: v, v: opts.vterm ?? 0} : null};
      const res = simulate(p, solved, o);
      rows.push({value: v, score: score(res), ...summarizeRxMetrics(res)});
      yield {stage: "sweep", progress: ++k / values.length};
    }
    // Best: lowest score; among values within 1 percentage point of it, the fastest settling.
    const ok = rows.filter(r => r.score < 1000), pool = ok.length ? ok : rows, min = Math.min(...pool.map(r => r.score));
    const near = pool.filter(r => r.score <= min + 1);
    const best = near.reduce((a, b) => (b.settle < a.settle ? b : a), near[0]);
    // Rule of thumb for the series value: the first line's Z0 less the driver's output resistance.
    let theory = null;
    if (kind === "series") {
      const first = res0Line(p, solved), rout = outputResistance(p);
      if (first && rout != null) theory = Math.max(0, first - rout);
    }
    return {kind, rows, best: best?.value ?? null, theory, vterm: opts.vterm ?? 0};
  }
  function res0Line(p, solved) {
    const d = CH.distances(p.graph, p.driver.node);
    let best = null, bd = Infinity;
    for (const e of p.graph.edges) if (e.kind === "track") { const m = Math.min(d[e.a], d[e.b]); if (m < bd) { bd = m; best = e; } }
    return best ? lineParams(solved.get(CH.xsKey(best.layer, best.width, null, best.profile)), false)?.z ?? null : null;
  }
  // Average of the pullup and pulldown small-signal resistance near the rails.
  function outputResistance(p) {
    if (p.ideal) return p.ideal.rs || 0;
    const b = IB.buffer(p.driver.model, "typ", {vcc: p.generic.vcc});
    const rs = [];
    const pd = b.pd.f(0.2 * (b.vcc - b.vgnd)), pu = b.pu.f(0.2 * (b.vcc - b.vgnd));
    if (pd[1] > 0) rs.push(1 / pd[1]); if (pu[1] < 0) rs.push(-1 / pu[1]); else if (pu[1] > 0) rs.push(1 / pu[1]);
    return rs.length ? rs.reduce((a, x) => a + x, 0) / rs.length : null;
  }
  // JSON-safe result for the programmatic command, MCP and tests. o.waves adds the full waveforms.
  function summary(r, o = {}) {
    const full = !!o.waves;
    const round = x => (x == null || !Number.isFinite(x) ? x : Number(x.toPrecision(5)));
    const metrics = r.metrics.map(m => ({corner: m.corner, probe: m.probe, role: m.role, edge: m.edge, vlow: round(m.vlow), vhigh: round(m.vhigh), max: round(m.max), min: round(m.min),
      overshoot: round(m.overshoot), overshootPct: round(m.overshootPct), undershoot: round(m.undershoot), ringback: round(m.ringback), settle: round(m.settle),
      tVinl: round(m.tVinl), tVinh: round(m.tVinh), delay: round(m.delay), monotonic: m.monotonic, reachesVinh: m.reachesVinh, vinl: round(m.vinl), vinh: round(m.vinh)}));
    const out = {net: r.net, nets: r.nets, driver: r.driver, receivers: r.receivers, corners: r.corners, stimulus: r.stimulus.type, dt: r.dt, tstop: r.tstop, edgeTime: r.tr, kneeGHz: r.fGHz,
      metrics, crosstalk: r.crosstalk.map(x => ({victim: x.victim, layer: x.layer, length: round(x.length), gap: round(x.gap), next: round(x.next), fext: round(x.fext), nextPct: round(x.nextPct), fextPct: round(x.fextPct), zeven: round(x.zeven), zodd: round(x.zodd)})),
      violations: r.violations.map(v => ({class: v.class, text: v.text})), warnings: r.warnings,
      channel: {lines: r.channel.lines.map(l => ({layer: l.layer, width: l.width, length: round(l.length), z0: round(l.z), delayPs: round(l.delayPs), fallback: l.fallback || undefined})),
        vias: r.channel.vias.map(v => ({id: v.id, kind: v.kind, length: round(v.length), L: round(v.L), C: round(v.C)})), series: r.channel.series, shunts: r.channel.shunts},
      stats: {ms: r.stats.ms, totalMs: r.stats.totalMs, fieldSolves: r.stats.fieldSolves, freshSolves: r.stats.freshSolves, nodes: r.stats.corners[r.corners[0]]?.nodes, steps: r.stats.corners[r.corners[0]]?.steps}};
    if (full) out.waves = {t: Array.from(r.t), series: r.waves.map(w => ({corner: w.corner, probe: w.probe, role: w.role, v: Array.from(w.v)}))};
    return out;
  }
  function drain(g) { for (;;) { const r = g.next(); if (r.done) return r.value; } }

  // ------------------------------------------------------------------ eye diagram analysis
  // Fold waveform (t, v) over 2 UI and measure eye height, eye width (s & UI), crossing %, jitter & mask margin.
  function analyzeEye(t, v, opts = {}) {
    if (!t?.length || !v?.length) throw Error("Eye analysis needs waveform samples.");
    const ui = opts.ui > 0 ? opts.ui : opts.bitRate > 0 ? 1 / opts.bitRate : 2e-9;
    const tStart = opts.tStart ?? (t[0] + Math.min((t[t.length - 1] - t[0]) * 0.15, 2 * ui));
    // Estimate rail levels & mid-threshold from samples after tStart.
    let vMin = Infinity, vMax = -Infinity;
    for (let i = 0; i < t.length; i++) if (t[i] >= tStart) { if (v[i] < vMin) vMin = v[i]; if (v[i] > vMax) vMax = v[i]; }
    if (!Number.isFinite(vMin) || !(vMax > vMin + 1e-6)) return {ui, ok: false, eyeHeight: 0, eyeWidth: 0, eyeWidthUI: 0, crossingPct: 50, jitterPP: 0, jitterUI: 0, traces: {x: [], y: []}};
    const vRef = opts.vRef ?? (vMin + vMax) / 2;
    const allCross = S.crossings(t, v, vRef, 0, tStart);
    // Find circular mean crossing phase mod UI so the eye opening sits cleanly at 0.5 UI & 1.5 UI.
    let sinSum = 0, cosSum = 0;
    for (const tc of allCross) { const ph = ((tc - tStart) % ui) / ui * 2 * Math.PI; sinSum += Math.sin(ph); cosSum += Math.cos(ph); }
    const meanAng = allCross.length ? (Math.atan2(sinSum, cosSum) + 2 * Math.PI) % (2 * Math.PI) : 0;
    const tCrossMod = (meanAng / (2 * Math.PI)) * ui;
    // Crossing phase deviations relative to tCrossMod (signed in [-ui/2, +ui/2]).
    let minOff = Infinity, maxOff = -Infinity;
    for (const tc of allCross) {
      let off = ((tc - tStart) % ui) - tCrossMod;
      if (off > ui / 2) off -= ui;
      if (off < -ui / 2) off += ui;
      if (off < minOff) minOff = off;
      if (off > maxOff) maxOff = off;
    }
    const jitterPP = allCross.length >= 2 ? maxOff - minOff : 0;
    const jitterUI = jitterPP / ui;
    // Eye width: UI minus worst crossing spread (also verified against horizontal slice at vRef).
    const eyeWidth = Math.max(0, ui - jitterPP);
    const eyeWidthUI = eyeWidth / ui;
    // Sample every UI at the eye centre (tCrossMod + 0.5 * ui) to measure eye height and rail levels.
    let minHigh = Infinity, maxLow = -Infinity, sumHigh = 0, sumLow = 0, nHigh = 0, nLow = 0;
    const span = t[t.length - 1];
    for (let ts = tStart + tCrossMod + 0.5 * ui; ts <= span - 0.1 * ui; ts += ui) {
      const val = S.at(t, v, ts);
      if (val >= vRef) { if (val < minHigh) minHigh = val; sumHigh += val; nHigh++; }
      else { if (val > maxLow) maxLow = val; sumLow += val; nLow++; }
    }
    if (!nHigh) minHigh = vMax;
    if (!nLow) maxLow = vMin;
    const meanHigh = nHigh ? sumHigh / nHigh : vMax;
    const meanLow = nLow ? sumLow / nLow : vMin;
    const validEye = allCross.length >= 2 && nHigh > 0 && nLow > 0;
    const eyeHeight = validEye ? Math.max(0, minHigh - maxLow) : 0;
    const finalEyeWidth = validEye ? eyeWidth : 0;
    const finalEyeWidthUI = finalEyeWidth / ui;
    // Estimate crossing percentage: mean voltage at crossing instants relative to [meanLow, meanHigh].
    let crossVSum = 0, crossVCnt = 0;
    let tc0 = tStart + tCrossMod;
    while (tc0 <= span) {
      const val = S.at(t, v, tc0);
      if (Math.abs(val - vRef) < 0.35 * (vMax - vMin)) { crossVSum += val; crossVCnt++; }
      tc0 += ui;
    }
    const crossV = crossVCnt ? crossVSum / crossVCnt : vRef;
    const crossingPct = validEye && meanHigh > meanLow + 1e-6 ? Math.max(0, Math.min(100, 100 * (crossV - meanLow) / (meanHigh - meanLow))) : 50;
    // Optional mask check (diamond/rectangle centred on the eye).
    const vMask = opts.vMask ?? null, tMaskUI = opts.tMaskUI ?? null;
    const maskMarginV = vMask != null ? eyeHeight - vMask : null;
    const maskMarginT = tMaskUI != null ? finalEyeWidthUI - tMaskUI : null;
    const maskPass = validEye && (vMask == null || eyeHeight >= vMask) && (tMaskUI == null || finalEyeWidthUI >= tMaskUI);
    // Build compact folded 2-UI trace arrays (null-separated) shifted so crossings align at 0.5 UI & 1.5 UI.
    const period = 2 * ui, shift = tStart + tCrossMod - 0.5 * ui;
    const tx = [], ty = [];
    let prevX = -1, added = 0;
    const step = Math.max(1, Math.ceil(t.length / (opts.maxPoints || 4000)));
    for (let i = 0; i < t.length; i += step) {
      if (t[i] < tStart) continue;
      const x = (((t[i] - shift) % period) + period) % period;
      if (prevX >= 0 && x < prevX) { tx.push(null); ty.push(null); }
      tx.push(x * 1e9); ty.push(v[i]);
      prevX = x; added++;
    }
    return {ok: validEye && eyeHeight > 0 && finalEyeWidth > 0, ui, bitRate: 1 / ui, vRef, vMin, vMax, meanHigh, meanLow, minHigh, maxLow,
      eyeHeight, eyeWidth: finalEyeWidth, eyeWidthUI: finalEyeWidthUI, crossingPct, jitterPP, jitterUI, samples: nHigh + nLow,
      maskPass, ...(maskMarginV != null ? {maskMarginV} : {}), ...(maskMarginT != null ? {maskMarginT} : {}),
      traces: {x: tx, y: ty, count: added}};
  }

  // ------------------------------------------------------------------ differential IBIS & pair co-simulation
  function diffLineParams(pd, solved, loss) {
    const cp = pd.coupledKey ? solved.get(pd.coupledKey) : null;
    const fsSE = solved.get(CH.xsKey(pd.diff.layer, pd.diff.width, null, pd.diff.profile));
    const zP0 = lineParams(fsSE, loss);
    const zSE = zP0?.z ?? 50, dSE = zP0?.delay ?? FALLBACK_DELAY;
    const coupled = pd.diff.coupledLength > 0;
    const ze = cp?.zeven > 0 ? cp.zeven : zSE * (coupled ? 1.1 : 1);
    const zo = cp?.zodd > 0 ? cp.zodd : zSE * (coupled ? 0.9 : 1);
    const dE = cp?.eeffEven > 0 ? Math.sqrt(cp.eeffEven) / C0 * 1e-9 : dSE;
    const dO = cp?.eeffOdd > 0 ? Math.sqrt(cp.eeffOdd) / C0 * 1e-9 : dSE;
    const ac0 = (cp?.alpha_c ?? fsSE?.alpha_c ?? 0) / NP;
    const ad0 = (cp?.alpha_d ?? fsSE?.alpha_d ?? 0) / NP;
    const rPerMm = loss ? (cp?.alpha_c != null ? 2 * zo * (cp.alpha_c / NP) : (zP0?.R ?? 0)) : 0;
    const gPerMm = loss ? (cp?.alpha_d != null ? 2 * (cp.alpha_d / NP) / zo : (zP0?.G ?? 0)) : 0;
    return {cp, zP0, zSE, dSE, ze, zo, dE, dO, ac0, ad0, rPerMm, gPerMm};
  }
  function inferMateDriver(pP, drvDiff, recN) {
    const ref = pP.driver.ref, pid = pP.driver.part.id;
    let part = null;
    for (const pt of recN.parts || []) if (pt.id === pid || pt.ref === ref) { part = pt; break; }
    const pinsOnN = part ? part.pins.filter(x => x.net === recN.net) : [];
    if (!pinsOnN.length) return undefined;
    if (drvDiff?.invPin) {
      const invLower = String(drvDiff.invPin).toLowerCase();
      let hit = pinsOnN.find(x => String(x.pin).toLowerCase() === invLower);
      if (!hit && pP.driver.ibis && pP.driver.component) {
        const invSig = IB.component(pP.driver.ibis, pP.driver.component)?.pins.get(invLower)?.signal;
        if (invSig) hit = pinsOnN.find(x => x.name && String(x.name).toLowerCase() === invSig.toLowerCase());
      }
      if (hit) return ref + "." + hit.pin;
    }
    return pinsOnN.length === 1 ? ref + "." + pinsOnN[0].pin : ref;
  }
  // Plan a coupled differential pair (pos & neg channel records).
  function planDiff(input) {
    const recP = input.pos, recN = input.neg;
    if (!recP || !recN) throw Error("Differential SI simulation needs both positive and negative channel records.");
    const dg = CH.diffGraph(recP, recN, {maxGap: input.maxGap ?? 1.5});
    const baseOpts = {...input, generic: {...(input.generic || {}), diff: true}, diffGeneric: !input.ideal};
    const pP = plan({...baseOpts, nets: [recP], driver: input.driverP || input.driver});
    const drvPin = pP.driver.pinModel?.pin?.pin || pP.driver.pin;
    const drvDiff = pP.driver.ibis && pP.driver.component ? IB.diffPin(pP.driver.ibis, pP.driver.component, drvPin) : null;
    const driverN = input.driverN || inferMateDriver(pP, drvDiff, recN);
    const pN = plan({...baseOpts, nets: [recN], driver: driverN});
    // Extract [Diff Pin] metadata (vdiff, tdelay) from IBIS when assigned.
    const rx0 = pP.receivers[0], rxPin = rx0?.pinModel?.pin?.pin || rx0?.pin;
    const rxDiff = rx0?.ibis && rx0?.component ? IB.diffPin(rx0.ibis, rx0.component, rxPin) : null;
    const vdiff = input.vdiff ?? rxDiff?.vdiff ?? drvDiff?.vdiff ?? rx0?.model?.spec?.vdiff?.typ ?? 0.1;
    return {kind: "diff", name: input.name || (recP.diffPair?.name || (recP.net + "/" + recN.net)),
      pos: pP, neg: pN, diff: dg, vdiff, drvDiff, rxDiff, rDiff: input.rDiff ?? 100, warnings: [...pP.warnings, ...pN.warnings]};
  }
  function solveListDiff(pd, opts = {}) {
    const jobs = new Map();
    for (const j of solveList(pd.pos, opts)) jobs.set(j.key, j);
    for (const j of solveList(pd.neg, opts)) jobs.set(j.key, j);
    if (pd.diff.coupledLength > 0 && pd.diff.meanGap > 0) {
      const k = CH.xsKey(pd.diff.layer, pd.diff.width, pd.diff.meanGap, pd.diff.profile);
      const geom = CH.solverGeometry(pd.pos.graph.stackup, pd.diff.layer, pd.diff.width, pd.diff.meanGap, pd.diff.profile);
      if (geom) { pd.coupledKey = k; jobs.set(k, {key: k, geometry: geom, coupled: true, layer: pd.diff.layer, width: pd.diff.width, gap: pd.diff.meanGap, profile: pd.diff.profile || null, fGHz: opts.loss === false ? undefined : pd.pos.fGHz}); }
    }
    return [...jobs.values()];
  }
  function classifyLeg(p, totalLen) {
    const g = p.graph, d = CH.distances(g, p.driver.node);
    const half = totalLen * 0.5, er = g.stackup?.er || 4.2, clear = g.recs[0]?.clearance ?? 0.25;
    const drvVias = [], rxVias = [], drvStubs = [], rxStubs = [], drvSeries = [], rxSeries = [], drvShunts = [], rxShunts = [], extraRx = [];
    for (const e of g.edges) {
      if (e.kind === "via" || e.kind === "stub") {
        const lc = viaLC(e, er, clear);
        if (e.kind === "via") (Math.min(d[e.a], d[e.b]) <= half ? drvVias : rxVias).push(lc);
        else (d[e.a] <= half ? drvStubs : rxStubs).push(lc);
      }
    }
    for (const s of p.series) (Math.min(d[s.a], d[s.b]) <= half ? drvSeries : rxSeries).push(s);
    for (const s of p.shunts) (d[s.node] <= half ? drvShunts : rxShunts).push(s);
    for (const rx of p.receivers.slice(1)) extraRx.push({e: rx, atMid: d[rx.node] <= totalLen * 0.75});
    return {drvVias, rxVias, drvStubs, rxStubs, drvSeries, rxSeries, drvShunts, rxShunts, extraRx};
  }
  function* simulateDiffRun(pd, solved, opts = {}) {
    if (pd.pos.tr === undefined) solveListDiff(pd, opts);
    const corners = (opts.corners || ["typ"]).filter(c => CORNERS.includes(c));
    const loss = opts.loss !== false, rDiff = opts.rDiff ?? pd.rDiff ?? 100;
    const tr = Math.min(pd.pos.tr || 0.2e-9, pd.neg.tr || 0.2e-9);
    const lp = diffLineParams(pd, solved, loss);
    const {zP0, zSE, dSE, ze, zo, dE, dO, rPerMm, gPerMm} = lp;
    const cLen = pd.diff.coupledLength > 0 ? pd.diff.coupledLength : Math.min(pd.diff.lengthP, pd.diff.lengthN);
    const uP = Math.max(0, pd.diff.lengthP - cLen), uN = Math.max(0, pd.diff.lengthN - cLen);
    const flight = Math.max(pd.diff.lengthP, pd.diff.lengthN) * Math.max(dE, dO, dSE);
    let dt = opts.dt || Math.min(10e-12, Math.max(0.25e-12, tr / 30));
    if (!opts.dt && cLen > 1e-3) {
      const tMin = cLen * Math.min(dE, dO);
      if (tMin > 0.25e-12 && tMin < dt) dt = Math.max(0.25e-12, tMin / 2);
    }
    const drvBufsP = new Map(), edgeLen = maxEdgeLen(pd.pos, corners, tr, drvBufsP);
    const {tstop, stim} = computeTiming(flight, tr, Math.max(edgeLen, 6 * tr), opts, 200e-9);
    const legP = classifyLeg(pd.pos, pd.diff.lengthP), legN = classifyLeg(pd.neg, pd.diff.lengthN);
    const drvPin = pd.pos.driver.pinModel?.pin?.pin || pd.pos.driver.pin;
    const hasAcCap = pd.pos.series.some(s => s.kind === "C") || pd.neg.series.some(s => s.kind === "C");
    const warnings = [...pd.warnings];
    const buildDiff = (corner, cornerStim, tdelay, bufsP, bufsN) => {
      const c = new S.Circuit();
      const drvP = c.node("drvP"), drvN = c.node("drvN"), rxP = c.node("rxP"), rxN = c.node("rxN");
      const vccP = bufsP.get(pd.pos.driver)?.vcc ?? pd.pos.generic.vcc ?? 3.3;
      const vccN = bufsN.get(pd.neg.driver)?.vcc ?? pd.neg.generic.vcc ?? 3.3;
      const chainDrv = (start, leg, pfx) => {
        let cur = start;
        for (let i = 0; i < leg.drvVias.length; i++) { const nxt = c.node(pfx + "v" + i); stampVia(c, cur, nxt, leg.drvVias[i].L, leg.drvVias[i].C); cur = nxt; }
        for (let i = 0; i < leg.drvSeries.length; i++) { const nxt = c.node(pfx + "s" + i); stampSeries(c, cur, nxt, leg.drvSeries[i]); cur = nxt; }
        return cur;
      };
      const chainRx = (entry, target, leg, pfx) => {
        const total = leg.rxVias.length + leg.rxSeries.length;
        if (!total) return;
        let cur = entry, idx = 0;
        for (const v of leg.rxVias) { const nxt = ++idx === total ? target : c.node(pfx + "v" + idx); stampVia(c, cur, nxt, v.L, v.C); cur = nxt; }
        for (const s of leg.rxSeries) { const nxt = ++idx === total ? target : c.node(pfx + "s" + idx); stampSeries(c, cur, nxt, s); cur = nxt; }
      };
      const pTail = chainDrv(drvP, legP, "dp:"), nTail = chainDrv(drvN, legN, "dn:");
      for (const st of legP.drvStubs) stampStub(c, pTail, st.L, st.C);
      for (const st of legN.drvStubs) stampStub(c, nTail, st.L, st.C);
      for (const sh of legP.drvShunts) stampShunt(c, pTail, sh, vccP);
      for (const sh of legN.drvShunts) stampShunt(c, nTail, sh, vccN);
      const rxInP = legP.rxVias.length || legP.rxSeries.length ? c.node("rxInP") : rxP;
      const rxInN = legN.rxVias.length || legN.rxSeries.length ? c.node("rxInN") : rxN;
      const midP = uP > 1e-3 ? c.node("midP") : rxInP, midN = uN > 1e-3 ? c.node("midN") : rxInN;
      if (cLen > 1e-3) stampCoupledLine(c, pTail, midP, nTail, midN, ze, zo, cLen * dE, cLen * dO, rPerMm * cLen, gPerMm * cLen, dt, "diff-coupled");
      else { c.L(pTail, midP, 1e-12); c.L(nTail, midN, 1e-12); }
      if (uP > 1e-3) stampLine(c, midP, rxInP, zSE, uP * dSE, loss ? (zP0?.R || 0) * uP : 0, loss ? (zP0?.G || 0) * uP : 0, dt, "uncoupled-P");
      if (uN > 1e-3) stampLine(c, midN, rxInN, zSE, uN * dSE, loss ? (zP0?.R || 0) * uN : 0, loss ? (zP0?.G || 0) * uN : 0, dt, "uncoupled-N");
      chainRx(rxInP, rxP, legP, "rp:");
      chainRx(rxInN, rxN, legN, "rn:");
      for (const st of legP.rxStubs) stampStub(c, rxP, st.L, st.C);
      for (const st of legN.rxStubs) stampStub(c, rxN, st.L, st.C);
      for (const sh of legP.rxShunts) stampShunt(c, rxP, sh, vccP);
      for (const sh of legN.rxShunts) stampShunt(c, rxN, sh, vccN);
      if (rDiff > 0) c.R(rxP, rxN, rDiff, "R_diff");
      // Weak 100 MΩ DC leak to GND keeps Gdc well-conditioned when all ports are nonlinear IBIS devices or AC-coupled.
      c.R(drvP, GND, 1e8, "dc-leak-P"); c.R(drvN, GND, 1e8, "dc-leak-N");
      c.R(rxP, GND, 1e8, "dc-leak-rxP"); c.R(rxN, GND, 1e8, "dc-leak-rxN");
      const epOpts = {corner, seriesR: opts.seriesR};
      const stimN = invertStim(cornerStim, tdelay);
      attachEndpoint(c, pd.pos.driver, drvP, pd.pos, bufsP.get(pd.pos.driver), epOpts, cornerStim, vccP);
      attachEndpoint(c, pd.neg.driver, drvN, pd.neg, bufsN.get(pd.neg.driver), epOpts, stimN, vccN);
      if (pd.pos.receivers[0]) attachEndpoint(c, pd.pos.receivers[0], rxP, pd.pos, bufsP.get(pd.pos.receivers[0]), epOpts, cornerStim, vccP);
      if (pd.neg.receivers[0]) attachEndpoint(c, pd.neg.receivers[0], rxN, pd.neg, bufsN.get(pd.neg.receivers[0]), epOpts, stimN, vccN);
      for (const x of legP.extraRx) attachEndpoint(c, x.e, uP > 1e-3 && x.atMid ? midP : rxP, pd.pos, bufsP.get(x.e), epOpts, cornerStim, vccP);
      for (const x of legN.extraRx) attachEndpoint(c, x.e, uN > 1e-3 && x.atMid ? midN : rxN, pd.neg, bufsN.get(x.e), epOpts, stimN, vccN);
      return {c, drvP, drvN, rxP, rxN};
    };
    const waves = [], metrics = [], eyes = [];
    let time = null;
    for (let ci = 0; ci < corners.length; ci++) {
      const corner = corners[ci];
      const bufsP = buffers(pd.pos, corner, drvBufsP.get(corner)), bufsN = buffers(pd.neg, corner);
      for (const bufs of [bufsP, bufsN]) for (const b of bufs.values()) for (const w of b.warnings) if (!warnings.includes(w)) warnings.push(w);
      const tdelay = pd.drvDiff ? (IB.diffPin(pd.pos.driver.ibis, pd.pos.driver.component, drvPin, corner)?.tdelay || 0) : (opts.launchSkew || 0);
      const B = buildDiff(corner, stim, tdelay, bufsP, bufsN);
      const gen = S.run(B.c, {dt, tstop, probes: [B.drvP, B.drvN, B.rxP, B.rxN], chunk: 1500});
      let r;
      for (;;) {
        const x = gen.next();
        if (x.done) { r = x.value; break; }
        yield {stage: "simulate diff " + corner, progress: (ci + x.value.progress) / corners.length};
      }
      if (!time) time = r.t;
      const nS = r.t.length, vDiff = new Float64Array(nS), vCm = new Float64Array(nS);
      let cmMin = Infinity, cmMax = -Infinity, dMin = Infinity, dMax = -Infinity;
      let pMin = Infinity, pMax = -Infinity, nMin = Infinity, nMax = -Infinity;
      for (let i = 0; i < nS; i++) {
        const vp = r.v[2][i], vn = r.v[3][i];
        const vd = vp - vn, vc = 0.5 * (vp + vn);
        vDiff[i] = vd; vCm[i] = vc;
        if (vc < cmMin) cmMin = vc; if (vc > cmMax) cmMax = vc;
        if (vd < dMin) dMin = vd; if (vd > dMax) dMax = vd;
        if (vp < pMin) pMin = vp; if (vp > pMax) pMax = vp;
        if (vn < nMin) nMin = vn; if (vn > nMax) nMax = vn;
      }
      waves.push({corner, probe: pd.name + " (Vdiff)", role: "receiver", v: vDiff},
        {corner, probe: pd.name + " (Vcm)", role: "common", v: vCm},
        {corner, probe: pd.pos.net, role: "pos", v: r.v[2]},
        {corner, probe: pd.neg.net, role: "neg", v: r.v[3]});
      // Measure intra-pair skew at first edge crossing of each leg's mid-level.
      const midP0 = 0.5 * (pMin + pMax), midN0 = 0.5 * (nMin + nMax);
      const tCrossP = S.crossings(r.t, r.v[2], midP0, 0, stim.edges[0]?.t || 0)[0] ?? null;
      const tCrossN = S.crossings(r.t, r.v[3], midN0, 0, stim.edges[0]?.t || 0)[0] ?? null;
      const skewS = tCrossP != null && tCrossN != null ? tCrossP - tCrossN : null;
      // Settled DC differential levels (low & high) for overshoot/undershoot/settling metrics.
      const levels = {};
      for (const st of ["low", "high"]) {
        const D = buildDiff(corner, {static: st, edges: []}, tdelay, bufsP, bufsN);
        const v = S.dc(D.c);
        levels[st] = v[D.rxP] - v[D.rxN];
      }
      let vlow = levels.low, vhigh = levels.high;
      if (hasAcCap && Math.abs(vhigh - vlow) < 1e-4) {
        vlow = Math.min(vDiff[0], dMin);
        vhigh = Math.max(vDiff[nS - 1], dMax);
      }
      const m = S.measure(r.t, vDiff, {edge: stim.edges[0]?.rise === false ? "fall" : "rise", t0: stim.edges[0]?.t || 0, t1: stim.edges[1]?.t ?? tstop,
        vlow, vhigh, vinl: -pd.vdiff, vinh: pd.vdiff, vmeas: 0});
      metrics.push({corner, probe: pd.name, role: "receiver", diff: true, ...m, vdiff: pd.vdiff, skewPs: skewS != null ? skewS * 1e12 : null, vCmPP: cmMax - cmMin, zdiff: 2 * zo, zcommon: ze / 2});
      if (stim.ui && (opts.eye || stim.type === "prbs7" || stim.type === "prbs9" || stim.type === "pattern")) {
        eyes.push({corner, probe: pd.name + " (Vdiff)", ...analyzeEye(r.t, vDiff, {ui: stim.ui, vRef: 0, vMask: 2 * pd.vdiff})});
      }
    }
    return {kind: "diff", name: pd.name, posNet: pd.pos.net, negNet: pd.neg.net, corners, dt, tstop, t: time,
      zdiff: 2 * zo, zcommon: ze / 2, zeven: ze, zodd: zo, lengthP: pd.diff.lengthP, lengthN: pd.diff.lengthN,
      coupledLength: cLen, skewMM: pd.diff.skewMM, vdiff: pd.vdiff, rDiff, waves, metrics, eyes, warnings};
  }
  function simulateDiff(pd, solved, opts = {}) { return drain(simulateDiffRun(pd, solved, opts)); }

  // ------------------------------------------------------------------ frequency-domain S-parameters & Touchstone
  // Complex arithmetic helpers [re, im].
  const cAdd = (a, b) => [a[0] + b[0], a[1] + b[1]];
  const cSub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const cMul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const cDiv = (a, b) => { const d = b[0] * b[0] + b[1] * b[1] || 1e-30; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
  const cCosh = z => [Math.cosh(z[0]) * Math.cos(z[1]), Math.sinh(z[0]) * Math.sin(z[1])];
  const cSinh = z => [Math.sinh(z[0]) * Math.cos(z[1]), Math.cosh(z[0]) * Math.sin(z[1])];
  const abcdMul = (X, Y) => [
    cAdd(cMul(X[0], Y[0]), cMul(X[1], Y[2])), cAdd(cMul(X[0], Y[1]), cMul(X[1], Y[3])),
    cAdd(cMul(X[2], Y[0]), cMul(X[3], Y[2])), cAdd(cMul(X[2], Y[1]), cMul(X[3], Y[3]))
  ];
  const abcdId = () => [[1, 0], [0, 0], [0, 0], [1, 0]];
  const abcdToS = (M, z0) => {
    const [A, B, C, D] = M, Z0 = [z0, 0];
    const bZ = cDiv(B, Z0), cZ = cMul(C, Z0);
    const den = cAdd(cAdd(A, bZ), cAdd(cZ, D));
    const S11 = cDiv(cSub(cAdd(A, bZ), cAdd(cZ, D)), den);
    const S21 = cDiv([2, 0], den);
    const S12 = cDiv(cMul([2, 0], cSub(cMul(A, D), cMul(B, C))), den);
    const S22 = cDiv(cSub(cAdd(cSub(D, A), bZ), cZ), den);
    return {S11, S21, S12, S22};
  };
  const dB = c => 20 * Math.log10(Math.max(1e-12, Math.hypot(c[0], c[1])));
  const deg = c => Math.atan2(c[1], c[0]) * 180 / Math.PI;

  // Ordered chain of elements along the shortest path from driver to receiver (plus attached stubs/shunts).
  function pathElements(p, rx) {
    const g = p.graph, start = p.driver.node, goal = (rx || p.receivers[0])?.node;
    if (start == null || goal == null) return [];
    // Dijkstra parent pointers on track/via/series edges.
    const dist = new Array(g.nodes.length).fill(Infinity), prev = new Array(g.nodes.length).fill(null);
    const adj = g.nodes.map(() => []);
    for (const e of g.edges) if (e.b !== undefined) { adj[e.a].push([e.b, e]); adj[e.b].push([e.a, e]); }
    for (const s of p.series) {
      const edge = {...s, elementKind: s.kind, kind: "series", length: 0};
      adj[s.a].push([s.b, edge]); adj[s.b].push([s.a, edge]);
    }
    dist[start] = 0;
    const q = [start];
    while (q.length) {
      q.sort((a, b) => dist[b] - dist[a]);
      const u = q.pop();
      if (u === goal) break;
      for (const [v, e] of adj[u]) {
        const w = (e.length || 0) + 1e-4;
        if (dist[u] + w < dist[v]) { dist[v] = dist[u] + w; prev[v] = {u, e}; q.push(v); }
      }
    }
    const chain = [];
    for (let cur = goal; prev[cur]; cur = prev[cur].u) chain.push({node: prev[cur].u, next: cur, edge: prev[cur].e});
    chain.reverse();
    // Attach stubs and shunt parts at nodes along the path.
    const stubsByNode = new Map(), shuntsByNode = new Map();
    for (const e of g.edges) if (e.kind === "stub") { const l = stubsByNode.get(e.a) || []; l.push(e); stubsByNode.set(e.a, l); }
    for (const s of p.shunts) { const l = shuntsByNode.get(s.node) || []; l.push(s); shuntsByNode.set(s.node, l); }
    return {chain, stubsByNode, shuntsByNode, start, goal};
  }

  // Frequency-domain S-parameters (single-ended 2-port or differential mixed-mode 4-port).
  function sparameters(planOrDiff, solved, opts = {}) {
    const isDiff = planOrDiff?.kind === "diff";
    const fMin = opts.fMin ?? 10e6, fMax = opts.fMax ?? 10e9, points = Math.max(11, Math.min(401, opts.points ?? 101));
    const log = opts.scale !== "linear";
    const freqs = [];
    for (let i = 0; i < points; i++) {
      const u = i / (points - 1);
      freqs.push(log ? Math.pow(10, Math.log10(fMin) + u * (Math.log10(fMax) - Math.log10(fMin))) : fMin + u * (fMax - fMin));
    }
    if (isDiff) {
      const pd = planOrDiff, zRef = opts.zRef ?? 50, zdd = 2 * zRef, zcc = zRef / 2;
      const {zo, ze, dO: tdO, dE: tdE, ac0, ad0} = diffLineParams(pd, solved, true);
      const f0 = Math.max(0.05, pd.pos.fGHz || 1) * 1e9;
      const len = 0.5 * (pd.diff.lengthP + pd.diff.lengthN);
      const skewS = pd.diff.skewMM * tdO;
      const sdd11 = [], sdd21 = [], scc11 = [], scc21 = [], scd21 = [];
      const raw = [];
      for (const f of freqs) {
        const w = 2 * Math.PI * f;
        const a = ac0 * Math.sqrt(f / f0) + ad0 * (f / f0);
        const gO = [a * len, w * tdO * len], gE = [a * len, w * tdE * len];
        const chO = cCosh(gO), shO = cSinh(gO), Mdd = [chO, cMul([2 * zo, 0], shO), cDiv(shO, [2 * zo, 0]), chO];
        const chE = cCosh(gE), shE = cSinh(gE), Mcc = [chE, cMul([ze / 2, 0], shE), cDiv(shE, [ze / 2, 0]), chE];
        const sd = abcdToS(Mdd, zdd), sc = abcdToS(Mcc, zcc);
        // Output-end intra-pair skew (P +Δt/2, N -Δt/2) acts as a unitary rotation R(φ) on port 2,
        // preserving 4×4 passivity S^H S <= I: S_21' = R(φ) S_21, S_22' = R(φ) S_22 R(φ).
        const ph = 0.5 * w * skewS, cosP = Math.cos(ph), sinP = Math.sin(ph);
        const cos2 = cosP * cosP, sin2 = sinP * sinP, scProd = sinP * cosP;
        const sdd21Skew = [sd.S21[0] * cosP, sd.S21[1] * cosP];
        const scc21Skew = [sc.S21[0] * cosP, sc.S21[1] * cosP];
        const scd21Val = [sd.S21[1] * sinP, -sd.S21[0] * sinP];
        const sdc21Val = [sc.S21[1] * sinP, -sc.S21[0] * sinP];
        const sdd22Skew = [sd.S22[0] * cos2 - sc.S22[0] * sin2, sd.S22[1] * cos2 - sc.S22[1] * sin2];
        const scc22Skew = [sc.S22[0] * cos2 - sd.S22[0] * sin2, sc.S22[1] * cos2 - sd.S22[1] * sin2];
        const sum22 = cAdd(sd.S22, sc.S22);
        const scd22Val = [sum22[1] * scProd, -sum22[0] * scProd];
        sdd11.push(dB(sd.S11)); sdd21.push(dB(sdd21Skew)); scc11.push(dB(sc.S11)); scc21.push(dB(scc21Skew)); scd21.push(dB(scd21Val));
        raw.push({f, SDD11: sd.S11, SDD21: sdd21Skew, SDD12: sdd21Skew, SDD22: sdd22Skew,
          SCC11: sc.S11, SCC21: scc21Skew, SCC12: scc21Skew, SCC22: scc22Skew,
          SCD11: [0, 0], SDC11: [0, 0], SCD21: scd21Val, SDC21: sdc21Val,
          SCD12: sdc21Val, SDC12: scd21Val, SCD22: scd22Val, SDC22: scd22Val});
      }
      return {kind: "diff", ports: 4, zRef, zdd, zcc, freqs, sdd11Db: sdd11, sdd21Db: sdd21, scc11Db: scc11, scc21Db: scc21, scd21Db: scd21, raw};
    }
    // Single-ended 2-port cascaded ABCD.
    const p = planOrDiff, zRef = opts.zRef ?? 50, er = p.graph.stackup?.er || 4.2, clear = p.graph.recs[0]?.clearance ?? 0.25;
    const f0 = Math.max(0.05, p.fGHz || 1) * 1e9;
    const path = pathElements(p, opts.receiver);
    const s11Db = [], s21Db = [], s11Deg = [], s21Deg = [], raw = [];
    const stampShuntsAt = (M, nodeId, w) => {
      for (const st of path.stubsByNode?.get(nodeId) || []) {
        const {L, C} = viaLC(st, er, clear);
        const zStub = Math.sqrt(Math.max(1e-18, L) / Math.max(1e-18, C));
        const tdStub = Math.sqrt(Math.max(1e-24, L * C));
        // Distributed open-stub admittance Y = j·tan(ω·td) / Z_stub (captures exact λ/4 notch resonance!).
        const th = w * tdStub, cosT = Math.cos(th), sinT = Math.sin(th);
        const yStub = Math.abs(cosT) < 1e-6 ? [1e6, 0] : [0, sinT / (cosT * zStub)];
        M = abcdMul(M, [[1, 0], [0, 0], yStub, [1, 0]]);
      }
      for (const sh of path.shuntsByNode?.get(nodeId) || []) {
        if (sh.kind === "R" && sh.value > 0) M = abcdMul(M, [[1, 0], [0, 0], [1 / sh.value, 0], [1, 0]]);
        else if (sh.kind === "C" && sh.value > 0) M = abcdMul(M, [[1, 0], [0, 0], [0, w * sh.value], [1, 0]]);
      }
      return M;
    };
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      let M = abcdId();
      if (path.chain?.length) {
        M = stampShuntsAt(M, path.start, w);
        for (const step of path.chain) {
          const e = step.edge;
          if (e.kind === "track") {
            const fs = solved.get(CH.xsKey(e.layer, e.width, null, e.profile));
            const zc = fs?.z0 ?? fs?.z ?? FALLBACK_Z;
            const td = (fs?.delay ? fs.delay * 1e-12 : FALLBACK_DELAY) * e.length;
            const a = (((fs?.alpha_c || 0) / NP) * Math.sqrt(f / f0) + ((fs?.alpha_d || 0) / NP) * (f / f0)) * e.length;
            const gl = [a, w * td], ch = cCosh(gl), sh = cSinh(gl);
            M = abcdMul(M, [ch, cMul([zc, 0], sh), cDiv(sh, [zc, 0]), ch]);
          } else if (e.kind === "via") {
            const {L, C} = viaLC(e, er, clear);
            M = abcdMul(M, [[1, 0], [0, 0], [0, w * C / 2], [1, 0]]);
            M = abcdMul(M, [[1, 0], [0, w * L], [0, 0], [1, 0]]);
            M = abcdMul(M, [[1, 0], [0, 0], [0, w * C / 2], [1, 0]]);
          } else if (e.kind === "series") {
            const Z = e.elementKind === "C" && e.value > 0 ? [0, -1 / (w * e.value)] : e.elementKind === "L" && e.value > 0 ? [0, w * e.value] : [e.value > 0 ? e.value : 1e-3, 0];
            M = abcdMul(M, [[1, 0], Z, [0, 0], [1, 0]]);
          }
          M = stampShuntsAt(M, step.next, w);
        }
      }
      const sp = abcdToS(M, zRef);
      s11Db.push(dB(sp.S11)); s21Db.push(dB(sp.S21)); s11Deg.push(deg(sp.S11)); s21Deg.push(deg(sp.S21));
      raw.push({f, ...sp});
    }
    return {kind: "single", ports: 2, zRef, freqs, s11Db, s21Db, s11Deg, s21Deg, raw};
  }

  // Export Touchstone 1.1 (.s2p or .s4p) in RI (real/imaginary) format.
  function exportTouchstone(sp, title = "Waffle SI Channel") {
    const lines = ["! " + title, "! Generated by Waffle EDA Signal Integrity", "# GHZ S RI R " + (sp.zRef || 50)];
    const fmtN = x => Number(x).toExponential(6);
    if (sp.ports === 4) {
      // Convert mixed-mode Sdd/Scc/Scd back to standard 4-port SE S-matrix: S_se = M^T * S_mm * M
      // Port ordering: 1=P_in, 2=P_out, 3=N_in, 4=N_out.
      const zero = [0, 0];
      const seBlock = (cc, dd, cd, dc) => {
        const c = cc || zero, d = dd || zero, m = cd || zero, n = dc || zero;
        return {
          pp: [0.5 * (c[0] + d[0] + m[0] + n[0]), 0.5 * (c[1] + d[1] + m[1] + n[1])],
          np: [0.5 * (c[0] - d[0] + m[0] - n[0]), 0.5 * (c[1] - d[1] + m[1] - n[1])],
          pn: [0.5 * (c[0] - d[0] - m[0] + n[0]), 0.5 * (c[1] - d[1] - m[1] + n[1])],
          nn: [0.5 * (c[0] + d[0] - m[0] - n[0]), 0.5 * (c[1] + d[1] - m[1] - n[1])]
        };
      };
      for (const r of sp.raw) {
        const fG = (r.f / 1e9).toFixed(6);
        const b11 = seBlock(r.SCC11, r.SDD11, r.SCD11, r.SDC11);
        const b21 = seBlock(r.SCC21, r.SDD21, r.SCD21, r.SDC21);
        const b12 = seBlock(r.SCC12 ?? r.SCC21, r.SDD12 ?? r.SDD21, r.SCD12 ?? r.SDC21, r.SDC12 ?? r.SCD21);
        const b22 = seBlock(r.SCC22, r.SDD22, r.SCD22, r.SDC22);
        const row = arr => arr.map(c => fmtN(c[0]) + " " + fmtN(c[1])).join(" ");
        lines.push(fG + " " + row([b11.pp, b12.pp, b11.pn, b12.pn]));
        lines.push("  " + row([b21.pp, b22.pp, b21.pn, b22.pn]));
        lines.push("  " + row([b11.np, b12.np, b11.nn, b12.nn]));
        lines.push("  " + row([b21.np, b22.np, b21.nn, b22.nn]));
      }
    } else {
      for (const r of sp.raw) {
        const fG = (r.f / 1e9).toFixed(6);
        const vals = [r.S11, r.S21, r.S12, r.S22].map(c => fmtN(c[0]) + " " + fmtN(c[1])).join(" ");
        lines.push(fG + " " + vals);
      }
    }
    return lines.join("\n") + "\n";
  }

  // ------------------------------------------------------------------ Time-Domain Reflectometry (TDR)
  // Drives the channel from port 1 with a fast step behind Zref (50 Ω SE / 100 Ω diff) and extracts Z_TDR(t, d).
  function tdr(planIn, solved, opts = {}) {
    const zRef = opts.zRef ?? 50, rise = opts.rise ?? 50e-12, vStep = opts.vStep ?? 1.0, t0 = opts.delay ?? 0.1e-9;
    const drvClean = planIn.driver ? {...planIn.driver, ibis: null, pinModel: null} : planIn.driver;
    const pTdr = {...planIn, driver: drvClean, endpoints: planIn.endpoints.map(e => (e === planIn.driver ? drvClean : e)), ideal: {rs: zRef, v0: 0, v1: vStep, rise}};
    // Calculate flight time to cover full round-trip + settling tail.
    const {flight, totalLen} = planFlightTime(pTdr, solved);
    const avgDelay = totalLen > 0 ? flight / totalLen : FALLBACK_DELAY;
    const dt = opts.dt || Math.min(5e-12, Math.max(0.5e-12, rise / 20));
    const tstop = opts.tstop || Math.min(80e-9, Math.max(1e-9, t0 + 3.5 * flight + 4 * rise));
    const stim = {type: "rise", edges: [{t: t0, rise: true}]};
    const bufs = buffers(pTdr, "typ");
    const B = build(pTdr, {corner: "typ", buffers: bufs, dt, stim, solved, loss: opts.loss !== false, parallel: opts.termination > 0 ? {r: opts.termination, v: 0} : null});
    const drvNode = B.probes.get(pTdr.driver).pad;
    const r = S.simulate(B.c, {dt, tstop, probes: [drvNode]});
    const vin = r.v[0], n = r.t.length, rho = new Float64Array(n), zTdr = new Float64Array(n), distMM = new Float64Array(n);
    const zMaxClamp = zRef * 10;
    for (let i = 0; i < n; i++) {
      const elapsed = Math.max(0, r.t[i] - (t0 + 0.5 * rise));
      distMM[i] = elapsed / (2 * avgDelay);
      if (r.t[i] < t0 + rise) { rho[i] = 0; zTdr[i] = zRef; continue; }
      const rh = Math.max(-0.98, Math.min(0.98, (2 * vin[i] - vStep) / vStep));
      rho[i] = rh;
      zTdr[i] = Math.min(zMaxClamp, Math.max(1, zRef * (1 + rh) / (1 - rh)));
    }
    // Scan for notable impedance discontinuities along the line (before far-end reflection).
    const discontinuities = [];
    const windowEnd = t0 + 0.5 * rise + 1.85 * flight;
    let baseZ = zRef;
    for (let i = 1; i < n - 1; i++) {
      if (r.t[i] < t0 + 1.5 * rise || r.t[i] > windowEnd) continue;
      const z = zTdr[i], isPeak = z > zTdr[i - 1] && z >= zTdr[i + 1], isDip = z < zTdr[i - 1] && z <= zTdr[i + 1];
      if ((isPeak || isDip) && Math.abs(z - baseZ) > zRef * 0.08) {
        const last = discontinuities[discontinuities.length - 1];
        if (!last || Math.abs(distMM[i] - last.distMM) > 2) {
          discontinuities.push({tNs: Number((r.t[i] * 1e9).toPrecision(4)), distMM: Number(distMM[i].toPrecision(4)), zOhm: Number(z.toPrecision(4)), deltaOhm: Number((z - baseZ).toPrecision(3)), kind: isDip ? "capacitive-dip" : "inductive-peak"});
        }
      }
    }
    return {zRef, rise, dt, tstop, flight, avgDelayPsPerMm: avgDelay * 1e12, t: r.t, distMM, vin, rho, z: zTdr, discontinuities: discontinuities.slice(0, 12)};
  }

  // ------------------------------------------------------------------ pre-layout SI
  function planPreLayout(spec, opts = {}) {
    const rec = CH.syntheticChannel(spec);
    return plan({...opts, nets: [rec], driver: opts.driver || spec.driver || undefined, generic: opts.generic || spec.generic || {}, ideal: opts.ideal || spec.ideal || null});
  }

  // ------------------------------------------------------------------ automated multi-corner termination advisor
  const E24 = [10, 11, 12, 13, 15, 16, 18, 20, 22, 24, 27, 30, 33, 36, 39, 43, 47, 51, 56, 62, 68, 75, 82, 91, 100];
  function snapE24(val) {
    if (!Number.isFinite(val) || !(val > 0)) return 0;
    const pv = G.WafflePreferredValues?.nearest?.(val, "E24")?.value;
    if (Number.isFinite(pv) && pv > 0) return pv;
    const exp = Math.floor(Math.log10(val)), base = val / Math.pow(10, exp) * 10;
    let best = E24[0], bd = Infinity;
    for (const c of E24) { const d = Math.abs(Math.log(c / base)); if (d < bd) { bd = d; best = c; } }
    return Number((best * Math.pow(10, exp - 1)).toPrecision(3));
  }
  function* adviseRun(p, solved, opts = {}) {
    const corners = (opts.corners || ["typ", "min", "max"]).filter(c => CORNERS.includes(c));
    const z0 = res0Line(p, solved) || 50, rout = outputResistance(p) ?? 20;
    const db = p.ideal ? null : IB.buffer(p.driver.model, "typ", {vcc: p.generic.vcc});
    const vcc = p.ideal ? p.ideal.v1 : (db?.vcc ?? 3.3);
    const rsIdeal = Math.max(0, z0 - rout), rsE24 = rsIdeal > 4 ? snapE24(rsIdeal) : 0;
    const rpE24 = snapE24(z0), rTh = snapE24(2 * z0);
    const candidates = [
      {kind: "none", label: "No termination", params: {}, dcPowerMW: 0},
      ...(rsE24 > 0 ? [{kind: "series", label: "Series " + rsE24 + " Ω at driver", params: {seriesR: rsE24}, r: rsE24, dcPowerMW: 0}] : []),
      {kind: "parallel", label: "Parallel " + rpE24 + " Ω to GND", params: {parallel: {r: rpE24, v: 0}}, r: rpE24, dcPowerMW: Number((0.5 * vcc * vcc / rpE24 * 1000).toFixed(1))},
      {kind: "thevenin", label: "Thevenin " + rTh + " Ω / " + rTh + " Ω", params: {thevenin: {rHigh: rTh, rLow: rTh, vcc}}, rHigh: rTh, rLow: rTh, dcPowerMW: Number((vcc * vcc / rTh * 1000).toFixed(1))},
      {kind: "ac", label: "AC RC " + rpE24 + " Ω + 100 pF", params: {acTerm: {r: rpE24, c: 100e-12}}, r: rpE24, c: 100e-12, dcPowerMW: 0}
    ];
    const base = {corners, loss: opts.loss !== false, noCrosstalk: true, stimulus: {type: "rise"}, _trefCache: new Map()};
    const evaluated = [];
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i];
      const res = simulate(p, solved, {...base, ...cand.params});
      const rxm = summarizeRxMetrics(res);
      const baseScore = score(res);
      // Composite score: reflection + ringback/monotonicity penalties + mild static-power tie-breaker.
      let sc = baseScore + cand.dcPowerMW * 0.03;
      if (cand.kind === "none" && sc < 8) sc -= 2; // Don't add a component if unterminated is already clean (<8% overshoot)!
      evaluated.push({...cand, score: Number(sc.toFixed(2)), overshootPct: Number((rxm.overshootPct || 0).toFixed(1)),
        undershootPct: Number((rxm.undershootPct || 0).toFixed(1)),
        ringbackV: Number.isFinite(rxm.ringback) ? Number(rxm.ringback.toPrecision(3)) : null,
        settleNs: Number.isFinite(rxm.settle) ? Number((rxm.settle * 1e9).toPrecision(3)) : null,
        monotonic: rxm.monotonic, reaches: rxm.reaches, pass: baseScore < 1000 && rxm.overshootPct <= 15});
      yield {stage: "advise", progress: (i + 1) / candidates.length};
    }
    evaluated.sort((a, b) => a.score - b.score);
    const best = evaluated[0];
    const rationale = best.kind === "none"
      ? "Unterminated channel stays within limits across " + corners.join("/") + " corners (worst overshoot " + best.overshootPct + "%)."
      : best.label + " achieves lowest multi-corner ringing (" + best.overshootPct + "% overshoot, " + best.dcPowerMW + " mW DC) for Z0 ≈ " + z0.toFixed(0) + " Ω, Rout ≈ " + rout.toFixed(0) + " Ω.";
    return {z0: Number(z0.toFixed(1)), rout: Number(rout.toFixed(1)), corners, best, candidates: evaluated, rationale};
  }
  function adviseTermination(p, solved, opts = {}) { return drain(adviseRun(p, solved, opts)); }

  // Shared channel preparation, eye extraction and diff summary for extension & headless hosts.
  function preparePlan(opts = {}) {
    const {recs = [], mateRec = null, preLayoutSpec = null, defs = [], library = null, assign = {}, driver, driverN, rDiff} = opts;
    const first = recs[0] || null;
    const spec = preLayoutSpec || (!first?.tracks?.length && first?.pads?.length >= 2 ? first : null);
    if (!spec && !first) throw Error("No routed net to simulate.");
    const preLayout = !!spec;
    const planNets = spec ? [CH.syntheticChannel(driver && !spec.driver ? {...spec, driver} : spec)] : recs;
    const p = plan({nets: planNets, defs, library, assign, driver: driver || undefined});
    let diffPlan = null;
    if (mateRec && mateRec.net !== p.net) {
      const pRec = preLayout ? planNets[0] : first;
      const nRec = !mateRec.tracks?.length && mateRec.pads?.length >= 2 ? CH.syntheticChannel(mateRec) : mateRec;
      if (nRec.tracks?.length) diffPlan = planDiff({pos: pRec, neg: nRec, defs, library, assign, driverP: driver || undefined, driverN: driverN || undefined, rDiff});
    }
    return {p, preLayout, diffPlan};
  }
  function computeEye(res, opts = {}) {
    const type = res?.stimulus?.type;
    const want = opts.eye || type === "prbs7" || type === "prbs9" || type === "pattern";
    if (!want || !res?.stimulus?.period) return null;
    const rxW = res.waves.find(w => w.role === "receiver" && w.corner === res.corners[0]) || res.waves[0];
    if (!rxW) return null;
    const eye = analyzeEye(res.t, rxW.v, {ui: res.stimulus.period / 2});
    if (opts.waves === false) { const {traces, ...rest} = eye; return rest; }
    return eye;
  }
  function summaryDiff(dr, o = {}) {
    const full = !!o.waves;
    const eyes = (dr.eyes || []).map(e => (full ? e : (({traces, ...rest}) => rest)(e)));
    const out = {kind: dr.kind, name: dr.name, posNet: dr.posNet, negNet: dr.negNet, corners: dr.corners, dt: dr.dt, tstop: dr.tstop,
      zdiff: dr.zdiff, zcommon: dr.zcommon, zeven: dr.zeven, zodd: dr.zodd, lengthP: dr.lengthP, lengthN: dr.lengthN,
      coupledLength: dr.coupledLength, skewMM: dr.skewMM, vdiff: dr.vdiff, rDiff: dr.rDiff, metrics: dr.metrics, eyes, warnings: dr.warnings};
    if (full) out.waves = {t: Array.from(dr.t), series: dr.waves.map(w => ({corner: w.corner, probe: w.probe, role: w.role, v: Array.from(w.v)}))};
    return out;
  }

  const api = {version: "1.1.1", CORNERS, DEFAULT_LIMITS, defIbisModel, seriesNets, plan, planDiff, planPreLayout, preparePlan, solveList, solveListDiff, lineParams, build, run, simulate, simulateDiffRun, simulateDiff,
    prbsBits, analyzeEye, computeEye, sparameters, exportTouchstone, tdr, adviseRun, adviseTermination, sweep, drain, summary, summaryDiff, stimulus, fmt, outputResistance};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSIEngine = api;
})();
