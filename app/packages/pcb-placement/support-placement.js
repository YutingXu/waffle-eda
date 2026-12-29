"use strict";
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
if (!globalThis.WaffleRegionLimits && typeof require === "function") require("../pcb-routing/region-limits.js");
// Smart placement of support components (Tools › Component placement › Place decoupling,
// Place Terminations, Place Support Components; MCP place_support_components).
//
// Associations are inferred from the netlist on the board (pad nets) and the schematic
// (sheets, symbol positions, pin names and electrical types):
//   decoupling  a capacitor below 1 µF between an IC power-pin net and ground. It belongs to one
//               power pin of that IC: the pin drawn nearest the capacitor on the same sheet, with
//               the capacitors of one net spread over its pins (one per pin before a second).
//   bulk        the same at 1 µF and above; it goes behind the small capacitors of its pin.
//   crystal     a crystal or resonator whose two signal pads reach two pins of one IC.
//   load        a capacitor from a crystal pad to ground (crystal load capacitor).
//   termination a two-pin R, C, L or ferrite in series on a point-to-point net: next to the
//               driver pin (source termination, default) or the receiver ("receiver" preference).
//   pullup /    a resistor from a signal to a power net (or to ground), next to the IC pin on
//   pulldown    that signal.
//   connector   optional: snapped to the nearest board edge.
// Overrides are stored with the board: board.sync.support[partId] = {kind:"none"} turns a part's
// association off; {kind, ref, pin} sets it by hand. Place preferences: board.sync.place.
//
//   associate(project, board, opts)  -> {roles: [Role], notes}
//   propose(project, board, opts)    -> {moves: [Move], skipped: [...], notes, roles}
//   apply(project, board, proposal, {ids, vias})  -> moves applied (call inside one editor edit)
//   explain(role)                    -> "Decoupling for U3 pin 12 VDD (100 nF, 0402)"
//   headless(args, host)             -> the MCP tool place_support_components
// Role: {id, ref, kind, net, ground, value, farads, size, target: {id, ref, pin, pinName, net}, reason, manual}
// Move: {id, ref, kind, from: {x, y, angle, layer}, to: {x, y, angle, layer}, target, anchor, near, distance, far, via}
globalThis.WaffleSupportPlace = (() => {
  const A = () => globalThis.Waffle;
  const fail = m => { throw Error(m); };
  const Draw = () => globalThis.WafflePCBDraw || fail("Support placement needs the board drawing module (pcb-draw.js) for keep-outs.");
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const snap = (v, g = 0.05) => r4(Math.round(v / g) * g);
  // net-intent.js (isGround) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const GROUND_RE = /^(?:[ADPSC]?GND\w*|GND\w*|[AD]?VSS\w*|VSS\w*|0V|EARTH\w*|CHASSIS\w*)$/i;
  const GROUND = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isGround ? N.isGround(String(n ?? "")) : GROUND_RE.test(n); }};
  // net-intent.js (isRail) when loaded; this regex is the fallback for one release (docs/design/net-intent.md §15).
  const POWER_RE = /^(?:[+-]?\d+(?:[.,V]\d*)?V\w*|\+?\d+V\d*\w*|V(?:DD|CC|EE|BAT|BUS|IN|SYS|REF|IO|CORE|CAP)\w*|[AD]VDD\w*|[AD]VCC\w*|PWR\w*|VDD|VCC|P\d+V\d*\w*)$/i;
  const POWER = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isRail ? N.isRail(String(n ?? "")) : POWER_RE.test(n); }};
  const isGround = n => GROUND.test(String(n || ""));
  const isPowerName = n => !!n && !isGround(n) && POWER.test(String(n));
  const KINDS = ["decoupling", "bulk", "crystal", "load", "termination", "pullup", "pulldown", "connector"];
  const LABEL = {decoupling: "Decoupling", bulk: "Bulk decoupling", crystal: "Crystal", load: "Crystal load capacitor", termination: "Series termination",
    pullup: "Pull-up", pulldown: "Pull-down", connector: "Connector (board edge)", none: "No placement role"};
  const SETS = {decoupling: ["decoupling", "bulk"], terminations: ["termination"], support: ["crystal", "load", "decoupling", "bulk", "termination", "pullup", "pulldown", "connector"]};
  const DEFAULTS = {side: "same", termination: "source", connectors: false, maxDistance: 5, gap: 0.25, vias: false};

  // ------------------------------------------------------------------ values
  const MULT = {p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, R: 1, r: 1, "": 1};
  // "100 nF", "0.1uF", "4u7", "10k", "4R7" -> number (farads, ohms, ...), or NaN.
  function quantity(v) {
    const s = String(v ?? "").trim().replace(",", ".");
    let m = s.match(/^(\d+)([pnuµμmkKMGRr])(\d+)\b/);
    const q = (v, k) => Number((v * MULT[k]).toPrecision(12));
    if (m) return q(Number(m[1] + "." + m[3]), m[2]);
    m = s.match(/^(\d+(?:\.\d+)?|\.\d+)\s*([pnuµμmkKMG]?)/);
    return m ? q(Number(m[1]), m[2]) : NaN;
  }
  const farads = v => quantity(v);
  function showFarads(f) {
    if (!Number.isFinite(f)) return "";
    for (const [u, k] of [["µF", 1e-6], ["nF", 1e-9], ["pF", 1e-12]]) if (f >= k * 0.999) return +(f / k).toPrecision(3) + " " + u;
    return f + " F";
  }
  // Short package of a footprint name: 0402, 0603, SOT-23, ... else the name.
  const METRIC = {"0402": "01005", "0603": "0201", "1005": "0402", "1608": "0603", "2012": "0805", "3216": "1206", "3225": "1210", "5025": "2010", "6332": "2512"};
  function sizeOf(fp) {
    const n = String(fp?.name || "");
    let m = n.match(/^(?:CAP|RES|IND|LED|DIO|FUS|BEAD)[A-Z]*C(\d{4})X/i);
    if (m) return METRIC[m[1]] || m[1];
    m = n.match(/(?:^|[_\-\s])(01005|0201|0402|0603|0805|1206|1210|2010|2512)(?=$|[_\-\s])/) || n.match(/(SOT-?\d+(?:-\d)?|SOD-?\d+|3225|2520|2016|5032)/i);
    return m ? m[1] : n;
  }

  // ------------------------------------------------------------------ the board model
  const baseLink = l => { const s = String(l || ""), at = s.indexOf("@"); return at >= 0 ? s.slice(0, at) : s; };
  function courtyardBox(fp) {
    if (Array.isArray(fp?.courtyard) && fp.courtyard.length === 4 && fp.courtyard.every(Number.isFinite)) return fp.courtyard.slice();
    const b = A().bounds(A().symbolPoints(fp)) || [-0.5, -0.5, 0.5, 0.5];
    return [b[0] - 0.25, b[1] - 0.25, b[2] + 0.25, b[3] + 0.25];
  }
  function rotBox(b, angle) {
    const pts = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(p => A().rotate(p, angle || 0));
    return A().bounds(pts);
  }
  const worldBox = (local, x, y, angle) => { const b = rotBox(local, angle); return [b[0] + x, b[1] + y, b[2] + x, b[3] + y]; };
  const center = b => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  const hits = (a, b, gap = 0) => a[0] < b[2] + gap - 1e-9 && b[0] < a[2] + gap - 1e-9 && a[1] < b[3] + gap - 1e-9 && b[1] < a[3] + gap - 1e-9;
  function inside(poly, p) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  }
  const boxInside = (poly, b) => [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].every(p => inside(poly, p));

  function model(project, board) {
    const defs = new Map(project.library.map(d => [d.id, d])), sch = new Map();
    for (const d of project.documents) if (d.kind === "schematic") for (const i of d.items) if (i.kind === "part" && i.link) sch.set(i.link, {item: i, doc: d});
    const parts = [], byId = new Map(), nets = new Map();
    for (const it of board.items) {
      if (it.kind !== "part") continue;
      const def = defs.get(it.def), fp = Waffle.placedFootprint(defs, it, board);
      if (!fp) continue;
      const s = sch.get(baseLink(it.link)) || null, sdef = s ? defs.get(s.item.def) : (def.symbol ? def : defs.get(def.mirrorOf));
      const names = new Map();
      for (const p of sdef?.symbol?.pins || []) names.set(String(p.number), {name: String(p.name ?? ""), electrical: p.electrical});
      const pads = [];
      for (const pad of fp.pads || []) {
        const n = String(pad.number ?? "");
        if (!n || pad.thermalVia) continue;
        const net = it.pinNets && Object.prototype.hasOwnProperty.call(it.pinNets, n) ? it.pinNets[n] : (pad.net || "");
        if (pads.some(q => q.number === n)) continue;
        pads.push({number: n, net, local: [pad.x, pad.y], w: pad.w, h: pad.h, at: A().world([pad.x, pad.y], it), name: names.get(n)?.name || n, electrical: names.get(n)?.electrical});
      }
      const ref = String(it.ref || ""), prefix = (ref.match(/^[A-Za-z_]+/) || [""])[0].toUpperCase();
      const cat = String(def.category || sdef?.category || ""), dname = String(def.name || "") + " " + String(fp.name || "");
      let type = "other";
      if (/^(J|CN|CON|P|USB)$/.test(prefix) || /connector/i.test(cat) || /header|connector|receptacle/i.test(dname)) type = "connector";
      if (/^(Y|XTAL|XT|OSC)$/.test(prefix) || /frequency|crystal|resonator/i.test(cat + " " + dname)) type = "crystal";
      if (/^(U|IC)$/.test(prefix) && pads.length >= 3) type = "ic";
      if (pads.length === 2 && /^(R|RN|C|L|FB|BEAD|FL)$/.test(prefix)) type = prefix === "C" ? "cap" : prefix === "R" || prefix === "RN" ? "res" : "series";
      if (pads.length === 2 && type === "other" && /capacitor/i.test(cat + dname)) type = "cap";
      const local = courtyardBox(fp);
      const r = {id: it.id, item: it, ref, prefix, type, def, fp, sdef, sch: s, pads, local, box: worldBox(local, it.x, it.y, it.angle),
        value: String(it.value ?? ""), side: it.layer === "Bottom" ? "Bottom" : "Top", locked: it.locked === true};
      parts.push(r); byId.set(it.id, r);
      for (const p of pads) if (p.net) { if (!nets.has(p.net)) nets.set(p.net, []); nets.get(p.net).push({part: r, pad: p}); }
    }
    // Schematic positions of pins, for "drawn near" and pin names.
    for (const r of parts) {
      r.schPins = new Map();
      if (!r.sch) continue;
      const g = A().pins(r.sch.item, r.sdef, "schematic");
      for (const p of g) r.schPins.set(String(p.number), p.at);
    }
    return {project, board, defs, parts, byId, nets};
  }
  const powerish = (M, net) => isPowerName(net) || (!isGround(net) && (M.nets.get(net) || []).some(e => e.part.type === "ic" && e.pad.electrical === 7));
  const schDist = (a, b, pin) => {
    if (!a.sch || !b.sch) return 400;
    if (a.sch.doc.id !== b.sch.doc.id) return 1000 + Math.hypot(a.sch.item.x - b.sch.item.x, a.sch.item.y - b.sch.item.y) * 0.01;
    const at = pin != null && b.schPins.get(String(pin)) || [b.sch.item.x, b.sch.item.y];
    return Math.hypot(a.sch.item.x - at[0], a.sch.item.y - at[1]);
  };
  const target = (part, pad) => ({id: part.id, ref: part.ref, pin: pad.number, pinName: pad.name, net: pad.net});

  // ------------------------------------------------------------------ associations
  function associate(project, board, opts = {}) {
    const M = opts.model || model(project, board), roles = [], notes = [], taken = new Set();
    const over = board.sync?.support || {};
    const role = (r, kind, tgt, extra = {}) => {
      const x = Waffle.units.record({id: r.id, ref: r.ref, kind, value: r.value, size: sizeOf(r.fp), target: tgt, ...extra}, "reason");
      roles.push(x); taken.add(r.id); return x;
    };
    const ics = M.parts.filter(r => r.type === "ic"), byRef = new Map();
    for (const q of M.parts) if (!byRef.has(q.ref)) byRef.set(q.ref, q);
    // Manual overrides first.
    for (const r of M.parts) {
      const o = over[r.id];
      if (!o || typeof o !== "object") continue;
      if (o.kind === "none") { taken.add(r.id); continue; }
      if (!KINDS.includes(o.kind)) continue;
      const t = byRef.get(o.ref), pad = t?.pads.find(p => p.number === String(o.pin ?? ""));
      if (o.kind === "connector") { role(r, "connector", null, {manual: true, reason: "Set by hand."}); continue; }
      if (!t || !pad) { notes.push(r.ref + ": its placement role names " + (o.ref || "?") + " pin " + (o.pin ?? "?") + ", which is not on the board. Detected instead."); continue; }
      const g = r.pads.find(p => isGround(p.net)), other = r.pads.find(p => p !== g && p.net === pad.net) || r.pads.find(p => p !== g);
      role(r, o.kind, target(t, pad), {manual: true, net: other?.net || "", ground: g?.net || "", farads: farads(r.value), reason: "Set by hand in Properties."});
    }
    // Crystals: two signal pads that reach two pins of one IC.
    const crystals = [];
    for (const r of M.parts.filter(r => r.type === "crystal" && !taken.has(r.id))) {
      const sig = r.pads.filter(p => p.net && !isGround(p.net) && !isPowerName(p.net));
      const hitsIC = sig.map(p => (M.nets.get(p.net) || []).filter(e => e.part.type === "ic"));
      const common = ics.filter(ic => hitsIC.every(l => l.some(e => e.part === ic)));
      if (sig.length < 2 || !common.length) continue;
      const ic = common.sort((a, b) => schDist(r, a) - schDist(r, b) || natural(a.ref, b.ref))[0];
      const pins = sig.map(p => (M.nets.get(p.net) || []).find(e => e.part === ic).pad);
      const x = role(r, "crystal", target(ic, pins[0]), {pins: pins.map(p => p.number), net: sig[0].net,
        reason: "Its pads " + sig.map(p => p.number).join(" and ") + " reach " + ic.ref + " pins " + pins.map(p => p.number + " " + p.name).join(" and ") + " (oscillator)."});
      crystals.push({r, ic, x, sig});
    }
    // Two-pin parts.
    const two = M.parts.filter(r => r.pads.length === 2 && !taken.has(r.id) && ["cap", "res", "series"].includes(r.type));
    // Crystal load capacitors.
    for (const c of two.filter(r => r.type === "cap")) {
      const g = c.pads.find(p => isGround(p.net)), o = c.pads.find(p => p !== g);
      if (!g || !o?.net) continue;
      const x = crystals.find(k => k.sig.some(p => p.net === o.net));
      if (!x) continue;
      const pad = x.r.pads.find(p => p.net === o.net);
      role(c, "load", target(x.r, pad), {net: o.net, ground: g.net, farads: farads(c.value),
        reason: "Capacitor from " + o.net + " (crystal " + x.r.ref + " pad " + pad.number + ") to " + g.net + "."});
    }
    // Decoupling and bulk: a capacitor between an IC power-pin net and ground.
    const caps = [];
    for (const c of two.filter(r => r.type === "cap" && !taken.has(r.id))) {
      const g = c.pads.find(p => isGround(p.net)), pw = c.pads.find(p => p !== g && p.net && powerish(M, p.net));
      if (!g || !pw) continue;
      const pins = [];
      for (const e of M.nets.get(pw.net) || []) if (e.part.type === "ic") pins.push(e);
      if (!pins.length) continue;
      caps.push({c, g, pw, pins, f: farads(c.value)});
    }
    const load = new Map(), bulkLoad = new Map(), key = e => e.part.id + "/" + e.pad.number;
    // The capacitors nearest their IC on the schematic choose first; smaller values first.
    for (const x of caps) {
      let best = Infinity;
      for (const e of x.pins) { const d = schDist(x.c, e.part, e.pad.number); if (d < best) best = d; }
      x.near = best;
    }
    const small = caps.filter(x => !(x.f >= 1e-6)), bulk = caps.filter(x => x.f >= 1e-6);
    small.sort((a, b) => a.near - b.near || (a.f || 0) - (b.f || 0) || natural(a.c.ref, b.c.ref));
    for (const x of small) {
      let best = null;
      for (const e of x.pins) {
        const cost = schDist(x.c, e.part, e.pad.number) + 25 * (load.get(key(e)) || 0);
        if (!best || cost < best.cost - 1e-9 || Math.abs(cost - best.cost) < 1e-9 && natural(e.part.ref + "." + e.pad.number, best.e.part.ref + "." + best.e.pad.number) < 0) best = {e, cost};
      }
      load.set(key(best.e), (load.get(key(best.e)) || 0) + 1);
      const d = schDist(x.c, best.e.part, best.e.pad.number);
      role(x.c, "decoupling", target(best.e.part, best.e.pad), {net: x.pw.net, ground: x.g.net, farads: x.f,
        reason: ["Capacitor between " + x.pw.net + " and " + x.g.net + "; ", d < 1000 ? ["drawn ", Waffle.units.length(d, 0), " from this pin on " + (x.c.sch?.doc.name || "the same sheet")] : "on another sheet than the IC", "."]});
    }
    for (const x of bulk.sort((a, b) => a.near - b.near || natural(a.c.ref, b.c.ref))) {
      let best = null;
      for (const e of x.pins) {
        const cost = schDist(x.c, e.part, e.pad.number) + 40 * (bulkLoad.get(key(e)) || 0);
        if (!best || cost < best.cost - 1e-9) best = {e, cost};
      }
      bulkLoad.set(key(best.e), (bulkLoad.get(key(best.e)) || 0) + 1);
      role(x.c, "bulk", target(best.e.part, best.e.pad), {net: x.pw.net, ground: x.g.net, farads: x.f,
        reason: "Bulk capacitor (" + showFarads(x.f) + ") on " + x.pw.net + "; placed behind the smaller capacitors of this pin."});
    }
    // Pull-ups and pull-downs: a resistor from a signal to a power net or ground.
    for (const r of two.filter(r => r.type === "res" && !taken.has(r.id))) {
      const rail = r.pads.find(p => isGround(p.net) || powerish(M, p.net)), sig = r.pads.find(p => p !== rail);
      if (!rail || !sig?.net || isGround(sig.net) || powerish(M, sig.net)) continue;
      const ends = (M.nets.get(sig.net) || []).filter(e => e.part !== r && e.part.type === "ic");
      if (!ends.length) continue;
      const e = ends.sort((a, b) => schDist(r, a.part, a.pad.number) - schDist(r, b.part, b.pad.number) || natural(a.part.ref, b.part.ref))[0];
      const down = isGround(rail.net);
      role(r, down ? "pulldown" : "pullup", target(e.part, e.pad), {net: sig.net, ground: rail.net,
        reason: "Resistor from " + sig.net + " to " + rail.net + "; " + e.part.ref + " pin " + e.pad.number + " " + e.pad.name + " is on " + sig.net + "."});
    }
    // Series terminations: both nets point to point (the part and one other pin each).
    // Driver rank: an output pin, then I/O, passive or unknown pins, a connector (driven off the
    // board), then an input pin (never the driver).
    const rank = e => e.part.type === "ic" ? (e.pad.electrical === 2 ? 3 : e.pad.electrical === 1 || e.pad.electrical === 3 ? 2 : e.pad.electrical === 0 ? 0 : 1.5) : e.part.type === "connector" ? 0.5 : 0.25;
    for (const r of two.filter(r => !taken.has(r.id))) {
      if (r.pads.some(p => !p.net || isGround(p.net) || powerish(M, p.net))) continue;
      const ends = r.pads.map(p => (M.nets.get(p.net) || []).filter(e => e.part !== r));
      if (ends.some(l => l.length !== 1)) continue;
      const [a, b] = ends.map(l => l[0]);
      if (a.part.type !== "ic" && b.part.type !== "ic") continue;
      const drv = rank(a) > rank(b) || rank(a) === rank(b) && schDist(r, a.part, a.pad.number) <= schDist(r, b.part, b.pad.number) ? a : b, rcv = drv === a ? b : a;
      const at = opts.termination === "receiver" && rcv.part.type === "ic" ? rcv : drv;
      role(r, "termination", target(at.part, at.pad), {net: at.pad.net, other: target(drv === at ? rcv.part : drv.part, drv === at ? rcv.pad : drv.pad), driver: drv === at,
        reason: "In series between " + a.part.ref + " pin " + a.pad.number + " and " + b.part.ref + " pin " + b.pad.number + "; " + drv.part.ref + " drives (" +
          (drv.pad.electrical === 2 ? "output pin" : rcv.pad.electrical === 0 ? rcv.part.ref + " pin " + rcv.pad.number + " is an input" : drv.part.type === "ic" && rcv.part.type !== "ic" ? "the IC side" : "nearest on the schematic") + ")."});
    }
    if (opts.connectors) for (const r of M.parts.filter(r => r.type === "connector" && !taken.has(r.id))) role(r, "connector", null, {reason: "Connector: snapped to the nearest board edge."});
    roles.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || natural(a.target?.ref || "", b.target?.ref || "") || natural(a.ref, b.ref));
    return {roles, notes, model: M};
  }
  function explain(r) {
    if (!r) return "";
    const what = r.kind === "decoupling" || r.kind === "bulk" || r.kind === "load" ? [showFarads(r.farads ?? farads(r.value)), r.size] : [r.value, r.size];
    const tail = " (" + what.filter(Boolean).join(", ") + ")";
    if (r.kind === "connector") return "Connector: snapped to the board edge" + tail;
    const t = r.target, pin = t ? t.ref + " pin " + t.pin + (t.pinName && t.pinName !== t.pin ? " " + t.pinName : "") : "";
    switch (r.kind) {
      case "decoupling": return "Decoupling for " + pin + tail;
      case "bulk": return "Bulk decoupling for " + pin + tail;
      case "crystal": return "Crystal for " + t.ref + " pins " + (r.pins || [t.pin]).join(" and ") + tail;
      case "load": return "Load capacitor for crystal " + t.ref + " pad " + t.pin + tail;
      case "termination": return "Series termination at " + pin + (r.driver === false ? " (receiver)" : " (driver)") + tail;
      case "pullup": return "Pull-up for " + pin + " to " + r.ground + tail;
      case "pulldown": return "Pull-down for " + pin + " to " + r.ground + tail;
    }
    return LABEL[r.kind] || r.kind;
  }

  // ------------------------------------------------------------------ placement
  function prefsOf(board, opts = {}) {
    const p = {...DEFAULTS, ...(board.sync?.place || {})};
    for (const k of Object.keys(DEFAULTS)) if (opts[k] !== undefined) p[k] = opts[k];
    p.maxDistance = Math.max(0.5, Math.min(50, +p.maxDistance || DEFAULTS.maxDistance));
    p.gap = Math.max(0, Math.min(5, +p.gap || 0));
    return p;
  }
  // Copper (tracks, vias, arcs) that touches a part's pads: such parts are never moved.
  function copperOn(board, M) {
    const out = new Set(), padEntries = [], netSet = new Set();
    for (const r of M.parts) for (const p of r.pads) if (p.net) {
      const m = Math.max(p.w, p.h) / 2 + 0.05;
      if (!Number.isFinite(m)) continue;
      netSet.add(p.net);
      padEntries.push({r, p, m, box: [p.at[0] - m - 1e-9, p.at[1] - m - 1e-9, p.at[0] + m + 1e-9, p.at[1] + m + 1e-9]});
    }
    if (!padEntries.length) return out;
    const padIndex = globalThis.WaffleSpatial.create(padEntries, e => e.box, 2);
    for (const i of board.items) {
      if (!i.net || !netSet.has(i.net) || !(i.kind === "track" || i.kind === "via" || i.kind === "arc")) continue;
      const pts = i.kind === "via" ? [[i.x, i.y]] : (i.points || [[i.x, i.y]]);
      for (const pt of pts) {
        if (!Array.isArray(pt)) continue;
        for (const e of padIndex.query([pt[0], pt[1], pt[0], pt[1]])) {
          if (e.p.net === i.net && !out.has(e.r.id) && Math.abs(pt[0] - e.p.at[0]) <= e.m && Math.abs(pt[1] - e.p.at[1]) <= e.m) out.add(e.r.id);
        }
      }
    }
    return out;
  }
  // Outward direction of a pad from its part, snapped to an axis.
  function outward(part, at) {
    const c = center(part.box), dx = at[0] - c[0], dy = at[1] - c[1];
    const b = part.box, w = b[2] - b[0], h = b[3] - b[1];
    // Distance to each side relative to its size picks the side the pin sits on.
    const fx = w ? dx / (w / 2) : 0, fy = h ? dy / (h / 2) : 0;
    return Math.abs(fx) >= Math.abs(fy) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dy) || 1];
  }
  const angleOf = v => Math.atan2(v[1], v[0]) * 180 / Math.PI;
  const norm = a => ((Math.round(a / 90) * 90) % 360 + 360) % 360;
  // Local pad positions, mirrored for the bottom side (board-edit.js mirrors footprints about Y).
  const localPads = (r, side) => r.pads.map(p => ({...p, local: side !== r.side ? [-p.local[0], p.local[1]] : p.local}));
  const localBox = (r, side) => side !== r.side ? [-r.local[2], r.local[1], -r.local[0], r.local[3]] : r.local;

  function propose(project, board, opts = {}) {
    const P = prefsOf(board, opts), kinds = new Set(opts.kinds || SETS[opts.set || "support"] || SETS.support);
    const asc = associate(project, board, {termination: P.termination, connectors: P.connectors && kinds.has("connector")});
    const M = asc.model, outline = Array.isArray(board.outline) && board.outline.length >= 3 ? board.outline : null;
    const copper = copperOn(board, M), skipped = [], notes = [...asc.notes];
    let roles = asc.roles.filter(r => kinds.has(r.kind));
    // Scope: the given parts (support parts, or ICs whose support parts move), else everything unplaced.
    const ids = opts.ids?.length ? new Set(opts.ids) : null;
    if (ids) roles = roles.filter(r => ids.has(r.id) || (r.target && ids.has(r.target.id)));
    else if (opts.scope !== "all") roles = roles.filter(r => { const p = M.byId.get(r.id); return !outline || !boxInside(outline, p.box); });
    const moving = new Set();
    for (const r of roles) {
      const p = M.byId.get(r.id);
      if (p.locked) { skipped.push({id: r.id, ref: r.ref, reason: "locked"}); continue; }
      if (copper.has(r.id)) { skipped.push({id: r.id, ref: r.ref, reason: "routed copper"}); continue; }
      moving.add(r.id);
    }
    roles = roles.filter(r => moving.has(r.id));
    // Obstacles per side: every part that stays put, plus copper near the targets.
    const obstacles = {Top: [], Bottom: []};
    const staying = M.parts.filter(p => !moving.has(p.id));
    for (const p of staying) obstacles[p.side].push(p.box);
    const near = roles.map(r => r.target && M.byId.get(r.target.id)?.box).filter(Boolean);
    if (near.length) {
      const zone = near.reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]).map((v, i) => v + (i < 2 ? -15 : 15));
      for (const i of board.items) {
        if (i.kind === "via") { const b = [i.x - i.diameter / 2, i.y - i.diameter / 2, i.x + i.diameter / 2, i.y + i.diameter / 2]; if (hits(b, zone)) { obstacles.Top.push(b); obstacles.Bottom.push(b); } continue; }
        if (i.kind !== "track" || !Array.isArray(i.points)) continue;
        const side = i.layer === "Bottom" ? "Bottom" : i.layer === "Top" ? "Top" : null, w = (i.width || 0.15) / 2;
        for (let k = 1; k < i.points.length; k++) {
          const a = i.points[k - 1], b = i.points[k], bb = [Math.min(a[0], b[0]) - w, Math.min(a[1], b[1]) - w, Math.max(a[0], b[0]) + w, Math.max(a[1], b[1]) + w];
          if (!hits(bb, zone)) continue;
          if (side) obstacles[side].push(bb);
        }
      }
    }
    // Keep-outs that stay put: the board's and those in the footprints that do not move (WafflePCBDraw.boardKeepouts,
    // the DRC's reader). A part that moves takes its own along (carried), and they hold off the parts in M.bodies.
    const SP = globalThis.WaffleSpatial;
    const obsIndex = {Top: SP.create(obstacles.Top, b => b, 4), Bottom: SP.create(obstacles.Bottom, b => b, 4)};
    const obsRank = {Top: obstacles.Top.length, Bottom: obstacles.Bottom.length};
    M.keepouts = Draw().boardKeepouts(board, M.defs, staying.map(p => p.item));
    M.bodies = staying.map(p => ({part: p, side: p.side, box: p.box}));
    M.keepoutIndex = SP.create(M.keepouts, k => k.box, 4); M.keepoutRank = M.keepouts.length;
    M.bodyIndex = SP.create(M.bodies, b => b.box, 4); M.bodyRank = M.bodies.length;
    const moves = [], order = {crystal: 0, load: 1, decoupling: 2, bulk: 3, termination: 4, pullup: 5, pulldown: 5, connector: 6};
    // Per pin: smaller capacitors first, so the smallest value sits closest.
    roles.sort((a, b) => order[a.kind] - order[b.kind] || natural(a.target?.ref || "", b.target?.ref || "") || natural(a.target?.pin || "", b.target?.pin || "") ||
      (a.farads ?? 0) - (b.farads ?? 0) || natural(a.ref, b.ref));
    const placed = new Map();
    for (const r of roles) {
      const part = M.byId.get(r.id);
      const m = r.kind === "connector" ? edgeMove(M, part, outline, obsIndex, P) : place(M, part, r, obsIndex, P, placed, outline);
      if (!m) { skipped.push({id: r.id, ref: r.ref, reason: "no room"}); continue; }
      m.kind = r.kind; m.role = r; m.text = explain(r);
      m.far = m.distance != null && m.distance > P.maxDistance + 1e-6;
      moves.push(m); obsIndex[m.to.layer].insert(m.box, obsRank[m.to.layer]++); placed.set(r.id, m);
      const body = {part, side: m.to.layer, box: m.box};
      M.bodies.push(body); M.bodyIndex.insert(body, M.bodyRank++);
      for (const k of carried(M, part, m.to.layer, m.to)) { M.keepouts.push(k); M.keepoutIndex.insert(k, M.keepoutRank++); }
    }
    const far = moves.filter(m => m.far);
    if (far.length) notes.push([far.length + " part" + (far.length === 1 ? " is" : "s are") + " farther than ", P.maxDistance, " from " + (far.length === 1 ? "its" : "their") + " pin: " + far.map(m => m.ref).join(", ") + "."]);
    for (const s of skipped.filter(s => s.reason !== "no room")) notes.push(s.ref + " was not moved: " + (s.reason === "locked" ? "it is locked." : "routed copper is connected to it."));
    return {moves, skipped, notes: A().units.record(notes, ...notes.keys()), roles: asc.roles, prefs: P};
  }
  // Where a support part goes: its near pad as close as possible to the anchor (the target pin),
  // outside the target part's courtyard (same side), or under the pin (opposite side).
  // A part as this proposal leaves it (a target placed earlier in the same run, e.g. a crystal).
  function posed(part, m) {
    if (!m) return part;
    const it = {...part.item, x: m.to.x, y: m.to.y, angle: m.to.angle}, side = m.to.layer;
    const pads = localPads(part, side).map(p => ({...p, at: A().world(p.local, it)}));
    return {...part, item: it, side, pads, box: m.box};
  }
  function place(M, part, r, obstacles, P, placed, outline) {
    const t = posed(M.byId.get(r.target.id), placed.get(r.target.id));
    if (!t) return null;
    const tpad = t.pads.find(p => p.number === r.target.pin) || t.pads[0];
    let anchor = tpad.at, dir = outward(t, anchor);
    if (r.kind === "crystal") {
      const pins = (r.pins || []).map(n => t.pads.find(p => p.number === n)).filter(Boolean);
      if (pins.length) { anchor = [pins.reduce((s, p) => s + p.at[0], 0) / pins.length, pins.reduce((s, p) => s + p.at[1], 0) / pins.length]; dir = outward(t, anchor); }
    }
    const side = P.side === "opposite" && r.kind !== "crystal" ? (t.side === "Top" ? "Bottom" : "Top") : t.side;
    const pads = localPads(part, side), box0 = localBox(part, side);
    // Which pad faces the target: the pad on the target's net (decoupling: the power pad).
    let nearPad = pads.find(p => p.net && p.net === tpad.net) || pads.find(p => p.net && !isGround(p.net)) || pads[0];
    if (r.kind === "load") nearPad = pads.find(p => p.net === r.net) || nearPad;
    const farPad = pads.find(p => p !== nearPad && !(r.kind === "crystal" && !isGround(p.net))) || pads.find(p => p !== nearPad);
    const angles = [];
    if (r.kind === "crystal") angles.push(0, 90, 180, 270);
    else if (farPad) {
      // The far pad (ground, or the other end) points away from the target on the same side,
      // and toward the inside of the target under it on the opposite side.
      const want = side === t.side ? dir : [-dir[0], -dir[1]];
      const v = [farPad.local[0] - nearPad.local[0], farPad.local[1] - nearPad.local[1]];
      const a = norm(angleOf(want) - angleOf(v));
      angles.push(a, norm(a + 90), norm(a - 90), norm(a + 180));
    } else angles.push(part.item.angle || 0);
    const tb = t.box, gap = P.gap, cands = [];
    const pinsFor = r.kind === "crystal" ? (r.pins || []).map(n => t.pads.find(p => p.number === n)).filter(Boolean) : null;
    for (const angle of angles) {
      const lb = rotBox(box0, angle), np = A().rotate(nearPad.local, angle);
      const offsets = [0];
      for (let s = 0.25; s <= 8.0001; s += 0.25) offsets.push(r4(s), r4(-s));
      for (let row = 0; row < 6; row++) {
        for (const t2 of offsets) {
          let x, y;
          if (side !== t.side) {
            // Under the pin: the near pad right below the target pad, the part extending inward.
            x = anchor[0] - np[0] - dir[0] * row * (lb[2] - lb[0] + gap) + (dir[0] ? 0 : t2);
            y = anchor[1] - np[1] - dir[1] * row * (lb[3] - lb[1] + gap) + (dir[1] ? 0 : t2);
          } else if (dir[0] > 0) { x = tb[2] + gap - lb[0] + row * (lb[2] - lb[0] + gap); y = anchor[1] - np[1] + t2; }
          else if (dir[0] < 0) { x = tb[0] - gap - lb[2] - row * (lb[2] - lb[0] + gap); y = anchor[1] - np[1] + t2; }
          else if (dir[1] > 0) { y = tb[3] + gap - lb[1] + row * (lb[3] - lb[1] + gap); x = anchor[0] - np[0] + t2; }
          else { y = tb[1] - gap - lb[3] - row * (lb[3] - lb[1] + gap); x = anchor[0] - np[0] + t2; }
          x = snap(x); y = snap(y);
          const near = [x + np[0], y + np[1]];
          let cost = Math.hypot(near[0] - anchor[0], near[1] - anchor[1]);
          if (pinsFor) {
            // A crystal: each signal pad to its IC pin.
            cost = 0;
            for (const ip of pinsFor) { const cp = pads.find(p => p.net === ip.net); if (cp) { const q = A().rotate(cp.local, angle); cost += Math.hypot(x + q[0] - ip.at[0], y + q[1] - ip.at[1]); } }
          }
          cost += (angle === angles[0] ? 0 : 0.35) + row * 0.01;
          cands.push({x, y, angle, cost, near, lb});
        }
      }
    }
    cands.sort((a, b) => a.cost - b.cost);
    const obs = obstacles[side], inOutline = outline && boxInside(outline, t.box);
    for (const c of cands) {
      const box = [c.x + c.lb[0], c.y + c.lb[1], c.x + c.lb[2], c.y + c.lb[3]];
      if (side === t.side && hits(box, tb, gap - 1e-6)) continue;
      if (obs.query([box[0] - gap, box[1] - gap, box[2] + gap, box[3] + gap]).some(o => hits(box, o, gap))) continue;
      if (inOutline && !boxInside(outline, box)) continue;
      if (keptOut(M, part, side, box, c)) continue;
      const it = part.item, angle = side === part.side ? c.angle : c.angle;
      let via = r.kind === "decoupling" || r.kind === "bulk" ? viaFor(part, pads, nearPad, c, side === t.side ? dir : [-dir[0], -dir[1]], r.ground) : null;
      if (via && viaKeptOut(M, via)) via = null;
      return {id: part.id, ref: part.ref, from: {x: it.x, y: it.y, angle: it.angle || 0, layer: part.side}, to: {x: c.x, y: c.y, angle, layer: side},
        target: r.target, anchor: anchor.map(r4), near: c.near.map(r4), distance: r4(Math.hypot(c.near[0] - anchor[0], c.near[1] - anchor[1])), box: box.map(r4), via};
    }
    return null;
  }
  // Keep-outs (WafflePCBDraw): one holds a part off when it restricts a kind the part's footprint holds on
  // the keep-out's layers (keepoutHoldsPart), and a suggested via when it restricts vias.
  function holds(M, k, part, side) {
    const kinds = (part.keepoutKinds ??= {})[side] ??= new Map();
    return Draw().keepoutHoldsPart(k, side === part.side ? part.item : {...part.item, layer: side}, M.defs, M.board, kinds);
  }
  // A part at `to` on `side` (courtyard `box`) is kept out when a keep-out holds it off, or when one of its own
  // holds off a part that stays put or moved before it, or covers free copper it restricts (keepoutCopperTest, the
  // DRC's decision; built on the first part that carries a keep-out).
  function keptOut(M, part, side, box, to) {
    if (M.keepoutIndex.query(box).some(k => hits(box, k.box) && holds(M, k, part, side))) return true;
    return carried(M, part, side, to).some(k => M.bodyIndex.query(k.box).some(b => b.part !== part && hits(k.box, b.box) && holds(M, k, b.part, b.side)) ||
      (M.copper ??= Draw().keepoutCopperTest(M.board, M.defs))(k.k, k.layers, k.box));
  }
  // A moving part's own keep-outs where `to` puts them: its footprint's (WafflePCBDraw.footprintKeepouts) in its own
  // frame, mirrored with it to the other side (as a flip mirrors its footprint), then turned and moved.
  function carried(M, part, side, to) {
    const local = part.keeps ??= Draw().footprintKeepouts({...part.item, x: 0, y: 0, angle: 0}, M.defs, M.board);
    if (!local.length) return local;
    const flip = side !== part.side, inner = flip ? WaffleBoardEdit.innerCount(M.board, M.defs) : 0;
    return local.map(({k, box: b, layers}) => ({k, box: worldBox(flip ? [-b[2], b[1], -b[0], b[3]] : b, to.x, to.y, to.angle),
      layers: flip && layers !== "all" ? layers.map(l => A().pcbMirror.layer(l, inner)) : layers}));
  }
  function viaKeptOut(M, v) {
    const vb = [v.at[0] - v.diameter / 2, v.at[1] - v.diameter / 2, v.at[0] + v.diameter / 2, v.at[1] + v.diameter / 2];
    return M.keepoutIndex.query(vb).some(k => A().keepoutBlocks(k.k, "via") && hits(vb, k.box)) || regionForbids(M, v);
  }
  // Does a flex region, a bend or a region without an outer layer forbid through via v (region-limits.js)?
  function regionForbids(M, v) {
    if (M.regionLimits === undefined) M.regionLimits = globalThis.WaffleRegionLimits.of(M.board, M.defs) || null;
    const limits = M.regionLimits;
    if (!limits) return false;
    M.ruleResolver ??= globalThis.WaffleRules.resolver(M.board, {project: M.project, defs: M.defs});
    return !!limits.viaDenial(limits.vias(M.ruleResolver, v.net, 0, 127), v.at, v.diameter / 2, v.drill / 2);
  }
  // A suggested ground via just beyond the ground pad, along the outward direction.
  function viaFor(part, pads, nearPad, c, dir, ground) {
    const g = pads.find(p => p !== nearPad && p.net === ground);
    if (!g || !ground) return null;
    const q = A().rotate(g.local, c.angle), reach = Math.max(g.w, g.h) / 2 + 0.55;
    return {at: [snap(c.x + q[0] + dir[0] * reach), snap(c.y + q[1] + dir[1] * reach)], net: ground, diameter: 0.6, drill: 0.3};
  }
  function edgeMove(M, part, outline, obstacles, P) {
    if (!outline) return null;
    const ob = A().bounds(outline), b = part.box, c = center(b), it = part.item;
    const d = [c[0] - ob[0], ob[2] - c[0], c[1] - ob[1], ob[3] - c[1]], k = d.indexOf(Math.min(...d));
    const dx = k === 0 ? ob[0] - b[0] : k === 1 ? ob[2] - b[2] : 0, dy = k === 2 ? ob[1] - b[1] : k === 3 ? ob[3] - b[3] : 0;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return null;
    const box = [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy];
    const to = {x: snap(it.x + dx), y: snap(it.y + dy), angle: it.angle || 0, layer: part.side};
    const gap = P.gap;
    if (obstacles[part.side].query([box[0] - gap, box[1] - gap, box[2] + gap, box[3] + gap]).some(o => hits(box, o, gap)) || keptOut(M, part, part.side, box, to)) return null;
    return {id: part.id, ref: part.ref, from: {x: it.x, y: it.y, angle: it.angle || 0, layer: part.side}, to,
      target: null, anchor: null, near: null, distance: null, box: box.map(r4), via: null};
  }

  // ------------------------------------------------------------------ apply
  function apply(project, board, proposal, o = {}) {
    const only = o.ids ? new Set(o.ids) : null, byId = new Map(board.items.map(i => [i.id, i]));
    const free = proposal.moves.filter(m => (!only || only.has(m.id)) && byId.get(m.id)?.kind === "part" && !A().locks.is(byId.get(m.id)));
    const touched = WaffleBoardEdit.place(board, project, free.map(m => ({id: m.id, to: {...m.to, side: m.to.layer}})));
    const vias = !o.vias ? [] : free.filter(m => m.via).map(({via}) => ({id: A().id(), kind: "via", x: via.at[0], y: via.at[1], diameter: via.diameter, drill: via.drill, layer: "Multi", net: via.net}));
    board.items.push(...vias); touched.items.push(...vias);
    return {moved: free.length, vias: vias.length, touched};
  }
  // Store a manual association (or "none", or null to go back to automatic).
  // What a stored association or preference changes, for the undo journal: the board's sync record.
  const SYNC = board => [{doc: board, items: [], fields: ["sync"]}];
  function setOverride(board, partId, value) {
    const sync = board.sync && typeof board.sync === "object" ? board.sync : (board.sync = {});
    const s = {...(sync.support || {})};
    if (value == null) delete s[partId]; else s[partId] = value;
    if (Object.keys(s).length) sync.support = s; else delete sync.support;
    if (!Object.keys(sync).length) delete board.sync;
  }
  function setPrefs(board, prefs) {
    const sync = board.sync && typeof board.sync === "object" ? board.sync : (board.sync = {});
    const p = {...(sync.place || {})};
    for (const k of Object.keys(DEFAULTS)) if (prefs[k] !== undefined) p[k] = prefs[k];
    sync.place = p;
  }

  // ------------------------------------------------------------------ MCP (headless)
  function summary(prop, refOf, limit = 200) {
    return {
      moves: prop.moves.slice(0, limit).map(m => ({id: m.id, kind: m.kind, from: m.from, to: m.to, distance_mm: m.distance, far: !!m.far,
        target: m.target ? {id: m.target.id, pin: m.target.pin} : null, via: m.via ? {at: m.via.at} : null,
        untrusted_design_text: {ref: m.ref, target: m.target ? m.target.ref : null, pin_name: m.target?.pinName ?? null, net: m.target?.net ?? null, text: m.text}})),
      skipped: prop.skipped.map(s => ({id: s.id, reason: s.reason, untrusted_design_text: {ref: s.ref}})),
      counts: Object.fromEntries(KINDS.map(k => [k, prop.moves.filter(m => m.kind === k).length]).filter(([, v]) => v)),
      untrusted_design_text: {notes: prop.notes}, prefs: prop.prefs, truncated: Math.max(0, prop.moves.length - limit)
    };
  }
  function headless(a, h) {
    const planOnly = a.mode === "plan", p = planOnly ? h.project() : h.mutable(), board = h.board(p, a.document_id);
    // Components by ID or designator (Waffle.findPart): one that is not on the board is refused, not skipped.
    const ids = [...new Set((a.components || []).map(c => globalThis.Waffle.findPart(board, c, "components").id))];
    const prop = propose(p, board, {set: a.set || "support", kinds: a.kinds, ids, scope: a.scope, side: a.side, termination: a.termination, connectors: a.connectors,
      maxDistance: a.max_distance_mm, gap: a.gap_mm});
    let applied = {moved: 0, vias: 0};
    if (!planOnly && prop.moves.length) { applied = apply(p, board, prop, {vias: !!a.vias}); if (applied.moved) h.touched(); }
    return {document_id: board.id, mode: planOnly ? "plan" : a.mode || "proposal", moved: applied.moved, vias: applied.vias, ...summary(prop)};
  }

  const api = {KINDS, LABEL, SETS, DEFAULTS, associate, propose, apply, explain, setOverride, setPrefs, prefsOf, headless, quantity, showFarads, sizeOf, isGround, isPowerName,
    SYNC}; // SYNC: shared with support-placement-ui.js
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  return api;
})();
