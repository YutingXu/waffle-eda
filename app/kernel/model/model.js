"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
globalThis.Waffle = (() => {
  const Host = globalThis.WaffleKernelHost;
  if (!globalThis.WaffleUUID && typeof require === "function") require("../../shared/encoding-crypto/uuid-v7.js");
  if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
  if (!globalThis.WaffleLayers && typeof require === "function") require("./layers.js");
  if (!globalThis.WafflePackedBoard && typeof require === "function") require("./packed-board.js");
  if (!globalThis.WaffleSchSemantics && typeof require === "function") require("./sch-semantics.js");
  const Sem = globalThis.WaffleSchSemantics;
  let allocateId = globalThis.WaffleUUID.next;
  const id = () => allocateId();
  // An original source file need not identify every object. While reading an immutable
  // revision, fresh Waffle IDs must reproduce within that snapshot and differ across
  // snapshots. Its ordinals therefore cannot establish identity across a source edit.
  function withRevisionIds(digest, read) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw Error("Invalid history snapshot digest.");
    const previous = allocateId, prefix = "history-" + digest + "-";
    let sequence = 0;
    allocateId = () => prefix + (++sequence).toString(36);
    try { return read(); } finally { allocateId = previous; }
  }
  const clone = value => JSON.parse(JSON.stringify(value));
  /** The record in the text of a JSON file. what names the file for the user ("rule set file") when the text is damaged
   *  or holds no record: the parser's own words are not for them. */
  function readJSON(text, what, reviver) {
    let value = null;
    try { value = JSON.parse(String(text).replace(/^\uFEFF/, ""), reviver); } catch { /* silent: probe: refused below */ }
    if (value === null || typeof value !== "object") throw Error("This is not a valid " + what + ".");
    return value;
  }
  // Gives an ArrayBuffer's memory back now, not at the next full collection. Its views have length 0 from
  // then on, so nothing may read them again. A host without ArrayBuffer.transfer (macOS before Safari 17.4) drops the
  // buffer with a message to a port whose other end is closed: a structuredClone would hold its memory until
  // a collection. A host with neither leaves it to the collector.
  let closedPort = null;
  function freeBuffer(buffer) {
    if (!buffer.byteLength) return;
    if (buffer.transfer) { buffer.transfer(0); return; }
    if (typeof MessageChannel !== "function") return;
    if (!closedPort) { const {port1, port2} = new MessageChannel(); port2.close(); closedPort = port1; }
    closedPort.postMessage(buffer, [buffer]);
  }
  // Corner radius of a roundrect as a fraction of its shorter side.
  const padCornerRatio = p => Number.isFinite(p?.roundrectRadiusRatio) ? Math.max(0,Math.min(.5,p.roundrectRadiusRatio)) : .18;
  function padNumericSpec(field) {
    if(field==="angle"||field==="slotAngle")return {unit:"deg",period:360,positiveWrap:true,...(field==="slotAngle"?{omitZero:true}:null)};
    if(["w","h","drill","slotLength"].includes(field))return {unit:"mm",storageUnit:"mm",nanometres:true,min:field==="drill"||field==="slotLength"?0:.001,max:1e7,omitZero:field==="drill"||field==="slotLength"};
  }
  function padDimensions(pad,field,value) {
    const next={...pad,[field]:value};
    const maxLand=next.w>0&&next.h>0 ? Math.min(next.w,next.h) : Infinity;
    const drill=next.drill>0 ? (next.holeOnly ? next.drill : Math.min(next.drill,maxLand)) : 0;
    if(drill>0) {
      next.drill=drill;next.layer="Multi";
      if(next.slotLength>drill) {
        const angle=Number.isFinite(next.slotAngle) ? ((next.slotAngle%360)+360)%360||0 : 0;
        if(angle)next.slotAngle=angle;else delete next.slotAngle;
      } else {delete next.slotLength;delete next.slotAngle;}
    } else {
      delete next.slotLength;delete next.slotAngle;delete next.holeOnly;delete next.plated;
      if(field==="drill") {delete next.drill;if(next.layer==="Multi")next.layer="Top";}
    }
    return next;
  }
  // Whitespace runs as one space, trimmed. Most text is clean already: tested, not rewritten.
  const clean = v => { const s = String(v ?? ""); return /[^\S ]|  |^ | $/.test(s) ? s.replace(/\s+/g, " ").trim() : s; };
  const upper = v => clean(v).toUpperCase();
  const paramKey = k => upper(k).replace(/[_\s]+/g, " ");
  // Procurement fields by the parameter spellings Altium, KiCad and supplier exports use.
  const FIELD_KEYS = {
    mpn: /^(MPN|MFR\.? ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)|MANUFACTURER ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)( ?1)?|MFG ?(PART ?(NUMBER|NO\.?|#)|PN))$/,
    manufacturer: /^(MANUFACTURER( ?1)?|MANUFACTURER NAME|MFR\.?|MFG)$/,
    supplier: /^SUPPLIER( ?1)?$/,
    supplierPn: /^(SUPPLIER ?(PART ?(NUMBER|NO\.?|#)|PN|P\/N)( ?1)?|LCSC( ?(PART ?(NUMBER|NO\.?|#)?|PN|#))?|JLC(PCB)?( ?(PART ?(NUMBER|NO\.?|#)?|PN|#))?)$/
  };
  function purchasingField(key) {
    for (const field in FIELD_KEYS) if (FIELD_KEYS[field].test(key)) return field;
  }
  const fieldOf = params => {
    const out = {mpn: "", manufacturer: "", supplier: "", supplierPn: ""};
    for (const key of Object.keys(params)) {
      const field = purchasingField(key);
      if (field && !out[field] && params[key]) out[field] = params[key];
    }
    return out;
  };
  // Code point order, which is the key order of a saved project (format-2-codec.js).
  const codePointOrder = (a, b) => {
    for (let i = 0; ; i++) {
      const x = a.codePointAt(i), y = b.codePointAt(i);
      if (x !== y) return x === undefined ? -1 : y === undefined ? 1 : x - y;
      if (x === undefined) return 0;
      if (x > 0xffff) i++;
    }
  };
  const parameterKeys = source => Object.keys(source).sort(codePointOrder);
  // Keep the selected placement ahead of its library defaults, including when
  // the two spell the same purchasing field differently. Within one side, the first of two spellings
  // is taken in saved key order, so an imported part reads the same before and after its first save.
  function parameters(item, def) {
    const out = Object.create(null);
    for (const source of [item?.parameters, def?.parameters]) {
      if (!source || typeof source !== "object") continue;
      for (const k of parameterKeys(source)) {
        const key = paramKey(k), v = source[k];
        if (key && !(key in out) && typeof v !== "object") out[key] = clean(v);
      }
    }
    return out;
  }
  // The linked side supplies only fields the selected side did not provide.
  function fallbackParameters(params, fallback) {
    if (fallback) for (const k of Object.keys(fallback)) if (!(k in params)) params[k] = fallback[k];
    return params;
  }
  // Base population rules shared by variant resolution and BOM rows with merged parameters.
  const truthy = v => /^(1|y|yes|true|t|x|on)$/i.test(clean(v));
  const falsy = v => /^(0|n|no|false|f|off|none)$/i.test(clean(v));
  const dnpKeys = ["DNP", "DNI", "DNF", "DO NOT POPULATE", "DONOTPOPULATE", "DO NOT FIT", "NOT FITTED", "NOTFITTED", "NO POP", "NOPOP", "NO STUFF"];
  const fitKeys = ["FITTED", "POPULATE", "POPULATED", "STUFF", "STUFFED", "FIT"];
  const statusKeys = ["VARIANT", "ASSEMBLY", "BOM STATUS", "STATUS"];
  const populationKeys = new Set([...dnpKeys, ...fitKeys, ...statusKeys]);
  function hasPopulationKey(source) {
    for (const k in source) if (populationKeys.has(paramKey(k))) return true;
    return false;
  }
  const dnpText = /^(dnp|dni|dnf|no ?pop|not ?fitted|no ?fit|no ?stuff|do not (populate|fit|place|stuff|mount))$/i;
  const dnpMark = /(^|[\s_/(\[,;-])(DNP|DNI|DNF)($|[\s_/)\],;-])/;
  function doNotPopulate(item, comment, params, def) {
    if (item?.dnp === false) return false; // an explicit "fitted" set in the BOM editor
    if (item?.dnp === true || item?.doNotPopulate === true || item?.populate === false || item?.fitted === false) return true;
    if (dnpText.test(comment) || dnpMark.test(comment)) return true;
    if (!params) {
      // Only sort and merge defaults when a population field could affect the result.
      if (!hasPopulationKey(item?.parameters) && !hasPopulationKey(def?.parameters)) return false;
      params = parameters(item, def);
    }
    for (const k of dnpKeys) if (k in params && (truthy(params[k]) || dnpText.test(params[k]) || params[k] === "")) return true;
    for (const k of fitKeys) if (k in params && (falsy(params[k]) || dnpText.test(params[k]))) return true;
    for (const k of statusKeys) if (k in params && dnpText.test(params[k])) return true;
    return false;
  }
  const isDnp = (item, def) => doNotPopulate(item, clean(item?.value), null, def);
  // Altium component kinds: 1 mechanical, 2 graphical, 4 net tie (no BOM), 5 standard (no BOM).
  function notInBOM(item, def, params = parameters(item, def)) {
    if (item?.excludeFromBOM === true || def?.excludeFromBOM === true || item?.inBOM === false || def?.inBOM === false) return true;
    const kind = clean(item?.componentKind ?? def?.componentKind ?? params.COMPONENTKIND ?? params["COMPONENT KIND"]).toLowerCase();
    if (/^(1|2|4|5|mechanical|graphical|net ?tie ?\(no ?bom\)|standard ?\(no ?bom\)|net_?tie_?no_?bom|standard_?no_?bom)$/.test(kind)) return true;
    return truthy(params["EXCLUDE FROM BOM"]) || falsy(params["IN BOM"]) || falsy(params.BOM);
  }
  // Flattened panel parts have unique occurrence IDs. Their unlinked source
  // stays an ID, never a link. The transient key is omitted by file writers.
  const occurrenceSource = Symbol("panel source part");
  const keyOf = item => item.link || item[occurrenceSource] || item.id;
  // Variant records use a bare link or ID. For population, the two namespaces
  // must stay separate even when an unlinked placement has another part's link as its ID.
  const samePart = (a, b) => a.link ? a.link === b.link : !b.link && keyOf(a) === keyOf(b);
  // Repeated sheet footprints carry the source link. Inline channel groups
  // instead have a separate schematic part for each copy.
  const channelSource = item => !item.channelGroup && item.channel && (item.mcSource?.link || item.sourceLink);
  // Applied views cross the worker boundary. Their local variant metadata
  // survives structured cloning but is excluded from saved projects and revisions.
  function appliedChannel(project, item, link) {
    const channels = project?.variantApplied?.channels;
    const gates = channels && Object.hasOwn(channels, item.id) && channels[item.id];
    return gates && Object.hasOwn(gates, link) ? gates[link] : item;
  }
  // Only synchronized footprints with a direct entry need their own gate projection.
  function channelEntries(project, variant) {
    const out = new Map();
    if (variant?.parts) for (const doc of project.documents) if (doc.kind === "pcb") for (const item of doc.items) {
      const source = channelSource(item);
      if (!source || !Object.hasOwn(variant.parts, item.link)) continue;
      if (!out.has(source)) out.set(source, new Map());
      out.get(source).set(item.link, variant.parts[item.link]);
    }
    return out;
  }
  // A footprint and a schematic part whose links name no other are one part when the designator is theirs alone on the
  // board and its sheets, as in the bill of materials. Returns the parts of such pairs that a marker on their other half
  // leaves out. excluded: the parts with one of their own. fixed: the parts a user fitted explicitly.
  function leftOutByDesignator(project, excluded, fixed) {
    const out = new Set(), drawn = new Set(), partsOf = doc => doc.items.filter(i => i.kind === "part");
    for (const doc of project.documents) if (doc.kind === "schematic") for (const item of doc.items) if (item.kind === "part") drawn.add(item.link);
    if (!drawn.size) return out;
    const refOf = item => { const ref = upper(item.ref); return ref.includes("?") ? "" : ref; };
    const loose = part => !(part.link && drawn.has(part.link)) && !drawn.has(channelSource(part) || null) && refOf(part), pairs = [];
    let placed;
    for (const board of project.documents) if (board.kind === "pcb") {
      const byRef = new Map(partsOf(board).filter(loose).map(part => [refOf(part), {part, gates: [], used: 0}]));
      if (!byRef.size) continue;
      const sheets = boardSheets(project, board);
      placed ??= new Set(project.documents.filter(d => d.kind === "pcb").flatMap(partsOf).flatMap(i => [i.link, channelSource(i)]));
      for (const doc of project.documents) if (doc === board || sheets.has(doc.id)) for (const item of doc.items) {
        const pair = item.kind === "part" && byRef.get(refOf(item));
        if (pair) doc === board ? pair.used++ : pair.gates.push(item);
      }
      for (const pair of byRef.values()) if (pair.used === 1 && pair.gates.length && !pair.gates.some(i => i.link && placed.has(i.link))) pairs.push(pair);
    }
    // The schematic parts first, since boards may share them.
    const left = item => out.has(item) || excluded(item);
    for (const {part, gates} of pairs) if (left(part) || gates.some(left)) for (const gate of gates) if (!fixed(gate)) out.add(gate);
    for (const {part, gates} of pairs) if (!fixed(part) && gates.some(left)) out.add(part);
    return out;
  }
  // A DNP marker on any linked gate or footprint applies to the whole assembly part.
  function notFittedParts(project, defs = new Map((project.library || []).map(d => [d.id, d])), override,
      variant = project.variantApplied && variants.find(project, project.variantApplied)) {
    // Keep the two namespaces internal. Callers always pass the actual part.
    const links = new Set(), ids = new Set();
    const excluded = item => item.link ? links.has(item.link) : ids.has(keyOf(item));
    for (const doc of project.documents || []) for (const item of doc.items || []) {
      if (item.kind !== "part" || excluded(item)) continue;
      if (override?.(item) ?? isDnp(item, defs.get(item.def))) (item.link ? links : ids).add(keyOf(item));
    }
    const direct = channelEntries(project, variant);
    // A direct entry replaces the source variant, but still applies to every
    // original schematic gate. A parameter edit alone need not change DNP.
    if (direct.size) for (const doc of project.documents) if (doc.kind === "schematic") for (const item of doc.items) {
      if (item.kind !== "part" || !direct.has(item.link)) continue;
      for (const [link, entry] of direct.get(item.link)) {
        const gate = appliedChannel(project, item, link);
        if (override?.(gate, entry) ?? isDnp(gate, defs.get(gate.def))) links.add(link);
      }
    }
    if (links.size || ids.size) for (const item of leftOutByDesignator(project, excluded, i => i.dnp === false || override?.(i) === false)) (item.link ? links : ids).add(keyOf(item));
    // Repeated schematic gates exist before a footprint is synchronized.
    // Resolve each occurrence from its source unless it has its own entry.
    if (!links.size) return excluded;
    return item => {
      if (excluded(item)) return true;
      const source = channelSource(item);
      return links.has(source) && !direct.get(source)?.has(item.link);
    };
  }
  const partParameters = {clean, upper, paramKey, parameterKeys, parameters, fieldOf, purchasingField, FIELD_KEYS, fallbackParameters, truthy, falsy, doNotPopulate, isDnp, notInBOM, keyOf, occurrenceSource, samePart, channelSource, channelEntries, appliedChannel, notFittedParts};
  // Project files keep twelve significant digits for noninteger coordinates below 1e9.
  function projectNumber(n) {
    if (Number.isInteger(n)) return n;
    const magnitude = Math.abs(n);
    // A whole millionth below 1e6 has at most twelve significant decimal digits.
    // Dividing the rounded integer back tests the exact binary64 value, including its neighbors.
    if (!(magnitude < 1e9) || (magnitude < 1e6 && Math.round(n * 1e6) / 1e6 === n)) return n;
    // Clear of a tie, the twelve digits as an integer over a power of ten are that decimal's double, without its text.
    let power = 3;
    while (power < 22 && magnitude * TENS[power] < 1e11) power++;
    const scaled = magnitude * TENS[power], digits = Math.round(scaled);
    if (scaled >= 1e11 && Math.abs(Math.abs(scaled - digits) - .5) > 1e-3) return Math.sign(n) * digits / TENS[power];
    return Number(n.toPrecision(12));
  }
  const TENS = Array.from({length: 23}, (_, power) => Number("1e" + power));
  const pointKey = p => p.map(n => Math.round(n * 10000)).join(",");
  const same = (a, b) => pointKey(a) === pointKey(b);
  // Snap in integer nanometres when the step is a whole number of them (every mil and
  // metric preset is), so a 1 mil grid yields 0.0254, 0.0508, ... without binary drift.
  // One legal land/drill pair within all applicable ranges. Preserve the preferred drill
  // when possible, then the preferred land. An explicit requested pair is checked unchanged.
  function viaLimits({land,hole,diameter,drill}, bore, annulus) {
    return {diameter,drill,minDiameter:land?.diameterMin,maxDiameter:land?.diameterMax,
      minDrill:Math.max(hole?.holeMin??0,bore?.min??0),maxDrill:Math.min(hole?.holeMax??Infinity,bore?.max??Infinity),ring:annulus?.min??0};
  }
  // Stock sizes are caller defaults. Only a preferred rule supplies an authored size.
  function preferredViaSize(limits,fallback,requested) {
    const preferred=limits[0]??{};
    const drill=requested?.drill??(requested?.diameter!=null?requested.diameter/2:preferred.drill??Math.max(fallback.drill,preferred.minDrill??0));
    const diameter=requested?.diameter??preferred.diameter??(fallback.landGap==null?fallback.diameter:drill+fallback.landGap);
    return viaSize(limits,{diameter,drill},!!requested);
  }
  function viaSize(limits, preferred, fixed = false) {
    const minDiameter = Math.max(0,...limits.map(r => r.minDiameter ?? 0));
    const maxDiameter = Math.min(Infinity,...limits.map(r => r.maxDiameter ?? Infinity));
    const minDrill = Math.max(0,...limits.map(r => r.minDrill ?? 0));
    const maxDrill = Math.min(Infinity,...limits.map(r => r.maxDrill ?? Infinity));
    const ring = Math.max(0,...limits.map(r => r.ring ?? 0));
    let drill = preferred.drill, diameter = preferred.diameter;
    if (!fixed) {
      drill = Math.max(minDrill,Math.min(drill,maxDrill,maxDiameter-2*ring));
      diameter = Math.min(maxDiameter,Math.max(minDiameter,diameter,drill+2*ring));
    }
    const e = 1e-8;
    const legal = drill > 0 && diameter > drill && drill >= minDrill-e && drill <= maxDrill+e &&
      diameter >= minDiameter-e && diameter <= maxDiameter+e && diameter-drill >= 2*ring-e;
    return {diameter,drill,minDiameter,maxDiameter,minDrill,maxDrill,ring,legal};
  }
  function snap(v, step) {
    if (!(step > 0)) return v;
    const nm = Math.round(step * 1e6), n = Math.round(v / step);
    if (nm > 0 && Math.abs(step * 1e6 - nm) <= 1e-6 * Math.max(1, nm) && Math.abs(n * nm) < 9e15) return n * nm / 1e6 + 0;
    return n * step;
  }
  // Effective snap grid spacing for a document: 0 when schematic grid snapping is off.
  const snapStep = doc => doc?.kind === "schematic" && doc.snapGridOn === false ? 0 : (doc?.grid || 0);
  // The model is always millimetres. Units only change what is shown and how bare
  // numbers typed by the user are read; explicit suffixes always win.
  const units = (() => {
    const nmPer = {mm:1e6, mil:25400, in:25400000, um:1000, cm:1e7};
    const alias = {mm:"mm", mil:"mil", mils:"mil", th:"mil", thou:"mil", in:"in", inch:"in", inches:"in", '"':"in", um:"um", "µm":"um", "μm":"um", cm:"cm"};
    const MIL = 0.0254;
    const normal = u => u === "mil" ? "mil" : "mm";
    const toMm = (value, unit = "mm") => Math.round(value * nmPer[alias[unit] || "mm"]) / 1e6 + 0;
    const fromMm = (mm, unit) => normal(unit) === "mil" ? mm / MIL : mm;
    const fixedValue = (mm, unit, digits) => fromMm(mm, unit).toFixed(digits ?? (unit === "mil" ? 3 : 4));
    // Numeric value stays trimmed: mm to 0.1 µm, mil to 0.001 mil.
    const value = (mm, unit, digits) => Number(fixedValue(mm, normal(unit), digits)) + 0;
    function format(mm, unit, digits, {fixed = false} = {}) {
      const u = normal(unit);
      let number = fixedValue(mm, u, digits);
      if (!fixed) number = String(Number(number));
      else if (number[0] === "-" && Number(number) === 0) number = number.slice(1);
      return number + " " + u;
    }
    // A length that moves as it is read: `digits` of a millimetre or one fewer of a mil, its zeros kept. reading: the number alone.
    const readout = (mm, unit, digits = 3) => format(mm, unit, digits - (normal(unit) === "mil" ? 1 : 0), {fixed: true});
    const reading = (mm, unit, digits) => readout(mm, unit, digits).split(" ")[0];
    // What says a length is made as parts, for whoever shows it to give in the reader's unit: text and, by turns, millimetres (a
    // number), a length, an area or a point. `digits` of a millimetre are kept, or one fewer of a mil; style: "+" gives the sign, "0" the zeros at the end, "#" the number without its unit.
    const how = (digits, style) => ({...(digits != null && {digits}), ...(style && {style})});
    const length = (mm, digits, style) => ({mm, ...how(digits, style)}), area = (mm2, digits, style) => ({mm2, ...how(digits, style)}), point = (at, digits, style) => ({at, ...how(digits, style)});
    function figure({mm, mm2, at, digits, style}, unit) {
      const u = normal(unit), has = c => !!style?.includes(c), sign = v => has("+") ? (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v) : String(v);
      const of = v => has("0") ? reading(v, u, digits) : sign(value(v, u, digits == null ? digits : Math.max(0, digits - (u === "mil" ? 1 : 0))));
      const end = name => has("#") ? "" : " " + name;
      if (at) return "(" + at.map(of).join(", ") + ")" + end(u);
      if (mm2 == null) return of(mm) + end(u);
      if (u === "mm") return sign(Number(mm2.toFixed(digits ?? 2)) + 0) + end("mm²");
      const in2 = mm2 / 645.16;
      return sign(Number(in2.toFixed((digits ?? 2) + 1)) || Number(in2.toPrecision(2))) + end("in²");
    }
    // An area typed in a field: in mm or in square mils.
    const fromMm2 = (mm2, unit) => normal(unit) === "mil" ? Number((mm2 / MIL / MIL).toFixed(2)) : Number(mm2.toFixed(6)), toMm2 = (v, unit) => normal(unit) === "mil" ? v * MIL * MIL : v;
    const sentence = (said, unit) => Array.isArray(said) ? said.map(p => sentence(p, unit)).join("") : typeof said === "number" ? format(said, unit) :
      said && typeof said === "object" ? figure(said, unit) : String(said ?? "");
    // The parts of a translated text (a define() table's t), some of whose arguments are a length, an area or a point.
    function phrase(t, key, args) {
      const figures = [], plain = {...args};
      for (const k in plain) if (plain[k] && typeof plain[k] === "object") plain[k] = "\u0001" + (figures.push(plain[k]) - 1) + "\u0001";
      return t(key, plain).split("\u0001").map((s, i) => i % 2 ? figures[s] : s);
    }
    // A finding keeps the fields given as parts in mm, as reports, keys and MCP read them, and their parts in `said`; told: such a field in a reader's unit.
    function record(x, ...fields) {
      const said = {};
      for (const f of fields) if (x[f] && typeof x[f] === "object") {
        if ([x[f]].flat(Infinity).some(p => typeof p === "number" || p && typeof p === "object")) said[f] = x[f];
        x[f] = sentence(x[f]);
      }
      return Object.keys(said).length ? Object.assign(x, {said}) : x;
    }
    // An error whose reason names a length: `message` in mm, told(error, "message", unit) in the reader's unit.
    const refusal = (said, props) => record(Object.assign(Error(), props, {message:said}), "message");
    // JSON of a reply or a report: the fields in mm, without their parts.
    const plain = x => JSON.stringify(x, (k, v) => k === "said" && typeof v === "object" ? undefined : v);
    const told = (x, field, unit) => sentence(x.said?.[field] ?? x[field], unit);
    function parse(text, unit = "mm") {
      const m = String(text ?? "").trim().toLowerCase().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(mm|mils?|thou|th|inch(?:es)?|in|"|µm|μm|um|cm)?$/);
      if (!m) return NaN;
      const n = Number(m[1]);
      return Number.isFinite(n) ? toMm(n, alias[m[2]] || normal(unit)) : NaN;
    }
    const lists = {
      pcb: {mil:[1,2,5,10,20,25,50,100], mm:[.01,.025,.05,.1,.25,.5,1,2.5]},
      schematic: {mil:[10,50,100], mm:[.254,1.27,2.54]}
    };
    // Limits apply only to newly authored grids.
    const gridLimits = kind => ({min:kind === "pcb" ? .001 : MIL,max:1e7});
    function presets(unit,kind) {
      const family = kind === "schematic" ? kind : "pcb", display = normal(unit), {min,max} = gridLimits(family);
      return lists[family][display].map(n => toMm(n,display)).filter(n => n >= min && n <= max);
    }
    return {MIL, MIN_GRID:MIL, normal, toMm, fromMm, value, format, readout, reading, fromMm2, toMm2, length, area, point, sentence, phrase, record, refusal, told, plain, parse, gridLimits, presets};
  })();
  const rad = a => a * Math.PI / 180;
  function rotate(p, a) {
    const x = p[0], y = p[1];
    if (a === 0) return [x, y];
    if (a % 90 === 0) {
      const q = ((a / 90) % 4 + 4) & 3;
      if (q === 0) return [x, y];
      if (q === 1) return [-y, x];
      if (q === 2) return [-x, -y];
      return [y, -x];
    }
    const r = a * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r);
    return [x * c - y * s, x * s + y * c];
  }
  function world(p, item) {
    // A mirrored schematic part (part.mirror, sch-place.js) flips its local X before rotating.
    const x = item.mirror ? -p[0] : p[0], y = p[1], ix = item.x, iy = item.y, a = item.angle || 0;
    if (!a) return [x + ix, y + iy];
    if (a % 90 === 0) {
      const q = ((a / 90) % 4 + 4) & 3;
      if (q === 0) return [x + ix, y + iy];
      if (q === 1) return [-y + ix, x + iy];
      if (q === 2) return [-x + ix, -y + iy];
      return [y + ix, -x + iy];
    }
    const r = a * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r);
    return [x * c - y * s + ix, x * s + y * c + iy];
  }
  function pushPadCorners(pts, px, py, w, h, angle, mirror) {
    const hw = w / 2, hh = h / 2, mx = mirror ? -hw : hw;
    if (!angle) {
      pts.push([-mx + px, -hh + py], [mx + px, -hh + py], [mx + px, hh + py], [-mx + px, hh + py]);
      return pts;
    }
    if (angle % 90 === 0) {
      const q = ((angle / 90) % 4 + 4) & 3;
      if (q === 0) pts.push([-mx + px, -hh + py], [mx + px, -hh + py], [mx + px, hh + py], [-mx + px, hh + py]);
      else if (q === 1) pts.push([hh + px, -mx + py], [hh + px, mx + py], [-hh + px, mx + py], [-hh + px, -mx + py]);
      else if (q === 2) pts.push([mx + px, hh + py], [-mx + px, hh + py], [-mx + px, -hh + py], [mx + px, -hh + py]);
      else pts.push([-hh + px, mx + py], [-hh + px, -mx + py], [hh + px, -mx + py], [hh + px, mx + py]);
      return pts;
    }
    const r = angle * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r);
    const dx = mx * c, dy = mx * s, ex = hh * s, ey = hh * c;
    pts.push(
      [-dx + ex + px, -dy - ey + py],
      [dx + ex + px, dy - ey + py],
      [dx - ex + px, dy + ey + py],
      [-dx - ex + px, -dy + ey + py]
    );
    return pts;
  }
  function transformPointsInPlace(pts, item) {
    const ix = item.x, iy = item.y, a = item.angle || 0, mirror = !!item.mirror, n = pts.length;
    if (!a) {
      if (mirror) for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [-p[0] + ix, p[1] + iy]; }
      else for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [p[0] + ix, p[1] + iy]; }
      return pts;
    }
    if (a % 90 === 0) {
      const q = ((a / 90) % 4 + 4) & 3;
      if (q === 0) {
        if (mirror) for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [-p[0] + ix, p[1] + iy]; }
        else for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [p[0] + ix, p[1] + iy]; }
      } else if (q === 1) {
        if (mirror) for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [-p[1] + ix, -p[0] + iy]; }
        else for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [-p[1] + ix, p[0] + iy]; }
      } else if (q === 2) {
        if (mirror) for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [p[0] + ix, -p[1] + iy]; }
        else for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [-p[0] + ix, -p[1] + iy]; }
      } else {
        if (mirror) for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [p[1] + ix, p[0] + iy]; }
        else for (let k = 0; k < n; k++) { const p = pts[k]; pts[k] = [p[1] + ix, -p[0] + iy]; }
      }
      return pts;
    }
    const r = a * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r), mc = mirror ? -c : c, ms = mirror ? -s : s;
    for (let k = 0; k < n; k++) {
      const p = pts[k], x = p[0], y = p[1];
      pts[k] = [x * mc - y * s + ix, x * ms + y * c + iy];
    }
    return pts;
  }
  function placement(item, paint=false) {
    const angle=rad(item.angle||0),c=Math.cos(angle),s=Math.sin(angle);
    const {x:X,y:Y}=item,mirror=!!item.mirror;
    // Preserve the canvas and native coordinate evaluation orders at rounding boundaries.
    const at=paint
      ? mirror?([x,y])=>[X-x*c-y*s,Y-x*s+y*c]:([x,y])=>[X+x*c-y*s,Y+x*s+y*c]
      : ([x,y])=>{const u=mirror?-x:x;return [u*c-y*s+X,u*s+y*c+Y];};
    return {angle,at,mirror};
  }
  function drillCore(pad, center, angle, mirror = false) {
    const half = (pad.slotLength - pad.drill) / 2;
    if (!(half > 0)) return [center];
    const offset = pad.slotAngle || 0;
    const [x, y] = rotate([half, 0], angle + (mirror ? -offset : offset));
    return [[center[0] - x, center[1] - y], [center[0] + x, center[1] + y]];
  }
  // Circular PCB paths use the Board Shape convention: angles increase CCW in Y-up coordinates.
  // The points are a projection for polygon-only tools, including older versions of the editor.
  function arcSweep(s) {
    const d = (s.ccw ? s.end - s.start : s.start - s.end) % 360;
    return (s.ccw ? 1 : -1) * (d === 0 ? 360 : d < 0 ? d + 360 : d);
  }
  function arcPoint(s, angle) {
    const a = rad(angle);
    return [s.c[0] + s.r * Math.cos(a), s.c[1] - s.r * Math.sin(a)];
  }
  function arcProjection(s, step = 6) {
    const sweep = arcSweep(s), n = Math.max(2, Math.ceil(Math.abs(sweep) / step));
    return Array.from({length: n + 1}, (_, i) => arcPoint(s, s.start + sweep * i / n));
  }
  // The arc a native project file holds (format-2-values.js): centre and radius on the 1 nm grid, start
  // and sweep on the nanodegree, start in [0, 360). An importer that builds its arc this way gets the
  // same record back when the saved project is opened, so its outputs do not move after the first save.
  function fileArc(s) {
    const nm = v => Math.round(v * 1e6) / 1e6 + 0, start = wrapDegrees(s.start);
    const sweep = Math.round(arcSweep(s) * 1e9) / 1e9;
    return {...s, c: s.c.map(nm), r: nm(s.r), start, end: wrapDegrees(start + sweep), ccw: sweep > 0};
  }
  // An angle on the nanodegree in [0, 360).
  function wrapDegrees(a) {
    const turn = 360e9;
    return ((Math.round(a * 1e9) % turn + turn) % turn) / 1e9;
  }
  function transformArc(s, place, rotation = 0, mirrorX = false) {
    const angle = a => (mirrorX ? 180 - a : a) - rotation;
    return {...s, c: place(s.c), start: angle(s.start), end: angle(s.end), ccw: mirrorX ? !s.ccw : s.ccw};
  }
  // A rigid board placement (panel instances, Copy Room Formats, Rotate and Flip): X mirrored about `from` when mirror, then
  // turned by `turn` degrees in a part angle's sense (Waffle.rotate: +90 takes +X to +Y, clockwise on screen
  // as Y points down), then `from` moved to `to`; points snap to 1 nm. inner: inner copper layers (layer mirror).
  // Extension points registered by level 3+ kernel modules (board-shape-core, signals, project-rules, hierarchy)
  // so level 2 model operations stay free of upward references.
  const validators = new Map();
  let projectValidators = [], definitionValidators = [], documentValidators = [], itemValidators = [], afterProjectValidators = [];
  function syncValidators() {
    projectValidators = []; definitionValidators = []; documentValidators = []; itemValidators = []; afterProjectValidators = [];
    for (const h of validators.values()) {
      if (typeof h.project === "function") projectValidators.push(h.project);
      if (typeof h.definition === "function") definitionValidators.push(h.definition);
      if (typeof h.document === "function") documentValidators.push(h.document);
      if (typeof h.item === "function") itemValidators.push(h.item);
      if (typeof h.afterProject === "function") afterProjectValidators.push(h.afterProject);
    }
  }
  function registerValidator(id, hooks) {
    if (typeof id !== "string" || !id) throw Error("Validator id must be a non-empty string.");
    const prev = validators.get(id) ?? null;
    if (!hooks) validators.delete(id);
    else validators.set(id, hooks);
    syncValidators();
    return prev;
  }
  let regionShapeProvider = null;
  function provideRegionShape(provider) {
    const prev = regionShapeProvider;
    regionShapeProvider = provider || null;
    return prev;
  }
  let sheetInstancesProvider = null;
  function provideSheetInstances(provider) {
    const prev = sheetInstancesProvider;
    sheetInstancesProvider = provider || null;
    return prev;
  }
  const sheetInstances = () => sheetInstancesProvider;

  function boardTransform(from, to, turn = 0, mirror = false, inner = 0) {
    const sign = mirror ? -1 : 1, r6 = v => Math.round(v * 1e6) / 1e6 + 0;
    const at = p => { const q = rotate([sign * (p[0] - from[0]), p[1] - from[1]], turn); return [r6(q[0] + to[0]), r6(q[1] + to[1])]; };
    const vector = v => rotate([sign * v[0], v[1]], turn);
    const angle = degrees => wrapDegrees(turn + sign * (degrees || 0));
    const layer = name => mirror ? pcbMirror.layer(name, inner) : name;
    return {at, vector, turn, mirror, layer, angle, inner};
  }
  // A board item placed by a boardTransform: its points, arcs, curved region outline, x/y, angle and
  // dimension and, when mirrored, its layers, spans, lettering, part text and every field that names a
  // side. Only a part's definition stays with the caller. boardLayer(item) names the layer an item
  // without one is on (layers.js boardLayer).
  function transformItem(item, T, boardLayer = i => i.layer) {
    const {at, turn, mirror, layer, angle, inner} = T;
    const S = regionShapeProvider, pad = item.kind === "pad" || item.kind === "via";
    const out = mirror && pad ? pcbMirror.pad(item, inner) : {...item};
    const placeArc = g => { const a = transformArc(g, at, turn, mirror); return {...a, start: wrapDegrees(a.start), end: wrapDegrees(a.end)}; };
    if (Array.isArray(item.points)) out.points = item.points.map(at);
    const arc = pathArc(item);
    if (arc) out.arc = placeArc(arc);
    if (item.dimension) out.dimension = transformDimension(item.dimension, T, item.points);
    const shape = item.regionShape && S?.regionOf(item);
    if (shape) {
      const place = loop => loop.map(g => g.kind === "line" ? {kind: "line", a: at(g.a), b: at(g.b)} : placeArc(g));
      out.regionShape = S.mapCutoutRegions(shape, {...shape, contour: place(shape.contour), cutouts: shape.cutouts.map(place),
        sig: S.signature(out.points)}, place);
    }
    if (Number.isFinite(item.x) && Number.isFinite(item.y)) {
      [out.x, out.y] = at([item.x, item.y]);
      // An item without an angle keeps none while it stands at 0; a via without one never gains it.
      const a = angle(item.angle);
      if (item.angle != null || a && item.kind !== "via") out.angle = a;
      else delete out.angle;
    }
    if (!mirror) return out;
    const from = boardLayer(item), to = layer(from);
    if (to !== from) out.layer = to;
    if (item.kind === "label") {
      // The lettering mirrors too. Text follows its layer unless it says otherwise: only a difference, or
      // a choice the file had spelled out, is stored.
      const mirrored = !pcbMirror.lettering(item, from), usual = pcbMirror.lettering({}, to);
      if (mirrored !== usual || item.mirrored != null && usual !== pcbMirror.lettering({}, from)) out.mirrored = mirrored;
      else delete out.mirrored;
    } else if (item.kind === "part") {
      if (out.layer === "Top") delete out.layer;   // the default side
      pcbMirror.partText(out, inner);
      for (const k of ["padFabTestpoints", "padAssyTestpoints"])
        if (item[k]) out[k] = Object.fromEntries(Object.entries(item[k]).map(([pin, side]) => [pin, layer(side)]));
    }
    return out;
  }
  // A dimension's line stands off its points by a signed offset: along one axis (linear) or along the
  // normal of its points (aligned), which a mirror reverses. Turned off the axes, a linear one whose points lie
  // along its axis becomes aligned and keeps its value; another takes the nearer axis.
  function transformDimension(dimension, T, points) {
    const out = {...dimension};
    if (dimension.type === "linear") {
      const v = T.vector(dimension.dir === "v" ? [1, 0] : [0, 1]), vertical = Math.abs(v[0]) > Math.abs(v[1]);
      out.dir = vertical ? "v" : "h";
      let side = v[vertical ? 0 : 1];
      if (T.turn % 90 && alongAxis(dimension, points)) {
        const [a, b] = points.map(T.at);
        side = v[0] * (b[1] - a[1]) - v[1] * (b[0] - a[0]);
        out.type = "aligned"; delete out.dir;
      }
      if (dimension.offset && side < 0) out.offset = -dimension.offset;
    } else if (dimension.type === "aligned" && T.mirror && dimension.offset) out.offset = -dimension.offset;
    if (Array.isArray(dimension.anchor)) out.anchor = dimension.anchor.map(T.at);
    if (dimension.refs) out.refs = dimension.refs.map(r => r && transformRef(r, T));
    return out;
  }
  // Whether a linear dimension measures the whole distance between its points.
  const alongAxis = (dimension, [a, b]) => { const k = dimension.dir === "v" ? 0 : 1; return Math.abs(a[k] - b[k]) < 1e-6; };
  // A dimension's reference to an object that T placed: the vertex it follows and its place in a part.
  function transformRef(ref, T) {
    return {...ref, ...(ref.at && {at: T.at(ref.at)}), ...(T.mirror && ref.local && {local: [-ref.local[0] + 0, ref.local[1]]})};
  }
  // The dimension of a copied object: it stands on the copies of its objects (ids: old id -> new), never on the originals.
  function copiedDimension({refs, circle, anchor, ...own}, ids) {
    const copyOf = r => r && ids.has(r.id) ? {...r, id: ids.get(r.id)} : null;
    return {...own, ...(refs?.some(copyOf) && {refs: refs.map(copyOf)}), ...(copyOf(circle) && {circle: copyOf(circle)})};
  }
  function pathArc(item) {
    // In older files arc:true annotates a polyline whose stored chords are the physical shape.
    const s = item.arc;
    if (!validPathArc(s)) return null;
    const {points} = item;
    if (!points || points.length < 2) return null;
    // A polygon-only editor may have changed a vertex. Never plot stale copper over its edit.
    // Rotate the radius vector once per vertex, without evaluating trig per sample.
    const a = rad(s.start), step = rad(-arcSweep(s) / (points.length - 1));
    const co = Math.cos(step), si = Math.sin(step), tol = 2e-6 + Math.max(Math.abs(s.c[0]), Math.abs(s.c[1]), s.r) * 1e-11;
    let x = s.r * Math.cos(a), y = -s.r * Math.sin(a);
    for (const p of points) {
      if (Math.abs(s.c[0] + x - p[0]) > tol || Math.abs(s.c[1] + y - p[1]) > tol) return null;
      const nx = co * x - si * y;
      y = si * x + co * y; x = nx;
    }
    return s;
  }
  function pathLength(item) {
    const g = pathArc(item);
    if (g) return g.r * Math.abs(rad(arcSweep(g)));
    const points = item.points || [];
    let length = 0;
    for (let k=1; k<points.length; k++) length += Math.hypot(points[k][0]-points[k-1][0], points[k][1]-points[k-1][1]);
    if (item.closed && points.length > 1) length += Math.hypot(points[0][0]-points.at(-1)[0], points[0][1]-points.at(-1)[1]);
    return length;
  }
  function nearSegment(p, a, b) {
    const dx = b[0]-a[0], dy = b[1]-a[1];
    const t = Math.max(0, Math.min(1, ((p[0]-a[0])*dx+(p[1]-a[1])*dy)/(dx*dx+dy*dy || 1)));
    return Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dy);
  }
  // Outward (e > 0) or inward offset of a simple polygon with mitred corners; null when a
  // shrink inverts it. Used for mask and paste expansion of custom polygon pads, by region-limits.js, and for the openings of filled copper.
  function offsetPoly(pts, e) {
    const n = pts.length;
    if (n < 3) return null;
    const area = q => { let s = 0; for (let i = 0; i < n; i++) { const a = q[i], b = q[(i + 1) % n]; s += a[0] * b[1] - b[0] * a[1]; } return s; };
    const a0 = area(pts), sign = a0 > 0 ? 1 : -1, normals = [];
    for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; normals.push([sign * dy / l, -sign * dx / l]); }
    const out = pts.map((p, i) => { const n1 = normals[(i + n - 1) % n], n2 = normals[i], k = Math.max(.2, 1 + n1[0] * n2[0] + n1[1] * n2[1]); return [p[0] + (n1[0] + n2[0]) * e / k, p[1] + (n1[1] + n2[1]) * e / k]; });
    const a1 = area(out);
    return Math.sign(a1) === Math.sign(a0) && Math.abs(a1) > 1e-9 ? out : null;
  }
  // A land centred on the origin (a w by h rectangle, or a circle across its short side) lies within
  // a simple outline when the origin does and no edge of the outline enters the land. Touching counts
  // as within, and so does an outline that follows the circle by chords (import-kicad.js fuse: up to 2 µm inside it).
  // Testing the land's corners alone misses a notch cut into it between them.
  function landWithin(round, w, h, ring) {
    const x = w / 2 * .999, y = h / 2 * .999, r = Math.min(x, y) - .002;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if ((a[1] > 0) !== (b[1] > 0) && 0 < a[0] - (b[0] - a[0]) * a[1] / (b[1] - a[1])) inside = !inside;
      if (round) { if (nearSegment([0, 0], a, b) < r) return false; continue; }
      // The stretch of the edge between the rectangle's sides (Liang-Barsky).
      let from = 0, to = 1;
      for (const k of [0, 1]) {
        const d = b[k] - a[k], side = k ? y : x;
        if (Math.abs(d) < 1e-12) { if (Math.abs(a[k]) >= side) from = 2; continue; }
        const u = (-side - a[k]) / d, v = (side - a[k]) / d;
        from = Math.max(from, Math.min(u, v)); to = Math.min(to, Math.max(u, v));
      }
      if (from < to) return false;
    }
    return inside;
  }
  // Made once: made in each call, they are new functions to the engine, which then stops inlining them, and every
  // check after the first on a board with much text takes up to four times as long.
  const B64_OK=(()=>{const t=new Uint8Array(128);for(let c=65;c<=90;c++)t[c]=1;for(let c=97;c<=122;c++)t[c]=1;for(let c=48;c<=57;c++)t[c]=1;t[43]=1;t[47]=1;return t;})();
  function validBase64Slice(s,from,to){
    for(let i=from;i<to;i++){const c=s.charCodeAt(i);if(c>=128||!B64_OK[c])return false;}
    return true;
  }
  const equalXY = (a,b) => a[0] === b[0] && a[1] === b[1], sameRef = (a,b) => a === b;
  const turnAtA = (a,b,c) => (b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0]);
  // Native GPU coverage uses exact zero in its prior edge-relative turn.
  const turnAtB = (a,b,c) => (b[0]-a[0])*(c[1]-b[1]) - (b[1]-a[1])*(c[0]-b[0]);
  // Keep input vertices and winding order stable. Electrical checks require
  // full coverage. Paint recovers slit contours, including touching bridges.
  function triangulateRing(points, area, mode) {
    const paint = mode === "paint", requireCoverage = mode === "complete";
    const sameCorner = paint ? equalXY : sameRef;
    if (paint && points.length > 3 && equalXY(points[0], points.at(-1))) points = points.slice(0,-1);
    const n = points.length;
    if (n < 3) return requireCoverage ? null : [];
    if (area === undefined) {
      area = 0;
      for (let i = 0; i < n; i++) {
        const a = points[i], b = points[(i + 1) % n];
        area += a[0] * b[1] - b[0] * a[1];
      }
    }
    const turn = paint ? turnAtB : turnAtA;
    const reverse = paint ? area < 0 : !(area > 0), tolerance = paint ? 0 : 1e-12;
    const pts = new Array(n), xs = new Float64Array(n), ys = new Float64Array(n);
    const prev = new Int32Array(n), next = new Int32Array(n), alive = new Uint8Array(n);
    let minGX = Infinity, minGY = Infinity, maxGX = -Infinity, maxGY = -Infinity;
    for (let i = 0; i < n; i++) {
      const p = points[reverse ? n - 1 - i : i];
      pts[i] = p; xs[i] = p[0]; ys[i] = p[1];
      prev[i] = i ? i - 1 : n - 1; next[i] = i + 1 < n ? i + 1 : 0; alive[i] = 1;
      if (p[0] < minGX) minGX = p[0]; if (p[0] > maxGX) maxGX = p[0];
      if (p[1] < minGY) minGY = p[1]; if (p[1] > maxGY) maxGY = p[1];
    }
    // Uniform spatial grid for large rings turns O(N³) ear clipping into O(N) expected time
    // while checking every remaining vertex inside the ear's AABB (exact even for slit/bridge rings).
    let dim = 0, invX = 0, invY = 0, head = null, link = null;
    if (n > 32 && maxGX > minGX && maxGY > minGY) {
      const d = Math.min(64, Math.ceil(Math.sqrt(n)));
      const ix = (d - 1e-9) / (maxGX - minGX), iy = (d - 1e-9) / (maxGY - minGY);
      if (Number.isFinite(ix) && Number.isFinite(iy) && ix > 0 && iy > 0) {
        dim = d; invX = ix; invY = iy;
        head = new Int32Array(dim * dim); head.fill(-1); link = new Int32Array(n);
        for (let i = 0; i < n; i++) {
          const cx = Math.max(0, Math.min(dim - 1, Math.floor((xs[i] - minGX) * invX)));
          const cy = Math.max(0, Math.min(dim - 1, Math.floor((ys[i] - minGY) * invY)));
          const cell = cy * dim + cx;
          link[i] = head[cell]; head[cell] = i;
        }
      }
    }
    const triangles = [];
    let covered = 0, remaining = n, cur = 0, scanned = 0, flat = -1, convex = -1;
    while (remaining > 3) {
      const pi = prev[cur], ni = next[cur];
      const a = pts[pi], b = pts[cur], c = pts[ni], winding = turn(a, b, c);
      let cut = false;
      if (winding <= tolerance) {
        if (paint && winding === 0 && flat < 0) flat = cur;
      } else {
        if (convex < 0) convex = cur;
        const ax = xs[pi], ay = ys[pi], bx = xs[cur], by = ys[cur], cx = xs[ni], cy = ys[ni];
        const x0 = ax < bx ? (ax < cx ? ax : cx) : (bx < cx ? bx : cx);
        const x1 = ax > bx ? (ax > cx ? ax : cx) : (bx > cx ? bx : cx);
        const y0 = ay < by ? (ay < cy ? ay : cy) : (by < cy ? by : cy);
        const y1 = ay > by ? (ay > cy ? ay : cy) : (by > cy ? by : cy);
        let occupied = false;
        if (head) {
          const gx0 = Math.max(0, Math.min(dim - 1, Math.floor((x0 - minGX) * invX)));
          const gx1 = Math.max(0, Math.min(dim - 1, Math.floor((x1 - minGX) * invX)));
          const gy0 = Math.max(0, Math.min(dim - 1, Math.floor((y0 - minGY) * invY)));
          const gy1 = Math.max(0, Math.min(dim - 1, Math.floor((y1 - minGY) * invY)));
          outer: for (let gy = gy0; gy <= gy1; gy++) {
            const row = gy * dim;
            for (let gx = gx0; gx <= gx1; gx++) {
              for (let k = head[row + gx]; k >= 0; k = link[k]) {
                if (!alive[k] || k === pi || k === cur || k === ni) continue;
                const px = xs[k], py = ys[k];
                if (px < x0 || px > x1 || py < y0 || py > y1) continue;
                const p = pts[k];
                if (!sameCorner(p, a) && !sameCorner(p, b) && !sameCorner(p, c) &&
                    turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0) {
                  occupied = true; break outer;
                }
              }
            }
          }
        } else {
          for (let k = next[ni]; k !== pi; k = next[k]) {
            const px = xs[k], py = ys[k];
            if (px < x0 || px > x1 || py < y0 || py > y1) continue;
            const p = pts[k];
            if (!sameCorner(p, a) && !sameCorner(p, b) && !sameCorner(p, c) &&
                turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0) {
              occupied = true; break;
            }
          }
        }
        if (!occupied) {
          triangles.push([a, b, c]);
          if (requireCoverage) covered += winding;
          next[pi] = ni; prev[ni] = pi; alive[cur] = 0; remaining--;
          cur = pi; scanned = 0; flat = -1; convex = -1; cut = true;
        }
      }
      if (!cut) {
        cur = ni; scanned++;
        if (scanned >= remaining) {
          // Paint drops a flat corner or cuts the first convex one if every ear is blocked.
          const pick = paint ? (flat >= 0 ? flat : convex) : -1;
          if (pick < 0) return requireCoverage ? null : triangles;
          const ppi = prev[pick], pni = next[pick];
          if (pick !== flat) triangles.push([pts[ppi], pts[pick], pts[pni]]);
          next[ppi] = pni; prev[pni] = ppi; alive[pick] = 0; remaining--;
          cur = ppi; scanned = 0; flat = -1; convex = -1;
        }
      }
    }
    const last = [pts[cur], pts[next[cur]], pts[next[next[cur]]]];
    triangles.push(last);
    if (requireCoverage && !(Math.abs(covered+Math.abs(turn(...last))-Math.abs(area)) <= 1e-9+1e-6*Math.abs(area))) return null;
    return triangles;
  }
  // Merge along shared edges, trying the last eight pieces.
  function mergeConvex(triangles,isConvex){
    const pieces=[];
    next:for(const t of triangles){
      for(let k=pieces.length-1;k>=0&&k>=pieces.length-8;k--){
        const piece=pieces[k];
        for(let i=0;i<piece.length;i++){
          const a=piece[i],b=piece[(i+1)%piece.length];
          for(let j=0;j<3;j++)if(t[j]===b&&t[(j+1)%3]===a){
            const merged=[...piece.slice(0,i+1),t[(j+2)%3],...piece.slice(i+1)];
            if(isConvex(merged)){pieces[k]=merged;continue next;}
            break;
          }
        }
      }
      pieces.push(t.slice());
    }
    return pieces;
  }
  function pathBetween(a, b, pcb = false) {
    const dx = b[0]-a[0], dy = b[1]-a[1], length = Math.min(Math.abs(dx), Math.abs(dy));
    const corner = pcb ? [a[0]+Math.sign(dx)*length, a[1]+Math.sign(dy)*length] : [b[0],a[1]];
    return [a,corner,b].filter((p,i,arr) => !i || !same(p,arr[i-1])).map(p=>[...p]);
  }
  function sheet(kind, name) {
    return {id:id(), kind, name, grid:kind === "pcb" ? 0.25 : 1.27, items:[], outline:[], notes:[]};
  }
  // A new schematic sheet of a project. It joins its nets as the sheet it goes with does (its parent, else the
  // project's first sheet): beside sheets read from KiCad, by KiCad's rules (hierarchy.js kicadNets).
  function projectSheet(project, name, beside = project.documents.find(d => d.kind === "schematic")) {
    return {...sheet("schematic", name), ...(beside?.netNaming === "kicad" ? {netNaming: "kicad"} : {})};
  }
  // Tabs and the Projects tree snapshot the ordered labels of both loaded documents and folder references.
  const documentMetadata = documents => documents.map(({id,kind,name,sourceName,missing}) => ({id,kind,name,sourceName,missing}));
  function sameDocumentMetadata(documents, previous) {
    return previous?.length === documents.length && documents.every((d,i) => {
      const p = previous[i];
      return d.id === p.id && d.kind === p.kind && d.name === p.name && d.sourceName === p.sourceName && d.missing === p.missing;
    });
  }
  // Older Altium imports retained the off-sheet marker as artwork on a net label.
  const isOffsheet = i => i.kind === "offsheet" || i.kind === "netlabel" && i.schPaint?.offSheet === true;
  const offsheetAngle = i => (i.angle || 0) - (i.schPaint?.offSheet ? (i.schPaint.direction || 0) * 90 : 0);
  function offsheetIO(value) {
    switch (typeof value === "string" ? value.trim().toLowerCase() : "") {
      case "input": case "in": return "input";
      case "output": case "out": return "output";
      case "bidirectional": case "bidi": case "i/o": case "io": return "bidirectional";
      default: return "unspecified";
    }
  }
  function pristineImportPlaceholder(d){
    const mark=d.importPlaceholder;
    if(!mark||d.sourceName||d.items.length||d.outline.length||d.notes.length)return false;
    if(d.name!==mark.name||d.grid!==mark.grid)return false;
    const known=new Set(["id","kind","name","grid","items","outline","notes","importPlaceholder"]);
    return Object.keys(d).every(k=>known.has(k));
  }
  // Explicit selectors only. IDs are project-wide, so a wrong-kind ID can never become a name.
  // Callers own their diagnostics for missing documents. An omitted board is boardSelection's.
  function findDocument(project, ref, kind) {
    // An object holds a particular open document. A copy can have the same ID.
    if (ref && typeof ref === "object") return (!kind || ref.kind === kind) && project.documents.includes(ref) ? ref : null;
    if (typeof ref !== "string" || !ref) return null;
    const docs = project.documents, byId = docs.find(d => d.id === ref);
    if (byId) return !kind || byId.kind === kind ? byId : null;
    const key = ref.toLowerCase();
    const matches = docs.filter(d => (!kind || d.kind === kind) && d.name?.toLowerCase() === key);
    if (matches.length < 2) return matches[0] || null;
    const exact = matches.filter(d => d.name === ref);
    if (exact.length === 1) return exact[0];
    throw Error("Ambiguous document name " + ref + ". Use a document ID.");
  }
  // Stored board and panel links are IDs. Only an explicit panel selector can match a name.
  // Panel layout owns cell membership and order. This model only needs its
  // distinct active documents, without loading a layout engine at startup.
  // With no board named, every consumer uses the first board, or the panel's first source:
  // a default that does not move when parts are added to another board.
  function boardSelection(project, {board: boardId = null, panel: panelId = null}, panelSources, options) {
    const panelRef = options?.panel;
    if (!Array.isArray(project?.documents)) throw Error("Open a project first.");
    const boards = project.documents.filter(d => d.kind === "pcb");
    const panel = panelRef != null ? findDocument(project, panelRef, "panel") :
      panelId != null ? project.documents.find(d => d.kind === "panel" && d.id === panelId) : null;
    if (!panel && (panelRef ?? panelId) != null) throw Error("The project has no panel " + (panelRef ?? panelId) + ".");
    if (panel && !panelSources) throw Error("Load the panel engine to resolve the boards in " + panel.name + ".");
    const sources = panel && panelSources(project, panel);
    if (sources && !sources.length) throw Error("The panel has no boards.");
    const board = boardId ? boards.find(d => d.id === boardId) : (sources || boards)[0];
    if (boardId && !board) throw Error("The board " + boardId + " is not in the project.");
    if (panel && !sources.includes(board)) throw Error("The panel " + panel.name + " does not include board " + board.name + ".");
    const sourceBoards = sources || (board ? [board] : []);
    for (const doc of sourceBoards) if (!Array.isArray(doc.items)) throw Error("Board " + doc.name + " is not loaded.");
    return {board, boards, panel, sourceBoards};
  }
  // The board a tool computes, edits or outputs against: the board the user is on (a document or its ID),
  // else boardSelection's default. null when no project is open or it has no board.
  function currentBoard(project, active) {
    const doc = active && typeof active === "object" ? active : project?.documents?.find(d => d.id === active);
    if (doc?.kind === "pcb") return doc;
    return Array.isArray(project?.documents) ? boardSelection(project, {}).board || null : null;
  }
  // The document to show, for example when a project opens: the active one, else an imported or populated one.
  // A tool that computes or outputs against a board uses currentBoard.
  function preferredDocument(project,kind,activeId){
    const choices=project.documents.filter(d=>d.kind===kind);
    const active=choices.find(d=>d.id===activeId);
    if(active&&!pristineImportPlaceholder(active))return active;
    return choices.find(d=>d.sourceName)||choices.find(d=>d.items.length||d.outline.length)||
      choices.find(d=>!pristineImportPlaceholder(d))||active||choices[0]||null;
  }
  // One placed component on doc, given by ID or by designator (case-insensitive; an ID wins). A miss or a
  // designator several components share throws, naming what was looked for, where, and the candidates
  // (and arg, the argument that named it, when given).
  function findPart(doc, key, arg) {
    const up = s => String(s ?? "").trim().toUpperCase(), parts = doc.items.filter(i => i.kind === "part");
    const byId = parts.filter(i => i.id === key), list = byId.length ? byId : parts.filter(i => up(i.ref) === up(key));
    if (!list.length) throw new Error((arg ? arg + ": " : "") + "No component " + key + " is on " + doc.name + " (by ID or designator). List the components to see their IDs and designators.");
    if (list.length > 1) throw new Error((arg ? arg + ": " : "") + "Several components on " + doc.name + " are called " + key + ": " +
      list.slice(0, 20).map(i => (i.ref || "?") + " (ID " + i.id + ")").join(", ") + (list.length > 20 ? ", …" : "") + ". Use one ID.");
    return list[0];
  }
  // The schematic sheets a board implements. A board's stored scope (board.sync.scope, the sheet IDs Update
  // PCB stores in WaffleECO.execute) names them, each with the sheets below it (WaffleHierarchy.subtree). A
  // board with no stored scope implements every sheet that no other board's stored scope claims: with no
  // scopes anywhere that is every sheet, as before scopes were stored. IDs of deleted sheets are ignored, and
  // a scope left with none is no scope. Altium gives each board of a multi-board design its own PCB project,
  // compiled, checked and updated alone; a stored scope is that.
  //   boardScope(project, board)         -> "*" (no stored scope) | [sheet IDs]
  //   boardSheets(project, board)        -> Set of the sheet IDs the board implements
  //   scopeSheets(project, scope, board) -> the same for a scope the board would have ("*" or sheet IDs)
  // The IDs of the given sheets and every schematic sheet reachable below them through sheet symbols.
  function sheetSubtree(project, ids) {
    const byId = new Map(), out = new Set();
    for (const d of project.documents || []) if (d.kind === "schematic") byId.set(d.id, d);
    for (const id of ids || []) if (byId.has(id)) out.add(id);
    const queue = [...out];
    for (let k = 0; k < queue.length; k++) {
      const doc = byId.get(queue[k]);
      for (const item of doc.items || []) {
        if (item.kind !== "sheetsymbol" || !item.sheet || !byId.has(item.sheet) || out.has(item.sheet)) continue;
        out.add(item.sheet);
        queue.push(item.sheet);
      }
    }
    return out;
  }
  function boardScope(project, board) {
    const ids = board?.sync?.scope, live = Array.isArray(ids) ? ids.filter(id => project.documents.some(d => d.kind === "schematic" && d.id === id)) : [];
    return live.length ? live : "*";
  }
  function scopeSheets(project, scope, board) {
    if (scope !== "*") return sheetSubtree(project, scope);
    const claimed = new Set();
    for (const other of project.documents) {
      if (other.kind !== "pcb" || other === board || other.id === board?.id) continue;
      const ids = boardScope(project, other);
      if (ids !== "*") for (const id of sheetSubtree(project, ids)) claimed.add(id);
    }
    return new Set(project.documents.filter(d => d.kind === "schematic" && !claimed.has(d.id)).map(d => d.id));
  }
  const boardSheets = (project, board) => scopeSheets(project, boardScope(project, board), board);
  // A component is matched by its link, else its designator: partKeys(items) -> {links, refs} of placed parts;
  // holdsPart(keys, part) for a part {link or links, ref}.
  function partKeys(items) {
    const links = new Set(), refs = new Set();
    for (const i of items) { if (i.link) links.add(i.link); refs.add(String(i.ref ?? "").trim().toUpperCase()); }
    return {links, refs};
  }
  const holdsPart = (keys, part) => (part.links || (part.link ? [part.link] : [])).some(l => keys.links.has(l)) || keys.refs.has(String(part.ref ?? "").trim().toUpperCase());
  // Boards with no stored scope implement the same sheets, the ones no stored scope claims, and share them: a
  // part of those sheets is expected on one of these boards, so a part another populated one holds is not
  // expected on this one. An empty board shares nothing: its first Update PCB brings every part of its sheets.
  //   sharedBoards(project)        -> the populated boards with no stored scope
  //   boardExpects(project, board, scope = its stored scope)
  //                                 -> {sheets: scopeSheets, away: the keys other shared boards hold or null,
  //                                    expects(part): whether the board expects a part of one of its sheets,
  //                                    print: a string that changes when sheets or away do, for caches}
  const boardItems = board => board.items.filter(i => i.kind === "part");
  const sharedBoards = project => project.documents.filter(d => d.kind === "pcb" && boardScope(project, d) === "*" && d.items.some(i => i.kind === "part"));
  function boardExpects(project, board, scope = boardScope(project, board)) {
    const sheets = scopeSheets(project, scope, board), others = scope === "*" && board.items.some(i => i.kind === "part") ? sharedBoards(project).filter(b => b !== board) : [];
    const away = others.length ? partKeys(others.flatMap(boardItems)) : null, own = away && partKeys(boardItems(board));
    const print = JSON.stringify([[...sheets].sort(), away && [[...away.links].sort(), [...away.refs].sort()]]);
    return {sheets, away, print, expects: part => !away || !holdsPart(away, part) || holdsPart(own, part)};
  }
  // What an output or a command for one board is about: the board, the sheets it implements, the drawings
  // that show it or no board at all, and the parts it expects. Without a board it is about the whole project.
  // A finding concerns the boards whose documents it is about. One that is only about sheets no board implements
  // concerns every board: no board's output lists the parts of such a sheet, so only the checks tell of them.
  function coverage(project, board) {
    if (!board) return {board:null, sheets:null, hasDocument:() => true, hasPart:() => true, concerns:() => true};
    const {sheets, expects} = boardExpects(project, board);
    const shows = {pcb:d => d.id === board.id, schematic:d => sheets.has(d.id),
      drawing:d => Host.get("drawing")?.shownWith(project, d, board) !== false};
    const hasDocument = d => shows[d.kind]?.(d) ?? true;
    const implemented = new Set(project.documents.filter(d => d.kind === "pcb").flatMap(b => [...boardSheets(project, b)]));
    const concerns = documents => {
      const owned = documents.filter(d => d && (d.kind !== "schematic" || implemented.has(d.id)));
      return !owned.length || owned.some(hasDocument);
    };
    return {board, sheets, hasPart:expects, hasDocument, concerns};
  }
  function childSheet(project, doc, symbol) {
    return everyDocument(project).find(d => d.kind === "schematic" && d.id === symbol?.sheet && d.id !== doc?.id) || null;
  }
  function project(name, library = []) {
    return {format:"atrium",version:1,formatVersion:"1.5",name,library:clone(library),documents:[sheet("schematic","Schematic"),sheet("pcb","Board layout")],id:id()};
  }
  function footprintsOf(def) {
    if (!def) return [];
    const list = Array.isArray(def.footprints) ? def.footprints.filter(f => f && typeof f === "object") : [];
    if (!list.length) return def.footprint ? [def.footprint] : [];
    if (!def.footprint) return list;
    const activeName = String(def.footprint.name || "").trim().toUpperCase();
    const hasActive = list.some(f => String(f.name || "").trim().toUpperCase() === activeName);
    return hasActive ? list : [def.footprint, ...list];
  }
  function resolveFootprint(def, item) {
    if (!def) return null;
    const want = typeof item === "string" ? item.trim() : typeof item?.footprintName === "string" ? item.footprintName.trim() : "";
    const list = Array.isArray(def.footprints) ? def.footprints : null;
    if (want) {
      if (def.footprint && String(def.footprint.name || "").trim() === want) return def.footprint;
      if (list?.length) {
        const exact = list.find(f => f && f.name === want);
        if (exact) return exact;
        const u = want.toUpperCase();
        if (def.footprint && String(def.footprint.name || "").trim().toUpperCase() === u) return def.footprint;
        const ci = list.find(f => f && String(f.name || "").trim().toUpperCase() === u);
        if (ci) return ci;
      }
      if (def.footprint && String(def.footprint.name || "").trim().toUpperCase() === want.toUpperCase()) return def.footprint;
    }
    if (def.footprint) return def.footprint;
    if (list?.length) {
      const active = typeof def.activeFootprint === "string" && def.activeFootprint.trim() || typeof def.footprintName === "string" && def.footprintName.trim();
      if (active) {
        const u = active.toUpperCase();
        const hit = list.find(f => f && String(f.name || "").trim().toUpperCase() === u);
        if (hit) return hit;
      }
      return list[0] || null;
    }
    return null;
  }
  const geometries = (def, kind, item) => kind === "pcb" ? resolveFootprint(def, item) : def?.symbol;
  // The footprint a placed part uses: its chosen alternate (part.footprintName) or the definition's default.
  // Every reader of a placed part's footprint asks this. defs: a Map or an id-keyed object. doc: the board,
  // optional; it gives the inner layer count and the version that keys the legacy-mirror cache.
  // A mirror definition derived by an older release (a legacy mirrorSig) kept its pad stacks and polygons
  // unmirrored and its slot angles unturned. While it is still exactly that derivation of its source, its
  // default footprint is read with those pads corrected; a source edit or local override stays as stored.
  const LEGACY_MIRROR = /^(p2:)?[0-9a-f]{8}(?:\/i(\d+))?$/;
  const mirrorReads = new WeakMap();
  const padArtwork = p => p.poly || p.padStack;
  const definitionOf = (defs, id) => typeof defs?.get === "function" ? defs.get(id) : defs?.[id];
  function placedFootprint(defs, part, doc) {
    const def = definitionOf(defs, part?.def), fp = resolveFootprint(def, part);
    return fp && fp === def.footprint && def.mirrorOf ? mirrorFootprint(defs, def, doc) : fp;
  }
  // The definition with the placed footprint in it, for helpers that take a whole definition. One object per
  // footprint, so readers that key caches on the definition keep their entries.
  const placedDefs = new WeakMap();
  function placedDefinition(defs, part, doc) {
    const def = definitionOf(defs, part?.def);
    const fp = def && placedFootprint(defs, part, doc);
    if (!fp || fp === def.footprint) return def;
    let hit = placedDefs.get(fp);
    if (hit?.def !== def) placedDefs.set(fp, hit = {def, value: {...def, footprint: fp}});
    return hit.value;
  }
  // The source a legacy mirror needs before its first read, when its footprint carries pads to correct.
  function retainedMirrorSource(def) {
    const legacy = def?.mirrorOf && LEGACY_MIRROR.exec(def.mirrorSig || "");
    return legacy && def.footprint?.pads?.some(p => pcbMirror.rotatedSlot(p) || !legacy[1] && padArtwork(p)) ? def.mirrorOf : null;
  }
  function sameGeometry(a, b, depth = 0) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b) || depth > 64) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameGeometry(a[k], b[k], depth + 1));
  }
  function definitionArtwork(def) {
    const {id, mirrorOf, mirrorSig, modelTurned, turnedOver, ...value} = definitionGeometry(def);
    return value;
  }
  // A native reopen can change field order and terminal row IDs. Prove the retained definition is exactly
  // the old derivation before projecting a correction.
  function mirrorFootprint(defs, def, doc) {
    const legacy = LEGACY_MIRROR.exec(def.mirrorSig || ""), source = legacy && definitionOf(defs, def.mirrorOf);
    if (!source?.footprint || source.stub || source.mirrorOf) return def.footprint;
    const innerBefore = +legacy[2] || 0;
    const inner = Array.isArray(doc?.stackup?.layers) ? doc.stackup.layers.filter(l => /^Inner \d+$/.test(l?.key)).length : innerBefore;
    // One read per definition, inner-layer count and mirror inputs, with or without an undo store (workers have
    // none), so the same inputs give the same object everywhere. An edit in place moves the board's library
    // version where one is known; without one, the two definitions' content is compared with the read's.
    // A changed read that gives the same correction keeps the earlier object.
    const version = doc && globalThis.WaffleJournal?.documentVersions?.(doc)?.library;
    const content = version == null ? JSON.stringify([def, source]) : undefined;
    let reads = mirrorReads.get(def);
    if (!reads) mirrorReads.set(def, reads = new Map());
    const prior = reads.get(inner);
    const same = prior?.source === source && prior.sourceFootprint === source.footprint && prior.sig === def.mirrorSig &&
      prior.stored === def.footprint;
    if (same && prior.version === version && prior.content === content) return prior.value;
    const pads = def.footprint.pads || [];
    const fixArtwork = !legacy[1] && pads.some(padArtwork) &&
      (inner || !pads.some(p => Object.keys(p.padStack || {}).some(k => /^Inner \d+$/.test(k))));
    let value = def.footprint;
    if (fixArtwork || pads.some(pcbMirror.rotatedSlot)) {
      const authored = definitionArtwork(source);
      const derived = pcbMirror.footprint(authored.footprint, innerBefore, true);
      if (legacy[1]) derived.pads = derived.pads.map(p => pcbMirror.padArtwork(p, innerBefore));
      if (sameGeometry({...authored, footprint: derived}, definitionArtwork(def))) {
        const corrected = pads.map(p => {
          const q = fixArtwork ? pcbMirror.padArtwork(p, inner) : p;
          return pcbMirror.rotatedSlot(q) ? {...q, slotAngle: -q.slotAngle} : q;
        });
        if (!sameGeometry(pads, corrected)) value = {...def.footprint, pads: corrected};
      }
    }
    if (same && value !== def.footprint && sameGeometry(prior.value, value)) value = prior.value;
    reads.set(inner, {source, sourceFootprint: source.footprint, sig: def.mirrorSig, version, content, stored: def.footprint, value});
    return value;
  }
  // Multi-gate symbols (symbol.parts > 1) and alternate display modes (symbol.displayModes /
  // symbol.alternate): a placed part shows gate item.part (default 1) in display mode
  // item.displayMode (or item.alt ? 1 : 0). Pins and shapes without a part (or part 0) belong to
  // every gate; displayMode (or alt true/false) keeps a pin/shape to one view (null = all modes).
  function displayModesOf(sym) {
    if (Array.isArray(sym?.displayModes) && sym.displayModes.length) return sym.displayModes;
    return sym?.alternate ? ["Normal", "De Morgan"] : ["Normal"];
  }
  function itemDisplayMode(x) {
    if (Number.isInteger(x?.displayMode) && x.displayMode >= 0) return x.displayMode;
    return x?.alt === true ? 1 : x?.alt === false ? 0 : null;
  }
  function partDisplayMode(item) {
    if (Number.isInteger(item?.displayMode) && item.displayMode >= 0) return item.displayMode;
    return item?.alt ? 1 : 0;
  }
  // Gate views per symbol, kept while the change journal holds a project and nothing is unrecorded:
  // every definition edit then moves libraryVersion, which clears them. Hosts without the editor's
  // journal install one (the design and live-pour workers, MCP's headless.js); with none nothing is kept.
  let gateViews = new WeakMap(), gateVersion;
  function gate(g, item, count) {
    const parts = (typeof count === "number" ? (Number.isInteger(count) && count > 1 ? count : 0) : count ? (unitCount(count) || 0) : 0) || (Number.isInteger(g?.parts) && g.parts > 1 ? g.parts : 0);
    if (!g || !(parts > 1 || g.alternate || (Array.isArray(g.displayModes) && g.displayModes.length > 1))) return g;
    const store = globalThis.WaffleJournal, version = store?.libraryVersion?.();
    if (version !== gateVersion) { gateVersion = version; gateViews = new WeakMap(); }
    const part = unitOf(item) || 1, mode = partDisplayMode(item), key = parts + ":" + part + ":" + mode;
    let views = store?.root?.() && !store.unrecorded?.() ? gateViews.get(g) : new Map();
    if (!views) gateViews.set(g, views = new Map());
    let v = views.get(key);
    if (!v) {
      const inGate = x => !(parts > 1) || !(x.part > 0) || x.part === part;
      const inView = x => { const m = itemDisplayMode(x); return m == null || m === mode; };
      v = {...g, pins:(g.pins || []).filter(p => inGate(p) && inView(p)), shapes:(g.shapes || []).filter(s => inGate(s) && inView(s))};
      views.set(key, v);
    }
    return v;
  }
  function unitOf(item) {
    if (Number.isInteger(item?.unit) && item.unit > 0) return item.unit;
    if (Number.isInteger(item?.part) && item.part > 0) return item.part;
    return null;
  }
  function unitCount(def) {
    const d = Number.isInteger(def?.unitCount) && def.unitCount > 0 ? def.unitCount : 0;
    const s = Number.isInteger(def?.symbol?.parts) && def.symbol.parts > 1 ? def.symbol.parts : 0;
    const n = Math.max(d, s);
    return n > 0 ? n : null;
  }
  // Hidden power pins (electrical === 7 / Power, not power_out, not noConnect) connect
  // implicitly to pin.connectTo || pin.net || pin.name when not explicitly wired;
  // an explicit pin.connectTo connects any hidden non-NC pin to that net.
  function implicitPowerNet(pin) {
    if (!pin || pin.hidden !== true || pin.noConnect) return "";
    const explicit = String(pin.connectTo ?? "").trim();
    if (explicit && explicit !== "~") return explicit;
    const e = pin.electrical;
    if (!(e === 7 || typeof e === "string" && e.trim().toLowerCase() === "power" || pin.kicadElectrical === "power_in") || pin.kicadElectrical === "power_out") return "";
    const name = String(pin.net ?? pin.name ?? "").trim();
    return name && name !== "~" ? name : "";
  }
  // Multi-part designator sharing check: distinct gates of one multi-part definition may share a ref.
  function canShareDesignator(doc, item, nextRef, defs) {
    const key = String(nextRef ?? "").trim().toUpperCase();
    const others = (doc?.items || []).filter(i => i !== item && i.kind === "part" && String(i.ref ?? "").trim().toUpperCase() === key);
    if (!others.length) return {ok: true, link: null};
    const myUnit = unitOf(item) || 1;
    if ((unitCount(defs?.get?.(item.def)) || 1) < 2 || others.some(o => o.def !== item.def || (unitOf(o) || 1) === myUnit)) return {ok: false, link: null};
    return {ok: true, link: others.find(o => o.link)?.link || null};
  }
  function designatorPrefix(ref, def, suffix = "") {
    let r = String(ref ?? "").trim();
    if (suffix && r.toUpperCase().endsWith(suffix.toUpperCase())) r = r.slice(0, r.length - suffix.length);
    const lead = r.match(/^[^\d?]+/)?.[0]?.trim();
    return lead || String(def?.prefix || "").replace(/[\d?]/g, "").trim() || "U";
  }
  // The designator shown on a gate of a multi-gate part: U1A, U1B, ... (the stored ref stays U1).
  function gateLabel(item, def) {
    const sourceUnit = item?.schPaint?.designatorUnit;
    if (!((unitCount(def) || 1) > 1 || Number.isInteger(sourceUnit) && sourceUnit > 0) || !item?.ref || String(item.ref).includes("?")) return item;
    const u = unitOf(item) || sourceUnit || 1;
    return {...item, ref: item.ref + (u <= 26 ? String.fromCharCode(64 + u) : "#" + u)};
  }
  function parseGateRef(raw, count) {
    const s = String(raw ?? "").trim(), n = typeof count === "number" ? count : (unitCount(count) || 1);
    if (n > 1) {
      const m = /^(.*\d)([A-Za-z])$/.exec(s);
      if (m) {
        const letter = m[2].toUpperCase(), u = letter.charCodeAt(0) - 64;
        return {ref:m[1], unit:u, explicit:true, letter, outOfRange:u < 1 || u > n};
      }
    }
    return {ref:s, unit:n > 1 ? 1 : null, explicit:false, letter:"", outOfRange:false};
  }
  function pinMapFor(def, item) {
    const fp = item !== undefined ? resolveFootprint(def, item) : def?.footprint;
    if (fp && fp.pinMap && typeof fp.pinMap === "object") return fp.pinMap;
    return (!fp || fp === def?.footprint) && def?.pinMap && typeof def.pinMap === "object" ? def.pinMap : null;
  }
  function padsForPin(def, pinNum, item) {
    const k = String(pinNum ?? "");
    if (!k) return [];
    const map = pinMapFor(def, item);
    if (!map || !Object.hasOwn(map, k)) return [k];
    const mapped = map[k];
    if (Array.isArray(mapped)) return mapped.map(x => String(x ?? "")).filter(Boolean);
    return mapped != null && mapped !== "" ? [String(mapped)] : [];
  }
  function pinForPad(def, padNum, item) {
    const p = String(padNum ?? "");
    if (!p) return null;
    const map = pinMapFor(def, item);
    if (map) {
      for (const pin of Object.keys(map)) {
        if (padsForPin(def, pin, item).includes(p)) return pin;
      }
      if (Object.hasOwn(map, p)) return null;
    }
    const pins = def?.symbol?.pins;
    if (Array.isArray(pins) && !pins.some(q => String(q?.number ?? "") === p)) return null;
    return p;
  }
  // Part text: library text (symbol or footprint) that names a field of the placed part. It is kept
  // as the source spells it and resolved where it is drawn, measured and hit, so an edit to the part
  // shows at once. The spellings:
  //   .Designator  .Comment                     Altium library special strings
  //   =Name  ="Two words"  ='Two words'          Altium parameter references (whole text)
  //   ={Name}                                   EasyEDA Pro attribute references (whole text)
  //   >NAME  >VALUE  >ATTR                      Eagle attribute texts (whole text)
  //   ${REFERENCE}  ${VALUE}  ${Field}           KiCad text variables, also inside a sentence
  // A name resolves from the placed part, then its library part (case and spacing compared as
  // partParameters compares them). Designator and Reference (Eagle NAME and PART) are the designator,
  // Comment and Value the part's value. A name that resolves to nothing stays as written.
  const WHOLE_REFERENCE = /^(?:\.(designator|comment)|=\s*(?:"([^"]+)"|'([^']+)'|\{([^{}]+)\}|([^\s"'{}=]+))|>([A-Za-z_][\w\-]*))$/i;
  const TEXT_VARIABLE = /\$\{([^{}$]+)\}/g;
  function fieldReference(text) {
    if (typeof text !== "string" || !text) return null;
    const m = WHOLE_REFERENCE.exec(text.trim());
    if (m) {
      const name = (m[1] || m[2] || m[3] || m[4] || m[5] || m[6]).trim();
      return name ? {name, whole: true, eagle: !!m[6]} : null;
    }
    return /\$\{[^{}$]+\}/.test(text) ? {whole: false} : null;
  }
  function fieldValue(name, item, def, eagle = false) {
    const key = paramKey(name);
    if (!key) return null;
    if (key === "DESIGNATOR" || key === "REFERENCE" || eagle && (key === "NAME" || key === "PART")) return item?.ref ? String(item.ref) : null;
    if (key === "COMMENT" || key === "VALUE") {
      const v = item?.value ?? def?.value;
      if (v != null && v !== "") return String(v);
    }
    const v = parameters(item, def)[key];
    return v != null && v !== "" ? v : null;
  }
  // The text a part shows for library text: partText("=\"Capacitance\"", part, def) is "22µF".
  function partText(text, item, def) {
    const reference = fieldReference(text);
    if (!reference) return text;
    if (reference.whole) return fieldValue(reference.name, item, def, reference.eagle) ?? text;
    return text.replace(TEXT_VARIABLE, (token, name) => fieldValue(name.trim(), item, def) ?? token);
  }
  // A library text shape as the placed part shows it (the shape itself when nothing changes).
  function special(s, item, def) {
    if (s?.kind !== "text" || typeof s.text !== "string") return s;
    const text = partText(s.text, item, def);
    return text === s.text ? s : {...s, text};
  }
  // A board string can contain project parameters, including tokens inside a sentence.
  function projectText(project, text) {
    const parameters=project?.parameters;
    if(typeof text!=="string"||!text.includes(".")||!parameters||typeof parameters!=="object")return text;
    const entries=Array.isArray(parameters)?parameters.filter(p=>p&&typeof p.name==="string").map(p=>[p.name,p.value??""]):Object.entries(parameters);
    const values=new Map(entries.filter(([,value])=>value!=null).map(([name,value])=>[name.toLowerCase(),String(value)]));
    return text.replace(/(^|[\s'"(\[{,;:=])\.([A-Za-z_][A-Za-z0-9_]*)/g,(token,lead,name)=>values.has(name.toLowerCase())?lead+values.get(name.toLowerCase()):token);
  }
  // Use the owned native ID when available. Guard a legacy slot against reuse by a changed footprint.
  function footprintPadKeys(def, pad, index, count) {
    const nm = value => value == null ? null : Math.round(value * 1e6);
    const stack = pad.padStack && Object.keys(pad.padStack).sort().map(layer => {
      const land = pad.padStack[layer];
      return [layer, nm(land?.w), nm(land?.h), land?.holeOnly || false];
    });
    const fallback = "pad:" + JSON.stringify([def, index, count, pad.id, String(pad.number ?? ""), pad.layer || "Multi",
      nm(pad.x), nm(pad.y), nm(pad.drill), nm(pad.w), nm(pad.h), nm(pad.slotLength), pad.slotAngle || 0, pad.stackMode, stack]);
    return typeof pad.nativeId === "string" && pad.nativeId && (!pad.nativeIdOwner || pad.nativeIdOwner === def)
      ? {padKey: "pad:" + JSON.stringify([def, pad.nativeId]), padFallback: fallback} : {padKey: fallback};
  }
  // Where copper or overlay of a footprint is in it: a pad's number and its place, which stay as the part moves, turns or
  // goes to the other side (where its footprint is the mirrored one). "" for an object of its own. feature: {parent, item};
  // {art, of} for overlay and text, whose part rule scopes do not read: the shape, or {number} for a label of the part.
  function inFootprint({parent, item, art, of = parent}) {
    const i = art || parent && item, sign = of?.layer === "Bottom" ? -1 : 1, um = v => (Math.round(v * 1e3) / 1e3 + 0).toFixed(3);
    return i ? (i.number ?? "") + "@" + (i.points?.length ? [i.points[0], i.points.at(-1)] : [[i.x || 0, i.y || 0]]).map(([x, y]) => um(sign * x) + "," + um(y)).join(",") : "";
  }
  // The objects a finding is about, and within: where in their footprints, as all the pads of a part have its one id, and
  // what of them (part), where one pair can have a finding for each.
  function about(a, b, part = "") {
    const p = inFootprint(a), q = b ? inFootprint(b) : "", v = {id: a.id ?? null};
    if (b) v.otherId = b.id ?? null;
    if (p || q || part) v.within = (!b ? p : (a.id === b.id ? p <= q : a.id < b.id) ? p + "|" + q : q + "|" + p) + (part && "|" + part);
    return v;
  }
  // The objects and pads a finding is about, in any order, and poured copper without a polygon (copper: drc-pours.js): the
  // same finding in two checks of a board has the same.
  const aboutKey = v => [v.id, v.otherId, v.copper].filter(Boolean).sort().join("|") + (v.within ? "|in:" + v.within : "");
  function terminalGeometry(terminal) {
    if (!terminal || !Object.hasOwn(terminal, "nativeId")) return terminal;
    const {nativeId, nativeIdOwner, ...geometry} = terminal;
    return geometry;
  }
  function definitionGeometry(definition) {
    if (definition?.layerSpellings) { const {layerSpellings, ...rest} = definition; definition = rest; }
    const symbol = definition?.symbol, footprint = definition?.footprint, footprints = definition?.footprints;
    const pins = symbol?.pins, pads = footprint?.pads;
    const hasIdentity = terminal => terminal && Object.hasOwn(terminal, "nativeId");
    const symbolChanged = pins?.some(hasIdentity), footprintChanged = pads?.some(hasIdentity);
    const footprintsChanged = Array.isArray(footprints) && footprints.some(fp => fp?.pads?.some(hasIdentity));
    if (!symbolChanged && !footprintChanged && !footprintsChanged) return definition;
    return {...definition,
      ...(symbolChanged && {symbol:{...symbol, pins:pins.map(terminalGeometry)}}),
      ...(footprintChanged && {footprint:{...footprint, pads:pads.map(terminalGeometry)}}),
      ...(footprintsChanged && {footprints:footprints.map(fp => fp?.pads?.some(hasIdentity) ? {...fp, pads:fp.pads.map(terminalGeometry)} : fp)})};
  }
  const pcbMirror = (() => {
    const opposite={Top:"Bottom",Bottom:"Top",Silk:"Bottom silk","Bottom silk":"Silk","Top mask":"Bottom mask","Bottom mask":"Top mask",
      "Top paste":"Bottom paste","Bottom paste":"Top paste",
      "Top coverlay":"Bottom coverlay","Bottom coverlay":"Top coverlay","Top stiffener":"Bottom stiffener","Bottom stiffener":"Top stiffener"};
    const angle=a=>((Math.round((a||0)*1e6)/1e6)%360+360)%360 || 0;
    const reflect=p=>[-p[0],p[1]];
    function layer(name,inner=0){
      if(name==null)return name;
      if(Object.hasOwn(opposite,name))return opposite[name];
      const match=/^Inner (\d+)$/.exec(name);
      return match && inner>0 && +match[1]<=inner ? "Inner "+(inner+1-+match[1]) : name;
    }
    const keep=name=>name;
    // Whether a text's lettering is drawn mirrored: its own choice, else as its side reads.
    const lettering=(item,layer=item.layer)=>typeof item.mirrored==="boolean"?item.mirrored:/^Bottom/.test(layer||"");
    // A part's text on the other side: the designator and value offsets and its source label rows.
    const labelRows=(rows,inner)=>rows.map(a=>({...a,at:reflect(a.at),angle:angle(-a.angle),layer:layer(a.layer,inner),mirrored:!a.mirrored}));
    function partText(part,inner=0){
      for(const k of ["refAt","valueAt"])if(Array.isArray(part[k]))part[k]=reflect(part[k]);
      if(Number.isFinite(part.designator?.x))part.designator={...part.designator,x:-part.designator.x,angle:angle(-(part.designator.angle||0))};
      for(const k of ["boardLabels","hiddenBoardLabels"])if(Array.isArray(part[k]))part[k]=labelRows(part[k],inner);
    }
    function padArtwork(p,inner,side=layer){
      const out={...p};
      if(Array.isArray(p.poly))out.poly=p.poly.map(reflect);
      if(Array.isArray(p.pasteApertures))out.pasteApertures=p.pasteApertures.map(q=>Number.isFinite(q?.x)?{...q,x:-q.x}:q);
      if(p.padStack)out.padStack=Object.fromEntries(Object.entries(p.padStack).map(([k,row])=>[side(k,inner),row?{
        ...row,...(Number.isFinite(row.x)&&{x:-row.x}),...(Number.isFinite(row.angle)&&{angle:angle(-row.angle)}),
        ...(Array.isArray(row.poly)&&{poly:row.poly.map(reflect)})
      }:row]));
      return out;
    }
    const rotatedSlot=p=>p.slotLength>p.drill && Number.isFinite(p.slotAngle) && p.slotAngle!==0;
    function pad(p,inner=0,legacy=false,side=layer){
      const out={...p,x:-(p.x||0),angle:angle(-(p.angle||0))};
      if(!legacy && rotatedSlot(p))out.slotAngle=-p.slotAngle;
      if(legacy){for(const k of ["layer","fromLayer","toLayer"])if(p[k]!=null)out[k]=side(p[k],inner);return out;}
      if(p.layer!=null)out.layer=side(p.layer,inner);
      if(side!==keep)otherSide(p,out,inner);
      return padArtwork(out,inner,side);
    }
    // What a pad or via says about one side of the board. A span keeps its order down the stack: Top to Inner 1
    // becomes Inner 2 to Bottom, and a through via stays Top to Bottom.
    function otherSide(p,out,inner){
      if(p.fromLayer!=null||p.toLayer!=null){
        delete out.fromLayer;delete out.toLayer;
        if(p.toLayer!=null)out.fromLayer=layer(p.toLayer,inner);
        if(p.fromLayer!=null)out.toLayer=layer(p.fromLayer,inner);
      }
      if(p.backdrill){
        const packed=packBackdrill(backdrillsOf(p).map(b=>({...b,side:b.side==="top"?"bottom":"top",toLayer:layer(b.toLayer,inner)})));
        if(packed)out.backdrill=packed;else delete out.backdrill;
      }
      if(p.tent)out.tent={...("bottom" in p.tent&&{top:p.tent.bottom}),...("top" in p.tent&&{bottom:p.tent.top})};
      if(p.ipcSides==="top"||p.ipcSides==="bottom")out.ipcSides=p.ipcSides==="top"?"bottom":"top";
      for(const k of ["fabTestpoint","assyTestpoint"])if(p[k])out[k]=layer(p[k]);
    }
    const namesSide=p=>!!(p.tent||p.ipcSides||p.backdrill||p.fabTestpoint||p.assyTestpoint||p.fromLayer||p.toLayer);
    // The exact curved outline (regionShape) reflects with its polygon: arcs turn to 180 - angle and
    // reverse sense. Its signature follows the reflected polygon only when it matched the original,
    // so a stale outline stays stale. Without the board-shape module the extents check decides.
    const contour=c=>c.map(g=>g.kind==="arc"?transformArc(g,reflect,0,true):{kind:"line",a:reflect(g.a),b:reflect(g.b)});
    function region(r,before,after){
      const S=regionShapeProvider,{sig,cutoutRegions,...rest}=r;
      const out={...rest,contour:contour(r.contour||[]),cutouts:(r.cutouts||[]).map(contour)};
      if(sig!=null && S)out.sig=sig===S.signature(before)?S.signature(after):sig;
      return cutoutRegions&&S?S.mapCutoutRegions(r,out,contour):out;
    }
    // side===keep is a part's own mirror flag, which keeps lettering readable: the board moves only the
    // anchor (pcb-appearance.js placeText). Flipping to the other side mirrors the lettering too.
    // legacy reproduces the earlier derivation, which left the curved outline as it was.
    function shape(s,inner=0,side=layer,legacy=false){
      const out={...s};
      if(s.layer!=null)out.layer=side(s.layer,inner);
      if(Array.isArray(s.points)){
        out.points=s.points.map(reflect);
        if(s.arc?.kind==="arc")out.arc=transformArc(s.arc,reflect,0,true);
        if(!legacy&&s.regionShape&&typeof s.regionShape==="object")out.regionShape=region(s.regionShape,s.points,out.points);
        if(!legacy&&s.dimension&&typeof s.dimension==="object"&&(s.dimension.type==="aligned"||(s.dimension.type==="linear"&&s.dimension.dir==="v")))
          out.dimension={...s.dimension,offset:-(s.dimension.offset||0)};
      }
      if(s.x!=null)out.x=-s.x;
      if(s.kind==="text"&&side!==keep){
        out.angle=angle(-(s.angle||0));
        if(typeof s.mirrored==="boolean")out.mirrored=!s.mirrored;
      }
      return out;
    }
    function footprint(fp,inner=0,legacy=false,side=layer){
      return fp && {...clone(fp),pads:(fp.pads||[]).map(p=>pad(p,inner,legacy,side)),shapes:(fp.shapes||[]).map(s=>shape(s,inner,side,legacy))};
    }
    // A 3D body says which side of the board its part was on when it was drawn (ownerSide). A flip leaves the body as it
    // is: its readers ask for it as the part now stands, and a part on the other side has it turned over with its pads.
    const bodyFlipped=(part,b)=>(part?.layer==="Bottom"?"Bottom":"Top")!==(b.ownerSide||"Top");
    const body=b=>({...b,side:b.side==="Bottom"?"Top":"Bottom",ownerSide:b.ownerSide==="Bottom"?"Top":"Bottom",
      ...(b.rings&&{rings:b.rings.map(r=>r.map(reflect))}),...(b.contour&&{contour:contour(b.contour)}),
      at:reflect(b.at||[0,0]),angle:angle(180-(b.angle||0))});
    const bodyOn=(part,b)=>bodyFlipped(part,b)?body(b):b;
    // ---- A part's attached model (model3d; more: the others of its footprint, part-body.js modelsOf), from its definition or its own ----
    // Turned over, a part takes the model along about X, as in KiCad, or about Y (flip "y"). A definition made for the
    // other side has its pads reflected, which is as turned over about Y, so a model that goes about X then needs half a
    // turn to stay over them. Nobody stores that turn on the definition: modelOn adds it when the model is read.
    // A pose placed on the part is where the model stands, whatever the definition: a flip turns it along (board-edit.js).
    const halfTurn=m=>m.flip==="y"?m:turnedPose(m);
    const turnedPose=m=>{
      const [x=0,y=0,z=0]=m.offset||[],[a=0,b=0,c=0]=m.rotation||[];
      return {...m,offset:[0-x,0-y,z],rotation:[a,b,c>0?c-180:c+180],...(m.more&&{more:m.more.map(turnedPose)})};
    };
    // A definition is for the other side when it is an odd number of mirrors away from one that was drawn. Without
    // the one it was made from (a paste from another project), it says so itself (modelTurned).
    const madeOver=(def,defs,depth=0)=>{
      if(!def?.mirrorOf||depth>8)return false;
      const from=definitionOf(defs,def.mirrorOf);
      return from?!madeOver(from,defs,depth+1):def.modelTurned!==false;
    };
    // Waffle up to 0.8.7 left out the half turn, and made definitions without modelTurned. A model with a pose of its own
    // in one of those may have been turned by hand to make up for it: it stays as it looked.
    const keepsOldPose=(def,m,defs)=>madeOver(def,defs)&&def.modelTurned==null&&
      (!!m.offset?.[0]||!!m.offset?.[1]||(m.rotation||[]).some(v=>v%360));
    const ownModel=(part,base)=>{
      const own=part?.model3d;
      return !!own&&(!base||!!(own.stepText||own.zlib||own.sha256||own.model)||!!own.file&&
        (/^\$\{KICAD[0-9]*_3DMODEL_DIR\}/i.test(own.file)||!base.model&&!base.stepText&&!base.zlib&&!base.sha256));
    };
    // The object that holds the model's file: the part's own, or base, its footprint's.
    const modelHolder=(part,base)=>ownModel(part,base)?part.model3d:base||null;
    // Whether two models name nothing that differs: the file is the same one.
    const sameModel=(own,base)=>!["file","link","stepText","zlib","sha256","model"].some(k=>own[k]&&base[k]&&!sameGeometry(own[k],base[k]));
    // Whether the part's model was placed by hand. A standoff stores the whole pose with only the height changed, which
    // places nothing; it may hold the text of a model the definition only refers to. A placed pose that comes to equal the definition's says so itself (placed: a flip, Snap face).
    function modelPlaced(part,base){
      const own=part?.model3d;
      if(!own)return false;
      return !base||own.placed===true||!sameModel(own,base)||poseDiffers(own,base)&&!holdsTurn(own,base);
    }
    const poseDiffers=(own,base)=>{
      const differs=(key,k,turn)=>!!own[key]&&Math.round(((own[key][k]||0)-(base[key]?.[k]||0))*1e6)%turn!==0;
      return [0,1].some(k=>differs("offset",k,Infinity))||[0,1,2].some(k=>differs("rotation",k,360e6));
    };
    // A model that is turned when it is read and then stored on the part, by a standoff or a flip, has placed false: the half
    // turn comes from the side, not from a hand, and doesn't stay if a merge brings the part's flip from another branch.
    // The mark counts only with that very pose; any other was placed.
    const holdsTurn=(own,base)=>own?.placed===false&&!!own.offset&&!!own.rotation&&!poseDiffers(own,halfTurn(base));
    const turnedAtRead=(def,m,defs)=>madeOver(def,defs)&&!keepsOldPose(def,m,defs);
    // The model with its pose in the frame of the part as it stands.
    function modelOn(part,def,base,defs){
      const m=ownModel(part,base)?part.model3d:part?.model3d?{...base,...part.model3d}:base||null;
      if(!m||modelPlaced(part,base))return m;
      const plain=holdsTurn(part?.model3d,base)?{...halfTurn(m),placed:undefined}:m;
      return turnedAtRead(def,plain,defs)?{...halfTurn(plain),placed:false}:plain;
    }
    // Cuts a copy of a definition loose from the one it mirrors.
    function standalone(def,defs){
      const turn=m=>m&&turnedAtRead(def,m,defs)?halfTurn(m):m;
      const fp=f=>f?.model3d?{...f,model3d:turn(f.model3d)}:f,{mirrorOf,mirrorSig,modelTurned,turnedOver,...out}=def;
      if(turned(def,defs))out.turnedOver=true;else if(turnedOver!=null)out.turnedOver=false;
      if(out.model3d)out.model3d=turn(out.model3d);
      if(out.footprint)out.footprint=fp(out.footprint);
      if(Array.isArray(out.footprints))out.footprints=out.footprints.map(fp);
      return out;
    }
    // ---- How a part stands: its rotation, as every other program counts it ----
    // The rotation of a part is counter-clockwise, seen from the top, from its footprint as drawn. A footprint on the bottom
    // is drawn turned over in one of two ways, half a turn apart: top to bottom, as Altium, KiCad and EasyEDA Pro have it
    // (and Waffle's importers of them), or left to right, as a flip here, EAGLE and EasyEDA Standard have it. The angle of
    // a part goes with the drawing its definition holds, so it is a rotation only together with that: ask rotation(), and
    // angleAt() for the way back. A definition that is no mirror of another says when it is drawn left to right (turnedOver).
    // These take the part (or its layer) too, as a footprint may also be drawn with its pads on the bottom for the top.
    const facing=def=>{
      const pads=def?.footprint?.pads||[],marks=(pads.some(p=>/^(Top|Bottom)$/.test(p.layer||""))?pads:def?.footprint?.shapes||[]).map(p=>p.layer||"");
      return marks.some(l=>/^Bottom/.test(l))&&!marks.some(l=>/^(Top|Silk)/.test(l))?"Bottom":"Top";
    };
    const sideOf=part=>part?.layer==="Bottom"?"Bottom":"Top";
    // Waffle up to 0.8.9 read the bottom footprints of an EAGLE board without the mark: the part's side tells them, or
    // without one the side they face. (Those of EasyEDA Standard too, but nothing in them tells them from those of Pro.)
    const eagle=def=>def?.category==="Eagle footprints";
    function turnedOn(def,defs,side,depth=0){
      const from=def?.mirrorOf&&depth<=8?definitionOf(defs,def.mirrorOf):null;
      if(from)return !turnedOn(from,defs,side&&opposite[side],depth+1);
      const over=!!def?.mirrorOf&&def.modelTurned!==false; // a mirror whose original is not here
      return !!def&&over!==(def.turnedOver??(eagle(def)&&(side||facing(def))===(over?"Top":"Bottom")));
    }
    const turned=(def,defs,part)=>turnedOn(def,defs,part&&sideOf(part));
    const angleAt=(def,defs,rotation,part)=>angle((turned(def,defs,part)?180:0)-(rotation||0));
    const rotation=(part,defs,def=definitionOf(defs,part.def))=>angleAt(def,defs,part.angle,part);
    // The same drawing half a turn round. Lands, paste windows and slots go with their pad, whose angle turns.
    const spin=p=>[0-p[0],0-p[1]],spun=a=>angle((a||0)+180),HALF={at:spin,vector:spin,turn:180,mirror:false,layer:keep,angle:spun,inner:0};
    const spunContour=c=>c.map(g=>g.kind==="arc"?transformArc(g,spin,180):{kind:"line",a:spin(g.a),b:spin(g.b)});
    const spunBody=body=>({...body,...(body.rings&&{rings:body.rings.map(r=>r.map(spin))}),...(body.contour&&{contour:spunContour(body.contour)}),at:spin(body.at||[0,0]),angle:spun(body.angle)});
    const spunPad=land=>({...land,x:0-(land.x||0),y:0-(land.y||0),angle:spun(land.angle),...(land.padStack&&{padStack:Object.fromEntries(Object.entries(land.padStack).map(([k,face])=>[k,face?{...face,
      ...(Number.isFinite(face.x)&&{x:0-face.x}),...(Number.isFinite(face.y)&&{y:0-face.y}),...(Number.isFinite(face.angle)&&{angle:spun(face.angle)})}:face]))})});
    const spunShape=s=>{const {angle:a,...out}=transformItem(s,HALF);return s.kind==="text"||s.angle!=null?{...out,angle:a}:out;};
    const spins=new WeakMap();
    function halfTurned(fp){
      if(!spins.has(fp))spins.set(fp,{...fp,pads:(fp.pads||[]).map(spunPad),shapes:(fp.shapes||[]).map(spunShape),
        ...(fp.bodies3d&&{bodies3d:fp.bodies3d.map(spunBody)}),...(fp.model3d&&{model3d:turnedPose(fp.model3d)})});
      return spins.get(fp);
    }
    const spunRows=rows=>rows.map(anchor=>({...anchor,at:spin(anchor.at),angle:spun(anchor.angle)}));
    // A part that stands as it did once its footprint is half a turn round. base: the model of its definition.
    function halfTurnedPart(part,base){
      const out={...globalThis.WafflePackedBoard.plain(part),angle:spun(part.angle)};
      for(const k of ["refAt","valueAt"])if(Array.isArray(part[k]))out[k]=spin(part[k]);
      for(const k of ["boardLabels","hiddenBoardLabels"])if(Array.isArray(part[k]))out[k]=spunRows(part[k]);
      if(Number.isFinite(part.designator?.x))out.designator={...part.designator,x:0-part.designator.x,y:0-part.designator.y,angle:spun(part.designator.angle)};
      if(part.bodies3d)out.bodies3d=part.bodies3d.map(spunBody);
      if(modelPlaced(part,base))out.model3d=turnedPose(part.model3d);
      return out;
    }
    // A placed part with its footprint in the drawing a format counts from: turned over left to right (over) or not.
    // {item, footprint, spun}: the part and footprint themselves when they are in that drawing already.
    function framed(part,fp,def,defs,over=false){
      return fp&&turned(def,defs,part)!==over ? {item:halfTurnedPart(part,def?.model3d||fp.model3d),footprint:halfTurned(fp),spun:true} : {item:part,footprint:fp,spun:false};
    }
    // The drawing in the library: seen from the top and lying there. bottom: the side fp is on now.
    function drawing(fp,def,defs,bottom,inner=0){
      const as=framed({layer:bottom?"Bottom":"Top"},fp,def,defs,bottom).footprint;
      return bottom?{...footprint(as,inner),...bodiesDrawn(fp,def,defs,true)}:as;
    }
    // 3D bodies and a model as shown on the definition (its own, or a part's that was given a pose), on that drawing.
    /** @param {any} own */
    function bodiesDrawn(own,def,defs,bottom){
      const {bodies3d,model3d}=own;
      const spin=turned(def,defs,{layer:bottom?"Bottom":"Top"})!==bottom,model=m=>{const at=spin?turnedPose(m):m;return bottom?halfTurn(at):at;};
      return {...(bodies3d&&{bodies3d:bodies3d.map(b=>bodyOn(null,spin?spunBody(b):b))}),...(model3d&&{model3d:model(model3d)})};
    }
    // Whether a footprint is drawn as it lies on the bottom. The footprints of another program's board are drawn as its parts
    // lie, on either side; any other is drawn for the top, also one with its pads on the bottom (a contact, a socket).
    // placed: the side its parts are on, "Top" when some are.
    function drawnBelow(def,placed){
      if(def?.turnedOver===true||placed==="Top")return !!def?.turnedOver;
      // A component that came from a library has a state.
      const read=!def?.state&&(def?.source?.kind==="pcb-import"||!!def?.sourceRecord||/^(PCB|KiCad|EasyEDA|Eagle) footprints$/.test(def?.category||"")),faces=facing(def)==="Bottom";
      return placed?read||faces:faces&&(!!def.mirrorOf||read&&def.turnedOver!==false);
    }
    // Where the parts of a project have its definitions: the side and board of each that is no mirror, and the way to it.
    function placements(project){
      const defs=new Map((project?.library||[]).map(d=>[d.id,d])),uses=new Map();
      const root=def=>{let over=false;for(let k=0,from;k<9&&def?.mirrorOf&&(from=defs.get(def.mirrorOf));k++){def=from;over=!over;}return {def,over};};
      for(const board of project?.documents||[])if(board.kind==="pcb")for(const i of board.items||[]){
        if(i.kind!=="part")continue;
        const {def,over}=root(defs.get(i.def)),side=over?opposite[sideOf(i)]:sideOf(i);
        if(def&&uses.get(def.id)?.side!=="Top")uses.set(def.id,{side,board});
      }
      return {defs,uses,root};
    }
    // def => the side of the board it lies on as it is drawn. A library, which has no board, holds what is drawn for the top.
    function lying(project,{uses,root}=placements(project)){
      const unplaced=project?.documents?.some(d=>d.kind==="pcb")?undefined:"Top";
      return of=>{const {def,over}=root(of);return drawnBelow(def,uses.get(def?.id)?.side??unplaced)!==over?"Bottom":"Top";};
    }
    // The mechanical layer of the same drawing on the other side. A flip here leaves these layers as they are. KiCad, EAGLE
    // and EasyEDA have them in fixed places; an Altium board pairs any two, and its import keeps only their names.
    const DRAWN={"Mechanical 13":"Mechanical 14","Mechanical 15":"Mechanical 16","Mechanical 17":"Mechanical 18"};
    for(const [a,b] of Object.entries(DRAWN))DRAWN[b]=a;
    function mechanicalTwin(def,names){
      const word=/bottom|bot(?![a-z])|top/i,sided=Object.entries(names||{}).filter(([,name])=>word.test(name));
      if(def.category!=="PCB footprints"&&!sided.length)return name=>DRAWN[name]||name;
      const plain=(name,swap)=>name.replace(word,w=>/^t/i.test(w)!==swap?"top":"bottom").toLowerCase();
      const at=new Map(sided.map(([k,name])=>[plain(name,false),k]));
      const twins=new Map(sided.map(([k,name])=>[k,at.get(plain(name,true))||k]));
      return name=>twins.get(name)||(def.category==="PCB footprints"?name:DRAWN[name]||name);
    }
    // def => the definition as a library holds it, drawn for the top. A board of another program has the footprints of its
    // bottom parts as they lie there.
    function libraryDrawings(project){
      const at=placements(project),{defs,uses}=at,lies=lying(project,at);
      return def=>{
        if(!def?.footprint||def.mirrorOf||lies(def)!=="Bottom")return def;
        const {turnedOver,...out}=def,twin=mechanicalTwin(def,uses.get(def.id)?.board.layerNames);
        const moved=rows=>rows.map(drawn=>drawn.layer==null?drawn:{...drawn,layer:twin(drawn.layer)});
        const draw=fp=>{const own=drawing(fp,def,defs,true);return {...own,shapes:moved(own.shapes),...(own.bodies3d&&{bodies3d:moved(own.bodies3d)})};};
        return {...out,...bodiesDrawn({model3d:def.model3d},def,defs,true),footprint:draw(def.footprint),...(def.footprints&&{footprints:def.footprints.map(draw)})};
      };
    }
    // def turned over to the other side. modelTurned says that the model's half turn is added when it is read (modelOn).
    const mirrored=(def,inner=0)=>({...def,mirrorOf:def.id,modelTurned:!def.mirrorOf||def.modelTurned===false,footprint:footprint(def.footprint,inner),
      ...(Array.isArray(def.footprints)&&{footprints:def.footprints.map(fp=>footprint(fp,inner))})});
    // other as it lies in the place of a part of def: on the part's side, and in the drawing the part's angle counts from.
    function inPlaceOf(other,def,defs,bottom){
      if(!other?.footprint)return other;
      const at={layer:bottom?"Bottom":"Top"},on=drawnBelow(other)===bottom?other:mirrored(other),over=turned(def,defs,at);
      if(turned(on,defs,at)===over)return on;
      const out=standalone(on,defs),model=out.model3d&&{model3d:turnedPose(out.model3d)};
      return {...out,...model,turnedOver:over,footprint:halfTurned(out.footprint),...(out.footprints&&{footprints:out.footprints.map(halfTurned)})};
    }
    // The definition others are mirrors of: a part and its flipped twin have one drawing.
    const original=(def,defs,depth=0)=>{const from=def?.mirrorOf&&depth<=8?definitionOf(defs,def.mirrorOf):null;return from?.footprint?original(from,defs,depth+1):def;};
    // A PCB part's own `mirror` flag reflects its footprint about the local Y axis and keeps every
    // layer (pcb-appearance.js padTurn, drillCore). Writers that place footprint-local geometry
    // use the reflected footprint in an unmirrored frame, which puts every pad, slot and outline
    // where the board draws it.
    function placed(item,fp){
      return item?.mirror===true && fp ? {item:{...globalThis.WafflePackedBoard.plain(item),mirror:false},footprint:footprint(fp,0,false,keep)} : {item,footprint:fp};
    }
    return {layer,lettering,labelRows,partText,pad,padArtwork,rotatedSlot,namesSide,shape,footprint,body,bodyFlipped,bodyOn,halfTurn,keepsOldPose,modelHolder,sameModel,modelPlaced,modelOn,standalone,turned,rotation,angleAt,labelsTurned:spunRows,halfTurnedPart,framed,drawing,bodiesDrawn,lying,mechanicalTwin,libraryDrawings,mirrored,inPlaceOf,original,placed,placedShape:s=>shape(s,0,keep)};
  })();
  // A symbol pin's drawn art, derived from the pin (shape.pinArt): its line from the connection
  // point `tip` towards the body, an inversion bubble (pin.inverted) at the body end and a clock
  // wedge (pin.clock) inside it. dir points from the body to the tip; tag (e.g. {part}) is copied on.
  // The symbol editor (WaffleLibrary.buildSymbol) and importers draw pins with this one generator.
  // PIN_DIR maps a pin's orientation to that body-to-tip direction in the symbol's own axes.
  const PIN_DIR = Object.freeze({left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1]});
  function pinArt(pin, dir, length, tag = {}) {
    const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
    const tip = [r6(pin.x), r6(pin.y)], base = [r6(pin.x - dir[0] * length), r6(pin.y - dir[1] * length)], dot = pin.inverted ? .5 : 0;
    /** @type {any[]} */
    const art = [{kind: "path", style: "pin", points: [tip, [r6(base[0] + dir[0] * 2 * dot), r6(base[1] + dir[1] * 2 * dot)]], pinArt: true, ...tag}];
    if (pin.inverted) art.push({kind: "circle", style: "body", x: r6(base[0] + dir[0] * dot), y: r6(base[1] + dir[1] * dot), r: dot, pinArt: true, ...tag});
    if (pin.clock) {
      const n = [-dir[1], dir[0]];
      art.push({kind: "path", style: "body", pinArt: true, ...tag, points: [[r6(base[0] + n[0] * .7), r6(base[1] + n[1] * .7)], [r6(base[0] - dir[0] * 1.1), r6(base[1] - dir[1] * 1.1)], [r6(base[0] - n[0] * .7), r6(base[1] - n[1] * .7)]]});
    }
    return art;
  }
  // The pin names and numbers a definition shows on the sheet: its stored pin text (def.schDrawing.pins,
  // part- and view-tagged for gates and display modes), none when it stores none or a symbol style
  // preference redrew it (def.sourceSymbolShapes). The sheet painter, its bounds and the Symbol Editor read this one list.
  function shownPinText(def) {
    return !def?.sourceSymbolShapes && Array.isArray(def?.schDrawing?.pins) ? def.schDrawing.pins : [];
  }
  const textMode = x => Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : x?.alt == null ? null : x.alt ? 1 : 0;
  // The stored text of pin p: at its tip, in its gate and view, each text used once (pins stacked at one
  // tip, as Altium imports them, each keep their own): the one showing p's number, else one showing no number.
  // A text of no gate shows on every gate, as the sheet paints it; one of p's own gate comes first.
  // byTip (optional, from pinTextByTip): the texts grouped by tip, so a large symbol is not searched per pin.
  const pinTextByTip = text => { const m = new Map(); for (const t of text) { const k = pointKey(t.end); if (!m.has(k)) m.set(k, []); m.get(k).push(t); } return m; };
  function pinTextFor(p, text, used, byTip) {
    const m = textMode(p), part = p.part || 0;
    const at = (byTip ? byTip.get(pointKey([p.x, p.y])) || [] : text).filter(t => !used.has(t) && same(t.end, [p.x, p.y]) && (!t.part || t.part === part) && (m == null || textMode(t) == null || textMode(t) === m));
    at.sort((a, b) => Number((a.part || 0) !== part) - Number((b.part || 0) !== part));
    const t = at.find(x => x.number === String(p.number)) || at.find(x => !x.number) || at[0];
    if (t) used.add(t);
    return t;
  }
  // A symbol text shape that draws a pin's name or number: a KiCad import's names, the names Eagle and
  // EasyEDA imports draw (pinNameText), an Altium import's fallback names, and the text of gated symbols
  // saved before it moved into schDrawing. An exporter writes that text on the pin (pinTextShown), so it
  // leaves these shapes out.
  function isPinText(s) {
    return s?.kind === "text" && !!(s.kicadPinName || s.pinNameText || s.schPaint?.pinNameFallback || s.pinArt);
  }
  // Whether an exporter writes each pin's name and number as shown: Map(pin -> {name, number}).
  // The stored pin text decides, as on the sheet. A definition that stores none shows none, unless it
  // was read from a file or draws its pin text as shapes: then the pins' own flags say what the original
  // shows (hideName and hideNumber; showName and showDesignator from Altium). They also decide for
  // hidden pins, which store no text (a writer leaves them out of whole-symbol choices), and for KiCad
  // names still drawn as shapes.
  function pinTextShown(def, pins) {
    const text = shownPinText(def), shapes = def?.symbol?.shapes || [], used = new Set(), out = new Map(), byTip = pinTextByTip(text);
    const original = !text.length && !!(def?.sourceName || def?.source?.file || shapes.some(isPinText));
    const drawnNames = shapes.some(s => s.kicadPinName);
    // Of pins stacked at one tip, those with a text of their own take it first.
    const owns = p => (byTip.get(pointKey([p.x, p.y])) || []).some(t => same(t.end, [p.x, p.y]) && (t.number ? t.number === String(p.number) : t.name === p.name));
    const own = new Set(pins.filter(owns));
    for (const p of [...own, ...pins.filter(p => !own.has(p))]) {
      const name = !p.hideName && p.showName !== false, number = !p.hideNumber && p.showDesignator !== false;
      const t = original || p.hidden ? null : pinTextFor(p, text, used, byTip);
      out.set(p, t === null ? {name, number} : {name: !!t?.name || drawnNames && name, number: !!t?.number});
    }
    return out;
  }
  function pins(item, def, kind) {
    const g = gate(geometries(def, kind, item), item, kind === "pcb" ? 1 : def);
    const list = g?.pins || g?.pads;
    if (!list?.length) return [];
    const ix = item.x, iy = item.y, a = item.angle || 0, mirror = !!item.mirror, n = list.length, out = new Array(n);
    if (!a || (a % 90 === 0 && (((a / 90) % 4 + 4) & 3) === 0)) {
      for (let k = 0; k < n; k++) { const p = list[k]; out[k] = {...p, at: [(mirror ? -p.x : p.x) + ix, p.y + iy]}; }
      return out;
    }
    if (a % 90 === 0) {
      const q = ((a / 90) % 4 + 4) & 3;
      for (let k = 0; k < n; k++) {
        const p = list[k], x = mirror ? -p.x : p.x, y = p.y;
        out[k] = {...p, at: q === 1 ? [-y + ix, x + iy] : q === 2 ? [-x + ix, -y + iy] : [y + ix, -x + iy]};
      }
      return out;
    }
    const r = a * (Math.PI / 180), c = Math.cos(r), s = Math.sin(r), mc = mirror ? -c : c, ms = mirror ? -s : s;
    for (let k = 0; k < n; k++) {
      const p = list[k];
      out[k] = {...p, at: [p.x * mc - p.y * s + ix, p.x * ms + p.y * c + iy]};
    }
    return out;
  }
  function terminalId(owner, pin, number, occurrence) {
    return owner + "/" + (pin.id || number + (occurrence ? "/" + occurrence : ""));
  }
  function similarProperties(reference, criteria) {
    const tests = reference.filter(({key}) => criteria[key] && criteria[key] !== "any");
    return read => tests.every(({key,value}) => {
      const other = read(key);
      const same = value === other || typeof value === "number" && typeof other === "number" && Math.abs(value - other) < 1e-6;
      return same === (criteria[key] === "same");
    });
  }
  function symbolPoints(g) {
    const pts = [];
    if (!g) return pts;
    const shapes = g.shapes;
    if (shapes) {
      for (let i = 0; i < shapes.length; i++) {
        const s = shapes[i];
        if (s.points) {
          const sp = s.points;
          for (let j = 0; j < sp.length; j++) pts.push(sp[j]);
        } else if (s.kind === "circle") pts.push([s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]);
        else pts.push([s.x, s.y]);
      }
    }
    const pads = g.pads;
    if (pads) {
      for (let i = 0; i < pads.length; i++) {
        const p = pads[i];
        pushPadCorners(pts, p.x, p.y, p.w, p.h, p.angle || 0, !!p.mirror);
      }
    }
    const gPins = g.pins;
    if (gPins) {
      for (let i = 0; i < gPins.length; i++) {
        const p = gPins[i];
        pts.push([p.x, p.y]);
      }
    }
    return pts;
  }
  function itemPoints(item, def, kind) {
    if (item.dimension) { const pd = Host.get("pcbDraw"); if (pd) return pd.dimensionPoints(item); }
    if (item.points) return item.points;
    if (item.kind === "part") {
      const pts = symbolPoints(gate(geometries(def, kind, item), item, kind === "pcb" ? 1 : def));
      if (pts.length) return transformPointsInPlace(pts, item);
    }
    if (item.kind === "pad" || item.kind === "via") {
      return pushPadCorners([], item.x, item.y, item.w || item.diameter, item.h || item.diameter, item.angle || 0, !!item.mirror);
    }
    if (Sem.KINDS.has(item.kind)) { const so = Host.get("schObjects"); if (so) { const b=so.box(item); return [[b[0],b[1]],[b[2],b[3]]]; } }
    return [[item.x,item.y]];
  }
  function bounds(points) {
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    if (Array.isArray(points)) {
      for (let i = 0; i < points.length; i++) {
        const p = points[i], x = p[0], y = p[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    } else {
      for (const p of points) {
        const x = p[0], y = p[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
    return x0===Infinity ? null : [x0,y0,x1,y1];
  }
  function docBounds(doc, definitions) {
    let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity;
    const outline = doc.outline;
    if (outline?.length) {
      for (let i = 0; i < outline.length; i++) {
        const p = outline[i], x = p[0], y = p[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
      }
    }
    const items = doc.items;
    for (let i = 0; i < items.length; i++) {
      const item = items[i], b = bounds(itemPoints(item, definitions.get(item.def), doc.kind));
      if (b) {
        if (b[0] < x0) x0 = b[0];
        if (b[1] < y0) y0 = b[1];
        if (b[2] > x1) x1 = b[2];
        if (b[3] > y1) y1 = b[3];
      }
    }
    return x0===Infinity ? [-24,-16,24,16] : [x0,y0,x1,y1];
  }
  const naturalCmp = typeof Intl !== "undefined" && Intl.Collator
    ? new Intl.Collator("en", {numeric:true, sensitivity:"base"}).compare
    : (a, b) => a < b ? -1 : a > b ? 1 : 0;
  // A detached window holds one document of its project. What gives a part its designator, a gate its package or a sheet
  // symbol its sheet reads the others here, as the main window names them (named): their parts and ports, which are
  // never edited or saved.
  let elsewhere = {project:null, documents:[]};
  const named = d => ({id:d.id, kind:d.kind, name:d.name, items:d.items.flatMap(i => i.kind !== "part" ?
    i.kind === "port" || i.kind === "netlabel" && i.schPaint?.type === "port" ? [i] : [] :
    [{id:i.id, kind:"part", ref:i.ref, def:i.def, ...(i.link ? {link:i.link} : {}),
      ...(unitOf(i) ? {unit:unitOf(i), value:i.value, ...(i.parameters ? {parameters:i.parameters} : {})} : {})}])});
  const setElsewhere = (project, documents = []) => { elsewhere = {project, documents}; };
  const everyDocument = project => project?.id === elsewhere.project ? [...project.documents, ...elsewhere.documents] : project?.documents || [];
  // Shared multi-part package index for schematic annotation and headless authoring.
  function packageTracker(proj = null) {
    const used = new Map(), packages = new Map();
    const reserve = (ref, entry, fresh = false) => {
      const key = upper(ref);
      if (!key) return;
      if (!used.has(key)) used.set(key, []);
      used.get(key).push(entry);
      if (entry?.unit) {
        if (!packages.has(key)) packages.set(key, {ref, def:entry.def, units:new Set(), sheets:new Set(), fresh, count:entry.unitCount, open:true, part:entry.item || null});
        const p = packages.get(key);
        if (p.def !== entry.def) p.open = false;
        p.units.add(entry.unit);
        if (entry.sheet) p.sheets.add(entry.sheet);
        if (!p.part && entry.item) p.part = entry.item;
      } else if (packages.has(key)) packages.get(key).open = false;
    };
    const finalize = () => {
      for (const p of packages.values()) if ((used.get(upper(p.ref)) || []).length !== p.units.size) p.open = false;
    };
    const freeUnit = (p, unit, autoUnit) => {
      if (!(p.count > 1)) return 0;
      if (Number.isInteger(unit) && unit >= 1 && unit <= p.count && !p.units.has(unit)) return unit;
      if (autoUnit) for (let u = 1; u <= p.count; u++) if (!p.units.has(u)) return u;
      return 0;
    };
    const findFit = (entry, opts = {}) => {
      const match = opts.match || (() => true), preferSheet = opts.preferSheet || null;
      let best = null, bestUnit = 0;
      for (const p of packages.values()) {
        if (!p.open || p.def !== entry.def || !(p.count > 1) || p.units.size >= p.count) continue;
        const u = freeUnit(p, entry.unit, entry.autoUnit);
        if (!u || !match(p, u)) continue;
        if (!best) { best = p; bestUnit = u; continue; }
        const sheetDiff = preferSheet ? Number(p.sheets.has(preferSheet)) - Number(best.sheets.has(preferSheet)) : 0;
        if (sheetDiff > 0) { best = p; bestUnit = u; continue; }
        if (sheetDiff < 0) continue;
        const freshDiff = Number(p.fresh) - Number(best.fresh);
        if (freshDiff > 0 || (freshDiff === 0 && naturalCmp(p.ref, best.ref) < 0)) { best = p; bestUnit = u; }
      }
      return best ? {pkg:best, unit:bestUnit} : null;
    };
    if (proj) {
      const defs = new Map((proj.library || []).map(d => [d.id, d]));
      for (const d of everyDocument(proj)) {
        if (d.kind !== "schematic") continue;
        for (const i of d.items) {
          if (i.kind !== "part" || !i.ref || String(i.ref).includes("?")) continue;
          const count = unitCount(defs.get(i.def));
          reserve(i.ref, {def:i.def, unit:unitOf(i) || (count > 1 ? 1 : null), unitCount:count, sheet:d.id, item:i});
        }
      }
      finalize();
      for (const d of everyDocument(proj)) {
        if (d.kind === "schematic") continue;
        for (const i of d.items) {
          if (i.kind !== "part" || !i.ref || String(i.ref).includes("?")) continue;
          const key = upper(i.ref);
          if (!used.has(key)) used.set(key, []);
        }
      }
    }
    return {used, packages, reserve, finalize, freeUnit, findFit};
  }
  function nextRef(proj, prefix) {
    const base = String(prefix || "U").replace(/\?/g, "") || "U";
    const used = new Set(everyDocument(proj).flatMap(d=>d.items.filter(i=>i.kind==="part"&&i.ref).map(i=>i.ref)));
    let n = 1;
    while (used.has(base+n)) n++;
    return base+n;
  }
  function instantiate(proj,def,p,angle=0,other=null) {
    const fpName=other?.footprintName && footprintsOf(def).some(f=>String(f.name||"").trim().toUpperCase()===String(other.footprintName).trim().toUpperCase()) ? other.footprintName : null;
    return {id:id(),kind:"part",def:def.id,ref:other?.ref||nextRef(proj,def.prefix||"U"),value:other?.value??def.value??def.name,
      link:other?.link||id(),x:p[0],y:p[1],angle,pinNets:{},...(fpName?{footprintName:fpName}:{})};
  }
  // A later gate of a placed package takes the component's link, value and parameters (Altium keeps parameters
  // on the component); value and parameters the caller gives win. The editor (sch-place.js) and WaffleSchAuthor join here.
  function joinGate(item,pkg,/** @type {{value?: string, parameters?: Record<string, any>}} */ {value,parameters}={}) {
    if(pkg.link)item.link=pkg.link;
    if((value??pkg.value)!=null)item.value=value??pkg.value;
    const merged={...clone(pkg.parameters||{}),...clone(parameters||{})};
    if(Object.keys(merged).length)item.parameters=merged;else delete item.parameters;
    return item;
  }
  // Designators for pasted parts: the gates of one copied package (one annotated source designator and
  // multi-gate definition, distinct units) keep one new designator and join its first gate, as Altium keeps
  // the gates of a pasted multi-part component together; each gate keeps its own value and parameters.
  // allocate() gives a package's designator. Paste, Duplicate and Paste Special (paste-plan.js,
  // paste-special.js) designate here.
  function packageRefs(defs) {
    const packages = new Map();
    return (item, sourceRef, allocate) => {
      const key = sourceRef && !/[?*]/.test(sourceRef) && (unitCount(defs.get(item.def)) || 1) > 1 ? upper(sourceRef) + "\n" + item.def : null;
      const pkg = key && packages.get(key), unit = unitOf(item) || 1;
      if (pkg && !pkg.units.has(unit)) { pkg.units.add(unit); item.ref = pkg.first.ref; joinGate(item, pkg.first, {value:item.value, parameters:item.parameters}); return; }
      item.ref = allocate();
      if (key) packages.set(key, {first:item, units:new Set([unit])});
    };
  }
  // Unnamed nets on Altium sheets get Altium's name, Net<designator>_<pin> of the lowest designator (NetC1_2), as in the PcbDoc.
  function autoNetName(doc,pins){if(doc?.netNaming!=="first-pin"&&!/\.schdoc$/i.test(doc?.sourceName||""))return "";let b=pins[0];for(const p of pins)if(p[0]<b[0]||p[0]===b[0]&&p[1]<b[1])b=p;return "Net"+b[0]+"_"+b[1];}
  // The one test for a generated net name, matched whole. Ours: an unnamed net is Net-<designator>-<pin>
  // of its first pin (connectivity, ERC, hierarchy), Net<designator>_<pin> on Altium sheets (autoNetName),
  // Net-<n> without pins, and the hierarchy adds _<sheet> or _<n> to a name two nets share. Other tools':
  // KiCad Net-(R1-Pad2) and unconnected-(…), Eagle N$1, OrCAD N00012, EasyEDA $1N5, PADS $$$12.
  // A designator has a digit or "?" (R1, U1_CH1, R?) and then any pin (Net-R1-PAD-1); a bare prefix (J, TP)
  // or none takes a numbered pin (Net-J-1, Net--1), so Net-3V3, Net-USB-DP and Net-VCC-3V3 stay named.
  const AUTO_NET_NAME=/^(?:Net-\(.*\)|unconnected-\(.*\)|Net-?\d+(?:_\S+)?|Net-[^\s\d()-][^\s()-]*[\d?][^\s()-]*-\S+|Net-[^\s\d()-]*-\d+(?:_\S+)?|Net[^\s\d()_-][^\s()_-]*[\d?][^\s()-]*_\S+|Net[A-Za-z#]+_\d+(?:_\S+)?|N\$\d+|N_\d+|N\d{4,}|\$\$\$\d+|\$\d\w*)$/;
  // pins: what the net connects, when known: a connectivity() result (its autoNames) or [designator, pin]
  // pairs. A name spelled exactly as one of its own pins' generated names is generated too (Net-U1-1 2).
  const isAutoNetName=(name,pins)=>typeof name==="string"&&(AUTO_NET_NAME.test(name)||(pins?.autoNames instanceof Set?pins.autoNames.has(name):
    Array.isArray(pins)&&/^Net/.test(name)&&pins.some(p=>Array.isArray(p)&&(name==="Net-"+p[0]+"-"+p[1]||name==="Net"+p[0]+"_"+p[1]))));
  const wireContactTolerance = 0.00011;
  // Connection-bearing vertices of a wire polyline: endpoints and non-collinear bends/reversals.
  // Redundant collinear interior pass-through vertices are omitted so a bare perpendicular
  // crossing at an invisible mid-segment vertex cannot silently short two wires.
  function wireVertices(points) {
    const len = points ? points.length : 0;
    if (len <= 2) return points || [];
    const samePt = (a, b) => Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(a[1] - b[1]) < 1e-4;
    let out = null, prev = points[0];
    for (let i = 1; i < len - 1; i++) {
      const p = points[i];
      if (samePt(p, prev)) {
        if (!out) out = points.slice(0, i);
        continue;
      }
      let next = points[i + 1];
      if (samePt(p, next)) {
        next = null;
        for (let j = i + 2; j < len; j++) if (!samePt(p, points[j])) { next = points[j]; break; }
        if (!next) { if (!out) out = points.slice(0, i); continue; }
      }
      const ax = p[0] - prev[0], ay = p[1] - prev[1], bx = next[0] - p[0], by = next[1] - p[1];
      if (ax * bx + ay * by > 0) {
        const cross = Math.abs(ax * by - ay * bx);
        if (cross <= 1e-6 * (Math.abs(ax) + Math.abs(ay)) * (Math.abs(bx) + Math.abs(by))) {
          const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by), lc = Math.hypot(next[0] - prev[0], next[1] - prev[1]);
          if (la > 0 && lb > 0 && lc > 0 && cross <= 1e-6 * la * lb && cross / lc < wireContactTolerance * 0.5) {
            if (!out) out = points.slice(0, i);
            continue;
          }
        }
      }
      if (out) out.push(p);
      prev = p;
    }
    const last = points[len - 1];
    if (!out) return samePt(last, prev) && len > 2 ? points.slice(0, len - 1) : points;
    if (!samePt(last, out[out.length - 1]) || out.length === 1) out.push(last);
    return out;
  }
  // Net tags: schematic objects whose text names the net at their point (Altium's net label, power
  // port, port and off-sheet connector). Code that asks whether an object names a net asks here.
  const NET_TAG_KINDS = Object.freeze(["netlabel", "power", "port", "offsheet"]), netTagKinds = new Set(NET_TAG_KINDS);
  const isNetTag = item => netTagKinds.has(item?.kind);
  // The net name a tag gives its point, as connectivity reads it: "" for a bus name, a harness port or no text.
  function netTagName(item) {
    if (!isNetTag(item) || item.harnessType || typeof item.text !== "string" || !item.text) return "";
    return Sem.isBus(item.text) ? "" : item.text;
  }
  // The net one object is on: on a sheet, the net nets() gives a wire, net tag or junction, else the object's
  // stored net. nets() is WaffleHierarchy.sheetNets (the compiled names the board and ECO use) or one compiled
  // instance's maps; a sheet-local connectivity only where the drawn sheet is the point. netTagName is a tag's own text.
  function itemNet(doc, item, nets) {
    if (!item) return "";
    const map = doc?.kind !== "schematic" ? null : item.kind === "wire" ? "byWire" : isNetTag(item) || item.kind === "junction" ? "byTag" : null;
    return (map && nets?.()?.[map]?.get(item.id)) || item.net || "";
  }
  // Wires connect at terminals and explicit junctions. A bare crossing joins neither net.
  // A nodes array collects [key, root] for each pin ("part/number"), net label, power port, port and off-sheet
  // connector (its ID) and sheet or harness entry ("symbol/entry"); equal roots share a net.
  function connectivity(doc, defs, nodes = null) {
    const span = Host.performance()?.begin("schematic", "compute");
    return span ? span.run(buildConnectivity, doc, defs, nodes) : buildConnectivity(doc, defs, nodes);
  }
  function buildConnectivity(doc, defs, nodes) {
    const parent = new Map(), coords = new Map(), contacts = [], names = [], tags = [], wires=[], entryNodes = new Set();
    function node(p) {const k=pointKey(p); if(!parent.has(k)){parent.set(k,k);coords.set(k,p);} return k;}
    function root(k) {let r=k;while(parent.get(r)!==r)r=parent.get(r);while(k!==r){const next=parent.get(k);parent.set(k,r);k=next;}return r;}
    function join(a,b) {const x=root(a),y=root(b);if(x!==y)parent.set(y,x);}
    const masked = doc.kind==="schematic" ? Host.get("schObjects")?.maskedIds?.(doc, defs) : null;
    for (const i of doc.items) {
      if (masked?.has(i.id)) continue;
      if (i.kind==="part") for (const pin of pins(i,defs.get(i.def),"schematic")) contacts.push({i,pin,key:node(pin.at)});
      if (i.kind==="wire" && i.points.length>1) {
        const keys=wireVertices(i.points).map(node); for(const k of keys.slice(1))join(keys[0],k);
        wires.push([i,keys[0]]); if(i.net)names.push([keys[0],i.net]);
      }
      if (i.kind==="junction") tags.push([node([i.x,i.y]),i.id]);
      if (i.kind==="netlabel" && !Sem.isBus(i.text)) {const k=node([i.x,i.y]);if(i.text)names.push([k,i.text]);tags.push([k,i.id]);}
      // Power ports, ports and off-sheet connectors name nets; sheet entries are plain nodes (sch-semantics.js).
      if (Sem.KINDS.has(i.kind)) for (const [p,name,entry] of Sem.netSources(i)) {const k=node(p);if(isNetTag(i))tags.push([k,i.id]);else nodes?.push([i.id+"/"+entry,k]);if(name)names.push([k,name]);else entryNodes.add(k);}
    }
    // Index connection locations by axis for the common orthogonal case.
    const rows=new Map(),cols=new Map();
    const add=(m,k,v)=>{if(!m.has(k))m.set(k,[]);m.get(k).push(v);};
    for(const [k,p] of coords){add(rows,Math.round(p[1]*10000),[k,p]);add(cols,Math.round(p[0]*10000),[k,p]);}
    for(const [w,k] of wires)for(let n=1;n<w.points.length;n++){
      const a=w.points[n-1],b=w.points[n];
      if(a[1]===b[1]||a[0]===b[0]){
        const axis=a[1]===b[1]?rows:cols,at=Math.round((a[1]===b[1]?a[1]:a[0])*10000);
        for(let d=-2;d<=2;d++)for(const [j,p] of axis.get(at+d)||[])if(nearSegment(p,a,b)<wireContactTolerance)join(k,j);
      }else for(const [j,p] of coords)if(nearSegment(p,a,b)<wireContactTolerance)join(k,j);
    }
    // Signal harness local connections: entries with the same member name on one harness network join.
    const harness = Host.get("harness");
    const harnessNets = harness?.harnessNetworks?.(doc, {masked});
    const harnessBind = harness?.bindLocal?.(harnessNets, {node, parent, join});
    // Implicit hidden power pins: connect to their power net name when not explicitly wired, named or touching a sheet entry.
    let wiredRoots;
    for (const c of contacts) {
      const imp = implicitPowerNet(c.pin);
      if (!imp) continue;
      wiredRoots ??= new Set([...wires.map(w => w[1]), ...names.map(n => n[0]), ...entryNodes, ...(harnessBind?.hRoots?.values() || [])].map(root));
      if (!wiredRoots.has(root(c.key))) names.push([c.key, imp]);
    }
    const labelRoots=new Map();for(const [k,name] of names){if(labelRoots.has(name))join(k,labelRoots.get(name));else labelRoots.set(name,k);}
    harnessBind?.joinBus(labelRoots);
    const groups=new Map();
    function group(k){const r=root(k);if(!groups.has(r))groups.set(r,{names:new Set(),pins:[],wires:[]});return groups.get(r);}
    for(const [k,name] of names)group(k).names.add(name);
    for(const c of contacts)group(c.key).pins.push(c);
    for(const [w,k] of wires)group(k).wires.push(w);
    const byPin=new Map(),byWire=new Map(),byTag=new Map(),wireGroup=new Map(),nets=[],autoNames=new Set(),rootNet=new Map();
    for(const [root,g] of groups){
      for(const w of g.wires)wireGroup.set(w.id,root);
      if(g.pins.length<2 && !g.wires.length && !g.names.size)continue;
      const first=g.pins[0];
      const name=[...g.names][0] || (first ? autoNetName(doc,g.pins.map(c=>[c.i.ref,c.pin.number]))||"Net-"+first.i.ref+"-"+first.pin.number : "Net-"+(nets.length+1));
      // Generated here, or a label spelled as one of the net's own pins' generated names (isAutoNetName).
      if(!g.names.size||name.startsWith("Net")&&isAutoNetName(name,g.pins.map(c=>[c.i.ref,c.pin.number])))autoNames.add(name);
      for(const c of g.pins)byPin.set(c.i.id+"/"+c.pin.number,name);
      for(const w of g.wires)byWire.set(w.id,name);
      rootNet.set(root,name);
      nets.push({name,pins:g.pins.length,wires:g.wires.length,conflict:g.names.size>1});
    }
    // byTag: the net each net tag and junction is on (a tag in a name conflict reads the name its net took).
    for(const [k,id] of tags){const name=rootNet.get(root(k));if(name)byTag.set(id,name);}
    if(nodes){
      const dots=new Set(doc.items.filter(i=>i.kind==="junction").map(i=>i.id));
      for(const [k,id] of tags)if(!dots.has(id))nodes.push([id,k]);
      for(const c of contacts)nodes.push([c.i.id+"/"+c.pin.number,c.key]);
      for(const [k,name] of names)nodes.push(["="+name,k]);
      for(const n of nodes)n[1]=root(n[1]);
    }
    return {byPin,byWire,byTag,wireGroup,nets,autoNames};
  }
  function sheetEntry(project, doc, defs, host) {
    return globalThis.WaffleJournal?.sheetEntry?.(project, doc, defs, host);
  }
  function sheetNets(project, doc, defs, host) {
    const entry = sheetEntry(project, doc, defs, host);
    if (entry) return entry.names ??= globalThis.Waffle.connectivity(doc, defs);
    return globalThis.Waffle.connectivity(doc, defs);
  }
  // Altium keepout restrictions in stored order. Older, unscoped keepouts block all five. An aperture in a plane
  // (planeVoid) only opens the plane's copper, unless it states restrictions: a via, a pad or a track may cross it.
  const keepoutBits=Object.freeze({via:1,track:2,copper:4,smdPad:8,throughPad:16});
  const keepoutBlocks=(item,kind)=>item.keepoutRestrictions==null?!item.planeVoid||kind==="copper":!!(item.keepoutRestrictions&keepoutBits[kind]);
  // An absolute drag reuses the geometry captured at its mark.
  // An image markup has no x/y: it sits in its image's own coordinates and moves with the image.
  function moveItem(item,dx,dy,src=item) {
    if(item.kind==="imageMarkup")return;
    if(src.points){
      const S=regionShapeProvider,region=S?.regionOf?.(src);
      const move=([x,y])=>[x+dx,y+dy];
      const arc=src.arc,hold=src!==item&&!(dx||dy);
      if(arc?.kind==="arc")item.arc=hold?arc:{...arc,c:move(arc.c)};
      item.points=hold?src.points:src.points.map(move);
      if(Number.isFinite(src.x)&&Number.isFinite(src.y)){item.x=src.x+dx;item.y=src.y+dy;}
      if(region)item.regionShape=hold?region:{...S.translate(region,dx,dy),sig:S.signature(item.points)};
    }
    else {item.x=src.x+dx;item.y=src.y+dy;}
  }
  // Component moves stretch from the authored path. Track wire and point-array
  // identity so a copy or manually redrawn path begins with its own geometry.
  const wireStretches = new WeakMap();
  const copyWirePoints = points => points.map(([x, y]) => [x, y]);
  const exactWirePoints = (a, b) => a.length === b.length && a.every((p, i) => p[0] === b[i][0] && p[1] === b[i][1]);
  function wireStretchState(wire) {
    const known = wireStretches.get(wire);
    if (known?.points === wire.points && exactWirePoints(wire.points, known.state.path)) return known.state;
  }
  function restoreWireStretch(wire, state) {
    if (state && exactWirePoints(wire.points, state.path)) wireStretches.set(wire, {points:wire.points, state});
    else wireStretches.delete(wire);
  }
  function stretchStop(anchors, end, next) {
    let closest = next, distance = Math.hypot(next[0] - end[0], next[1] - end[1]);
    for (const at of anchors) {
      if (same(at, end) || nearSegment(at, end, next) >= .00011) continue;
      const d = Math.hypot(at[0] - end[0], at[1] - end[1]);
      if (d < distance) { closest = at; distance = d; }
    }
    return closest;
  }
  function wirePathAt(base, anchors, start, end, turn) {
    const a = base[0], b = base.at(-1), moveStart = !same(a, start), moveEnd = !same(b, end);
    if (!moveStart && !moveEnd) return base;
    const first = stretchStop(anchors, a, base[1]), last = stretchStop(anchors, b, base.at(-2));
    const points = [], add = p => { if (!points.length || !same(points.at(-1), p)) points.push(p); };
    const elbow = (p, q, target, stop) => Math.abs(p[1] - q[1]) < .0001 ? [stop[0], target[1]] : [target[0], stop[1]];
    function lead(p, q, target, stop) {
      const bend = elbow(p, q, target, stop);
      // A turn can put another pin between the moved end and the fixed span.
      const crosses = c => turn.pins.some(pin => (onWireSpan(pin, target, c) || onWireSpan(pin, c, stop)) &&
        !same(pin, start) && !same(pin, end) && !same(pin, stop));
      if (!turn || !crosses(bend)) return [bend];
      // An L-shaped lead turns at its other corner instead.
      const other = bend[0] === stop[0] ? [target[0], stop[1]] : [stop[0], target[1]];
      if (!same(bend, stop)) return [crosses(other) ? bend : other];
      const across = Math.abs(p[1] - q[1]) < .0001 ? 1 : 0, along = 1 - across;
      const offset = Math.sign(stop[along] - p[along]) * turn.step;
      const departure = target.slice(), arrival = stop.slice();
      departure[across] += offset; arrival[across] += offset;
      return [departure, arrival];
    }
    add(moveStart ? start : a);
    if (base.length === 2 && moveStart && moveEnd) {
      if (first !== b || last !== a) {
        add(elbow(a, b, start, first));
        add(first);
        add(last);
        add(elbow(b, a, end, last));
      } else if (!same([start[0] - a[0], start[1] - a[1]], [end[0] - b[0], end[1] - b[1]])) {
        const middle = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        add(elbow(a, b, start, middle));
        add(elbow(b, a, end, middle));
      }
    } else {
      if (moveStart) { lead(a, base[1], start, first).forEach(add); add(first); }
      base.slice(1, -1).forEach(add);
      if (moveEnd) { add(last); lead(b, base.at(-2), end, last).reverse().forEach(add); }
    }
    add(moveEnd ? end : b);
    if (points.length === 1) points.push(points[0]);
    return points;
  }
  function wireStretch(wire, anchors = [], {spur = false} = {}) {
    const points = wire.points, old = wireStretchState(wire);
    const canReuse = old && anchors.every(at => old.base.some((p, i) => i && nearSegment(at, old.base[i - 1], p) < .00011));
    const base = canReuse ? old.base : copyWirePoints(points), stops = copyWirePoints(anchors);
    spur ||= !!(canReuse && old.spur);
    return {points, spur, apply(start, end, turn = undefined) {
      start ??= points[0]; end ??= points.at(-1);
      if (same(start, points[0]) && same(end, points.at(-1))) {
        wire.points = points;
        restoreWireStretch(wire, old);
        return points;
      }
      const path = wirePathAt(base, stops, start, end, turn);
      wire.points = copyWirePoints(path);
      restoreWireStretch(wire, path === base ? undefined : {base, path:copyWirePoints(path), spur});
      return wire.points;
    },
    // Cuts the wire back to the authored part between its stops and unmoved ends (`far`), or to the corners
    // beside the moved ends, and returns the step that joins those ends to it again by `route(from, to)`: false
    // when that finds no way.
    retract(start, end, far) {
      start ??= points[0]; end ??= points.at(-1);
      const last = base.length - 1, along = p => {
        for (let n = 1; n <= last; n++) if (nearSegment(p, base[n - 1], base[n]) < wireContactTolerance)
          return n - 1 + Math.hypot(p[0] - base[n - 1][0], p[1] - base[n - 1][1]) / (Math.hypot(base[n][0] - base[n - 1][0], base[n][1] - base[n - 1][1]) || 1);
        return 0;
      };
      const held = stops.map(along), moveStart = !same(base[0], start), moveEnd = !same(base[last], end);
      if (!moveStart) held.push(0);
      if (!moveEnd) held.push(last);
      if (!far && last > 1) held.push(1, last - 1);
      held.sort((a, b) => a - b);
      const on = t => {
        const n = Math.min(Math.floor(t), last - 1), k = t - n;
        return [0, 1].map(c => +(base[n][c] + (base[n + 1][c] - base[n][c]) * k).toFixed(6));
      };
      const core = held.length ? [on(held[0]), ...base.filter((_, n) => n > held[0] && n < held.at(-1)), on(held.at(-1))] : [start, start];
      wire.points = copyWirePoints(core);
      return route => {
        const legs = !held.length ? [[start, end]] : [moveStart && [start, core[0]], moveEnd && [core.at(-1), end]];
        const [head, tail] = legs.map(leg => leg ? route(...leg) : []);
        if (!head || legs[1] && !tail) return false;
        let path = held.length ? [...head, ...core, ...tail] : head;
        path = path.filter((p, n) => !n || !same(p, path[n - 1]));
        if (path.length === 1) path.push(path[0]);
        wire.points = copyWirePoints(path);
        restoreWireStretch(wire, {base, path, spur});
        return true;
      };
    }};
  }
  // Capture the local electrical contacts before moving a symbol. Current vertices, pins,
  // and explicit dots use the same contact rules as connectivity above.
  function onWireSpan(p, a, b) {
    return (a[1] === b[1] ? Math.abs(p[1] - a[1]) < wireContactTolerance
      : a[0] !== b[0] || Math.abs(p[0] - a[0]) < wireContactTolerance)
      && nearSegment(p, a, b) < wireContactTolerance;
  }
  const onWirePath = (p, points) => points.some((b, n) => n > 0 && onWireSpan(p, points[n - 1], b));
  function isZeroLengthWire(item) {
    return item?.kind === "wire" && Array.isArray(item.points) &&
      item.points.length >= 2 && item.points.every(p => same(p, item.points[0]));
  }
  function isImplicitWire(item) {
    return !!item?.implicitNet && isZeroLengthWire(item);
  }
  function wireArms(p, points) {
    let arms = 0;
    for (let n = 1; n < points.length; n++) {
      const a = points[n - 1], b = points[n];
      if (!same(a, b) && onWireSpan(p, a, b)) arms += Number(!same(a, p)) + Number(!same(b, p));
    }
    return arms;
  }
  // Where a schematic object touches a wire electrically: a part's pins, a junction, a net label that is not a
  // bus label, and the net sources of power ports, ports, off-sheet connectors, sheet entries and harness entries.
  function terminalContacts(item, defs) {
    if (item.kind === "part") return pins(item, defs.get(item.def), "schematic").map(p => p.at);
    if (item.kind === "junction" || item.kind === "netlabel" && !Sem.isBus(item.text)) return [[item.x, item.y]];
    return Sem.netSources(item).map(([p]) => p);
  }
  // True when an implicit power join at `at` belongs solely to the moving/deleted terminal(s):
  // no stationary non-junction contact and at most `maxArms` stationary wire arms (1 on move, 0 on delete).
  function implicitExclusive(doc, defs, at, selected, query, maxArms = 1) {
    const ε = wireContactTolerance;
    const local = query ? query([at[0] - ε, at[1] - ε, at[0] + ε, at[1] + ε]) : doc.items;
    let arms = 0;
    for (const o of local) {
      if (selected.has(o.id) || isImplicitWire(o)) continue;
      if (o.kind === "wire") {
        if (isZeroLengthWire(o)) {
          if (same(o.points[0], at)) return false;
          continue;
        }
        arms += wireArms(at, o.points);
        if (arms > maxArms) return false;
      } else if (o.kind !== "junction" && terminalContacts(o, defs).some(p => same(p, at))) return false;
    }
    return true;
  }
  // Zero-length implicitNet wires sitting on pins of `targets` (items or IDs) on a schematic sheet.
  // With `lone: true` (default, for deletion), omits wires still shared with a remaining stationary contact or wire.
  function implicitPinWires(doc, defs, targets, options = {}) {
    if (doc?.kind !== "schematic") return [];
    const list = Array.isArray(targets) ? targets : [...(targets || [])];
    const byId = list.some(t => typeof t === "string") ? new Map(doc.items.map(i => [i.id, i])) : null;
    const ids = new Set(list.map(t => typeof t === "string" ? t : t?.id).filter(Boolean));
    const parts = list.map(t => typeof t === "string" ? byId.get(t) : t).filter(i => i?.kind === "part");
    if (!parts.length) return [];
    const selected = options.selected || ids, lone = options.lone !== false, query = options.query;
    const pinMap = new Map();
    for (const part of parts) {
      for (const {at} of pins(part, defs.get(part.def), "schematic")) pinMap.set(pointKey(at), at);
    }
    if (!pinMap.size) return [];
    const found = new Set(), ε = wireContactTolerance;
    if (query) {
      for (const at of pinMap.values()) {
        for (const o of query([at[0] - ε, at[1] - ε, at[0] + ε, at[1] + ε])) {
          if (!selected.has(o.id) && isImplicitWire(o) && same(o.points[0], at)) found.add(o);
        }
      }
    } else {
      for (const o of doc.items) {
        if (!selected.has(o.id) && isImplicitWire(o) && pinMap.has(pointKey(o.points[0]))) found.add(o);
      }
    }
    if (!found.size || !lone) return [...found];
    const cache = new Map();
    return [...found].filter(w => {
      const k = pointKey(w.points[0]);
      if (!cache.has(k)) cache.set(k, implicitExclusive(doc, defs, w.points[0], selected, query, 0));
      return cache.get(k);
    });
  }
  // A stationary contact touched by a stretched excursion needs no keep-out stop if a
  // stationary wire already bridges it back to the authored path.
  function filterBridgedStops(wire, stops, localWires, seeds = []) {
    const old = wireStretchState(wire);
    if (!old || !localWires.length) return;
    const onBase = [], offBase = [];
    for (const p of stops.values()) (onWirePath(p, old.base) ? onBase : offBase).push(p);
    for (const p of seeds) if (p && onWirePath(p, old.base)) onBase.push(p);
    if (!onBase.length || !offBase.length) return;
    const reached = new Map(onBase.map(p => [pointKey(p), p]));
    const queue = [...onBase], remaining = new Set(localWires);
    for (let i = 0; i < queue.length; i++) {
      const q = queue[i];
      for (const w of remaining) {
        if (!onWirePath(q, w.points)) continue;
        remaining.delete(w);
        for (const v of wireVertices(w.points)) if (!reached.has(pointKey(v))) { reached.set(pointKey(v), v); queue.push(v); }
        for (const p of offBase) if (!reached.has(pointKey(p)) && onWirePath(p, w.points)) { reached.set(pointKey(p), p); queue.push(p); }
        for (const w2 of remaining) for (const v2 of wireVertices(w2.points)) if (!reached.has(pointKey(v2)) && onWirePath(v2, w.points)) {
          reached.set(pointKey(v2), v2); queue.push(v2);
        }
      }
    }
    for (const p of offBase) if (reached.has(pointKey(p))) stops.delete(pointKey(p));
  }
  // `points` without the stretch at either end that runs along one of `wires`; [] when nothing else is left.
  function clearOfWires(points, wires) {
    const trim = path => {
      for (let on = true; on && path.length > 1;) {
        const [a, b] = path, length = Math.hypot(b[0] - a[0], b[1] - a[1]), ε = wireContactTolerance;
        const [ux, uy] = length ? [(b[0] - a[0]) / length, (b[1] - a[1]) / length] : [0, 0];
        // How far along this leg a wire that covers its start reaches.
        let reach = 0;
        for (const {points: q} of wires) for (let n = 1; n < q.length; n++) {
          const [s, t] = [q[n - 1], q[n]].map(([x, y]) => ({along:(x - a[0]) * ux + (y - a[1]) * uy, off:Math.abs((x - a[0]) * uy - (y - a[1]) * ux)}));
          if (s.off < ε && t.off < ε && Math.min(s.along, t.along) < ε) reach = Math.max(reach, s.along, t.along);
        }
        on = !length || reach > ε;
        if (reach > length - ε) path = path.slice(1);
        else if (on) path = [[a[0] + ux * reach, a[1] + uy * reach].map(v => +v.toFixed(6)), ...path.slice(1)];
      }
      return path.length > 1 ? path : [];
    };
    return trim(trim(points.slice()).reverse()).reverse();
  }
  // `lines`: the points where buses and signal harnesses meet what moves; those lines follow as wires do.
  /** @param {SchematicAttachmentOptions} [options] */
  function schematicAttachments(doc, defs, terminals, selected, options = {}) {
    const {query, lines = []} = options;
    const routed = new Map(), dots = [], branches = [], implicits = [];
    /** @param {number[]} box */
    const around = ([x0, y0, x1, y1]) => {
      const ε = wireContactTolerance;
      return query ? query([x0 - ε, y0 - ε, x1 + ε, y1 + ε]) : doc.items;
    };
    const stationary = item => !selected.has(item.id);
    const contacts = new Map();
    const of = item => {
      if (!contacts.has(item)) contacts.set(item, terminalContacts(item, defs));
      return contacts.get(item);
    };
    for (const at of new Map(terminals.map(p => [pointKey(p), p])).values()) {
      const [x, y] = at, local = around([x, y, x, y]).filter(stationary);
      const incident = [], junctions = [], implicit = [];
      let arms = 0, stationaryContact = false;
      for (const item of local) {
        if (item.kind === "wire") {
          const n = wireArms(at, item.points);
          if (n) {incident.push(item); arms += n;}
          else if (isImplicitWire(item) && same(item.points[0], at)) implicit.push(item);
          else if (isZeroLengthWire(item) && same(item.points[0], at)) stationaryContact = true;
        } else if (of(item).some(p => same(p, at))) {
          if (item.kind === "junction") junctions.push(item);
          else stationaryContact = true;
        }
      }
      if (arms > 1 || stationaryContact) {
        branches.push({at, fixed: junctions.length ? [junctions[0].x, junctions[0].y] : at, incident});
      } else {
        // A dot or implicit power join at the head of a single outgoing wire (or alone on the pin) belongs to the moving terminal.
        for (const dot of junctions) dots.push({dot, at, original:[dot.x, dot.y]});
        for (const wire of implicit) implicits.push({wire, at, original:wire.points});
        if (incident.length) {
          const wire = incident[0];
          if (!routed.has(wire)) routed.set(wire, {wire, ends: [null, null]});
          const end = same(wire.points[0], at) ? 0 : 1;
          routed.get(wire).ends[end] = at;
        }
      }
    }
    for (const at of lines) for (const line of around([...at, ...at])) {
      if (line.kind !== "bus" && line.kind !== "signalharness" || !stationary(line)) continue;
      const arms = wireArms(at, line.points), end = [0, line.points.length - 1].findIndex(n => same(line.points[n], at));
      if (arms === 1 && end >= 0) {
        if (!routed.has(line)) routed.set(line, {wire:line, ends:[null, null]});
        routed.get(line).ends[end] = at;
      } else if (arms) branches.push({at, fixed:at, incident:[line]});
    }
    for (const r of routed.values()) {
      const points = r.wire.points, stops = new Map();
      const add = p => {
        if (!r.ends.some(end => end && same(p, end)) && onWirePath(p, points)) stops.set(pointKey(p), p);
      };
      const box = bounds(points), ε = wireContactTolerance, localWires = [], old = wireStretchState(r.wire);
      const overlaps = w => {
        const b = w.points?.length >= 2 && bounds(w.points);
        return !!b && b[2] >= box[0] - ε && b[0] <= box[2] + ε && b[3] >= box[1] - ε && b[1] <= box[3] + ε;
      };
      for (const item of around(box)) if (item !== r.wire && stationary(item)) {
        if (item.kind === "wire") {
          if (old && !routed.has(item) && !isZeroLengthWire(item) && overlaps(item)) localWires.push(item);
          wireVertices(item.points).forEach(add);
          for (const p of wireVertices(points)) if (onWirePath(p, item.points)) add(p);
        } else (r.wire.kind === "wire" ? of(item) : item.points || Sem.hotspots(item).concat([[item.x, item.y]])).forEach(add);
      }
      filterBridgedStops(r.wire, stops, localWires);
      r.session = wireStretch(r.wire, [...stops.values()]);
    }
    const affected = [...routed.keys(), ...dots.map(d => d.dot), ...implicits.map(w => w.wire)];
    return {affected, get linked() {return routed.size + dots.length + branches.length + implicits.length;}, apply(targetFor, turn = undefined) {
      let structural = false;
      locks.automatic("attached", affected);
      for (const {session, ends} of routed.values()) {
        session.apply(ends[0] && targetFor(ends[0]), ends[1] && targetFor(ends[1]), turn);
      }
      for (const {dot, at, original} of dots) {
        const p = targetFor(at);
        [dot.x, dot.y] = p && !same(at, p) ? p : original;
      }
      for (const {wire, at, original} of implicits) {
        const p = targetFor(at);
        wire.points = p && !same(at, p) ? [p.slice(), p.slice()] : original;
      }
      for (const branch of branches) {
        const {at, fixed, incident} = branch;
        const dest = targetFor(at);
        // A terminal landing back on an original arm already has a connection there.
        const needsLead = dest && !same(dest, at) && !incident.some(w => onWirePath(dest, w.points));
        if (needsLead && !branch.wire) {
          const paint = incident[0]?.schPaint;
          const wire = {id:id(), kind:incident[0]?.kind || "wire", points:[fixed, fixed], ...(paint && {schPaint:{...paint}})};
          branch.wire = wire;
          branch.session = wireStretch(wire, [], {spur:true});
          doc.items.push(wire); affected.push(wire);
          structural = true;
        }
        branch.session?.apply(null, needsLead ? dest : null);
      }
      return structural ? null : affected;
    },
    // Routes the follower wires in `only` afresh, one after another; false at the first that finds no way.
    reroute(targetFor, route, {only, far = false, reverse = false}) {
      const legs = [...[...routed.values()].map(r => ({...r, ends:r.ends.map(end => end && targetFor(end))})),
        ...branches.filter(b => b.wire).map(b => ({wire:b.wire, session:b.session, ends:[null, targetFor(b.at)]}))]
        .filter(r => only.has(r.wire)).map(r => r.session.retract(...r.ends, far));
      return (reverse ? legs.reverse() : legs).every(leg => leg(route));
    }, finish() {
      locks.automatic("attached", affected);
      const collapsed = new Set(), was = new Map();
      const drop = () => {
        let next = 0;
        for (const item of doc.items) if (!collapsed.has(item)) doc.items[next++] = item;
        doc.items.length = next;
      };
      for (const r of [...routed.values(), ...branches]) if (r.session?.spur && r.wire && r.wire.points.every(p => same(p, r.wire.points[0]))) collapsed.add(r.wire);
      if (collapsed.size) drop();
      // A lead gives up the stretch it shares with another wire, unless a net would change.
      for (const {wire: lead} of branches) if (lead?.kind === "wire" && !collapsed.has(lead)) {
        const points = clearOfWires(lead.points, doc.items.filter(i => i.kind === "wire" && i !== lead));
        if (!exactWirePoints(points, lead.points)) {was.set(lead, lead.points); lead.points = points;}
      }
      if (was.size) {
        const nets = points => pinGroups(doc.items.map(i => was.has(i) ? {...i, points:points(i)} : i).filter(i => i.kind !== "wire" || i.points.length), defs);
        if (sameGroups(nets(i => was.get(i)), nets(i => i.points))) for (const lead of was.keys()) {if (!lead.points.length) collapsed.add(lead);}
        else {for (const [lead, points] of was) lead.points = points; was.clear();}
        drop();
      }
      return !!(collapsed.size || was.size);
    }};
  }
  // Power ports, ports, off sheet connectors, net labels and directives alone on a part's pin turn with it. wired:true
  // also takes those that share the pin only with each other and with wires that end there.
  const tagKinds = new Set([...netTagKinds, "directive"]);
  function pinTags(doc, defs, item, selected = new Set([item.id]), query, wired = false) {
    const ε = wireContactTolerance, out = [];
    for (const {at} of pins(item, defs.get(item.def), "schematic")) {
      const near = query ? query([at[0] - ε, at[1] - ε, at[0] + ε, at[1] + ε]) : doc.items;
      const on = o => o.kind === "wire" ? onWirePath(at, o.points) : terminalContacts(o, defs).some(p => same(p, at));
      const leaves = o => wired && (tagKinds.has(o.kind) || o.kind === "junction" || o.kind === "wire" && wireArms(at, o.points) === 1);
      for (const t of near) if (tagKinds.has(t.kind) && !t.locked && !selected.has(t.id) && !out.includes(t) && on(t) && !near.some(o => o !== t && o !== item && !isImplicitWire(o) && !leaves(o) && on(o))) out.push(t);
    }
    return out;
  }
  // What shares a net on a schematic, over the pins, everything that names or leads a net and the names themselves
  // ("=SDA"), which lead on to other sheets (connectivity's nodes), except the keys in `without`: key -> the first
  // key of its net.
  function pinGroups(items, defs, without = new Set()) {
    const nodes = [], nets = new Map(), out = new Map();
    connectivity({kind:"schematic", items}, defs, nodes);
    for (const [key, net] of nodes) if (!without.has(key)) {if (!nets.has(net)) nets.set(net, []); nets.get(net).push(key);}
    for (const group of nets.values()) {group.sort(); for (const pin of group) out.set(pin, group[0]);}
    return out;
  }
  const sameGroups = (a, b) => [...a].every(([pin, first]) => (b.get(pin) ?? pin) === first) && [...b].every(([pin, first]) => (a.get(pin) ?? pin) === first);
  // Contacts of stationary objects along a wire, other than its ends, that a stretch must keep.
  function wireTaps(items, defs, wire, moving, routed = null, fixedEnds = null) {
    const points = wire.points, ends = [points[0], points.at(-1)], stops = new Map(), box = bounds(points);
    if (!box) return [];
    const ε = wireContactTolerance, localWires = [], old = wireStretchState(wire);
    const add = p => {if (!ends.some(end => same(p, end)) && onWirePath(p, points)) stops.set(pointKey(p), p);};
    for (const o of items) {
      if (o.id === wire.id || moving.has(o.id)) continue;
      if (o.kind === "wire") {
        const b = o.points?.length >= 2 && bounds(o.points);
        if (!b || b[0] > box[2] + ε || b[2] < box[0] - ε || b[1] > box[3] + ε || b[3] < box[1] - ε) continue;
        if (old && !routed?.has(o.id) && !isZeroLengthWire(o)) localWires.push(o);
        wireVertices(o.points).forEach(add);
        for (const p of wireVertices(points)) if (onWirePath(p, o.points)) add(p);
      } else if (o.kind === "part" || o.kind === "junction" || tagKinds.has(o.kind) || Sem.KINDS.has(o.kind)) terminalContacts(o, defs).forEach(add);
    }
    filterBridgedStops(wire, stops, localWires, fixedEnds ?? ends);
    return [...stops.values()];
  }
  // avoidPinShorts keeps pin nets through a turn: leads avoid other pins, pin tags follow
  // (callers passing `wires` list the tags there), and when the routed wires would still join
  // or split nets, the plain stretch is used if it keeps them.
  /** @param {{defs?: Map<string, Definition>, query?: (box: Box) => Item[], avoidPinShorts?: boolean, selected?: Iterable<string>}} [options] */
  function transformPart(doc, item, def, change, wires, options = {}) {
    const {defs = new Map([[item.def, def]]), query, avoidPinShorts = true, selected} = options;
    if (doc.kind !== "schematic") {Object.assign(item, change); return [item];}
    const before = pins(item, def, doc.kind);
    const angle = item.angle || 0, mirror = !!item.mirror;
    const turns = avoidPinShorts && ("mirror" in change && !!change.mirror !== mirror || "angle" in change && (change.angle || 0) !== angle);
    const chosen = selected ? new Set([item.id, ...selected]) : new Set([item.id]);
    // Without the whole library a tag on a pin of another part looks alone.
    const tags = turns && options.defs && !wires ? pinTags(doc, defs, item, chosen, query) : [];
    const edges = wires ? null : schematicAttachments(doc, defs, before.map(p => p.at), new Set([...chosen, ...tags.map(t => t.id)]), {query});
    Object.assign(item, change);
    const after = pins(item, def, doc.kind);
    const moved = new Map(before.map((p, i) => [pointKey(p.at), after[i].at]));
    const turn = avoidPinShorts ? {pins: [...moved.values()], step: Math.max(doc.grid || 1.27, 1.27) * 2} : undefined;
    const carry = t => {const to = moved.get(pointKey([t.x, t.y])); return to && !same(to, [t.x, t.y]) && ([t.x, t.y] = to);};
    // Some callers supply detached wire copies or an explicit subset, e.g. a mirror
    // operation that transforms the selection's own wires separately. Those wires keep
    // their taps (contacts along them) as the attached ones do.
    const target = p => {const to = moved.get(pointKey(p)); return to && !same(to, p) ? to : null;};
    const moving = new Set([...chosen, ...(wires || []).filter(w => tagKinds.has(w.kind)).map(t => t.id)]);
    const sessions = [], implicitCandidates = [], implicitMoves = [];
    for (const wire of wires || []) if (wire.kind === "wire") {
      if (isZeroLengthWire(wire)) {
        if (isImplicitWire(wire)) {
          const to = target(wire.points[0]);
          if (to) implicitCandidates.push({wire, at:wire.points[0], to});
        }
        continue;
      }
      const start = target(wire.points[0]), end = target(wire.points.at(-1));
      if (start || end) sessions.push({wire, old:wire.points, start, end});
    }
    for (const c of implicitCandidates) {
      const movingAt = new Set(moving);
      for (const s of sessions) {
        if ((s.start && same(s.old[0], c.at) || s.end && same(s.old.at(-1), c.at)) && wireArms(c.at, s.old) === 1) movingAt.add(s.wire.id);
      }
      if (implicitExclusive(doc, defs, c.at, movingAt, query, 0)) implicitMoves.push(c);
    }
    // Pin nets before the turn (copies stand for the objects they replace, unchanged so far).
    const groups = turns && (tags.length || edges?.linked || sessions.length || implicitMoves.length) ? pinGroups(doc.items, defs) : null;
    const routedIds = new Set(sessions.map(s => s.wire.id));
    for (const s of sessions) {
      const fixedEnds = [...(!s.start ? [s.old[0]] : []), ...(!s.end ? [s.old.at(-1)] : [])];
      s.session = wireStretch(s.wire, wireTaps(doc.items, defs, s.wire, moving, routedIds, fixedEnds));
    }
    tags.forEach(carry);
    const carried = new Set((wires || []).filter(t => tagKinds.has(t.kind) && carry(t)));
    locks.automatic("attached", [...sessions, ...implicitMoves].map(s => s.wire));
    for (const m of implicitMoves) m.wire.points = [m.to.slice(), m.to.slice()];
    const route = lead => {
      edges?.apply(p => moved.get(pointKey(p)), lead);
      for (const {start, end, session} of sessions) session.apply(start, end, lead);
    };
    route(turn);
    if (groups) {
      const copies = new Map([item, ...(wires || [])].map(o => [o.id, o]));
      const now = () => pinGroups(doc.items.map(o => copies.get(o.id) || o), defs);
      if (!sameGroups(groups, now())) {
        route(undefined);
        if (!sameGroups(groups, now())) route(turn);
      }
    }
    if (edges) {
      edges.finish();
      return [item, ...edges.affected, ...tags];
    }
    const changed = [item], routed = new Map(sessions.map(s => [s.wire, s.old]));
    const movedImplicit = new Set(implicitMoves.map(m => m.wire));
    for (const wire of wires) {
      if (carried.has(wire) || movedImplicit.has(wire)) {changed.push(wire); continue;}
      if (wire.kind !== "wire") continue;
      const old = routed.get(wire) || wire.points;
      if (!routed.has(wire) && old.some((p, i) => i && same(p, old[i - 1]))) {
        const cleaned = old.filter((p, i) => !i || !same(p, old[i - 1]));
        if (cleaned.length > 1) wire.points = cleaned;
      }
      if (wire.points !== old) changed.push(wire);
    }
    return changed;
  }
  function validOutline(pts) {
    if(!Array.isArray(pts)||pts.length<3)return false;
    let sum=0;
    for(let i=0;i<pts.length;i++){const a=pts[i],b=pts[(i+1)%pts.length];sum+=a[0]*b[1]-a[1]*b[0];}
    return Math.abs(sum)>1e-9;
  }
  const allowedItems=new Set(["part","wire","track","graphic","label","netlabel","junction","via","pad","polygon",
    "power","port","offsheet","sheetsymbol","bus","busentry","harnessconnector","signalharness","noerc","directive","textframe","image","imageMarkup","compilemask","blanket"]);
  const pcbTextJustifications=new Set(["top-left","middle-left","bottom-left","top-center","center","bottom-center","top-right","middle-right","bottom-right"]);
  const xy = v => typeof v==="number" && Number.isFinite(v) && Math.abs(v)<1e8;
  const point = p => Array.isArray(p)&&p.length===2&&p.every(xy);
  const str = s => typeof s==="string";
  const obj = v => v!==null && typeof v==="object" && !Array.isArray(v);
  // Variant metadata is needed before the editor and output packages load.
  const variants = (() => {
    const LIMIT = Object.freeze({variants: 64, name: 80, description: 1000, parts: 100000, params: 200, key: 300, text: 1000});
    const sameName = (a, b) => upper(a) === upper(b);
    function bad(msg) { throw Error("Assembly variants: " + msg); }
    function checkParams(p, where) {
      if (!obj(p)) bad(where + " parameters must be an object.");
      const keys = Object.keys(p);
      if (keys.length > LIMIT.params) bad(where + " has too many parameters.");
      for (const k of keys) {
        if (!k || k.length > LIMIT.name) bad(where + " has an invalid parameter name.");
        if (p[k] !== null && !str(p[k]) || str(p[k]) && p[k].length > LIMIT.text) bad(where + " parameter " + k + " must be text or null.");
      }
    }
    // Forward compatibility: in a project from a newer minor format (WaffleCompat marks project.variants
    // with this symbol while it validates such a file; setParts reads project.atriumCompat), fields this
    // build doesn't know are kept as they are instead of refused. In this format they are still invalid.
    const NEWER = Symbol.for("atrium.compat.newer");
    function checkEntry(e, where, lenient) {
      if (!obj(e)) bad(where + " must be an object.");
      if (!lenient) for (const k of Object.keys(e)) if (!["fitted", "alternate", "params"].includes(k)) bad(where + " has the unknown field " + k + ".");
      if (e.fitted != null && typeof e.fitted !== "boolean") bad(where + " fitted must be true or false.");
      if (e.alternate != null) {
        const a = e.alternate;
        if (!obj(a)) bad(where + " alternate must be an object.");
        if (!lenient) for (const k of Object.keys(a)) if (!["def", "value", "params"].includes(k)) bad(where + " alternate has the unknown field " + k + ".");
        if (a.def != null && (!str(a.def) || !a.def || a.def.length > LIMIT.key)) bad(where + " alternate def must be a library ID.");
        if (a.value != null && (!str(a.value) || a.value.length > LIMIT.text)) bad(where + " alternate value must be text.");
        if (a.params != null) checkParams(a.params, where + " alternate");
      }
      if (e.params != null) checkParams(e.params, where);
    }
    function validate(list) {
      if (!Array.isArray(list)) bad("project.variants must be a list.");
      if (list.length > LIMIT.variants) bad("at most " + LIMIT.variants + " variants are supported.");
      const ids = new Set(), names = new Set(), lenient = !!list[NEWER];
      for (const v of list) {
        if (!obj(v)) bad("each variant must be an object.");
        if (!str(v.id) || !v.id || v.id.length > LIMIT.key || ids.has(v.id)) bad("each variant needs a unique id.");
        ids.add(v.id);
        if (!str(v.name) || !clean(v.name) || v.name.length > LIMIT.name) bad("each variant needs a name of at most " + LIMIT.name + " characters.");
        const n = upper(v.name);
        if (names.has(n)) bad("two variants are called " + v.name + ".");
        names.add(n);
        if (v.description != null && (!str(v.description) || v.description.length > LIMIT.description)) bad(v.name + " has an invalid description.");
        if (v.parts != null) {
          if (!obj(v.parts)) bad(v.name + " parts must be an object.");
          const keys = Object.keys(v.parts);
          if (keys.length > LIMIT.parts) bad(v.name + " lists too many parts.");
          for (const k of keys) { if (!k || k.length > LIMIT.key) bad(v.name + " has an invalid part key."); checkEntry(v.parts[k], v.name + " part " + k, lenient); }
        }
        if (!lenient) for (const k of Object.keys(v)) if (!["id", "name", "description", "parts"].includes(k)) bad(v.name + " has the unknown field " + k + ".");
      }
      return list;
    }

    const list = project => Array.isArray(project?.variants) ? project.variants.filter(v => obj(v) && str(v.id)) : [];
    // Legacy release jobs store names. Active selections and pinned jobs store IDs.
    const byName = (project, name) => str(name) && list(project).find(v => sameName(v.name, name)) || null;
    function find(project, ref) {
      const id = obj(ref) ? ref.id : ref;
      if (!str(id) || !id || !Array.isArray(project?.variants)) return null;
      for (const v of project.variants) if (obj(v) && v.id === id) return v;
      return str(ref) ? byName(project, ref) : null;
    }
    function requireVariant(project, requested, v) {
      if (!v) throw Error("There is no assembly variant called " + (obj(requested) ? requested.name || requested.id : requested) + ". Variants: " +
        (list(project).map(x => x.name).join(", ") || "none") + ".");
      return v;
    }
    const named = (project, name) => requireVariant(project, name, byName(project, name));
    // The variant an output uses. undefined: the active one; null or "": the base design.
    function current(project, requested) {
      if (project?.variantApplied !== undefined) return null; // already resolved by apply()
      if (requested === undefined) return project?.activeVariant ? find(project, {id: project.activeVariant}) : null;
      if (requested === null || requested === "") return null;
      return requireVariant(project, requested, find(project, requested));
    }
    // An output that follows the active variant uses the base design when that variant is gone, and says so with this text.
    const lost = project => project?.activeVariant && project.variantApplied === undefined && !current(project) ?
      "The active assembly variant no longer exists. The base design was used." : "";
    // variants.js makes the resolved design an output reads. Without it an output of a variant refuses:
    // the base design is a different product.
    function outputVariant(project, requested) {
      const v = current(project, requested);
      if (v && !Host.get("variants")) throw Error("Load assembly variants before generating this output.");
      return v;
    }
    function forOutput(project, requested) {
      outputVariant(project, requested);
      return Host.get("variants")?.forOutput(project, requested) ?? project;
    }
    return Object.freeze({LIMIT, sameName, checkEntry, validate, list, byName, named, find, current, lost, outputVariant, forOutput});
  })();
  const notebookKinds = new Set(["richtext", "math", "calculation", "widget", "imageMarkup",
    "notesLayer", "sticky", "callout", "reviewItem", "inkStroke"]);
  function notebookItemKind(item) {
    if (notebookKinds.has(item?.kind)) return item.kind;
    if (item?.kind === "image") return item.asset ? "image" : null;
    if (item?.kind !== "textframe") return null;
    if (item.sticky != null) return "sticky";
    if (item.callout != null) return "callout";
    if (item.ink != null) return "inkStroke";
    if (item.widget != null) return "widget";
    if (item.calculation != null) return "calculation";
    if (item.math === true) return "math";
    return item.richText != null ? "richtext" : null;
  }
  function isRichTextFrame(item) {
    if (item?.kind !== "textframe") return false;
    return !!(notebookItemKind(item) || item.sketch || item.reviewChecklist || item.notebook);
  }
  function isNoteTextFrame(item) {
    return item?.kind === "textframe" && !!(item.note || item.sticky != null || item.callout != null || item.ink != null);
  }
  // Sheet image records use integer millionths of the full oriented image.
  // Validation is shared by the renderer, the worker and the headless reader.
  const notebookImage = (() => {
    const MEDIA = new Set(["image/heic","image/heif","image/jpeg","image/png","image/webp","image/svg+xml","image/gif"]);
    const PDF = new Set(["application/pdf"]);
    const uv = n => Number.isInteger(n) && n >= 0 && n <= 1000000;
    const pair = p => Array.isArray(p) && p.length === 2 && p.every(uv);
    function validMark(m) {
      return str(m.imageId) && m.imageId.length>0 && m.imageId.length<=1024 &&
        ["arrow","ellipse","box","highlight","text"].includes(m.shape) && pair(m.at) && pair(m.to) &&
        uv(m.width) && m.width>0 && /^#[0-9a-f]{6}$/i.test(m.colour) &&
        (!m.points || m.shape==="highlight" && Array.isArray(m.points) && m.points.length<=100000 &&
          m.points.every(p=>Array.isArray(p)&&p.length===3&&uv(p[0])&&uv(p[1])&&Number.isInteger(p[2])&&p[2]>=0&&p[2]<=255)) &&
        (m.richText==null || m.shape==="text" && (str(m.richText) && m.richText.length<=4096 ||
          obj(m.richText) && JSON.stringify(m.richText).length<=65536));
    }
    const extentOK = e => Array.isArray(e) && e.length===2 && e.every(n=>Number.isInteger(n)&&n>0&&n<=100000) && e[0]*e[1]<=120000000;
    const regionOK = r => Array.isArray(r) && r.length===4 && r.every(uv) && r[0]<r[2] && r[1]<r[3];
    const refOK = (r,allowed) => !!r && /^[a-f0-9]{64}$/.test(r.sha256) && Number.isSafeInteger(r.byteLength) && r.byteLength>0 && r.byteLength<=256*1048576 && allowed.has(r.mediaType);
    const displayName = s => str(s) && s.length>0 && s.length<=255 && !/[\\/\u0000-\u001f]/.test(s);
    function valid(i) {
      return refOK(i.asset,MEDIA) && displayName(i.name) && (i.extent===undefined || extentOK(i.extent)) && (!i.crop || regionOK(i.crop)) &&
        [i.x,i.y,i.w,i.h].every(Number.isFinite) && i.w>0 && i.h>0 && (i.angle==null||Number.isFinite(i.angle)) &&
        [i.caption,i.alt].every(s=>s==null || str(s) && s.length<=4096) &&
        (!i.clip || i.asset.mediaType==="image/png" && refOK(i.clip.source,PDF) && displayName(i.clip.name) &&
          Number.isInteger(i.clip.page) && i.clip.page>=1 && i.clip.page<=100000 && regionOK(i.clip.region));
    }
    return Object.freeze({MEDIA,valid,validMark,extentOK,regionOK,displayName,refOK});
  })();
  const validPathArc = s => s?.kind === "arc" && point(s.c) && xy(s.r) && s.r > 0 && xy(s.start) && xy(s.end) && typeof s.ccw === "boolean";
  function validInfinitePdfOptions(options,lenient=false){
    if(!obj(options))return true;
    const {infiniteLayout:layout,infiniteScale:scale}=options;
    const known=layout===undefined||["fit","frames","tile"].includes(layout);
    return (known||lenient&&str(layout)&&layout.length<=64)&&(scale===undefined||Number.isFinite(scale)&&scale>0);
  }
  function *validationSteps(p, {normalize=true, scoped=null}={}) {
    // Forward compatibility (docs/format-versioning.md): in a file from a newer version, a value a known
    // field may take there (an enum value, a frame shape kind) is accepted and kept; renderers fall back.
    const lenient=!!(p&&typeof p==="object"&&p.atriumCompat&&(p.atriumCompat.newer||p.atriumCompat.readOnly));
    const invalid=()=>{throw Error("Invalid Waffle editor model.");};
    if(!obj(p)||p.format!=="atrium"||p.version!==1||!str(p.name)||!Array.isArray(p.library)||!Array.isArray(p.documents)||!p.documents.length&&!Object.keys(p).some(k=>k.startsWith("assembly.")))invalid();
    if(normalize)WaffleLayers.readProject(p);
    if(p.importNotes!=null&&(!Array.isArray(p.importNotes)||!p.importNotes.every(str)))invalid();
    if(p.rules!=null&&!obj(p.rules))invalid();
    if(p.signals!=null&&!obj(p.signals))invalid();
    const validatorContext={invalid,lenient,normalize};
    if(p.multichannel!=null&&(typeof p.multichannel!=="object"||Array.isArray(p.multichannel)))invalid();
    if(p.layoutBlocks!=null&&!Array.isArray(p.layoutBlocks))invalid();
    if(p.outputJobs!=null){
      if(!Array.isArray(p.outputJobs)||p.outputJobs.length>100||!p.outputJobs.every(j=>obj(j)&&str(j.name)&&j.name.trim()&&j.name.length<=80&&Array.isArray(j.outputs)&&j.outputs.length<=64))invalid();
      for(const job of p.outputJobs)if(job.outputs.some(o=>o?.kind==="pdf"&&!validInfinitePdfOptions(o.options,lenient)))invalid();
    }
    if(p.bomViews!=null&&(!Array.isArray(p.bomViews)||p.bomViews.length>200||!p.bomViews.every(v=>obj(v)&&str(v.name)&&v.name.length<=80)))invalid();
    for(let k=0;k<projectValidators.length;k++)projectValidators[k](p,validatorContext);
    if(p.variants!=null) variants.validate(p.variants);
    if(p.activeVariant!=null&&(!str(p.activeVariant)||p.activeVariant.length>variants.LIMIT.key))invalid();
    if(p.revision!=null||p.revisions!=null||p.revisionStore!=null) globalThis.WaffleRevisionRecord.validate(p);
    const ids=new Set(),defs=new Map();
    let count=0;
    if(p.sourceDrillPlots!=null){
      if(!Array.isArray(p.sourceDrillPlots))invalid();
      for(const r of p.sourceDrillPlots){
        if(!obj(r)||!str(r.board)||(r.size!==null&&(!Number.isFinite(r.size)||r.size<=0)))invalid();
        if(++count%128===0)yield;
      }
    }
    function identity(v){if(!obj(v)||!str(v.id)||!v.id||ids.has(v.id))invalid();ids.add(v.id);}
    function pos(v){if(!xy(v.x)||!xy(v.y)||(v.angle!=null&&!xy(v.angle)))invalid();}
    function points(v){if(!Array.isArray(v)||!v.every(point))invalid();}
    // Validate saved Altium geometry even when the drawing and 3D modules are still lazy.
    function futureGeometry(){
      if(normalize&&p.atriumCompat?.readOnly)p.atriumCompat.lossless=false;
    }
    function contour(v, future=false){
      if(!Array.isArray(v)||!v.length||v.length>1e6)invalid();
      for(const g of v){
        if(!obj(g))invalid();
        if(g.kind==="line"){if(!point(g.a)||!point(g.b))invalid();}
        else if(g.kind==="arc"){if(!validPathArc(g))invalid();}
        else if(!future||!str(g.kind)||!g.kind)invalid();
        else futureGeometry();
      }
    }
    function region(v){
      if(!obj(v))invalid();
      // In a newer project the shape renderer uses the saved points if the native contour is unknown.
      if(lenient&&Number.isInteger(v.version)&&v.version>1){futureGeometry();return;}
      if(v.version!==1||!Array.isArray(v.cutouts)||(v.sig!=null&&!str(v.sig)))invalid();
      contour(v.contour,lenient);
      for(const ring of v.cutouts)contour(ring,lenient);
    }
    function keepout(v){
      if(v.keepoutRestrictions!=null&&(!Number.isInteger(v.keepoutRestrictions)||v.keepoutRestrictions<0||v.keepoutRestrictions>31))invalid();
      if(v.planeVoid!=null&&typeof v.planeVoid!=="boolean")invalid();
      if(v.mcadZ!=null&&(!Array.isArray(v.mcadZ)||v.mcadZ.length!==2||!xy(v.mcadZ[0])||(v.mcadZ[1]!=null&&!xy(v.mcadZ[1]))))invalid();
      if(v.mcadVolume!=null&&typeof v.mcadVolume!=="boolean")invalid();
    }
    function sourceText(v){
      const box=v.sourceTextBox,group=box?.letterSet;
      if(group!=null&&(!Number.isSafeInteger(group)||group<0))invalid();
      if(box?.writingOffset!=null&&!point(box.writingOffset))invalid();
      if(box?.sourceJustify!=null&&!pcbTextJustifications.has(box.sourceJustify)){
        if(!lenient||!str(box.sourceJustify)||!box.sourceJustify.length||box.sourceJustify.length>64)invalid();
        futureGeometry();
      }
    }
    function* encoded(v,cap=Infinity){
      if(!str(v)||!v.length||v.length%4)invalid();
      const end=v.length-(v.endsWith("==")?2:v.endsWith("=")?1:0),bytes=v.length/4*3-(v.length-end);
      if(bytes>cap)invalid();
      for(let i=0;i<end;i+=65536){
        if(/[^A-Za-z0-9+/]/.test(v.slice(i,Math.min(i+65536,end))))invalid();
        if(end>65536)yield;
      }
      return bytes;
    }
    function* letterSets(v){
      if(!Array.isArray(v))invalid();
      for(const table of v){
        if(!obj(table))invalid();
        for(const [ch,row] of Object.entries(table)){
          // Embedded fonts can supply supplementary characters as well as the native BMP records.
          if(!/^(0|[1-9][0-9]{0,6})$/.test(ch)||+ch>0x10ffff||!Array.isArray(row)||row.length!==2||
            !Number.isInteger(row[0])||row[0]<-2147483648||row[0]>2147483647)invalid();
          yield* encoded(row[1]);
          if(++count%128===0)yield;
        }
        if(++count%128===0)yield;
      }
    }
    function* assets(v){
      if(!Array.isArray(v))invalid();
      const byId=new Map(),one=32*1048576;let bytes=0;
      for(const a of v){
        if(!obj(a)||!str(a.id)||!a.id||byId.has(a.id)||!str(a.file))invalid();
        if(a.checksum!=null&&(!Number.isInteger(a.checksum)||a.checksum<0||a.checksum>0xffffffff))invalid();
        if([a.zlib,a.stepText,a.assetId].filter(x=>x!=null).length>1)invalid();
        if(a.assetId!=null&&(!str(a.assetId)||!a.assetId))invalid();
        byId.set(a.id,a);
        if(a.zlib!=null)bytes+=yield* encoded(a.zlib,one);
        if(a.stepText!=null){
          if(!str(a.stepText)||!a.stepText.length||a.stepText.length>one)invalid();
          bytes+=a.stepText.length;
        }
        if(bytes>2*one)invalid();
        if(++count%128===0)yield;
      }
      for(const a of v)if(a.assetId!=null){
        const target=byId.get(a.assetId);
        if(!target||target.zlib==null&&target.stepText==null)invalid();
      }
    }
    function* bodies(v){
      if(!Array.isArray(v))invalid();
      const side=s=>s==="Top"||s==="Bottom";
      for(const b of v){
        if(!obj(b)||!["step","extruded","unsupported"].includes(b.type)||!str(b.layer)||!side(b.side)||!side(b.ownerSide)||
          ![b.sourceRecord,b.identifier,b.modelId].every(str)||(b.modelType!=null&&!str(b.modelType))||(b.shapeRecord!=null&&!str(b.shapeRecord))||
          !point(b.at)||![b.angle,b.dz,b.minZ,b.maxZ].every(xy)||!Array.isArray(b.rotation)||b.rotation.length!==3||!b.rotation.every(xy)||
          !Array.isArray(b.rings)||b.rings.length>257)invalid();
        if(b.color!=null&&(!Number.isInteger(b.color)||b.color<0||b.color>0xffffff))invalid();
        if(b.opacity!=null&&(!xy(b.opacity)||b.opacity<0||b.opacity>1))invalid();
        if(b.footprintModel!=null&&typeof b.footprintModel!=="boolean")invalid();
        for(const ring of b.rings){
          if(!Array.isArray(ring)||ring.length<3||ring.length>20000)invalid();
          points(ring);
          if(++count%128===0)yield;
        }
        if(b.contour!=null)contour(b.contour);
        if(++count%128===0)yield;
      }
    }
    function plane(p){
      if(!obj(p.powerPlane)||typeof p.layer!=="string"||!/^Inner /.test(p.layer)||
        !str(p.powerPlane.sourceLayer)||!/^PLANE(?:[1-9]|1[0-6])$/.test(p.powerPlane.sourceLayer))invalid();
      for(const a of [p.powerPlane.pad,p.powerPlane.via])if(a!=null&&
        (!obj(a)||![a.expansion,a.airGap,a.width].every(n=>xy(n)&&n>=0&&n<=1000)||![2,4].includes(a.entries)))invalid();
    }
    function sourceVersion(v){
      if(v===1)return;
      if(!lenient||!Number.isInteger(v)||v<=1)invalid();
      futureGeometry();
    }
    function* bodyGeometry(v){
      if(v.bodyModelVersion!=null)sourceVersion(v.bodyModelVersion);
      if(v.bodyModels!=null)yield* assets(v.bodyModels);
      if(v.bodies3d!=null)yield* bodies(v.bodies3d);
    }
    const drillIndex=n=>Number.isSafeInteger(n)&&n>=0;
    function* drillDrawing(v){
      if(!obj(v)||!Array.isArray(v.tools)||!v.tools.length)invalid();
      for(const t of v.tools){
        if(!obj(t)||(t.mark!==null&&!drillIndex(t.mark))||!Number.isFinite(t.diameter)||t.diameter<=0||
          !Number.isFinite(t.slot)||t.slot<0||!drillIndex(t.hits)||typeof t.plated!=="boolean"||
          (t.slotted!=null&&typeof t.slotted!=="boolean"))invalid();
        if(++count%128===0)yield;
      }
    }
    function schPaint(v){
      if(!obj(v)||(v.size!=null&&(!xy(v.size)||v.size<=0))||(v.angle!=null&&!xy(v.angle)))invalid();
      if(v.type==="port" && (!point(v.offset)||!xy(v.width)||v.width<0||!xy(v.height)||v.height<=0))invalid();
      if(v.type==="power" && (!xy(v.direction)||!xy(v.style)))invalid();
    }
    function sheetDrawing(s){
      if(!obj(s)||!xy(s.width)||s.width<=0||!xy(s.height)||s.height<=0||!xy(s.grid)||s.grid<=0||!Array.isArray(s.frame))invalid();
      for(const art of s.frame){
        if(!obj(art))invalid();
        if(art.kind==="path")points(art.points);
        else if(art.kind==="text"){pos(art);schPaint(art);if(!str(art.text))invalid();}
        else if(!lenient||!str(art.kind))invalid();
      }
    }
    function pinAnnotations(pins){
      if(!Array.isArray(pins))invalid();
      for(const pin of pins){
        if(!obj(pin)||!point(pin.start)||!point(pin.end)||!point(pin.direction)||!str(pin.name)||!str(pin.number))invalid();
        if(pin.nameFont!=null)schPaint(pin.nameFont);if(pin.numberFont!=null)schPaint(pin.numberFont);
        if(pin.nameMargin!=null&&!xy(pin.nameMargin)||pin.numberMargin!=null&&!xy(pin.numberMargin))invalid();
      }
    }
    function itemPaint(v){
      schPaint(v);if(v.ref!=null)schPaint(v.ref);if(v.value!=null)schPaint(v.value);
      if(v.crossReferences!=null){
        if(!Array.isArray(v.crossReferences))invalid();
        for(const c of v.crossReferences){schPaint(c);if(!point(c.at)||!str(c.text)||c.crossReferences!=null)invalid();}
      }
      if(v.parameters!=null){
        if(!obj(v.parameters))invalid();
        for(const p of Object.values(v.parameters)){schPaint(p);if(!point(p.at)||!str(p.text)||(p.caption!=null&&!str(p.caption)))invalid();}
      }
    }
    function* boardLabels(rows){
      if(!Array.isArray(rows))invalid();
      for(const a of rows){
        if(!obj(a) || !(["ref","value"].includes(a.field)||lenient&&str(a.field)&&a.field.length<=64) || !point(a.at) || !xy(a.angle) || !xy(a.size) ||
            a.size<=0 || !str(a.layer) || !a.layer || typeof a.mirrored!=="boolean" ||
            a.upright!=null && typeof a.upright!=="boolean" ||
            a.fontWidth!=null && (!xy(a.fontWidth) || a.fontWidth<=0 || a.fontWidth>=10000))invalid();
        sourceText(a);
        if(++count%128===0)yield;
      }
    }
    function *boardDrawing(d){
      const drawing=d.pcbDrawing;
      if(d.kind!=="pcb" || !obj(drawing) || !obj(drawing.annotations))invalid();
      if(drawing.nativeText!=null&&drawing.nativeText!==true)invalid();
      for(const key in drawing.annotations){
        if(!/^components(?:6)?\/data#\d+$/.test(key))invalid();
        yield* boardLabels(drawing.annotations[key]);
      }
      if(drawing.letterSets!=null)yield* letterSets(drawing.letterSets);
      const validStamp=s=>str(s)&&/^[0-9a-f]{16}$/.test(s);
      if(drawing.sourceHatchSignature!==undefined){
        if(drawing.sourceFill!==true||drawing.pours!==undefined||d.sourcePourSignature!==undefined||!validStamp(drawing.sourceHatchSignature))invalid();
        const sources=new Set(d.items.filter(i=>i?.kind==="polygon").map(i=>i.id));
        if(!d.items.some(i=>i?.kind==="track"&&sources.has(i.sourcePour)))invalid();
        return;
      }
      if(drawing.pours===undefined && d.sourcePourSignature===undefined)return;
      if(!Array.isArray(drawing.pours)||!drawing.pours.length||!validStamp(d.sourcePourSignature))invalid();
      for(const r of drawing.pours){
        if(!obj(r) || !str(r.layer) || !(/^(Top|Bottom|Inner ([1-9]\d?|1[01]\d|12[0-6]))$/.test(r.layer)||lenient&&r.layer.length&&r.layer.length<=64) || !str(r.net) ||
            !Array.isArray(r.bounds) || r.bounds.length!==4 || !r.bounds.every(xy) || r.bounds[0]>r.bounds[2] || r.bounds[1]>r.bounds[3] ||
            !Number.isInteger(r.count) || r.count<1 || r.count>65536 || !str(r.data) || r.data.length%4!==0)invalid();
        // Native records have a 24-bit frame length and 16-bit hole count.
        // Check the base64 envelope without allocating decoded vertex arrays.
        const padding=r.data.endsWith("==")?2:r.data.endsWith("=")?1:0;
        const bytes=r.data.length/4*3-padding,body=r.data.length-padding;
        if(bytes>0xffffff || bytes<r.count*52 || (bytes-r.count*4)%16)invalid();
        for(let i=0;i<body;i+=65536){
          if(!validBase64Slice(r.data,i,Math.min(body,i+65536)))invalid();
          if(body>65536)yield;
        }
        if(++count%128===0)yield;
      }
    }
    function restoredDrawing(s){
      if(!obj(s)||!obj(s.items)||!obj(s.definitions))invalid();
      sheetDrawing(s.sheet);
      for(const style of Object.values(s.items)){
        if(!obj(style)||style.symbol!=null&&!str(style.symbol)||style.fill!=null&&typeof style.fill!=="boolean"||style.closed!=null&&typeof style.closed!=="boolean")invalid();
        if(style.paint!=null)itemPaint(style.paint);
      }
      for(const style of Object.values(s.definitions)){
        if(!obj(style)||!str(style.fingerprint)||!/^[0-9a-f]{64}$/.test(style.fingerprint)||!Array.isArray(style.shapes))invalid();
        for(const paint of style.shapes)if(paint!=null)schPaint(paint);
        pinAnnotations(style.pins);if(style.pinFont!=null)schPaint(style.pinFont);
      }
    }
    const TP_SIDES = new Set(["Top","Bottom","Both"]);
    function padOrVia(v){
      if(v.fabTestpoint!=null&&!TP_SIDES.has(v.fabTestpoint))invalid();
      if(v.assyTestpoint!=null&&!TP_SIDES.has(v.assyTestpoint))invalid();
      if(v.sourceDrillTool!=null&&!drillIndex(v.sourceDrillTool))invalid();
      if([v.maskExpansion,v.pasteExpansion].some(endless))invalid();
      if(obj(v.padStack))for(const land of Object.values(v.padStack))if(land&&[land.diameter,land.w,land.h,land.x,land.y].some(endless))invalid();
    }
    const endless=v=>typeof v==="number"&&!Number.isFinite(v);
    function cornerRatio(v){
      if(v!=null&&(!xy(v)||v<0||v>.5))invalid();
    }
    function pad(v){
      pos(v);if(!xy(v.w)||v.w<=0||!xy(v.h)||v.h<=0)invalid();
      padOrVia(v);
      if(v.holeOnly!=null&&(typeof v.holeOnly!=="boolean"||v.holeOnly&&(!xy(v.drill)||v.drill<=0)))invalid();
      if(v.slotLength!=null&&(!xy(v.slotLength)||!xy(v.drill)||v.drill<=0||v.slotLength<v.drill))invalid();
      if(v.slotAngle!=null&&!xy(v.slotAngle))invalid();
      cornerRatio(v.roundrectRadiusRatio);
      if(obj(v.padStack))for(const land of Object.values(v.padStack))cornerRatio(land?.roundrectRadiusRatio);
      if(v.tent!=null&&(!obj(v.tent)||[v.tent.top,v.tent.bottom].some(x=>x!=null&&typeof x!=="boolean")))invalid();
    }
    function shape(s){if(!obj(s))invalid();if(s.schPaint!=null)schPaint(s.schPaint);if(s.width!=null&&(!xy(s.width)||s.width<0))invalid();if(s.alt!=null&&typeof s.alt!=="boolean")invalid();if(s.displayMode!=null&&(!Number.isInteger(s.displayMode)||s.displayMode<0))invalid();if(s.kind==="path"){points(s.points);if(!s.points.length)invalid();}
      else if(s.kind==="circle"){pos(s);if(!xy(s.r)||s.r<=0)invalid();}
      else if(s.kind==="text"){pos(s);if(!str(s.text))invalid();}else invalid();}
    if(scoped){
      const needed=new Set();
      for(const [d,items] of scoped)for(const i of items??d.items)if(i.kind==="part")needed.add(i.def);
      if(needed.size)for(const d of p.library){if(needed.delete(d.id))defs.set(d.id,d);if(!needed.size)break;}
    }
    function* validateFootprint(fp){
      if(!obj(fp)||!Array.isArray(fp.shapes)||!Array.isArray(fp.pads))invalid();
      if(fp.name!=null&&!str(fp.name))invalid();
      if(fp.pinMap!=null){if(!obj(fp.pinMap)||Array.isArray(fp.pinMap))invalid();for(const [k,v] of Object.entries(fp.pinMap)){if(!str(k)||!Array.isArray(v)||v.some(x=>!str(x)))invalid();}}
      fp.shapes.forEach(shape);
      yield* bodyGeometry(fp);
      for(const s of fp.shapes){
        if(s.arc?.kind==="arc"&&!validPathArc(s.arc))invalid();
        if(s.regionShape!=null){if(s.kind!=="path")invalid();region(s.regionShape);}
        if(s.kind==="text")sourceText(s);
        keepout(s);
      }
      fp.pads.forEach(pad);
    }
    function validPartChoices(list){if(!Array.isArray(list)||list.length>50||list.some(c=>!obj(c)||!str(c.mpn)||!c.mpn.trim()))invalid();}
    for(const d of scoped?[]:p.library){identity(d);defs.set(d.id,d);if(!str(d.name)||(!d.symbol&&!d.footprint&&!(Array.isArray(d.footprints)&&d.footprints.length)))invalid();if(d.mirrorOf!=null&&!str(d.mirrorOf))invalid();
      if(d.turnedOver!=null&&typeof d.turnedOver!=="boolean")invalid();
      if(d.modelTurned!=null&&typeof d.modelTurned!=="boolean")invalid();
      if(d.activeFootprint!=null&&!str(d.activeFootprint))invalid();
      if(d.pinMap!=null){if(!obj(d.pinMap)||Array.isArray(d.pinMap))invalid();for(const [k,v] of Object.entries(d.pinMap)){if(!str(k)||!Array.isArray(v)||v.some(x=>!str(x)))invalid();}}
      if(d.models!=null&&(!Array.isArray(d.models)||d.models.some(m=>!obj(m))))invalid();
      if(d.partChoices!=null)validPartChoices(d.partChoices);
      for(let k=0;k<definitionValidators.length;k++)definitionValidators[k](d,validatorContext);
      if(d.symbol){if(!Array.isArray(d.symbol.shapes))invalid();d.symbol.shapes.forEach(shape);}
      if(d.schDrawing!=null){if(!obj(d.schDrawing))invalid();pinAnnotations(d.schDrawing.pins);if(d.schDrawing.pinFont!=null)schPaint(d.schDrawing.pinFont);}
      if(d.symbol){if(d.symbol.alternate!=null&&typeof d.symbol.alternate!=="boolean")invalid();if(d.symbol.displayModes!=null&&(!Array.isArray(d.symbol.displayModes)||d.symbol.displayModes.some(m=>!str(m))))invalid();if(!Array.isArray(d.symbol.pins))invalid();d.symbol.pins.forEach(v=>{pos(v);if(!str(v.number))invalid();if(v.alt!=null&&typeof v.alt!=="boolean")invalid();if(v.displayMode!=null&&(!Number.isInteger(v.displayMode)||v.displayMode<0))invalid();if(v.connectTo!=null&&!str(v.connectTo))invalid();});}
      if(d.footprint)yield* validateFootprint(d.footprint);
      if(d.footprints!=null){
        if(!Array.isArray(d.footprints))invalid();
        for(const fp of d.footprints)yield* validateFootprint(fp);
      }
      if(++count%128===0)yield;
    }
    for(const d of scoped?scoped.keys():p.documents){identity(d);
      const affected=scoped?.get(d);
      if(!affected){
      if(d.kind!=="pcb"&&d.kind!=="schematic"&&d.kind!=="panel"&&d.kind!=="drawing"||!str(d.name)||!xy(d.grid)||d.grid<=0||!Array.isArray(d.items))invalid();
      if(d.kind==="panel"&&(!obj(d.panel)||d.items.length))invalid();
      if(d.kind==="drawing"&&(!obj(d.drawing)||d.items.length))invalid();
      if(d.schDrawing!=null){if(d.kind!=="schematic")invalid();sheetDrawing(d.schDrawing);}
      if(d.schRestored!=null){if(d.kind!=="schematic")invalid();restoredDrawing(d.schRestored);}
      for(const k of ["hopOvers","electricalGridOn","snapGridOn"])if(d[k]!=null&&(d.kind!=="schematic"||typeof d[k]!=="boolean"))invalid();
      // Channel groups (WaffleSchChannels): the shape is checked here for every file, whether or not the
      // module is loaded; a strict open adds its rules (unique ids, channel limit, roles). Member ids that
      // name no item are pruned by the module, not refused.
      if(d.channelGroups!=null){
        if(d.kind!=="schematic"||!Array.isArray(d.channelGroups)||d.channelGroups.length>256)invalid();
        for(const g of d.channelGroups){
          if(!obj(g)||!str(g.id)||!g.id||!Array.isArray(g.channels)||g.sharedNets!=null&&(!Array.isArray(g.sharedNets)||!g.sharedNets.every(str)))invalid();
          for(const c of g.channels)if(!obj(c)||!str(c.id)||!c.id||!str(c.label)||!str(c.role)||!xy(c.dx)||!xy(c.dy)||!Number.isInteger(c.ordinal)||c.frameId!=null&&!str(c.frameId)||
            !obj(c.members)||!Object.values(c.members).every(str)||c.overrides!=null&&(!obj(c.overrides)||!Object.values(c.overrides).every(f=>Array.isArray(f)&&f.every(str))))invalid();
        }
      }
      for(const k of ["visibleGrid","electricalGrid"])if(d[k]!=null&&(d.kind!=="schematic"||!xy(d[k])||d[k]<=0))invalid();
      if(d.visibleGridStyle!=null&&(d.kind!=="schematic"||!["lines","dots"].includes(d.visibleGridStyle)&&!(lenient&&str(d.visibleGridStyle)&&d.visibleGridStyle.length<=32)))invalid();
      if(d.parameters!=null&&(!obj(d.parameters)||Object.values(d.parameters).some(v=>!str(v)&&!xy(v))))invalid();
      if(d.sheet!=null){
        if(d.kind!=="schematic"&&d.kind!=="drawing")invalid();
        if(d.sheet.infinite!==undefined&&(d.kind!=="schematic"||typeof d.sheet.infinite!=="boolean"))invalid();
      }
      if(d.pcbDrawing!==undefined || d.sourcePourSignature!==undefined)yield* boardDrawing(d);
      if(d.sourceSha256!=null && (typeof d.sourceSha256!=="string" || !/^[0-9a-f]{64}$/.test(d.sourceSha256)))invalid();
      if(d.rules!=null)throw Error("Board rules (doc.rules) are a pre-release Waffle format, not supported. Re-import the design.");
      if(d.sourceRules!=null&&(d.kind!=="pcb"||!Array.isArray(d.sourceRules)||!d.sourceRules.every(str)))invalid();
      if(d.appliedSourceRuleRecords!=null){
        // Rule adoption is native edit history. Its original rows can be held by the import report.
        const limit=d.sourceRules?.length??10000,records=d.appliedSourceRuleRecords;
        if(d.kind!=="pcb"||!Array.isArray(records)||records.length>limit||records.some(n=>!Number.isInteger(n)||n<1||n>limit)||new Set(records).size!==records.length)invalid();
      }
      if(d.ruleCheckSelection!=null){
        const r=d.ruleCheckSelection,types=list=>Array.isArray(list)&&list.length<=1000&&new Set(list).size===list.length&&list.every(t=>str(t)&&/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(t));
        if(d.kind!=="pcb"||!obj(r)||Object.keys(r).length!==2||!types(r.batch)||!types(r.online))invalid();
      }
      if(d.sourceRulesReplaced!=null&&(d.kind!=="pcb"||d.sourceRulesReplaced!==true))invalid();
      if(d.sourceRuleLayers!=null&&(d.kind!=="pcb"||!obj(d.sourceRuleLayers)||!Object.values(d.sourceRuleLayers).every(v=>v===null||str(v))))invalid();
      if(d.sourceDrillDrawing!=null){if(d.kind!=="pcb")invalid();yield* drillDrawing(d.sourceDrillDrawing);}
      points(d.outline);if(!Array.isArray(d.notes)||d.notes.some(n=>!str(n)))invalid();
      if(d.origin!=null&&(d.kind!=="pcb"||!point(d.origin)))invalid();
      if(d.rooms!=null&&(d.kind!=="pcb"||!Array.isArray(d.rooms)))invalid();
      if(d.componentClasses!=null&&d.kind!=="pcb")invalid();
      if(d.boardShape!=null&&(d.kind!=="pcb"||!obj(d.boardShape)))invalid();
      for(let k=0;k<documentValidators.length;k++)documentValidators[k](d,validatorContext);
      if(d.boardShape?.cutoutRegions!=null){
        if(!obj(d.boardShape.cutoutRegions)||!Array.isArray(d.boardShape.cutouts))invalid();
        for(const [index,r] of Object.entries(d.boardShape.cutoutRegions)){
          if(!/^(0|[1-9][0-9]*)$/.test(index)||+index>=d.boardShape.cutouts.length)invalid();
          region(r);
        }
      }
      if(d.sourceArcVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceArcVersion);}
      if(d.sourceLockVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceLockVersion);}
      if(d.sourceUnionVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceUnionVersion);}
      if(d.sourceFlexVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceFlexVersion);}
      if(d.sourceLayerVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceLayerVersion);}
      if(d.sourceSheetVersion!=null){if(d.kind!=="schematic")invalid();sourceVersion(d.sourceSheetVersion);}
      if(d.sourceRecordVersion!=null){if(d.kind!=="pcb")invalid();if(d.sourceRecordVersion!==2)sourceVersion(d.sourceRecordVersion);}
      if(d.sourceMeanderVersion!=null){if(d.kind!=="pcb")invalid();sourceVersion(d.sourceMeanderVersion);}
      if(d.lengthTuning!=null){
        if(d.kind!=="pcb"||!obj(d.lengthTuning))invalid();
        if(d.lengthTuning.meanders!=null){
          if(!Array.isArray(d.lengthTuning.meanders))invalid();
          for(const m of d.lengthTuning.meanders)if(!obj(m)||typeof m.id!=="string"||!m.id||!obj(m.source))invalid();
        }
      }
      if(d.kind==="pcb")yield* bodyGeometry(d);
      else if(d.bodyModelVersion!=null||d.bodyModels!=null||d.bodies3d!=null)invalid();
      }
      for(const i of affected??d.items){identity(i);if(!allowedItems.has(i.kind))invalid();
        if(i.kind==="textframe"&&i.role==="frame"&&d.kind!=="schematic")invalid();
        if(i.widget!=null && (d.kind!=="schematic"||i.kind!=="textframe"))invalid();
        if(i.kind==="imageMarkup"){if(d.kind!=="schematic"||!notebookImage.validMark(i))invalid();continue;}
        if(i.kind==="image"&&i.asset&&(d.kind!=="schematic"||!notebookImage.valid(i)))invalid();
        if(i.kind==="wire"||i.kind==="track"||i.kind==="graphic"||i.kind==="polygon"||i.kind==="bus"||i.kind==="signalharness"){points(i.points);if(i.points.length<(i.kind==="polygon"?3:2))invalid();}else pos(i);
        if(d.kind==="pcb"&&i.arc!=null&&typeof i.arc!=="boolean"&&!validPathArc(i.arc))invalid();
        if(i.schPaint!=null)itemPaint(i.schPaint);
        if(i.calculation!=null&&(d.kind!=="schematic"||i.kind!=="textframe"||!obj(i.calculation)||i.role!=null||i.math||i.widget!=null||i.richText!=null||
          !str(i.text)||!i.text.trim()||i.text.length>16384||!Number.isSafeInteger(i.calculation.languageVersion)||
          globalThis.WaffleCalculationRecords&&!WaffleCalculationRecords.valid(i,lenient)))invalid();
        if(i.pinNets!=null&&(!obj(i.pinNets)||!Object.values(i.pinNets).every(str)))invalid();
        for(const k of ["padFabTestpoints","padAssyTestpoints"])if(i[k]!=null){
          if(d.kind!=="pcb"||i.kind!=="part"||!obj(i[k])||!Object.values(i[k]).every(v=>TP_SIDES.has(v)))invalid();
        }
        if(i.width!=null&&(!xy(i.width)||i.width<0))invalid();
        if(i.kind==="part"&&(i.footprintName!=null&&!str(i.footprintName)||!geometries(defs.get(i.def),d.kind,i)||!str(i.ref)||!str(i.value)))invalid();
        if((i.kind==="label"||i.kind==="netlabel")&&!str(i.text))invalid();
        if(i.kind==="junction"&&i.auto!==undefined&&i.auto!==true)invalid();
        if(i.autoName!==undefined){
          if(d.kind==="schematic"&&i.kind==="netlabel"){
            const a=i.autoName;
            if(!obj(a)||!str(a.part)||!a.part.trim()||!str(a.pin)||!a.pin.trim()||
              !(["hyphen","underscore"].includes(a.style)||lenient&&str(a.style)&&a.style.trim()&&a.style.length<=64))invalid();
          }else if(!lenient)invalid();
        }
        if(i.groupId!=null&&!str(i.groupId))invalid();
        if(i.kind==="part"&&(i.channel!=null&&!str(i.channel)||i.sourceLink!=null&&!str(i.sourceLink)||i.channelGroup!=null&&!str(i.channelGroup)||i.displayMode!=null&&(!Number.isInteger(i.displayMode)||i.displayMode<0)))invalid();
        if(i.kind==="part"&&i.partChoices!=null)validPartChoices(i.partChoices);
        if(i.kind==="textframe"&&i.math===true&&d.kind!=="schematic")invalid();
        for(let k=0;k<itemValidators.length;k++)itemValidators[k](i,d,validatorContext);
        if(i.locked!=null&&typeof i.locked!=="boolean"||i.teardrop!=null&&typeof i.teardrop!=="boolean"||i.implicitNet!==undefined&&typeof i.implicitNet!=="boolean")invalid();
        if(i.teardropStyle!=null){const s=i.teardropStyle;if(!obj(s)||!(["curved","straight"].includes(s.style)||lenient&&str(s.style)&&s.style.length<=64)||!xy(s.length)||!xy(s.width)||s.length<=0||s.width<=0||s.clearance!=null&&typeof s.clearance!=="boolean")invalid();}
        if(i.kind==="pad")pad(i);
        if(i.kind==="via"){if(!xy(i.diameter)||i.diameter<=0)invalid();padOrVia(i);}
        if(i.kind==="part"&&(i.showRef!=null&&typeof i.showRef!=="boolean"||i.showValue!=null&&typeof i.showValue!=="boolean"))invalid();
        if(i.designator!=null){
          const dg=i.designator;
          if(d.kind!=="pcb"||i.kind!=="part"||!obj(dg)||!xy(dg.x)||!xy(dg.y)||dg.angle!=null&&!xy(dg.angle)||dg.height!=null&&(!xy(dg.height)||!(dg.height>0)))invalid();
        }
        if(d.kind==="pcb"){
          if(i.regionShape!=null){if(i.kind!=="graphic"&&i.kind!=="polygon")invalid();region(i.regionShape);}
          if(i.powerPlane!=null){if(i.kind!=="polygon")invalid();plane(i);}
          if(i.bodies3d!=null){if(i.kind!=="part")invalid();yield* bodies(i.bodies3d);}
          if(i.boardLabels!=null||i.hiddenBoardLabels!=null){
            if(i.kind!=="part")invalid();
            if(i.boardLabels!=null)yield* boardLabels(i.boardLabels);
            if(i.hiddenBoardLabels!=null)yield* boardLabels(i.hiddenBoardLabels);
          }
          if(i.kind==="label")sourceText(i);
          keepout(i);
        }
        if(++count%128===0)yield;
      }
    }
    for(let k=0;k<afterProjectValidators.length;k++)afterProjectValidators[k](p,validatorContext);
    return p;
  }
  function validate(p, options){
    const steps=validationSteps(p,options);let step;
    do{step=steps.next();}while(!step.done);
    return step.value;
  }
  /** Canonical normalizer and setter for single- or dual-side via.backdrill specs (0, 1, or 2 entries, top before bottom). */
  const BD_COPPER_RE = /^(Top|Bottom|Inner (?:[1-9]\d?|1[01]\d|12[0-6]))$/;
  const bdRound = v => Math.round(v * 1e6) / 1e6;
  function bdEntry(side, raw){
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||!BD_COPPER_RE.test(raw.toLayer||""))return null;
    const e={side,toLayer:raw.toLayer};
    if(typeof raw.stubMax==="number"&&Number.isFinite(raw.stubMax)&&raw.stubMax>=0)e.stubMax=bdRound(raw.stubMax);
    if(typeof raw.diameter==="number"&&Number.isFinite(raw.diameter)&&raw.diameter>0)e.diameter=bdRound(raw.diameter);
    return e;
  }
  function packBackdrill(entries){
    if(!entries.length)return null;
    const pack=e=>({toLayer:e.toLayer,...(e.stubMax!=null?{stubMax:e.stubMax}:{}),...(e.diameter!=null?{diameter:e.diameter}:{})});
    if(entries.length===1)return {from:entries[0].side,...pack(entries[0])};
    const top=entries.find(e=>e.side==="top"),bot=entries.find(e=>e.side==="bottom");
    if(top&&bot)return {top:pack(top),bottom:pack(bot)};
    const one=top||bot;
    return one?{from:one.side,...pack(one)}:null;
  }
  function backdrillsOf(via){
    const bd=via?.backdrill;
    if(!bd)return [];
    if(!Array.isArray(bd)){
      if(typeof bd!=="object")return [];
      const hasTop=bd.top&&typeof bd.top==="object"&&!Array.isArray(bd.top);
      const hasBot=bd.bottom&&typeof bd.bottom==="object"&&!Array.isArray(bd.bottom);
      if(!hasTop&&!hasBot){
        const e=bdEntry(bd.from==="bottom"?"bottom":"top",bd);
        return e?[e]:[];
      }
      const top=hasTop?bdEntry("top",bd.top):null,bot=hasBot?bdEntry("bottom",bd.bottom):null;
      return top&&bot?[top,bot]:top?[top]:bot?[bot]:[];
    }
    const out=[];
    let hasTop=false,hasBot=false;
    for(const raw of bd){
      if(!raw||typeof raw!=="object"||Array.isArray(raw))continue;
      const s=(raw.side??raw.from)==="bottom"?"bottom":"top";
      if(s==="bottom"?hasBot:hasTop)continue;
      const e=bdEntry(s,raw);
      if(!e)continue;
      if(s==="bottom")hasBot=true;else hasTop=true;
      out.push(e);
    }
    return out.length===2&&out[0].side==="bottom"?[out[1],out[0]]:out;
  }
  function setBackdrillSide(via, side, spec){
    side=side==="bottom"?"bottom":"top";
    const cur=new Map(backdrillsOf(via).map(e=>[e.side,e]));
    const e=spec&&bdEntry(side,spec);
    if(e)cur.set(side,e);else cur.delete(side);
    const packed=packBackdrill([...cur.values()]);
    if(packed)via.backdrill=packed;else delete via.backdrill;
    return via;
  }
  const wroteMeanders=doc=>globalThis.WaffleJournal?.wrote?.({doc,fields:["lengthTuning"]});
  /** Drop orphaned parametric meander definitions whose source copper tracks were deleted. */
  function pruneOrphanMeanders(board, removedIds){
    const list=board?.lengthTuning?.meanders;
    if(!Array.isArray(list)||!list.length)return 0;
    const gone=removedIds?(removedIds instanceof Set?removedIds:new Set(removedIds)):null;
    // (without removedIds: which of the ids the records name are on the board, read once, not a set of every item's)
    let present=null;
    if(!gone){
      const named=new Set();
      for(const def of list){const s=def?.source||{};if(s.trackId)named.add(s.trackId);if(s.partnerTrackId)named.add(s.partnerTrackId);if(Array.isArray(s.itemIds))for(const id of s.itemIds)named.add(id);}
      present=new Set();
      for(const i of board.items||[])if(named.has(i.id))present.add(i.id);
    }
    const isGone=id=>gone?gone.has(id):!present.has(id);
    const next=list.filter(def=>{
      const s=def?.source||{};
      if(s.trackId&&isGone(s.trackId))return false;
      if(s.partnerTrackId&&isGone(s.partnerTrackId))return false;
      if(Array.isArray(s.itemIds)&&s.itemIds.length&&s.itemIds.every(isGone))return false;
      return true;
    });
    const dropped=list.length-next.length;
    if(dropped){
      const {meanders:_m,...rest}=board.lengthTuning;
      board.lengthTuning=next.length?{...rest,meanders:next}:rest;
      wroteMeanders(board);
    }
    return dropped;
  }
  /** Parametric meanders after a transform (placed: item id -> its boardTransform). A record goes along with its
   * tracks; when only some of them were placed it no longer describes its copper and is dropped.
   * Returns null when no record is concerned, else {dropped}. */
  function transformMeanders(board, placed){
    const list=board.lengthTuning?.meanders;
    if(!list?.length)return null;
    // Whose tracks are whose, then one pass over the board: how each record's own tracks were placed.
    const owners=new Map(),ways=new Map();
    const name=(key,m)=>{if(key)owners.set(key,[...owners.get(key)||[],m]);};
    for(const m of list)if(m){for(const id of [m.source?.trackId,m.source?.partnerTrackId,...(m.source?.itemIds||[])])name(id,m);name("meander:"+m.id,m);ways.set(m,new Set());}
    const note=(key,id)=>{const own=owners.get(key);if(own)for(const m of own)ways.get(m).add(placed.get(id));};
    for(const {id,groupId} of board.items){note(id,id);if(groupId)note(groupId,id);}
    let concerned=false,dropped=0;
    const next=list.filter(Boolean).flatMap(m=>{
      const s=m.source||{},way=ways.get(m),T=[...way].find(Boolean);
      if(!T)return [m];
      concerned=true;
      if(way.size>1){dropped++;return [];}
      const source={...s};
      for(const k of ["a","b","pa","pb"])if(s[k])source[k]=T.at(s[k]);
      return [{...m,...(m.layer&&{layer:T.layer(m.layer)}),source,...(T.mirror&&m.params?.side&&{params:{...m.params,side:-m.params.side}})}];
    });
    if(!concerned)return null;
    // A new object: the board may be a copy that shares its fields with the project (a preview, a script's draft).
    const {meanders,...rest}=board.lengthTuning;
    board.lengthTuning=next.length?{...rest,meanders:next}:rest;wroteMeanders(board);
    return {dropped};
  }
  // Says so of n dropped records: some of their tracks stayed, or (changed) the pattern went from their track.
  const lostMeanders = (n, changed) => n ? n + (n === 1 ? " meander" : " meanders") + " can no longer be retuned: " + (changed ? (n === 1 ? "its track was" : "their tracks were") + " changed."
    : "some of " + (n === 1 ? "its" : "their") + " tracks stayed.") : "";
  /** The same after a plain move. moves: [item id, dx, dy], the whole step of each object that moveItem moved. */
  function moveMeanders(board, moves){
    if(!board.lengthTuning?.meanders?.length)return null;
    const steps=new Map(),placed=new Map();
    for(const [id,dx,dy] of moves)if(dx||dy){
      const key=dx+","+dy;
      if(!steps.has(key))steps.set(key,boardTransform([0,0],[dx,dy]));
      placed.set(id,steps.get(key));
    }
    return transformMeanders(board,placed);
  }
  const samePoint=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1])<=1e-4;
  /** The straight line a..b a meander stands on, on the points its track has now. It stays while both ends are points
   * of the track. When an end was moved or routed again, it is the line the pattern still stands on, with the straight
   * track at either side. from, to: the stretch of the line the pattern was laid in. Null when the pattern is gone. */
  function meanderLine(points, a, b, from, to){
    if(points.some(p=>samePoint(p,a))&&points.some(p=>samePoint(p,b)))return [a,b];
    const L=Math.hypot(b[0]-a[0],b[1]-a[1]);
    if(!(L>1e-6))return null;
    const ux=(b[0]-a[0])/L,uy=(b[1]-a[1])/L,along=p=>(p[0]-a[0])*ux+(p[1]-a[1])*uy;
    const on=points.map((p,i)=>({p,i,t:along(p)})).filter(({p})=>Math.abs((p[0]-a[0])*uy-(p[1]-a[1])*ux)<=1e-4);
    const [w0,w1]=[along(from),along(to)].sort((x,y)=>x-y);
    // The pattern: where the track leaves the line in that stretch and comes back to it.
    const bumps=on.flatMap((q,k)=>{const r=on[k+1],mid=r&&(q.t+r.t)/2;return r&&r.i>q.i+1&&mid>=w0&&mid<=w1?[k]:[];});
    if(!bumps.length)return null;
    let lo=bumps[0],hi=bumps.at(-1)+1;
    const way=Math.sign(on[hi].t-on[lo].t),straight=k=>on[k]&&on[k+1]&&on[k+1].i===on[k].i+1&&Math.sign(on[k+1].t-on[k].t)===way;
    if(!way)return null;
    while(straight(lo-1))lo--;
    while(straight(hi))hi++;
    const ends=[on[lo].p,on[hi].p];
    return way<0?ends.reverse():ends;
  }
  // The same for a pattern of several objects (Altium's), once a or b is no longer an end of one of them: its line, and
  // the objects that lie on it (kept). A pattern with corners of its own has no such line: while whole, its line joins
  // its two ends. Null also when what is left is not one chain. (A ring keeps the line it had.)
  function chainLine(items, a, b, from, to, whole){
    // (Altium's patterns hold tracks of no length: they join nothing, and go with the objects they lie on.)
    const long=items.filter(i=>i.points.some(p=>!samePoint(p,i.points[0]))),tips=long.flatMap(i=>[i.points[0],i.points.at(-1)]);
    const free=tips.filter((p,k)=>!tips.some((q,j)=>j!==k&&samePoint(p,q)));
    if([a,b].every(end=>tips.some(p=>samePoint(p,end)))||!free.length)return {line:[a,b],kept:items};
    const rest=[...long],points=[free[0]],runs=[];
    while(rest.length){
      const end=points.at(-1),k=rest.findIndex(i=>samePoint(i.points[0],end)||samePoint(i.points.at(-1),end));
      if(k<0)return null;
      const [item]=rest.splice(k,1),path=samePoint(item.points[0],end)?item.points:[...item.points].reverse(),lo=points.length-1;
      points.push(...path.slice(1));runs.push({item,lo,hi:points.length-1});
    }
    const line=meanderLine(points,a,b,from,to),[lo,hi]=line?line.map(p=>points.findIndex(q=>samePoint(p,q))).sort((x,y)=>x-y):[];
    // (An end in the middle of an object leaves no whole objects to replace.)
    if(line&&runs.some(r=>r.lo===lo)&&runs.some(r=>r.hi===hi)){
      const on=new Set(runs.filter(r=>r.lo>=lo&&r.hi<=hi).map(r=>r.item)),there=points.slice(lo,hi+1);
      return {line,kept:items.filter(i=>on.has(i)||!long.includes(i)&&there.some(p=>samePoint(p,i.points[0])))};
    }
    const ends=[points[0],points.at(-1)],far=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1]);
    if(far(ends[0],a)+far(ends[1],b)>far(ends[0],b)+far(ends[1],a))ends.reverse();
    return whole&&!samePoint(...ends)?{line:ends,kept:items}:null;
  }
  /** The meander records of a board after an edit: those whose track is gone go with it, and those whose track was moved
   * or routed again at one end take the line their pattern stands on now. A record without its pattern is dropped.
   * Returns null when no record changed, else {gone: with their track, dropped: without their pattern}. */
  function settleMeanders(board){
    const items=new Map(),names=s=>s?.trackId?[s.trackId,s.partnerTrackId].filter(Boolean):s?.itemIds||[];
    for(const m of board.lengthTuning?.meanders||[])for(const id of [m?.source?.trackId,m?.source?.partnerTrackId,...m?.source?.itemIds||[]])if(id)items.set(id,null);
    if(!items.size)return null;
    for(const i of board.items)if(items.has(i.id))items.set(i.id,i);
    const gone=pruneOrphanMeanders(board,[...items].flatMap(([id,i])=>i?[]:[id])),list=board.lengthTuning.meanders||[];
    const round=n=>Math.round(n*1e6)/1e6+0;
    let changed=false,dropped=0;
    const next=list.flatMap(m=>{
      const s=m.source||{},{a,b,pa,pb}=s,own=names(s).map(id=>items.get(id)).filter(i=>i?.points?.length>1),pair=pa&&pb&&(!s.trackId||s.partnerTrackId);
      if(!a||!b||!own.length||s.trackId&&own.length<names(s).length)return [m];
      const L=Math.hypot(b[0]-a[0],b[1]-a[1])||1,at=t=>[a[0]+(b[0]-a[0])*t/L,a[1]+(b[1]-a[1])*t/L],[from,to]=(s.window||[0,L]).map(at);
      const kept=new Set(),lineOf=(k,net,p,q)=>{
        if(s.trackId)return meanderLine(own[k].points,p,q,from,to);
        const chain=chainLine(own.filter(i=>!pair||i.net===net),p,q,from,to,own.length===names(s).length);
        for(const i of chain?.kept||[])kept.add(i.id);
        return chain?.line;
      };
      const line=lineOf(0,m.net,a,b),other=pair?lineOf(1,m.partner,pa,pb):[pa,pb];
      if(line&&other&&line[0]===a&&line[1]===b&&other[0]===pa&&other[1]===pb)return [m];
      changed=true;
      if(!line||!other){dropped++;return [];}
      const [p,q]=line.map(x=>x.map(round)),length=Math.hypot(q[0]-p[0],q[1]-p[1]),off=((p[0]-a[0])*(b[0]-a[0])+(p[1]-a[1])*(b[1]-a[1]))/L;
      return [{...m,source:{...s,a:p,b:q,...(!s.trackId&&{itemIds:s.itemIds.filter(id=>kept.has(id))}),...(s.window&&{window:s.window.map(t=>round(Math.max(0,Math.min(length,t-off))))}),
        ...(pair&&{pa:other[0].map(round),pb:other[1].map(round)})}}];
    });
    if(changed){
      const {meanders,...rest}=board.lengthTuning;
      board.lengthTuning=next.length?{...rest,meanders:next}:rest;wroteMeanders(board);
    }
    return changed||gone?{gone,dropped}:null;
  }
  // What a check examined, one shape on every check result (check, dfm_check, list_insights, stress_check, ...): how many
  // documents and which, how many checks or rules ran and which, and how many objects they read (by default every item
  // of the documents). No problems is then a pass of named checks over named documents, never of nothing.
  function examined(documents, checks, objects) {
    const ids = [...new Set(documents.map(d => typeof d === "string" ? d : d.id))], names = [...new Set(checks)].sort();
    return {documents: ids.length, checks: names.length, objects: objects ?? documents.reduce((n, d) => n + (d.items?.length || 0), 0),
      document_ids: ids, check_names: names};
  }
  // Takes the objects with these ids (a Set) out of a document's list, and returns them in list order. The
  // list stays the same array (the undo journal and the views then follow the removal as a change of those
  // objects, not of the whole list). When the journal places each object (WaffleJournal.placeOf), a few
  // are spliced out and more are closed up from the first of them on; otherwise one pass over the list
  // closes it up without every object under those ids.
  function takeItems(doc, ids) {
    if (!ids.size) return [];
    const U = globalThis.WaffleJournal, list = doc.items, at = [];
    if (U?.placeOf) for (const id of ids) { const i = U.placeOf(doc, id); if (i < 0) { at.length = 0; break; } at.push(i); }
    if (at.length) at.sort((a, b) => a - b);
    else for (let i = 0; i < list.length; i++) if (ids.has(list[i]?.id)) at.push(i);
    const out = at.map(i => list[i]);
    if (at.length <= 16) { for (let k = at.length - 1; k >= 0; k--) list.splice(at[k], 1); return out; }
    let w = at[0], next = 0;
    for (let r = at[0]; r < list.length; r++) { if (next < at.length && at[next] === r) { next++; continue; } list[w++] = list[r]; }
    list.length = w;
    return out;
  }
  // ---- Locked objects ----
  // item.locked: no edit may remove the object or change a field the lock holds (holds), except one that unlocks it.
  // The rule is enforced where edits are committed, with each object as it was and as it is: applyEdit in editor.js (the
  // undo journal has the values before the edit), WaffleHeadless in mcp/headless.js (every MCP tool) and run() in
  // commands-headless.js (its commands, planned ones too). A command that checks first only answers sooner.
  const locks = (() => {
    const is = item => item?.locked === true;
    // Work that may change locked objects, because the user locked an object against their own edits and not
    // against the design: automatic(why) exempts the edit in progress, automatic(why, items) those items. What
    // host.derive writes (live numeric values, pin nets on the other side of a swap) is not an edit and is not checked.
    const AUTOMATIC = Object.freeze({
      asked: "the command was told to change locked objects too (include_locked, or Skip locked turned off)",
      attached: "wires and junctions stay on the pins and entries, and dimensions on the objects, they are attached to",
      synced: "an ECO, a channel or a sheet entry sync brings one side of the design up to date with the other, and keeps locked footprints itself where it would move or remove them",
      definitions: "placed parts, and the wires on their pins, take the new version of their library definition",
      layers: "objects follow their copper layer when the layer stack renames, reorders or merges it",
      crossReferences: "the sheet references beside ports are generated from the whole project",
      annotate: "texts, rooms and copper that name a designator or channel follow it when it is renumbered",
      restored: "an earlier state is put back whole, as undo does",
      checked: "the edit was made and checked elsewhere: in another window, in the branches of a merge, or by the tool that proposed it",
    });
    // The fields a lock leaves open, and why: they say what the object is called, bought as or connected to, and no
    // copper, outline or symbol moves when they change. Every other field is held, one added later too.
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
      pourIndex: "a pour is numbered again when another moves in the pour order; an order that would change a locked pour's copper is refused where it is set (WafflePolygonPour.checkOrder)",
      priority: "the pour order as older files hold it",
      copperBasis: "what a pour's copper was last calculated from, written with every repour",
    });
    const holds = field => !Object.hasOwn(OPEN, field);
    // checked: the locked objects that moved with the edit checked last (id -> object), as they followed from it.
    let all = false, exempt = new Set(), following = new Set(), checked = new Map();
    function begin() { all = false; exempt = new Set(); following = new Set(); }
    function automatic(why, items) {
      if (!Object.hasOwn(AUTOMATIC, why)) throw Error("Unknown automatic edit " + why + ".");
      if (!items) all = true;
      else for (const i of items) { exempt.add(i.id); if (why === "attached" || why === "synced") following.add(i.id); }
    }
    const declared = (why, fn) => () => { automatic(why); return fn(); };
    // For hosts without the undo journal: the locked objects of a project (held: their text, by document), and later
    // the ones that differ or left their document. A document deleted whole is the document's removal, not theirs.
    const held = project => project.documents.map(d => ({id: d.id, items: d.items.filter(is).map(i => JSON.stringify(i))})).filter(d => d.items.length);
    function changes(before, project) {
      return before.flatMap(d => {
        const doc = project.documents.find(x => x.id === d.id), now = new Map(doc?.items.map(i => [i.id, i]));
        if (!doc) return [];
        return d.items.map(was => ({was, before: JSON.parse(was)})).map(x => ({...x, after: now.get(x.before.id) ?? null}))
          .filter(x => JSON.stringify(x.after) !== x.was);
      });
    }
    // The locked objects, as they were, that the edit in progress may not have changed. changes: [{before, after}],
    // after null for an object that was removed.
    function refused(changes) {
      const changed = changes.filter(({before, after}) => is(before) && (!after || is(after)) && !(after && sameFields(before, after)));
      checked = new Map(changed.filter(c => c.after && following.has(c.before.id)).map(c => [c.after.id, c.after]));
      return all ? [] : changed.filter(c => !exempt.has(c.before.id)).map(c => c.before);
    }
    const sameFields = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => !holds(k) || JSON.stringify(a[k]) === JSON.stringify(b[k]));
    function label(item) {
      if (item.ref || isNetTag(item) && item.text) return item.ref || item.text;
      if (item.kind === "via") return item.net ? item.net + " via" : "Via";
      const k = item.kind ? item.kind[0].toUpperCase() + item.kind.slice(1) : "Object";
      return item.net ? k + " (" + item.net + ")" : k;
    }
    const named = items => (items.length === 1 ? label(items[0]) + " is" : items.length + " objects are") + " locked";
    const message = items => named(items) + " — unlock in Inspector";
    const headlessMessage = items => named(items) + ". Unlock with set_locked first. Nothing was changed.";
    // What a command over many objects adds to its report: the locked ones it left alone, the routed connections to
    // them that it opened (opened) and the locked ones that went along with what moved (followed).
    function kept(n, {opened = 0, followed = []} = {}) {
      const some = (n, one) => n + " " + one + (n === 1 ? "" : "s"), wires = followed.every(i => i.kind === "wire");
      const said = [n && n + " locked kept", opened && some(opened, "connection") + " opened", followed.length && some(followed.length, wires ? "locked wire" : "locked object") + " followed"].filter(Boolean);
      return said.length ? " (" + said.join(", ") + ")" : "";
    }
    // Called before an edit: the function it returns gives, once the edit has settled, what the command adds to its
    // report. left: the ids of the locked objects the command passed over. Those that moved all the same are not kept.
    function watch() {
      const before = checked;
      return (left, opened) => {
        const followed = checked === before ? new Map() : checked;
        return kept(left.filter(id => !followed.has(id)).length, {opened, followed: [...followed.values()]});
      };
    }
    // What follows from an edit changes locked objects after the check (a linked copy, a dimension): it tells here how
    // they were and are ([{before, after}]), and they are judged by where they ended.
    function settled(changes) {
      for (const {before, after} of changes) if (is(before) && after && is(after)) {
        if (samePlace(before, after)) checked.delete(after.id); else checked.set(after.id, after);
      }
    }
    // As sameFields, to the rounding of a recalculated position. (A dimension's anchor only notes where its points were.)
    const placed = v => JSON.stringify(v, (k, x) => k === "anchor" ? undefined : typeof x === "number" ? +x.toFixed(6) : x);
    const samePlace = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => !holds(k) || placed(a[k]) === placed(b[k]));
    // What an edit of several objects changes: the unlocked ones (items). Every such edit by a person asks here.
    // refusal: why it changes nothing, when all are locked or when a union or group, which moves and goes together, has
    // a locked object among those that would move (moves: their ids; all when left out).
    // kept, read after the edit, is what it adds to its report. opened: a function that counts the opened connections.
    // blame: what it adds when the sheet's nets stopped it, as a locked object that stayed behind may be why.
    function group(items, {moves = null} = {}) {
      const said = watch(), held = items.filter(is), free = held.length ? items.filter(i => !is(i)) : items, union = i => i.unionId || i.groupId;
      const unions = new Set(free.filter(i => !moves || moves.has(i.id)).map(union).filter(Boolean)), tied = held.filter(i => unions.has(union(i)));
      const refusal = tied.length ? "Grouped objects stay together. " + message(tied) : held.length && !free.length ? message(held) : null;
      return {items: refusal ? [] : free, held, refusal, blame: held.length ? " " + message(held) + "." : "", opened: () => 0, get kept() { return said(held.map(i => i.id), this.opened()); }};
    }
    return Object.freeze({is, AUTOMATIC, OPEN, holds, begin, automatic, declared, held, changes, refused, named, message, headlessMessage, kept, watch, settled, group, followed: () => [...checked.values()]});
  })();
  /** host.edit for a panel that reports its own result. edit() returns false when the change was refused (a locked
   *  object, a read-only document, a collaborator's hold) and the status bar says why; this throws that reason
   *  instead (host.lastInfo), so that the panel shows it where it would have shown its success. A host without edit
   *  runs fn. */
  function editOrThrow(host, fn, label, touched, scope) {
    if (host.isCurrent?.() === false) throw Error("The project or document changed.");
    if (typeof host.edit !== "function") fn();
    else if (host.edit(fn, label, touched, scope) === false) throw Error(host.lastInfo?.() || "Nothing was changed.");
  }
  const api = {locks,editOrThrow,isCoordinate:xy,registerValidator,provideRegionShape,provideSheetInstances,sheetInstances,sheetSubtree,readJSON,gate,gateLabel,parseGateRef,unitOf,unitCount,implicitPowerNet,canShareDesignator,designatorPrefix,named,setElsewhere,everyDocument,packageTracker,displayModesOf,itemDisplayMode,partDisplayMode,padsForPin,pinForPad,special,partText,fieldReference,projectText,id,withRevisionIds,clone,freeBuffer,padCornerRatio,padNumericSpec,padDimensions,partParameters,variants,projectNumber,pointKey,same,viaLimits,preferredViaSize,viaSize,snap,snapStep,units,rad,rotate,world,placement,drillCore,arcPoint,arcSweep,arcProjection,fileArc,transformArc,boardTransform,transformItem,transformRef,copiedDimension,alongAxis,pathArc,pathLength,PIN_DIR,pinArt,shownPinText,pinTextFor,pinTextShown,isPinText,nearSegment,offsetPoly,landWithin,triangulateRing,mergeConvex,pathBetween,sheet,projectSheet,documentMetadata,sameDocumentMetadata,isOffsheet,offsheetAngle,offsheetIO,project,findDocument,boardSelection,currentBoard,preferredDocument,findPart,boardScope,boardSheets,scopeSheets,partKeys,holdsPart,sharedBoards,boardExpects,coverage,childSheet,pristineImportPlaceholder,footprintsOf,resolveFootprint,placedFootprint,placedDefinition,retainedMirrorSource,geometries,pins,terminalId,terminalGeometry,similarProperties,definitionGeometry,sameGeometry,pcbMirror,footprintPadKeys,inFootprint,about,aboutKey,symbolPoints,itemPoints,bounds,docBounds,nextRef,instantiate,joinGate,packageRefs,wireVertices,NET_TAG_KINDS,isNetTag,netTagName,itemNet,connectivity,sheetEntry,sheetNets,autoNetName,keepoutBits,keepoutBlocks,moveItem,wireStretch,wireStretchState,restoreWireStretch,transformPart,pinTags,pinGroups,sameGroups,wireArms,wireTaps,isImplicitWire,implicitExclusive,implicitPinWires,schematicAttachments,validOutline,validate,validationSteps,validInfinitePdfOptions,notebookImage,notebookItemKind,isRichTextFrame,isNoteTextFrame,AUTO_NET_NAME,isAutoNetName,takeItems,backdrillsOf,packBackdrill,setBackdrillSide,pruneOrphanMeanders,settleMeanders,transformMeanders,lostMeanders,moveMeanders,terminalContacts,examined};
  Host.provide("model", api);
  return api;
})();
