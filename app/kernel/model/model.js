"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
globalThis.Waffle = (() => {
  const Host = globalThis.WaffleKernelHost;
  if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
  if (!globalThis.WaffleUUID && typeof require === "function") require("../../shared/encoding-crypto/uuid-v7.js");
  if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
  if (!globalThis.WaffleLayers && typeof require === "function") require("./layers.js");
  if (!globalThis.WafflePackedBoard && typeof require === "function") require("./packed-board.js");
  if (!globalThis.WaffleSchSemantics && typeof require === "function") require("./sch-semantics.js");
  const Sem = globalThis.WaffleSchSemantics, G = () => globalThis.WaffleGeometry;
  const obj = Host.isPlain, str = s => typeof s === "string";
  const xy = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const point = p => Array.isArray(p) && p.length === 2 && p.every(xy);
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0, clone = value => JSON.parse(JSON.stringify(value));
  let allocateId = globalThis.WaffleUUID.next, closedPort = null;
  const id = () => allocateId();
  function withRevisionIds(digest, read) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw Error("Invalid history snapshot digest.");
    const prev = allocateId, prefix = "history-" + digest + "-"; let seq = 0;
    allocateId = () => prefix + (++seq).toString(36);
    try { return read(); } finally { allocateId = prev; }
  }
  function readJSON(text, what, reviver) {
    let value = null;
    try { value = JSON.parse(String(text).replace(/^\uFEFF/, ""), reviver); } catch { /* silent: probe: refused below */ }
    if (value === null || typeof value !== "object") throw Error("This is not a valid " + what + ".");
    return value;
  }
  function freeBuffer(buffer) {
    if (!buffer.byteLength) return;
    if (buffer.transfer) { buffer.transfer(0); return; }
    if (typeof MessageChannel !== "function") return;
    if (!closedPort) { const {port1, port2} = new MessageChannel(); port2.close(); closedPort = port1; }
    closedPort.postMessage(buffer, [buffer]);
  }
  const padCornerRatio = p => Number.isFinite(p?.roundrectRadiusRatio) ? Math.max(0, Math.min(.5, p.roundrectRadiusRatio)) : .18;
  function padNumericSpec(field) {
    if (field === "angle" || field === "slotAngle") return {unit: "deg", period: 360, positiveWrap: true, ...(field === "slotAngle" ? {omitZero: true} : null)};
    if (["w", "h", "drill", "slotLength"].includes(field)) return {unit: "mm", storageUnit: "mm", nanometres: true, min: field === "drill" || field === "slotLength" ? 0 : .001, max: 1e7, omitZero: field === "drill" || field === "slotLength"};
  }
  function padDimensions(pad, field, value) {
    const next = {...pad, [field]: value}, maxLand = next.w > 0 && next.h > 0 ? Math.min(next.w, next.h) : Infinity;
    const drill = next.drill > 0 ? (next.holeOnly ? next.drill : Math.min(next.drill, maxLand)) : 0;
    if (drill > 0) {
      next.drill = drill; next.layer = "Multi";
      if (next.slotLength > drill) { const a = Number.isFinite(next.slotAngle) ? ((next.slotAngle % 360) + 360) % 360 || 0 : 0; if (a) next.slotAngle = a; else delete next.slotAngle; }
      else { delete next.slotLength; delete next.slotAngle; }
    } else {
      delete next.slotLength; delete next.slotAngle; delete next.holeOnly; delete next.plated;
      if (field === "drill") { delete next.drill; if (next.layer === "Multi") next.layer = "Top"; }
    }
    return next;
  }
  // ---- Part parameters & population ----
  const clean = v => { const s = String(v ?? ""); return /[^\S ]|  |^ | $/.test(s) ? s.replace(/\s+/g, " ").trim() : s; };
  const upper = v => clean(v).toUpperCase(), paramKey = k => upper(k).replace(/[_\s]+/g, " ");
  const FIELD_KEYS = {
    mpn: /^(MPN|MFR\.? ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)|MANUFACTURER ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)( ?1)?|MFG ?(PART ?(NUMBER|NO\.?|#)|PN))$/,
    manufacturer: /^(MANUFACTURER( ?1)?|MANUFACTURER NAME|MFR\.?|MFG)$/, supplier: /^SUPPLIER( ?1)?$/,
    supplierPn: /^(SUPPLIER ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)( ?1)?|LCSC( ?(PART ?(NUMBER|NO\.?|#)?|PN|#))?|JLC(PCB)?( ?(PART ?(NUMBER|NO\.?|#)?|PN|#))?)$/
  };
  const purchasingField = key => { for (const f in FIELD_KEYS) if (FIELD_KEYS[f].test(key)) return f; };
  const fieldOf = params => { const out = {mpn: "", manufacturer: "", supplier: "", supplierPn: ""}; for (const k of Object.keys(params)) { const f = purchasingField(k); if (f && !out[f] && params[k]) out[f] = params[k]; } return out; };
  const codePointOrder = (a, b) => { for (let i = 0; ; i++) { const x = a.codePointAt(i), y = b.codePointAt(i); if (x !== y) return x === undefined ? -1 : y === undefined ? 1 : x - y; if (x === undefined) return 0; if (x > 0xffff) i++; } };
  const parameterKeys = src => Object.keys(src).sort(codePointOrder);
  function parameters(item, def) {
    const out = Object.create(null);
    for (const src of [item?.parameters, def?.parameters]) if (src && typeof src === "object") for (const k of parameterKeys(src)) { const key = paramKey(k), v = src[k]; if (key && !(key in out) && typeof v !== "object") out[key] = clean(v); }
    return out;
  }
  /** What a library part is ordered by, or its name where it has no order number. item: a part that has parameters of its own. */
  const orderNumber = (def, item) => fieldOf(parameters(item, def)).mpn || def?.name || "";
  const fallbackParameters = (params, fb) => { if (fb) for (const k of Object.keys(fb)) if (!(k in params)) params[k] = fb[k]; return params; };
  const truthy = v => /^(1|y|yes|true|t|x|on)$/i.test(clean(v)), falsy = v => /^(0|n|no|false|f|off|none)$/i.test(clean(v));
  const dnpKeys = ["DNP", "DNI", "DNF", "DO NOT POPULATE", "DONOTPOPULATE", "DO NOT FIT", "NOT FITTED", "NOTFITTED", "NO POP", "NOPOP", "NO STUFF"];
  const fitKeys = ["FITTED", "POPULATE", "POPULATED", "STUFF", "STUFFED", "FIT"], statusKeys = ["VARIANT", "ASSEMBLY", "ASSY OPT", "ASSEMBLY OPTION", "BOM STATUS", "STATUS"];
  const populationKeys = new Set([...dnpKeys, ...fitKeys, ...statusKeys]), hasPopulationKey = src => { for (const k in src) if (populationKeys.has(paramKey(k))) return true; return false; };
  const dnpText = /^(dnp|dni|dnf|no ?pop|not ?fitted|no ?fit|no ?stuff|do not (populate|fit|place|stuff|mount))$/i, dnpMark = /(^|[\s_/(\[,;-])(DNP|DNI|DNF)($|[\s_/)\],;-])/;
  function doNotPopulate(item, comment, params, def) {
    if (item?.dnp === false) return false;
    if (item?.dnp === true || item?.doNotPopulate === true || item?.populate === false || item?.fitted === false || dnpText.test(comment) || dnpMark.test(comment)) return true;
    if (!params) { if (!hasPopulationKey(item?.parameters) && !hasPopulationKey(def?.parameters)) return false; params = parameters(item, def); }
    return dnpKeys.some(k => k in params && (truthy(params[k]) || dnpText.test(params[k]) || params[k] === "")) || fitKeys.some(k => k in params && (falsy(params[k]) || dnpText.test(params[k]))) || statusKeys.some(k => k in params && dnpText.test(params[k]));
  }
  const isDnp = (item, def) => doNotPopulate(item, clean(item?.value), null, def);
  // Altium's Component Type (SchDoc COMPONENTKIND 0-6), of the part, else of its definition, as a name or Altium's number.
  // Graphical parts are drawings (no netlist, ERC or BOM); mechanical parts go to the board but not into nets, ERC or the
  // BOM; net ties join nets on purpose.
  const COMPONENT_KINDS = Object.freeze(["standard", "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"]);
  const NO_BOM_KINDS = new Set(["mechanical", "graphical", "netTieNoBom", "standardNoBom"]);
  function componentKind(item, def, other) {
    const raw = item?.componentKind ?? def?.componentKind ?? other;
    if (raw == null) return "standard";
    const k = String(raw).replace(/[\s_()-]+/g, "").toLowerCase();
    return COMPONENT_KINDS.find((c, n) => c.toLowerCase() === k || String(n) === k) || "standard";
  }
  const leftOutByKind = (item, def, other) => item?.excludeFromBOM === true || def?.excludeFromBOM === true || NO_BOM_KINDS.has(componentKind(item, def, other));
  function notInBOM(item, def, params = parameters(item, def)) {
    if (item?.inBOM === false || def?.inBOM === false) return true;
    return leftOutByKind(item, def, params.COMPONENTKIND ?? params["COMPONENT KIND"]) || truthy(params["EXCLUDE FROM BOM"]) || falsy(params["IN BOM"]) || falsy(params.BOM);
  }
  const occurrenceSource = Symbol("panel source part"), keyOf = item => item.link || item[occurrenceSource] || item.id;
  const samePart = (a, b) => a.link ? a.link === b.link : !b.link && keyOf(a) === keyOf(b);
  const channelSource = item => !item.channelGroup && item.channel && (item.mcSource?.link || item.sourceLink);
  const appliedChannel = (proj, item, link) => { const ch = proj?.variantApplied?.channels, g = ch && Object.hasOwn(ch, item.id) && ch[item.id]; return g && Object.hasOwn(g, link) ? g[link] : item; };
  function channelEntries(proj, variant) {
    const out = new Map();
    if (variant?.parts) for (const doc of proj.documents) if (doc.kind === "pcb") for (const item of doc.items) { const src = channelSource(item);
      if (src && Object.hasOwn(variant.parts, item.link)) { if (!out.has(src)) out.set(src, new Map()); out.get(src).set(item.link, variant.parts[item.link]); } }
    return out;
  }
  function leftOutByDesignator(proj, excluded, fixed) {
    const out = new Set(), drawn = new Set(), partsOf = doc => doc.items.filter(i => i.kind === "part");
    for (const doc of proj.documents) if (doc.kind === "schematic") for (const item of doc.items) if (item.kind === "part") drawn.add(item.link);
    if (!drawn.size) return out;
    const refOf = item => { const ref = upper(item.ref); return ref.includes("?") ? "" : ref; };
    const loose = part => !(part.link && drawn.has(part.link)) && !drawn.has(channelSource(part) || null) && refOf(part), pairs = [];
    let placed;
    for (const board of proj.documents) if (board.kind === "pcb") {
      const byRef = new Map(partsOf(board).filter(loose).map(part => [refOf(part), {part, gates: [], used: 0}]));
      if (!byRef.size) continue;
      const sheets = boardSheets(proj, board);
      placed ??= new Set(proj.documents.filter(d => d.kind === "pcb").flatMap(partsOf).flatMap(i => [i.link, channelSource(i)]));
      for (const doc of proj.documents) if (doc === board || sheets.has(doc.id)) for (const item of doc.items) {
        const pair = item.kind === "part" && byRef.get(refOf(item)); if (pair) doc === board ? pair.used++ : pair.gates.push(item);
      }
      for (const pair of byRef.values()) if (pair.used === 1 && pair.gates.length && !pair.gates.some(i => i.link && placed.has(i.link))) pairs.push(pair);
    }
    const left = item => out.has(item) || excluded(item);
    for (const {part, gates} of pairs) if (left(part) || gates.some(left)) for (const gate of gates) if (!fixed(gate)) out.add(gate);
    for (const {part, gates} of pairs) if (!fixed(part) && gates.some(left)) out.add(part);
    return out;
  }
  function notFittedParts(proj, defs = new Map((proj.library || []).map(d => [d.id, d])), override, variant = proj.variantApplied && variants.find(proj, proj.variantApplied)) {
    const links = new Set(), ids = new Set(), excluded = item => item.link ? links.has(item.link) : ids.has(keyOf(item));
    for (const doc of proj.documents || []) for (const item of doc.items || []) if (item.kind === "part" && !excluded(item) && (override?.(item) ?? isDnp(item, defs.get(item.def)))) (item.link ? links : ids).add(keyOf(item));
    const direct = channelEntries(proj, variant);
    if (direct.size) for (const doc of proj.documents) if (doc.kind === "schematic") for (const item of doc.items)
      if (item.kind === "part" && direct.has(item.link)) for (const [link, entry] of direct.get(item.link)) { const g = appliedChannel(proj, item, link); if (override?.(g, entry) ?? isDnp(g, defs.get(g.def))) links.add(link); }
    if (links.size || ids.size) for (const item of leftOutByDesignator(proj, excluded, i => i.dnp === false || override?.(i) === false)) (item.link ? links : ids).add(keyOf(item));
    return links.size ? item => excluded(item) || links.has(channelSource(item)) && !direct.get(channelSource(item))?.has(item.link) : excluded;
  }
  const partParameters = {clean, upper, paramKey, parameterKeys, parameters, fieldOf, orderNumber, purchasingField, FIELD_KEYS, fallbackParameters, truthy, falsy, doNotPopulate, isDnp, leftOutByKind, notInBOM, keyOf, occurrenceSource, samePart, channelSource, channelEntries, appliedChannel, notFittedParts};
  // ---- Numbers, via sizes, snap, units ----
  const TENS = Array.from({length: 23}, (_, p) => Number("1e" + p));
  function projectNumber(n) {
    if (Number.isInteger(n)) return n;
    const mag = Math.abs(n); if (!(mag < 1e9) || mag < 1e6 && Math.round(n * 1e6) / 1e6 === n) return n;
    let p = 3; while (p < 22 && mag * TENS[p] < 1e11) p++;
    const scaled = mag * TENS[p], digits = Math.round(scaled);
    return scaled >= 1e11 && Math.abs(Math.abs(scaled - digits) - .5) > 1e-3 ? Math.sign(n) * digits / TENS[p] : Number(n.toPrecision(12));
  }
  const pointKey = p => p.map(n => Math.round(n * 10000)).join(","), same = (a, b) => pointKey(a) === pointKey(b);
  const viaLimits = ({land, hole, diameter, drill}, bore, annulus) => ({diameter, drill, minDiameter: land?.diameterMin, maxDiameter: land?.diameterMax, minDrill: Math.max(hole?.holeMin ?? 0, bore?.min ?? 0), maxDrill: Math.min(hole?.holeMax ?? Infinity, bore?.max ?? Infinity), ring: annulus?.min ?? 0});
  function preferredViaSize(limits, fb, req) {
    const pref = limits[0] ?? {}, drill = req?.drill ?? (req?.diameter != null ? req.diameter / 2 : pref.drill ?? Math.max(fb.drill, pref.minDrill ?? 0));
    return viaSize(limits, {diameter: req?.diameter ?? pref.diameter ?? (fb.landGap == null ? fb.diameter : drill + fb.landGap), drill}, !!req);
  }
  function viaSize(limits, preferred, fixed = false) {
    let minDiameter = 0, maxDiameter = Infinity, minDrill = 0, maxDrill = Infinity, ring = 0;
    for (const r of limits) { minDiameter = Math.max(minDiameter, r.minDiameter ?? 0); maxDiameter = Math.min(maxDiameter, r.maxDiameter ?? Infinity); minDrill = Math.max(minDrill, r.minDrill ?? 0); maxDrill = Math.min(maxDrill, r.maxDrill ?? Infinity); ring = Math.max(ring, r.ring ?? 0); }
    let {drill, diameter} = preferred;
    if (!fixed) { drill = Math.max(minDrill, Math.min(drill, maxDrill, maxDiameter - 2 * ring)); diameter = Math.min(maxDiameter, Math.max(minDiameter, diameter, drill + 2 * ring)); }
    const e = 1e-8, legal = drill > 0 && diameter > drill && drill >= minDrill - e && drill <= maxDrill + e && diameter >= minDiameter - e && diameter <= maxDiameter + e && diameter - drill >= 2 * ring - e;
    return {diameter, drill, minDiameter, maxDiameter, minDrill, maxDrill, ring, legal};
  }
  function snap(v, step) {
    if (!(step > 0)) return v;
    const nm = Math.round(step * 1e6), n = Math.round(v / step);
    return nm > 0 && Math.abs(step * 1e6 - nm) <= 1e-6 * Math.max(1, nm) && Math.abs(n * nm) < 9e15 ? n * nm / 1e6 + 0 : n * step;
  }
  const snapStep = doc => doc?.kind === "schematic" && doc.snapGridOn === false ? 0 : (doc?.grid || 0);
  const units = (() => {
    const nmPer = {mm: 1e6, mil: 25400, in: 25400000, um: 1000, cm: 1e7}, MIL = 0.0254, normal = u => u === "mil" ? "mil" : "mm";
    const alias = {mm: "mm", mil: "mil", mils: "mil", th: "mil", thou: "mil", in: "in", inch: "in", inches: "in", '"': "in", um: "um", "µm": "um", "μm": "um", cm: "cm"};
    const toMm = (v, u = "mm") => r6(v * nmPer[alias[u] || "mm"] / 1e6), fromMm = (mm, u) => normal(u) === "mil" ? mm / MIL : mm;
    const fixedValue = (mm, u, d) => fromMm(mm, u).toFixed(d ?? (u === "mil" ? 3 : 4)), value = (mm, u, d) => Number(fixedValue(mm, normal(u), d)) + 0;
    const format = (mm, unit, digits, {fixed = false} = {}) => { const u = normal(unit); let n = fixedValue(mm, u, digits); if (!fixed) n = String(Number(n)); else if (n[0] === "-" && Number(n) === 0) n = n.slice(1); return n + " " + u; };
    const readout = (mm, u, d = 3) => format(mm, u, d - (normal(u) === "mil" ? 1 : 0), {fixed: true}), reading = (mm, u, d) => readout(mm, u, d).split(" ")[0];
    const how = (d, s) => ({...(d != null && {digits: d}), ...(s && {style: s})});
    const length = (mm, d, s) => ({mm, ...how(d, s)}), area = (mm2, d, s) => ({mm2, ...how(d, s)}), point = (at, d, s) => ({at, ...how(d, s)});
    function figure({mm, mm2, at, digits, style}, unit) {
      const u = normal(unit), has = c => !!style?.includes(c), sign = v => has("+") ? (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v) : String(v);
      const of = v => has("0") ? reading(v, u, digits) : sign(value(v, u, digits == null ? digits : Math.max(0, digits - (u === "mil" ? 1 : 0)))), end = name => has("#") ? "" : " " + name;
      if (at) return "(" + at.map(of).join(", ") + ")" + end(u);
      if (mm2 == null) return of(mm) + end(u);
      if (u === "mm") return sign(Number(mm2.toFixed(digits ?? 2)) + 0) + end("mm²");
      const in2 = mm2 / 645.16; return sign(Number(in2.toFixed((digits ?? 2) + 1)) || Number(in2.toPrecision(2))) + end("in²");
    }
    const fromMm2 = (mm2, u) => normal(u) === "mil" ? Number((mm2 / MIL / MIL).toFixed(2)) : Number(mm2.toFixed(6)), toMm2 = (v, u) => normal(u) === "mil" ? v * MIL * MIL : v;
    const sentence = (said, u) => Array.isArray(said) ? said.map(p => sentence(p, u)).join("") : typeof said === "number" ? format(said, u) : said && typeof said === "object" ? figure(said, u) : String(said ?? "");
    const phrase = (t, key, args) => { const figs = [], pl = {...args}; for (const k in pl) if (pl[k] && typeof pl[k] === "object") pl[k] = "\u0001" + (figs.push(pl[k]) - 1) + "\u0001"; return t(key, pl).split("\u0001").map((s, i) => i % 2 ? figs[s] : s); };
    const record = (x, ...fields) => { const said = {}; for (const f of fields) if (x[f] && typeof x[f] === "object") { if ([x[f]].flat(Infinity).some(p => typeof p === "number" || p && typeof p === "object")) said[f] = x[f]; x[f] = sentence(x[f]); } return Object.keys(said).length ? Object.assign(x, {said}) : x; };
    const refusal = (said, props) => record(Object.assign(Error(), props, {message: said}), "message");
    const plain = x => JSON.stringify(x, (k, v) => k === "said" && typeof v === "object" ? undefined : v), told = (x, field, u) => sentence(x.said?.[field] ?? x[field], u);
    const parse = (text, u = "mm") => { const m = String(text ?? "").trim().toLowerCase().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|thou|th|inch(?:es)?|in|"|µm|μm|um|cm)?$/), n = m ? Number(m[1]) : NaN; return Number.isFinite(n) ? toMm(n, alias[m[2]] || normal(u)) : NaN; };
    // The fields of a model object whose number, or pair of numbers, is a length.
    const LENGTHS = new Set(["x", "y", "w", "h", "r", "width", "height", "length", "thickness", "diameter", "radius", "size", "grid",
      "drill", "slotLength", "strokeWidth", "fontWidth", "clearance", "boardClearance", "maskExpansion", "pasteExpansion", "trackWidth", "viaDiameter", "viaDrill",
      "reliefConductorWidth", "reliefAirGap", "neckWidth", "hatchPitch", "hatchWidth", "minPrimLength", "arcApproximation", "at", "refAt", "valueAt"]);
    const isLength = field => LENGTHS.has(field);
    const lists = {pcb: {mil: [1, 2, 5, 10, 20, 25, 50, 100], mm: [.01, .025, .05, .1, .25, .5, 1, 2.5]}, schematic: {mil: [10, 50, 100], mm: [.254, 1.27, 2.54]}};
    const gridLimits = kind => ({min: kind === "pcb" ? .001 : MIL, max: 1e7});
    const presets = (u, kind) => { const fam = kind === "schematic" ? kind : "pcb", disp = normal(u), {min, max} = gridLimits(fam); return lists[fam][disp].map(n => toMm(n, disp)).filter(n => n >= min && n <= max); };
    return {MIL, MIN_GRID: MIL, normal, toMm, fromMm, value, format, readout, reading, fromMm2, toMm2, length, area, point, sentence, phrase, record, refusal, told, plain, parse, isLength, gridLimits, presets};
  })();
  // ---- Pure 2D geometry (transforms + WaffleGeometry delegates) ----
  const rad = a => a * Math.PI / 180;
  // The arithmetic of every earlier build, a quarter turn too: an import's retained numbers are addressed, and films are
  // written, over the last bit. Neighbours ask for the same angle, so the last one's cosine and sine are kept.
  let turned = 0, turnC = 1, turnS = 0;
  const turnTo = a => { if (!Object.is(a, turned)) { turnC = Math.cos(rad(a)); turnS = Math.sin(rad(a)); turned = a; } };
  function rotate(p, a) { turnTo(a); return [p[0] * turnC - p[1] * turnS, p[0] * turnS + p[1] * turnC]; }
  function world(p, item) {
    const x = item.mirror ? -p[0] : p[0], y = p[1]; turnTo(item.angle || 0);
    return [x * turnC - y * turnS + item.x, x * turnS + y * turnC + item.y];
  }
  function pushPadCorners(pts, px, py, w, h, angle, mirror) {
    const hw = w / 2, hh = h / 2, mx = mirror ? -hw : hw;
    if (!angle) { pts.push([-mx + px, -hh + py], [mx + px, -hh + py], [mx + px, hh + py], [-mx + px, hh + py]); return pts; }
    turnTo(angle); const c = turnC, s = turnS, dx = mx * c, dy = mx * s, ex = hh * s, ey = hh * c;
    pts.push([-dx + ex + px, -dy - ey + py], [dx + ex + px, dy - ey + py], [dx - ex + px, dy + ey + py], [-dx - ex + px, -dy + ey + py]);
    return pts;
  }
  function transformPointsInPlace(pts, item) {
    const ix = item.x, iy = item.y, a = item.angle || 0, mirror = !!item.mirror, n = pts.length;
    if (!a) { for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [(mirror ? -p[0] : p[0]) + ix, p[1] + iy]; } return pts; }
    turnTo(a); const c = turnC, s = turnS, mc = mirror ? -c : c, ms = mirror ? -s : s;
    for (let k = 0; k < n; k++) { const p = pts[k], x = p[0], y = p[1]; pts[k] = [x * mc - y * s + ix, x * ms + y * c + iy]; }
    return pts;
  }
  const placement = (i, p) => G().placement(i, p), drillCore = (p, c, a, m) => G().drillCore(p, c, a, m);
  const arcSweep = s => G().arcSweep(s), arcPoint = (s, a) => G().arcPoint(s, a), wrapDegrees = a => G().wrapDegrees(a), fileArc = s => G().fileArc(s), transformArc = (s, p, r, m) => G().transformArc(s, p, r, m);
  const pathArc = i => G().pathArc(i), pathLength = i => G().pathLength(i), validPathArc = s => G().validPathArc(s), pathBetween = (a, b, pcb) => G().pathBetween(a, b, pcb);
  const validOutline = pts => G().validOutline(pts), offsetPoly = (pts, e) => G().offsetPoly(pts, e), mergeConvex = (t, fn) => G().mergeConvex(t, fn), wireVertices = pts => G().wireVertices(pts);
  const clearOfWires = (pts, w) => G().clearOfWires(pts, w), meanderLine = (pts, a, b, f, t) => G().meanderLine(pts, a, b, f, t), chainLine = (items, a, b, f, t, w) => G().chainLine(items, a, b, f, t, w);
  function triangulateRing(points, area, mode) { return G().triangulateRing(points, area, mode); }
  function arcProjection(s, step = 6) { const sweep = arcSweep(s), n = Math.max(2, Math.ceil(Math.abs(sweep) / step)); return Array.from({length: n + 1}, (_, i) => arcPoint(s, s.start + sweep * i / n)); }
  function nearSegment(p, a, b) { const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1))); return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy); }
  function landWithin(round, w, h, ring) {
    const x = w / 2 * .999, y = h / 2 * .999, r = Math.min(x, y) - .002; let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a[1] > 0) !== (b[1] > 0) && 0 < a[0] - (b[0] - a[0]) * a[1] / (b[1] - a[1])) inside = !inside;
      if (round) { if (nearSegment([0, 0], a, b) < r) return false; continue; }
      let from = 0, to = 1;
      for (const k of [0, 1]) {
        const d = b[k] - a[k], side = k ? y : x;
        if (Math.abs(d) < 1e-12) { if (Math.abs(a[k]) >= side) from = 2; continue; }
        const u = (-side - a[k]) / d, v = (side - a[k]) / d; from = Math.max(from, Math.min(u, v)); to = Math.min(to, Math.max(u, v));
      }
      if (from < to) return false;
    }
    return inside;
  }
  const B64_OK = (() => { const t = new Uint8Array(128); for (let c = 65; c <= 90; c++) t[c] = 1; for (let c = 97; c <= 122; c++) t[c] = 1; for (let c = 48; c <= 57; c++) t[c] = 1; t[43] = t[47] = 1; return t; })();
  const validBase64Slice = (s, from, to) => { for (let i = from; i < to; i++) { const c = s.charCodeAt(i); if (c >= 128 || !B64_OK[c]) return false; } return true; };
  // ---- Kernel extension registries (level 3+ register down into level 2) ----
  const validators = new Map(), vHooks = {project: [], definition: [], document: [], item: [], afterProject: []};
  function registerValidator(key, hooks) {
    if (!str(key) || !key) throw Error("Validator id must be a non-empty string.");
    const prev = validators.get(key) ?? null; if (!hooks) validators.delete(key); else validators.set(key, hooks);
    for (const k of Object.keys(vHooks)) vHooks[k] = [...validators.values()].map(h => h[k]).filter(f => typeof f === "function");
    return prev;
  }
  let regionShapeProvider = null, sheetInstancesProvider = null;
  const provideRegionShape = p => { const prev = regionShapeProvider; regionShapeProvider = p || null; return prev; };
  const provideSheetInstances = p => { const prev = sheetInstancesProvider; sheetInstancesProvider = p || null; return prev; };
  const sheetInstances = () => sheetInstancesProvider;
  // ---- Rigid board transforms & dimensions ----
  function boardTransform(from, to, turn = 0, mirror = false, inner = 0) {
    const sign = mirror ? -1 : 1, at = p => { const q = rotate([sign * (p[0] - from[0]), p[1] - from[1]], turn); return [r6(q[0] + to[0]), r6(q[1] + to[1])]; };
    return {at, vector: v => rotate([sign * v[0], v[1]], turn), turn, mirror, layer: n => mirror ? pcbMirror.layer(n, inner) : n, angle: d => wrapDegrees(turn + sign * (d || 0)), inner};
  }
  function transformItem(item, T, boardLayer = i => i.layer) {
    const {at, turn, mirror, layer, angle, inner} = T, S = regionShapeProvider, isPad = item.kind === "pad" || item.kind === "via";
    const out = mirror && isPad ? pcbMirror.pad(item, inner) : {...item};
    const placeArc = g => { const a = transformArc(g, at, turn, mirror); return {...a, start: wrapDegrees(a.start), end: wrapDegrees(a.end)}; };
    if (Array.isArray(item.points)) out.points = item.points.map(at);
    const arc = pathArc(item); if (arc) out.arc = placeArc(arc);
    if (item.dimension) out.dimension = transformDimension(item.dimension, T, item.points);
    const shape = item.regionShape && S?.regionOf(item);
    if (shape) { const place = loop => loop.map(g => g.kind === "line" ? {kind: "line", a: at(g.a), b: at(g.b)} : placeArc(g)); out.regionShape = S.mapCutoutRegions(shape, {...shape, contour: place(shape.contour), cutouts: shape.cutouts.map(place), sig: S.signature(out.points)}, place); }
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) { [out.x, out.y] = at([item.x, item.y]); const a = angle(item.angle); if (item.angle != null || a && item.kind !== "via") out.angle = a; else delete out.angle; }
    if (!mirror) return out;
    const from = boardLayer(item), to = layer(from); if (to !== from) out.layer = to;
    if (item.kind === "label") {
      const mirrored = !pcbMirror.lettering(item, from), usual = pcbMirror.lettering({}, to);
      if (mirrored !== usual || item.mirrored != null && usual !== pcbMirror.lettering({}, from)) out.mirrored = mirrored; else delete out.mirrored;
    } else if (item.kind === "part") {
      if (out.layer === "Top") delete out.layer; pcbMirror.partText(out, inner);
      for (const k of ["padFabTestpoints", "padAssyTestpoints"]) if (item[k]) out[k] = Object.fromEntries(Object.entries(item[k]).map(([pin, side]) => [pin, layer(side)]));
    }
    return out;
  }
  const alongAxis = (dim, [a, b]) => Math.abs(a[dim.dir === "v" ? 0 : 1] - b[dim.dir === "v" ? 0 : 1]) < 1e-6;
  function transformDimension(dimension, T, points) {
    const out = {...dimension};
    if (dimension.type === "linear") {
      const v = T.vector(dimension.dir === "v" ? [1, 0] : [0, 1]), vert = Math.abs(v[0]) > Math.abs(v[1]); out.dir = vert ? "v" : "h"; let side = v[vert ? 0 : 1];
      if (T.turn % 90 && alongAxis(dimension, points)) { const [a, b] = points.map(T.at); side = v[0] * (b[1] - a[1]) - v[1] * (b[0] - a[0]); out.type = "aligned"; delete out.dir; }
      if (dimension.offset && side < 0) out.offset = -dimension.offset;
    } else if (dimension.type === "aligned" && T.mirror && dimension.offset) out.offset = -dimension.offset;
    if (Array.isArray(dimension.anchor)) out.anchor = dimension.anchor.map(T.at);
    if (dimension.refs) out.refs = dimension.refs.map(r => r && transformRef(r, T));
    return out;
  }
  const transformRef = (ref, T) => ({...ref, ...(ref.at && {at: T.at(ref.at)}), ...(T.mirror && ref.local && {local: [-ref.local[0] + 0, ref.local[1]]})});
  function copiedDimension({refs, circle, anchor, ...own}, ids) { const copyOf = r => r && ids.has(r.id) ? {...r, id: ids.get(r.id)} : null; return {...own, ...(refs?.some(copyOf) && {refs: refs.map(copyOf)}), ...(copyOf(circle) && {circle: copyOf(circle)})}; }
  // ---- Documents, boards, scope, coverage ----
  const sheet = (kind, name) => ({id: id(), kind, name, grid: kind === "pcb" ? 0.25 : 1.27, items: [], outline: [], notes: []});
  const projectSheet = (proj, name, beside = proj.documents.find(d => d.kind === "schematic")) => ({...sheet("schematic", name), ...(beside?.netNaming === "kicad" ? {netNaming: "kicad"} : {})});
  const documentMetadata = docs => docs.map(({id, kind, name, sourceName, missing}) => ({id, kind, name, sourceName, missing}));
  const sameDocumentMetadata = (docs, prev) => prev?.length === docs.length && docs.every((d, i) => { const p = prev[i]; return d.id === p.id && d.kind === p.kind && d.name === p.name && d.sourceName === p.sourceName && d.missing === p.missing; });
  const isOffsheet = i => i.kind === "offsheet" || i.kind === "netlabel" && i.schPaint?.offSheet === true;
  const offsheetAngle = i => (i.angle || 0) - (i.schPaint?.offSheet ? (i.schPaint.direction || 0) * 90 : 0);
  const OFFSHEET_IO = {input: "input", in: "input", output: "output", out: "output", bidirectional: "bidirectional", bidi: "bidirectional", "i/o": "bidirectional", io: "bidirectional"};
  const offsheetIO = v => (str(v) && OFFSHEET_IO[v.trim().toLowerCase()]) || "unspecified";
  const PLACEHOLDER_KEYS = new Set(["id", "kind", "name", "grid", "items", "outline", "notes", "importPlaceholder"]);
  const pristineImportPlaceholder = d => !!(d.importPlaceholder && !d.sourceName && !d.items.length && !d.outline.length && !d.notes.length && d.name === d.importPlaceholder.name && d.grid === d.importPlaceholder.grid && Object.keys(d).every(k => PLACEHOLDER_KEYS.has(k)));
  function findDocument(proj, ref, kind) {
    if (ref && typeof ref === "object") return (!kind || ref.kind === kind) && proj.documents.includes(ref) ? ref : null;
    if (!str(ref) || !ref) return null;
    const docs = proj.documents, byId = docs.find(d => d.id === ref); if (byId) return !kind || byId.kind === kind ? byId : null;
    const key = ref.toLowerCase(), matches = docs.filter(d => (!kind || d.kind === kind) && d.name?.toLowerCase() === key);
    if (matches.length < 2) return matches[0] || null;
    const exact = matches.filter(d => d.name === ref); if (exact.length === 1) return exact[0];
    throw Error("Ambiguous document name " + ref + ". Use a document ID.");
  }
  function boardSelection(proj, {board: boardId = null, panel: panelId = null}, panelSources, options) {
    const panelRef = options?.panel; if (!Array.isArray(proj?.documents)) throw Error("Open a project first.");
    const boards = proj.documents.filter(d => d.kind === "pcb");
    const panel = panelRef != null ? findDocument(proj, panelRef, "panel") : panelId != null ? proj.documents.find(d => d.kind === "panel" && d.id === panelId) : null;
    if (!panel && (panelRef ?? panelId) != null) throw Error("The project has no panel " + (panelRef ?? panelId) + ".");
    if (panel && !panelSources) throw Error("Load the panel engine to resolve the boards in " + panel.name + ".");
    const sources = panel && panelSources(proj, panel); if (sources && !sources.length) throw Error("The panel has no boards.");
    const board = boardId ? boards.find(d => d.id === boardId) : (sources || boards)[0];
    if (boardId && !board) throw Error("The board " + boardId + " is not in the project.");
    if (panel && !sources.includes(board)) throw Error("The panel " + panel.name + " does not include board " + board.name + ".");
    const sourceBoards = sources || (board ? [board] : []);
    for (const doc of sourceBoards) if (!Array.isArray(doc.items)) throw Error("Board " + doc.name + " is not loaded.");
    return {board, boards, panel, sourceBoards};
  }
  const currentBoard = (proj, active) => { const doc = active && typeof active === "object" ? active : proj?.documents?.find(d => d.id === active); return doc?.kind === "pcb" ? doc : Array.isArray(proj?.documents) ? boardSelection(proj, {}).board || null : null; };
  function preferredDocument(proj, kind, activeId) {
    const choices = proj.documents.filter(d => d.kind === kind), active = choices.find(d => d.id === activeId);
    return active && !pristineImportPlaceholder(active) ? active : choices.find(d => d.sourceName) || choices.find(d => d.items.length || d.outline.length) || choices.find(d => !pristineImportPlaceholder(d)) || active || choices[0] || null;
  }
  function findPart(doc, key, arg) {
    const up = s => String(s ?? "").trim().toUpperCase(), parts = doc.items.filter(i => i.kind === "part");
    const byId = parts.filter(i => i.id === key), list = byId.length ? byId : parts.filter(i => up(i.ref) === up(key));
    if (!list.length) throw new Error((arg ? arg + ": " : "") + "No component " + key + " is on " + doc.name + " (by ID or designator). List the components to see their IDs and designators.");
    if (list.length > 1) throw new Error((arg ? arg + ": " : "") + "Several components on " + doc.name + " are called " + key + ": " + list.slice(0, 20).map(i => (i.ref || "?") + " (ID " + i.id + ")").join(", ") + (list.length > 20 ? ", …" : "") + ". Use one ID.");
    return list[0];
  }
  function sheetSubtree(proj, ids) {
    const byId = new Map(), out = new Set();
    for (const d of proj.documents || []) if (d.kind === "schematic") byId.set(d.id, d);
    for (const k of ids || []) if (byId.has(k)) out.add(k);
    const q = [...out];
    for (let k = 0; k < q.length; k++) for (const item of byId.get(q[k]).items || [])
      if (item.kind === "sheetsymbol" && item.sheet && byId.has(item.sheet) && !out.has(item.sheet)) { out.add(item.sheet); q.push(item.sheet); }
    return out;
  }
  const boardScope = (proj, board) => { const ids = board?.sync?.scope, live = Array.isArray(ids) ? ids.filter(k => proj.documents.some(d => d.kind === "schematic" && d.id === k)) : []; return live.length ? live : "*"; };
  function scopeSheets(proj, scope, board) {
    if (scope !== "*") return sheetSubtree(proj, scope);
    const claimed = new Set();
    for (const other of proj.documents) {
      if (other.kind !== "pcb" || other === board || other.id === board?.id) continue;
      const ids = boardScope(proj, other); if (ids !== "*") for (const k of sheetSubtree(proj, ids)) claimed.add(k);
    }
    return new Set(proj.documents.filter(d => d.kind === "schematic" && !claimed.has(d.id)).map(d => d.id));
  }
  const boardSheets = (proj, board) => scopeSheets(proj, boardScope(proj, board), board);
  const partKeys = items => { const links = new Set(), refs = new Set(); for (const i of items) { if (i.link) links.add(i.link); refs.add(String(i.ref ?? "").trim().toUpperCase()); } return {links, refs}; };
  const holdsPart = (keys, part) => (part.links || (part.link ? [part.link] : [])).some(l => keys.links.has(l)) || keys.refs.has(String(part.ref ?? "").trim().toUpperCase());
  const boardItems = board => board.items.filter(i => i.kind === "part");
  const sharedBoards = proj => proj.documents.filter(d => d.kind === "pcb" && boardScope(proj, d) === "*" && d.items.some(i => i.kind === "part"));
  function boardExpects(proj, board, scope = boardScope(proj, board)) {
    const sheets = scopeSheets(proj, scope, board), others = scope === "*" && board.items.some(i => i.kind === "part") ? sharedBoards(proj).filter(b => b !== board) : [];
    const away = others.length ? partKeys(others.flatMap(boardItems)) : null, own = away && partKeys(boardItems(board));
    return {sheets, away, print: JSON.stringify([[...sheets].sort(), away && [[...away.links].sort(), [...away.refs].sort()]]), expects: part => !away || !holdsPart(away, part) || holdsPart(own, part)};
  }
  function coverage(proj, board) {
    if (!board) return {board: null, sheets: null, hasDocument: () => true, hasPart: () => true, concerns: () => true};
    const {sheets, expects} = boardExpects(proj, board);
    const shows = {pcb: d => d.id === board.id, schematic: d => sheets.has(d.id), drawing: d => Host.get("drawing")?.shownWith(proj, d, board) !== false};
    const hasDocument = d => shows[d.kind]?.(d) ?? true, implemented = new Set(proj.documents.filter(d => d.kind === "pcb").flatMap(b => [...boardSheets(proj, b)]));
    return {board, sheets, hasPart: expects, hasDocument, concerns: docs => { const owned = docs.filter(d => d && (d.kind !== "schematic" || implemented.has(d.id))); return !owned.length || owned.some(hasDocument); }};
  }
  const childSheet = (proj, doc, sym) => everyDocument(proj).find(d => d.kind === "schematic" && d.id === sym?.sheet && d.id !== doc?.id) || null;
  // ---- Document -> project ownership (level 2, pure WeakMaps) ----
  const projectOwners = new WeakMap(), derivedOwners = new WeakMap();
  const attachProject = proj => { for (const d of proj?.documents || []) if (d && typeof d === "object") { projectOwners.set(d, proj); derivedOwners.delete(d); } return proj; };
  const bindProjectOwner = (doc, proj, opts) => {
    if (doc && typeof doc === "object") {
      if (!proj && !(opts && "derived" in opts)) { projectOwners.delete(doc); derivedOwners.delete(doc); }
      else { const [m, other] = opts?.derived ? [derivedOwners, projectOwners] : [projectOwners, derivedOwners]; if (proj) { m.set(doc, proj); other.delete(doc); } else m.delete(doc); }
    }
    return doc;
  };
  const projectOf = doc => { if (!doc || typeof doc !== "object") return null; const p = projectOwners.get(doc); return p?.documents?.includes(doc) ? p : derivedOwners.get(doc) || null; };
  const project = (name, library = []) => attachProject({format: "atrium", version: 1, formatVersion: "1.5", name, library: clone(library), documents: [sheet("schematic", "Schematic"), sheet("pcb", "Board layout")], id: id()});
  // ---- Footprints, gates, pins, part text, mirroring ----
  function footprintsOf(def) {
    if (!def) return [];
    const list = Array.isArray(def.footprints) ? def.footprints.filter(f => f && typeof f === "object") : [];
    if (!list.length) return def.footprint ? [def.footprint] : [];
    if (!def.footprint) return list;
    const active = String(def.footprint.name || "").trim().toUpperCase();
    return list.some(f => String(f.name || "").trim().toUpperCase() === active) ? list : [def.footprint, ...list];
  }
  function resolveFootprint(def, item) {
    if (!def) return null;
    const want = str(item) ? item.trim() : str(item?.footprintName) ? item.footprintName.trim() : "", list = Array.isArray(def.footprints) ? def.footprints : null, fp = def.footprint;
    if (want) {
      if (fp && String(fp.name || "").trim() === want) return fp;
      const exact = list?.find(f => f && f.name === want); if (exact) return exact;
      const u = want.toUpperCase(); if (fp && String(fp.name || "").trim().toUpperCase() === u) return fp;
      const ci = list?.find(f => f && String(f.name || "").trim().toUpperCase() === u); if (ci) return ci;
    }
    if (fp) return fp;
    if (list?.length) { const act = str(def.activeFootprint) && def.activeFootprint.trim() || str(def.footprintName) && def.footprintName.trim(); return (act && list.find(f => f && String(f.name || "").trim().toUpperCase() === act.toUpperCase())) || list[0] || null; }
    return null;
  }
  const geometries = (def, kind, item) => kind === "pcb" ? resolveFootprint(def, item) : def?.symbol;
  const LEGACY_MIRROR = /^(p2:)?[0-9a-f]{8}(?:\/i(\d+))?$/, mirrorReads = new WeakMap(), placedDefs = new WeakMap();
  const padArtwork = p => p.poly || p.padStack, definitionOf = (defs, key) => typeof defs?.get === "function" ? defs.get(key) : defs?.[key];
  const placedFootprint = (defs, part, doc) => { const def = definitionOf(defs, part?.def), fp = resolveFootprint(def, part); return fp && fp === def.footprint && def.mirrorOf ? mirrorFootprint(defs, def, doc) : fp; };
  const placedDefinition = (defs, part, doc) => { const def = definitionOf(defs, part?.def), fp = def && placedFootprint(defs, part, doc);
    if (!fp || fp === def.footprint) return def;
    const keys = Object.keys(def); let hit = placedDefs.get(fp); // a definition is edited in place: its fields are compared too
    if (hit?.def !== def || hit.fields !== keys.length || keys.some(k => k !== "footprint" && hit.value[k] !== def[k])) placedDefs.set(fp, hit = {def, fields: keys.length, value: {...def, footprint: fp}});
    return hit.value; };
  const retainedMirrorSource = def => { const l = def?.mirrorOf && LEGACY_MIRROR.exec(def.mirrorSig || ""); return l && def.footprint?.pads?.some(p => pcbMirror.rotatedSlot(p) || !l[1] && padArtwork(p)) ? def.mirrorOf : null; };
  function sameGeometry(a, b, depth = 0) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b) || depth > 64) return false;
    const keys = Object.keys(a); return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameGeometry(a[k], b[k], depth + 1));
  }
  const definitionArtwork = def => { const {id, mirrorOf, mirrorSig, modelTurned, turnedOver, ...value} = definitionGeometry(def); return value; };
  function mirrorFootprint(defs, def, doc) {
    const legacy = LEGACY_MIRROR.exec(def.mirrorSig || ""), source = legacy && definitionOf(defs, def.mirrorOf);
    if (!source?.footprint || source.stub || source.mirrorOf) return def.footprint;
    const innerBefore = +legacy[2] || 0, inner = Array.isArray(doc?.stackup?.layers) ? doc.stackup.layers.filter(l => /^Inner \d+$/.test(l?.key)).length : innerBefore;
    const version = doc && globalThis.WaffleJournal?.documentVersions?.(doc)?.library, content = version == null ? JSON.stringify([def, source]) : undefined;
    let reads = mirrorReads.get(def); if (!reads) mirrorReads.set(def, reads = new Map());
    const prior = reads.get(inner), sameSrc = prior?.source === source && prior.sourceFootprint === source.footprint && prior.sig === def.mirrorSig && prior.stored === def.footprint;
    if (sameSrc && prior.version === version && prior.content === content) return prior.value;
    const pads = def.footprint.pads || [], fixArtwork = !legacy[1] && pads.some(padArtwork) && (inner || !pads.some(p => Object.keys(p.padStack || {}).some(k => /^Inner \d+$/.test(k))));
    let value = def.footprint;
    if (fixArtwork || pads.some(pcbMirror.rotatedSlot)) {
      const authored = definitionArtwork(source), derived = pcbMirror.footprint(authored.footprint, innerBefore, true);
      if (legacy[1]) derived.pads = derived.pads.map(p => pcbMirror.padArtwork(p, innerBefore));
      if (sameGeometry({...authored, footprint: derived}, definitionArtwork(def))) {
        const corrected = pads.map(p => { const q = fixArtwork ? pcbMirror.padArtwork(p, inner) : p; return pcbMirror.rotatedSlot(q) ? {...q, slotAngle: -q.slotAngle} : q; });
        if (!sameGeometry(pads, corrected)) value = {...def.footprint, pads: corrected};
      }
    }
    if (sameSrc && value !== def.footprint && sameGeometry(prior.value, value)) value = prior.value;
    reads.set(inner, {source, sourceFootprint: source.footprint, sig: def.mirrorSig, version, content, stored: def.footprint, value});
    return value;
  }
  const displayModesOf = sym => Array.isArray(sym?.displayModes) && sym.displayModes.length ? sym.displayModes : sym?.alternate ? ["Normal", "De Morgan"] : ["Normal"];
  const itemDisplayMode = x => Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : x?.alt === true ? 1 : x?.alt === false ? 0 : null;
  const partDisplayMode = item => Number.isInteger(item?.displayMode) && item.displayMode >= 0 ? item.displayMode : item?.alt ? 1 : 0;
  let gateViews = new WeakMap(), gateVersion;
  function gate(g, item, count) {
    const parts = (typeof count === "number" ? (Number.isInteger(count) && count > 1 ? count : 0) : count ? (unitCount(count) || 0) : 0) || (Number.isInteger(g?.parts) && g.parts > 1 ? g.parts : 0);
    if (!g || !(parts > 1 || g.alternate || Array.isArray(g.displayModes) && g.displayModes.length > 1)) return g;
    const store = globalThis.WaffleJournal, version = store?.libraryVersion?.(); if (version !== gateVersion) { gateVersion = version; gateViews = new WeakMap(); }
    const part = unitOf(item) || 1, mode = partDisplayMode(item), key = parts + ":" + part + ":" + mode;
    let views = store?.root?.() && !store.unrecorded?.() ? gateViews.get(g) : new Map(); if (!views) gateViews.set(g, views = new Map());
    let v = views.get(key);
    if (!v) { const keep = x => (!(parts > 1) || !(x.part > 0) || x.part === part) && (itemDisplayMode(x) == null || itemDisplayMode(x) === mode); views.set(key, v = {...g, pins: (g.pins || []).filter(keep), shapes: (g.shapes || []).filter(keep)}); }
    return v;
  }
  const unitOf = item => Number.isInteger(item?.unit) && item.unit > 0 ? item.unit : Number.isInteger(item?.part) && item.part > 0 ? item.part : null;
  const unitCount = def => Math.max(Number.isInteger(def?.unitCount) && def.unitCount > 0 ? def.unitCount : 0, Number.isInteger(def?.symbol?.parts) && def.symbol.parts > 1 ? def.symbol.parts : 0) || null;
  const implicitPowerNet = pin => { if (!pin || pin.hidden !== true || pin.noConnect) return "";
    const ex = String(pin.connectTo ?? "").trim(); if (ex && ex !== "~") return ex; const e = pin.electrical;
    if (!(e === 7 || str(e) && e.trim().toLowerCase() === "power" || pin.kicadElectrical === "power_in") || pin.kicadElectrical === "power_out") return "";
    const n = String(pin.net ?? pin.name ?? "").trim(); return n && n !== "~" ? n : ""; };
  const canShareDesignator = (doc, item, nextRef, defs) => { const key = String(nextRef ?? "").trim().toUpperCase(), others = (doc?.items || []).filter(i => i !== item && i.kind === "part" && String(i.ref ?? "").trim().toUpperCase() === key);
    if (!others.length) return {ok: true, link: null}; const u = unitOf(item) || 1;
    return (unitCount(defs?.get?.(item.def)) || 1) < 2 || others.some(o => o.def !== item.def || (unitOf(o) || 1) === u) ? {ok: false, link: null} : {ok: true, link: others.find(o => o.link)?.link || null}; };
  const designatorPrefix = (ref, def, suffix = "") => { let r = String(ref ?? "").trim();
    if (suffix && r.toUpperCase().endsWith(suffix.toUpperCase())) r = r.slice(0, r.length - suffix.length);
    return r.match(/^[^\d?]+/)?.[0]?.trim() || String(def?.prefix || "").replace(/[\d?]/g, "").trim() || "U"; };
  const gateLabel = (item, def) => { const su = item?.schPaint?.designatorUnit;
    if (!((unitCount(def) || 1) > 1 || Number.isInteger(su) && su > 0) || !item?.ref || String(item.ref).includes("?")) return item;
    const u = unitOf(item) || su || 1; return {...item, ref: item.ref + (u <= 26 ? String.fromCharCode(64 + u) : "#" + u)}; };
  const parseGateRef = (raw, count) => { const s = String(raw ?? "").trim(), n = typeof count === "number" ? count : (unitCount(count) || 1), m = n > 1 && /^(.*\d)([A-Za-z])$/.exec(s);
    if (m) { const l = m[2].toUpperCase(), u = l.charCodeAt(0) - 64; return {ref: m[1], unit: u, explicit: true, letter: l, outOfRange: u < 1 || u > n}; } return {ref: s, unit: n > 1 ? 1 : null, explicit: false, letter: "", outOfRange: false}; };
  const pinMapFor = (def, item) => { const fp = item !== undefined ? resolveFootprint(def, item) : def?.footprint; return fp?.pinMap && typeof fp.pinMap === "object" ? fp.pinMap : (!fp || fp === def?.footprint) && def?.pinMap && typeof def.pinMap === "object" ? def.pinMap : null; };
  const padsForPin = (def, pinNum, item) => { const k = String(pinNum ?? ""), map = k && pinMapFor(def, item); if (!k) return []; if (!map || !Object.hasOwn(map, k)) return [k]; const m = map[k]; return Array.isArray(m) ? m.map(x => String(x ?? "")).filter(Boolean) : m != null && m !== "" ? [String(m)] : []; };
  const pinForPad = (def, padNum, item) => { const p = String(padNum ?? ""), map = p && pinMapFor(def, item); if (!p) return null; if (map) { for (const pin of Object.keys(map)) if (padsForPin(def, pin, item).includes(p)) return pin; if (Object.hasOwn(map, p)) return null; } const pl = def?.symbol?.pins; return Array.isArray(pl) && !pl.some(q => String(q?.number ?? "") === p) ? null : p; };
  const WHOLE_REFERENCE = /^(?:\.(designator|comment)|=\s*(?:"([^"]+)"|'([^']+)'|\{([^{}]+)\}|([^\s"'{}=]+))|>([A-Za-z_][\w\-]*))$/i, TEXT_VARIABLE = /\$\{([^{}$]+)\}/g;
  const fieldReference = text => { if (!str(text) || !text) return null; const m = WHOLE_REFERENCE.exec(text.trim()); if (m) { const n = (m[1] || m[2] || m[3] || m[4] || m[5] || m[6]).trim(); return n ? {name: n, whole: true, eagle: !!m[6]} : null; } return /\$\{[^{}$]+\}/.test(text) ? {whole: false} : null; };
  const fieldValue = (name, item, def, eagle = false) => { const key = paramKey(name); if (!key) return null;
    if (key === "DESIGNATOR" || key === "REFERENCE" || eagle && (key === "NAME" || key === "PART")) return item?.ref ? String(item.ref) : null;
    if (key === "COMMENT" || key === "VALUE") { const v = item?.value ?? def?.value; if (v != null && v !== "") return String(v); }
    const v = parameters(item, def)[key]; return v != null && v !== "" ? v : null; };
  const partText = (text, item, def) => { const ref = fieldReference(text); return !ref ? text : ref.whole ? fieldValue(ref.name, item, def, ref.eagle) ?? text : text.replace(TEXT_VARIABLE, (tok, n) => fieldValue(n.trim(), item, def) ?? tok); };
  const special = (s, item, def) => { if (s?.kind !== "text" || !str(s.text)) return s; const text = partText(s.text, item, def); return text === s.text ? s : {...s, text}; };
  const projectText = (proj, text) => { const ps = proj?.parameters; if (!str(text) || !text.includes(".") || !ps || typeof ps !== "object") return text;
    const e = Array.isArray(ps) ? ps.filter(p => p && str(p.name)).map(p => [p.name, p.value ?? ""]) : Object.entries(ps), vals = new Map(e.filter(([, v]) => v != null).map(([n, v]) => [n.toLowerCase(), String(v)]));
    return text.replace(/(^|[\s'"(\[{,;:=])\.([A-Za-z_][A-Za-z0-9_]*)/g, (tok, lead, n) => vals.has(n.toLowerCase()) ? lead + vals.get(n.toLowerCase()) : tok); };
  function footprintPadKeys(def, pad, index, count) {
    const nm = v => v == null ? null : Math.round(v * 1e6), stack = pad.padStack && Object.keys(pad.padStack).sort().map(l => { const ld = pad.padStack[l]; return [l, nm(ld?.w), nm(ld?.h), ld?.holeOnly || false]; });
    const fallback = "pad:" + JSON.stringify([def, index, count, pad.id, String(pad.number ?? ""), pad.layer || "Multi", nm(pad.x), nm(pad.y), nm(pad.drill), nm(pad.w), nm(pad.h), nm(pad.slotLength), pad.slotAngle || 0, pad.stackMode, stack]);
    return str(pad.nativeId) && pad.nativeId && (!pad.nativeIdOwner || pad.nativeIdOwner === def) ? {padKey: "pad:" + JSON.stringify([def, pad.nativeId]), padFallback: fallback} : {padKey: fallback};
  }
  const inFootprint = ({parent, item, art, of = parent}) => { const i = art || parent && item, sign = of?.layer === "Bottom" ? -1 : 1, um = v => (Math.round(v * 1e3) / 1e3 + 0).toFixed(3);
    return i ? (i.number ?? "") + "@" + (i.points?.length ? [i.points[0], i.points.at(-1)] : [[i.x || 0, i.y || 0]]).map(([x, y]) => um(sign * x) + "," + um(y)).join(",") : ""; };
  const about = (a, b, part = "") => { const p = inFootprint(a), q = b ? inFootprint(b) : "", v = {id: a.id ?? null}; if (b) v.otherId = b.id ?? null;
    if (p || q || part) v.within = (!b ? p : (a.id === b.id ? p <= q : a.id < b.id) ? p + "|" + q : q + "|" + p) + (part && "|" + part); return v; };
  const aboutKey = v => [v.id, v.otherId, v.copper].filter(Boolean).sort().join("|") + (v.within ? "|in:" + v.within : "");
  const terminalGeometry = t => { if (!t || !Object.hasOwn(t, "nativeId")) return t; const {nativeId, nativeIdOwner, ...g} = t; return g; };
  function definitionGeometry(def) {
    if (def?.layerSpellings) { const {layerSpellings, ...rest} = def; def = rest; }
    const sym = def?.symbol, fp = def?.footprint, fps = def?.footprints, hasId = t => t && Object.hasOwn(t, "nativeId");
    const sc = sym?.pins?.some(hasId), fc = fp?.pads?.some(hasId), fsc = Array.isArray(fps) && fps.some(f => f?.pads?.some(hasId));
    return !sc && !fc && !fsc ? def : {...def, ...(sc && {symbol: {...sym, pins: sym.pins.map(terminalGeometry)}}), ...(fc && {footprint: {...fp, pads: fp.pads.map(terminalGeometry)}}), ...(fsc && {footprints: fps.map(f => f?.pads?.some(hasId) ? {...f, pads: f.pads.map(terminalGeometry)} : f)})};
  }
  const pcbMirror = (() => {
    const opposite = {Top: "Bottom", Bottom: "Top", Silk: "Bottom silk", "Bottom silk": "Silk", "Top mask": "Bottom mask", "Bottom mask": "Top mask",
      "Top paste": "Bottom paste", "Bottom paste": "Top paste", "Top coverlay": "Bottom coverlay", "Bottom coverlay": "Top coverlay", "Top stiffener": "Bottom stiffener", "Bottom stiffener": "Top stiffener"};
    const DRAWN = {"Mechanical 13": "Mechanical 14", "Mechanical 15": "Mechanical 16", "Mechanical 17": "Mechanical 18"};
    for (const [k1, k2] of Object.entries(DRAWN)) DRAWN[k2] = k1;
    const angle = a => ((Math.round((a || 0) * 1e6) / 1e6) % 360 + 360) % 360 || 0, reflect = p => [-p[0], p[1]], keep = n => n;
    const layer = (name, inner = 0) => { if (name == null) return name; if (Object.hasOwn(opposite, name)) return opposite[name]; const m = /^Inner (\d+)$/.exec(name); return m && inner > 0 && +m[1] <= inner ? "Inner " + (inner + 1 - +m[1]) : name; };
    const sideWith = twin => (name, inner) => { const m = layer(name, inner); return m === name ? twin(name) : m; };
    const drawnLayer = sideWith(n => DRAWN[n] || n);
    const lettering = (item, l = item.layer) => typeof item.mirrored === "boolean" ? item.mirrored : /^Bottom/.test(l || "");
    const labelRows = (rows, inner, side = layer) => rows.map(a => ({...a, at: reflect(a.at), angle: angle(-a.angle), layer: side(a.layer, inner), mirrored: !a.mirrored}));
    const partText = (part, inner = 0) => {
      for (const k of ["refAt", "valueAt"]) if (Array.isArray(part[k])) part[k] = reflect(part[k]);
      if (Number.isFinite(part.designator?.x)) part.designator = {...part.designator, x: -part.designator.x, angle: angle(-(part.designator.angle || 0))};
      const side = /^components(?:6)?\/data#\d+$/.test(part.sourceRecord || "") ? layer : drawnLayer;
      for (const k of ["boardLabels", "hiddenBoardLabels"]) if (Array.isArray(part[k])) part[k] = labelRows(part[k], inner, side);
    };
    const padArtwork = (p, inner, side = layer) => ({
      ...p, ...(Array.isArray(p.poly) && {poly: p.poly.map(reflect)}), ...(Array.isArray(p.pasteApertures) && {pasteApertures: p.pasteApertures.map(q => Number.isFinite(q?.x) ? {...q, x: -q.x} : q)}),
      ...(p.padStack && {padStack: Object.fromEntries(Object.entries(p.padStack).map(([k, r]) => [side(k, inner), r ? {...r, ...(Number.isFinite(r.x) && {x: -r.x}), ...(Number.isFinite(r.angle) && {angle: angle(-r.angle)}), ...(Array.isArray(r.poly) && {poly: r.poly.map(reflect)})} : r]))})
    });
    const rotatedSlot = p => p.slotLength > p.drill && Number.isFinite(p.slotAngle) && p.slotAngle !== 0;
    function otherSide(p, out, inner) {
      if (p.fromLayer != null || p.toLayer != null) { delete out.fromLayer; delete out.toLayer; if (p.toLayer != null) out.fromLayer = layer(p.toLayer, inner); if (p.fromLayer != null) out.toLayer = layer(p.fromLayer, inner); }
      if (p.backdrill) { const pk = packBackdrill(backdrillsOf(p).map(b => ({...b, side: b.side === "top" ? "bottom" : "top", toLayer: layer(b.toLayer, inner)}))); if (pk) out.backdrill = pk; else delete out.backdrill; }
      if (p.tent) out.tent = {...("bottom" in p.tent && {top: p.tent.bottom}), ...("top" in p.tent && {bottom: p.tent.top})};
      if (p.ipcSides === "top" || p.ipcSides === "bottom") out.ipcSides = p.ipcSides === "top" ? "bottom" : "top";
      for (const k of ["fabTestpoint", "assyTestpoint"]) if (p[k]) out[k] = layer(p[k]);
    }
    function pad(p, inner = 0, legacy = false, side = layer) {
      const out = {...p, x: -(p.x || 0), angle: angle(-(p.angle || 0))}; if (!legacy && rotatedSlot(p)) out.slotAngle = -p.slotAngle;
      if (legacy) { for (const k of ["layer", "fromLayer", "toLayer"]) if (p[k] != null) out[k] = side(p[k], inner); return out; }
      if (p.layer != null) out.layer = side(p.layer, inner); if (side !== keep) otherSide(p, out, inner); return padArtwork(out, inner, side);
    }
    const namesSide = p => !!(p.tent || p.ipcSides || p.backdrill || p.fabTestpoint || p.assyTestpoint || p.fromLayer || p.toLayer);
    const contour = c => c.map(g => g.kind === "arc" ? transformArc(g, reflect, 0, true) : {kind: "line", a: reflect(g.a), b: reflect(g.b)});
    const region = (r, before, after) => { const S = regionShapeProvider, {sig, cutoutRegions, ...rest} = r, out = {...rest, contour: contour(r.contour || []), cutouts: (r.cutouts || []).map(contour)};
      if (sig != null && S) out.sig = sig === S.signature(before) ? S.signature(after) : sig; return cutoutRegions && S ? S.mapCutoutRegions(r, out, contour) : out; };
    function shape(s, inner = 0, side = layer, legacy = false) {
      const out = {...s}; if (s.layer != null) out.layer = side(s.layer, inner);
      if (Array.isArray(s.points)) {
        out.points = s.points.map(reflect); if (s.arc?.kind === "arc") out.arc = transformArc(s.arc, reflect, 0, true);
        if (!legacy && s.regionShape && typeof s.regionShape === "object") out.regionShape = region(s.regionShape, s.points, out.points);
        if (!legacy && s.dimension && typeof s.dimension === "object" && (s.dimension.type === "aligned" || s.dimension.type === "linear" && s.dimension.dir === "v")) out.dimension = {...s.dimension, offset: -(s.dimension.offset || 0)};
      }
      if (s.x != null) out.x = -s.x; if (s.kind === "text" && side !== keep) { out.angle = angle(-(s.angle || 0)); if (typeof s.mirrored === "boolean") out.mirrored = !s.mirrored; }
      return out;
    }
    const footprint = (fp, inner = 0, legacy = false, side = layer) => fp && {...clone(fp), pads: (fp.pads || []).map(p => pad(p, inner, legacy, side)), shapes: (fp.shapes || []).map(s => shape(s, inner, side, legacy))};
    const bodyFlipped = (part, b) => (part?.layer === "Bottom" ? "Bottom" : "Top") !== (b.ownerSide || "Top");
    const body = b => ({...b, side: b.side === "Bottom" ? "Top" : "Bottom", ownerSide: b.ownerSide === "Bottom" ? "Top" : "Bottom", ...(b.rings && {rings: b.rings.map(r => r.map(reflect))}), ...(b.contour && {contour: contour(b.contour)}), at: reflect(b.at || [0, 0]), angle: angle(180 - (b.angle || 0))});
    const bodyOn = (part, b) => bodyFlipped(part, b) ? body(b) : b;
    const turnedPose = m => { const [x = 0, y = 0, z = 0] = m.offset || [], [a = 0, b = 0, c = 0] = m.rotation || []; return {...m, offset: [0 - x, 0 - y, z], rotation: [a, b, c > 0 ? c - 180 : c + 180], ...(m.more && {more: m.more.map(turnedPose)})}; };
    const halfTurn = m => m.flip === "y" ? m : turnedPose(m);
    const madeOver = (def, defs, d = 0) => { if (!def?.mirrorOf || d > 8) return false; const from = definitionOf(defs, def.mirrorOf); return from ? !madeOver(from, defs, d + 1) : def.modelTurned !== false; };
    const keepsOldPose = (def, m, defs) => madeOver(def, defs) && def.modelTurned == null && (!!m.offset?.[0] || !!m.offset?.[1] || (m.rotation || []).some(v => v % 360));
    const ownModel = (part, base) => { const own = part?.model3d; return !!own && (!base || !!(own.stepText || own.zlib || own.sha256 || own.model) || !!own.file && (/^\$\{KICAD[0-9]*_3DMODEL_DIR\}/i.test(own.file) || !base.model && !base.stepText && !base.zlib && !base.sha256)); };
    const modelHolder = (part, base) => ownModel(part, base) ? part.model3d : base || null;
    const sameModel = (own, base) => !["file", "link", "stepText", "zlib", "sha256", "model"].some(k => own[k] && base[k] && !sameGeometry(own[k], base[k]));
    const poseDiffers = (o, b) => { const diff = (k, i, t) => !!o[k] && Math.round(((o[k][i] || 0) - (b[k]?.[i] || 0)) * 1e6) % t !== 0; return [0, 1].some(i => diff("offset", i, Infinity)) || [0, 1, 2].some(i => diff("rotation", i, 360e6)); };
    const holdsTurn = (o, b) => o?.placed === false && !!o.offset && !!o.rotation && !poseDiffers(o, halfTurn(b));
    const modelPlaced = (part, base) => { const own = part?.model3d; return !!own && (!base || own.placed === true || !sameModel(own, base) || poseDiffers(own, base) && !holdsTurn(own, base)); };
    const turnedAtRead = (def, m, defs) => madeOver(def, defs) && !keepsOldPose(def, m, defs);
    const modelOn = (part, def, base, defs) => { const m = ownModel(part, base) ? part.model3d : part?.model3d ? {...base, ...part.model3d} : base || null;
      if (!m || modelPlaced(part, base)) return m; const pl = holdsTurn(part?.model3d, base) ? {...halfTurn(m), placed: undefined} : m; return turnedAtRead(def, pl, defs) ? {...halfTurn(pl), placed: false} : pl; };
    const standalone = (def, defs) => {
      const turn = m => m && turnedAtRead(def, m, defs) ? halfTurn(m) : m, fp = f => f?.model3d ? {...f, model3d: turn(f.model3d)} : f, {mirrorOf, mirrorSig, modelTurned, turnedOver, ...out} = def;
      if (turned(def, defs)) out.turnedOver = true; else if (turnedOver != null) out.turnedOver = false;
      if (out.model3d) out.model3d = turn(out.model3d); if (out.footprint) out.footprint = fp(out.footprint); if (Array.isArray(out.footprints)) out.footprints = out.footprints.map(fp); return out;
    };
    const facing = def => { const pads = def?.footprint?.pads || [], marks = (pads.some(q => /^(Top|Bottom)$/.test(q.layer || "")) ? pads : def?.footprint?.shapes || []).map(q => q.layer || ""); return marks.some(l => /^Bottom/.test(l)) && !marks.some(l => /^(Top|Silk)/.test(l)) ? "Bottom" : "Top"; };
    const sideOf = part => part?.layer === "Bottom" ? "Bottom" : "Top", eagle = def => def?.category === "Eagle footprints";
    function turnedOn(def, defs, side, depth = 0) {
      const from = def?.mirrorOf && depth <= 8 ? definitionOf(defs, def.mirrorOf) : null;
      if (from) return !turnedOn(from, defs, side && opposite[side], depth + 1);
      const over = !!def?.mirrorOf && def.modelTurned !== false;
      return !!def && over !== (def.turnedOver ?? (eagle(def) && (side || facing(def)) === (over ? "Top" : "Bottom")));
    }
    const turned = (def, defs, part) => turnedOn(def, defs, part && sideOf(part));
    const angleAt = (def, defs, rotation, part) => angle((turned(def, defs, part) ? 180 : 0) - (rotation || 0));
    const rotation = (part, defs, def = definitionOf(defs, part.def)) => angleAt(def, defs, part.angle, part);
    const spin = q => [0 - q[0], 0 - q[1]], spun = a => angle((a || 0) + 180), HALF = {at: spin, vector: spin, turn: 180, mirror: false, layer: keep, angle: spun, inner: 0};
    const spunContour = c => c.map(seg => seg.kind === "arc" ? transformArc(seg, spin, 180) : {kind: "line", a: spin(seg.a), b: spin(seg.b)});
    const spunBody = body => ({...body, ...(body.rings && {rings: body.rings.map(r => r.map(spin))}), ...(body.contour && {contour: spunContour(body.contour)}), at: spin(body.at || [0, 0]), angle: spun(body.angle)});
    const spunPad = land => ({...land, x: 0 - (land.x || 0), y: 0 - (land.y || 0), angle: spun(land.angle), ...(land.padStack && {padStack: Object.fromEntries(Object.entries(land.padStack).map(([k, face]) => [k, face ? {...face, ...(Number.isFinite(face.x) && {x: 0 - face.x}), ...(Number.isFinite(face.y) && {y: 0 - face.y}), ...(Number.isFinite(face.angle) && {angle: spun(face.angle)})} : face]))})});
    const spunShape = s => { const {angle: a, ...out} = transformItem(s, HALF); return s.kind === "text" || s.angle != null ? {...out, angle: a} : out; };
    const spins = new WeakMap();
    const halfTurned = fp => { if (!spins.has(fp)) spins.set(fp, {...fp, pads: (fp.pads || []).map(spunPad), shapes: (fp.shapes || []).map(spunShape), ...(fp.bodies3d && {bodies3d: fp.bodies3d.map(spunBody)}), ...(fp.model3d && {model3d: turnedPose(fp.model3d)})}); return spins.get(fp); };
    const spunRows = rows => rows.map(anchor => ({...anchor, at: spin(anchor.at), angle: spun(anchor.angle)}));
    function halfTurnedPart(part, base) {
      const out = {...globalThis.WafflePackedBoard.plain(part), angle: spun(part.angle)};
      for (const k of ["refAt", "valueAt"]) if (Array.isArray(part[k])) out[k] = spin(part[k]);
      for (const k of ["boardLabels", "hiddenBoardLabels"]) if (Array.isArray(part[k])) out[k] = spunRows(part[k]);
      if (Number.isFinite(part.designator?.x)) out.designator = {...part.designator, x: 0 - part.designator.x, y: 0 - part.designator.y, angle: spun(part.designator.angle)};
      if (part.bodies3d) out.bodies3d = part.bodies3d.map(spunBody);
      if (modelPlaced(part, base)) out.model3d = turnedPose(part.model3d);
      return out;
    }
    const framed = (part, fp, def, defs, over = false) => fp && turned(def, defs, part) !== over ? {item: halfTurnedPart(part, def?.model3d || fp.model3d), footprint: halfTurned(fp), spun: true} : {item: part, footprint: fp, spun: false};
    const drawing = (fp, def, defs, bottom, inner = 0) => { const as = framed({layer: bottom ? "Bottom" : "Top"}, fp, def, defs, bottom).footprint; return bottom ? {...footprint(as, inner), ...bodiesDrawn(fp, def, defs, true)} : as; };
    /** @param {any} own */
    function bodiesDrawn(own, def, defs, bottom) {
      const {bodies3d, model3d} = own, sp = turned(def, defs, {layer: bottom ? "Bottom" : "Top"}) !== bottom, model = m => { const at = sp ? turnedPose(m) : m; return bottom ? halfTurn(at) : at; };
      return {...(bodies3d && {bodies3d: bodies3d.map(bd => bodyOn(null, sp ? spunBody(bd) : bd))}), ...(model3d && {model3d: model(model3d)})};
    }
    function drawnBelow(def, placed) {
      if (def?.turnedOver === true || placed === "Top") return !!def?.turnedOver;
      const read = !def?.state && (def?.source?.kind === "pcb-import" || !!def?.sourceRecord || /^(PCB|KiCad|EasyEDA|Eagle) footprints$/.test(def?.category || "")), faces = facing(def) === "Bottom";
      return placed ? read || faces : faces && (!!def.mirrorOf || read && def.turnedOver !== false);
    }
    function placements(proj) {
      const defs = new Map((proj?.library || []).map(d => [d.id, d])), uses = new Map();
      const root = def => { let over = false; for (let k = 0, from; k < 9 && def?.mirrorOf && (from = defs.get(def.mirrorOf)); k++) { def = from; over = !over; } return {def, over}; };
      for (const board of proj?.documents || []) if (board.kind === "pcb") for (const it of board.items || []) {
        if (it.kind !== "part") continue;
        const {def, over} = root(defs.get(it.def)), side = over ? opposite[sideOf(it)] : sideOf(it);
        if (def && uses.get(def.id)?.side !== "Top") uses.set(def.id, {side, board});
      }
      return {defs, uses, root};
    }
    const lying = (proj, {uses, root} = placements(proj)) => { const unplaced = proj?.documents?.some(d => d.kind === "pcb") ? undefined : "Top"; return of => { const {def, over} = root(of); return drawnBelow(def, uses.get(def?.id)?.side ?? unplaced) !== over ? "Bottom" : "Top"; }; };
    function mechanicalTwin(def, names) {
      const word = /bottom|bot(?![a-z])|top/i, sided = Object.entries(names || {}).filter(([, name]) => word.test(name));
      if (def.category !== "PCB footprints" && !sided.length) return name => DRAWN[name] || name;
      const plain = (name, swap) => name.replace(word, w => /^t/i.test(w) !== swap ? "top" : "bottom").toLowerCase();
      const at = new Map(sided.map(([k, name]) => [plain(name, false), k])), twins = new Map(sided.map(([k, name]) => [k, at.get(plain(name, true)) || k]));
      return name => twins.get(name) || (def.category === "PCB footprints" ? name : DRAWN[name] || name);
    }
    function libraryDrawings(proj) {
      const at = placements(proj), {defs, uses} = at, lies = lying(proj, at);
      return def => {
        if (!def?.footprint || def.mirrorOf || lies(def) !== "Bottom") return def;
        const {turnedOver, ...out} = def, twin = mechanicalTwin(def, uses.get(def.id)?.board.layerNames);
        const moved = rows => rows.map(drawn => drawn.layer == null ? drawn : {...drawn, layer: twin(drawn.layer)});
        const draw = fp => { const own = drawing(fp, def, defs, true); return {...own, shapes: moved(own.shapes), ...(own.bodies3d && {bodies3d: moved(own.bodies3d)})}; };
        return {...out, ...bodiesDrawn({model3d: def.model3d}, def, defs, true), footprint: draw(def.footprint), ...(def.footprints && {footprints: def.footprints.map(draw)})};
      };
    }
    const mirrored = (def, inner = 0) => { const side = sideWith(mechanicalTwin(def)); return {...def, mirrorOf: def.id, modelTurned: !def.mirrorOf || def.modelTurned === false, footprint: footprint(def.footprint, inner, false, side), ...(Array.isArray(def.footprints) && {footprints: def.footprints.map(fp => footprint(fp, inner, false, side))})}; };
    function inPlaceOf(other, def, defs, bottom) {
      if (!other?.footprint) return other;
      const at = {layer: bottom ? "Bottom" : "Top"}, on = drawnBelow(other) === bottom ? other : mirrored(other), over = turned(def, defs, at);
      if (turned(on, defs, at) === over) return on;
      const out = standalone(on, defs), model = out.model3d && {model3d: turnedPose(out.model3d)};
      return {...out, ...model, turnedOver: over, footprint: halfTurned(out.footprint), ...(out.footprints && {footprints: out.footprints.map(halfTurned)})};
    }
    const original = (def, defs, depth = 0) => { const from = def?.mirrorOf && depth <= 8 ? definitionOf(defs, def.mirrorOf) : null; return from?.footprint ? original(from, defs, depth + 1) : def; };
    const placed = (item, fp) => item?.mirror === true && fp ? {item: {...globalThis.WafflePackedBoard.plain(item), mirror: false}, footprint: footprint(fp, 0, false, keep)} : {item, footprint: fp};
    return {layer, lettering, labelRows, partText, pad, padArtwork, rotatedSlot, namesSide, shape, footprint, body, bodyFlipped, bodyOn, halfTurn, keepsOldPose, modelHolder, sameModel, modelPlaced, modelOn, standalone, turned, rotation, angleAt, labelsTurned: spunRows, halfTurnedPart, framed, drawing, bodiesDrawn, lying, mechanicalTwin, libraryDrawings, mirrored, inPlaceOf, original, placed, placedShape: s => shape(s, 0, keep)};
  })();
  // ---- Pin art, pin text, bounds, packages ----
  const PIN_DIR = Object.freeze({left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1]});
  function pinArt(pin, dir, length, tag = {}) {
    const tip = [r6(pin.x), r6(pin.y)], base = [r6(pin.x - dir[0] * length), r6(pin.y - dir[1] * length)], dot = pin.inverted ? .5 : 0;
    /** @type {any[]} */
    const art = [{kind: "path", style: "pin", points: [tip, [r6(base[0] + dir[0] * 2 * dot), r6(base[1] + dir[1] * 2 * dot)]], pinArt: true, ...tag}];
    if (pin.inverted) art.push({kind: "circle", style: "body", x: r6(base[0] + dir[0] * dot), y: r6(base[1] + dir[1] * dot), r: dot, pinArt: true, ...tag});
    if (pin.clock) { const n = [-dir[1], dir[0]]; art.push({kind: "path", style: "body", pinArt: true, ...tag, points: [[r6(base[0] + n[0] * .7), r6(base[1] + n[1] * .7)], [r6(base[0] - dir[0] * 1.1), r6(base[1] - dir[1] * 1.1)], [r6(base[0] - n[0] * .7), r6(base[1] - n[1] * .7)]]}); }
    return art;
  }
  const shownPinText = def => !def?.sourceSymbolShapes && Array.isArray(def?.schDrawing?.pins) ? def.schDrawing.pins : [];
  const textMode = x => Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : x?.alt == null ? null : x.alt ? 1 : 0;
  const pinTextByTip = text => { const m = new Map(); for (const t of text) { const k = pointKey(t.end); if (!m.has(k)) m.set(k, []); m.get(k).push(t); } return m; };
  function pinTextFor(p, text, used, byTip) {
    const m = textMode(p), part = p.part || 0;
    const at = (byTip ? byTip.get(pointKey([p.x, p.y])) || [] : text).filter(t => !used.has(t) && same(t.end, [p.x, p.y]) && (!t.part || t.part === part) && (m == null || textMode(t) == null || textMode(t) === m));
    at.sort((a, b) => Number((a.part || 0) !== part) - Number((b.part || 0) !== part));
    const t = at.find(x => x.number === String(p.number)) || at.find(x => !x.number) || at[0]; if (t) used.add(t); return t;
  }
  // The looks that a pin's name and number can have of their own (schDrawing.pins), beside schDrawing.pinFont.
  const PIN_TEXT_PAINT = Object.freeze(["nameFont", "numberFont", "nameMargin", "numberMargin"]);
  const isPinText = s => s?.kind === "text" && !!(s.kicadPinName || s.pinNameText || s.schPaint?.pinNameFallback || s.pinArt);
  function pinTextShown(def, pinList) {
    const text = shownPinText(def), shapes = def?.symbol?.shapes || [], used = new Set(), out = new Map(), byTip = pinTextByTip(text);
    const original = !text.length && !!(def?.sourceName || def?.source?.file || shapes.some(isPinText)), drawnNames = shapes.some(s => s.kicadPinName);
    const own = new Set(pinList.filter(p => (byTip.get(pointKey([p.x, p.y])) || []).some(t => same(t.end, [p.x, p.y]) && (t.number ? t.number === String(p.number) : t.name === p.name))));
    for (const p of [...own, ...pinList.filter(p => !own.has(p))]) {
      const name = !p.hideName && p.showName !== false, number = !p.hideNumber && p.showDesignator !== false, t = original || p.hidden ? null : pinTextFor(p, text, used, byTip);
      out.set(p, t === null ? {name, number} : {name: !!t?.name || drawnNames && name, number: !!t?.number});
    }
    return out;
  }
  function pins(item, def, kind) {
    const g = gate(geometries(def, kind, item), item, kind === "pcb" ? 1 : def), list = g?.pins || g?.pads;
    if (!list?.length) return [];
    const ix = item.x, iy = item.y, a = item.angle || 0, mirror = !!item.mirror, n = list.length, out = new Array(n);
    if (!a) { for (let k = 0; k < n; k++) { const pin = list[k]; out[k] = {...pin, at: [(mirror ? -pin.x : pin.x) + ix, pin.y + iy]}; } return out; }
    turnTo(a); const c = turnC, s = turnS, mc = mirror ? -c : c, ms = mirror ? -s : s;
    for (let k = 0; k < n; k++) { const pin = list[k]; out[k] = {...pin, at: [pin.x * mc - pin.y * s + ix, pin.x * ms + pin.y * c + iy]}; }
    return out;
  }
  const terminalId = (owner, pin, number, occ) => owner + "/" + (pin.id || number + (occ ? "/" + occ : ""));
  function similarProperties(reference, criteria) {
    const tests = reference.filter(({key}) => criteria[key] && criteria[key] !== "any");
    return read => tests.every(({key, value}) => { const o = read(key); return (value === o || typeof value === "number" && typeof o === "number" && Math.abs(value - o) < 1e-6) === (criteria[key] === "same"); });
  }
  function symbolPoints(g) {
    const pts = []; if (!g) return pts;
    const shapes = g.shapes, pads = g.pads, gPins = g.pins;
    if (shapes) for (let i = 0; i < shapes.length; i++) {
      const s = shapes[i];
      if (s.points) { const sp = s.points; for (let j = 0; j < sp.length; j++) pts.push(sp[j]); }
      else if (s.kind === "circle") pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]); else pts.push([s.x, s.y]);
    }
    if (pads) for (let i = 0; i < pads.length; i++) { const p = pads[i]; pushPadCorners(pts, p.x, p.y, p.w, p.h, p.angle || 0, !!p.mirror); }
    if (gPins) for (let i = 0; i < gPins.length; i++) pts.push([gPins[i].x, gPins[i].y]);
    return pts;
  }
  function itemPoints(item, def, kind) {
    if (item.dimension) { const pd = Host.get("pcbDraw"); if (pd) return pd.dimensionPoints(item); }
    if (item.points) return item.points;
    if (item.kind === "part") { const pts = symbolPoints(gate(geometries(def, kind, item), item, kind === "pcb" ? 1 : def)); if (pts.length) return transformPointsInPlace(pts, item); }
    if (item.kind === "pad" || item.kind === "via") return pushPadCorners([], item.x, item.y, item.w || item.diameter, item.h || item.diameter, item.angle || 0, !!item.mirror);
    if (Sem.KINDS.has(item.kind)) { const so = Host.get("schObjects"); if (so) { const b = so.box(item); return [[b[0], b[1]], [b[2], b[3]]]; } }
    return [[item.x, item.y]];
  }
  function bounds(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    if (Array.isArray(points)) {
      for (let i = 0; i < points.length; i++) { const p = points[i], x = p[0], y = p[1]; if (!Number.isFinite(x) || !Number.isFinite(y)) continue; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    } else for (const p of points) { const x = p[0], y = p[1]; if (!Number.isFinite(x) || !Number.isFinite(y)) continue; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }
  function docBounds(doc, defs) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const outline = doc.outline, items = doc.items;
    if (outline?.length) for (let i = 0; i < outline.length; i++) { const p = outline[i], x = p[0], y = p[1]; if (!Number.isFinite(x) || !Number.isFinite(y)) continue; if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; }
    for (let i = 0; i < items.length; i++) { const item = items[i], b = bounds(itemPoints(item, defs.get(item.def), doc.kind)); if (b) { if (b[0] < x0) x0 = b[0]; if (b[1] < y0) y0 = b[1]; if (b[2] > x1) x1 = b[2]; if (b[3] > y1) y1 = b[3]; } }
    return x0 === Infinity ? [-24, -16, 24, 16] : [x0, y0, x1, y1];
  }
  const naturalCmp = typeof Intl !== "undefined" && Intl.Collator ? new Intl.Collator("en", {numeric: true, sensitivity: "base"}).compare : (a, b) => a < b ? -1 : a > b ? 1 : 0;
  let elsewhere = {project: null, documents: []};
  const named = d => ({id: d.id, kind: d.kind, name: d.name, items: d.items.flatMap(i => i.kind !== "part" ? (i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port" ? [i] : [])
    : [{id: i.id, kind: "part", ref: i.ref, def: i.def, ...(i.link ? {link: i.link} : {}), ...(unitOf(i) ? {unit: unitOf(i), value: i.value, ...(i.parameters ? {parameters: i.parameters} : {})} : {})}])});
  const setElsewhere = (proj, docs = []) => { elsewhere = {project: proj, documents: docs}; };
  const everyDocument = proj => proj?.id === elsewhere.project ? [...proj.documents, ...elsewhere.documents] : proj?.documents || [];
  function packageTracker(proj = null) {
    const used = new Map(), packages = new Map();
    const reserve = (ref, entry, fresh = false) => {
      const key = upper(ref); if (!key) return;
      if (!used.has(key)) used.set(key, []); used.get(key).push(entry);
      if (entry?.unit) {
        if (!packages.has(key)) packages.set(key, {ref, def: entry.def, units: new Set(), sheets: new Set(), fresh, count: entry.unitCount, open: true, part: entry.item || null});
        const p = packages.get(key); if (p.def !== entry.def) p.open = false; p.units.add(entry.unit);
        if (entry.sheet) p.sheets.add(entry.sheet); if (!p.part && entry.item) p.part = entry.item;
      } else if (packages.has(key)) packages.get(key).open = false;
    };
    const finalize = () => { for (const p of packages.values()) if ((used.get(upper(p.ref)) || []).length !== p.units.size) p.open = false; };
    const freeUnit = (p, u, auto) => { if (!(p.count > 1)) return 0; if (Number.isInteger(u) && u >= 1 && u <= p.count && !p.units.has(u)) return u; if (auto) for (let k = 1; k <= p.count; k++) if (!p.units.has(k)) return k; return 0; };
    const findFit = (entry, opts = {}) => {
      const match = opts.match || (() => true), pref = opts.preferSheet || null; let best = null, bestUnit = 0;
      for (const p of packages.values()) {
        if (!p.open || p.def !== entry.def || !(p.count > 1) || p.units.size >= p.count) continue;
        const u = freeUnit(p, entry.unit, entry.autoUnit); if (!u || !match(p, u)) continue;
        if (!best) { best = p; bestUnit = u; continue; }
        const sd = pref ? Number(p.sheets.has(pref)) - Number(best.sheets.has(pref)) : 0;
        if (sd > 0 || sd === 0 && (Number(p.fresh) - Number(best.fresh) > 0 || Number(p.fresh) === Number(best.fresh) && naturalCmp(p.ref, best.ref) < 0)) { best = p; bestUnit = u; }
      }
      return best ? {pkg: best, unit: bestUnit} : null;
    };
    if (proj) {
      const defs = new Map((proj.library || []).map(d => [d.id, d])), otherRefs = [];
      for (const d of everyDocument(proj)) for (const i of d.items) {
        if (i.kind !== "part" || !i.ref || String(i.ref).includes("?")) continue;
        if (d.kind === "schematic") { const c = unitCount(defs.get(i.def)); reserve(i.ref, {def: i.def, unit: unitOf(i) || (c > 1 ? 1 : null), unitCount: c, sheet: d.id, item: i}); }
        else otherRefs.push(upper(i.ref));
      }
      finalize(); for (const key of otherRefs) if (!used.has(key)) used.set(key, []);
    }
    return {used, packages, reserve, finalize, freeUnit, findFit};
  }
  function nextRef(proj, prefix) { const base = String(prefix || "U").replace(/\?/g, "") || "U", used = new Set(everyDocument(proj).flatMap(d => d.items.filter(i => i.kind === "part" && i.ref).map(i => i.ref))); let n = 1; while (used.has(base + n)) n++; return base + n; }
  /** A pad that takes the net of a pin: it has a number and is not one of the footprint's own vias. */
  const isPinPad = p => p.number !== "" && p.number != null && !p.thermalVia && p.kind !== "via";
  /** The nets of a new part from this footprint, which can name those of the part that it was read from: none of its pins has one yet. */
  function newPinNets(fp) { const pads = fp?.pads || [], pins = new Set(pads.filter(isPinPad).map(p => String(p.number))); return Object.fromEntries(pads.filter(p => p.net && pins.has(String(p.number))).map(p => [p.number, ""])); }
  function instantiate(proj, def, p, angle = 0, other = null) {
    const fpName = other?.footprintName && footprintsOf(def).some(f => String(f.name || "").trim().toUpperCase() === String(other.footprintName).trim().toUpperCase()) ? other.footprintName : null;
    return {id: id(), kind: "part", def: def.id, ref: other?.ref || nextRef(proj, def.prefix || "U"), value: other?.value ?? def.value ?? def.name, link: other?.link || id(), x: p[0], y: p[1], angle, pinNets: newPinNets(resolveFootprint(def, {footprintName: fpName})), ...(fpName ? {footprintName: fpName} : {})};
  }
  function joinGate(item, pkg, /** @type {{value?: string, parameters?: Record<string, any>}} */ {value, parameters} = {}) {
    if (pkg.link) item.link = pkg.link; if ((value ?? pkg.value) != null) item.value = value ?? pkg.value;
    const merged = {...clone(pkg.parameters || {}), ...clone(parameters || {})}; if (Object.keys(merged).length) item.parameters = merged; else delete item.parameters; return item;
  }
  function packageRefs(defs) {
    const pkgs = new Map();
    return (item, sourceRef, allocate) => {
      const key = sourceRef && !/[?*]/.test(sourceRef) && (unitCount(defs.get(item.def)) || 1) > 1 ? upper(sourceRef) + "\n" + item.def : null;
      const pkg = key && pkgs.get(key), unit = unitOf(item) || 1;
      if (pkg && !pkg.units.has(unit)) { pkg.units.add(unit); item.ref = pkg.first.ref; joinGate(item, pkg.first, {value: item.value, parameters: item.parameters}); return; }
      item.ref = allocate(); if (key) pkgs.set(key, {first: item, units: new Set([unit])});
    };
  }
  // ---- Connectivity & net tags ----
  function autoNetName(doc, pinList) { if (doc?.netNaming !== "first-pin" && !/\.schdoc$/i.test(doc?.sourceName || "")) return ""; let b = pinList[0]; for (const p of pinList) if (p[0] < b[0] || p[0] === b[0] && p[1] < b[1]) b = p; return "Net" + b[0] + "_" + b[1]; }
  const AUTO_NET_NAME = /^(?:Net-\(.*\)|unconnected-\(.*\)|Net-?\d+(?:_\S+)?|Net-[^\s\d()-][^\s()-]*[\d?][^\s()-]*-\S+|Net-[^\s\d()-]*-\d+(?:_\S+)?|Net[^\s\d()_-][^\s()_-]*[\d?][^\s()-]*_\S+|Net[A-Za-z#]+_\d+(?:_\S+)?|N\$\d+|N_\d+|N\d{4,}|\$\$\$\d+|\$\d\w*)$/;
  const isAutoNetName = (name, pinList) => str(name) && (AUTO_NET_NAME.test(name) || (pinList?.autoNames instanceof Set ? pinList.autoNames.has(name) : Array.isArray(pinList) && /^Net/.test(name) && pinList.some(p => Array.isArray(p) && (name === "Net-" + p[0] + "-" + p[1] || name === "Net" + p[0] + "_" + p[1]))));
  const wireContactTolerance = 0.00011, NET_TAG_KINDS = Object.freeze(["netlabel", "power", "port", "offsheet"]), netTagKinds = new Set(NET_TAG_KINDS);
  const isNetTag = item => netTagKinds.has(item?.kind), netTagName = item => (!isNetTag(item) || item.harnessType || !str(item.text) || !item.text || Sem.isBus(item.text)) ? "" : item.text;
  const itemNet = (doc, item, nets) => !item ? "" : ((doc?.kind === "schematic" ? item.kind === "wire" ? "byWire" : isNetTag(item) || item.kind === "junction" ? "byTag" : null : null) && nets?.()?.[item.kind === "wire" ? "byWire" : "byTag"]?.get(item.id)) || item.net || "";
  function connectivity(doc, defs, nodes = null) { const span = Host.performance()?.begin("schematic", "compute"); return span ? span.run(buildConnectivity, doc, defs, nodes) : buildConnectivity(doc, defs, nodes); }
  function buildConnectivity(doc, defs, nodes) {
    const parent = new Map(), coords = new Map(), contacts = [], names = [], tags = [], wires = [], entryNodes = new Set();
    const node = p => { const k = pointKey(p); if (!parent.has(k)) { parent.set(k, k); coords.set(k, p); } return k; };
    const root = k => { let r = k; while (parent.get(r) !== r) r = parent.get(r); while (k !== r) { const n = parent.get(k); parent.set(k, r); k = n; } return r; };
    const join = (a, b) => { const x = root(a), y = root(b); if (x !== y) parent.set(y, x); };
    const masked = doc.kind === "schematic" ? Host.get("schObjects")?.maskedIds?.(doc, defs) : null;
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (i.kind === "part") for (const pin of pins(i, defs.get(i.def), "schematic")) contacts.push({i, pin, key: node(pin.at)});
      if (i.kind === "wire" && i.points.length > 1) { const keys = wireVertices(i.points).map(node); for (const k of keys.slice(1)) join(keys[0], k); wires.push([i, keys[0]]); if (i.net) names.push([keys[0], i.net]); }
      if (i.kind === "junction") tags.push([node([i.x, i.y]), i.id]);
      if (i.kind === "netlabel" && !Sem.isBus(i.text)) { const k = node([i.x, i.y]); if (i.text) names.push([k, i.text]); tags.push([k, i.id]); }
      if (Sem.KINDS.has(i.kind)) for (const [p, name, entry] of Sem.netSources(i)) { const k = node(p); if (isNetTag(i)) tags.push([k, i.id]); else nodes?.push([i.id + "/" + entry, k]); if (name) names.push([k, name]); else entryNodes.add(k); }
    }
    Sem.joinSegments(coords, wires, wireContactTolerance, join, 2);
    const harness = Host.get("harness"), harnessBind = harness?.bindLocal?.(harness?.harnessNetworks?.(doc, {masked}), {node, parent, join});
    let wiredRoots;
    for (const c of contacts) {
      const imp = implicitPowerNet(c.pin); if (!imp) continue;
      wiredRoots ??= new Set([...wires.map(w => w[1]), ...names.map(n => n[0]), ...entryNodes, ...(harnessBind?.hRoots?.values() || [])].map(root));
      if (!wiredRoots.has(root(c.key))) names.push([c.key, imp]);
    }
    const labelRoots = new Map(); for (const [k, name] of names) { if (labelRoots.has(name)) join(k, labelRoots.get(name)); else labelRoots.set(name, k); }
    harnessBind?.joinBus(labelRoots);
    const groups = new Map(), grp = k => { const r = root(k); if (!groups.has(r)) groups.set(r, {names: new Set(), pins: [], wires: []}); return groups.get(r); };
    for (const [k, name] of names) grp(k).names.add(name); for (const c of contacts) grp(c.key).pins.push(c); for (const [w, k] of wires) grp(k).wires.push(w);
    const byPin = new Map(), byWire = new Map(), byTag = new Map(), wireGroup = new Map(), nets = [], autoNames = new Set(), rootNet = new Map();
    for (const [r, g] of groups) {
      for (const w of g.wires) wireGroup.set(w.id, r);
      if (g.pins.length < 2 && !g.wires.length && !g.names.size) continue;
      const first = g.pins[0], name = [...g.names][0] || (first ? autoNetName(doc, g.pins.map(c => [c.i.ref, c.pin.number])) || "Net-" + first.i.ref + "-" + first.pin.number : "Net-" + (nets.length + 1));
      if (!g.names.size || name.startsWith("Net") && isAutoNetName(name, g.pins.map(c => [c.i.ref, c.pin.number]))) autoNames.add(name);
      for (const c of g.pins) byPin.set(c.i.id + "/" + c.pin.number, name); for (const w of g.wires) byWire.set(w.id, name);
      rootNet.set(r, name); nets.push({name, pins: g.pins.length, wires: g.wires.length, conflict: g.names.size > 1});
    }
    for (const [k, tagId] of tags) { const name = rootNet.get(root(k)); if (name) byTag.set(tagId, name); }
    if (nodes) {
      const dots = new Set(doc.items.filter(i => i.kind === "junction").map(i => i.id));
      for (const [k, tagId] of tags) if (!dots.has(tagId)) nodes.push([tagId, k]);
      for (const c of contacts) nodes.push([c.i.id + "/" + c.pin.number, c.key]);
      for (const [k, name] of names) nodes.push(["=" + name, k]);
      for (const n of nodes) n[1] = root(n[1]);
    }
    return {byPin, byWire, byTag, wireGroup, nets, autoNames};
  }
  const sheetEntry = (proj, doc, defs, host) => globalThis.WaffleJournal?.sheetEntry?.(proj, doc, defs, host);
  const sheetNets = (proj, doc, defs, host) => { const e = sheetEntry(proj, doc, defs, host); return e ? (e.names ??= globalThis.Waffle.connectivity(doc, defs)) : globalThis.Waffle.connectivity(doc, defs); };
  // ---- Keepouts, moveItem, wire stretch & schematic attachments ----
  const keepoutBits = Object.freeze({via: 1, track: 2, copper: 4, smdPad: 8, throughPad: 16});
  const keepoutBlocks = (item, kind) => item.keepoutRestrictions == null ? !item.planeVoid || kind === "copper" : !!(item.keepoutRestrictions & keepoutBits[kind]);
  function moveItem(item, dx, dy, src = item) {
    if (item.kind === "imageMarkup") return;
    if (src.points) {
      const S = regionShapeProvider, reg = S?.regionOf?.(src), move = ([x, y]) => [x + dx, y + dy], hold = src !== item && !(dx || dy);
      if (src.arc?.kind === "arc") item.arc = hold ? src.arc : {...src.arc, c: move(src.arc.c)};
      item.points = hold ? src.points : src.points.map(move);
      if (Number.isFinite(src.x) && Number.isFinite(src.y)) { item.x = src.x + dx; item.y = src.y + dy; }
      if (reg) item.regionShape = hold ? reg : {...S.translate(reg, dx, dy), sig: S.signature(item.points)};
    } else { item.x = src.x + dx; item.y = src.y + dy; }
  }
  const wireStretches = new WeakMap(), copyWirePoints = pts => pts.map(([x, y]) => [x, y]);
  const exactWirePoints = (a, b) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);
  const wireStretchState = w => { const k = wireStretches.get(w); if (k?.points === w.points && exactWirePoints(w.points, k.state.path)) return k.state; };
  const restoreWireStretch = (w, st) => { if (st && exactWirePoints(w.points, st.path)) wireStretches.set(w, {points: w.points, state: st}); else wireStretches.delete(w); };
  function wireStretch(wire, anchors = [], {spur = false} = {}) {
    const pts = wire.points, old = wireStretchState(wire);
    const canReuse = old && anchors.every(at => old.base.some((p, i) => i && nearSegment(at, old.base[i - 1], p) < wireContactTolerance));
    const base = canReuse ? old.base : copyWirePoints(pts), stops = copyWirePoints(anchors); spur ||= !!(canReuse && old.spur);
    return {points: pts, spur,
      apply(start, end, turn = undefined) {
        start ??= pts[0]; end ??= pts.at(-1);
        if (same(start, pts[0]) && same(end, pts.at(-1))) { wire.points = pts; restoreWireStretch(wire, old); return pts; }
        const path = G().wirePathAt(base, stops, start, end, turn);
        wire.points = copyWirePoints(path); restoreWireStretch(wire, path === base ? undefined : {base, path: copyWirePoints(path), spur}); return wire.points;
      },
      retract(start, end, far) {
        start ??= pts[0]; end ??= pts.at(-1);
        const last = base.length - 1, along = p => { for (let n = 1; n <= last; n++) if (nearSegment(p, base[n - 1], base[n]) < wireContactTolerance) return n - 1 + Math.hypot(p[0] - base[n - 1][0], p[1] - base[n - 1][1]) / (Math.hypot(base[n][0] - base[n - 1][0], base[n][1] - base[n - 1][1]) || 1); return 0; };
        const held = stops.map(along), mS = !same(base[0], start), mE = !same(base[last], end);
        if (!mS) held.push(0); if (!mE) held.push(last); if (!far && last > 1) held.push(1, last - 1); held.sort((a, b) => a - b);
        const on = t => { const n = Math.min(Math.floor(t), last - 1), k = t - n; return [0, 1].map(c => +(base[n][c] + (base[n + 1][c] - base[n][c]) * k).toFixed(6)); };
        const core = held.length ? [on(held[0]), ...base.filter((_, n) => n > held[0] && n < held.at(-1)), on(held.at(-1))] : [start, start];
        wire.points = copyWirePoints(core);
        return route => {
          const legs = !held.length ? [[start, end]] : [mS && [start, core[0]], mE && [core.at(-1), end]], [head, tail] = legs.map(l => l ? route(...l) : []);
          if (!head || legs[1] && !tail) return false;
          const path = (held.length ? [...head, ...core, ...tail] : head).filter((p, n, arr) => !n || !same(p, arr[n - 1]));
          if (path.length === 1) path.push(path[0]);
          wire.points = copyWirePoints(path); restoreWireStretch(wire, {base, path, spur}); return true;
        };
      }
    };
  }
  const onWireSpan = (p, a, b) => (a[1] === b[1] ? Math.abs(p[1] - a[1]) < wireContactTolerance : a[0] !== b[0] || Math.abs(p[0] - a[0]) < wireContactTolerance) && nearSegment(p, a, b) < wireContactTolerance;
  const onWirePath = (p, pts) => pts.some((b, n) => n > 0 && onWireSpan(p, pts[n - 1], b));
  const isZeroLengthWire = i => i?.kind === "wire" && Array.isArray(i.points) && i.points.length >= 2 && i.points.every(p => same(p, i.points[0]));
  const isImplicitWire = i => !!i?.implicitNet && isZeroLengthWire(i);
  /** @param {any} doc @param {any} query @param {number[]} box */
  const nearBox = (doc, query, [x0, y0, x1, y1]) => query ? query([x0 - wireContactTolerance, y0 - wireContactTolerance, x1 + wireContactTolerance, y1 + wireContactTolerance]) : doc.items;
  function wireArms(p, pts) { let arms = 0; for (let n = 1; n < pts.length; n++) { const a = pts[n - 1], b = pts[n]; if (!same(a, b) && onWireSpan(p, a, b)) arms += Number(!same(a, p)) + Number(!same(b, p)); } return arms; }
  const terminalContacts = (item, defs) => item.kind === "part" ? pins(item, defs.get(item.def), "schematic").map(p => p.at) : item.kind === "junction" || item.kind === "netlabel" && !Sem.isBus(item.text) ? [[item.x, item.y]] : Sem.netSources(item).map(([p]) => p);
  function implicitExclusive(doc, defs, at, selected, query, maxArms = 1) {
    let arms = 0;
    for (const o of nearBox(doc, query, [at[0], at[1], at[0], at[1]])) {
      if (selected.has(o.id) || isImplicitWire(o)) continue;
      if (o.kind === "wire") { if (isZeroLengthWire(o)) { if (same(o.points[0], at)) return false; continue; } if ((arms += wireArms(at, o.points)) > maxArms) return false; }
      else if (o.kind !== "junction" && terminalContacts(o, defs).some(p => same(p, at))) return false;
    }
    return true;
  }
  function implicitPinWires(doc, defs, targets, options = {}) {
    if (doc?.kind !== "schematic") return [];
    const list = Array.isArray(targets) ? targets : [...(targets || [])], byId = list.some(str) ? new Map(doc.items.map(i => [i.id, i])) : null;
    const ids = new Set(list.map(t => str(t) ? t : t?.id).filter(Boolean)), parts = list.map(t => str(t) ? byId.get(t) : t).filter(i => i?.kind === "part");
    if (!parts.length) return [];
    const selected = options.selected || ids, lone = options.lone !== false, query = options.query, pinMap = new Map();
    for (const part of parts) for (const {at} of pins(part, defs.get(part.def), "schematic")) pinMap.set(pointKey(at), at);
    if (!pinMap.size) return [];
    const found = new Set();
    if (query) { for (const at of pinMap.values()) for (const o of nearBox(doc, query, [at[0], at[1], at[0], at[1]])) if (!selected.has(o.id) && isImplicitWire(o) && same(o.points[0], at)) found.add(o); }
    else for (const o of doc.items) if (!selected.has(o.id) && isImplicitWire(o) && pinMap.has(pointKey(o.points[0]))) found.add(o);
    if (!found.size || !lone) return [...found];
    const cache = new Map();
    return [...found].filter(w => { const k = pointKey(w.points[0]); if (!cache.has(k)) cache.set(k, implicitExclusive(doc, defs, w.points[0], selected, query, 0)); return cache.get(k); });
  }
  function filterBridgedStops(wire, stops, localWires, seeds = []) {
    const old = wireStretchState(wire); if (!old || !localWires.length) return;
    const onBase = [], offBase = [];
    for (const p of stops.values()) (onWirePath(p, old.base) ? onBase : offBase).push(p);
    for (const p of seeds) if (p && onWirePath(p, old.base)) onBase.push(p);
    if (!onBase.length || !offBase.length) return;
    const reached = new Map(onBase.map(p => [pointKey(p), p])), queue = [...onBase], rem = new Set(localWires);
    const push = p => { const k = pointKey(p); if (!reached.has(k)) { reached.set(k, p); queue.push(p); } };
    for (let i = 0; i < queue.length; i++) for (const w of rem) {
      if (!onWirePath(queue[i], w.points)) continue;
      rem.delete(w); wireVertices(w.points).forEach(push);
      for (const p of offBase) if (onWirePath(p, w.points)) push(p);
      for (const w2 of rem) for (const v2 of wireVertices(w2.points)) if (onWirePath(v2, w.points)) push(v2);
    }
    for (const p of offBase) if (reached.has(pointKey(p))) stops.delete(pointKey(p));
  }
  const tagKinds = new Set([...netTagKinds, "directive"]);
  function wireTaps(items, defs, wire, moving, routed = null, fixedEnds = null, skipEnds = null, contactsOf = null) {
    const pts = wire.points, ends = skipEnds || [pts[0], pts.at(-1)], stops = new Map(), box = bounds(pts); if (!box) return [];
    const ε = wireContactTolerance, localWires = [], old = wireStretchState(wire);
    const add = p => { if (!ends.some(e => e && same(p, e)) && onWirePath(p, pts)) stops.set(pointKey(p), p); };
    for (const o of items) {
      if (o === wire || o.id === wire.id || moving.has(o.id)) continue;
      if (o.kind === "wire") {
        const b = o.points?.length >= 2 && bounds(o.points);
        if (!b || b[0] > box[2] + ε || b[2] < box[0] - ε || b[1] > box[3] + ε || b[3] < box[1] - ε) continue;
        if (old && !routed?.has(o.id) && !routed?.has(o) && !isZeroLengthWire(o)) localWires.push(o);
        wireVertices(o.points).forEach(add);
        for (const p of wireVertices(pts)) if (onWirePath(p, o.points)) add(p);
      } else if (wire.kind !== "wire") (o.points || Sem.hotspots(o).concat([[o.x, o.y]])).forEach(add);
      else if (contactsOf) contactsOf(o).forEach(add);
      else if (o.kind === "part" || o.kind === "junction" || tagKinds.has(o.kind) || Sem.KINDS.has(o.kind)) terminalContacts(o, defs).forEach(add);
    }
    filterBridgedStops(wire, stops, localWires, fixedEnds === undefined ? ends : fixedEnds);
    return [...stops.values()];
  }
  /** @param {SchematicAttachmentOptions} [options] */
  function schematicAttachments(doc, defs, terminals, selected, options = {}) {
    const {query, lines = []} = options, routed = new Map(), dots = [], branches = [], implicits = [], contacts = new Map();
    /** @param {number[]} box */
    const around = box => nearBox(doc, query, box), stationary = i => !selected.has(i.id);
    const of = i => { if (!contacts.has(i)) contacts.set(i, terminalContacts(i, defs)); return contacts.get(i); };
    for (const at of new Map(terminals.map(p => [pointKey(p), p])).values()) {
      const incident = [], junctions = [], implicit = []; let arms = 0, stContact = false;
      for (const item of around([at[0], at[1], at[0], at[1]]).filter(stationary)) {
        if (item.kind === "wire") { const n = wireArms(at, item.points); if (n) { incident.push(item); arms += n; } else if (isImplicitWire(item) && same(item.points[0], at)) implicit.push(item); else if (isZeroLengthWire(item) && same(item.points[0], at)) stContact = true; }
        else if (of(item).some(p => same(p, at))) { if (item.kind === "junction") junctions.push(item); else stContact = true; }
      }
      if (arms > 1 || stContact) branches.push({at, fixed: junctions.length ? [junctions[0].x, junctions[0].y] : at, incident});
      else {
        for (const dot of junctions) dots.push({dot, at, original: [dot.x, dot.y]});
        for (const w of implicit) implicits.push({wire: w, at, original: w.points});
        if (incident.length) { const w = incident[0]; if (!routed.has(w)) routed.set(w, {wire: w, ends: [null, null]}); routed.get(w).ends[same(w.points[0], at) ? 0 : 1] = at; }
      }
    }
    for (const at of lines) for (const line of around([...at, ...at])) {
      if (line.kind !== "bus" && line.kind !== "signalharness" || !stationary(line)) continue;
      const arms = wireArms(at, line.points), end = [0, line.points.length - 1].findIndex(n => same(line.points[n], at));
      if (arms === 1 && end >= 0) { if (!routed.has(line)) routed.set(line, {wire: line, ends: [null, null]}); routed.get(line).ends[end] = at; }
      else if (arms) branches.push({at, fixed: at, incident: [line]});
    }
    for (const r of routed.values()) { const box = bounds(r.wire.points); r.session = wireStretch(r.wire, box ? wireTaps(around(box), defs, r.wire, selected, routed, [], r.ends, of) : []); }
    const affected = [...routed.keys(), ...dots.map(d => d.dot), ...implicits.map(w => w.wire)];
    return {
      affected, get linked() { return routed.size + dots.length + branches.length + implicits.length; },
      apply(targetFor, turn = undefined) {
        let structural = false; locks.automatic("attached", affected);
        for (const {session, ends} of routed.values()) session.apply(ends[0] && targetFor(ends[0]), ends[1] && targetFor(ends[1]), turn);
        for (const {dot, at, original} of dots) { const p = targetFor(at); [dot.x, dot.y] = p && !same(at, p) ? p : original; }
        for (const {wire, at, original} of implicits) { const p = targetFor(at); wire.points = p && !same(at, p) ? [p.slice(), p.slice()] : original; }
        for (const br of branches) {
          const dest = targetFor(br.at), needsLead = dest && !same(dest, br.at) && !br.incident.some(w => onWirePath(dest, w.points));
          if (needsLead && !br.wire) {
            const paint = br.incident[0]?.schPaint; br.wire = {id: id(), kind: br.incident[0]?.kind || "wire", points: [br.fixed, br.fixed], ...(paint && {schPaint: {...paint}})};
            br.session = wireStretch(br.wire, [], {spur: true}); doc.items.push(br.wire); affected.push(br.wire); structural = true;
          }
          br.session?.apply(null, needsLead ? dest : null);
        }
        return structural ? null : affected;
      },
      reroute(targetFor, route, {only, far = false, reverse = false}) {
        const legs = [...[...routed.values()].map(r => ({...r, ends: r.ends.map(e => e && targetFor(e))})),
          ...branches.filter(b => b.wire).map(b => ({wire: b.wire, session: b.session, ends: [null, targetFor(b.at)]}))].filter(r => only.has(r.wire)).map(r => r.session.retract(...r.ends, far));
        return (reverse ? legs.reverse() : legs).every(leg => leg(route));
      },
      finish() {
        locks.automatic("attached", affected);
        const collapsed = new Set(), was = new Map(), drop = () => { let n = 0; for (const it of doc.items) if (!collapsed.has(it)) doc.items[n++] = it; doc.items.length = n; };
        for (const r of [...routed.values(), ...branches]) if (r.session?.spur && r.wire && r.wire.points.every(p => same(p, r.wire.points[0]))) collapsed.add(r.wire);
        if (collapsed.size) drop();
        for (const {wire: lead} of branches) if (lead?.kind === "wire" && !collapsed.has(lead)) { const pts = clearOfWires(lead.points, doc.items.filter(i => i.kind === "wire" && i !== lead)); if (!exactWirePoints(pts, lead.points)) { was.set(lead, lead.points); lead.points = pts; } }
        if (was.size) {
          const nets = pts => pinGroups(doc.items.map(i => was.has(i) ? {...i, points: pts(i)} : i).filter(i => i.kind !== "wire" || i.points.length), defs);
          if (sameGroups(nets(i => was.get(i)), nets(i => i.points))) { for (const lead of was.keys()) if (!lead.points.length) collapsed.add(lead); }
          else { for (const [lead, pts] of was) lead.points = pts; was.clear(); }
          drop();
        }
        return !!(collapsed.size || was.size);
      }
    };
  }
  function pinTags(doc, defs, item, selected = new Set([item.id]), query, wired = false) {
    const out = [];
    for (const {at} of pins(item, defs.get(item.def), "schematic")) {
      const near = nearBox(doc, query, [at[0], at[1], at[0], at[1]]), on = o => o.kind === "wire" ? onWirePath(at, o.points) : terminalContacts(o, defs).some(p => same(p, at));
      const leaves = o => wired && (tagKinds.has(o.kind) || o.kind === "junction" || o.kind === "wire" && wireArms(at, o.points) === 1);
      for (const t of near) if (tagKinds.has(t.kind) && !t.locked && !selected.has(t.id) && !out.includes(t) && on(t) && !near.some(o => o !== t && o !== item && !isImplicitWire(o) && !leaves(o) && on(o))) out.push(t);
    }
    return out;
  }
  function pinGroups(items, defs, without = new Set()) {
    const nodes = [], nets = new Map(), out = new Map(); connectivity({kind: "schematic", items}, defs, nodes);
    for (const [k, net] of nodes) if (!without.has(k)) { if (!nets.has(net)) nets.set(net, []); nets.get(net).push(k); }
    for (const g of nets.values()) { g.sort(); for (const pin of g) out.set(pin, g[0]); } return out;
  }
  const sameGroups = (a, b) => [...a].every(([p, f]) => (b.get(p) ?? p) === f) && [...b].every(([p, f]) => (a.get(p) ?? p) === f);
  /** @param {{defs?: Map<string, Definition>, query?: (box: Box) => Item[], avoidPinShorts?: boolean, selected?: Iterable<string>}} [options] */
  function transformPart(doc, item, def, change, wires, options = {}) {
    const {defs = new Map([[item.def, def]]), query, avoidPinShorts = true, selected} = options;
    if (doc.kind !== "schematic") { Object.assign(item, change); return [item]; }
    const before = pins(item, def, doc.kind), turns = avoidPinShorts && ("mirror" in change && !!change.mirror !== !!item.mirror || "angle" in change && (change.angle || 0) !== (item.angle || 0));
    const chosen = selected ? new Set([item.id, ...selected]) : new Set([item.id]), tags = turns && options.defs && !wires ? pinTags(doc, defs, item, chosen, query) : [];
    const edges = wires ? null : schematicAttachments(doc, defs, before.map(p => p.at), new Set([...chosen, ...tags.map(t => t.id)]), {query});
    Object.assign(item, change);
    const after = pins(item, def, doc.kind), moved = new Map(before.map((p, i) => [pointKey(p.at), after[i].at]));
    const turn = avoidPinShorts ? {pins: [...moved.values()], step: Math.max(doc.grid || 1.27, 1.27) * 2} : undefined;
    const target = p => { const to = moved.get(pointKey(p)); return to && !same(to, p) ? to : null; }, carry = t => { const to = target([t.x, t.y]); return to && ([t.x, t.y] = to); };
    const moving = new Set([...chosen, ...(wires || []).filter(w => tagKinds.has(w.kind)).map(t => t.id)]), sessions = [], impCand = [], impMoves = [];
    for (const w of wires || []) if (w.kind === "wire") {
      if (isZeroLengthWire(w)) { if (isImplicitWire(w)) { const to = target(w.points[0]); if (to) impCand.push({wire: w, at: w.points[0], to}); } continue; }
      const start = target(w.points[0]), end = target(w.points.at(-1)); if (start || end) sessions.push({wire: w, old: w.points, start, end});
    }
    for (const c of impCand) {
      const mAt = new Set(moving);
      for (const s of sessions) if ((s.start && same(s.old[0], c.at) || s.end && same(s.old.at(-1), c.at)) && wireArms(c.at, s.old) === 1) mAt.add(s.wire.id);
      if (implicitExclusive(doc, defs, c.at, mAt, query, 0)) impMoves.push(c);
    }
    const groups = turns && (tags.length || edges?.linked || sessions.length || impMoves.length) ? pinGroups(doc.items, defs) : null;
    const routedIds = new Set(sessions.map(s => s.wire.id));
    for (const s of sessions) s.session = wireStretch(s.wire, wireTaps(doc.items, defs, s.wire, moving, routedIds, [...(!s.start ? [s.old[0]] : []), ...(!s.end ? [s.old.at(-1)] : [])]));
    tags.forEach(carry); const carried = new Set((wires || []).filter(t => tagKinds.has(t.kind) && carry(t)));
    locks.automatic("attached", [...sessions, ...impMoves].map(s => s.wire));
    for (const m of impMoves) m.wire.points = [m.to.slice(), m.to.slice()];
    const route = lead => { edges?.apply(p => moved.get(pointKey(p)), lead); for (const {start, end, session} of sessions) session.apply(start, end, lead); };
    route(turn);
    if (groups) { const copies = new Map([item, ...(wires || [])].map(o => [o.id, o])), now = () => pinGroups(doc.items.map(o => copies.get(o.id) || o), defs); if (!sameGroups(groups, now())) { route(undefined); if (!sameGroups(groups, now())) route(turn); } }
    if (edges) { edges.finish(); return [item, ...edges.affected, ...tags]; }
    const changed = [item], routed = new Map(sessions.map(s => [s.wire, s.old])), movedImp = new Set(impMoves.map(m => m.wire));
    for (const w of wires) {
      if (carried.has(w) || movedImp.has(w)) { changed.push(w); continue; }
      if (w.kind !== "wire") continue;
      const old = routed.get(w) || w.points;
      if (!routed.has(w) && old.some((p, i) => i && same(p, old[i - 1]))) { const cleaned = old.filter((p, i) => !i || !same(p, old[i - 1])); if (cleaned.length > 1) w.points = cleaned; }
      if (w.points !== old) changed.push(w);
    }
    return changed;
  }
  // ---- Variants, notebook records & project validation ----
  const allowedItems=new Set(["part", "wire", "track", "graphic", "label", "netlabel", "junction", "via", "pad", "polygon", "power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image", "imageMarkup", "compilemask", "blanket"]);
  const pcbTextJustifications = new Set(["top-left", "middle-left", "bottom-left", "top-center", "center", "bottom-center", "top-right", "middle-right", "bottom-right"]);
  const variants = (() => {
    const LIMIT = Object.freeze({variants: 64, name: 80, description: 1000, parts: 100000, params: 200, key: 300, text: 1000});
    const sameName = (a, b) => upper(a) === upper(b), NEWER = Symbol.for("atrium.compat.newer"), bad = msg => { throw Error("Assembly variants: " + msg); };
    const checkKeys = (o, allowed, where, lenient) => { if (!lenient) for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(where + " has the unknown field " + k + "."); };
    function checkParams(p, where) {
      if (!obj(p)) bad(where + " parameters must be an object."); const keys = Object.keys(p); if (keys.length > LIMIT.params) bad(where + " has too many parameters.");
      for (const k of keys) { if (!k || k.length > LIMIT.name) bad(where + " has an invalid parameter name."); if (p[k] !== null && !str(p[k]) || str(p[k]) && p[k].length > LIMIT.text) bad(where + " parameter " + k + " must be text or null."); }
    }
    function checkEntry(e, where, lenient) {
      if (!obj(e)) bad(where + " must be an object."); checkKeys(e, ["fitted", "alternate", "params"], where, lenient);
      if (e.fitted != null && typeof e.fitted !== "boolean") bad(where + " fitted must be true or false.");
      if (e.alternate != null) {
        const a = e.alternate; if (!obj(a)) bad(where + " alternate must be an object."); checkKeys(a, ["def", "value", "params"], where + " alternate", lenient);
        if (a.def != null && (!str(a.def) || !a.def || a.def.length > LIMIT.key)) bad(where + " alternate def must be a library ID.");
        if (a.value != null && (!str(a.value) || a.value.length > LIMIT.text)) bad(where + " alternate value must be text.");
        if (a.params != null) checkParams(a.params, where + " alternate");
      }
      if (e.params != null) checkParams(e.params, where);
    }
    function validate(list) {
      if (!Array.isArray(list)) bad("project.variants must be a list."); if (list.length > LIMIT.variants) bad("at most " + LIMIT.variants + " variants are supported.");
      const ids = new Set(), names = new Set(), lenient = !!list[NEWER];
      for (const v of list) {
        if (!obj(v)) bad("each variant must be an object."); if (!str(v.id) || !v.id || v.id.length > LIMIT.key || ids.has(v.id)) bad("each variant needs a unique id."); ids.add(v.id);
        if (!str(v.name) || !clean(v.name) || v.name.length > LIMIT.name) bad("each variant needs a name of at most " + LIMIT.name + " characters.");
        const n = upper(v.name); if (names.has(n)) bad("two variants are called " + v.name + "."); names.add(n);
        if (v.description != null && (!str(v.description) || v.description.length > LIMIT.description)) bad(v.name + " has an invalid description.");
        if (v.parts != null) {
          if (!obj(v.parts)) bad(v.name + " parts must be an object."); const keys = Object.keys(v.parts); if (keys.length > LIMIT.parts) bad(v.name + " lists too many parts.");
          for (const k of keys) { if (!k || k.length > LIMIT.key) bad(v.name + " has an invalid part key."); checkEntry(v.parts[k], v.name + " part " + k, lenient); }
        }
        checkKeys(v, ["id", "name", "description", "parts"], v.name, lenient);
      }
      return list;
    }
    const list = proj => Array.isArray(proj?.variants) ? proj.variants.filter(v => obj(v) && str(v.id)) : [];
    const byName = (proj, name) => str(name) && list(proj).find(v => sameName(v.name, name)) || null;
    function find(proj, ref) { const k = obj(ref) ? ref.id : ref; if (!str(k) || !k || !Array.isArray(proj?.variants)) return null; for (const v of proj.variants) if (obj(v) && v.id === k) return v; return str(ref) ? byName(proj, ref) : null; }
    const req = (proj, r, v) => { if (!v) throw Error("There is no assembly variant called " + (obj(r) ? r.name || r.id : r) + ". Variants: " + (list(proj).map(x => x.name).join(", ") || "none") + "."); return v; };
    const named = (proj, name) => req(proj, name, byName(proj, name));
    const current = (proj, r) => proj?.variantApplied !== undefined ? null : r === undefined ? (proj?.activeVariant ? find(proj, {id: proj.activeVariant}) : null) : (r === null || r === "" ? null : req(proj, r, find(proj, r)));
    // The name of the variant a project is read as: the one applied to it, else the one asked for or active; null: base design.
    const nameOf = (proj, r) => proj?.variantApplied?.name ?? current(proj, r)?.name ?? null;
    const lost = proj => proj?.activeVariant && proj.variantApplied === undefined && !current(proj) ? "The active assembly variant no longer exists. The base design was used." : "";
    const outputVariant = (proj, r) => { const v = current(proj, r); if (v && !Host.get("variants")) throw Error("Load assembly variants before generating this output."); return v; };
    const forOutput = (proj, r) => { outputVariant(proj, r); return Host.get("variants")?.forOutput(proj, r) ?? proj; };
    return Object.freeze({LIMIT, sameName, checkEntry, validate, list, byName, named, find, current, nameOf, lost, outputVariant, forOutput});
  })();
  const notebookKinds = new Set(["richtext", "math", "calculation", "widget", "imageMarkup", "notesLayer", "sticky", "callout", "reviewItem", "inkStroke"]);
  const NOTEBOOK_TF = [["sticky", "sticky"], ["callout", "callout"], ["ink", "inkStroke"], ["widget", "widget"], ["calculation", "calculation"]];
  function notebookItemKind(item) { if (notebookKinds.has(item?.kind)) return item.kind; if (item?.kind === "image") return item.asset ? "image" : null; if (item?.kind !== "textframe") return null; for (const [k, kind] of NOTEBOOK_TF) if (item[k] != null) return kind; return item.math === true ? "math" : item.richText != null ? "richtext" : null; }
  const isRichTextFrame = item => item?.kind === "textframe" && !!(notebookItemKind(item) || item.sketch || item.reviewChecklist || item.notebook);
  const isNoteTextFrame = item => item?.kind === "textframe" && !!(item.note || item.sticky != null || item.callout != null || item.ink != null);
  const notebookImage = (() => {
    const MEDIA = new Set(["image/heic", "image/heif", "image/jpeg", "image/png", "image/webp", "image/svg+xml", "image/gif"]), PDF = new Set(["application/pdf"]);
    const uv = n => Number.isInteger(n) && n >= 0 && n <= 1000000, pair = p => Array.isArray(p) && p.length === 2 && p.every(uv);
    const extentOK = e => Array.isArray(e) && e.length === 2 && e.every(n => Number.isInteger(n) && n > 0 && n <= 100000) && e[0] * e[1] <= 120000000;
    const regionOK = r => Array.isArray(r) && r.length === 4 && r.every(uv) && r[0] < r[2] && r[1] < r[3];
    const refOK = (r, ok) => !!r && /^[a-f0-9]{64}$/.test(r.sha256) && Number.isSafeInteger(r.byteLength) && r.byteLength > 0 && r.byteLength <= 256 * 1048576 && ok.has(r.mediaType);
    const displayName = s => str(s) && s.length > 0 && s.length <= 255 && !/[\\/\u0000-\u001f]/.test(s);
    const validMark = m => str(m.imageId) && m.imageId.length > 0 && m.imageId.length <= 1024 && ["arrow", "ellipse", "box", "highlight", "text"].includes(m.shape) && pair(m.at) && pair(m.to) && uv(m.width) && m.width > 0 && /^#[0-9a-f]{6}$/i.test(m.colour) && (!m.points || m.shape === "highlight" && Array.isArray(m.points) && m.points.length <= 100000 && m.points.every(p => Array.isArray(p) && p.length === 3 && uv(p[0]) && uv(p[1]) && Number.isInteger(p[2]) && p[2] >= 0 && p[2] <= 255)) && (m.richText == null || m.shape === "text" && (str(m.richText) && m.richText.length <= 4096 || obj(m.richText) && JSON.stringify(m.richText).length <= 65536));
    const valid = i => refOK(i.asset, MEDIA) && displayName(i.name) && (i.extent === undefined || extentOK(i.extent)) && (!i.crop || regionOK(i.crop)) && [i.x, i.y, i.w, i.h].every(Number.isFinite) && i.w > 0 && i.h > 0 && (i.angle == null || Number.isFinite(i.angle)) && [i.caption, i.alt].every(s => s == null || str(s) && s.length <= 4096) && (!i.clip || i.asset.mediaType === "image/png" && refOK(i.clip.source, PDF) && displayName(i.clip.name) && Number.isInteger(i.clip.page) && i.clip.page >= 1 && i.clip.page <= 100000 && regionOK(i.clip.region));
    return Object.freeze({MEDIA, valid, validMark, extentOK, regionOK, displayName, refOK});
  })();
  const validInfinitePdfOptions = (o, lenient = false) => !obj(o) || (o.infiniteLayout === undefined || ["fit", "frames", "tile"].includes(o.infiniteLayout) || lenient && str(o.infiniteLayout) && o.infiniteLayout.length <= 64) && (o.infiniteScale === undefined || Number.isFinite(o.infiniteScale) && o.infiniteScale > 0);
  // ---- Project validator helpers ----
  const TP_SIDES = new Set(["Top", "Bottom", "Both"]), endless = v => typeof v === "number" && !Number.isFinite(v), drillIdx = n => Number.isSafeInteger(n) && n >= 0;
  const vInvalid = () => { throw Error("Invalid Waffle editor model."); }, chk = ok => { if (!ok) vInvalid(); };
  const vPos = v => chk(xy(v.x) && xy(v.y) && (v.angle == null || xy(v.angle))), points = v => chk(Array.isArray(v) && v.every(point));
  const vFuture = c => { if (c.normalize && c.p.atriumCompat?.readOnly) c.p.atriumCompat.lossless = false; };
  const vSourceVersion = (v, c) => { if (v === 1) return; chk(c.lenient && Number.isInteger(v) && v > 1); vFuture(c); };
  const vPinMap = m => { chk(obj(m)); for (const [k, v] of Object.entries(m)) chk(str(k) && Array.isArray(v) && v.every(str)); };
  const vDisplayFlags = v => chk((v.alt == null || typeof v.alt === "boolean") && (v.displayMode == null || Number.isInteger(v.displayMode) && v.displayMode >= 0));
  const vPartChoices = l => chk(Array.isArray(l) && l.length <= 50 && l.every(c => obj(c) && str(c.mpn) && c.mpn.trim()));
  const vKeepout = v => chk((v.keepoutRestrictions == null || Number.isInteger(v.keepoutRestrictions) && v.keepoutRestrictions >= 0 && v.keepoutRestrictions <= 31) && (v.planeVoid == null || typeof v.planeVoid === "boolean") && (v.mcadZ == null || Array.isArray(v.mcadZ) && v.mcadZ.length === 2 && xy(v.mcadZ[0]) && (v.mcadZ[1] == null || xy(v.mcadZ[1]))) && (v.mcadVolume == null || typeof v.mcadVolume === "boolean"));
  const vContour = (v, c, fut = false) => { chk(Array.isArray(v) && v.length > 0 && v.length <= 1e6); for (const g of v) { chk(obj(g)); if (g.kind === "line") chk(point(g.a) && point(g.b)); else if (g.kind === "arc") chk(validPathArc(g)); else { chk(fut && str(g.kind) && g.kind); vFuture(c); } } };
  const vRegion = (v, c) => { chk(obj(v)); if (c.lenient && Number.isInteger(v.version) && v.version > 1) { vFuture(c); return; } chk(v.version === 1 && Array.isArray(v.cutouts) && (v.sig == null || str(v.sig))); vContour(v.contour, c, c.lenient); for (const r of v.cutouts) vContour(r, c, c.lenient); };
  const vSourceText = (v, c) => { const b = v.sourceTextBox, g = b?.letterSet; chk((g == null || Number.isSafeInteger(g) && g >= 0) && (b?.writingOffset == null || point(b.writingOffset))); if (b?.sourceJustify != null && !pcbTextJustifications.has(b.sourceJustify)) { chk(c.lenient && str(b.sourceJustify) && b.sourceJustify.length > 0 && b.sourceJustify.length <= 64); vFuture(c); } };
  function* vEncoded(v, cap, badBytes) {
    chk(str(v) && v.length > 0 && v.length % 4 === 0);
    const pad = v.endsWith("==") ? 2 : v.endsWith("=") ? 1 : 0, end = v.length - pad, bytes = v.length / 4 * 3 - pad;
    chk(bytes <= cap && !badBytes?.(bytes)); for (let i = 0; i < end; i += 65536) { chk(validBase64Slice(v, i, Math.min(i + 65536, end))); if (end > 65536) yield; } return bytes;
  }
  function* vLetterSets(v, c) {
    chk(Array.isArray(v));
    for (const t of v) { chk(obj(t)); for (const [ch, row] of Object.entries(t)) { chk(/^(0|[1-9][0-9]{0,6})$/.test(ch) && +ch <= 0x10ffff && Array.isArray(row) && row.length === 2 && Number.isInteger(row[0]) && row[0] >= -2147483648 && row[0] <= 2147483647); yield* vEncoded(row[1], Infinity); if (++c.n % 128 === 0) yield; } if (++c.n % 128 === 0) yield; }
  }
  function* vAssets(v, c) {
    chk(Array.isArray(v)); const byId = new Map(), one = 32 * 1048576; let bytes = 0;
    for (const a of v) {
      chk(obj(a) && str(a.id) && a.id && !byId.has(a.id) && str(a.file) && (a.checksum == null || Number.isInteger(a.checksum) && a.checksum >= 0 && a.checksum <= 0xffffffff) && [a.zlib, a.stepText, a.assetId].filter(x => x != null).length <= 1 && (a.assetId == null || str(a.assetId) && a.assetId));
      byId.set(a.id, a); if (a.zlib != null) bytes += yield* vEncoded(a.zlib, one);
      if (a.stepText != null) { chk(str(a.stepText) && a.stepText.length > 0 && a.stepText.length <= one); bytes += a.stepText.length; }
      chk(bytes <= 2 * one); if (++c.n % 128 === 0) yield;
    }
    for (const a of v) if (a.assetId != null) { const t = byId.get(a.assetId); chk(t && (t.zlib != null || t.stepText != null)); }
  }
  // A 3D body record of an Altium cylinder that stands upright: its outline between its heights, as an extruded body is.
  const isUprightCylinder = b => b.modelType === "2" && !b.rotation[0] && !b.rotation[1];
  function* vBodies(v, c) {
    chk(Array.isArray(v)); const side = s => s === "Top" || s === "Bottom";
    for (const b of v) {
      chk(obj(b) && ["step", "extruded", "unsupported"].includes(b.type) && str(b.layer) && side(b.side) && side(b.ownerSide) && [b.sourceRecord, b.identifier, b.modelId].every(str) && (b.modelType == null || str(b.modelType)) && (b.shapeRecord == null || str(b.shapeRecord)) && point(b.at) && [b.angle, b.dz, b.minZ, b.maxZ].every(xy) && Array.isArray(b.rotation) && b.rotation.length === 3 && b.rotation.every(xy) && Array.isArray(b.rings) && b.rings.length <= 257 && (b.color == null || Number.isInteger(b.color) && b.color >= 0 && b.color <= 0xffffff) && (b.opacity == null || xy(b.opacity) && b.opacity >= 0 && b.opacity <= 1) && (b.footprintModel == null || typeof b.footprintModel === "boolean"));
      for (const ring of b.rings) { chk(Array.isArray(ring) && ring.length >= 3 && ring.length <= 20000); points(ring); if (++c.n % 128 === 0) yield; }
      if (b.contour != null) vContour(b.contour, c); if (++c.n % 128 === 0) yield;
    }
  }
  function* vBodyGeom(v, c) { if (v.bodyModelVersion != null) vSourceVersion(v.bodyModelVersion, c); if (v.bodyModels != null) yield* vAssets(v.bodyModels, c); if (v.bodies3d != null) yield* vBodies(v.bodies3d, c); }
  const vPlane = p => { chk(obj(p.powerPlane) && str(p.layer) && /^Inner /.test(p.layer) && str(p.powerPlane.sourceLayer) && /^PLANE(?:[1-9]|1[0-6])$/.test(p.powerPlane.sourceLayer)); for (const a of [p.powerPlane.pad, p.powerPlane.via]) chk(a == null || obj(a) && [a.expansion, a.airGap, a.width].every(n => xy(n) && n >= 0 && n <= 1000) && [2, 4].includes(a.entries)); };
  const vSchPaint = v => chk(obj(v) && (v.size == null || xy(v.size) && v.size > 0) && (v.angle == null || xy(v.angle)) && (v.type !== "port" || point(v.offset) && xy(v.width) && v.width >= 0 && xy(v.height) && v.height > 0) && (v.type !== "power" || xy(v.direction) && xy(v.style)));
  const vSheetDrawing = (s, c) => { chk(obj(s) && xy(s.width) && s.width > 0 && xy(s.height) && s.height > 0 && xy(s.grid) && s.grid > 0 && Array.isArray(s.frame)); for (const a of s.frame) { chk(obj(a)); if (a.kind === "path") points(a.points); else if (a.kind === "text") { vPos(a); vSchPaint(a); chk(str(a.text)); } else chk(c.lenient && str(a.kind)); } };
  const vPinAnnotations = list => { chk(Array.isArray(list)); for (const p of list) { chk(obj(p) && point(p.start) && point(p.end) && point(p.direction) && str(p.name) && str(p.number) && (p.nameMargin == null || xy(p.nameMargin)) && (p.numberMargin == null || xy(p.numberMargin))); if (p.nameFont != null) vSchPaint(p.nameFont); if (p.numberFont != null) vSchPaint(p.numberFont); } };
  const vItemPaint = v => { vSchPaint(v); if (v.ref != null) vSchPaint(v.ref); if (v.value != null) vSchPaint(v.value); if (v.crossReferences != null) { chk(Array.isArray(v.crossReferences)); for (const x of v.crossReferences) { vSchPaint(x); chk(point(x.at) && str(x.text) && x.crossReferences == null); } } if (v.parameters != null) { chk(obj(v.parameters)); for (const p of Object.values(v.parameters)) { vSchPaint(p); chk(point(p.at) && str(p.text) && (p.caption == null || str(p.caption))); } } };
  const vRestoredDrawing = (s, c) => { chk(obj(s) && obj(s.items) && obj(s.definitions)); vSheetDrawing(s.sheet, c); for (const st of Object.values(s.items)) { chk(obj(st) && (st.symbol == null || str(st.symbol)) && (st.fill == null || typeof st.fill === "boolean") && (st.closed == null || typeof st.closed === "boolean")); if (st.paint != null) vItemPaint(st.paint); } for (const st of Object.values(s.definitions)) { chk(obj(st) && str(st.fingerprint) && /^[0-9a-f]{64}$/.test(st.fingerprint) && Array.isArray(st.shapes)); for (const p of st.shapes) if (p != null) vSchPaint(p); vPinAnnotations(st.pins); if (st.pinFont != null) vSchPaint(st.pinFont); } };
  function* vBoardLabels(rows, c) { chk(Array.isArray(rows)); for (const a of rows) { chk(obj(a) && (["ref", "value"].includes(a.field) || c.lenient && str(a.field) && a.field.length <= 64) && point(a.at) && xy(a.angle) && xy(a.size) && a.size > 0 && str(a.layer) && a.layer && typeof a.mirrored === "boolean" && (a.upright == null || typeof a.upright === "boolean") && (a.fontWidth == null || xy(a.fontWidth) && a.fontWidth > 0 && a.fontWidth < 10000)); vSourceText(a, c); if (++c.n % 128 === 0) yield; } }
  function* vBoardDrawing(d, c) {
    const dr = d.pcbDrawing, stamp = s => str(s) && /^[0-9a-f]{16}$/.test(s);
    chk(d.kind === "pcb" && obj(dr) && obj(dr.annotations) && (dr.nativeText == null || dr.nativeText === true));
    for (const key in dr.annotations) { chk(/^components(?:6)?\/data#\d+$/.test(key)); yield* vBoardLabels(dr.annotations[key], c); }
    if (dr.letterSets != null) yield* vLetterSets(dr.letterSets, c);
    if (dr.sourceHatchSignature !== undefined) { chk(dr.sourceFill === true && dr.pours === undefined && d.sourcePourSignature === undefined && stamp(dr.sourceHatchSignature)); const srcs = new Set(d.items.filter(i => i?.kind === "polygon").map(i => i.id)); chk(d.items.some(i => i?.kind === "track" && srcs.has(i.sourcePour))); return; }
    if (dr.pours === undefined && d.sourcePourSignature === undefined) return;
    chk(Array.isArray(dr.pours) && dr.pours.length > 0 && stamp(d.sourcePourSignature));
    for (const r of dr.pours) { chk(obj(r) && str(r.layer) && (globalThis.WaffleLayers.index(r.layer) >= 0 || c.lenient && r.layer.length > 0 && r.layer.length <= 64) && str(r.net) && Array.isArray(r.bounds) && r.bounds.length === 4 && r.bounds.every(xy) && r.bounds[0] <= r.bounds[2] && r.bounds[1] <= r.bounds[3] && Number.isInteger(r.count) && r.count >= 1 && r.count <= 65536); yield* vEncoded(r.data, 0xffffff, bytes => bytes < r.count * 52 || (bytes - r.count * 4) % 16); if (++c.n % 128 === 0) yield; }
  }
  const vPadOrVia = v => { chk((v.fabTestpoint == null || TP_SIDES.has(v.fabTestpoint)) && (v.assyTestpoint == null || TP_SIDES.has(v.assyTestpoint)) && (v.sourceDrillTool == null || drillIdx(v.sourceDrillTool)) && ![v.maskExpansion, v.pasteExpansion].some(endless)); if (obj(v.padStack)) for (const ld of Object.values(v.padStack)) chk(!ld || ![ld.diameter, ld.w, ld.h, ld.x, ld.y].some(endless)); };
  const vPad = v => { vPos(v); chk(xy(v.w) && v.w > 0 && xy(v.h) && v.h > 0); vPadOrVia(v); chk((v.holeOnly == null || typeof v.holeOnly === "boolean" && (!v.holeOnly || xy(v.drill) && v.drill > 0)) && (v.slotLength == null || xy(v.slotLength) && xy(v.drill) && v.drill > 0 && v.slotLength >= v.drill) && (v.slotAngle == null || xy(v.slotAngle))); const ratio = r => chk(r == null || xy(r) && r >= 0 && r <= .5); ratio(v.roundrectRadiusRatio); if (obj(v.padStack)) for (const ld of Object.values(v.padStack)) ratio(ld?.roundrectRadiusRatio); chk(v.tent == null || obj(v.tent) && [v.tent.top, v.tent.bottom].every(x => x == null || typeof x === "boolean")); };
  const vShape = s => { chk(obj(s)); if (s.schPaint != null) vSchPaint(s.schPaint); chk(s.width == null || xy(s.width) && s.width >= 0); vDisplayFlags(s); if (s.kind === "path") { points(s.points); chk(s.points.length > 0); } else if (s.kind === "circle") { vPos(s); chk(xy(s.r) && s.r > 0); } else if (s.kind === "text") { vPos(s); chk(str(s.text)); } else vInvalid(); };
  function* vFootprint(fp, c) { chk(obj(fp) && Array.isArray(fp.shapes) && Array.isArray(fp.pads) && (fp.name == null || str(fp.name))); if (fp.pinMap != null) vPinMap(fp.pinMap); fp.shapes.forEach(vShape); yield* vBodyGeom(fp, c); for (const s of fp.shapes) { chk(!(s.arc?.kind === "arc" && !validPathArc(s.arc))); if (s.regionShape != null) { chk(s.kind === "path"); vRegion(s.regionShape, c); } if (s.kind === "text") vSourceText(s, c); vKeepout(s); } fp.pads.forEach(vPad); }
  const PCB_VER_FIELDS = ["sourceArcVersion", "sourceLockVersion", "sourceUnionVersion", "sourceFlexVersion", "sourceLayerVersion", "sourceMeanderVersion"];
  function* vDocMeta(d, c) {
    if(d.kind!=="pcb"&&d.kind!=="schematic"&&d.kind!=="panel"&&d.kind!=="drawing"||!str(d.name)||!xy(d.grid)||d.grid<=0||!Array.isArray(d.items)) vInvalid();
    chk((d.kind !== "panel" || obj(d.panel) && !d.items.length) && (d.kind !== "drawing" || obj(d.drawing) && !d.items.length));
    if (d.schDrawing != null) { chk(d.kind === "schematic"); vSheetDrawing(d.schDrawing, c); }
    if (d.schRestored != null) { chk(d.kind === "schematic"); vRestoredDrawing(d.schRestored, c); }
    for (const k of ["hopOvers", "electricalGridOn", "snapGridOn"]) chk(d[k] == null || d.kind === "schematic" && typeof d[k] === "boolean");
    if (d.channelGroups != null) { chk(d.kind === "schematic" && Array.isArray(d.channelGroups) && d.channelGroups.length <= 256); for (const g of d.channelGroups) { chk(obj(g) && str(g.id) && g.id && Array.isArray(g.channels) && (g.sharedNets == null || Array.isArray(g.sharedNets) && g.sharedNets.every(str))); for (const ch of g.channels) chk(obj(ch) && str(ch.id) && ch.id && str(ch.label) && str(ch.role) && xy(ch.dx) && xy(ch.dy) && Number.isInteger(ch.ordinal) && (ch.frameId == null || str(ch.frameId)) && obj(ch.members) && Object.values(ch.members).every(str) && (ch.overrides == null || obj(ch.overrides) && Object.values(ch.overrides).every(f => Array.isArray(f) && f.every(str)))); } }
    for (const k of ["visibleGrid", "electricalGrid"]) chk(d[k] == null || d.kind === "schematic" && xy(d[k]) && d[k] > 0);
    chk((d.visibleGridStyle == null || d.kind === "schematic" && (["lines", "dots"].includes(d.visibleGridStyle) || c.lenient && str(d.visibleGridStyle) && d.visibleGridStyle.length <= 32)) && (d.parameters == null || obj(d.parameters) && Object.values(d.parameters).every(v => str(v) || xy(v))) && (d.sheet == null || (d.kind === "schematic" || d.kind === "drawing") && (d.sheet.infinite === undefined || d.kind === "schematic" && typeof d.sheet.infinite === "boolean")));
    if (d.pcbDrawing !== undefined || d.sourcePourSignature !== undefined) yield* vBoardDrawing(d, c);
    chk(d.sourceSha256 == null || str(d.sourceSha256) && /^[0-9a-f]{64}$/.test(d.sourceSha256));
    if (d.rules != null) throw Error("Board rules (doc.rules) are a pre-release Waffle format, not supported. Re-import the design.");
    chk(d.sourceRules == null || d.kind === "pcb" && Array.isArray(d.sourceRules) && d.sourceRules.every(str));
    if (d.appliedSourceRuleRecords != null) { const lim = d.sourceRules?.length ?? 10000, recs = d.appliedSourceRuleRecords; chk(d.kind === "pcb" && Array.isArray(recs) && recs.length <= lim && recs.every(n => Number.isInteger(n) && n >= 1 && n <= lim) && new Set(recs).size === recs.length); }
    if (d.ruleCheckSelection != null) { const r = d.ruleCheckSelection, ok = l => Array.isArray(l) && l.length <= 1000 && new Set(l).size === l.length && l.every(t => str(t) && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(t)); chk(d.kind === "pcb" && obj(r) && Object.keys(r).length === 2 && ok(r.batch) && ok(r.online)); }
    chk((d.sourceRulesReplaced == null || d.kind === "pcb" && d.sourceRulesReplaced === true) && (d.sourceRuleLayers == null || d.kind === "pcb" && obj(d.sourceRuleLayers) && Object.values(d.sourceRuleLayers).every(v => v === null || str(v))));
    if (d.sourceDrillDrawing != null) { const v = d.sourceDrillDrawing; chk(d.kind === "pcb" && obj(v) && Array.isArray(v.tools) && v.tools.length > 0); for (const t of v.tools) { chk(obj(t) && (t.mark === null || drillIdx(t.mark)) && Number.isFinite(t.diameter) && t.diameter > 0 && Number.isFinite(t.slot) && t.slot >= 0 && drillIdx(t.hits) && typeof t.plated === "boolean" && (t.slotted == null || typeof t.slotted === "boolean")); if (++c.n % 128 === 0) yield; } }
    points(d.outline);
    chk(Array.isArray(d.notes) && d.notes.every(str) && (d.origin == null || d.kind === "pcb" && point(d.origin)) && (d.rooms == null || d.kind === "pcb" && Array.isArray(d.rooms)) && (d.componentClasses == null || d.kind === "pcb") && (d.boardShape == null || d.kind === "pcb" && obj(d.boardShape)));
    for (let k = 0; k < vHooks.document.length; k++) vHooks.document[k](d, c.vctx);
    if (d.boardShape?.cutoutRegions != null) { chk(obj(d.boardShape.cutoutRegions) && Array.isArray(d.boardShape.cutouts)); for (const [idx, r] of Object.entries(d.boardShape.cutoutRegions)) { chk(/^(0|[1-9][0-9]*)$/.test(idx) && +idx < d.boardShape.cutouts.length); vRegion(r, c); } }
    for (const k of PCB_VER_FIELDS) if (d[k] != null) { chk(d.kind === "pcb"); vSourceVersion(d[k], c); }
    for (const k of ["sourceSheetVersion", "sourceDetailVersion"]) if (d[k] != null) { chk(d.kind === "schematic" || d.kind === "pcb" && k === "sourceDetailVersion"); vSourceVersion(d[k], c); }
    if (d.sourceRecordVersion != null) { chk(d.kind === "pcb"); if (d.sourceRecordVersion !== 2) vSourceVersion(d.sourceRecordVersion, c); }
    if (d.lengthTuning != null) { chk(d.kind === "pcb" && obj(d.lengthTuning)); if (d.lengthTuning.meanders != null) { chk(Array.isArray(d.lengthTuning.meanders)); for (const m of d.lengthTuning.meanders) chk(obj(m) && str(m.id) && m.id && obj(m.source)); } }
    if (d.kind === "pcb") yield* vBodyGeom(d, c); else chk(d.bodyModelVersion == null && d.bodyModels == null && d.bodies3d == null);
  }
  function* vDocItem(i, d, defs, c) {
    chk(allowedItems.has(i.kind) && !(i.kind === "textframe" && (i.role === "frame" || i.math === true) && d.kind !== "schematic") && (i.widget == null || d.kind === "schematic" && i.kind === "textframe"));
    if (i.kind === "imageMarkup") { chk(d.kind === "schematic" && notebookImage.validMark(i)); return; }
    chk(!(i.kind === "image" && i.asset && (d.kind !== "schematic" || !notebookImage.valid(i))));
    if(i.kind==="wire"||i.kind==="track"||i.kind==="graphic"||i.kind==="polygon"||i.kind==="bus"||i.kind==="signalharness"){points(i.points); chk(i.points.length >= (i.kind === "polygon" ? 3 : 2));} else vPos(i);
    chk(d.kind !== "pcb" || i.arc == null || typeof i.arc === "boolean" || validPathArc(i.arc));
    if (i.schPaint != null) vItemPaint(i.schPaint);
    chk((i.calculation == null || d.kind === "schematic" && i.kind === "textframe" && obj(i.calculation) && i.role == null && !i.math && i.widget == null && i.richText == null && str(i.text) && i.text.trim() && i.text.length <= 16384 && Number.isSafeInteger(i.calculation.languageVersion) && (!globalThis.WaffleCalculationRecords || globalThis.WaffleCalculationRecords.valid(i, c.lenient))) && (i.pinNets == null || obj(i.pinNets) && Object.values(i.pinNets).every(str)) && (i.width == null || xy(i.width) && i.width >= 0) && (i.groupId == null || str(i.groupId)));
    for (const k of ["padFabTestpoints", "padAssyTestpoints"]) chk(i[k] == null || d.kind === "pcb" && i.kind === "part" && obj(i[k]) && Object.values(i[k]).every(v => TP_SIDES.has(v)));
    if (i.kind === "part") { chk((i.footprintName == null || str(i.footprintName)) && geometries(defs.get(i.def), d.kind, i) && str(i.ref) && str(i.value) && (i.channel == null || str(i.channel)) && (i.sourceLink == null || str(i.sourceLink)) && (i.channelGroup == null || str(i.channelGroup)) && (i.displayMode == null || Number.isInteger(i.displayMode) && i.displayMode >= 0) && (i.showRef == null || typeof i.showRef === "boolean") && (i.showValue == null || typeof i.showValue === "boolean")); if (i.partChoices != null) vPartChoices(i.partChoices); }
    chk((i.kind !== "label" && i.kind !== "netlabel" || str(i.text)) && (i.kind !== "junction" || i.auto === undefined || i.auto === true));
    if (i.autoName !== undefined) { if (d.kind === "schematic" && i.kind === "netlabel") { const a = i.autoName; chk(obj(a) && str(a.part) && a.part.trim() && str(a.pin) && a.pin.trim() && (["hyphen", "underscore"].includes(a.style) || c.lenient && str(a.style) && a.style.trim() && a.style.length <= 64)); } else chk(c.lenient); }
    for (let k = 0; k < vHooks.item.length; k++) vHooks.item[k](i, d, c.vctx);
    chk((i.locked == null || typeof i.locked === "boolean") && (i.teardrop == null || typeof i.teardrop === "boolean") && (i.implicitNet === undefined || typeof i.implicitNet === "boolean") && (i.teardropStyle == null || obj(i.teardropStyle) && (["curved", "straight"].includes(i.teardropStyle.style) || c.lenient && str(i.teardropStyle.style) && i.teardropStyle.style.length <= 64) && xy(i.teardropStyle.length) && xy(i.teardropStyle.width) && i.teardropStyle.length > 0 && i.teardropStyle.width > 0 && (i.teardropStyle.clearance == null || typeof i.teardropStyle.clearance === "boolean")) && (i.designator == null || d.kind === "pcb" && i.kind === "part" && obj(i.designator) && xy(i.designator.x) && xy(i.designator.y) && (i.designator.angle == null || xy(i.designator.angle)) && (i.designator.height == null || xy(i.designator.height) && i.designator.height > 0)));
    if (i.kind === "pad") vPad(i); else if (i.kind === "via") { chk(xy(i.diameter) && i.diameter > 0); vPadOrVia(i); }
    if (d.kind === "pcb") {
      if (i.regionShape != null) { chk(i.kind === "graphic" || i.kind === "polygon"); vRegion(i.regionShape, c); }
      if (i.powerPlane != null) { chk(i.kind === "polygon"); vPlane(i); }
      if (i.bodies3d != null) { chk(i.kind === "part"); yield* vBodies(i.bodies3d, c); }
      if (i.boardLabels != null || i.hiddenBoardLabels != null) { chk(i.kind === "part"); if (i.boardLabels != null) yield* vBoardLabels(i.boardLabels, c); if (i.hiddenBoardLabels != null) yield* vBoardLabels(i.hiddenBoardLabels, c); }
      if (i.kind === "label") vSourceText(i, c); vKeepout(i);
    }
  }
  function* validationSteps(p, {normalize = true, scoped = null} = {}) {
    const lenient = !!(p && typeof p === "object" && p.atriumCompat && (p.atriumCompat.newer || p.atriumCompat.readOnly));
    chk(obj(p) && p.format === "atrium" && p.version === 1 && str(p.name) && Array.isArray(p.library) && Array.isArray(p.documents) && (p.documents.length > 0 || Object.keys(p).some(k => k.startsWith("assembly."))));
    if (normalize) globalThis.WaffleLayers.readProject(p);
    chk((p.importNotes == null || Array.isArray(p.importNotes) && p.importNotes.every(str)) && (p.rules == null || obj(p.rules)) && (p.signals == null || obj(p.signals)) && (p.multichannel == null || obj(p.multichannel)) && (p.layoutBlocks == null || Array.isArray(p.layoutBlocks)));
    if (p.outputJobs != null) { chk(Array.isArray(p.outputJobs) && p.outputJobs.length <= 100 && p.outputJobs.every(j => obj(j) && str(j.name) && j.name.trim() && j.name.length <= 80 && Array.isArray(j.outputs) && j.outputs.length <= 64)); for (const job of p.outputJobs) chk(!job.outputs.some(o => o?.kind === "pdf" && !validInfinitePdfOptions(o.options, lenient))); }
    chk(p.bomViews == null || Array.isArray(p.bomViews) && p.bomViews.length <= 200 && p.bomViews.every(v => obj(v) && str(v.name) && v.name.length <= 80));
    const vctx = {invalid: vInvalid, lenient, normalize}, c = {p, lenient, normalize, vctx, n: 0};
    for (let k = 0; k < vHooks.project.length; k++) vHooks.project[k](p, vctx);
    if (p.variants != null) variants.validate(p.variants);
    chk(p.activeVariant == null || str(p.activeVariant) && p.activeVariant.length <= variants.LIMIT.key);
    if (p.revision != null || p.revisions != null || p.revisionStore != null) globalThis.WaffleRevisionRecord.validate(p);
    const ids = new Set(), defs = new Map(), identity = v => { chk(obj(v) && str(v.id) && v.id && !ids.has(v.id)); ids.add(v.id); };
    if (p.sourceDrillPlots != null) { chk(Array.isArray(p.sourceDrillPlots)); for (const r of p.sourceDrillPlots) { chk(obj(r) && str(r.board) && (r.size === null || Number.isFinite(r.size) && r.size > 0)); if (++c.n % 128 === 0) yield; } }
    if (scoped) {
      const needed = new Set(); for (const [d, items] of scoped) for (const i of items ?? d.items) if (i.kind === "part") needed.add(i.def);
      if (needed.size) for (const d of p.library) { if (needed.delete(d.id)) defs.set(d.id, d); if (!needed.size) break; }
    } else for (const d of p.library) {
      identity(d); defs.set(d.id, d);
      chk(str(d.name) && (d.symbol || d.footprint || Array.isArray(d.footprints) && d.footprints.length > 0) && (d.mirrorOf == null || str(d.mirrorOf)) && (d.turnedOver == null || typeof d.turnedOver === "boolean") && (d.modelTurned == null || typeof d.modelTurned === "boolean") && (d.activeFootprint == null || str(d.activeFootprint)) && (d.models == null || Array.isArray(d.models) && d.models.every(obj)));
      if (d.pinMap != null) vPinMap(d.pinMap); if (d.partChoices != null) vPartChoices(d.partChoices);
      for (let k = 0; k < vHooks.definition.length; k++) vHooks.definition[k](d, vctx);
      if (d.symbol) { chk(Array.isArray(d.symbol.shapes)); d.symbol.shapes.forEach(vShape); }
      if (d.schDrawing != null) { chk(obj(d.schDrawing)); vPinAnnotations(d.schDrawing.pins); if (d.schDrawing.pinFont != null) vSchPaint(d.schDrawing.pinFont); }
      if (d.symbol) { chk((d.symbol.alternate == null || typeof d.symbol.alternate === "boolean") && (d.symbol.displayModes == null || Array.isArray(d.symbol.displayModes) && d.symbol.displayModes.every(str)) && Array.isArray(d.symbol.pins)); for (const v of d.symbol.pins) { vPos(v); chk(str(v.number) && (v.connectTo == null || str(v.connectTo))); vDisplayFlags(v); } }
      if (d.footprint) yield* vFootprint(d.footprint, c);
      if (d.footprints != null) { chk(Array.isArray(d.footprints)); for (const fp of d.footprints) yield* vFootprint(fp, c); }
      if (++c.n % 128 === 0) yield;
    }
    for (const d of scoped ? scoped.keys() : p.documents) {
      identity(d); const affected = scoped?.get(d); if (!affected) yield* vDocMeta(d, c);
      for (const i of affected ?? d.items) { identity(i); yield* vDocItem(i, d, defs, c); if (++c.n % 128 === 0) yield; }
    }
    if (normalize) attachProject(p);
    for (let k = 0; k < vHooks.afterProject.length; k++) vHooks.afterProject[k](p, vctx);
    return p;
  }
  const validate = (p, o) => { const steps = validationSteps(p, o); let s; do { s = steps.next(); } while (!s.done); return s.value; };
  // ---- Backdrill specs & parametric meanders ----
  const bdEntry = (side, raw) => !obj(raw) || !(globalThis.WaffleLayers.index(raw.toLayer) >= 0) ? null
    : {side, toLayer: raw.toLayer, ...(typeof raw.stubMax === "number" && Number.isFinite(raw.stubMax) && raw.stubMax >= 0 && {stubMax: r6(raw.stubMax)}), ...(typeof raw.diameter === "number" && Number.isFinite(raw.diameter) && raw.diameter > 0 && {diameter: r6(raw.diameter)})};
  function packBackdrill(entries) {
    if (!entries.length) return null;
    const pack = e => ({toLayer: e.toLayer, ...(e.stubMax != null && {stubMax: e.stubMax}), ...(e.diameter != null && {diameter: e.diameter})});
    if (entries.length === 1) return {from: entries[0].side, ...pack(entries[0])};
    const top = entries.find(e => e.side === "top"), bot = entries.find(e => e.side === "bottom");
    return top && bot ? {top: pack(top), bottom: pack(bot)} : (top || bot) ? {from: (top || bot).side, ...pack(top || bot)} : null;
  }
  function backdrillsOf(via) {
    const bd = via?.backdrill; if (!bd) return [];
    if (!Array.isArray(bd)) {
      if (typeof bd !== "object") return [];
      const ht = obj(bd.top), hb = obj(bd.bottom);
      if (!ht && !hb) { const e = bdEntry(bd.from === "bottom" ? "bottom" : "top", bd); return e ? [e] : []; }
      return [ht && bdEntry("top", bd.top), hb && bdEntry("bottom", bd.bottom)].filter(Boolean);
    }
    const out = []; let ht = false, hb = false;
    for (const raw of bd) { if (!obj(raw)) continue; const s = (raw.side ?? raw.from) === "bottom" ? "bottom" : "top"; if (s === "bottom" ? hb : ht) continue; const e = bdEntry(s, raw); if (e) { if (s === "bottom") hb = true; else ht = true; out.push(e); } }
    return out.length === 2 && out[0].side === "bottom" ? [out[1], out[0]] : out;
  }
  const setBackdrillSide = (via, side, spec) => { side = side === "bottom" ? "bottom" : "top"; const cur = new Map(backdrillsOf(via).map(e => [e.side, e])), e = spec && bdEntry(side, spec); if (e) cur.set(side, e); else cur.delete(side); const pk = packBackdrill([...cur.values()]); if (pk) via.backdrill = pk; else delete via.backdrill; return via; };
  const meanderSourceIds = m => [m?.source?.trackId, m?.source?.partnerTrackId, ...(m?.source?.itemIds || [])].filter(Boolean);
  const setMeanders = (board, next) => { const {meanders: _m, ...rest} = board.lengthTuning; board.lengthTuning = next.length ? {...rest, meanders: next} : rest; globalThis.WaffleJournal?.wrote?.({doc: board, fields: ["lengthTuning"]}); };
  function pruneOrphanMeanders(board, removedIds) {
    const list = board?.lengthTuning?.meanders; if (!Array.isArray(list) || !list.length) return 0;
    const gone = removedIds ? (removedIds instanceof Set ? removedIds : new Set(removedIds)) : null; let present = null;
    if (!gone) {
      const namedIds = new Set();
      for (const m of list) { const s = m?.source; if (!s) continue; if (s.trackId) namedIds.add(s.trackId); if (s.partnerTrackId) namedIds.add(s.partnerTrackId); if (Array.isArray(s.itemIds)) for (const id of s.itemIds) namedIds.add(id); }
      present = new Set(); for (const i of board.items || []) if (namedIds.has(i.id)) present.add(i.id);
    }
    const isGone = k => gone ? gone.has(k) : !present.has(k);
    const next = list.filter(def => { const s = def?.source || {}; return !(s.trackId && isGone(s.trackId) || s.partnerTrackId && isGone(s.partnerTrackId) || Array.isArray(s.itemIds) && s.itemIds.length && s.itemIds.every(isGone)); });
    const dropped = list.length - next.length; if (dropped) setMeanders(board, next); return dropped;
  }
  function transformMeanders(board, placed) {
    const list = board.lengthTuning?.meanders; if (!list?.length) return null;
    const owners = new Map(), ways = new Map(), name = (k, m) => { if (k) owners.set(k, [...owners.get(k) || [], m]); };
    for (const m of list) if (m) { for (const k of meanderSourceIds(m)) name(k, m); name("meander:" + m.id, m); ways.set(m, new Set()); }
    const note = (k, itemId) => { const own = owners.get(k); if (own) for (const m of own) ways.get(m).add(placed.get(itemId)); };
    for (const {id: itemId, groupId} of board.items) { note(itemId, itemId); if (groupId) note(groupId, itemId); }
    let concerned = false, dropped = 0;
    const next = list.filter(Boolean).flatMap(m => {
      const s = m.source || {}, way = ways.get(m), T = [...way].find(Boolean); if (!T) return [m];
      concerned = true; if (way.size > 1) { dropped++; return []; }
      const source = {...s}; for (const k of ["a", "b", "pa", "pb"]) if (s[k]) source[k] = T.at(s[k]);
      return [{...m, ...(m.layer && {layer: T.layer(m.layer)}), source, ...(T.mirror && m.params?.side && {params: {...m.params, side: -m.params.side}})}];
    });
    if (!concerned) return null; setMeanders(board, next); return {dropped};
  }
  const lostMeanders = (n, changed) => n ? n + (n === 1 ? " meander" : " meanders") + " can no longer be retuned: " + (changed ? (n === 1 ? "its track was" : "their tracks were") + " changed." : "some of " + (n === 1 ? "its" : "their") + " tracks stayed.") : "";
  const moveMeanders = (board, moves) => { if (!board.lengthTuning?.meanders?.length) return null; const steps = new Map(), placed = new Map(); for (const [k, dx, dy] of moves) if (dx || dy) { const key = dx + "," + dy; if (!steps.has(key)) steps.set(key, boardTransform([0, 0], [dx, dy])); placed.set(k, steps.get(key)); } return transformMeanders(board, placed); };
  function settleMeanders(board) {
    const items = new Map(), names = s => s?.trackId ? [s.trackId, s.partnerTrackId].filter(Boolean) : s?.itemIds || [];
    for (const m of board.lengthTuning?.meanders || []) for (const k of meanderSourceIds(m)) items.set(k, null);
    if (!items.size) return null;
    for (const i of board.items) if (items.has(i.id)) items.set(i.id, i);
    const gone = pruneOrphanMeanders(board, [...items].flatMap(([k, i]) => i ? [] : [k])), list = board.lengthTuning.meanders || [];
    let changed = false, dropped = 0;
    const next = list.flatMap(m => {
      const s = m.source || {}, {a, b, pa, pb} = s, own = names(s).map(k => items.get(k)).filter(i => i?.points?.length > 1), pair = pa && pb && (!s.trackId || s.partnerTrackId);
      if (!a || !b || !own.length || s.trackId && own.length < names(s).length) return [m];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, at = t => [a[0] + (b[0] - a[0]) * t / L, a[1] + (b[1] - a[1]) * t / L], [from, to] = (s.window || [0, L]).map(at);
      const kept = new Set(), lineOf = (k, net, p, q) => { if (s.trackId) return meanderLine(own[k].points, p, q, from, to); const ch = chainLine(own.filter(i => !pair || i.net === net), p, q, from, to, own.length === names(s).length); for (const i of ch?.kept || []) kept.add(i.id); return ch?.line; };
      const line = lineOf(0, m.net, a, b), other = pair ? lineOf(1, m.partner, pa, pb) : [pa, pb];
      if (line && other && line[0] === a && line[1] === b && other[0] === pa && other[1] === pb) return [m];
      changed = true; if (!line || !other) { dropped++; return []; }
      const [p, q] = line.map(x => x.map(r6)), len = Math.hypot(q[0] - p[0], q[1] - p[1]), off = ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / L;
      return [{...m, source: {...s, a: p, b: q, ...(!s.trackId && {itemIds: s.itemIds.filter(k => kept.has(k))}), ...(s.window && {window: s.window.map(t => r6(Math.max(0, Math.min(len, t - off))))}), ...(pair && {pa: other[0].map(r6), pb: other[1].map(r6)})}}];
    });
    if (changed) setMeanders(board, next);
    return changed || gone ? {gone, dropped} : null;
  }
  const examined = (docs, checks, objects) => { const ids = [...new Set(docs.map(d => str(d) ? d : d.id))], names = [...new Set(checks)].sort(); return {documents: ids.length, checks: names.length, objects: objects ?? docs.reduce((n, d) => n + (d.items?.length || 0), 0), document_ids: ids, check_names: names}; };
  function takeItems(doc, ids) {
    if (!ids.size) return [];
    const U = globalThis.WaffleJournal, list = doc.items, at = [];
    if (U?.placeOf) for (const k of ids) { const i = U.placeOf(doc, k); if (i < 0) { at.length = 0; break; } at.push(i); }
    if (at.length) at.sort((a, b) => a - b); else for (let i = 0; i < list.length; i++) if (ids.has(list[i]?.id)) at.push(i);
    const out = at.map(i => list[i]);
    if (at.length <= 16) { for (let k = at.length - 1; k >= 0; k--) list.splice(at[k], 1); return out; }
    let w = at[0], next = 0; for (let r = at[0]; r < list.length; r++) { if (next < at.length && at[next] === r) { next++; continue; } list[w++] = list[r]; }
    list.length = w; return out;
  }
  // ---- Locked objects ----
  const locks = (() => {
    const is = i => i?.locked === true;
    const AUTOMATIC = Object.freeze({
      asked: "the command was told to change locked objects too (include_locked, or Skip locked turned off)",
      attached: "wires and junctions stay on the pins and entries, and dimensions on the objects, they are attached to",
      synced: "an ECO, a channel or a sheet entry sync brings one side of the design up to date with the other, and keeps locked footprints itself where it would move or remove them",
      definitions: "placed parts, and the wires on their pins, take the new version of their library definition",
      layers: "objects follow their copper layer when the layer stack renames, reorders or merges it",
      crossReferences: "the sheet references beside ports are generated from the whole project",
      annotate: "texts, rooms and copper that name a designator or channel follow it when it is renumbered",
      restored: "an earlier state is put back whole, as undo does",
      checked: "the edit was made and checked elsewhere: in another window, in the branches of a merge, or by the tool that proposed it"
    });
    const OPEN = Object.freeze({
      ref: "a designator has a lock of its own (designatorLocked)",
      designatorLocked: "it locks the designator, not the object",
      link: "joins the units of a part to each other and to its footprint, and follows the designator",
      value: "text about the part",
      parameters: "text about the part, its part number included",
      paramShow: "goes with the parameters",
      partChoices: "the part numbers it may be bought as",
      boundTo: "the part number a generic part stands for",
      dnp: "whether it is fitted is decided for assembly",
      pinNets: "a pin or gate swap, or a route that ends on the part, gives pads other nets where they are",
      unit: "a gate swap exchanges two gates where they are",
      part: "the same gate, as Altium numbers it",
      unionId: "a union names the objects that move together",
      groupId: "a group, as a union",
      pourIndex: "a pour is numbered again when another moves in the pour order; an order that would change a locked pour's copper is refused where it is set",
      priority: "the pour order as older files hold it",
      copperBasis: "what a pour's copper was last calculated from, written with every repour"
    });
    const holds = field => !Object.hasOwn(OPEN, field);
    let all = false, exempt = new Set(), following = new Set(), checked = new Map();
    const begin = () => { all = false; exempt = new Set(); following = new Set(); };
    function automatic(why, items) {
      if (!Object.hasOwn(AUTOMATIC, why)) throw Error("Unknown automatic edit " + why + ".");
      if (!items) all = true; else for (const i of items) { exempt.add(i.id); if (why === "attached" || why === "synced") following.add(i.id); }
    }
    const declared = (why, fn) => () => { automatic(why); return fn(); };
    const held = proj => proj.documents.map(d => ({id: d.id, items: d.items.filter(is).map(i => JSON.stringify(i))})).filter(d => d.items.length);
    const changes = (before, proj) => before.flatMap(d => {
      const doc = proj.documents.find(x => x.id === d.id), now = new Map(doc?.items.map(i => [i.id, i]));
      return doc ? d.items.map(was => ({was, before: JSON.parse(was)})).map(x => ({...x, after: now.get(x.before.id) ?? null})).filter(x => JSON.stringify(x.after) !== x.was) : [];
    });
    const sameFields = (a, b, enc = JSON.stringify) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => !holds(k) || enc(a[k]) === enc(b[k]));
    const placed = v => JSON.stringify(v, (k, x) => k === "anchor" ? undefined : typeof x === "number" ? +x.toFixed(6) : x);
    function refused(list) {
      const ch = list.filter(({before, after}) => is(before) && (!after || is(after)) && !(after && sameFields(before, after)));
      checked = new Map(ch.filter(c => c.after && following.has(c.before.id)).map(c => [c.after.id, c.after]));
      return all ? [] : ch.filter(c => !exempt.has(c.before.id)).map(c => c.before);
    }
    const label = i => i.ref || isNetTag(i) && i.text ? i.ref || i.text : i.kind === "via" ? (i.net ? i.net + " via" : "Via") : (i.kind ? i.kind[0].toUpperCase() + i.kind.slice(1) : "Object") + (i.net ? " (" + i.net + ")" : "");
    const named = items => (items.length === 1 ? label(items[0]) + " is" : items.length + " objects are") + " locked";
    const message = items => named(items) + " — unlock in Inspector", headlessMessage = items => named(items) + ". Unlock with set_locked first. Nothing was changed.";
    function kept(n, {opened = 0, followed = []} = {}) {
      const some = (c, one) => c + " " + one + (c === 1 ? "" : "s"), wires = followed.every(i => i.kind === "wire");
      const said = [n && n + " locked kept", opened && some(opened, "connection") + " opened", followed.length && some(followed.length, wires ? "locked wire" : "locked object") + " followed"].filter(Boolean);
      return said.length ? " (" + said.join(", ") + ")" : "";
    }
    const watch = () => { const before = checked; return (left, opened) => { const f = checked === before ? new Map() : checked; return kept(left.filter(k => !f.has(k)).length, {opened, followed: [...f.values()]}); }; };
    const settled = list => { for (const {before, after} of list) if (is(before) && after && is(after)) { if (sameFields(before, after, placed)) checked.delete(after.id); else checked.set(after.id, after); } };
    function group(items, {moves = null} = {}) {
      const said = watch(), h = items.filter(is), free = h.length ? items.filter(i => !is(i)) : items, union = i => i.unionId || i.groupId;
      const unions = new Set(free.filter(i => !moves || moves.has(i.id)).map(union).filter(Boolean)), tied = h.filter(i => unions.has(union(i)));
      const refusal = tied.length ? "Grouped objects stay together. " + message(tied) : h.length && !free.length ? message(h) : null;
      return {items: refusal ? [] : free, held: h, tied, refusal, blame: h.length ? " " + message(h) + "." : "", opened: () => 0, get kept() { return said(h.map(i => i.id), this.opened()); }};
    }
    return Object.freeze({is, AUTOMATIC, OPEN, holds, begin, automatic, declared, held, changes, refused, named, message, headlessMessage, kept, watch, settled, group, followed: () => [...checked.values()]});
  })();
  /** Refuses with a sentence for every caller, and a hint for one with the tools of the MCP server. The agent in the app has other
   *  tools: it reads reason, and help, what the caller has to find: "documents", "objects", "rules", or a "lock" to be undone.
   *  @returns {never} */
  function refuse(reason, hint, help) { throw Object.assign(Error(hint ? reason + " " + hint : reason), {reason, help}); }
  function editOrThrow(host, fn, label, touched, scope) {
    if (host.isCurrent?.() === false) throw Error("The project or document changed.");
    if (typeof host.edit !== "function") fn(); else if (host.edit(fn, label, touched, scope) === false) throw Error(host.lastInfo?.() || "Nothing was changed.");
  }
  const api = {COMPONENT_KINDS, componentKind, locks, refuse, editOrThrow, isUprightCylinder, isCoordinate: xy, registerValidator, provideRegionShape, provideSheetInstances, sheetInstances, sheetSubtree, readJSON, gate, gateLabel, parseGateRef, unitOf, unitCount, implicitPowerNet, canShareDesignator, designatorPrefix, isPinPad, newPinNets, named, setElsewhere, everyDocument, packageTracker, displayModesOf, itemDisplayMode, partDisplayMode, padsForPin, pinForPad, special, partText, fieldReference, projectText, id, withRevisionIds, clone, freeBuffer, padCornerRatio, padNumericSpec, padDimensions, partParameters, variants, projectNumber, pointKey, same, viaLimits, preferredViaSize, viaSize, snap, snapStep, units, rad, rotate, world, placement, drillCore, arcPoint, arcSweep, arcProjection, fileArc, transformArc, boardTransform, transformItem, transformRef, copiedDimension, alongAxis, pathArc, pathLength, PIN_DIR, pinArt, shownPinText, pinTextFor, pinTextShown, PIN_TEXT_PAINT, isPinText, nearSegment, offsetPoly, landWithin, triangulateRing, mergeConvex, pathBetween, sheet, projectSheet, documentMetadata, sameDocumentMetadata, isOffsheet, offsheetAngle, offsheetIO, attachProject, bindProjectOwner, projectOf, project, findDocument, boardSelection, currentBoard, preferredDocument, findPart, boardScope, boardSheets, scopeSheets, partKeys, holdsPart, sharedBoards, boardExpects, coverage, childSheet, pristineImportPlaceholder, footprintsOf, resolveFootprint, placedFootprint, placedDefinition, retainedMirrorSource, geometries, pins, terminalId, terminalGeometry, similarProperties, definitionGeometry, sameGeometry, pcbMirror, footprintPadKeys, inFootprint, about, aboutKey, symbolPoints, itemPoints, bounds, docBounds, nextRef, instantiate, joinGate, packageRefs, wireVertices, NET_TAG_KINDS, isNetTag, netTagName, itemNet, connectivity, sheetEntry, sheetNets, autoNetName, keepoutBits, keepoutBlocks, moveItem, wireStretch, wireStretchState, restoreWireStretch, transformPart, pinTags, pinGroups, sameGroups, wireArms, wireTaps, isImplicitWire, implicitExclusive, implicitPinWires, schematicAttachments, validOutline, validate, validationSteps, validInfinitePdfOptions, notebookImage, notebookItemKind, isRichTextFrame, isNoteTextFrame, AUTO_NET_NAME, isAutoNetName, takeItems, backdrillsOf, packBackdrill, setBackdrillSide, pruneOrphanMeanders, settleMeanders, transformMeanders, lostMeanders, moveMeanders, terminalContacts, examined};
  Host.provide("model", api);
  return api;
})();
