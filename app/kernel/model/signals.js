"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// Signals (docs/design/signal-model.md): unified model for nets, diff pairs, xSignals, tags, and directives.
globalThis.WaffleSignals = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, VERSION = 1, KINDS = ["single", "diff", "bus"];
  const MAX_DEPTH = 3, MAX_LEG = 32, MAX_FANOUT = 8, SERIES2 = /^(R|C|L|FB|JP|NT|Z)\d/i, NETWORK = /^(RN|RA|RP|RR)\d/i;
  const POWER = /^(?:[ADPS]?GND\w*|GND\w*|VSS\w*|VCC\w*|VDD\w*|VEE\w*|VBUS\w*|VBAT\w*|VIN\w*|VREF\w*|VTT\w*|VPP\w*|PWR\w*|[+-]?\d+V\d*\w*|[+-]?\d+(?:\.\d+)?V\w*|P\d+V\d*\w*|\+\w+)$/i;
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o), own = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k);
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v)), fail = m => { throw Error(m); };
  const lower = s => String(s).toLowerCase(), cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"}) || cmp(a, b);
  const validName = (s, max = 512) => typeof s === "string" && !!s.trim() && s === s.trim() && s.length <= max && !/[\u0000-\u001f]/.test(s);
  const pushMap = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
  const slot = (m, k, make) => Object.hasOwn(m, k) ? m[k] : m[k] = make();
  function supply(net) {
    const I = Host.get("netIntent");
    if (I?.isSupply) try { return !!I.isSupply(net); } catch {}
    return POWER.test(net);
  }
  function hash(v) {
    const s = typeof v === "string" ? v : JSON.stringify(v ?? null);
    let b = 0x01000193 ^ s.length;
    for (let i = 0; i < s.length; i++) b = Math.imul(b ^ s.charCodeAt(i), 0x5bd1e995) ^ (b >>> 13);
    return "h1:" + G.WaffleGeometry.fnv1a(s).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }

  // ---- schema validation
  const K_STORE = new Set(["version", "signals", "tags", "nets", "series", "conventions", "declined"]), K_LEG = new Set(["polarity", "nets"]), K_NET = new Set(["tags", "boards"]);
  const K_SIG = new Set(["id", "name", "kind", "boards", "legs", "members", "tags", "exclude", "through", "span", "paths", "stages", "intent", "impedance", "params", "origin", "altium", "comment"]);
  const K_PATH = new Set(["name", "from", "to", "through", "nets", "tags"]), K_END = new Set(["part", "ref", "pin"]), K_TAG = new Set(["name", "color", "comment", "as", "altium", "impedance", "params"]), K_AS = new Set(["net", "pair", "xsignal"]);
  function validate(store, invalid, lenient = false) {
    const bad = typeof invalid === "function" ? m => { invalid(m); throw Error(m || "Invalid signals store."); } : m => fail(m || "Invalid signals store.");
    const keys = (o, allowed, what) => { if (!plain(o)) bad(what + " must be an object.");
      if (!lenient) for (const k of Object.keys(o)) if (!allowed.has(k)) bad(what + " has the unsupported setting " + k + "."); };
    const names = (a, what, max = 10000) => { if (!Array.isArray(a) || a.length > max || !a.every(x => validName(x))) bad(what + " must be a list of names."); };
    const checkPlain = (o, ks, what) => { for (const k of ks) if (o[k] !== undefined && !plain(o[k])) bad(what + " " + k + " must be an object."); };
    const checkNames = (o, ks, what) => { for (const k of ks) if (o[k] !== undefined) names(o[k], what + " " + k); };
    keys(store, K_STORE, "The signals store");
    if (!Number.isInteger(store.version) || store.version < 1 || store.version > VERSION && !lenient) bad("Unsupported signals store version " + store.version + ".");
    const sigs = store.signals ?? [], ids = new Set(), seen = new Set(); if (!Array.isArray(sigs) || sigs.length > 100000) bad("Signals must be a list.");
    for (const s of sigs) {
      keys(s, K_SIG, "A signal");
      if (!validName(s.id, 128) || ids.has(s.id)) bad("Each signal needs a unique id."); ids.add(s.id);
      if (!validName(s.name, 256) || seen.has(lower(s.name))) bad("Signal names must be unique (" + s.name + ")."); seen.add(lower(s.name));
      if (!KINDS.includes(s.kind) && !lenient) bad("Signal " + s.name + " has an unknown kind.");
      if (s.boards !== undefined) names(s.boards, "Signal boards");
      if (s.kind === "bus") { if (!Array.isArray(s.members) || !s.members.every(x => validName(x, 128))) bad("Bus " + s.name + " needs member signal ids.");
        if (s.legs !== undefined) bad("Bus " + s.name + " has no legs."); }
      else if (KINDS.includes(s.kind)) {
        if (!Array.isArray(s.legs) || s.legs.length !== (s.kind === "diff" ? 2 : 1)) bad("Signal " + s.name + " needs " + (s.kind === "diff" ? "two legs" : "one leg") + ".");
        for (const l of s.legs) {
          keys(l, K_LEG, "A signal leg"); names(l.nets, "Leg nets", 64); if (!l.nets.length) bad("Each leg of " + s.name + " needs a net.");
          if (s.kind === "diff" ? l.polarity !== 1 && l.polarity !== -1 : l.polarity !== undefined) bad("Signal " + s.name + ": polarity is 1 or -1 on diff legs only.");
        }
        if (s.kind === "diff" && s.legs[0].polarity === s.legs[1].polarity) bad("The legs of " + s.name + " need opposite polarity.");
        if (s.members !== undefined) bad("Only a bus has members.");
      }
      checkNames(s, ["tags", "exclude", "through", "stages"], "Signal");
      if (s.span !== undefined && typeof s.span !== "boolean") bad("span is true or false.");
      if (s.paths !== undefined) {
        if (!Array.isArray(s.paths) || s.paths.length > 10000) bad("Signal paths must be a list.");
        const pn = new Set();
        for (const p of s.paths) {
          keys(p, K_PATH, "A signal path"); if (!validName(p.name, 256) || pn.has(p.name)) bad("Each path of " + s.name + " needs a unique name."); pn.add(p.name);
          for (const e of [p.from, p.to]) { keys(e, K_END, "A path end");
            if (!validName(String(e.pin ?? ""), 64) || typeof e.pin !== "string" || !(validName(e.part, 128) || validName(e.ref, 128))) bad("A path end needs a part and a pin."); }
          checkNames(p, ["through", "nets", "tags"], "Path");
        }
      }
      checkPlain(s, ["intent", "impedance", "params", "altium"], "Signal");
      if (s.origin !== undefined && typeof s.origin !== "string" && !plain(s.origin)) bad("Signal origin must be text or an object.");
      if (s.comment !== undefined && (typeof s.comment !== "string" || s.comment.length > 4000)) bad("Signal comments are text up to 4000 characters.");
    }
    for (const s of sigs) if (s.kind === "bus") for (const m of s.members) if (!ids.has(m)) bad("Bus " + s.name + " names a missing signal.");
    const tags = store.tags ?? [], tn = new Set(); if (!Array.isArray(tags) || tags.length > 100000) bad("Tags must be a list.");
    for (const t of tags) {
      keys(t, K_TAG, "A tag"); if (!validName(t.name, 256) || tn.has(lower(t.name))) bad("Tag names must be unique."); tn.add(lower(t.name));
      if (t.color !== undefined && !/^#[0-9a-f]{6}$/i.test(t.color)) bad("Tag colours are #rrggbb.");
      if (t.comment !== undefined && (typeof t.comment !== "string" || t.comment.length > 4000)) bad("Tag comments are text up to 4000 characters.");
      if (t.as !== undefined) { keys(t.as, K_AS, "Tag classes"); for (const v of Object.values(t.as)) if (v !== null && !validName(v, 256)) bad("Tag class names are text or null."); }
      checkPlain(t, ["altium", "impedance", "params"], "Tag");
    }
    if (store.nets !== undefined) { if (!plain(store.nets)) bad("Net tags must map nets to tags.");
      for (const [n, v] of Object.entries(store.nets)) { if (!validName(n)) bad("Net tags need net names.");
        for (const r of [].concat(v)) { keys(r, K_NET, "Net tags"); names(r.tags, "Net tags");
        if (r.boards !== undefined) names(r.boards, "Net tag boards"); } } }
    if (store.series !== undefined) { if (!plain(store.series)) bad("Series overrides must map parts to pin pairs.");
      for (const v of Object.values(store.series)) if (v !== false && !(Array.isArray(v) && v.every(p => Array.isArray(p) && p.length === 2 && p.every(x => validName(x, 64))))) bad("A series override is false or pin pairs."); }
    checkPlain(store, ["conventions", "declined"], "Signals"); return store;
  }

  // ---- project <-> board & series parts
  const owners = new WeakMap(), derivedOwners = new WeakMap(), boardsOf = p => (p?.documents || []).filter(d => d?.kind === "pcb"), forBoard = (rec, b) => !rec.boards || !b || rec.boards.includes(b.id);
  const attach = p => { if (G.Waffle?.attachProject) return G.Waffle.attachProject(p);
    for (const d of p?.documents || []) if (d && typeof d === "object") { owners.set(d, p); derivedOwners.delete(d); } return p; };
  const bindOwner = (doc, p, opts) => { if (G.Waffle?.bindProjectOwner) return G.Waffle.bindProjectOwner(doc, p, opts);
    if (doc && typeof doc === "object") {
      if (!p && !(opts && "derived" in opts)) { owners.delete(doc); derivedOwners.delete(doc); }
      else { const [m, other] = opts?.derived ? [derivedOwners, owners] : [owners, derivedOwners]; if (p) { m.set(doc, p); other.delete(doc); } else m.delete(doc); }
    } return doc; };
  const projectOf = board => { if (!board) return null;
    const p = G.Waffle?.projectOf ? G.Waffle.projectOf(board) : (o => o?.documents?.includes(board) ? o : derivedOwners.get(board) || null)(owners.get(board));
    if (p) return p;
    let h = null; try { h = Host.activeEditor()?.project?.(); } catch {} if (h?.documents?.includes(board)) { bindOwner(board, h);
      return h; } return null; };
  const paramOf = (part, def, name) => { for (const src of [part?.parameters, def?.parameters]) if (plain(src)) for (const [k, v] of Object.entries(src)) if (lower(k).replace(/[\s_-]/g, "") === name && typeof v !== "object") return String(v);
    return null; };
  const parsePins = text => [...String(text || "").matchAll(/([A-Za-z0-9]+)\s*[-:]\s*([A-Za-z0-9]+)/g)].map(m => [m[1], m[2]]);
  const NON_SIGNAL_ROLE = /^(thermal|exposed|mechanical|shield|mounting)$/i, NON_SIGNAL_NAME = /^(?:EP|E-?PAD|EP\d+|THERMAL(?:_?PAD)?|EXPOSED(?:_?PAD)?|DAP|TAB|SLUG|EXP|SHIELD\d*|MP\d+|MH\d+|MECH\d*)$/i;
  const symMapOf = def => { const ps = def?.symbol?.pins; return Array.isArray(ps) && ps.length ? new Map(ps.map(p => [String(p?.number ?? "").trim(), p])) : null; };
  const isNonSignalSym = sym => !!(sym && (sym.electrical === "mechanical" || sym.name && NON_SIGNAL_NAME.test(String(sym.name).trim())));
  const isNonSignalPad = (q, symByNum) => !q || q.kind === "via" || q.holeOnly || q.drill > 0 && q.plated === false || q.thermal || q.thermalVia || q.exposed || NON_SIGNAL_ROLE.test(String(q.role || "")) || !!(q.name && NON_SIGNAL_NAME.test(String(q.name).trim())) || ((s => !s || NON_SIGNAL_NAME.test(s) || isNonSignalSym(symByNum?.get(s)))(String(q.number ?? "").trim()));
  function signalPadNums(def) {
    const pads = def?.footprint?.pads, symPins = def?.symbol?.pins, symByNum = symMapOf(def), nums = new Set();
    if (Array.isArray(pads) && pads.length) { for (const q of pads) if (!isNonSignalPad(q, symByNum)) { const s = String(q.number ?? "").trim();
        if (/^[1-9]\d*$/.test(s)) nums.add(+s); } return nums; }
    if (Array.isArray(symPins) && symPins.length) { for (const p of symPins) if (p && !isNonSignalSym(p)) { const s = String(p.number ?? "").trim();
        if (/^[1-9]\d*$/.test(s)) nums.add(+s); } return nums; }
    return null;
  }
  function connectedSignalPins(part, def) {
    const connected = Object.keys(part?.pinNets || {}).filter(k => part.pinNets[k]); if (!connected.length) return connected;
    const symByNum = symMapOf(def), signalNums = new Set(), nonSignal = new Set();
    for (const q of def?.footprint?.pads || []) { const s = String(q?.number ?? "").trim(); if (s) (isNonSignalPad(q, symByNum) ? nonSignal : signalNums).add(s); }
    for (const p of def?.symbol?.pins || []) { const s = String(p?.number ?? "").trim(); if (s && (NON_SIGNAL_NAME.test(s) || isNonSignalSym(p))) nonSignal.add(s); }
    return connected.filter(k => { const s = String(k).trim(); return (signalNums.has(s) || !nonSignal.has(s)) && !NON_SIGNAL_NAME.test(s); });
  }
  const networkPinCount = (part, def) => { const fp = signalPadNums(def), nums = fp?.size ? [...fp] : Object.keys(part?.pinNets || {}).filter(k => /^[1-9]\d*$/.test(String(k).trim())).map(Number);
    return nums.length ? Math.max(nums.length, ...nums) : 0; };
  function series(part, def, store) {
    if (!part) return [];
    const o = store?.series && own(store.series, part.id) ? store.series[part.id] : undefined;
    if (o === false) return []; if (Array.isArray(o)) return o.map(p => [String(p[0]), String(p[1])]);
    const param = paramOf(part, def, "seriespins"); if (param != null) return parsePins(param);
    const ref = String(part.ref || ""), isNet = NETWORK.test(ref); if (!isNet && !SERIES2.test(ref)) return [];
    const pins = connectedSignalPins(part, def); if (!isNet) return pins.length === 2 ? [[pins[0], pins[1]]] : [];
    const n = networkPinCount(part, def), end = k => part.pinNets?.[String(k)];
    if (n === 2) return pins.length === 2 ? [[pins[0], pins[1]]] : [];
    if (n < 4 || n % 2 || [end(1), end(n)].some(x => x && supply(x))) return [];
    const out = []; for (let i = 1; i <= n / 2; i++) if (end(i) && end(n + 1 - i)) out.push([String(i), String(n + 1 - i)]); return out;
  }
  function railPairs(part, def) {
    if (!part || !NETWORK.test(String(part.ref || ""))) return [];
    const n = networkPinCount(part, def), out = []; if (n < 4 || n % 2) return [];
    for (let i = 1; i <= n / 2; i++) { const a = String(i), b = String(n + 1 - i), na = part.pinNets?.[a], nb = part.pinNets?.[b];
      if (!na || !nb) continue; if (!supply(na) === !supply(nb)) return []; out.push(supply(na) ? [b, a] : [a, b]); }
    return out;
  }
  const across = (pairs, pin) => { for (const [a, b] of pairs) { if (a === pin) return b; if (b === pin) return a; } return null; };
  const channelPairs = (part, def, store) => {
    const through = seriesPairs(part, def, store), out = {series: [], rails: []}, rail = k => !!part.pinNets?.[k] && supply(part.pinNets[k]);
    for (const [a, b] of through) (rail(a) === rail(b) ? out.series : out.rails).push(rail(a) === rail(b) ? [a, b] : rail(a) ? [b, a] : [a, b]);
    if (!through.length) out.rails = railPairs(part, def); return out;
  };
  const seriesPairs = (part, def, store, {through = false} = {}) => {
    if (!part) return []; const pairs = series(part, def, store);
    if (pairs.length || !through || store?.series && own(store.series, part.id) || paramOf(part, def, "seriespins") != null) return pairs;
    const pins = connectedSignalPins(part, def); return pins.length !== 2 || NETWORK.test(part.ref || "") && networkPinCount(part, def) > 2 ? [] : [[pins[0], pins[1]]];
  };
  const seriesAcross = (part, pin, def, store, opts) => across(seriesPairs(part, def, store, opts), String(pin));

  // ---- netlist index & spanning
  const indexes = new WeakMap(), schIndexes = new WeakMap(), seriesParam = p => p.parameters?.SeriesPins ?? p.parameters?.["Series Pins"] ?? null;
  const partSig = p => p.pinNets === undefined ? "" : JSON.stringify([p.ref || "", p.pinNets || null, seriesParam(p), p.def || ""]);
  const versionKey = (board, project, o = {}) => { const U = o.store || G.WaffleJournal; let v = null;
    if (project && U?.documentVersions) try { v = U.documentVersions(board, project, true); } catch {} return v ? {seq: v.seq, floor: v.floor, library: v.library, key: "u:" + (v.items ?? v.seq) + ":" + v.library} : {seq: null, key: o.revision != null ? "r:" + o.revision : null}; };
  const refTuple = p => [p, p.pinNets, p.parameters, p.ref, p.def];
  function sameContribution(a, b) {
    const pa = a.pinNets, pb = b.pinNets; if (pa === undefined || pb === undefined) return pa === pb;
    const ra = a.ref || "", rb = b.ref || "", da = a.def || "", db = b.def || "", sa = seriesParam(a), sb = seriesParam(b);
    if (plain(pa) && plain(pb) && typeof ra === "string" && typeof rb === "string" && typeof da === "string" && typeof db === "string" && (sa === null || typeof sa === "string") && (sb === null || typeof sb === "string")) {
      if (ra !== rb || da !== db || sa !== sb) return false;
      const ka = Object.keys(pa), kb = Object.keys(pb);
      if (ka.length === kb.length) { let ok = true, same = true; for (let k = 0; k < ka.length && ok; k++) { const x = pa[ka[k]], y = pb[kb[k]];
          if (typeof x !== "string" || typeof y !== "string") ok = false; else if (ka[k] !== kb[k] || x !== y) same = false; } if (ok) return same; }
    }
    return partSig(a) === partSig(b);
  }
  const addPart = (I, part) => { if (part?.kind !== "part" || !part.id) return; I.parts.set(part.id, part);
    const nets = []; for (const [pin, net] of Object.entries(part.pinNets || {})) if (net) { pushMap(I.pinsOf, net, {id: part.id, pin: String(pin)});
      nets.push(net); } I.netsOf.set(part.id, nets); I.sigOf.set(part.id, partSig(part)); I.idOf.set(part.id, refTuple(part)); };
  const sameRefs = (I, p) => { const x = I.idOf.get(p.id); return !!x && x[0] === p && x[1] === p.pinNets && x[2] === p.parameters && x[3] === p.ref && x[4] === p.def; };
  const removePart = (I, id, nets = I.netsOf.get(id)) => { if (!I.parts.has(id)) return; for (const net of new Set(nets || [])) { const l = net && I.pinsOf.get(net);
      if (!l) continue; const k = l.filter(e => e.id !== id); if (k.length) I.pinsOf.set(net, k);
      else I.pinsOf.delete(net); } I.parts.delete(id); I.netsOf.delete(id); I.sigOf.delete(id);
    I.idOf.delete(id); };
  const patchPart = (I, id, now) => { const was = I.sigOf.get(id), sig = now?.kind === "part" ? partSig(now) : null;
    if (was === undefined && sig === null) return false; if (was === sig) { if (now) { I.parts.set(id, now);
      I.idOf.set(id, refTuple(now)); } return false; } removePart(I, id); if (sig !== null) addPart(I, now);
    return true; };
  const patchEdit = (I, id, was, now) => { const part = now?.kind === "part" && now.id ? now : null;
    if (!I.parts.has(id) && !part) return false; const old = I.parts.has(id) && was?.kind === "part" ? was : null;
    if (old && part && sameContribution(old.item, part)) { I.parts.set(id, part); I.idOf.set(id, refTuple(part));
      return false; } removePart(I, id, old ? old.nets : undefined); if (part) addPart(I, part);
    return true; };
  const patchAll = (I, board) => { let ch = false; const seen = new Set(); for (const p of board.items || []) if (p?.kind === "part" && p.id) { seen.add(p.id);
      if (!sameRefs(I, p) && patchPart(I, p.id, p)) ch = true; } if (seen.size !== I.parts.size) for (const id of [...I.parts.keys()]) if (!seen.has(id)) { removePart(I, id);
      ch = true; } return ch; };
  const makeIdx = (extra) => ({...extra, parts: new Map(), pinsOf: new Map(), netsOf: new Map(), sigOf: new Map(), idOf: new Map()});
  const journalCursor = (board, project, seq, store = G.WaffleJournal) => { const E = G.WaffleEditSummary;
    if (!E || !store?.recordedSides || seq == null) return null; let c = null;
    try { c = E.cursor(board, {store, project}); } catch {} return c?.seq === seq ? c : null; };
  function schematicIndex(project, o = {}) {
    const U = o.store || G.WaffleJournal, defs = o.defs || defsOf(project, null) || new Map(), sheets = (project?.documents || []).filter(d => d?.kind === "schematic");
    const sig = sheets.map(s => s.id + ":" + (s.items?.length || 0)).join(",") + "|" + (U?.outer?.() ?? ""), prev = project && schIndexes.get(project);
    const hier = (G.WaffleHierarchy?.compileCached ?? G.WaffleHierarchy?.compile)?.(project, {defs, publish: false}) || null;
    if (prev && (U?.outer?.() != null || hier != null) && prev.sig === sig && prev.hier === hier && prev.defs === defs) return prev;
    const I = makeIdx({items: null, key: sig, seq: null, gen: (prev?.gen || 0) + 1, sig, hier, defs}), byPart = new Map();
    const recordPin = (part, pinNum, net) => { if (!part?.id || !net) return; let rec = byPart.get(part.id);
      if (!rec) byPart.set(part.id, rec = {id: part.id, kind: "part", ref: part.ref, def: part.def, parameters: part.parameters, pinNets: {}});
      rec.pinNets[String(pinNum)] = net; };
    if (hier) for (const n of hier.nets || []) for (const x of n.pins || []) recordPin(x.part, x.pin.number, n.name);
    else if (G.Waffle?.connectivity) for (const s of sheets) { let g = null; try { g = G.Waffle.connectivity(s, defs); } catch {} if (!g) continue;
      const byId = new Map((s.items || []).filter(i => i.kind === "part").map(i => [i.id, i]));
      for (const [k, net] of g.byPin || []) { const i = k.indexOf("/"), p = byId.get(k.slice(0, i));
        if (p) recordPin(p, k.slice(i + 1), net); } }
    for (const part of byPart.values()) addPart(I, part); if (project) schIndexes.set(project, I); return I;
  }
  function index(board, project, o = {}) {
    if (!board) return schematicIndex(project, o);
    const U = o.store || G.WaffleJournal, vk = versionKey(board, project, o), prev = indexes.get(board), journal = vk.seq != null;
    if (prev && vk.key && prev.key === vk.key && (!journal || prev.store === U) && (journal || prev.items === board.items)) { prev.items = board.items; prev.journal = journal; return prev; }
    if (prev && (journal || prev.items === board.items) && vk.seq != null && prev.seq != null && prev.seq >= vk.floor && prev.store === U) {
      let S = null; if (prev.cursor) try { S = G.WaffleEditSummary?.of(board, prev.cursor, {store: U, project, settle: true}) ?? null; } catch {}
      if (S) { let ch = false; for (const [id, e] of S.objects) if (patchEdit(prev, id, e.was, S.items.get(id))) ch = true;
        Object.assign(prev, {key: vk.key, seq: S.to, cursor: S.cursor, items: board.items, journal: true});
        if (ch) prev.gen++; return prev; }
      if (prev.loose) { const c = journalCursor(board, project, vk.seq, U); if (c) { if (patchAll(prev, board)) prev.gen++;
          Object.assign(prev, {key: vk.key, seq: vk.seq, cursor: c, loose: false, items: board.items, journal: true});
          return prev; } }
    }
    if (prev && prev.items === board.items && vk.seq == null && !vk.key) { if (patchAll(prev, board)) prev.gen++; if (prev.cursor) { prev.cursor = null; prev.loose = true; } return prev; }
    const I = makeIdx({items: board.items, journal, store: U, key: vk.key, seq: vk.seq, cursor: journalCursor(board, project, vk.seq, U), loose: false, gen: (prev?.gen || 0) + 1});
    for (const p of board.items || []) addPart(I, p); indexes.set(board, I); return I;
  }
  function spanAll(sigs, I, store, defs, issues) {
    const owner = new Map(), queue = [], legs = [], reported = new Set();
    const once = (k, rec) => { if (!reported.has(k)) { reported.add(k); issues.push(rec); } };
    for (const s of sigs) s.legs.forEach((l, li) => {
      const L = {sig: s, li, nets: [], depth: new Map(), parts: [], ends: null}; legs.push(L); s.legs[li] = Object.assign(l, {span: L});
      for (const n of l.seeds) {
        if (owner.has(n)) { const w = owner.get(n);
          if (w.sig !== s || w.li !== li) issues.push({kind: "seed", signal: s.name, net: n, other: w.sig.name, text: "Net " + n + " is a seed of " + w.sig.name + " and " + s.name + "."});
          continue; }
        owner.set(n, L); L.nets.push(n); L.depth.set(n, 0); queue.push([n, L, 0]);
      }
    });
    const defOf = id => { const p = I.parts.get(id); return p?.def == null ? null : globalThis.Waffle.placedDefinition(defs, p); };
    for (let q = 0; q < queue.length; q++) {
      const [net, L, d] = queue[q], s = L.sig; if (s.decl.span === false || d >= MAX_DEPTH || supply(net)) continue;
      for (const {id, pin} of I.pinsOf.get(net) || []) {
        if (s.exclude.has(id)) continue;
        const part = I.parts.get(id), other = across(seriesPairs(part, defOf(id), store, {through: s.through.has(id)}), pin); if (other == null) continue;
        const next = part.pinNets?.[other]; if (!next || next === net || supply(next)) continue;
        const w = owner.get(next), fan = I.pinsOf.get(next)?.length || 0;
        if (!w && fan > MAX_FANOUT) { once("fan|" + s.id + "|" + next, {kind: "fanout", signal: s.name, net: next, ref: part.ref, text: "The span of " + s.name + " stops at " + next + " (" + fan + " pins) across " + (part.ref || id) + "."});
          continue; }
        if (w) {
          if (w.sig !== s) once([s.id, w.sig.id, id].sort().join("|"), {kind: "conflict", signal: s.name, other: w.sig.name, part: id, ref: part.ref, text: (part.ref || id) + " joins " + w.sig.name + " and " + s.name + ". Exclude it from one of them."});
          else if (w === L && !L.parts.some(x => x.id === id)) L.parts.push({id, ref: part.ref, pins: [pin, other], depth: d});
          continue;
        }
        if (L.nets.length >= MAX_LEG) { once("trunc|" + s.id, {kind: "truncated", signal: s.name, text: "The span of " + s.name + " was cut at " + MAX_LEG + " nets."}); continue; }
        owner.set(next, L); L.nets.push(next); L.depth.set(next, d + 1); L.parts.push({id, ref: part.ref, pins: [pin, other], depth: d}); queue.push([next, L, d + 1]);
      }
    }
    for (const L of legs) L.nets.sort((a, b) => L.depth.get(a) - L.depth.get(b) || natural(a, b));
    return owner;
  }

  // ---- legacy class keys & adoption
  const sourceCache = new WeakMap(), legacyMemo = new WeakMap();
  const sourceClasses = board => { const lines = board?.sourceClasses, AR = Host.get("altiumRules"), arVer = Host.version("altiumRules");
    if (!Array.isArray(lines) || !lines.length || !AR?.classes) return null; const hit = sourceCache.get(lines);
    if (hit && hit.arVer === arVer) return hit.c; let c = null; try { c = AR.classes(lines); } catch {} if (c) sourceCache.set(lines, {arVer, c});
    return c; };
  const legacyOf = board => { const src = sourceClasses(board);
    return {netClasses: src?.netClasses || {}, diffPairs: src?.diffPairs || [], diffPairClasses: src?.diffPairClasses || {}, xSignals: src?.xSignals || [], xSignalClasses: src?.xSignalClasses || {}}; };
  const sortedMap = m => { const o = {}; for (const k of Object.keys(m || {}).sort(cmp)) o[k] = [...new Set((m[k] || []).map(String))].sort(cmp); return o; };
  function canonicalLegacy(L) {
    const xc = {}; for (const [k, v] of Object.entries(L.xSignalClasses || {})) slot(xc, k, Array).push(...(v || []));
    const xs = (L.xSignals || []).map(x => { if (x?.class) slot(xc, x.class, Array).push(x.name); return {name: x.name, from: {ref: x.from?.ref, pin: String(x.from?.pin)}, to: {ref: x.to?.ref, pin: String(x.to?.pin)}, ...(x.through?.length ? {through: [...x.through]} : {}), ...(x.nets?.length ? {nets: [...x.nets]} : {})}; }).sort((a, b) => cmp(a.name, b.name));
    return {netClasses: sortedMap(L.netClasses), diffPairs: (L.diffPairs || []).map(p => ({name: p.name, positive: p.positive, negative: p.negative})).sort((a, b) => cmp(a.name, b.name)), diffPairClasses: sortedMap(L.diffPairClasses), xSignals: xs, xSignalClasses: sortedMap(xc)};
  }
  const rulesPart = c => ({netClasses: c.netClasses, diffPairs: c.diffPairs, diffPairClasses: c.diffPairClasses}), xsPart = c => ({xSignals: c.xSignals, xSignalClasses: c.xSignalClasses});
  const sameKeys = (a, b) => hash(rulesPart(a)) === hash(rulesPart(b)) && hash(xsPart(a)) === hash(xsPart(b));
  const sid = (...k) => "s-" + hash(k.join("\u0001")).slice(3, 15), uniqueName = (base, used) => { let n = base, i = 2;
    while (used.has(lower(n))) n = base + "_" + i++; used.add(lower(n)); return n; };
  const endOf = (e, refs) => { const id = refs.get(e?.ref); return id ? {part: id, pin: String(e.pin)} : {ref: String(e?.ref ?? ""), pin: String(e?.pin ?? "")}; };
  function boardFromLegacy(board, project, keys = legacyOf(board)) {
    const L = canonicalLegacy(keys), used = new Set(), signals = [], tags = new Map(), tagNamesLower = new Set(), nets = {}, bid = board?.id || "__project__", refs = new Map(), partByRef = new Map(), pairSig = new Map(), seedSig = new Map(), pathTag = new Map();
    for (const p of board?.items || []) if (p.kind === "part" && p.ref && !refs.has(p.ref)) { refs.set(p.ref, p.id); partByRef.set(p.ref, p); }
    const tagOf = (name, as) => { let t = tags.get(name); if (!t) { tags.set(name, t = {name, as: {net: null, pair: null, xsignal: null}}); tagNamesLower.add(lower(name)); } Object.assign(t.as, as); return t; };
    for (const [c, ms] of Object.entries(L.netClasses)) { tagOf(c, {net: c}); for (const n of ms) slot(nets, n, Array).push(c); }
    for (const p of L.diffPairs) { const s = {id: sid(bid, "pair", p.name), name: uniqueName(p.name, used), kind: "diff", legs: [{polarity: 1, nets: [p.positive]}, {polarity: -1, nets: [p.negative]}], span: false};
      if (s.name !== p.name) s.stages = [p.name]; signals.push(s); pairSig.set(p.name, s); }
    for (const [c, ms] of Object.entries(L.diffPairClasses)) {
      const nc = L.netClasses[c], ncSet = nc && new Set(nc), pn = ms.flatMap(m => { const s = pairSig.get(m); return s ? [s.legs[0].nets[0], s.legs[1].nets[0]] : []; });
      const tname = !(ncSet && pn.every(n => ncSet.has(n))) && tags.has(c) ? uniqueName(c + " (pairs)", tagNamesLower) : c;
      tagOf(tname, {pair: c}); for (const m of ms) { const s = pairSig.get(m); if (s) (s.tags ||= []).push(tname); else (tags.get(tname).missing ||= []).push(m); }
    }
    for (const s of signals) for (const l of s.legs) for (const n of l.nets) seedSig.set(n, s);
    for (const [c, ms] of Object.entries(L.xSignalClasses)) { tagOf(c, {xsignal: c}); for (const m of ms) pushMap(pathTag, m, c); }
    for (const x of L.xSignals) {
      const ends = [x.from, x.to].map(e => partByRef.get(e.ref)?.pinNets?.[e.pin]).filter(Boolean), xn = x.nets?.length ? x.nets : [...new Set(ends)];
      let s = xn.map(n => seedSig.get(n)).find(Boolean);
      if (!s) { s = {id: sid(bid, "xs", xn[0] || x.name), name: uniqueName(xn[0] || x.name, used), kind: "single", legs: [{nets: xn.length ? [...xn] : [x.name]}], span: false};
        signals.push(s); for (const n of s.legs[0].nets) seedSig.set(n, s); }
      (s.paths ||= []).push({name: x.name, from: endOf(x.from, refs), to: endOf(x.to, refs), ...(x.through?.length ? {through: [...x.through]} : {}), ...(x.nets?.length ? {nets: [...x.nets]} : {}), ...(pathTag.has(x.name) ? {tags: [...pathTag.get(x.name)]} : {})});
    }
    const knownXs = new Set(L.xSignals.map(x => x.name)), netTags = {};
    for (const [c, ms] of Object.entries(L.xSignalClasses)) for (const m of ms) if (!knownXs.has(m)) (tags.get(c).missingPaths ||= []).push(m);
    for (const n of Object.keys(nets).sort(cmp)) netTags[n] = {tags: [...new Set(nets[n])]};
    return {signals, tags: [...tags.values()].map(t => ({name: t.name, as: t.as, ...(t.missing || t.missingPaths ? {altium: {...(t.missing ? {pairMembers: t.missing} : {}), ...(t.missingPaths ? {xsignalMembers: t.missingPaths} : {})}} : {})})), nets: netTags};
  }
  const sameList = (a, b) => a && b && a.length === b.length && a.every((x, i) => x === b[i]), effective = p => plain(p?.signals) ? p.signals : null;
  function fromLegacy(project) {
    const ids = [Host.version("altiumRules"), ...boardsOf(project).flatMap(b => { const I = index(b, project); return [b, b.sourceClasses ?? null, I.journal ? I : b.items, I.gen]; })], memo = project && legacyMemo.get(project);
    if (memo && sameList(memo.ids, ids)) return memo.store;
    const store = fromLegacyOf(project); if (project) legacyMemo.set(project, {ids, store}); return store;
  }
  function fromLegacyOf(project, overrides = {}) {
    const boards = boardsOf(project), store = {version: VERSION, signals: [], tags: [], nets: {}}, multi = boards.length > 1, tags = new Map(), sigKeys = new Map(), sigNames = new Set(), netRecs = new Map();
    for (const b of boards) {
      const f = boardFromLegacy(b, project, overrides[b.id] ?? legacyOf(b));
      for (const s of f.signals) {
        const k = JSON.stringify({...s, id: undefined}), hit = sigKeys.get(k);
        if (hit) { if (hit.boards) hit.boards.push(b.id); continue; }
        const rec = multi ? {...s, boards: [b.id]} : s;
        if (multi && sigNames.has(lower(s.name))) rec.name = uniqueName(s.name, sigNames); else sigNames.add(lower(rec.name));
        sigKeys.set(k, rec); store.signals.push(rec);
      }
      for (const t of f.tags) { const was = tags.get(t.name); if (!was) tags.set(t.name, clone(t)); else for (const [k, v] of Object.entries(t.as)) if (v !== null) was.as[k] = v; }
      for (const [n, r] of Object.entries(f.nets)) pushMap(netRecs, n, {tags: r.tags, board: b.id});
    }
    if (multi) for (const s of store.signals) if (s.boards?.length === boards.length) delete s.boards;
    store.tags = [...tags.values()];
    for (const [n, recs] of [...netRecs].sort((a, b) => cmp(a[0], b[0]))) {
      if (!multi) { store.nets[n] = {tags: recs[0].tags}; continue; }
      const byTags = new Map(); for (const r of recs) { const k = JSON.stringify(r.tags); if (!byTags.has(k)) byTags.set(k, {tags: r.tags, boards: []}); byTags.get(k).boards.push(r.board); }
      const list = [...byTags.values()].map(r => r.boards.length === boards.length ? {tags: r.tags} : r); store.nets[n] = list.length === 1 ? list[0] : list;
    }
    return store;
  }

  // ---- reconciliation
  const ROLE_FIELD = {net: "netClasses", pair: "diffPairClasses", xsignal: "xSignalClasses"};
  const otherBoards = (r, board, boards) => (r.boards || boards.map(b => b.id)).filter(id => id !== board.id);
  function isolateSignal(out, s, board, boards, oldModel, pending = null, ctx = null) {
    if (!board || boards.length <= 1) return s;
    const others = otherBoards(s, board, boards); if (!others.length) return s;
    const pool = pending || out.signals, usedNames = ctx ? ctx.sigNames : new Set([...out.signals, ...(pending || [])].map(x => lower(x.name)));
    s.boards = others;
    const copy = Object.assign(clone(s), {id: sid(board.id, "split", s.id, out.signals.length - (ctx?.droppedCount || 0) + (pending ? pending.length : 0)), boards: [board.id]});
    if (copy.kind === "diff" && !copy.stages) {
      let stNames = [];
      if (oldModel) {
        if (ctx) {
          let byId = ctx.stagesByModel.get(oldModel);
          if (!byId) {
            const g = new Map();
            for (const st of oldModel.stages()) { let l = g.get(st.id); if (!l) g.set(st.id, l = []); l.push(st); }
            ctx.stagesByModel.set(oldModel, byId = new Map([...g].map(([id, list]) => [id, list.sort((a, b) => a.stage - b.stage).map(st => st.name)])));
          }
          stNames = byId.get(s.id) || [];
        } else stNames = oldModel.stages().filter(st => st.id === s.id).sort((a, b) => a.stage - b.stage).map(st => st.name);
      }
      copy.stages = stNames.length ? stNames : [s.name];
    }
    copy.name = uniqueName(s.name, usedNames); pool.push(copy);
    const linkBus = (map, m, b) => { let l = map.get(m); if (!l) map.set(m, l = new Set()); l.add(b); };
    if (ctx && !ctx.busesByMember) { ctx.busesByMember = new Map(); for (const b of [...out.signals, ...(pending || [])]) if (b.kind === "bus" && forBoard(b, board)) for (const m of b.members || []) linkBus(ctx.busesByMember, m, b); }
    if (ctx && copy.kind === "bus") for (const m of copy.members || []) { ctx.busesByMember.get(m)?.delete(s); linkBus(ctx.busesByMember, m, copy); }
    for (const b of ctx ? [...(ctx.busesByMember.get(s.id) || [])] : [...out.signals, ...(pending || [])]) if (b.kind === "bus" && forBoard(b, board) && b.members?.includes(s.id)) {
      if (otherBoards(b, board, boards).length) { if (!b.members.includes(copy.id)) b.members.push(copy.id); }
      else { b.members = b.members.map(m => m === s.id ? copy.id : m); ctx?.busesByMember?.get(s.id)?.delete(b); }
      if (ctx) linkBus(ctx.busesByMember, copy.id, b);
    }
    return copy;
  }
  const addSet = (m, k, v) => { let s = m.get(k); if (!s) m.set(k, s = new Set()); s.add(v); };
  const netTagIndex = nets => {
    const byTag = new Map();
    for (const [n, v] of Object.entries(nets || {})) for (const r of [].concat(v)) for (const t of r.tags) addSet(byTag, lower(t), n);
    return byTag;
  };
  function makeTagIndex(out, sigById) {
    let sigsByTag = null, pathsByTag = null, netsByTag = null;
    const ensureSigs = () => { if (!sigsByTag) { sigsByTag = new Map(); for (const s of out.signals) for (const t of s.tags || []) addSet(sigsByTag, lower(t), s); } return sigsByTag; };
    const ensurePaths = () => { if (!pathsByTag) { pathsByTag = new Map(); for (const s of out.signals) for (const p of s.paths || []) for (const t of p.tags || []) addSet(pathsByTag, lower(t), s); } return pathsByTag; };
    const ensureNets = () => (netsByTag ??= netTagIndex(out.nets));
    return {
      sigById,
      sigsOf: lt => ensureSigs().get(lt),
      pathsOf: lt => ensurePaths().get(lt),
      netsOf: lt => ensureNets().get(lt),
      netsMap: ensureNets,
      addSig(s) {
        if (sigsByTag) for (const t of s.tags || []) addSet(sigsByTag, lower(t), s);
        if (pathsByTag) for (const p of s.paths || []) for (const t of p.tags || []) addSet(pathsByTag, lower(t), s);
      },
      removeSig(s) {
        if (sigsByTag) for (const t of s.tags || []) sigsByTag.get(lower(t))?.delete(s);
        if (pathsByTag) for (const p of s.paths || []) for (const t of p.tags || []) pathsByTag.get(lower(t))?.delete(s);
      },
      addSigTag(s, t) { if (sigsByTag) addSet(sigsByTag, lower(t), s); },
      delSigTag(s, lt) { sigsByTag?.get(lt)?.delete(s); },
      addPathTag(s, t) { if (pathsByTag) addSet(pathsByTag, lower(t), s); },
      syncPathTags(s, removed) {
        if (!pathsByTag || !removed.size) return;
        for (const lt of removed) if (!s.paths?.some(p => (p.tags || []).some(t => lower(t) === lt))) pathsByTag.get(lt)?.delete(s);
      }
    };
  }
  const stripNetTag = (out, t, board, boards, byTag = null) => {
    const lt = lower(t), list = byTag ? [...(byTag.get(lt) || [])] : Object.keys(out.nets || {});
    for (const n of list) {
      if (!out.nets || !own(out.nets, n)) { byTag?.get(lt)?.delete(n); continue; }
      const next = []; let kept = false;
      for (const r of [].concat(out.nets[n])) {
        if (!forBoard(r, board) || !r.tags.some(x => lower(x) === lt)) { next.push(r); if (r.tags.some(x => lower(x) === lt)) kept = true; continue; }
        const rest = r.tags.filter(x => lower(x) !== lt), others = board && boards.length > 1 ? otherBoards(r, board, boards) : [];
        if (others.length) { next.push({...r, boards: others}); kept = true; }
        if (rest.length) next.push(others.length ? {...r, boards: [board.id], tags: rest} : {...r, tags: rest});
      }
      if (next.length) out.nets[n] = next.length === 1 ? next[0] : next; else delete out.nets[n];
      if (!kept) byTag?.get(lt)?.delete(n);
    }
  };
  const swapSignalTag = (out, t, nextTag, board, boards, oldModel, pred = null, onSplit = null, splitCtx = null, tagIdx = null) => {
    const lt = lower(t), added = [], list = tagIdx ? [...(tagIdx.sigsOf(lt) || [])] : out.signals;
    for (const s of list) if (forBoard(s, board) && s.tags && (!pred || pred(s)) && s.tags.some(x => lower(x) === lt)) {
      const target = isolateSignal(out, s, board, boards, oldModel, added, splitCtx), rest = target.tags.filter(x => lower(x) !== lt);
      if (nextTag && !rest.some(x => lower(x) === lower(nextTag))) rest.push(nextTag);
      if (rest.length) target.tags = rest; else delete target.tags;
      if (target !== s) onSplit?.(s, target);
      else if (tagIdx) { tagIdx.delSigTag(s, lt); if (nextTag) tagIdx.addSigTag(s, nextTag); }
    }
    if (added.length) out.signals.push(...added);
  };
  function usedElsewhere(out, t, board, role = "net", tagIdx = null) {
    if (!board) return false;
    const lt = lower(t.name), match = x => lower(x) === lt, onOther = r => !r.boards || r.boards.some(id => id !== board.id);
    const sigs = tagIdx ? tagIdx.sigsOf(lt) || [] : out.signals;
    if (role === "net") {
      if (tagIdx) { for (const n of tagIdx.netsOf(lt) || []) if (own(out.nets, n) && [].concat(out.nets[n]).some(r => onOther(r) && r.tags.some(match))) return true; }
      else if (Object.values(out.nets || {}).some(v => [].concat(v).some(r => onOther(r) && r.tags.some(match)))) return true;
      for (const s of sigs) if (onOther(s) && (s.tags || []).some(match)) return true;
      return false;
    }
    const byId = tagIdx?.sigById;
    const busHas = pred => {
      for (const b of sigs) if (b.kind === "bus" && onOther(b) && (b.tags || []).some(match) && (b.members || []).some(id => { const m = byId ? byId.get(id) : out.signals.find(x => x.id === id); return m && onOther(m) && pred(m); })) return true;
      return false;
    };
    if (role === "pair") { for (const s of sigs) if (s.kind === "diff" && onOther(s) && (s.tags || []).some(match)) return true; return busHas(m => m.kind === "diff"); }
    for (const s of tagIdx ? tagIdx.pathsOf(lt) || [] : out.signals) if (onOther(s) && (s.paths || []).some(p => (p.tags || []).some(match))) return true;
    if (!t.as) { for (const s of sigs) if (onOther(s) && s.paths?.length && (s.tags || []).some(match)) return true; if (busHas(m => m.paths?.length)) return true; }
    return false;
  }
  function dropTagIfUnused(out, t, tagIdx = null, droppedTags = null) {
    if (t.as && !Object.values(t.as).every(v => v === null)) return false;
    const lt = lower(t.name), m = x => lower(x) === lt;
    let used = false;
    if (tagIdx) {
      for (const s of tagIdx.sigsOf(lt) || []) if ((s.tags || []).some(m)) { used = true; break; }
      if (!used) for (const s of tagIdx.pathsOf(lt) || []) if ((s.paths || []).some(p => (p.tags || []).some(m))) { used = true; break; }
      if (!used) for (const n of tagIdx.netsOf(lt) || []) if (own(out.nets, n) && [].concat(out.nets[n]).some(r => r.tags.some(m))) { used = true; break; }
    } else used = out.signals.some(s => (s.tags || []).some(m) || (s.paths || []).some(p => (p.tags || []).some(m))) || Object.values(out.nets || {}).some(v => [].concat(v).some(r => r.tags.some(m)));
    if (used) return false;
    if (droppedTags) { droppedTags.add(t); return true; }
    const i = out.tags.indexOf(t); if (i >= 0) { out.tags.splice(i, 1); return true; }
    return false;
  }
  const dropFor = (store, rec, board, boards, deferred = null) => { if (board && boards.length > 1) { rec.boards = otherBoards(rec, board, boards);
      if (rec.boards.length) return false; } if (deferred) { deferred.add(rec); return true; } store.signals.splice(store.signals.indexOf(rec), 1); return true; };
  const addNetTag = (store, net, tag, board, byTag = null) => { store.nets ||= {}; const recs = store.nets[net] ? [].concat(store.nets[net]) : [];
    let r = recs.find(x => board ? x.boards?.length === 1 && x.boards[0] === board.id : !x.boards);
    if (!r) recs.push(r = board ? {tags: [], boards: [board.id]} : {tags: []}); if (!r.tags.includes(tag)) r.tags.push(tag);
    store.nets[net] = recs.length === 1 ? recs[0] : recs;
    if (byTag) addSet(byTag, lower(tag), net); };
  function reconcileXs({out, board, boards, multiBoard, scoped, was, c, fresh, oldModel, changedKeys, tagNamed, addTag, pinRoles, dropTag, flushTags, noteSig, pushSig, sigNames, splitCtx, tagIdx}) {
    const changed = changedKeys(Object.fromEntries(was.xSignals.map(x => [x.name, x])), Object.fromEntries(c.xSignals.map(x => [x.name, x]))), ccls = changedKeys(was.xSignalClasses, c.xSignalClasses), xsAdded = [];
    for (const s of out.signals) if (forBoard(s, board) && s.paths?.some(p => changed.has(p.name) || (p.tags || []).some(t => ccls.has(exportName(tagNamed(t) || {name: t}, "xsignal"))))) {
      const target = isolateSignal(out, s, multiBoard, boards, oldModel, xsAdded, splitCtx), removedTags = new Set();
      if (target === s) for (const p of target.paths) for (const t of p.tags || []) removedTags.add(lower(t));
      target.paths = target.paths.filter(p => !changed.has(p.name));
      for (const p of target.paths) if (p.tags) { p.tags = p.tags.filter(t => !ccls.has(exportName(tagNamed(t) || {name: t}, "xsignal"))); if (!p.tags.length) delete p.tags; }
      if (!target.paths.length) delete target.paths;
      if (target === s) tagIdx.syncPathTags(s, removedTags);
    }
    for (const s of xsAdded) pushSig(s);
    const xsByExport = new Map();
    for (const t of out.tags) { const en = exportName(t, "xsignal"); if (en !== null) pushMap(xsByExport, en, t); }
    for (const n of ccls) if (c.xSignalClasses[n] === undefined) for (const t of xsByExport.get(n) || []) if (!(multiBoard && usedElsewhere(out, t, board, "xsignal", tagIdx))) { pinRoles(t, was, multiBoard);
      t.as.xsignal = null; dropTag(t); }
    flushTags();
    const seedSig = new Map(), pathIndex = new WeakMap();
    const addSeeds = s => { for (const l of s.legs || []) for (const n of l.nets) { let q = seedSig.get(n); if (!q) seedSig.set(n, q = {list: [], head: 0}); q.list.push(s); } };
    const firstSeed = n => { const q = seedSig.get(n); if (!q) return null; while (q.head < q.list.length && !forBoard(q.list[q.head], board)) q.head++; return q.list[q.head] || null; };
    for (const s of out.signals) if (forBoard(s, board)) addSeeds(s);
    for (const s of fresh.signals) for (const p of s.paths || []) if (changed.has(p.name) || (p.tags || []).some(t => ccls.has(t))) {
      let target = s.legs.flatMap(l => l.nets).map(firstSeed).find(Boolean);
      if (target) { const next = isolateSignal(out, target, multiBoard, boards, oldModel, null, splitCtx); if (next !== target) { noteSig(next); addSeeds(next); target = next; } }
      else { target = scoped({...clone(s), paths: []}); if (sigNames.has(lower(target.name))) target.name = uniqueName(target.name, sigNames); pushSig(target); addSeeds(target); }
      target.paths ||= [];
      let pm = pathIndex.get(target);
      if (!pm) { pm = new Map(target.paths.map((x, idx) => [x.name, idx])); pathIndex.set(target, pm); }
      const i = pm.get(p.name), pc = clone(p);
      if (i !== undefined) target.paths[i] = pc; else { pm.set(p.name, target.paths.length); target.paths.push(pc); }
      for (const pt of pc.tags || []) tagIdx.addPathTag(target, pt);
    }
    for (const t of fresh.tags) if (t.as.xsignal) { const have = tagNamed(t.name); if (!have) addTag(clone(t)); else { pinRoles(have, was, multiBoard); have.as.xsignal = t.as.xsignal; } }
  }
  function reconcile(project, store, dirty) {
    const out = clone(store); out.tags ||= []; out.signals ||= [];
    const changedKeys = (a, b) => new Set(Object.keys({...a, ...b}).filter(k => JSON.stringify(a[k] ?? null) !== JSON.stringify(b[k] ?? null)));
    const tagByLower = new Map(out.tags.map(t => [lower(t.name), t])), tagNamed = name => tagByLower.get(lower(name)), droppedTags = new Set();
    const addTag = t => { out.tags.push(t); tagByLower.set(lower(t.name), t); return t; };
    const freeTagName = base => { let n = base, i = 2; while (tagByLower.has(lower(n))) n = base + "_" + i++; return n; };
    const flushTags = () => { if (droppedTags.size) { out.tags = out.tags.filter(t => !droppedTags.has(t)); droppedTags.clear(); } };
    const roles = (t, was) => ["net", "pair", "xsignal"].filter(k => { const n = exportName(t, k); return n !== null && was[ROLE_FIELD[k]][n] !== undefined; });
    for (const {board, c, rulesChanged, xsChanged} of dirty) {
      const was = canonicalLegacy(toLegacyFrom(project, out, board, true)), fresh = boardFromLegacy(board, project, c);
      const boards = boardsOf(project), multiBoard = board && boards.length > 1 ? board : null, bid = board?.id || "__project__";
      const scoped = rec => multiBoard ? {...rec, boards: [board.id]} : rec, makeModel = () => build(project, board, withDirectives(project, out, board), index(board, project), null, true), oldModel = makeModel();
      const sigById = new Map(), sigNames = new Set(), sigNameCount = new Map(), tagIdx = makeTagIndex(out, sigById);
      const addName = name => { const k = lower(name); sigNameCount.set(k, (sigNameCount.get(k) || 0) + 1); sigNames.add(k); };
      const delName = name => { const k = lower(name), n = (sigNameCount.get(k) || 0) - 1; if (n > 0) sigNameCount.set(k, n); else { sigNameCount.delete(k); sigNames.delete(k); } };
      for (const x of out.signals) { sigById.set(x.id, x); addName(x.name); }
      const splitCtx = {sigNames, stagesByModel: new WeakMap(), busesByMember: null, droppedCount: 0};
      const noteSig = s => { if (!sigById.has(s.id)) { sigById.set(s.id, s); addName(s.name); tagIdx.addSig(s); } };
      const pushSig = s => { out.signals.push(s); noteSig(s); };
      const dropTag = t => { if (dropTagIfUnused(out, t, tagIdx, droppedTags)) tagByLower.delete(lower(t.name)); };
      const pinRoles = (t, was, b) => { if (!t.as) { const has = (k, f) => was[f][t.name] !== undefined || !!(b && usedElsewhere(out, t, b, k, tagIdx));
          t.as = {net: has("net", "netClasses") ? t.name : null, pair: has("pair", "diffPairClasses") ? t.name : null, xsignal: has("xsignal", "xSignalClasses") ? t.name : null}; } return t; };
      if (rulesChanged) {
        const existingPaths = new Set(); for (const s of out.signals) for (const p of s.paths || []) existingPaths.add(p.name);
        const freshRecord = rec => { const r = clone(rec); delete r.tags; if (r.paths) { r.paths = r.paths.filter(p => !existingPaths.has(p.name)); if (!r.paths.length) delete r.paths; } return r; };
        const pushDiff = s => { pushSig(s); for (const p of s.paths || []) existingPaths.add(p.name); };
        const oldStages = new Map(oldModel.stages().map(st => [lower(st.name), st])), freshDiff = new Map();
        for (const x of fresh.signals) if (x.kind === "diff") { const k = x.stages?.[0] ?? x.name; if (!freshDiff.has(k)) freshDiff.set(k, x); }
        const otherDiff = multiBoard ? new Map() : null, noteOther = x => { if (otherDiff && x.kind === "diff" && x.boards && !x.boards.includes(board.id)) pushMap(otherDiff, lower(x.stages?.[0] ?? x.name), x); };
        if (otherDiff) for (const x of out.signals) noteOther(x);
        const now = new Map(c.diffPairs.map(p => [p.name, p])), before = new Map(was.diffPairs.map(p => [p.name, p])), dropped = new Set();
        for (const name of changedKeys(Object.fromEntries(before), Object.fromEntries(now))) {
          const cur = now.get(name), st = oldStages.get(lower(name)); let sig = st && sigById.get(st.id);
          const rec = cur && freshDiff.get(name);
          if (sig && st.stage > 0) {
            const orig = sig; sig = isolateSignal(out, sig, multiBoard, boards, oldModel, null, splitCtx); if (sig !== orig) { noteSig(sig); noteOther(orig); }
            const parts = (oldModel.byId.get(st.id)?.legs || []).flatMap(l => (l.parts || []).filter(q => q.depth === st.stage - 1).map(q => q.id));
            sig.exclude = [...new Set([...(sig.exclude || []), ...parts])]; if (sig.stages) sig.stages = sig.stages.slice(0, st.stage);
            if (rec) pushDiff(scoped({...freshRecord(rec), id: sid(bid, "pair", name, "r")}));
          } else if (sig) {
            if (rec) { const orig = sig; sig = isolateSignal(out, sig, multiBoard, boards, oldModel, null, splitCtx); if (sig !== orig) { noteSig(sig); noteOther(orig); } sig.legs = clone(rec.legs); continue; }
            if (sig.paths?.length) { const orig = sig; sig = isolateSignal(out, sig, multiBoard, boards, oldModel, null, splitCtx); if (sig !== orig) { noteSig(sig); noteOther(orig); }
              sig.kind = "single"; sig.legs = [{nets: [...new Set(sig.legs.flatMap(l => l.nets))]}]; delete sig.stages; }
            else if (dropFor(out, sig, board, boards, dropped)) { sigById.delete(sig.id); delName(sig.name); tagIdx.removeSig(sig); splitCtx.droppedCount++; }
            else noteOther(sig);
          } else if (rec) {
            const legKey = otherDiff && JSON.stringify(rec.legs);
            const same = otherDiff?.get(lower(name))?.find(x => !dropped.has(x) && x.boards && !x.boards.includes(board.id) && JSON.stringify(x.legs) === legKey);
            if (same) { same.boards.push(board.id); if (same.boards.length === boards.length) delete same.boards; continue; }
            const r = freshRecord(rec); if (sigNames.has(lower(r.name))) r.name = uniqueName(r.name, sigNames); pushDiff(scoped(r));
          }
        }
        if (dropped.size) { out.signals = out.signals.filter(x => !dropped.has(x)); splitCtx.droppedCount = 0; }
        let sm = null, stageIds = null;
        const splitTo = new Map(), onSplit = (from, to) => { splitTo.set(from.id, to.id); noteSig(to); };
        const stageSignal = name => {
          if (!sm) { sm = makeModel(); stageIds = new Map(); for (const x of sm.stages()) { const k = lower(x.name); if (!stageIds.has(k)) stageIds.set(k, x.id); } }
          const rawId = stageIds.get(lower(name)); if (!rawId) return [null, sm];
          return [sigById.get(splitTo.get(rawId) || rawId) || null, sm];
        };
        const reconcileClass = (role, suffix, pred, apply, netsByTag = null) => {
          const field = ROLE_FIELD[role], byExport = new Map();
          for (const t of out.tags) { const en = exportName(t, role); if (en !== null) pushMap(byExport, en, t); }
          for (const n of changedKeys(was[field], c[field])) {
            let host = null;
            for (const t of byExport.get(n) || []) {
              if (droppedTags.has(t)) continue;
              pinRoles(t, was, multiBoard); if (role === "net") stripNetTag(out, t.name, multiBoard, boards, netsByTag);
              if (roles(t, was).some(r => r !== role)) {
                if (multiBoard && usedElsewhere(out, t, board, role, tagIdx)) { const rep = addTag({name: freeTagName(t.name), as: {...t.as, [role]: null}});
                  swapSignalTag(out, t.name, rep.name, multiBoard, boards, oldModel, pred, onSplit, splitCtx, tagIdx); } else t.as[role] = null;
                continue;
              }
              swapSignalTag(out, t.name, null, multiBoard, boards, oldModel, pred, onSplit, splitCtx, tagIdx);
              if (role === "pair" && !multiBoard && t.altium?.pairMembers) delete t.altium.pairMembers;
              host = t;
            }
            if (c[field][n] === undefined) { if (host && !(multiBoard && usedElsewhere(out, host, board, role, tagIdx))) { host.as[role] = null; dropTag(host); } continue; }
            if (!host) host = addTag({name: tagNamed(n) ? freeTagName(n + suffix) : n, as: {net: null, pair: null, xsignal: null, [role]: n}});
            for (const m of c[field][n]) apply(host, m);
          }
          flushTags();
        };
        reconcileClass("pair", " (pairs)", x => x.kind === "diff", (host, m) => { const [found, modelNow] = stageSignal(m); if (found) { const x = isolateSignal(out, found, multiBoard, boards, modelNow, null, splitCtx); if (x !== found) onSplit(found, x); x.tags = [...new Set([...(x.tags || []), host.name])]; tagIdx.addSigTag(x, host.name); } else ((host.altium ||= {}).pairMembers ||= []).push(m); });
        const netsByTag = changedKeys(was.netClasses, c.netClasses).size ? tagIdx.netsMap() : null;
        reconcileClass("net", " (nets)", null, (host, net) => addNetTag(out, net, host.name, multiBoard, netsByTag), netsByTag);
      }
      if (xsChanged) reconcileXs({out, board, boards, multiBoard, scoped, was, c, fresh, oldModel, changedKeys, tagNamed, addTag, pinRoles, dropTag, flushTags, noteSig, pushSig, sigNames, splitCtx, tagIdx});
    }
    return out;
  }

  // ---- schematic directives
  const DIRECTIVE_KINDS = new Set(["netlabel", "port", "power", "offsheet", "wire", "directive", "blanket"]), directiveCache = new WeakMap(), directiveResults = new WeakMap(), derivedStores = new WeakMap();
  const EMPTY_DIRECTIVES = Object.freeze({records: Object.freeze([]), issues: Object.freeze([]), stamp: null});
  const listOf = v => Array.isArray(v) ? v.filter(x => typeof x === "string").map(x => x.trim()).filter(Boolean) : typeof v === "string" ? v.split(",").map(x => x.trim()).filter(Boolean) : [];
  const hasDirective = i => i && DIRECTIVE_KINDS.has(i.kind) && (i.kind === "directive" || i.netClass != null || i.diffPair != null || i.signal != null || i.polarity != null || i.tags != null || i.impedance != null || i.rules != null || i.params != null || i.waive != null);
  const blanketNetsOf = (sheet, defs, blanket, g, masked) => { try { return [...new Set([...(Host.get("schObjects")?.blanketNets?.(sheet, defs, blanket, g, masked)?.nets || [])].filter(n => validName(n)))].sort(natural); } catch { return []; } };
  function inferDiffLeg(net) {
    let p = null; const I = Host.get("netIntent");
    if (I?.polarity) try { p = I.polarity(net); } catch {}
    if (p?.stem) return {name: String(p.stem).replace(/^.*\//, "") || net, polarity: p.known === false ? null : p.polarity};
    const m = /^(.+?)[_\-.]?([PN+-])$/i.exec(net); return m ? {name: m[1], polarity: /[P+]/i.test(m[2]) ? 1 : -1} : null;
  }
  function buildPlacedIndex(sheet, defs, masked, A, SO) {
    const labelsAt = new Map(), pinsAt = new Map(), entriesAt = new Map(), wireH = new Map(), wireV = new Map(), wireDiag = [], pKey = A?.pointKey || (p => Math.round(p[0] * 10000) + "," + Math.round(p[1] * 10000));
    for (const o of sheet.items) if (!masked?.has(o.id)) {
      if (o.kind === "wire" && Array.isArray(o.points) && o.points.length > 1) for (let k = 1; k < o.points.length; k++) { const p0 = o.points[k - 1], p1 = o.points[k], seg = {w: o, a: p0, b: p1};
        if (p0[1] === p1[1]) pushMap(wireH, Math.round(p0[1] * 100), seg); else if (p0[0] === p1[0]) pushMap(wireV, Math.round(p0[0] * 100), seg);
        else wireDiag.push(seg); }
      else if (A?.isNetTag(o)) { if (Number.isFinite(o.x) && Number.isFinite(o.y)) pushMap(labelsAt, pKey([o.x, o.y]), o); }
      else if (o.kind === "part" && A?.pins) { const def = defs?.get?.(o.def); if (def) for (const pin of A.pins(o, def, "schematic")) pushMap(pinsAt, pKey(pin.at), {part: o, pin}); }
      else if (o.kind === "sheetsymbol" && SO?.entryPoint) for (const e of o.entries || []) pushMap(entriesAt, pKey(SO.entryPoint(o, e)), {sym: o, entry: e});
    }
    const wireAt = (pt, tol, g) => {
      if (!A?.nearSegment) return null; const by = Math.round(pt[1] * 100), bx = Math.round(pt[0] * 100);
      for (const l of [wireH.get(by - 1), wireH.get(by), wireH.get(by + 1), wireV.get(bx - 1), wireV.get(bx), wireV.get(bx + 1), wireDiag]) for (const s of l || []) if (A.nearSegment(pt, s.a, s.b) < tol) { const n = g.byWire?.get(s.w.id) || "";
        if (validName(n)) return {w: s.w, n}; }
      return null;
    };
    return {pKey, labelsAt, pinsAt, entriesAt, wireAt};
  }
  function resolvePlacedDirective(item, sheet, ctx) {
    const explicit = () => { const n = String(item.net ?? "").trim(); return {nets: validName(n) ? [n] : [], targetKind: "net"}; };
    if (!Number.isFinite(item.x) || !Number.isFinite(item.y)) return explicit();
    const {A, SO, blankets, getBlanketNets, getSheetGraph, getPlacedIndex} = ctx, pt = [item.x, item.y], g = getSheetGraph(), tol = 1e-3;
    const textOrBus = raw => { const t = String(raw ?? "").trim();
      return SO?.isBus?.(t) ? {nets: [...new Set(SO.busMembers(t).filter(m => validName(m)))].sort(natural), targetKind: "bus"} : validName(t) ? {nets: [t], targetKind: "net"} : null; };
    for (const b of blankets) if (SO?.blanketPerimeter?.(b, pt, 0.25)) return {nets: getBlanketNets(b), targetKind: "blanket"};
    if (A?.nearSegment && SO?.busNetworks) {
      ctx.busNets ??= SO.busNetworks(sheet);
      for (const bn of ctx.busNets) if (bn.buses.some(b => b.points.some((q, k) => k > 0 && A.nearSegment(pt, b.points[k - 1], q) < tol))) return {nets: [...new Set(bn.names.flatMap(n => SO.busMembers(n.name)).filter(m => validName(m)))].sort(natural), targetKind: "bus"};
    }
    const idx = getPlacedIndex(), pk = idx.pKey(pt), hitWire = idx.wireAt(pt, tol, g); if (hitWire) return {nets: [hitWire.n], targetKind: "net"};
    for (const o of idx.labelsAt.get(pk) || []) { const r = textOrBus(o.text); if (r) return r; }
    for (const {part, pin} of idx.pinsAt.get(pk) || []) { const n = g.byPin?.get(part.id + "/" + pin.number) || ""; if (validName(n)) return {nets: [n], targetKind: "net"}; }
    for (const {entry} of idx.entriesAt.get(pk) || []) { const r = textOrBus(entry.name); if (r) return r; }
    for (const b of blankets) if (SO?.blanketContains?.(b, pt)) return {nets: getBlanketNets(b), targetKind: "blanket"};
    return explicit();
  }
  function directives(project, o = {}) {
    const records = [], issues = []; if (!project?.documents) return EMPTY_DIRECTIVES;
    let defs = null, hier;
    const hierarchy = G.WaffleHierarchy, A = G.Waffle, SO = Host.get("schObjects"), soVer = Host.version("schObjects"), niVer = Host.version("netIntent");
    const wireGraph = ver => { if (hier !== undefined) return hier; defs = defsOf(project, ver) || new Map();
      hier = (hierarchy?.compileCached ?? hierarchy?.compile)?.(project, {defs, publish: false}) || null; return hier; };
    for (const sheet of project.documents) if (sheet?.kind === "schematic" && Array.isArray(sheet.items)) {
      const vk = versionKey(sheet, project, o), hit = directiveCache.get(sheet);
      if (hit && vk.key && hit.key === vk.key && hit.items === sheet.items && hit.name === sheet.name && hit.soVer === soVer && hit.niVer === niVer && (!hit.needsGraph || hit.graph && hit.graph === wireGraph(vk.library))) { records.push(...hit.records);
        issues.push(...hit.issues); continue; }
      const mine = [], bad = [], items = sheet.items.filter(hasDirective), needsGraph = items.some(x => x.kind === "wire" || x.kind === "directive" || x.kind === "blanket");
      const graph = needsGraph ? wireGraph(vk.library) : null; if (needsGraph && !defs) defs = defsOf(project, vk.library) || new Map();
      const masked = SO?.maskedIds ? SO.maskedIds(sheet, defs || new Map()) : null, blankets = sheet.items.filter(x => x.kind === "blanket" && !masked?.has(x.id)), bCache = new Map();
      let sheetGraph = null, placedIdx = null;
      const getSheetGraph = () => { if (sheetGraph) return sheetGraph; let g = graph?.byDoc?.get(sheet.id) || null;
        if (!g && A?.connectivity) try { g = A.connectivity(sheet, defs || new Map()); } catch {} return sheetGraph = g || {byWire: new Map(), byPin: new Map(), nets: []}; };
      const getBlanketNets = b => { if (!bCache.has(b.id)) bCache.set(b.id, blanketNetsOf(sheet, defs || new Map(), b, getSheetGraph(), masked)); return bCache.get(b.id); };
      const ctx = {A, SO, blankets, getBlanketNets, getSheetGraph, getPlacedIndex: () => placedIdx ??= buildPlacedIndex(sheet, defs, masked, A, SO), busNets: null};
      for (const i of items) if (!masked?.has(i.id)) {
        let nets = [], targetKind = "net";
        const placed = i.kind === "directive" && (i.directiveKind != null || Number.isFinite(i.x) && Number.isFinite(i.y));
        if (i.kind === "directive") ({nets, targetKind} = resolvePlacedDirective(i, sheet, ctx));
        else if (i.kind === "blanket") { nets = getBlanketNets(i); targetKind = "blanket"; }
        else if (i.kind === "wire") { const n = getSheetGraph().byWire?.get(i.id) || ""; if (validName(n)) nets = [n]; }
        else { const n = String(i.text ?? "").trim(); if (validName(n)) nets = [n]; }
        if (!nets.length) { bad.push({kind: "directive", sheet: sheet.id, item: i.id, text: sheet.name + ": a signal or tag directive is not on a named net."}); continue; }
        const rawSig = typeof i.signal === "string" && i.signal.trim() ? i.signal.trim() : null, rawDp = typeof i.diffPair === "string" && i.diffPair.trim() ? i.diffPair.trim() : null, autoDiff = placed && i.directiveKind === "diffPair" && !rawSig && !rawDp;
        for (const net of nets) {
          const r = {sheet: sheet.id, sheetName: sheet.name, item: i.id, net, tags: listOf(i.tags), netTags: listOf(i.netClass)};
          if (placed) { r.placed = true; r.directiveKind = i.directiveKind || "parameterSet"; r.targetKind = targetKind; if (nets.length > 1) r.targetNets = nets; }
          if (rawSig) r.signal = rawSig; if (rawDp) r.diffPair = rawDp; if (i.polarity === 1 || i.polarity === -1) r.polarity = i.polarity;
          if (autoDiff) { const leg = inferDiffLeg(net); if (leg) { r.diffPair = leg.name;
              if (r.polarity == null && (leg.polarity === 1 || leg.polarity === -1)) r.polarity = leg.polarity; } else bad.push({kind: "directive", sheet: sheet.id, item: i.id, text: sheet.name + ": differential pair directive on " + net + " needs a pair name or _P/_N suffix."}); }
          for (const k of ["impedance", "rules", "params", "waive"]) if (i[k] != null) r[k] = clone(i[k]);
          mine.push(r);
        }
      }
      directiveCache.set(sheet, {key: vk.key, items: sheet.items, name: sheet.name, soVer, niVer, needsGraph, graph, records: mine, issues: bad});
      records.push(...mine); issues.push(...bad);
    }
    if (!records.length && !issues.length) return EMPTY_DIRECTIVES;
    const key = JSON.stringify([records, issues]), hit = directiveResults.get(project); if (hit && hit.key === key) return hit.result;
    const result = {records, issues}; result.stamp = result; directiveResults.set(project, {key, result}); return result;
  }
  function withDirectives(project, store, board, dirs = directives(project), base) {
    const {records, issues} = dirs, active = board ? records.filter(r => !r.placed) : records; if (!active.length && !issues.length) return store;
    base ??= JSON.stringify(store); const mode = board ? "pcb" : "sch", niVer = Host.version("netIntent"), memo = derivedStores.get(store);
    if (memo && memo.dirs === dirs.stamp && memo.base === base && memo.mode === mode && memo.niVer === niVer) return memo.out;
    const out = derive(store, active, issues); derivedStores.set(store, {dirs: dirs.stamp, base, mode, niVer, out}); return out;
  }
  function orientPair(nets, polOf, cmpFn = natural) {
    const pol = typeof polOf === "function" ? nets.map(polOf) : nets.map(n => polOf?.get?.(n) ?? null);
    if (pol[0] === 1 || pol[1] === -1) return {positive: nets[0], negative: nets[1], assumed: false};
    if (pol[0] === -1 || pol[1] === 1) return {positive: nets[1], negative: nets[0], assumed: false};
    let o = null; try { o = Host.get("netIntent")?.orient?.(nets) ?? null; } catch {} if (o) return {positive: o.positive, negative: o.negative, assumed: o.known === false};
    const [positive, negative] = [...nets].sort(cmpFn); return {positive, negative, assumed: true};
  }
  function derive(store, records, issues) {
    const out = {...store, signals: [...(store.signals || [])], nets: {...(store.nets || {})}, signalTags: {}, directiveIssues: [...issues]};
    const stored = new Set(out.signals.map(s => lower(s.name))), named = new Map(), seedsOf = new Map(out.signals.map(s => [lower(s.name), (s.legs || []).flatMap(l => l.nets).sort(natural).join("\u0001")]));
    for (const r of records) {
      for (const t of r.netTags) { const recs = out.nets[r.net] ? [].concat(out.nets[r.net]).map(x => ({...x, tags: [...x.tags]})) : [];
        let x = recs.find(q => !q.boards); if (!x) recs.push(x = {tags: []}); if (!x.tags.includes(t)) x.tags.push(t);
        out.nets[r.net] = recs.length === 1 ? recs[0] : recs; }
      const name = r.signal || r.diffPair;
      if (name) { const k = lower(name); if (!named.has(k)) named.set(k, {name, diff: false, nets: new Map(), tags: new Set(), origin: r});
        const g = named.get(k); if (r.diffPair || r.polarity) g.diff = true;
        if (!g.nets.has(r.net) || r.polarity) g.nets.set(r.net, r.polarity ?? g.nets.get(r.net) ?? null);
        r.tags.forEach(t => g.tags.add(t)); }
      else if (r.tags.length) { const t = out.signalTags[r.net] ||= []; for (const x of r.tags) if (!t.includes(x)) t.push(x); }
    }
    for (const g of [...named.values()].sort((a, b) => natural(a.name, b.name))) {
      if (stored.has(lower(g.name))) { if (seedsOf.get(lower(g.name)) !== [...g.nets.keys()].sort(natural).join("\u0001")) out.directiveIssues.push({kind: "double", signal: g.name, text: "Signal " + g.name + " is declared in the Signals panel and by a schematic directive; the stored one is used."});
        continue; }
      const id = "dir-" + hash(lower(g.name)).slice(3, 15), origin = {kind: "directive", doc: g.origin.sheet, item: g.origin.item}, tags = [...g.tags].sort(natural), nets = [...g.nets.keys()];
      if (!g.diff) { out.signals.push({id, name: g.name, kind: "single", legs: [{nets}], ...(tags.length ? {tags} : {}), origin}); stored.add(lower(g.name)); continue; }
      if (nets.length !== 2) { out.directiveIssues.push({kind: "pair", signal: g.name, text: "Differential pair " + g.name + " needs two nets; its directives name " + (nets.sort(natural).join(", ") || "none") + "."});
        continue; }
      const {positive: pos, negative: neg, assumed} = orientPair(nets, g.nets);
      if (assumed) out.directiveIssues.push({kind: "polarity", signal: g.name, text: "Polarity of " + g.name + " was assumed (+ = " + pos + "). Set polarity on its directive, or flip it in Signals, if that is wrong."});
      out.signals.push({id, name: g.name, kind: "diff", legs: [{polarity: 1, nets: [pos]}, {polarity: -1, nets: [neg]}], ...(tags.length ? {tags} : {}), origin}); stored.add(lower(g.name));
    }
    return out;
  }

  // ---- model, scope seam, writing
  const exportName = (t, kind) => t.as && own(t.as, kind) ? t.as[kind] : t.name, soloOf = b => { let p = solos.get(b); if (!p) solos.set(b, p = {documents: [b]}); return p; };
  const models = new WeakMap(), projectModels = new WeakMap(), defsMemo = new WeakMap(), storeInputs = new WeakMap(), solos = new WeakMap(), envs = new WeakMap(), modelInSignal = new WeakMap();
  const defsOf = (project, ver) => { const lib = project?.library; if (!Array.isArray(lib)) return null;
    let d = defsMemo.get(lib);
    if (!d || d.n !== lib.length || (ver != null ? d.version !== ver : lib.some(x => d.map.get(x.id) !== x))) defsMemo.set(lib, d = {n: lib.length, version: ver, map: new Map(lib.map(x => [x.id, x]))});
    return d.map; };
  const storeInput = (store, undo, ver) => { const hit = storeInputs.get(store); if (ver != null && hit?.undo === undo && hit.version === ver) return hit.input;
    const input = JSON.stringify(store); if (ver != null) storeInputs.set(store, {undo, version: ver, input});
    return input; };
  function model(project, board, o = {}) {
    if (!board && !project) fail("Choose a board or project.");
    project ||= projectOf(board); if (board && project?.documents?.includes(board)) bindOwner(board, project);
    const native = project && effective(project), base = native || (board ? fromLegacy(project || soloOf(board)) : {version: VERSION, signals: [], tags: [], nets: {}});
    const undo = o.store || G.WaffleJournal, recorded = typeof undo?.outer === "function" && typeof undo?.libraryVersion === "function" && board && project && undo.documentVersions?.(board, project);
    const input = native ? storeInput(base, undo, recorded ? undo.outer() : null) : base, libraryVersion = recorded ? recorded.library : null;
    const dirs = directives(project, o), I = index(board, project, o), defs = o.defs || defsOf(project, libraryVersion);
    const cache = board ? models : projectModels, cacheKey = board || project, niVer = Host.version("netIntent"), per = cache.get(cacheKey);
    if (per && per.undo === undo && per.base === base && per.input === input && per.dirs === dirs.stamp && per.gen === I.gen && per.I === I && per.defs === defs && per.libraryVersion === libraryVersion && per.niVer === niVer) return per.M;
    const M = build(project, board || null, withDirectives(project, base, board || null, dirs, input), I, defs, !!project?.signals);
    cache.set(cacheKey, {undo, base, input, dirs: dirs.stamp, gen: I.gen, I, defs, libraryVersion, niVer, M}); return M;
  }
  function build(project, board, store, I, defs, adopted) {
    const issues = [...(store.directiveIssues || [])], sigs = [], byId = new Map();
    for (const decl of store.signals || []) if (forBoard(decl, board)) {
      const s = {id: decl.id, name: decl.name, kind: decl.kind, decl, tags: [...(decl.tags || [])], exclude: new Set(decl.exclude || []), through: new Set(decl.through || []), legs: [], busses: [], derived: decl.origin?.kind === "directive"};
      if (decl.kind === "bus") s.members = [...decl.members]; else s.legs = (decl.legs || []).map(l => ({polarity: l.polarity, seeds: [...l.nets]}));
      byId.set(s.id, s); sigs.push(s);
    }
    let leaf = sigs.filter(s => s.kind !== "bus");
    const signalTags = Object.entries(store.signalTags || {});
    if (signalTags.length) {
      const covered = spanAll(leaf.map(s => ({...s, legs: s.legs.map(l => ({...l}))})), I, store, defs, []), used = new Set(sigs.map(s => lower(s.name)));
      for (const [net, tags] of signalTags) if (!covered.has(net)) { const id = "dir-net-" + hash(net).slice(3, 15), decl = {id, name: uniqueName(net, used), kind: "single", legs: [{nets: [net]}], tags: [...tags], origin: {kind: "directive", net}}, s = {id, name: decl.name, kind: "single", decl, tags: [], exclude: new Set(), through: new Set(), legs: [{polarity: undefined, seeds: [net]}], busses: [], derived: true};
        sigs.push(s); byId.set(id, s); }
      leaf = sigs.filter(s => s.kind !== "bus");
    }
    const owner = spanAll(leaf, I, store, defs, issues), byNet = new Map(), tagMeta = new Map((store.tags || []).map(t => [lower(t.name), t])), netTags = new Map();
    for (const s of leaf) for (const l of s.legs) { l.nets = l.span.nets; l.parts = l.span.parts; l.depth = l.span.depth; delete l.span; }
    for (const [net, tags] of signalTags) { const w = owner.get(net)?.sig; if (w) for (const t of tags) if (!w.tags.includes(t)) w.tags.push(t); }
    for (const b of sigs) if (b.kind === "bus") for (const m of b.members) byId.get(m)?.busses.push(b);
    for (const s of leaf) s.legs.forEach((l, li) => { for (const n of l.nets) byNet.set(n, {sig: s, leg: li, polarity: l.polarity}); });
    const put = (n, t) => { let x = netTags.get(n); if (!x) netTags.set(n, x = new Set()); x.add(t); }, sigTags = s => [...s.tags, ...s.busses.flatMap(b => b.tags)];
    for (const [n, v] of Object.entries(store.nets || {})) for (const r of [].concat(v)) if (forBoard(r, board)) for (const t of r.tags) put(n, t);
    for (const s of leaf) for (const t of sigTags(s)) for (const l of s.legs) for (const n of l.nets) put(n, t);
    const tagsLower = new Map([...netTags].map(([n, set]) => [n, new Set([...set].map(lower))]));
    let stageList = null, pairByNet = null, pathList = null, legacyView = null;
    const stages = () => {
      if (stageList) return stageList; stageList = [];
      for (const s of leaf) if (s.kind === "diff") {
        const P = s.legs.find(l => l.polarity === 1), N = s.legs.find(l => l.polarity === -1), depth = Math.max(...[...P.depth.values(), ...N.depth.values()], 0);
        for (let k = 0; k <= depth; k++) { const p = P.nets.filter(n => P.depth.get(n) === k), q = N.nets.filter(n => N.depth.get(n) === k);
          if (p.length === 1 && q.length === 1) stageList.push({name: s.decl.stages?.[k] ?? (k ? s.name + "." + k : s.name), positive: p[0], negative: q[0], signal: s.name, id: s.id, stage: k});
          else if (p.length || q.length) issues.push({kind: "stage", signal: s.name, stage: k, text: "Stage " + k + " of " + s.name + " does not pair one net on each leg (" + [...p, ...q].join(", ") + ")."}); }
      }
      return stageList;
    };
    const pairOf = net => { if (!pairByNet) { pairByNet = new Map(); for (const p of stages()) { pairByNet.set(p.positive, p);
        pairByNet.set(p.negative, p); } } return pairByNet.get(net) || null; };
    const refOf = id => I.parts.get(id)?.ref, legacyEnd = e => ({ref: e.part ? refOf(e.part) ?? e.ref ?? e.part : e.ref, pin: e.pin});
    const paths = () => {
      if (pathList) return pathList; pathList = [];
      for (const s of leaf) {
        if (s.decl.paths?.length) { for (const p of s.decl.paths) pathList.push({...clone(p), signal: s.name, id: s.id, auto: false, tags: [...(p.tags || [])]}); continue; }
        for (const l of s.legs) if (l.nets.length >= 2) {
          const crossed = new Set(l.parts.map(x => x.id)), all = []; for (const n of l.nets) for (const e of I.pinsOf.get(n) || []) if (!crossed.has(e.id)) all.push(e);
          const big = all.filter(e => Object.values(I.parts.get(e.id)?.pinNets || {}).filter(Boolean).length > 2), ends = big.length === 2 ? big : all;
          if (ends.length !== 2 || ends[0].id === ends[1].id) continue;
          const pc = e => Object.keys(I.parts.get(e.id)?.pinNets || {}).length, [a, b] = pc(ends[0]) !== pc(ends[1]) ? (pc(ends[0]) > pc(ends[1]) ? ends : [ends[1], ends[0]]) : natural(refOf(ends[0].id), refOf(ends[1].id)) <= 0 ? ends : [ends[1], ends[0]];
          pathList.push({name: I.parts.get(a.id).pinNets[a.pin], from: {part: a.id, pin: a.pin}, to: {part: b.id, pin: b.pin}, through: [...new Set(l.parts.map(x => x.ref))], nets: [...l.nets], signal: s.name, id: s.id, auto: true, tags: []});
        }
      }
      return pathList;
    };
    const legacy = () => {
      if (legacyView) return legacyView;
      const cls = {net: {}, pair: {}, xsignal: {}}, away = {net: new Map(), pair: new Map(), xsignal: new Map()}, members = () => new Set(), add = (r, k, v) => slot(cls[r], k, members).add(v);
      const mark = (r, tn, here) => { const k = lower(tn); away[r].set(k, (away[r].get(k) ?? true) && !here); };
      for (const v of Object.values(store.nets || {})) for (const r of [].concat(v)) for (const tn of r.tags) mark("net", tn, forBoard(r, board));
      for (const s of store.signals || []) { const here = forBoard(s, board); for (const tn of s.tags || []) { mark("net", tn, here);
          if (s.kind === "diff" || s.kind === "bus") mark("pair", tn, here); } for (const p of s.paths || []) for (const tn of p.tags || []) mark("xsignal", tn, here); }
      for (const t of store.tags || []) {
        const lk = lower(t.name), p = exportName(t, "pair"), x = exportName(t, "xsignal");
        for (const r of ["net", "pair", "xsignal"]) { const n = exportName(t, r); if (n !== null && t.as?.[r] && away[r].get(lk) !== true) slot(cls[r], n, members); }
        for (const m of t.altium?.pairMembers || []) if (p) add("pair", p, m); for (const m of t.altium?.xsignalMembers || []) if (x) add("xsignal", x, m);
      }
      for (const [net, set] of netTags) for (const tn of set) { const n = exportName(tagMeta.get(lower(tn)) || {name: tn}, "net"); if (n !== null) add("net", n, net); }
      for (const p of stages()) for (const tn of sigTags(byId.get(p.id))) { const n = exportName(tagMeta.get(lower(tn)) || {name: tn}, "pair"); if (n !== null) add("pair", n, p.name); }
      for (const p of paths()) if (!p.auto) { for (const tn of p.tags) { const n = exportName(tagMeta.get(lower(tn)) || {name: tn}, "xsignal");
          if (n !== null) add("xsignal", n, p.name); } for (const tn of sigTags(byId.get(p.id))) { const t = tagMeta.get(lower(tn));
          if (t && !t.as) add("xsignal", t.name, p.name); } }
      const done = m => { const o = {}; for (const k of Object.keys(m).sort(cmp)) o[k] = [...m[k]].sort(cmp); return o; };
      const xs = paths().filter(p => !p.auto).map(p => ({name: p.name, from: legacyEnd(p.from), to: legacyEnd(p.to), ...(p.through?.length ? {through: [...p.through]} : {}), ...(p.nets?.length ? {nets: [...p.nets]} : {})})).sort((a, b) => cmp(a.name, b.name));
      return legacyView = {netClasses: done(cls.net), diffPairs: stages().map(p => ({name: p.name, positive: p.positive, negative: p.negative})).sort((a, b) => cmp(a.name, b.name)), diffPairClasses: done(cls.pair), xSignals: xs, xSignalClasses: done(cls.xsignal)};
    };
    const signalOf = net => { const e = byNet.get(net);
      return e ? {id: e.sig.id, name: e.sig.name, kind: e.sig.kind, polarity: e.polarity ?? null, leg: e.leg, stage: pairOf(net)?.stage ?? null} : null; };
    const {netsOfSignal, netsOfTag, inSignal} = queryAccessors(sigs, byId, stages, tagsLower);
    const M = {project, board, store, adopted, signals: sigs, byId, byNet, issues, index: I, signalOf, tagsOf: net => tagsLower.get(net) || new Set(), tagNames: net => [...(netTags.get(net) || [])], netsOfTag, netsOfSignal, stages, pairOf, paths, legacy,
      netClasses: () => clone(legacy().netClasses), diffPairs: () => legacy().diffPairs.map(p => ({...p})), diffPairClasses: () => clone(legacy().diffPairClasses), xSignals: () => clone(legacy().xSignals), xSignalClasses: () => clone(legacy().xSignalClasses)};
    modelInSignal.set(M, inSignal);
    stages(); return M;
  }
  function queryAccessors(sigs, byId, stages, tagsLower) {
    const EMPTY_SET = new Set(), sigByLower = new Map(), signalNetCache = new Map();
    for (const s of sigs) { const k = lower(s.name); if (!sigByLower.has(k)) sigByLower.set(k, s); }
    let stageByLower = null, netsByTagLower = null;
    const signalNetSet = name => {
      const k = lower(name);
      let cached = signalNetCache.get(k);
      if (cached) return cached;
      const s = sigByLower.get(k);
      if (!s) {
        if (!stageByLower) { stageByLower = new Map(); for (const p of stages()) { const pk = lower(p.name); if (!stageByLower.has(pk)) stageByLower.set(pk, p); } }
        const p = stageByLower.get(k); if (!p) return EMPTY_SET;
        cached = new Set([p.positive, p.negative]);
      } else {
        cached = new Set();
        const walk = (x, seen = new Set()) => { if (seen.has(x.id)) return; seen.add(x.id); if (x.kind === "bus") x.members.forEach(m => byId.has(m) && walk(byId.get(m), seen)); else for (const l of x.legs) l.nets.forEach(n => cached.add(n)); };
        walk(s);
      }
      signalNetCache.set(k, cached);
      return cached;
    };
    const netsOfTag = tag => {
      if (!netsByTagLower) { netsByTagLower = new Map(); for (const [n, set] of tagsLower) for (const t of set) { let s = netsByTagLower.get(t); if (!s) netsByTagLower.set(t, s = new Set()); s.add(n); } }
      return new Set(netsByTagLower.get(lower(tag)) || EMPTY_SET);
    };
    return {netsOfSignal: name => new Set(signalNetSet(name)), netsOfTag, inSignal: (net, name) => !!net && signalNetSet(name).has(net)};
  }
  function scopeEnv(board, project, o = {}) {
    project ||= projectOf(board);
    const dirs = directives(project, o), hasLiveDirs = board ? dirs.records.some(r => !r.placed) : dirs.records.length > 0;
    if ((!board && !project) || !plain(project?.signals) && !hasLiveDirs) return null;
    const M = model(project, board || null, o), hit = envs.get(M); if (hit) return hit;
    const L = M.legacy(), lowerSet = a => new Set(a.map(lower)), classes = new Map(Object.entries(L.netClasses).map(([k, v]) => [k, new Set(v)]));
    const pairs = new Map(M.stages().map(p => [p.name, {name: p.name, positive: p.positive, negative: p.negative, signal: p.signal}])), pairOfNet = new Map();
    for (const p of pairs.values()) { pairOfNet.set(p.positive, p); pairOfNet.set(p.negative, p); }
    const pairClasses = new Map(Object.entries(L.diffPairClasses).map(([k, v]) => [k, new Set(v)])), byName = new Map(), xc = new Map(), classNets = new Map(), byRef = new Map();
    for (const part of M.index.parts.values()) if (part.ref && !byRef.has(part.ref)) byRef.set(part.ref, part);
    const endNet = e => (e?.part ? M.index.parts.get(e.part) : byRef.get(e?.ref))?.pinNets?.[e?.pin];
    for (const p of M.paths()) byName.set(lower(p.name), lowerSet(p.nets?.length ? p.nets : [...new Set([endNet(p.from), endNet(p.to)].filter(Boolean))]));
    for (const [k, v] of Object.entries(L.xSignalClasses)) xc.set(lower(k), lowerSet(v));
    for (const [c, names] of xc) { const s = new Set(); for (const n of names) for (const net of byName.get(n) || []) s.add(net); classNets.set(c, s); }
    let pathByLower = null;
    const inSignal = modelInSignal.get(M) || ((net, name) => !!net && M.netsOfSignal(name).has(net));
    const env = {model: M, classes, pairs, pairOfNet, pairClasses, xs: {byName, classes: xc, classNets}, signalOf: M.signalOf, tagsOf: M.tagsOf, netsOfTag: M.netsOfTag, netsOfSignal: M.netsOfSignal, pairOf: M.pairOf,
      hasTag: (net, tag) => !!net && M.tagsOf(net).has(lower(tag)), inSignal,
      pathTags: name => {
        if (!pathByLower) { pathByLower = new Map(); for (const x of M.paths()) { const k = lower(x.name); if (!pathByLower.has(k)) pathByLower.set(k, x); } }
        const p = pathByLower.get(lower(name)); if (!p) return new Set();
        const s = M.byId.get(p.id); return new Set([...p.tags, ...(s ? [...s.tags, ...s.busses.flatMap(b => b.tags)] : [])].map(lower));
      }};
    envs.set(M, env); return env;
  }
  const toLegacyFrom = (p, store, b, direct = false) => !direct && p && store === p.signals ? model(p, b).legacy() : build(p, b, withDirectives(p, store, b), index(b, p), defsOf(p), true).legacy();
  const toLegacy = (p, b) => model(p, b).legacy(), NO_XS = Object.freeze({xSignals: Object.freeze([]), xSignalClasses: Object.freeze({})});
  function xsView(board, project, o = {}) {
    project ||= projectOf(board); const st = project && effective(project);
    if (st ? !(st.signals || []).some(x => x.paths?.length) && !(st.tags || []).some(t => t.as?.xsignal || t.altium?.xsignalMembers) : !board?.sourceClasses?.length) return NO_XS;
    try { const L = model(project, board, o).legacy(); return {xSignals: L.xSignals, xSignalClasses: L.xSignalClasses}; } catch { return NO_XS; }
  }
  const materializeSignals = (store, pending) => { const ids = new Map(); for (const s of store.signals || []) if (pending(s.id)) { const old = s.id;
      s.id = globalThis.WaffleUUID.next();
      ids.set(old, s.id); } if (ids.size) for (const s of store.signals || []) if (s.kind === "bus") s.members = s.members.map(id => ids.get(id) ?? id); };
  const requireEditable = p => { if (!p) fail("Open a project first.");
    if (p.atriumCompat?.top?.signals) fail("The signals in this file were saved by a newer Waffle. Edit them there; this version keeps them unchanged.");
    attach(p); };
  const commitStore = (project, store) => { store.version = VERSION; validate(store); project.signals = store; };
  function applyClasses(project, board, keys) {
    requireEditable(project);
    const base = effective(project) || fromLegacy(project), cur = canonicalLegacy(toLegacyFrom(project, base, board, true));
    const c = canonicalLegacy({...cur, ...Object.fromEntries(["netClasses", "diffPairs", "diffPairClasses", "xSignals", "xSignalClasses"].filter(k => keys?.[k] !== undefined).map(k => [k, keys[k]]))});
    if (sameKeys(c, cur)) return false;
    const store = plain(project.signals) ? reconcile(project, base, [{board, c, rulesChanged: hash(rulesPart(c)) !== hash(rulesPart(cur)), xsChanged: hash(xsPart(c)) !== hash(xsPart(cur))}]) :
      board ? clone(fromLegacyOf(project, {[board.id]: c})) : clone({version: VERSION, ...boardFromLegacy(null, project, c)});
    const storedIds = new Set((project.signals?.signals || []).map(s => s.id));
    materializeSignals(store, id => !storedIds.has(id)); commitStore(project, store); return true;
  }
  function edit(project, fn) {
    requireEditable(project);
    const base = effective(project) || fromLegacy(project), store = clone(base), result = fn(store);
    if (!project.signals) { const projected = new Set(base.signals.map(s => s.id)); materializeSignals(store, id => projected.has(id)); }
    commitStore(project, store); return result;
  }
  function renameNet(store, from, to) {
    let n = 0;
    for (const s of store.signals || []) {
      for (const l of s.legs || []) if (l.nets.includes(from)) { l.nets = [...new Set(l.nets.map(net => net === from ? to : net))]; n++; }
      for (const p of s.paths || []) if (p.nets?.includes(from)) { p.nets = p.nets.map(net => net === from ? to : net); n++; }
    }
    if (store.nets && own(store.nets, from)) { const v = store.nets[from]; delete store.nets[from];
      store.nets[to] = store.nets[to] ? ((a => a.length === 1 ? a[0] : a)([].concat(store.nets[to], v))) : v;
      n++; }
    return n;
  }
  Host.when("model", W => { W.registerValidator?.("signals", {project(p, {invalid, lenient}) { if (p.signals != null) validate(p.signals, invalid, lenient); }, afterProject(p, {normalize}) { if (normalize) attach(p); }}); }, "validator:signals");
  return Object.freeze({VERSION, KINDS, validate, attach, bindOwner, projectOf, series, seriesPairs, channelPairs, seriesAcross, model, scopeEnv, fromLegacy, toLegacy, canonicalLegacy, legacyOf, effective,
    edit, applyClasses, xsView, renameNet, hash, exportName, supply, hasDirective, directives, orientPair, index});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSignals;
