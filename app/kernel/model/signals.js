"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Signals (docs/design/signal-model.md): one model for nets, differential pairs, xSignals and classes.
//
//   Net     physical connectivity, derived (pad pinNets and copper). Never declared here.
//   Signal  confirmed intent: {id, name, kind: single|diff|bus, legs:[{polarity?, nets}], tags, ...}.
//           Legs are seeded by nets and, unless `span: false`, spanned across two-pin series parts
//           (R C L FB JP NT Z, resistor networks, SeriesPins maps) between nets that are not rails or
//           grounds. A diff signal derives stages (one net pair per series stage) for routers and DRC.
//   Tag     a label on a signal, on one net (exact legacy class membership) or on a path (xSignal).
//           Tags replace net classes, differential pair classes and xSignal classes.
//
// Store (format 1.4, optional): project.signals = {version:1, signals:[], tags:[], nets:{}, series:{},
//   conventions?, declined?}: the only store of net classes, pairs, pair classes, xSignals and xSignal
//   classes (board rules and lengthTuning never carry them). Without a store the model is derived by
//   fromLegacy (pure) from each board's imported class records (doc.sourceClasses); the first edit through
//   edit() or applyClasses() writes it.
//
//   WaffleSignals.validate(store, invalid?, lenient?)    schema check (throws or calls invalid())
//   WaffleSignals.model(project, board, {defs, revision}) -> M (memoised; see model())
//   WaffleSignals.scopeEnv(board, project)               the rule/query scope seam, or null without a store
//   WaffleSignals.series(part, def, store)               pin pairs a signal may cross ([] if none)
//   WaffleSignals.fromLegacy(project) / toLegacy(project, board)
//   WaffleSignals.edit(project, fn)                      adopt + fn(store) + validate (one undo step)
//   WaffleSignals.applyClasses(project, board, keys)     classes, pairs, pair classes, xSignals, xSignal classes
//                                                        from a class-shaped view (importers, editors, wizards)
//   WaffleSignals.xsView(board, project?)                a board's {xSignals, xSignalClasses} (shared: read only)
//   WaffleSignals.projectOf(board), attach(project)
// DOM-free. Lazy (app/lazy.js "WaffleSignals").
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
globalThis.WaffleSignals = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, VERSION = 1;
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  const fail = m => { throw Error(m); };
  const lower = s => String(s).toLowerCase();
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"}) || (a < b ? -1 : a > b ? 1 : 0);
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const validName = (s, max = 512) => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= max && !/[\u0000-\u001f]/.test(s);
  const KINDS = ["single", "diff", "bus"];
  // MAX_FANOUT: a span never enters a net with more pins than this (a rail or bus the name did not reveal).
  const MAX_DEPTH = 3, MAX_LEG = 32, MAX_FANOUT = 8;
  // Two-pin series parts (SERIES2) and resistor networks (NETWORK).
  const SERIES2 = /^(R|C|L|FB|JP|NT|Z)\d/i, NETWORK = /^(RN|RA|RP|RR)\d/i;
  const POWER = /^(?:[ADPS]?GND\w*|GND\w*|VSS\w*|VCC\w*|VDD\w*|VEE\w*|VBUS\w*|VBAT\w*|VIN\w*|VREF\w*|VTT\w*|VPP\w*|PWR\w*|[+-]?\d+V\d*\w*|[+-]?\d+(?:\.\d+)?V\w*|P\d+V\d*\w*|\+\w+)$/i;
  const supply = net => { const I = Host.get("netIntent"); if (I?.isSupply) { try { return !!I.isSupply(net); } catch { /* fallback */ } } return POWER.test(net); };

  // ------------------------------------------------------------------ hashing
  // The canonical JSON in two lanes, FNV-1a and a length-seeded multiplicative lane: ids and memo keys.
  // Signal ids keep the first twelve hex digits, so both lanes are persisted and must not change.
  function hash(v) {
    const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
    let b = 0x01000193 ^ s.length;
    for (let i = 0; i < s.length; i++) b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995) ^ (b >>> 13);
    return "h1:" + G.WaffleGeometry.fnv1a(s).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }

  // ------------------------------------------------------------------ schema
  const STORE_KEYS = new Set(["version", "signals", "tags", "nets", "series", "conventions", "declined"]);
  const SIGNAL_KEYS = new Set(["id", "name", "kind", "boards", "legs", "members", "tags", "exclude", "through", "span", "paths", "stages", "intent", "impedance", "params", "origin", "altium", "comment"]);
  const PATH_KEYS = new Set(["name", "from", "to", "through", "nets", "tags"]);
  const END_KEYS = new Set(["part", "ref", "pin"]);
  const TAG_KEYS = new Set(["name", "color", "comment", "as", "altium", "impedance", "params"]);
  const AS_KEYS = new Set(["net", "pair", "xsignal"]);
  function validate(store, invalid, lenient = false) {
    const bad = typeof invalid === "function" ? m => { invalid(m); throw Error(m || "Invalid signals store."); } : m => fail(m || "Invalid signals store.");
    const keys = (o, allowed, what) => { if (!plain(o)) bad(what + " must be an object."); if (!lenient) for (const k of Object.keys(o)) if (!allowed.has(k)) bad(what + " has the unsupported setting " + k + "."); };
    const names = (a, what, max = 10000) => { if (!Array.isArray(a) || a.length > max || !a.every(x => validName(x))) bad(what + " must be a list of names."); };
    keys(store, STORE_KEYS, "The signals store");
    if (!Number.isInteger(store.version) || store.version < 1 || store.version > VERSION && !lenient) bad("Unsupported signals store version " + store.version + ".");
    const sigs = store.signals ?? [];
    if (!Array.isArray(sigs) || sigs.length > 100000) bad("Signals must be a list.");
    const ids = new Set(), seen = new Set();
    for (const s of sigs) {
      keys(s, SIGNAL_KEYS, "A signal");
      if (!validName(s.id, 128) || ids.has(s.id)) bad("Each signal needs a unique id.");
      ids.add(s.id);
      if (!validName(s.name, 256) || seen.has(lower(s.name))) bad("Signal names must be unique (" + s.name + ").");
      seen.add(lower(s.name));
      if (!KINDS.includes(s.kind) && !lenient) bad("Signal " + s.name + " has an unknown kind.");
      if (s.boards !== undefined) names(s.boards, "Signal boards");
      if (s.kind === "bus") { if (!Array.isArray(s.members) || !s.members.every(x => validName(x, 128))) bad("Bus " + s.name + " needs member signal ids."); if (s.legs !== undefined) bad("Bus " + s.name + " has no legs."); }
      else if (KINDS.includes(s.kind)) {
        if (!Array.isArray(s.legs) || s.legs.length !== (s.kind === "diff" ? 2 : 1)) bad("Signal " + s.name + " needs " + (s.kind === "diff" ? "two legs" : "one leg") + ".");
        for (const l of s.legs) {
          keys(l, new Set(["polarity", "nets"]), "A signal leg");
          names(l.nets, "Leg nets", 64); if (!l.nets.length) bad("Each leg of " + s.name + " needs a net.");
          if (s.kind === "diff" ? l.polarity !== 1 && l.polarity !== -1 : l.polarity !== undefined) bad("Signal " + s.name + ": polarity is 1 or -1 on diff legs only.");
        }
        if (s.kind === "diff" && s.legs[0].polarity === s.legs[1].polarity) bad("The legs of " + s.name + " need opposite polarity.");
        if (s.members !== undefined) bad("Only a bus has members.");
      }
      for (const k of ["tags", "exclude", "through", "stages"]) if (s[k] !== undefined) names(s[k], "Signal " + k);
      if (s.span !== undefined && typeof s.span !== "boolean") bad("span is true or false.");
      if (s.paths !== undefined) {
        if (!Array.isArray(s.paths) || s.paths.length > 10000) bad("Signal paths must be a list.");
        const pn = new Set();
        for (const p of s.paths) {
          keys(p, PATH_KEYS, "A signal path");
          if (!validName(p.name, 256) || pn.has(p.name)) bad("Each path of " + s.name + " needs a unique name.");
          pn.add(p.name);
          for (const e of [p.from, p.to]) { keys(e, END_KEYS, "A path end"); if (!validName(String(e.pin ?? ""), 64) || typeof e.pin !== "string" || !(validName(e.part, 128) || validName(e.ref, 128))) bad("A path end needs a part and a pin."); }
          for (const k of ["through", "nets", "tags"]) if (p[k] !== undefined) names(p[k], "Path " + k);
        }
      }
      for (const k of ["intent", "impedance", "params", "altium"]) if (s[k] !== undefined && !plain(s[k])) bad("Signal " + k + " must be an object.");
      if (s.origin !== undefined && typeof s.origin !== "string" && !plain(s.origin)) bad("Signal origin must be text or an object.");
      if (s.comment !== undefined && (typeof s.comment !== "string" || s.comment.length > 4000)) bad("Signal comments are text up to 4000 characters.");
    }
    for (const s of sigs) if (s.kind === "bus") for (const m of s.members) if (!ids.has(m)) bad("Bus " + s.name + " names a missing signal.");
    const tags = store.tags ?? [];
    if (!Array.isArray(tags) || tags.length > 100000) bad("Tags must be a list.");
    const tn = new Set();
    for (const t of tags) {
      keys(t, TAG_KEYS, "A tag");
      if (!validName(t.name, 256) || tn.has(lower(t.name))) bad("Tag names must be unique.");
      tn.add(lower(t.name));
      if (t.color !== undefined && !/^#[0-9a-f]{6}$/i.test(t.color)) bad("Tag colours are #rrggbb.");
      if (t.comment !== undefined && (typeof t.comment !== "string" || t.comment.length > 4000)) bad("Tag comments are text up to 4000 characters.");
      if (t.as !== undefined) { keys(t.as, AS_KEYS, "Tag classes"); for (const v of Object.values(t.as)) if (v !== null && !validName(v, 256)) bad("Tag class names are text or null."); }
      for (const k of ["altium", "impedance", "params"]) if (t[k] !== undefined && !plain(t[k])) bad("Tag " + k + " must be an object.");
    }
    if (store.nets !== undefined) {
      if (!plain(store.nets)) bad("Net tags must map nets to tags.");
      for (const [n, v] of Object.entries(store.nets)) {
        if (!validName(n)) bad("Net tags need net names.");
        for (const r of Array.isArray(v) ? v : [v]) { keys(r, new Set(["tags", "boards"]), "Net tags"); names(r.tags, "Net tags"); if (r.boards !== undefined) names(r.boards, "Net tag boards"); }
      }
    }
    if (store.series !== undefined) {
      if (!plain(store.series)) bad("Series overrides must map parts to pin pairs.");
      for (const v of Object.values(store.series)) if (v !== false && !(Array.isArray(v) && v.every(p => Array.isArray(p) && p.length === 2 && p.every(x => validName(x, 64))))) bad("A series override is false or pin pairs.");
    }
    for (const k of ["conventions", "declined"]) if (store[k] !== undefined && !plain(store[k])) bad("Signals " + k + " must be an object.");
    return store;
  }

  // ------------------------------------------------------------------ project ↔ board
  const owners = new WeakMap();
  function attach(project) {
    for (const d of project?.documents || []) if (d && typeof d === "object") owners.set(d, project);
    return project;
  }
  function bindOwner(doc, project) {
    if (doc && typeof doc === "object") owners.set(doc, project);
    return doc;
  }
  function projectOf(board) {
    if (!board) return null;
    const p = owners.get(board);
    if (p && p.documents?.includes(board)) return p;
    try { const h = Host.activeEditor()?.project?.(); if (h?.documents?.includes(board)) { owners.set(board, h); return h; } } catch { /* no editor */ }
    return null;
  }
  const boardsOf = project => (project?.documents || []).filter(d => d?.kind === "pcb");
  const forBoard = (rec, board) => !rec.boards || !board || rec.boards.includes(board.id);

  // ------------------------------------------------------------------ series parts
  function paramOf(part, def, name) {
    for (const src of [part?.parameters, def?.parameters]) if (plain(src)) for (const [k, v] of Object.entries(src)) if (lower(k).replace(/[\s_-]/g, "") === name && typeof v !== "object") return String(v);
    return null;
  }
  // "1-4,2-3" or "1:4 2:3" -> [["1","4"],["2","3"]]
  function parsePins(text) {
    const out = [];
    for (const m of String(text || "").matchAll(/([A-Za-z0-9]+)\s*[-:]\s*([A-Za-z0-9]+)/g)) out.push([m[1], m[2]]);
    return out;
  }
  // Numbered positive-integer signal pads on a footprint (ignoring unnumbered, mechanical, or thermal/exposed pads).
  const NON_SIGNAL_ROLE = /^(thermal|exposed|mechanical|shield|mounting)$/i;
  const NON_SIGNAL_NAME = /^(?:EP|E-?PAD|EP\d+|THERMAL(?:_?PAD)?|EXPOSED(?:_?PAD)?|DAP|TAB|SLUG|EXP|SHIELD\d*|MP\d+|MH\d+|MECH\d*)$/i;
  function isNonSignalPad(q, symByNum) {
    if (!q) return true;
    if (q.kind === "via" || q.holeOnly || (q.drill > 0 && q.plated === false)) return true;
    if (q.thermal || q.thermalVia || q.exposed || NON_SIGNAL_ROLE.test(String(q.role || ""))) return true;
    if (q.name && NON_SIGNAL_NAME.test(String(q.name).trim())) return true;
    const s = String(q.number ?? "").trim();
    if (!s || NON_SIGNAL_NAME.test(s)) return true;
    const sym = symByNum?.get(s);
    if (sym && (sym.electrical === "mechanical" || (sym.name && NON_SIGNAL_NAME.test(String(sym.name).trim())))) return true;
    return false;
  }
  function signalPadNums(def) {
    const pads = def?.footprint?.pads;
    const symPins = def?.symbol?.pins;
    const symByNum = Array.isArray(symPins) && symPins.length ? new Map(symPins.map(p => [String(p?.number ?? "").trim(), p])) : null;
    if (Array.isArray(pads) && pads.length) {
      const nums = new Set();
      for (const q of pads) {
        if (isNonSignalPad(q, symByNum)) continue;
        const s = String(q.number ?? "").trim();
        if (/^[1-9]\d*$/.test(s)) nums.add(+s);
      }
      return nums;
    }
    if (Array.isArray(symPins) && symPins.length) {
      const nums = new Set();
      for (const p of symPins) {
        if (!p || p.electrical === "mechanical") continue;
        const s = String(p.number ?? "").trim(), name = String(p.name ?? "").trim();
        if (!/^[1-9]\d*$/.test(s) || NON_SIGNAL_NAME.test(name)) continue;
        nums.add(+s);
      }
      return nums;
    }
    return null;
  }
  function connectedSignalPins(part, def) {
    const connected = Object.keys(part?.pinNets || {}).filter(k => part.pinNets[k]);
    if (!connected.length) return connected;
    const symPins = def?.symbol?.pins;
    const symByNum = Array.isArray(symPins) && symPins.length ? new Map(symPins.map(p => [String(p?.number ?? "").trim(), p])) : null;
    const signalNums = new Set(), nonSignal = new Set();
    for (const q of def?.footprint?.pads || []) {
      const s = String(q?.number ?? "").trim();
      if (!s) continue;
      if (isNonSignalPad(q, symByNum)) nonSignal.add(s); else signalNums.add(s);
    }
    for (const p of symPins || []) {
      const s = String(p?.number ?? "").trim(), name = String(p?.name ?? "").trim();
      if (s && (p.electrical === "mechanical" || NON_SIGNAL_NAME.test(s) || (name && NON_SIGNAL_NAME.test(name)))) nonSignal.add(s);
    }
    return connected.filter(k => {
      const s = String(k).trim();
      return (signalNums.has(s) || !nonSignal.has(s)) && !NON_SIGNAL_NAME.test(s);
    });
  }
  function networkPinCount(part, def) {
    const fpNums = signalPadNums(def);
    const nums = fpNums?.size ? [...fpNums] : Object.keys(part?.pinNets || {}).filter(k => /^[1-9]\d*$/.test(String(k).trim())).map(Number);
    return nums.length ? Math.max(nums.length, ...nums) : 0;
  }
  // Pin pairs a signal may cross on this part: [[a, b], ...], from the store override, the SeriesPins
  // parameter (part or library), or the designator heuristic.
  function series(part, def, store) {
    if (!part) return [];
    const o = store?.series && own(store.series, part.id) ? store.series[part.id] : undefined;
    if (o === false) return [];
    if (Array.isArray(o)) return o.map(p => [String(p[0]), String(p[1])]);
    const param = paramOf(part, def, "seriespins");
    if (param != null) return parsePins(param);
    const ref = String(part.ref || ""), isNet = NETWORK.test(ref);
    if (!isNet && !SERIES2.test(ref)) return [];
    const pins = connectedSignalPins(part, def);
    if (isNet) {
      const n = networkPinCount(part, def);
      // A two-pad RN/RA/RP/RR part (single resistor named RN1, two-pin RP rheostat) crosses as a two-pin part.
      if (n === 2) return pins.length === 2 ? [[pins[0], pins[1]]] : [];
      const out = [];
      // A bussed network (one common pin, SIP pull-ups) has no series pairs: pin 1 or pin n is common when it
      // is a rail or ground, or when the pin count is odd.
      const end = k => part.pinNets?.[String(k)];
      if (n % 2 || [end(1), end(n)].some(x => x && supply(x))) return [];
      if (n >= 4) for (let i = 1; i <= n / 2; i++) if (part.pinNets?.[String(i)] && part.pinNets?.[String(n + 1 - i)]) out.push([String(i), String(n + 1 - i)]);
      return out;
    }
    if (pins.length === 2) return [[pins[0], pins[1]]];
    return [];
  }
  // An isolated resistor array with one side on rails (a termination or pull-up array): each resistor's pair,
  // [[signal pin, rail pin], ...]. series() reads such a part as bussed, since no signal crosses it. Every
  // connected pair must have exactly one rail end, which a bussed array (one common pin) does not.
  function railPairs(part, def) {
    if (!part || !NETWORK.test(String(part.ref || ""))) return [];
    const n = networkPinCount(part, def), out = [];
    if (n < 4 || n % 2) return [];
    for (let i = 1; i <= n / 2; i++) {
      const a = String(i), b = String(n + 1 - i), na = part.pinNets?.[a], nb = part.pinNets?.[b];
      if (!na || !nb) continue;
      if (!supply(na) === !supply(nb)) return [];
      out.push(supply(na) ? [b, a] : [a, b]);
    }
    return out;
  }
  const across = (pairs, pin) => { for (const [a, b] of pairs) { if (a === pin) return b; if (b === pin) return a; } return null; };
  // What a channel model needs of a part: `series`, the pairs a signal passes through, and `rails`, the pairs
  // that end on a rail ([signal pin, rail pin]): a through pair with one supply end, or the pairs of an isolated
  // array terminated to rails. The host says which end is the rail, so that a model need not guess from names.
  function channelPairs(part, def, store) {
    const through = seriesPairs(part, def, store), out = {series: [], rails: []};
    const rail = k => { const n = part.pinNets?.[k]; return !!n && supply(n); };
    for (const [a, b] of through) {
      if (rail(a) === rail(b)) out.series.push([a, b]); else out.rails.push(rail(a) ? [b, a] : [a, b]);
    }
    if (!through.length) out.rails = railPairs(part, def);
    return out;
  }
  // Shared pairing helper for spanAll, length-tuning, xsignals and Altium export.
  // When `through` is true, honours an explicit through override on a part with two connected pins
  // (Altium Dest Pin equivalent), while still respecting explicit SeriesPins / store.series / multi-pad networks.
  function seriesPairs(part, def, store, {through = false} = {}) {
    if (!part) return [];
    const pairs = series(part, def, store);
    if (pairs.length || !through) return pairs;
    if (store?.series && own(store.series, part.id)) return [];
    if (paramOf(part, def, "seriespins") != null) return [];
    const pins = connectedSignalPins(part, def);
    if (pins.length !== 2) return [];
    if (NETWORK.test(part.ref || "") && networkPinCount(part, def) > 2) return [];
    return [[pins[0], pins[1]]];
  }
  function seriesAcross(part, pin, def, store, opts) {
    return across(seriesPairs(part, def, store, opts), String(pin));
  }

  // ------------------------------------------------------------------ netlist index
  // parts: id -> part; pinsOf: net -> [{id, pin}]. Memoised per board on the undo store's item
  // version (or items identity and o.revision without one); patched from the change journal.
  const indexes = new WeakMap();
  function versionKey(board, project, o = {}) {
    const U = o.store || G.WaffleJournal;
    let v = null;
    // As the journal's records stand: Undo and Redo move them at once.
    try { v = project && U?.documentVersions ? U.documentVersions(board, project, true) : null; } catch { v = null; }
    return v ? {seq: v.seq, floor: v.floor, library: v.library, key: "u:" + (v.items ?? v.seq) + ":" + v.library} :
      {seq: null, key: o.revision != null ? "r:" + o.revision : null};
  }
  // What a part contributes to the index; a change of any of it is a netlist change for spanning.
  const seriesParam = part => part.parameters?.SeriesPins ?? part.parameters?.["Series Pins"] ?? null;
  const partSig = part => part.pinNets === undefined ? "" : JSON.stringify([part.ref || "", part.pinNets || null, seriesParam(part), part.def || ""]);
  // Whether two values of a part contribute the same (their partSig is equal), read without the
  // text where designator, definition, SeriesPins and every pin's net are plain strings.
  function sameContribution(a, b) {
    const pa = a.pinNets, pb = b.pinNets;
    if (pa === undefined || pb === undefined) return pa === pb;
    const ra = a.ref || "", rb = b.ref || "", da = a.def || "", db = b.def || "", sa = seriesParam(a), sb = seriesParam(b);
    if (pa && pb && typeof pa === "object" && typeof pb === "object" && !Array.isArray(pa) && !Array.isArray(pb) &&
        typeof ra === "string" && typeof rb === "string" && typeof da === "string" && typeof db === "string" &&
        (sa === null || typeof sa === "string") && (sb === null || typeof sb === "string")) {
      if (ra !== rb || da !== db || sa !== sb) return false;
      const ka = Object.keys(pa), kb = Object.keys(pb);
      if (ka.length === kb.length) {
        let plain = true, same = true;
        for (let k = 0; k < ka.length && plain; k++) {
          const x = pa[ka[k]], y = pb[kb[k]];
          if (typeof x !== "string" || typeof y !== "string") plain = false;
          else if (ka[k] !== kb[k] || x !== y) same = false;
        }
        if (plain) return same;
      }
    }
    return partSig(a) === partSig(b);
  }
  function addPart(I, part) {
    if (part?.kind !== "part" || !part.id) return;
    I.parts.set(part.id, part);
    const nets = [];
    for (const [pin, net] of Object.entries(part.pinNets || {})) if (net) { let l = I.pinsOf.get(net); if (!l) I.pinsOf.set(net, l = []); l.push({id: part.id, pin: String(pin)}); nets.push(net); }
    I.netsOf.set(part.id, nets); I.sigOf.set(part.id, partSig(part)); I.idOf.set(part.id, [part, part.pinNets, part.parameters, part.ref, part.def]);
  }
  // Same contribution by identity (no JSON): the part, its pinNets and parameters objects, designator, definition.
  const sameRefs = (I, p) => { const x = I.idOf.get(p.id); return !!x && x[0] === p && x[1] === p.pinNets && x[2] === p.parameters && x[3] === p.ref && x[4] === p.def; };
  // nets: the nets the part stood under, where the caller has them (the journal's value of the part as it was).
  function removePart(I, id, nets = I.netsOf.get(id)) {
    if (!I.parts.has(id)) return;
    for (const net of new Set(nets || [])) { const l = net && I.pinsOf.get(net); if (!l) continue; const k = l.filter(e => e.id !== id); if (k.length) I.pinsOf.set(net, k); else I.pinsOf.delete(net); }
    I.parts.delete(id); I.netsOf.delete(id); I.sigOf.delete(id); I.idOf.delete(id);
  }
  // Re-index one part when what it contributes changed; true when it did (a move does not count).
  function patchPart(I, id, now) {
    const was = I.sigOf.get(id), sig = now?.kind === "part" ? partSig(now) : null;
    if (was === undefined && sig === null) return false;
    if (was === sig) { if (now) { I.parts.set(id, now); I.idOf.set(id, [now, now.pinNets, now.parameters, now.ref, now.def]); } return false; }
    removePart(I, id); if (sig !== null) addPart(I, now);
    return true;
  }
  // The same from the journal: the object as it was (a side of WaffleEditSummary) against the live one.
  // An object that is no part on either side is not read at all.
  function patchEdit(I, id, was, now) {
    const part = now?.kind === "part" && now.id ? now : null;
    if (!I.parts.has(id) && !part) return false;
    const old = I.parts.has(id) && was?.kind === "part" ? was : null;
    if (old && part && sameContribution(old.item, part)) { I.parts.set(id, part); I.idOf.set(id, [part, part.pinNets, part.parameters, part.ref, part.def]); return false; }
    removePart(I, id, old ? old.nets : undefined); if (part) addPart(I, part);
    return true;
  }
  // Every part compared with what the index holds of it; true when one differed.
  function patchAll(I, board) {
    let changed = false;
    const seen = new Set();
    for (const p of board.items || []) if (p?.kind === "part" && p.id) { seen.add(p.id); if (!sameRefs(I, p) && patchPart(I, p.id, p)) changed = true; }
    if (seen.size !== I.parts.size) for (const id of [...I.parts.keys()]) if (!seen.has(id)) { removePart(I, id); changed = true; }
    return changed;
  }
  // Where the journal stands for this board, as WaffleEditSummary reads it; null without one.
  function journalCursor(board, project, seq, store = G.WaffleJournal) {
    const E = G.WaffleEditSummary, U = store;
    if (!E || !U?.recordedSides || seq == null) return null;
    let c = null;
    try { c = E.cursor(board, {store: U, project}); } catch { c = null; }
    return c?.seq === seq ? c : null;
  }
  // Schematic netlist index when no PCB exists (Constraint Manager & rules from a schematic).
  const schIndexes = new WeakMap();
  function schematicIndex(project, o = {}) {
    const U = o.store || G.WaffleJournal;
    const defs = o.defs || defsOf(project, null) || new Map();
    const sheets = (project?.documents || []).filter(d => d?.kind === "schematic");
    const sig = sheets.map(s => s.id + ":" + (s.items?.length || 0)).join(",") + "|" + (U?.outer?.() ?? "");
    const prev = project && schIndexes.get(project);
    let hier = null;
    try { hier = (G.WaffleHierarchy?.compileCached ?? G.WaffleHierarchy?.compile)?.(project, {defs, publish: false}) || null; } catch { hier = null; }
    if (prev && (U?.outer?.() != null || hier != null) && prev.sig === sig && prev.hier === hier && prev.defs === defs) return prev;
    const I = {items: null, key: sig, seq: null, gen: (prev?.gen || 0) + 1, sig, hier, defs, parts: new Map(), pinsOf: new Map(), netsOf: new Map(), sigOf: new Map(), idOf: new Map()};
    const byPart = new Map();
    const recordPin = (part, pinNum, net) => {
      if (!part?.id || !net) return;
      let rec = byPart.get(part.id);
      if (!rec) byPart.set(part.id, rec = {id: part.id, kind: "part", ref: part.ref, def: part.def, parameters: part.parameters, pinNets: {}});
      rec.pinNets[String(pinNum)] = net;
    };
    if (hier) {
      for (const n of hier.nets || []) for (const x of n.pins || []) recordPin(x.part, x.pin.number, n.name);
    } else if (G.Waffle?.connectivity) {
      for (const s of sheets) {
        let g = null; try { g = G.Waffle.connectivity(s, defs); } catch { g = null; }
        if (!g) continue;
        const partById = new Map((s.items || []).filter(i => i.kind === "part").map(i => [i.id, i]));
        for (const [k, net] of g.byPin || []) {
          const slash = k.indexOf("/"), part = partById.get(k.slice(0, slash));
          if (part) recordPin(part, k.slice(slash + 1), net);
        }
      }
    }
    for (const part of byPart.values()) addPart(I, part);
    if (project) schIndexes.set(project, I);
    return I;
  }
  function index(board, project, o = {}) {
    if (!board) return schematicIndex(project, o);
    const U = o.store || G.WaffleJournal, vk = versionKey(board, project, o), prev = indexes.get(board);
    // With a journal position the journal says what changed, a replaced item list included (a delete
    // filters the list): the list's identity is compared only where there is no journal to ask.
    const journal = vk.seq != null;
    if (prev && vk.key && prev.key === vk.key && (!journal || prev.store === U) && (journal || prev.items === board.items)) { prev.items = board.items; prev.journal = journal; return prev; }
    if (prev && (journal || prev.items === board.items)) {
      // Journal patch (the editor): only the parts the edits touched, and only when their pins' nets,
      // designator, definition or SeriesPins changed. What the edits touched, and each part as it
      // was, come from the journal's summary since the index's own cursor.
      if (vk.seq != null && prev.seq != null && prev.seq >= vk.floor && prev.store === U) {
        let S = null;
        try { S = prev.cursor ? G.WaffleEditSummary?.of(board, prev.cursor, {store: U, project, settle: true}) ?? null : null; } catch { S = null; }
        if (S) {
          let changed = false;
          for (const [id, edit] of S.objects) if (patchEdit(prev, id, edit.was, S.items.get(id))) changed = true;
          prev.key = vk.key; prev.seq = S.to; prev.cursor = S.cursor; prev.items = board.items; prev.journal = true; if (changed) prev.gen++;
          return prev;
        }
        // The index was last brought up to date beside the journal (an edit not recorded yet): it is
        // compared whole once, and follows the journal again from here.
        if (prev.loose) {
          const cursor = journalCursor(board, project, vk.seq, U);
          if (cursor) {
            if (patchAll(prev, board)) prev.gen++;
            prev.key = vk.key; prev.seq = vk.seq; prev.cursor = cursor; prev.loose = false; prev.items = board.items; prev.journal = true;
            return prev;
          }
        }
      }
    }
    if (prev && prev.items === board.items) {
      // Without a journal (MCP, workers, tests): compare each part's contribution; patch the ones that differ.
      if (vk.seq == null && !vk.key) {
        if (patchAll(prev, board)) prev.gen++;
        // The journal's summary since the cursor no longer describes what the index holds.
        if (prev.cursor) { prev.cursor = null; prev.loose = true; }
        return prev;
      }
    }
    const I = {items: board.items, journal, store: U, key: vk.key, seq: vk.seq, cursor: journalCursor(board, project, vk.seq, U), loose: false, gen: (prev?.gen || 0) + 1, parts: new Map(), pinsOf: new Map(), netsOf: new Map(), sigOf: new Map(), idOf: new Map()};
    for (const p of board.items || []) addPart(I, p);
    indexes.set(board, I);
    return I;
  }

  // ------------------------------------------------------------------ spanning
  // Multi-source breadth-first search from every leg's seeds. Seeds are fixed; a net reached by two
  // signals at once goes to the earlier one (store order) and both get an issue.
  function spanAll(sigs, I, store, defs, issues) {
    const owner = new Map(), queue = [];
    const legs = [];
    for (const s of sigs) s.legs.forEach((l, li) => {
      const L = {sig: s, li, nets: [], depth: new Map(), parts: [], ends: null};
      legs.push(L); s.legs[li] = Object.assign(l, {span: L});
      for (const n of l.seeds) {
        if (owner.has(n)) { const w = owner.get(n); if (w.sig !== s || w.li !== li) issues.push({kind: "seed", signal: s.name, net: n, other: w.sig.name, text: "Net " + n + " is a seed of " + w.sig.name + " and " + s.name + "."}); continue; }
        owner.set(n, L); L.nets.push(n); L.depth.set(n, 0); queue.push([n, L, 0]);
      }
    });
    const reported = new Set(), defOf = id => { const part = I.parts.get(id); return part?.def == null ? null : globalThis.Waffle.placedDefinition(defs, part); };
    for (let q = 0; q < queue.length; q++) {
      const [net, L, d] = queue[q], s = L.sig;
      if (s.decl.span === false || d >= MAX_DEPTH || supply(net)) continue;
      for (const {id, pin} of I.pinsOf.get(net) || []) {
        if (s.exclude.has(id)) continue;
        const part = I.parts.get(id), def = defOf(id);
        const pairs = seriesPairs(part, def, store, {through: s.through.has(id)});
        const other = across(pairs, pin); if (other == null) continue;
        const next = part.pinNets?.[other];
        if (!next || next === net || supply(next)) continue;
        const w = owner.get(next);
        if (!w && (I.pinsOf.get(next)?.length || 0) > MAX_FANOUT) { const k = "fan|" + s.id + "|" + next; if (!reported.has(k)) { reported.add(k); issues.push({kind: "fanout", signal: s.name, net: next, ref: part.ref, text: "The span of " + s.name + " stops at " + next + " (" + I.pinsOf.get(next).length + " pins) across " + (part.ref || id) + "."}); } continue; }
        if (w) {
          if (w.sig !== s) { const k = [s.id, w.sig.id, id].sort().join("|"); if (!reported.has(k)) { reported.add(k); issues.push({kind: "conflict", signal: s.name, other: w.sig.name, part: id, ref: part.ref, text: (part.ref || id) + " joins " + w.sig.name + " and " + s.name + ". Exclude it from one of them."}); } }
          else if (w === L && !L.parts.some(x => x.id === id)) L.parts.push({id, ref: part.ref, pins: [pin, other], depth: d});
          continue;
        }
        if (L.nets.length >= MAX_LEG) { if (!reported.has("trunc|" + s.id)) { reported.add("trunc|" + s.id); issues.push({kind: "truncated", signal: s.name, text: "The span of " + s.name + " was cut at " + MAX_LEG + " nets."}); } continue; }
        owner.set(next, L); L.nets.push(next); L.depth.set(next, d + 1); L.parts.push({id, ref: part.ref, pins: [pin, other], depth: d}); queue.push([next, L, d + 1]);
      }
    }
    for (const L of legs) L.nets.sort((a, b) => L.depth.get(a) - L.depth.get(b) || natural(a, b));
    return owner;
  }

  // ------------------------------------------------------------------ class keys (imported records)
  // Without a store the model comes from a board's imported class records (doc.sourceClasses: Altium Classes6 /
  // DifferentialPairs6 / SignalClasses and Board6 pin pairs, KiCad net classes).
  function legacyOf(board) {
    const src = sourceClasses(board);
    return {netClasses: src?.netClasses || {}, diffPairs: src?.diffPairs || [], diffPairClasses: src?.diffPairClasses || {},
      xSignals: src?.xSignals || [], xSignalClasses: src?.xSignalClasses || {}};
  }
  const sourceCache = new WeakMap();
  function sourceClasses(board) {
    const lines = board?.sourceClasses, AR = Host.get("altiumRules"), arVer = Host.version("altiumRules");
    if (!Array.isArray(lines) || !lines.length || !AR?.classes) return null;
    const hit = sourceCache.get(lines); if (hit && hit.arVer === arVer) return hit.c;
    let c = null; try { c = AR.classes(lines); } catch { c = null; }
    if (c) sourceCache.set(lines, {arVer, c});
    return c;
  }
  // m[k], made when it is missing: a design may name a net or a class "constructor".
  const slot = (m, k, make) => Object.hasOwn(m, k) ? m[k] : m[k] = make();
  const sortedMap = m => { const o = {}; for (const k of Object.keys(m || {}).sort(cmp)) o[k] = [...new Set((m[k] || []).map(String))].sort(cmp); return o; };
  // The canonical form of class keys: what round trips compare.
  function canonicalLegacy(L) {
    const xc = {};
    for (const [k, v] of Object.entries(L.xSignalClasses || {})) slot(xc, k, Array).push(...(v || []));
    const xs = (L.xSignals || []).map(x => {
      if (x?.class) slot(xc, x.class, Array).push(x.name);
      const e = {name: x.name, from: {ref: x.from?.ref, pin: String(x.from?.pin)}, to: {ref: x.to?.ref, pin: String(x.to?.pin)}};
      if (x.through?.length) e.through = [...x.through]; if (x.nets?.length) e.nets = [...x.nets];
      return e;
    }).sort((a, b) => cmp(a.name, b.name));
    return {netClasses: sortedMap(L.netClasses), diffPairs: (L.diffPairs || []).map(p => ({name: p.name, positive: p.positive, negative: p.negative})).sort((a, b) => cmp(a.name, b.name)),
      diffPairClasses: sortedMap(L.diffPairClasses), xSignals: xs, xSignalClasses: sortedMap(xc)};
  }
  const rulesPart = c => ({netClasses: c.netClasses, diffPairs: c.diffPairs, diffPairClasses: c.diffPairClasses});
  const xsPart = c => ({xSignals: c.xSignals, xSignalClasses: c.xSignalClasses});
  const sameKeys = (a, b) => hash(rulesPart(a)) === hash(rulesPart(b)) && hash(xsPart(a)) === hash(xsPart(b));

  // Stable ids for records made from legacy data (fromLegacy is pure and idempotent).
  const sid = (...k) => "s-" + hash(k.join("\u0001")).slice(3, 15);
  function uniqueName(base, used) { let n = base, i = 2; while (used.has(lower(n))) n = base + "_" + i++; used.add(lower(n)); return n; }
  function refIndex(board) { const m = new Map(); for (const p of board?.items || []) if (p.kind === "part" && p.ref && !m.has(p.ref)) m.set(p.ref, p.id); return m; }
  const endOf = (e, refs) => { const id = refs.get(e?.ref); return id ? {part: id, pin: String(e.pin)} : {ref: String(e?.ref ?? ""), pin: String(e?.pin ?? "")}; };

  // One board's class keys as store records ({signals, tags, nets}); exact (toLegacy inverts it).
  function boardFromLegacy(board, project, keys = legacyOf(board)) {
    const L = canonicalLegacy(keys), refs = refIndex(board), used = new Set(), signals = [], tags = new Map(), nets = {};
    const bid = board?.id || "__project__";
    const tagOf = (name, as) => { let t = tags.get(name); if (!t) tags.set(name, t = {name, as: {net: null, pair: null, xsignal: null}}); Object.assign(t.as, as); return t; };
    // Net classes: net-level tags.
    for (const [c, members] of Object.entries(L.netClasses)) { tagOf(c, {net: c}); for (const n of members) slot(nets, n, Array).push(c); }
    // Pairs: diff signals, one stage, no spanning.
    const pairSig = new Map();
    for (const p of L.diffPairs) {
      const s = {id: sid(bid, "pair", p.name), name: uniqueName(p.name, used), kind: "diff", legs: [{polarity: 1, nets: [p.positive]}, {polarity: -1, nets: [p.negative]}], span: false};
      if (s.name !== p.name) s.stages = [p.name];
      signals.push(s); pairSig.set(p.name, s);
    }
    // Pair classes: signal-level tags when consistent with a same-name net class, else their own tag.
    for (const [c, members] of Object.entries(L.diffPairClasses)) {
      const nc = L.netClasses[c], pn = members.flatMap(m => { const s = pairSig.get(m); return s ? [s.legs[0].nets[0], s.legs[1].nets[0]] : []; });
      const same = nc && pn.every(n => nc.includes(n));
      let tname = c;
      if (!same && tags.has(c)) tname = uniqueName(c + " (pairs)", new Set([...tags.keys()].map(lower)));
      tagOf(tname, {pair: c});
      for (const m of members) { const s = pairSig.get(m); if (s) (s.tags ||= []).push(tname); else (tags.get(tname).missing ||= []).push(m); }
    }
    // xSignals: paths on the signal whose seeds hold one of its nets, else a new single signal.
    const seedSig = new Map(); for (const s of signals) for (const l of s.legs) for (const n of l.nets) seedSig.set(n, s);
    const pathTag = new Map(); for (const [c, members] of Object.entries(L.xSignalClasses)) for (const m of members) { if (!pathTag.has(m)) pathTag.set(m, []); pathTag.get(m).push(c); }
    // xSignal classes share a tag with a same-name class: path-level tags never widen the net or pair view.
    for (const c of Object.keys(L.xSignalClasses)) tagOf(c, {xsignal: c});
    const partByRef = new Map(); for (const p of board?.items || []) if (p.kind === "part" && p.ref && !partByRef.has(p.ref)) partByRef.set(p.ref, p);
    for (const x of L.xSignals) {
      const ends = [x.from, x.to].map(e => partByRef.get(e.ref)?.pinNets?.[e.pin]).filter(Boolean);
      const xn = x.nets?.length ? x.nets : [...new Set(ends)];
      let s = xn.map(n => seedSig.get(n)).find(Boolean);
      if (!s) {
        const base = xn[0] || x.name;
        s = {id: sid(bid, "xs", base), name: uniqueName(base, used), kind: "single", legs: [{nets: xn.length ? [...xn] : [x.name]}], span: false};
        signals.push(s); for (const n of s.legs[0].nets) seedSig.set(n, s);
      }
      const p = {name: x.name, from: endOf(x.from, refs), to: endOf(x.to, refs)};
      if (x.through?.length) p.through = [...x.through]; if (x.nets?.length) p.nets = [...x.nets];
      if (pathTag.has(x.name)) p.tags = [...pathTag.get(x.name)];
      (s.paths ||= []).push(p);
      // A class member that is not stored as an xSignal is kept on its tag (exact export).
    }
    for (const [c, members] of Object.entries(L.xSignalClasses)) { const known = new Set(L.xSignals.map(x => x.name)); for (const m of members) if (!known.has(m)) (tags.get(c).missingPaths ||= []).push(m); }
    // Pair-class members that are not pairs and xSignal-class members that are not xSignals have no
    // record to hang on; they stay on the tag as `altium.members` so the class exports exactly.
    const tagList = [...tags.values()].map(t => {
      const out = {name: t.name, as: t.as};
      if (t.missing || t.missingPaths) out.altium = {...(t.missing ? {pairMembers: t.missing} : {}), ...(t.missingPaths ? {xsignalMembers: t.missingPaths} : {})};
      return out;
    });
    const netTags = {}; for (const n of Object.keys(nets).sort(cmp)) netTags[n] = {tags: [...new Set(nets[n])]};
    return {signals, tags: tagList, nets: netTags};
  }
  // The whole project's legacy data as a store (not written; adoption writes it).
  const legacyMemo = new WeakMap();
  function fromLegacy(project) {
    // (An index the journal keeps says by its generation when a part changed; without a journal the list's identity does.)
    const ids = [Host.version("altiumRules"), ...boardsOf(project).flatMap(b => { const I = index(b, project); return [...legacyIdentity({...project, documents: [b]}), I.journal ? I : b.items, I.gen]; })], memo = project && legacyMemo.get(project);
    if (memo && sameList(memo.ids, ids)) return memo.store;
    const store = fromLegacyOf(project);
    if (project) legacyMemo.set(project, {ids, store});
    return store;
  }
  // overrides: {[boardId]: class keys} that board's keys instead of its own (applyClasses on a project without a store).
  function fromLegacyOf(project, overrides = {}) {
    const boards = boardsOf(project), store = {version: VERSION, signals: [], tags: [], nets: {}};
    const multi = boards.length > 1, tags = new Map(), sigKeys = new Map(), netRecs = new Map();
    for (const b of boards) {
      const f = boardFromLegacy(b, project, overrides[b.id] ?? legacyOf(b));
      for (const s of f.signals) {
        const k = JSON.stringify({...s, id: undefined});
        const hit = sigKeys.get(k);
        if (hit) { if (hit.boards) hit.boards.push(b.id); continue; }
        const rec = multi ? {...s, boards: [b.id]} : s;
        if (multi && store.signals.some(x => lower(x.name) === lower(s.name))) rec.name = uniqueName(s.name, new Set(store.signals.map(x => lower(x.name))));
        sigKeys.set(k, rec); store.signals.push(rec);
      }
      for (const t of f.tags) { const was = tags.get(t.name); if (!was) tags.set(t.name, clone(t)); else for (const [k, v] of Object.entries(t.as)) if (v !== null) was.as[k] = v; }
      for (const [n, r] of Object.entries(f.nets)) { if (!netRecs.has(n)) netRecs.set(n, []); netRecs.get(n).push({tags: r.tags, board: b.id}); }
    }
    if (multi) for (const s of store.signals) if (s.boards && s.boards.length === boards.length) delete s.boards;
    store.tags = [...tags.values()];
    for (const [n, recs] of [...netRecs].sort((a, b) => cmp(a[0], b[0]))) {
      if (!multi) { store.nets[n] = {tags: recs[0].tags}; continue; }
      const byTags = new Map(); for (const r of recs) { const k = JSON.stringify(r.tags); if (!byTags.has(k)) byTags.set(k, {tags: r.tags, boards: []}); byTags.get(k).boards.push(r.board); }
      const list = [...byTags.values()].map(r => r.boards.length === boards.length ? {tags: r.tags} : r);
      store.nets[n] = list.length === 1 ? list[0] : list;
    }
    return store;
  }

  // ------------------------------------------------------------------ the store, and class keys folded into it
  const legacyIdentity = project => boardsOf(project).flatMap(b => [b, b.sourceClasses ?? null]);
  const sameList = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]);
  const effective = project => plain(project?.signals) ? project.signals : null;
  // One dimension at a time (pairs, then pair classes, then net classes, then xSignals): only what changed in
  // that dimension is taken from the legacy keys, and a tag that also plays another role (a net class and a
  // pair class of one name) keeps that role; the changed role moves to a tag of its own.
  function reconcile(project, store, dirty) {
    const out = clone(store);
    out.tags ||= []; out.signals ||= [];
    const changedKeys = (a, b) => new Set(Object.keys({...a, ...b}).filter(k => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)));
    const tagNamed = name => out.tags.find(t => lower(t.name) === lower(name));
    const freeTagName = base => uniqueName(base, new Set(out.tags.map(t => lower(t.name))));
    // A tag's roles as they were (an implicit `as` made explicit, so changing one role leaves the others).
    const pinRoles = (t, was, b) => {
      if (!t.as) {
        const has = (k, field) => was[field][t.name] !== undefined || !!(b && usedElsewhere(out, t, b, k));
        t.as = {net: has("net", "netClasses") ? t.name : null, pair: has("pair", "diffPairClasses") ? t.name : null, xsignal: has("xsignal", "xSignalClasses") ? t.name : null};
      }
      return t;
    };
    const roles = (t, was) => ["net", "pair", "xsignal"].filter(k => { const n = exportName(t, k); return n !== null && was[{net: "netClasses", pair: "diffPairClasses", xsignal: "xSignalClasses"}[k]][n] !== undefined; });
    // A record lifted from class keys: its tags come from the class passes, and paths another signal hosts stay there.
    const freshRecord = rec => { const r = clone(rec); delete r.tags; if (r.paths) { r.paths = r.paths.filter(p => !out.signals.some(s => s.paths?.some(q => q.name === p.name))); if (!r.paths.length) delete r.paths; } return r; };
    for (const {board, c, rulesChanged, xsChanged} of dirty) {
      const was = canonicalLegacy(toLegacyFrom(project, out, board, true)), fresh = boardFromLegacy(board, project, c);
      const boards = boardsOf(project), multiBoard = board && boards.length > 1 ? board : null;
      const scoped = rec => multiBoard ? {...rec, boards: [board.id]} : rec;
      const bid = board?.id || "__project__";
      const oldModel = build(project, board, withDirectives(project, out, board), index(board, project), null, true);
      if (rulesChanged) {
        // ---- pairs, by name. Stages of spanned signals are found in the model (derived names NAME.k).
        const oldStages = new Map(oldModel.stages().map(st => [lower(st.name), st]));
        const now = new Map(c.diffPairs.map(p => [p.name, p])), before = new Map(was.diffPairs.map(p => [p.name, p]));
        for (const name of changedKeys(Object.fromEntries(before), Object.fromEntries(now))) {
          const cur = now.get(name), st = oldStages.get(lower(name));
          let sig = st && out.signals.find(x => x.id === st.id);
          const rec = cur && fresh.signals.find(x => x.kind === "diff" && (x.stages?.[0] ?? x.name) === name);
          if (sig && st.stage > 0) {
            // A derived or stored later stage: the series parts in front of it stop being crossed.
            sig = isolateSignal(out, sig, multiBoard, boards, oldModel);
            const m = oldModel.byId.get(st.id);
            const parts = (m?.legs || []).flatMap(l => (l.parts || []).filter(q => q.depth === st.stage - 1).map(q => q.id));
            sig.exclude = [...new Set([...(sig.exclude || []), ...parts])];
            if (sig.stages) sig.stages = sig.stages.slice(0, st.stage);
            if (rec) out.signals.push(scoped({...freshRecord(rec), id: sid(bid, "pair", name, "r")}));
          } else if (sig) {
            if (rec) { sig = isolateSignal(out, sig, multiBoard, boards, oldModel); sig.legs = clone(rec.legs); continue; }
            // Deleted: a signal that hosts xSignal paths stays, single-ended on the same nets; else it goes.
            if (sig.paths?.length) { sig = isolateSignal(out, sig, multiBoard, boards, oldModel); sig.kind = "single"; sig.legs = [{nets: [...new Set(sig.legs.flatMap(l => l.nets))]}]; delete sig.stages; }
            else dropFor(out, sig, board, boards);
          } else if (rec) {
            const same = board && out.signals.find(x => x.kind === "diff" && x.boards && !x.boards.includes(board.id) && JSON.stringify(x.legs) === JSON.stringify(rec.legs) && lower(x.stages?.[0] ?? x.name) === lower(name));
            if (same) { same.boards.push(board.id); if (same.boards.length === boards.length) delete same.boards; continue; }
            const r = freshRecord(rec);
            if (out.signals.some(x => lower(x.name) === lower(r.name))) r.name = uniqueName(r.name, new Set(out.signals.map(x => lower(x.name))));
            out.signals.push(scoped(r));
          }
        }
        const stageModel = () => build(project, board, withDirectives(project, out, board), index(board, project), null, true);
        const stageSignal = name => { const m = stageModel(), ms = m.stages().find(x => lower(x.name) === lower(name)); return ms ? [out.signals.find(x => x.id === ms.id), m] : [null, m]; };
        // ---- pair classes
        for (const n of changedKeys(was.diffPairClasses, c.diffPairClasses)) {
          const owners = out.tags.filter(t => exportName(t, "pair") === n);
          let host = null;
          for (const t of owners) {
            pinRoles(t, was, multiBoard);
            if (roles(t, was).some(r => r !== "pair")) {
              if (multiBoard && usedElsewhere(out, t, board, "pair")) {
                const rep = {name: freeTagName(t.name), as: {...t.as, pair: null}};
                out.tags.push(rep);
                swapSignalTag(out, t.name, rep.name, multiBoard, boards, oldModel, x => x.kind === "diff");
              } else t.as.pair = null;
              continue;
            }
            stripSignalTag(out, t.name, multiBoard, boards, oldModel, x => x.kind === "diff");
            if (!multiBoard && t.altium?.pairMembers) delete t.altium.pairMembers;
            host = t;
          }
          if (c.diffPairClasses[n] === undefined) { if (host && !(multiBoard && usedElsewhere(out, host, board, "pair"))) { host.as.pair = null; dropTagIfUnused(out, host); } continue; }
          if (!host) { host = {name: tagNamed(n) ? freeTagName(n + " (pairs)") : n, as: {net: null, pair: n, xsignal: null}}; out.tags.push(host); }
          for (const m of c.diffPairClasses[n]) {
            const [found, sm] = stageSignal(m);
            if (found) { const x = isolateSignal(out, found, multiBoard, boards, sm); x.tags = [...new Set([...(x.tags || []), host.name])]; }
            else ((host.altium ||= {}).pairMembers ||= []).push(m);
          }
        }
        // ---- net classes
        for (const n of changedKeys(was.netClasses, c.netClasses)) {
          const owners = out.tags.filter(t => exportName(t, "net") === n);
          let host = null;
          for (const t of owners) {
            pinRoles(t, was, multiBoard);
            stripNetTag(out, t.name, multiBoard, boards);
            if (roles(t, was).some(r => r !== "net")) {
              if (multiBoard && usedElsewhere(out, t, board, "net")) {
                const rep = {name: freeTagName(t.name), as: {...t.as, net: null}};
                out.tags.push(rep);
                swapSignalTag(out, t.name, rep.name, multiBoard, boards, oldModel);
              } else t.as.net = null;
              continue;
            }
            stripSignalTag(out, t.name, multiBoard, boards, oldModel);
            host = t;
          }
          if (c.netClasses[n] === undefined) { if (host && !(multiBoard && usedElsewhere(out, host, board, "net"))) { host.as.net = null; dropTagIfUnused(out, host); } continue; }
          if (!host) { host = {name: tagNamed(n) ? freeTagName(n + " (nets)") : n, as: {net: n, pair: null, xsignal: null}}; out.tags.push(host); }
          for (const net of c.netClasses[n]) addNetTag(out, net, host.name, multiBoard);
        }
      }
      if (xsChanged) {
        const now = new Map(c.xSignals.map(x => [x.name, x])), before = new Map(was.xSignals.map(x => [x.name, x]));
        const changed = changedKeys(Object.fromEntries(before), Object.fromEntries(now));
        const ccls = changedKeys(was.xSignalClasses, c.xSignalClasses);
        const xsAdded = [];
        for (const s of out.signals) if (forBoard(s, board) && s.paths) {
          const hit = s.paths.some(p => changed.has(p.name) || (p.tags || []).some(t => ccls.has(exportName(tagNamed(t) || {name: t}, "xsignal"))));
          if (!hit) continue;
          const target = isolateSignal(out, s, multiBoard, boards, oldModel, xsAdded);
          target.paths = target.paths.filter(p => !changed.has(p.name));
          for (const p of target.paths) if (p.tags) { p.tags = p.tags.filter(t => !ccls.has(exportName(tagNamed(t) || {name: t}, "xsignal"))); if (!p.tags.length) delete p.tags; }
          if (!target.paths.length) delete target.paths;
        }
        if (xsAdded.length) out.signals.push(...xsAdded);
        for (const n of ccls) if (c.xSignalClasses[n] === undefined) for (const t of out.tags.filter(t => exportName(t, "xsignal") === n)) { if (multiBoard && usedElsewhere(out, t, board, "xsignal")) continue; pinRoles(t, was, multiBoard); t.as.xsignal = null; dropTagIfUnused(out, t); }
        for (const s of fresh.signals) for (const p of s.paths || []) {
          if (!changed.has(p.name) && !(p.tags || []).some(t => ccls.has(t))) continue;
          let target = s.legs.flatMap(l => l.nets).map(n => signalWithSeed(out, board, n)).find(Boolean);
          if (target) target = isolateSignal(out, target, multiBoard, boards, oldModel);
          else { target = scoped({...clone(s), paths: []}); if (out.signals.some(x => lower(x.name) === lower(target.name))) target.name = uniqueName(target.name, new Set(out.signals.map(x => lower(x.name)))); out.signals.push(target); }
          target.paths ||= [];
          const i = target.paths.findIndex(x => x.name === p.name);
          if (i >= 0) target.paths[i] = clone(p); else target.paths.push(clone(p));
        }
        for (const t of fresh.tags) if (t.as.xsignal) { const have = tagNamed(t.name); if (!have) out.tags.push(clone(t)); else { pinRoles(have, was, multiBoard); have.as.xsignal = t.as.xsignal; } }
      }
    }
    return out;
  }
  const otherBoards = (r, board, boards) => (r.boards || boards.map(b => b.id)).filter(id => id !== board.id);
  function isolateSignal(out, s, board, boards, oldModel, pending = null) {
    if (!board || boards.length <= 1) return s;
    const others = otherBoards(s, board, boards);
    if (!others.length) return s;
    const pool = pending || out.signals;
    const names = () => new Set([...out.signals, ...(pending || [])].map(x => lower(x.name)));
    s.boards = others;
    const copy = clone(s);
    copy.id = sid(board.id, "split", s.id, out.signals.length + (pending ? pending.length : 0));
    copy.boards = [board.id];
    if (copy.kind === "diff" && !copy.stages) {
      const stNames = oldModel ? oldModel.stages().filter(st => st.id === s.id).sort((a, b) => a.stage - b.stage).map(st => st.name) : [];
      copy.stages = stNames.length ? stNames : [s.name];
    }
    copy.name = uniqueName(s.name, names());
    pool.push(copy);
    for (const b of [...out.signals, ...(pending || [])]) {
      if (b.kind !== "bus" || !forBoard(b, board) || !b.members?.includes(s.id)) continue;
      if (otherBoards(b, board, boards).length) {
        if (!b.members.includes(copy.id)) b.members.push(copy.id);
      } else {
        b.members = b.members.map(m => m === s.id ? copy.id : m);
      }
    }
    return copy;
  }
  function stripNetTag(out, t, board, boards) {
    for (const n of Object.keys(out.nets || {})) {
      const next = [];
      for (const r of [].concat(out.nets[n])) {
        if (!forBoard(r, board) || !r.tags.some(x => lower(x) === lower(t))) { next.push(r); continue; }
        const rest = r.tags.filter(x => lower(x) !== lower(t));
        const others = board && boards.length > 1 ? otherBoards(r, board, boards) : [];
        if (others.length) next.push({...r, boards: others});
        if (rest.length) next.push(others.length ? {...r, boards: [board.id], tags: rest} : {...r, tags: rest});
      }
      if (next.length) out.nets[n] = next.length === 1 ? next[0] : next; else delete out.nets[n];
    }
  }
  function stripSignalTag(out, t, board, boards, oldModel, pred = null) {
    swapSignalTag(out, t, null, board, boards, oldModel, pred);
  }
  function swapSignalTag(out, t, nextTag, board, boards, oldModel, pred = null) {
    const added = [];
    for (const s of out.signals) {
      if (!forBoard(s, board) || !s.tags || pred && !pred(s) || !s.tags.some(x => lower(x) === lower(t))) continue;
      const target = isolateSignal(out, s, board, boards, oldModel, added);
      const rest = target.tags.filter(x => lower(x) !== lower(t));
      if (nextTag && !rest.some(x => lower(x) === lower(nextTag))) rest.push(nextTag);
      if (rest.length) target.tags = rest; else delete target.tags;
    }
    if (added.length) out.signals.push(...added);
  }
  // A tag another board's records still use keeps its role there (including bus-inherited & implicit tags).
  function usedElsewhere(out, t, board, role = "net") {
    if (!board) return false;
    const match = x => lower(x) === lower(t.name);
    const onOther = r => !r.boards || r.boards.some(id => id !== board.id);
    if (role === "net") return Object.values(out.nets || {}).some(v => [].concat(v).some(r => onOther(r) && r.tags.some(match))) ||
      out.signals.some(s => onOther(s) && (s.tags || []).some(match));
    const busHas = pred => out.signals.some(b => b.kind === "bus" && onOther(b) && (b.tags || []).some(match) &&
      (b.members || []).some(id => { const m = out.signals.find(x => x.id === id); return m && onOther(m) && pred(m); }));
    if (role === "pair") return out.signals.some(s => s.kind === "diff" && onOther(s) && (s.tags || []).some(match)) || busHas(m => m.kind === "diff");
    return out.signals.some(s => onOther(s) && ((s.paths || []).some(p => (p.tags || []).some(match)) ||
      !t.as && s.paths?.length && (s.tags || []).some(match))) || (!t.as && busHas(m => m.paths?.length));
  }
  function dropTagIfUnused(out, t) {
    const match = x => lower(x) === lower(t.name);
    const used = out.signals.some(s => (s.tags || []).some(match) || (s.paths || []).some(p => (p.tags || []).some(match))) ||
      Object.values(out.nets || {}).some(v => [].concat(v).some(r => r.tags.some(match)));
    const i = out.tags.indexOf(t);
    if (!used && i >= 0 && (!t.as || Object.values(t.as).every(v => v === null))) out.tags.splice(i, 1);
  }
  // Removes a record from one board: deleted on a single board, else narrowed to the other boards.
  function dropFor(store, rec, board, boards) {
    if (board && boards.length > 1) { rec.boards = (rec.boards || boards.map(b => b.id)).filter(id => id !== board.id); if (rec.boards.length) return; }
    store.signals.splice(store.signals.indexOf(rec), 1);
  }
  function addNetTag(store, net, tag, board) {
    store.nets ||= {};
    const recs = store.nets[net] ? (Array.isArray(store.nets[net]) ? store.nets[net] : [store.nets[net]]) : [];
    let r = recs.find(x => board ? x.boards?.length === 1 && x.boards[0] === board.id : !x.boards);
    if (!r) recs.push(r = board ? {tags: [], boards: [board.id]} : {tags: []});
    if (!r.tags.includes(tag)) r.tags.push(tag);
    store.nets[net] = recs.length === 1 ? recs[0] : recs;
  }
  const signalWithSeed = (store, board, net) => store.signals.find(s => forBoard(s, board) && s.legs?.some(l => l.nets.includes(net)));


  // ------------------------------------------------------------------ schematic directives (a live source)
  // Signal and tag intent placed on the schematic: the legacy properties netClass ("A,B") and diffPair on
  // net labels, ports, power ports, off-sheet connectors and wires, the 1.4 fields signal, polarity (1|-1)
  // and tags (["HS"] or "HS,USB"), and the same fields on a directive item (kind "directive", net from its
  // `net`). Collected from the sheets whenever the model is built and never copied into the store: deleting
  // the directive removes the intent; it reaches the board at once, as one undoable schematic edit.
  // docs/design/unified-rules-and-checks.md §1.5: impedance, rules, params and waive pass through for the
  // rule sources. -> {records:[{sheet, item, net, signal?, polarity?, diffPair?, tags, netTags, ...}], issues}
  const DIRECTIVE_KINDS = new Set(["netlabel", "port", "power", "offsheet", "wire", "directive", "blanket"]);
  const listOf = v => Array.isArray(v) ? v.filter(x => typeof x === "string").map(x => x.trim()).filter(Boolean) : typeof v === "string" ? v.split(",").map(x => x.trim()).filter(Boolean) : [];
  const hasDirective = i => i && DIRECTIVE_KINDS.has(i.kind) && (i.kind === "directive" || i.netClass != null || i.diffPair != null || i.signal != null || i.polarity != null || i.tags != null || i.impedance != null || i.rules != null || i.params != null || i.waive != null);
  const directiveCache = new WeakMap();
  const EMPTY_DIRECTIVES = Object.freeze({records: Object.freeze([]), issues: Object.freeze([]), stamp: null});
  const directiveResults = new WeakMap();
  function blanketNetsOf(sheet, defs, blanket, g, masked) {
    try { return [...new Set([...(Host.get("schObjects")?.blanketNets?.(sheet, defs, blanket, g, masked)?.nets || [])].filter(n => validName(n)))].sort(natural); }
    catch { return []; }
  }
  function inferDiffLeg(net) {
    const NI = Host.get("netIntent");
    if (NI?.polarity) {
      try {
        const p = NI.polarity(net);
        if (p?.stem) return {name: String(p.stem).replace(/^.*\//, "") || net, polarity: p.known === false ? null : p.polarity};
      } catch {}
    }
    const m = /^(.+?)[_\-.]?([PN+-])$/i.exec(net);
    return m ? {name: m[1], polarity: /[P+]/i.test(m[2]) ? 1 : -1} : null;
  }
  function directives(project, o = {}) {
    const records = [], issues = [];
    if (!project?.documents) return EMPTY_DIRECTIVES;
    let defs = null, hier;
    const hierarchy = G.WaffleHierarchy, A = G.Waffle, SO = Host.get("schObjects");
    // A wire's or placed directive's net can come from another sheet. Share the hierarchy's
    // certified electrical graph only when a directive needs its connectivity map.
    function wireGraph(version) {
      if (hier !== undefined) return hier;
      defs = defsOf(project, version) || new Map();
      try { hier = (hierarchy?.compileCached ?? hierarchy?.compile)?.(project, {defs, publish:false}) || null; }
      catch { hier = null; }
      return hier;
    }
    const soVer = Host.version("schObjects"), niVer = Host.version("netIntent");
    for (const sheet of project.documents) {
      if (sheet?.kind !== "schematic" || !Array.isArray(sheet.items)) continue;
      const vk = versionKey(sheet, project, o), hit = directiveCache.get(sheet);
      if (hit && vk.key && hit.key === vk.key && hit.items === sheet.items && hit.name === sheet.name &&
          hit.soVer === soVer && hit.niVer === niVer &&
          (!hit.needsGraph || hit.graph && hit.graph === wireGraph(vk.library))) {
        records.push(...hit.records); issues.push(...hit.issues); continue;
      }
      const mine = [], bad = [], items = sheet.items.filter(hasDirective);
      const needsGraph = items.some(item => item.kind === "wire" || item.kind === "directive" || item.kind === "blanket");
      const graph = needsGraph ? wireGraph(vk.library) : null;
      if (needsGraph && !defs) defs = defsOf(project, vk.library) || new Map();
      const masked = SO?.maskedIds ? SO.maskedIds(sheet, defs || new Map()) : null;
      let sheetGraph = null, busNets = null;
      const getSheetGraph = () => {
        if (sheetGraph !== null) return sheetGraph;
        let g = graph?.byDoc?.get(sheet.id) || null;
        if (!g) try { g = A?.connectivity?.(sheet, defs || new Map()) || null; } catch { g = null; }
        return sheetGraph = g || {byWire: new Map(), byPin: new Map(), nets: []};
      };
      const blankets = sheet.items.filter(x => x.kind === "blanket" && !masked?.has(x.id));
      const blanketNetsCache = new Map();
      const getBlanketNets = b => {
        if (blanketNetsCache.has(b.id)) return blanketNetsCache.get(b.id);
        const nets = blanketNetsOf(sheet, defs || new Map(), b, getSheetGraph(), masked);
        blanketNetsCache.set(b.id, nets);
        return nets;
      };
      let placedIdx = null;
      const getPlacedIndex = () => {
        if (placedIdx) return placedIdx;
        const labelsAt = new Map(), pinsAt = new Map(), entriesAt = new Map();
        const wireH = new Map(), wireV = new Map(), wireDiag = [];
        const pKey = A?.pointKey || (p => Math.round(p[0] * 10000) + "," + Math.round(p[1] * 10000));
        const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
        for (const o of sheet.items) {
          if (masked?.has(o.id)) continue;
          if (o.kind === "wire" && Array.isArray(o.points) && o.points.length > 1) {
            for (let k = 1; k < o.points.length; k++) {
              const p0 = o.points[k - 1], p1 = o.points[k], seg = {w: o, a: p0, b: p1};
              if (p0[1] === p1[1]) pushMap(wireH, Math.round(p0[1] * 100), seg);
              else if (p0[0] === p1[0]) pushMap(wireV, Math.round(p0[0] * 100), seg);
              else wireDiag.push(seg);
            }
          } else if (A?.isNetTag(o)) {
            if (Number.isFinite(o.x) && Number.isFinite(o.y)) pushMap(labelsAt, pKey([o.x, o.y]), o);
          } else if (o.kind === "part" && A?.pins) {
            const def = defs?.get?.(o.def);
            if (!def) continue;
            for (const pin of A.pins(o, def, "schematic")) pushMap(pinsAt, pKey(pin.at), {part: o, pin});
          } else if (o.kind === "sheetsymbol" && SO?.entryPoint) {
            for (const e of o.entries || []) {
              const ep = SO.entryPoint(o, e);
              pushMap(entriesAt, pKey(ep), {sym: o, entry: e, ep});
            }
          }
        }
        const wireAt = (pt, tol, g) => {
          if (!A?.nearSegment) return null;
          const scan = list => {
            for (const s of list || []) if (A.nearSegment(pt, s.a, s.b) < tol) {
              const n = g.byWire?.get(s.w.id) || "";
              if (validName(n)) return {w: s.w, n};
            }
          };
          const by = Math.round(pt[1] * 100), bx = Math.round(pt[0] * 100);
          for (const l of [wireH.get(by - 1), wireH.get(by), wireH.get(by + 1), wireV.get(bx - 1), wireV.get(bx), wireV.get(bx + 1), wireDiag]) { const r = scan(l); if (r) return r; }
          return null;
        };
        return placedIdx = {pKey, labelsAt, pinsAt, entriesAt, wireAt};
      };
      const resolvePlaced = item => {
        const explicitNet = () => { const n = String(item.net ?? "").trim(); return {nets: validName(n) ? [n] : [], targetKind: "net"}; };
        if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) return explicitNet();
        const pt = [item.x, item.y], g = getSheetGraph(), tol = 1e-3;
        const textOrBus = raw => {
          const t = String(raw ?? "").trim();
          if (SO?.isBus?.(t)) return {nets: [...new Set(SO.busMembers(t).filter(m => validName(m)))].sort(natural), targetKind: "bus"};
          return validName(t) ? {nets: [t], targetKind: "net"} : null;
        };
        for (const b of blankets) if (SO?.blanketPerimeter?.(b, pt, 0.25)) return {nets: getBlanketNets(b), targetKind: "blanket"};
        if (A?.nearSegment && SO?.busNetworks) {
          busNets ??= SO.busNetworks(sheet);
          for (const bn of busNets) if (bn.buses.some(b => b.points.some((q, k) => k > 0 && A.nearSegment(pt, b.points[k - 1], q) < tol)))
            return {nets: [...new Set(bn.names.flatMap(n => SO.busMembers(n.name)).filter(m => validName(m)))].sort(natural), targetKind: "bus"};
        }
        const idx = getPlacedIndex(), pk = idx.pKey(pt);
        const hitWire = idx.wireAt(pt, tol, g);
        if (hitWire) return {nets: [hitWire.n], targetKind: "net"};
        for (const o of idx.labelsAt.get(pk) || []) { const r = textOrBus(o.text); if (r) return r; }
        for (const {part, pin} of idx.pinsAt.get(pk) || []) { const n = g.byPin?.get(part.id + "/" + pin.number) || ""; if (validName(n)) return {nets: [n], targetKind: "net"}; }
        for (const {entry} of idx.entriesAt.get(pk) || []) { const r = textOrBus(entry.name); if (r) return r; }
        for (const b of blankets) if (SO?.blanketContains?.(b, pt)) return {nets: getBlanketNets(b), targetKind: "blanket"};
        return explicitNet();
      };
      for (const i of items) {
        if (masked?.has(i.id)) continue;
        let nets = [], targetKind = "net";
        const placed = i.kind === "directive" && (i.directiveKind != null || (Number.isFinite(i.x) && Number.isFinite(i.y)));
        if (i.kind === "directive") {
          const res = resolvePlaced(i);
          nets = res.nets; targetKind = res.targetKind;
        } else if (i.kind === "blanket") {
          nets = getBlanketNets(i);
          targetKind = "blanket";
        } else if (i.kind === "wire") {
          const n = getSheetGraph().byWire?.get(i.id) || "";
          if (validName(n)) nets = [n];
        } else {
          const n = String(i.text ?? "").trim();
          if (validName(n)) nets = [n];
        }
        if (!nets.length) { bad.push({kind: "directive", sheet: sheet.id, item: i.id, text: sheet.name + ": a signal or tag directive is not on a named net."}); continue; }
        const rawSig = typeof i.signal === "string" && i.signal.trim() ? i.signal.trim() : null;
        const rawDp = typeof i.diffPair === "string" && i.diffPair.trim() ? i.diffPair.trim() : null;
        const autoDiff = placed && i.directiveKind === "diffPair" && !rawSig && !rawDp;
        for (const net of nets) {
          const r = {sheet: sheet.id, sheetName: sheet.name, item: i.id, net, tags: listOf(i.tags), netTags: listOf(i.netClass)};
          if (placed) { r.placed = true; r.directiveKind = i.directiveKind || "parameterSet"; r.targetKind = targetKind; if (nets.length > 1) r.targetNets = nets; }
          if (rawSig) r.signal = rawSig;
          if (rawDp) r.diffPair = rawDp;
          if (i.polarity === 1 || i.polarity === -1) r.polarity = i.polarity;
          if (autoDiff) {
            const leg = inferDiffLeg(net);
            if (leg) {
              r.diffPair = leg.name;
              if (r.polarity == null && (leg.polarity === 1 || leg.polarity === -1)) r.polarity = leg.polarity;
            } else {
              bad.push({kind: "directive", sheet: sheet.id, item: i.id, text: sheet.name + ": differential pair directive on " + net + " needs a pair name or _P/_N suffix."});
            }
          }
          for (const k of ["impedance", "rules", "params", "waive"]) if (i[k] != null) r[k] = clone(i[k]);
          mine.push(r);
        }
      }
      directiveCache.set(sheet, {key: vk.key, items: sheet.items, name: sheet.name, soVer, niVer, needsGraph, graph, records: mine, issues: bad});
      records.push(...mine); issues.push(...bad);
    }
    if (!records.length && !issues.length) return EMPTY_DIRECTIVES;
    // The same identity while nothing changed, so models built on it stay memoised.
    const key = JSON.stringify([records, issues]), hit = directiveResults.get(project);
    if (hit && hit.key === key) return hit.result;
    const result = {records, issues};
    result.stamp = result;
    directiveResults.set(project, {key, result});
    return result;
  }
  // Derived declarations from the directives, merged into a store copy for the model (never written).
  // Stored signals win over a directive of the same name (the directive is reported).
  // When a PCB exists (`board != null`), placed `kind: "directive"` items flow to the PCB explicitly
  // through the ECO (eco.js) rather than mutating the board live; without a PCB (`board == null`,
  // schematic-only Constraint Manager), all directives are visible immediately.
  const derivedStores = new WeakMap();
  function withDirectives(project, store, board, dirs = directives(project), base) {
    const {records, issues} = dirs;
    const activeRecords = board ? records.filter(r => !r.placed) : records;
    if (!activeRecords.length && !issues.length) return store;
    base ??= JSON.stringify(store);
    const mode = board ? "pcb" : "sch", niVer = Host.version("netIntent");
    const memo = derivedStores.get(store);
    if (memo && memo.dirs === dirs.stamp && memo.base === base && memo.mode === mode && memo.niVer === niVer) return memo.out;
    const out = derive(store, activeRecords, issues);
    derivedStores.set(store, {dirs: dirs.stamp, base, mode, niVer, out});
    return out;
  }
  function orientPair(nets, polOf, cmpFn = natural) {
    const pol = typeof polOf === "function" ? nets.map(polOf) : nets.map(n => polOf?.get?.(n) ?? null);
    if (pol[0] === 1 || pol[1] === -1) return {positive: nets[0], negative: nets[1], assumed: false};
    if (pol[0] === -1 || pol[1] === 1) return {positive: nets[1], negative: nets[0], assumed: false};
    try { const o = Host.get("netIntent")?.orient?.(nets); if (o) return {positive: o.positive, negative: o.negative, assumed: o.known === false}; } catch {}
    const [positive, negative] = [...nets].sort(cmpFn);
    return {positive, negative, assumed: true};
  }
  function derive(store, records, issues) {
    const out = {...store, signals: [...(store.signals || [])], nets: {...(store.nets || {})}, signalTags: {}, directiveIssues: [...issues]};
    const stored = new Set(out.signals.map(s => lower(s.name))), named = new Map(), seedsOf = new Map(out.signals.map(s => [lower(s.name), (s.legs || []).flatMap(l => l.nets).sort(natural).join("\u0001")]));
    for (const r of records) {
      for (const t of r.netTags) { const was = out.nets[r.net]; const recs = was ? (Array.isArray(was) ? was : [was]).map(x => ({...x, tags: [...x.tags]})) : []; let x = recs.find(q => !q.boards); if (!x) recs.push(x = {tags: []}); if (!x.tags.includes(t)) x.tags.push(t); out.nets[r.net] = recs.length === 1 ? recs[0] : recs; }
      const name = r.signal || r.diffPair;
      if (name) { const k = lower(name); if (!named.has(k)) named.set(k, {name, diff: false, nets: new Map(), tags: new Set(), origin: r}); const g = named.get(k); if (r.diffPair || r.polarity) g.diff = true; if (!g.nets.has(r.net) || r.polarity) g.nets.set(r.net, r.polarity ?? g.nets.get(r.net) ?? null); r.tags.forEach(t => g.tags.add(t)); }
      else if (r.tags.length) { const t = out.signalTags[r.net] ||= []; for (const x of r.tags) if (!t.includes(x)) t.push(x); }
    }
    for (const g of [...named.values()].sort((a, b) => natural(a.name, b.name))) {
      // A stored signal of the same name wins; when it has the same nets (an older ECO copied it) say nothing.
      if (stored.has(lower(g.name))) { if (seedsOf.get(lower(g.name)) === [...g.nets.keys()].sort(natural).join("\u0001")) continue; out.directiveIssues.push({kind: "double", signal: g.name, text: "Signal " + g.name + " is declared in the Signals panel and by a schematic directive; the stored one is used."}); continue; }
      const id = "dir-" + hash(lower(g.name)).slice(3, 15), origin = {kind: "directive", doc: g.origin.sheet, item: g.origin.item}, tags = [...g.tags].sort(natural);
      const nets = [...g.nets.keys()];
      if (!g.diff) { out.signals.push({id, name: g.name, kind: "single", legs: [{nets}], ...(tags.length ? {tags} : {}), origin}); stored.add(lower(g.name)); continue; }
      if (nets.length !== 2) { out.directiveIssues.push({kind: "pair", signal: g.name, text: "Differential pair " + g.name + " needs two nets; its directives name " + (nets.sort(natural).join(", ") || "none") + "."}); continue; }
      const {positive: pos, negative: neg, assumed} = orientPair(nets, g.nets);
      if (assumed) out.directiveIssues.push({kind: "polarity", signal: g.name, text: "Polarity of " + g.name + " was assumed (+ = " + pos + "). Set polarity on its directive, or flip it in Signals, if that is wrong."});
      out.signals.push({id, name: g.name, kind: "diff", legs: [{polarity: 1, nets: [pos]}, {polarity: -1, nets: [neg]}], ...(tags.length ? {tags} : {}), origin});
      stored.add(lower(g.name));
    }
    return out;
  }

  // ------------------------------------------------------------------ the model
  function exportName(t, kind) { if (t.as && own(t.as, kind)) return t.as[kind]; return t.name; }
  const models = new WeakMap(), defsMemo = new WeakMap(), storeInputs = new WeakMap();
  function defsOf(project, version) {
    const lib = project?.library;
    if (!Array.isArray(lib)) return null;
    let d = defsMemo.get(lib);
    if (!d || d.n !== lib.length || (version != null ? d.version !== version : lib.some(x => d.map.get(x.id) !== x))) {
      d = {n: lib.length, version, map: new Map(lib.map(x => [x.id, x]))};
      defsMemo.set(lib, d);
    }
    return d.map;
  }
  function storeInput(store, undo, version) {
    const hit = storeInputs.get(store);
    if (version != null && hit?.undo === undo && hit.version === version) return hit.input;
    const input = JSON.stringify(store);
    if (version != null) storeInputs.set(store, {undo, version, input});
    return input;
  }
  // M: {store, signals, byNet, issues, signalOf(net), tagsOf(net), netsOfTag(tag), netsOfSignal(name),
  //     stages(), pairOf(net), paths(), legacy() -> canonical legacy keys, netClasses(), diffPairs(), ...}
  // A board outside any known project models alone, through one stable wrapper (so the memos hold).
  const solos = new WeakMap(), soloOf = board => { let p = solos.get(board); if (!p) solos.set(board, p = {documents: [board]}); return p; };
  const projectModels = new WeakMap();
  function model(project, board, o = {}) {
    if (!board && !project) fail("Choose a board or project.");
    project ||= projectOf(board);
    if (board && project) owners.set(board, project);
    // Replay can keep the store reference. Compare its content when the committed project inputs advance.
    const native = project && effective(project), base = native || (board ? fromLegacy(project || soloOf(board)) : {version: VERSION, signals: [], tags: [], nets: {}});
    const undo = o.store || G.WaffleJournal, fullStore = typeof undo?.outer === "function" && typeof undo?.libraryVersion === "function";
    const recorded = fullStore && board && project && undo.documentVersions?.(board, project);
    const input = native ? storeInput(base, undo, recorded ? undo.outer() : null) : base;
    const libraryVersion = recorded ? recorded.library : null;
    const dirs = directives(project, o), I = index(board, project, o), defs = o.defs || defsOf(project, libraryVersion);
    const cache = board ? models : projectModels, cacheKey = board || project, niVer = Host.version("netIntent");
    const per = cache.get(cacheKey);
    if (per && per.undo === undo && per.base === base && per.input === input && per.dirs === dirs.stamp && per.gen === I.gen &&
        per.I === I && per.defs === defs && per.libraryVersion === libraryVersion && per.niVer === niVer) return per.M;
    const M = build(project, board || null, withDirectives(project, base, board || null, dirs, input), I, defs, !!project?.signals);
    cache.set(cacheKey, {undo, base, input, dirs: dirs.stamp, gen: I.gen, I, defs, libraryVersion, niVer, M});
    return M;
  }
  function build(project, board, store, I, defs, adopted) {
    const issues = [...(store.directiveIssues || [])], sigs = [], byId = new Map();
    for (const decl of store.signals || []) {
      if (!forBoard(decl, board)) continue;
      const s = {id: decl.id, name: decl.name, kind: decl.kind, decl, tags: [...(decl.tags || [])], exclude: new Set(decl.exclude || []), through: new Set(decl.through || []), legs: [], busses: [], derived: decl.origin?.kind === "directive"};
      byId.set(s.id, s);
      if (decl.kind === "bus") { s.members = [...decl.members]; sigs.push(s); continue; }
      s.legs = (decl.legs || []).map(l => ({polarity: l.polarity, seeds: [...l.nets]}));
      sigs.push(s);
    }
    let leaf = sigs.filter(s => s.kind !== "bus");
    // Signal-level tags placed on a net (schematic directives): they go to the signal whose span holds the
    // net, else to a derived single-ended signal seeded there (one more spanning pass).
    const signalTags = Object.entries(store.signalTags || {});
    if (signalTags.length) {
      const probe = leaf.map(s => ({...s, legs: s.legs.map(l => ({...l}))}));
      const covered = spanAll(probe, I, store, defs, []), used = new Set(sigs.map(s => lower(s.name)));
      for (const [net, tags] of signalTags) if (!covered.has(net)) {
        const id = "dir-net-" + hash(net).slice(3, 15), decl = {id, name: uniqueName(net, used), kind: "single", legs: [{nets: [net]}], tags: [...tags], origin: {kind: "directive", net}};
        const s = {id, name: decl.name, kind: "single", decl, tags: [], exclude: new Set(), through: new Set(), legs: [{polarity: undefined, seeds: [net]}], busses: [], derived: true};
        sigs.push(s); byId.set(id, s);
      }
      leaf = sigs.filter(s => s.kind !== "bus");
    }
    const owner = spanAll(leaf, I, store, defs, issues);
    for (const s of leaf) for (const l of s.legs) { l.nets = l.span.nets; l.parts = l.span.parts; l.depth = l.span.depth; delete l.span; }
    for (const [net, tags] of signalTags) { const w = owner.get(net)?.sig; if (w) for (const t of tags) if (!w.tags.includes(t)) w.tags.push(t); }
    for (const b of sigs) if (b.kind === "bus") for (const m of b.members) byId.get(m)?.busses.push(b);
    const byNet = new Map();
    for (const s of leaf) s.legs.forEach((l, li) => { for (const n of l.nets) byNet.set(n, {sig: s, leg: li, polarity: l.polarity}); });
    // Tags: net-level, then signal-level, then the busses a signal is in.
    const tagMeta = new Map((store.tags || []).map(t => [lower(t.name), t]));
    const netTags = new Map();
    const put = (n, t) => { let x = netTags.get(n); if (!x) netTags.set(n, x = new Set()); x.add(t); };
    for (const [n, v] of Object.entries(store.nets || {})) for (const r of Array.isArray(v) ? v : [v]) if (forBoard(r, board)) for (const t of r.tags) put(n, t);
    const sigTags = s => [...s.tags, ...s.busses.flatMap(b => b.tags)];
    for (const s of leaf) for (const t of sigTags(s)) for (const l of s.legs) for (const n of l.nets) put(n, t);
    const tagsLower = new Map(); for (const [n, set] of netTags) tagsLower.set(n, new Set([...set].map(lower)));
    // Stages of each diff signal: the plus and minus nets at the same depth.
    let stageList = null;
    const stages = () => {
      if (stageList) return stageList;
      stageList = [];
      for (const s of leaf) {
        if (s.kind !== "diff") continue;
        const P = s.legs.find(l => l.polarity === 1), N = s.legs.find(l => l.polarity === -1);
        const depth = Math.max(...[...P.depth.values(), ...N.depth.values()], 0);
        for (let k = 0; k <= depth; k++) {
          const p = P.nets.filter(n => P.depth.get(n) === k), q = N.nets.filter(n => N.depth.get(n) === k);
          if (p.length === 1 && q.length === 1) stageList.push({name: s.decl.stages?.[k] ?? (k ? s.name + "." + k : s.name), positive: p[0], negative: q[0], signal: s.name, id: s.id, stage: k});
          else if (p.length || q.length) issues.push({kind: "stage", signal: s.name, stage: k, text: "Stage " + k + " of " + s.name + " does not pair one net on each leg (" + [...p, ...q].join(", ") + ")."});
        }
      }
      return stageList;
    };
    let pairByNet = null;
    const pairOf = net => { if (!pairByNet) { pairByNet = new Map(); for (const p of stages()) { pairByNet.set(p.positive, p); pairByNet.set(p.negative, p); } } return pairByNet.get(net) || null; };
    const refOf = id => I.parts.get(id)?.ref;
    const legacyEnd = e => ({ref: e.part ? refOf(e.part) ?? e.ref ?? e.part : e.ref, pin: e.pin});
    // Paths: stored ones; else one automatic path per spanned leg (source = the end part with more pins).
    let pathList = null;
    const paths = () => {
      if (pathList) return pathList;
      pathList = [];
      for (const s of leaf) {
        if (s.decl.paths?.length) { for (const p of s.decl.paths) pathList.push({...clone(p), signal: s.name, id: s.id, auto: false, tags: [...(p.tags || [])]}); continue; }
        for (const l of s.legs) {
          if (l.nets.length < 2) continue;
          // Ends: pins of parts the leg does not cross. Pull-ups, shunts and test points (parts with two
          // connected pins or fewer) are not ends when two larger parts are there.
          const crossed = new Set(l.parts.map(x => x.id)), all = [];
          for (const n of l.nets) for (const e of I.pinsOf.get(n) || []) if (!crossed.has(e.id)) all.push(e);
          const big = all.filter(e => Object.values(I.parts.get(e.id)?.pinNets || {}).filter(Boolean).length > 2);
          const ends = big.length === 2 ? big : all;
          if (ends.length !== 2 || ends[0].id === ends[1].id) continue;
          const pc = e => Object.keys(I.parts.get(e.id)?.pinNets || {}).length;
          const [a, b] = pc(ends[0]) !== pc(ends[1]) ? (pc(ends[0]) > pc(ends[1]) ? ends : [ends[1], ends[0]]) : natural(refOf(ends[0].id), refOf(ends[1].id)) <= 0 ? ends : [ends[1], ends[0]];
          const srcNet = I.parts.get(a.id).pinNets[a.pin];
          pathList.push({name: srcNet, from: {part: a.id, pin: a.pin}, to: {part: b.id, pin: b.pin}, through: [...new Set(l.parts.map(x => x.ref))], nets: [...l.nets], signal: s.name, id: s.id, auto: true, tags: []});
        }
      }
      return pathList;
    };
    // Class views (canonical form): what InNetClass & co. mean, and what exporters write.
    let legacyView = null;
    const legacy = () => {
      if (legacyView) return legacyView;
      const netClasses = {}, diffPairClasses = {}, xSignalClasses = {};
      const members = () => new Set(), add = (m, k, v) => slot(m, k, members).add(v);
      // Tags whose records are all scoped to other boards: their (declared) class is not this board's.
      const mark = (map, tn, here) => { const k = lower(tn); map.set(k, (map.get(k) ?? true) && !here); };
      const awayNet = new Map(), awayPair = new Map(), awayXs = new Map();
      for (const v of Object.values(store.nets || {})) for (const r of [].concat(v)) for (const tn of r.tags) mark(awayNet, tn, forBoard(r, board));
      for (const s of store.signals || []) {
        const here = forBoard(s, board);
        for (const tn of s.tags || []) { mark(awayNet, tn, here); if (s.kind === "diff" || s.kind === "bus") mark(awayPair, tn, here); }
        for (const p of s.paths || []) for (const tn of p.tags || []) mark(awayXs, tn, here);
      }
      for (const t of store.tags || []) {
        const n = exportName(t, "net"), p = exportName(t, "pair"), x = exportName(t, "xsignal"), fixed = !!t.as, lk = lower(t.name);
        if (n !== null && (fixed && t.as.net) && awayNet.get(lk) !== true) slot(netClasses, n, members);
        if (p !== null && (fixed && t.as.pair) && awayPair.get(lk) !== true) slot(diffPairClasses, p, members);
        if (x !== null && (fixed && t.as.xsignal) && awayXs.get(lk) !== true) slot(xSignalClasses, x, members);
        for (const m of t.altium?.pairMembers || []) if (p) add(diffPairClasses, p, m);
        for (const m of t.altium?.xsignalMembers || []) if (x) add(xSignalClasses, x, m);
      }
      for (const [net, set] of netTags) for (const tn of set) { const t = tagMeta.get(lower(tn)) || {name: tn}, n = exportName(t, "net"); if (n !== null) add(netClasses, n, net); }
      for (const p of stages()) { const s = byId.get(p.id); for (const tn of sigTags(s)) { const t = tagMeta.get(lower(tn)) || {name: tn}, n = exportName(t, "pair"); if (n !== null) add(diffPairClasses, n, p.name); } }
      for (const p of paths()) {
        if (p.auto) continue;
        for (const tn of p.tags) { const t = tagMeta.get(lower(tn)) || {name: tn}, n = exportName(t, "xsignal"); if (n !== null) add(xSignalClasses, n, p.name); }
        for (const tn of sigTags(byId.get(p.id))) { const t = tagMeta.get(lower(tn)); if (t && !t.as) add(xSignalClasses, t.name, p.name); }
      }
      const done = m => { const o = {}; for (const k of Object.keys(m).sort(cmp)) o[k] = [...m[k]].sort(cmp); return o; };
      const xs = paths().filter(p => !p.auto).map(p => { const e = {name: p.name, from: legacyEnd(p.from), to: legacyEnd(p.to)}; if (p.through?.length) e.through = [...p.through]; if (p.nets?.length) e.nets = [...p.nets]; return e; }).sort((a, b) => cmp(a.name, b.name));
      legacyView = {netClasses: done(netClasses), diffPairs: stages().map(p => ({name: p.name, positive: p.positive, negative: p.negative})).sort((a, b) => cmp(a.name, b.name)),
        diffPairClasses: done(diffPairClasses), xSignals: xs, xSignalClasses: done(xSignalClasses)};
      return legacyView;
    };
    const signalOf = net => { const e = byNet.get(net); return e ? {id: e.sig.id, name: e.sig.name, kind: e.sig.kind, polarity: e.polarity ?? null, leg: e.leg, stage: pairOf(net)?.stage ?? null} : null; };
    const netsOfSignal = name => {
      const s = sigs.find(x => lower(x.name) === lower(name)); if (!s) { const p = stages().find(x => lower(x.name) === lower(name)); return new Set(p ? [p.positive, p.negative] : []); }
      const out = new Set(), walk = (x, seen = new Set()) => { if (seen.has(x.id)) return; seen.add(x.id); if (x.kind === "bus") x.members.forEach(m => byId.has(m) && walk(byId.get(m), seen)); else for (const l of x.legs) l.nets.forEach(n => out.add(n)); };
      walk(s); return out;
    };
    const netsOfTag = tag => { const t = lower(tag), out = new Set(); for (const [n, set] of tagsLower) if (set.has(t)) out.add(n); return out; };
    const M = {project, board, store, adopted, signals: sigs, byId, byNet, issues, index: I,
      signalOf, tagsOf: net => tagsLower.get(net) || new Set(), tagNames: net => [...(netTags.get(net) || [])], netsOfTag, netsOfSignal, stages, pairOf, paths, legacy,
      netClasses: () => clone(legacy().netClasses), diffPairs: () => legacy().diffPairs.map(p => ({...p})), diffPairClasses: () => clone(legacy().diffPairClasses),
      xSignals: () => clone(legacy().xSignals), xSignalClasses: () => clone(legacy().xSignalClasses)};
    stages(); // its issues (unpaired stages) belong to every reader of M.issues
    return M;
  }

  // The scope seam for rules.js compile() and query.js: maps in the shapes they already use, plus the
  // signal and tag lookups. null when the project has no store (the legacy keys are then exact).
  const envs = new WeakMap();
  function scopeEnv(board, project, o = {}) {
    project ||= projectOf(board);
    const dirs = directives(project, o);
    const hasLiveDirs = board ? dirs.records.some(r => !r.placed) : dirs.records.length > 0;
    if ((!board && !project) || !plain(project?.signals) && !hasLiveDirs) return null;
    const M = model(project, board || null, o), hit = envs.get(M);
    if (hit) return hit;
    const L = M.legacy(), lowerSet = a => new Set(a.map(lower));
    const classes = new Map(Object.entries(L.netClasses).map(([k, v]) => [k, new Set(v)]));
    const pairs = new Map(M.stages().map(p => [p.name, {name: p.name, positive: p.positive, negative: p.negative, signal: p.signal}]));
    const pairOfNet = new Map(); for (const p of pairs.values()) { pairOfNet.set(p.positive, p); pairOfNet.set(p.negative, p); }
    const pairClasses = new Map(Object.entries(L.diffPairClasses).map(([k, v]) => [k, new Set(v)]));
    // xSignal index in query.js's shape: byName lower(path) -> Set(lower(net)); classes; classNets.
    const byName = new Map(), xc = new Map(), classNets = new Map();
    // A stored path's nets: its own list, else its end pins' nets (as query.js reads lengthTuning xSignals),
    // never the whole signal.
    const byRef = new Map(); for (const part of M.index.parts.values()) if (part.ref && !byRef.has(part.ref)) byRef.set(part.ref, part);
    const endNet = e => (e?.part ? M.index.parts.get(e.part) : byRef.get(e?.ref))?.pinNets?.[e?.pin];
    for (const p of M.paths()) { const nets = p.nets?.length ? p.nets : [...new Set([endNet(p.from), endNet(p.to)].filter(Boolean))]; byName.set(lower(p.name), lowerSet(nets)); }
    for (const [k, v] of Object.entries(L.xSignalClasses)) xc.set(lower(k), lowerSet(v));
    for (const [c, names] of xc) { const s = new Set(); for (const n of names) for (const net of byName.get(n) || []) s.add(net); classNets.set(c, s); }
    const env = {model: M, classes, pairs, pairOfNet, pairClasses, xs: {byName, classes: xc, classNets},
      signalOf: M.signalOf, tagsOf: M.tagsOf, netsOfTag: M.netsOfTag, netsOfSignal: M.netsOfSignal, pairOf: M.pairOf,
      hasTag: (net, tag) => !!net && M.tagsOf(net).has(lower(tag)), inSignal: (net, name) => !!net && M.netsOfSignal(name).has(net),
      pathTags: name => { const p = M.paths().find(x => lower(x.name) === lower(name)); if (!p) return new Set(); const s = M.byId.get(p.id); return new Set([...p.tags, ...(s ? [...s.tags, ...s.busses.flatMap(b => b.tags)] : [])].map(lower)); }};
    envs.set(M, env);
    return env;
  }

  // ------------------------------------------------------------------ writing
  function toLegacyFrom(project, store, board, direct = false) {
    if (!direct && project && store === project.signals) return model(project, board).legacy();
    return build(project, board, withDirectives(project, store, board), index(board, project), defsOf(project), true).legacy();
  }
  function toLegacy(project, board) { return model(project, board).legacy(); }
  // A board's {xSignals, xSignalClasses} as the model gives them (canonical; shared, never edit it).
  const NO_XS = Object.freeze({xSignals: Object.freeze([]), xSignalClasses: Object.freeze({})});
  function xsView(board, project, o = {}) {
    project ||= projectOf(board);
    // Cheap answer for the usual board: no stored paths or xSignal classes, and no imported records.
    const st = project && effective(project);
    if (st ? !(st.signals || []).some(x => x.paths?.length) && !(st.tags || []).some(t => t.as?.xsignal || t.altium?.xsignalMembers) : !board?.sourceClasses?.length) return NO_XS;
    try { const L = model(project, board, o).legacy(); return {xSignals: L.xSignals, xSignalClasses: L.xSignalClasses}; }
    catch { return NO_XS; }
  }
  // A pure legacy view uses reproducible scratch IDs for selection. At the
  // first real edit, keep the selection valid through the callback and persist
  // the adopted UUIDs alongside any references from newly created buses.
  function materializeSignals(store, pending) {
    const ids = new Map();
    for (const signal of store.signals || []) if (pending(signal.id)) {
      const old = signal.id;
      signal.id = globalThis.WaffleUUID.next();
      ids.set(old, signal.id);
    }
    if (ids.size) for (const signal of store.signals || []) if (signal.kind === "bus") {
      signal.members = signal.members.map(id => ids.get(id) ?? id);
    }
  }
  // A board's net classes, pairs, pair classes, xSignals and xSignal classes become `keys` ({netClasses?,
  // diffPairs?, diffPairClasses?, xSignals?, xSignalClasses?}: an importer's, an editor's or a wizard's view);
  // what the keys cannot say (spans, exclusions, intent, buses, ids) is kept. One edit; false when nothing changes.
  function applyClasses(project, board, keys) {
    if (!project) fail("Open a project first.");
    if (project.atriumCompat?.top?.signals) fail("The signals in this file were saved by a newer Waffle. Edit them there; this version keeps them unchanged.");
    attach(project);
    const base = effective(project) || fromLegacy(project), cur = canonicalLegacy(toLegacyFrom(project, base, board, true));
    const c = canonicalLegacy({...cur, ...Object.fromEntries(["netClasses", "diffPairs", "diffPairClasses", "xSignals", "xSignalClasses"].filter(k => keys?.[k] !== undefined).map(k => [k, keys[k]]))});
    if (sameKeys(c, cur)) return false;
    // Without a store the keys are lifted exactly (as every board's own keys are); with one, folded in.
    const rulesChanged = hash(rulesPart(c)) !== hash(rulesPart(cur)), xsChanged = hash(xsPart(c)) !== hash(xsPart(cur));
    const store = plain(project.signals) ? reconcile(project, base, [{board, c, rulesChanged, xsChanged}]) :
      board ? clone(fromLegacyOf(project, {[board.id]: c})) : clone({version: VERSION, ...boardFromLegacy(null, project, c)});
    const storedIds = new Set((project.signals?.signals || []).map(signal => signal.id));
    materializeSignals(store, id => !storedIds.has(id));
    store.version = VERSION;
    validate(store);
    project.signals = store;
    return true;
  }
  // Adopts (first edit), applies fn(store) and validates. The caller wraps it in
  // the editor's edit step (or the MCP mutation), so it is one undo step.
  function edit(project, fn) {
    if (!project) fail("Open a project first.");
    if (project.atriumCompat?.top?.signals) fail("The signals in this file were saved by a newer Waffle. Edit them there; this version keeps them unchanged.");
    attach(project);
    const base = effective(project) || fromLegacy(project);
    const store = clone(base);
    const result = fn(store);
    if (!project.signals) {
      const projected = new Set(base.signals.map(signal => signal.id));
      materializeSignals(store, id => projected.has(id));
    }
    store.version = VERSION;
    validate(store);
    project.signals = store;
    return result;
  }
  // A new name for a net in every stored seed, net tag and path cache.
  function renameNet(store, from, to) {
    let n = 0;
    for (const s of store.signals || []) {
      for (const l of s.legs || []) if (l.nets.includes(from)) {
        l.nets = [...new Set(l.nets.map(net => net === from ? to : net))]; n++;
      }
      for (const p of s.paths || []) if (p.nets?.includes(from)) {
        p.nets = p.nets.map(net => net === from ? to : net); n++;
      }
    }
    if (store.nets && own(store.nets, from)) { const v = store.nets[from]; delete store.nets[from]; if (store.nets[to]) { const a = [].concat(store.nets[to], v); store.nets[to] = a.length === 1 ? a[0] : a; } else store.nets[to] = v; n++; }
    return n;
  }

  const registerWithModel = W => {
    W.registerValidator?.("signals", {
      project(p, {invalid, lenient}) {
        if (p.signals != null) validate(p.signals, invalid, lenient);
      },
      afterProject(p, {normalize}) {
        if (normalize) attach(p);
      }
    });
  };
  Host.when("model", registerWithModel, "validator:signals");

  return Object.freeze({VERSION, KINDS, validate, attach, bindOwner, projectOf, series, seriesPairs, channelPairs, seriesAcross, model, scopeEnv, fromLegacy, toLegacy, canonicalLegacy, legacyOf, effective,
    edit, applyClasses, xsView, renameNet, hash, exportName, supply, hasDirective, directives, orientPair,
    // The netlist index of a board ({parts, pinsOf, gen}), as model() reads it.
    index});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSignals;
