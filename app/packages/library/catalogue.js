"use strict";
// Library catalogue v2 (PARITY-3 task 6). Lazy: registered from parts.js with catalogue.css.
// Used by Place › Component library (catalogue-ui.js), the Library panel (library-panel-ui.js),
// the symbol editor's "Use footprint of" picker and, through find(), by MCP / scripts.
//
//  * One category scheme for built-in (std-*), starter and project parts: a two-level tree
//    (group › category). Unknown categories keep their name and sit under the group their
//    designator prefix implies. Stored categories are never rewritten.
//  * Duplicates: a built-in part whose starter twin is in the same library is hidden from
//    lists and search. Its id still resolves (designs keep working; get() finds it).
//  * Parametric filter: Value, Tolerance, Voltage, Package, Maker, Pins and Mounting (SMD/TH), with
//    facet counts that ignore the facet's own selection (so alternatives stay visible).
//  * Search folds Unicode (U+2212 minus -> "-", µ -> u, Ω -> ohm, × -> x) and accepts
//    field terms: value:10k tol:1% v:50 pkg:0603 pins:3 pins>8 mount:smd cat:diode has:footprint.
//  * Index: one record per def, built lazily on first use and cached until the def changes.
//
//   WaffleCatalogue.find(query, {project, defs, limit, all}) -> [{id, name, category, value, package, …}]
//   WaffleCatalogue.get(id, {project, defs})                 -> the def (hidden duplicates included)
//   WaffleCatalogue.query(defs, query, {ids, state, keep, footprints}) -> {items, counts, hidden}
//   WaffleCatalogue.preview(host, def, o)  symbol + footprint side by side, plus parameters
// v1 names (pick, matches, facets, category, groupOf, hidden, uniqueFootprints, packageOf,
// fold, compact, GROUPS, SUPERSEDED) keep working.
globalThis.WaffleCatalogue = (() => {
  // ------------------------------------------------------------------ text
  const fold = text => (globalThis.WaffleParts?.fold || (s => String(s ?? "").normalize("NFKC").toLowerCase().replace(/[‐-―−﹣－]/g, "-")))(text);
  const compact = text => fold(text).replace(/\s+/g, "");
  const collator = new Intl.Collator("en", {numeric: true, sensitivity: "base"});
  const natural = (a, b) => collator.compare(String(a), String(b));

  // ------------------------------------------------------------------ categories
  const GROUPS = [["Passives", ["Resistors", "Capacitors", "Inductors", "Frequency control", "Protection"]],
    ["Semiconductors", ["Diodes", "Transistors", "Optoelectronics"]],
    ["Integrated circuits", ["Regulators", "Amplifiers", "Microcontrollers", "Logic", "Memory", "Interface", "Sensors", "Other ICs"]],
    ["Connectors", ["Connectors"]], ["Electromechanical", ["Switches", "Relays"]],
    ["Board features", ["Test points", "Mounting holes", "Fiducials", "Net ties"]]];
  const LEAVES = GROUPS.flatMap(g => g[1]);
  const GROUP_OF = new Map(GROUPS.flatMap(([g, cats]) => cats.map(c => [fold(c), [g, c]])));
  // Older, imported and singular spellings.
  const ALIAS = {resistor: "Resistors", capacitor: "Capacitors", inductor: "Inductors", "ferrite beads": "Inductors", "ferrite bead": "Inductors",
    diode: "Diodes", transistor: "Transistors", led: "Optoelectronics", leds: "Optoelectronics", optocouplers: "Optoelectronics",
    power: "Regulators", "power management": "Regulators", regulator: "Regulators", "op amps": "Amplifiers", "op amp": "Amplifiers", opamp: "Amplifiers",
    mcu: "Microcontrollers", microcontroller: "Microcontrollers", connector: "Connectors", headers: "Connectors", switch: "Switches",
    crystals: "Frequency control", crystal: "Frequency control", oscillators: "Frequency control", fuse: "Protection", fuses: "Protection",
    tvs: "Protection", esd: "Protection", relay: "Relays", sensor: "Sensors", eeprom: "Memory", flash: "Memory",
    test: "Test points", "test point": "Test points", "net tie": "Net ties", nettie: "Net ties", fiducial: "Fiducials", "mounting hole": "Mounting holes"};
  const BY_PREFIX = {R: "Resistors", RN: "Resistors", C: "Capacitors", L: "Inductors", FB: "Inductors", F: "Protection", D: "Diodes", LED: "Optoelectronics",
    Q: "Transistors", U: "Other ICs", IC: "Other ICs", J: "Connectors", P: "Connectors", CN: "Connectors", SW: "Switches", S: "Switches", K: "Relays",
    Y: "Frequency control", X: "Frequency control", TP: "Test points", H: "Mounting holes", MH: "Mounting holes", FID: "Fiducials", NT: "Net ties"};
  const GENERIC = /^(passives|mechanical|misc|miscellaneous|discrete|components?|device|devices|project components|imported|parts?|general|uncategori[sz]ed)$/;
  const prefixCat = def => BY_PREFIX[String(def?.prefix || "").toUpperCase()] || "";
  function category(def) {
    const raw = String(def?.category || "").trim(), f = fold(raw);
    if (GROUP_OF.has(f)) return GROUP_OF.get(f)[1];
    if (Object.hasOwn(ALIAS, f)) return ALIAS[f];
    if (!raw || GENERIC.test(f)) return prefixCat(def) || raw || "Uncategorised";
    return raw;
  }
  const groupOf = cat => GROUP_OF.get(fold(cat))?.[0] || "Other";
  // A category outside the scheme keeps its name and joins the group of its prefix ("Sensors"
  // with prefix U stays "Sensors", under Integrated circuits).
  const groupFor = (def, cat) => GROUP_OF.get(fold(cat))?.[0] || GROUP_OF.get(fold(prefixCat(def)))?.[0] || "Other";

  // ------------------------------------------------------------------ duplicates
  // Built-in parts (parts.js) that a starter part replaces. Ids stay valid; the built-in entry is
  // only hidden while its twin is in the same library.
  const SUPERSEDED = Object.freeze({"std-r": "starter-r-0603", "std-c": "starter-c-0603", "std-j2": "starter-hdr-1x2", "std-j3": "starter-hdr-1x3",
    "std-tp": "starter-tp-1mm", "std-nettie-2": "starter-nettie-2"});
  const REPLACEMENTS = new Set(Object.values(SUPERSEDED));
  const templateId = def => def?.catalogueId || def?.id;
  const hidden = (def, ids) => !!SUPERSEDED[templateId(def)] && ids.has(SUPERSEDED[templateId(def)]);
  const r4 = v => Math.round((+v || 0) * 1e4) / 1e4;
  // One footprint: its name plus its pad geometry, so two different "SOT-23" land patterns both show.
  const fpKey = def => { const f = def.footprint; return fold(f?.name || def.name) + "|" + (f?.pads || []).map(p => [p.number, r4(p.x), r4(p.y), r4(p.w), r4(p.h), r4(p.drill)].join(",")).sort().join(";"); };
  function uniqueFootprints(defs, members) {
    const seen = new Set();
    return defs.filter(d => { if (!d?.footprint) return false; if (members?.has(d.id)) return true; const r = rec(d), k = r.fpk || (r.fpk = fpKey(d)); if (seen.has(k)) return false; seen.add(k); return true; });
  }

  // ------------------------------------------------------------------ facets
  const METRIC = {"1005": "0402", "1608": "0603", "2012": "0805", "3216": "1206", "3225": "1210", "0603": "0201"};
  const param = (def, re) => { const p = def?.parameters; if (!p || typeof p !== "object") return ""; for (const k of Object.keys(p)) if (re.test(k) && typeof p[k] !== "object" && String(p[k]).trim()) return String(p[k]).trim(); return ""; };
  function packageOf(def) {
    const p = param(def, /^(package|case|package \/ case)$/i);
    if (p) return p;
    if (def?.package) return String(def.package);
    const n = String(def?.footprint?.name || "");
    let m = /^(?:RES|CAP|IND|LED|DIO)C(\d{4})X/i.exec(n);
    if (m && METRIC[m[1]]) return METRIC[m[1]];
    m = /(?:^|[^0-9])(01005|0201|0402|0603|0805|1206|1210|2512)(?![0-9])/.exec(n);
    if (m) return m[1];
    m = /\b(SOT-?23(?:-\d)?|SOT-?223|SOD-?\d+|SOIC-?\d+|TSSOP-?\d+|L?QFP-?\d+|QFN-?\d+|DFN-?\d+|TO-?\d+)\b/i.exec(n);
    return m ? m[1].toUpperCase() : n;
  }
  const voltageOf = def => param(def, /^(voltage|rated voltage|v ?rated|voltage rating|vr|vmax)$/i);
  const toleranceOf = def => param(def, /^(tolerance|tol)$/i);
  const padsOf = def => (def?.footprint?.pads || []).filter(p => !p.thermalVia);
  function pinCount(def) {
    const pads = padsOf(def).filter(p => String(p.number ?? "") !== ""), sym = def?.symbol?.pins || [];
    const n = new Set((pads.length ? pads : sym).map(p => String(p.number))).size;
    return n ? String(n) : "";
  }
  function mounting(def) {
    const pads = padsOf(def);
    const th = pads.some(p => p.drill > 0 && p.plated !== false && (p.w > p.drill || p.h > p.drill)), smd = pads.some(p => !(p.drill > 0));
    return th && smd ? "SMD + TH" : th ? "TH" : smd ? "SMD" : "";
  }
  const LIFE_ORDER = Object.freeze(["draft", "review", "released", "deprecated", "obsolete"]);
  const LIFE_LABELS = Object.freeze({draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"});
  const LIFE_TONES = Object.freeze({draft: "", review: "info", released: "success", deprecated: "warning", obsolete: "danger"});
  const lifeStates = () => globalThis.WaffleLibraryStore?.LIFECYCLE_STATES || LIFE_ORDER;
  const lifeLabel = st => (globalThis.WaffleLibraryStore?.LIFECYCLE_LABELS || LIFE_LABELS)[st] || st;
  const lifeTone = st => (globalThis.WaffleLibraryStore?.LIFECYCLE_TONES || LIFE_TONES)[st] || "";
  function lifecycleOf(def) {
    if (globalThis.WaffleLibraryStore?.lifecycleOf) return WaffleLibraryStore.lifecycleOf(def);
    const s = typeof def?.state === "string" ? def.state.trim().toLowerCase() : "";
    if (LIFE_ORDER.includes(s)) return s;
    return def?.source === "atrium-starter" || def?.builtin === true || /^(?:std|starter)-/.test(String(def?.id || "")) || /^(?:std|starter)-/.test(String(def?.catalogueId || "")) ? "released" : "draft";
  }
  const FACETS = Object.freeze([["state", "State"], ["value", "Value"], ["tolerance", "Tolerance"], ["voltage", "Voltage"], ["package", "Package"], ["maker", "Manufacturer"], ["pins", "Pins"], ["mounting", "Mounting"]]);
  // The category is counted and filtered as a facet is, and shown as a tree or a list of its own.
  const FACET_KEYS = ["category", ...FACETS.map(([key]) => key)];
  const makerOf = def => param(def, /^(manufacturer( ?\d)?|manufacturer name|mfr\.?|mfg|maker)$/i);
  const facets = def => ({category: category(def), state: lifeLabel(lifecycleOf(def)), value: String(def?.value || param(def, /^value$/i) || "").trim(), tolerance: toleranceOf(def), voltage: voltageOf(def),
    package: packageOf(def), maker: makerOf(def), pins: pinCount(def), mounting: mounting(def)});

  // ------------------------------------------------------------------ index (lazy, per def)
  const recs = new WeakMap();
  let built = 0; // records built so far (tests and the perf probe read it)
  function sameUntracked(r, def) {
    if (r.rawFpName !== def.footprint?.name || r.rawSrc !== def.source || r.rawBuiltin !== def.builtin || r.rawCatId !== def.catalogueId) return false;
    if (r.has.model !== !!(def.model3d || def.footprint?.model3d || def.footprint?.bodies3d?.length)) return false;
    const p = def.parameters && typeof def.parameters === "object" ? def.parameters : null, rp = r.rawParams;
    let pc = 0;
    if (p) for (const k in p) { if (!Object.hasOwn(p, k)) continue; const v = p[k]; if (typeof v === "object") continue; if (pc >= rp.length || rp[pc][0] !== k || rp[pc][1] !== v) return false; pc++; }
    if (pc !== rp.length) return false;
    const pins = def.symbol?.pins, rpins = r.rawPins;
    if ((pins ? pins.length : 0) !== rpins.length) return false;
    if (pins) for (let i = 0; i < pins.length; i++) if (pins[i]?.name !== rpins[i][0] || pins[i]?.number !== rpins[i][1]) return false;
    const pads = def.footprint?.pads, rpads = r.rawPads;
    if ((pads ? pads.length : 0) !== rpads.length) return false;
    if (pads) for (let i = 0; i < pads.length; i++) {
      const a = pads[i], b = rpads[i];
      if (a?.number !== b[0] || a?.drill !== b[1] || a?.plated !== b[2] || a?.w !== b[3] || a?.h !== b[4] || a?.thermalVia !== b[5]) return false;
    }
    return true;
  }
  function rec(def) {
    let r = recs.get(def);
    const version = globalThis.WaffleJournal?.definitionVersion?.(def);
    const height = +(def.footprint?.height || def.height || 0);
    const fpsKey = Array.isArray(def.footprints) ? def.footprints.map(x => x?.name || "").join("\0") : "";
    const versionOk = version != null ? r?.version === version : !!r && sameUntracked(r, def);
    if (r && versionOk && r.rawSt === def.state && r.descr === def.description && r.rawId === def.id && r.n === def.name && r.v === def.value && r.c === def.category && r.fp === def.footprint && r.fps === def.footprints && r.fpsKey === fpsKey && r.sy === def.symbol && r.pa === def.parameters && r.pr === def.prefix && r.pkg === def.package && r.num.height === height) return r;
    built++;
    const f = facets(def), st = lifecycleOf(def), cat = f.category, p = def.parameters && typeof def.parameters === "object" ? def.parameters : {};
    const rawParams = Object.entries(p).filter(([, v]) => typeof v !== "object");
    const rawPins = (def.symbol?.pins || []).map(x => [x?.name, x?.number]);
    const rawPads = (def.footprint?.pads || []).map(x => [x?.number, x?.drill, x?.plated, x?.w, x?.h, x?.thermalVia]);
    const pins = (def.symbol?.pins || []).map(x => x.name).filter(Boolean);
    const altFpRaw = Array.isArray(def.footprints) ? def.footprints.map(x => x?.name).filter(Boolean) : [];
    const altFpNames = altFpRaw.map(compact).filter(Boolean);
    r = {version, rawSt: def.state, state: st, descr: def.description, n: def.name, v: def.value, c: def.category, fp: def.footprint, rawFpName: def.footprint?.name, rawSrc: def.source, rawBuiltin: def.builtin, rawCatId: def.catalogueId, rawParams, rawPins, rawPads, fps: def.footprints, fpsKey, sy: def.symbol, pa: def.parameters, pr: def.prefix,
      pkg: def.package,
      f, k: {}, cat, group: groupFor(def, cat), name: compact(def.name), fpk: null, prefix: fold(def.prefix), fpName: compact(def.footprint?.name), altFpNames,
      num: {pins: +f.pins || 0, pads: padsOf(def).length, height},
      has: {symbol: !!def.symbol, footprint: !!def.footprint, model: !!(def.model3d || def.footprint?.model3d || def.footprint?.bodies3d?.length), "3d": !!(def.model3d || def.footprint?.model3d || def.footprint?.bodies3d?.length)},
      params: rawParams.map(([k, v]) => [fold(k), compact(v)]),
      hay: compact([def.name, def.category, cat, def.prefix, def.footprint?.name, ...altFpRaw, ...Object.values(f), def.description,
        ...Object.values(p).filter(v => typeof v !== "object"), ...pins].join(" "))};
    for (const k of FACET_KEYS) r.k[k] = k === "state" ? st : compact(f[k]);
    r.categories = [compact(r.cat), compact(r.group), compact(r.c)];
    r.rawId = def.id;
    r.id = fold(def.id);
    recs.set(def, r);
    return r;
  }

  // ------------------------------------------------------------------ query parsing
  const FIELD = {value: "value", val: "value", tol: "tolerance", tolerance: "tolerance", v: "voltage", volt: "voltage", voltage: "voltage",
    pkg: "package", package: "package", footprint: "package", fp: "package", pins: "pins", mount: "mounting", mounting: "mounting",
    cat: "cat", category: "cat", prefix: "prefix", id: "id", state: "state", lifecycle: "state"};
  const cmp = (a, op, b) => op === ">" ? a > b : op === ">=" ? a >= b : op === "<" ? a < b : op === "<=" ? a <= b : a === b;
  let lastQ = null, lastP = null;
  function parse(q) {
    q = String(q ?? "");
    if (q === lastQ) return lastP;
    const text = [], tests = [], hints = [];
    let column = null;
    for (const raw of q.trim().split(/\s+/).filter(Boolean)) {
      const t = fold(raw);
      let m;
      if ((m = /^(pins|pads|height)([<>]=?|=)(\d+(?:\.\d+)?)$/.exec(t))) {
        const [, key, op, n] = m, value = +n;
        tests.push(r => cmp(r.num[key], op, value)); column = {key, op, value}; continue;
      }
      if ((m = /^has:(symbol|footprint|model|3d)$/.exec(t))) {
        const k = m[1]; tests.push(r => r.has[k]); column = {key: k === "3d" ? "model" : k, op: "=", value: 1}; continue;
      }
      if ((m = /^([a-z#][a-z# ]*):(.+)$/.exec(t))) {
        const key = m[1], needle = compact(m[2]), field = Object.hasOwn(FIELD, key) ? FIELD[key] : undefined;
        if (field === "pins") tests.push(r => r.k.pins === needle);
        else if (field === "state") tests.push(r => r.state === needle || compact(r.f.state).includes(needle));
        else if (field === "package") { hints.push([field, needle]); tests.push(r => r.k.package.includes(needle) || r.fpName.includes(needle) || r.altFpNames.some(n => n.includes(needle))); }
        else if (field === "cat") { hints.push([field, needle]); tests.push(r => r.categories.some(c => c.includes(needle))); }
        else if (field === "prefix") tests.push(r => r.prefix.includes(needle));
        else if (field === "id") tests.push(r => r.id.includes(needle));
        else if (field) tests.push(r => r.k[field].includes(needle));
        else { const whole = compact(raw); tests.push(r => r.params.some(([k, v]) => k === key && v.includes(needle)) || r.hay.includes(whole)); }
        continue;
      }
      text.push(compact(raw));
    }
    lastQ = q; lastP = {text, tests, hints, column};
    return lastP;
  }
  const familyLabel = member => compact(member.name + " " + member.part);
  function matchesText(terms, record, member) {
    let familyText;
    for (const term of terms) {
      if (record.hay.includes(term)) continue;
      if (!member) return false;
      familyText ??= typeof member === "string" ? member : familyLabel(member);
      if (!familyText.includes(term)) return false;
    }
    return true;
  }
  function matchesFields(tests, record) {
    for (const test of tests) if (!test(record)) return false;
    return true;
  }
  const matches = (def, query) => {
    const p = parse(query), record = rec(def);
    return matchesText(p.text, record) && matchesFields(p.tests, record);
  };
  // 0: the name starts with the first word, 1: the name holds every word, 2: anything else.
  function rank(p, r) {
    if (!p.text.length) return 2;
    if (r.name.startsWith(p.text[0])) return 0;
    for (const term of p.text) if (!r.name.includes(term)) return 2;
    return 1;
  }

  // ------------------------------------------------------------------ query
  // state: {facet: Map(key -> label)}; counts: {facet: Map(key -> {label, n})}. Each facet's counts
  // apply every other facet's selection, so the choices in a facet stay visible once one is picked.
  function query(defs, q, o = {}) {
    return searchCatalogue(queryRows, defs, q, o);
  }
  function searchCatalogue(run, ...args) {
    const timing = globalThis.WaffleDiagnostics?.performance?.begin("library", "search");
    if (!timing) return run(...args);
    try {
      const result = run(...args);
      timing.end("completed");
      return result;
    } catch (error) {
      timing.end("failed");
      throw error;
    }
  }
  function queryRows(defs, q, o) {
    const ids = o.ids || new Set(defs.map(d => d?.id)), state = o.state || {}, p = parse(q);
    const base = []; let hiddenN = 0;
    for (const d of defs) {
      if (!d || d.mirrorOf) continue;
      const member = o.members?.get(d.id);
      if (!o.all && !member && hidden(d, ids) && !o.keep?.(d)) { hiddenN++; continue; }
      const record = rec(d);
      if (matchesText(p.text, record, member) && matchesFields(p.tests, record)) base.push(d);
    }
    const list = o.footprints ? uniqueFootprints(base, o.members) : base;
    const active = FACET_KEYS.filter(k => state[k]?.size), counts = {};
    for (const k of FACET_KEYS) counts[k] = new Map();
    const items = [];
    for (const d of list) {
      const r = rec(d); let fails = 0, failed = "";
      for (const k of active) if (!state[k].has(r.k[k])) { failed = k; if (++fails > 1) break; }
      if (fails > 1) continue;
      if (!fails) items.push(d);
      for (const k of FACET_KEYS) {
        if (fails && failed !== k) continue;
        const key = r.k[k]; if (!key) continue;
        const c = counts[k].get(key); if (c) c.n++; else counts[k].set(key, {label: r.f[k], n: 1});
      }
    }
    for (const k of active) for (const [key, label] of state[k]) if (!counts[k].has(key)) counts[k].set(key, {label, n: 0});
    if (o.sort !== false) {
      const rk = new Map(items.map(d => [d, rank(p, rec(d))]));
      items.sort((a, b) => rk.get(a) - rk.get(b) || natural(a.name, b.name));
    }
    return {items, counts, hidden: hiddenN, total: list.length, active: active.length};
  }
  // Folder snapshots are prebuilt in the indexing worker. Positions below are in natural
  // name order, so ranking a broad search only needs three buckets. Posting lists include
  // one- and two-character grams to keep short searches exact without scanning every row.
  const FAST_ROWS = 400; // The Library panel displays at most this many rows, with the full match count.
  function addGrams(grams, text, row) {
    for (let start = 0; start < text.length; start++) {
      const end = Math.min(start + 3, text.length);
      for (let j = start + 1; j <= end; j++) {
        const gram = text.slice(start, j);
        let posting = grams.get(gram);
        if (!posting) grams.set(gram, posting = []);
        if (posting[posting.length - 1] !== row) posting.push(row);
      }
    }
  }
  function addPosition(positions, id, i) {
    const position = positions.get(id);
    if (position === undefined) positions.set(id, i);
    else if (Array.isArray(position)) position.push(i);
    else positions.set(id, [position, i]);
  }
  function prepare(defs, members) {
    if (!members?.size) members = undefined;
    const order = Uint32Array.from(defs.map((_, i) => i).sort((a, b) => natural(defs[a].name, defs[b].name)));
    const grams = new Map(), fieldGrams = {cat: new Map(), package: new Map()};
    const rows = [], columns = new Uint32Array(defs.length * FACET_KEYS.length);
    const replacements = new Map(), superseded = [];
    let mirrors = false;
    const inverse = new Uint32Array(defs.length);
    const keys = FACET_KEYS.map(() => new Map());
    const numeric = Object.fromEntries(["pins", "pads", "height", "symbol", "footprint", "model"].map(key => [key, new Float64Array(defs.length)]));
    for (const at of order) {
      const d = defs[at], r = rec(d), i = rows.length;
      const {id, rawId, name, prefix, fpName, num, has, params, hay, k, f, categories, state} = r;
      const search = {id, rawId, name, prefix, fpName, num, has, params, hay, k, f, categories, state};
      rows.push(search); inverse[at] = i;
      if (REPLACEMENTS.has(d.id)) addPosition(replacements, d.id, i);
      if (Object.hasOwn(SUPERSEDED, templateId(d))) superseded.push(i);
      if (d.mirrorOf) mirrors = true;
      numeric.pins[i] = r.num.pins; numeric.pads[i] = r.num.pads; numeric.height[i] = r.num.height;
      numeric.symbol[i] = Number(r.has.symbol); numeric.footprint[i] = Number(r.has.footprint); numeric.model[i] = Number(r.has.model);
      for (let f = 0; f < FACET_KEYS.length; f++) {
        const value = r.k[FACET_KEYS[f]], values = keys[f];
        if (!value) continue;
        if (!values.has(value)) values.set(value, values.size + 1);
        columns[at * FACET_KEYS.length + f] = values.get(value);
      }
      addGrams(grams, r.hay, i);
      const member = members?.get(d.id);
      if (member) {
        search.familyText = familyLabel(member);
        addGrams(grams, search.familyText, i);
      }
      for (const category of new Set(r.categories)) addGrams(fieldGrams.cat, category, i);
      addGrams(fieldGrams.package, r.k.package, i);
      if (r.fpName !== r.k.package) addGrams(fieldGrams.package, r.fpName, i);
    }
    const indexes = [grams, ...Object.values(fieldGrams)];
    let length = 0;
    for (const map of indexes) for (const list of map.values()) length += list.length;
    const postings = new Uint32Array(length), short = new Map();
    let offset = 0;
    for (const map of indexes) for (const [gram, list] of map) {
      postings.set(list, offset); map.set(gram, [offset, list.length]); offset += list.length;
      // A one-character query can match nearly all 36k rows. Keep the first screen in the same
      // name-prefix, name-substring and other order so returning it costs only the visible rows.
      if (map === grams && gram.length === 1 && list.length > FAST_ROWS) {
        const hits = [[], [], []];
        for (const i of list) {
          const name = rows[i].name, hit = hits[name.startsWith(gram) ? 0 : name.includes(gram) ? 1 : 2];
          if (hit.length < FAST_ROWS) hit.push(order[i]);
        }
        short.set(gram, {count: list.length, items: hits[0].concat(hits[1], hits[2]).slice(0, FAST_ROWS)});
      }
    }
    return {order, inverse, rows, grams, fieldGrams, postings, replacements, superseded, columns, keys, short, numeric, mirrors, ...(members ? {members} : {})};
  }
  function intersectShortTerms(terms, {grams, postings}) {
    const lists = [];
    for (const term of new Set(terms)) {
      if (!term.length) continue;
      const range = grams.get(term);
      if (!range) return [];
      lists.push(postings.subarray(range[0], range[0] + range[1]));
    }
    lists.sort((a, b) => a.length - b.length);
    const seed = lists[0];
    if (lists.length < 2) return seed ?? null;
    const hits = new Uint32Array(seed.length), cursors = new Uint32Array(lists.length);
    let size = 0;
    for (const row of seed) {
      let i = 1;
      for (; i < lists.length; i++) {
        const list = lists[i];
        let pos = cursors[i];
        while (pos < list.length && list[pos] < row) pos++;
        if (pos === list.length) return hits.subarray(0, size);
        cursors[i] = pos;
        if (list[pos] !== row) break;
      }
      if (i === lists.length) hits[size++] = row;
    }
    return hits.subarray(0, size);
  }
  function searchCandidates(p, {grams, fieldGrams, postings}) {
    let best = null;
    function consider(term, map) {
      if (!term.length) return true;
      const width = Math.min(term.length, 3);
      for (let i = width; i <= term.length; i++) {
        const rows = map.get(term.slice(i - width, i));
        if (!rows) return false;
        if (!best || rows[1] < best[1]) best = rows;
      }
      return true;
    }
    for (const term of p.text) if (!consider(term, grams)) return [];
    for (const [field, term] of p.hints) if (!consider(term, fieldGrams[field])) return [];
    return best ? postings.subarray(best[0], best[0] + best[1]) : null;
  }
  const NO_ORDINALS = Object.freeze([]);
  const ordinals = position => position === undefined ? NO_ORDINALS : Array.isArray(position) ? position : [position];
  const explicitPositions = new WeakMap();
  function extraFamilyMatches(terms, index, members) {
    if (!terms.length || !members?.size) return NO_ORDINALS;
    const {rows} = index;
    // Prepared folder memberships already have postings. Only a caller supplying a
    // different membership map needs a lookup for arbitrary definition IDs.
    let positions = explicitPositions.get(index);
    if (!positions) {
      positions = new Map();
      for (let i = 0; i < rows.length; i++) addPosition(positions, rows[i].rawId, i);
      explicitPositions.set(index, positions);
    }
    const extra = [];
    for (const [id, member] of members) {
      for (const i of ordinals(positions.get(id))) {
        if (!matchesText(terms, rows[i]) && matchesText(terms, rows[i], member)) extra.push(i);
      }
    }
    return extra.sort((a, b) => a - b);
  }
  function queryPrepared(defs, index, q, o = {}) {
    return searchCatalogue(preparedRows, defs, index, q, o);
  }
  function preparedRows(defs, index, q, o) {
    const members = Object.hasOwn(o, "members") ? o.members : index.members;
    // Footprint collapsing and unsorted results use file order.
    if (o.footprints || o.sort === false) {
      const res = queryRows(o.accept ? defs.filter(o.accept) : defs, q, {...o, members});
      const matching = res.items.length;
      return {...res, items: res.items.slice(0, o.limit ?? Infinity), matching};
    }
    const p = parse(q), state = o.state || {}, active = FACET_KEYS.filter(key => state[key]?.size);
    const {order, inverse, rows, columns, keys} = index;
    const limit = o.limit ?? Infinity, buckets = [[], [], []], counts = {}, accept = o.accept;
    const sameMembers = members === index.members;
    const overriddenMembers = !sameMembers && !!index.members?.size;
    const exactText = !overriddenMembers && !p.hints.length && p.text.every(term => term.length <= 3);
    const updates = o.updates;
    const skipped = new Set();
    if (!o.all) for (const i of index.superseded) {
      const d = defs[order[i]], replacement = SUPERSEDED[templateId(d)];
      if (d.mirrorOf || members?.get(d.id) || accept && !accept(d)) continue;
      const present = o.ids ? o.ids.has(replacement) :
        index.replacements.has(replacement) && (!accept || ordinals(index.replacements.get(replacement)).some(at => accept(defs[order[at]])));
      if (present && !o.keep?.(d)) skipped.add(i);
    }
    const count = o.counts !== false;
    const familyMatches = sameMembers ? NO_ORDINALS : extraFamilyMatches(p.text, index, members);
    if (!count && !accept && !active.length && !index.mirrors && !skipped.size && !updates?.size && limit <= FAST_ROWS) {
      if (!p.tests.length) {
        const first = !overriddenMembers && p.text.length === 1 ? index.short.get(p.text[0]) : null;
        if (first || !p.text.length) {
          let visible = first?.items ?? order;
          const matching = (first?.count ?? order.length) + familyMatches.length;
          if (familyMatches.length) visible = [...visible, ...familyMatches.map(i => order[i])].sort((a, b) => {
            const left = inverse[a], right = inverse[b];
            return rank(p, rows[left]) - rank(p, rows[right]) || left - right;
          });
          const items = Array.from(visible.slice(0, limit), i => defs[i]);
          return {items, counts, hidden: 0, total: matching, active: 0, matching};
        }
      } else if (!p.text.length && p.tests.length === 1 && p.column) {
        const {key, op, value} = p.column, column = index.numeric[key], items = [];
        let matching = 0;
        for (let i = 0; i < column.length; i++) if (cmp(column[i], op, value)) {
          matching++;
          if (items.length < limit) items.push(defs[order[i]]);
        }
        return {items, counts, hidden: 0, total: matching, active: 0, matching};
      }
    }
    const candidates = exactText && p.text.length > 1 ? intersectShortTerms(p.text, index) : searchCandidates(p, index);
    const width = FACET_KEYS.length, changes = new Map();
    const tally = count ? keys.map(values => {
      const size = values.size + 1 + (updates?.size || 0);
      return {hits: new Uint32Array(size), first: new Uint32Array(size).fill(0xffffffff), extra: new Map()};
    }) : null;
    let total = 0, matching = 0;
    function add(i, changed, familyMatch = false) {
      const at = order[i], indexed = rows[i];
      const d = changed || index.mirrors || accept ? defs[at] : null;
      if (d?.mirrorOf || skipped.size && skipped.has(i) || accept && !accept(d)) return;
      const r = changed ? rec(d) : indexed;
      if ((changed || !exactText) && !familyMatch) {
        const member = sameMembers ? indexed.familyText : members?.get(r.rawId);
        if (!matchesText(p.text, r, member)) return;
      }
      if (!matchesFields(p.tests, r)) return;
      total++;
      let failed = "";
      for (const k of active) if (!state[k].has(r.k[k])) { if (failed) return; failed = k; }
      if (!failed) {
        matching++;
        const bucket = buckets[rank(p, r)];
        if (bucket.length < limit) bucket.push(at);
      }
      if (!count) return;
      const offset = at * width;
      let adjusted;
      if (changed) { adjusted = new Uint32Array(width); changes.set(at, adjusted); }
      for (let f = 0; f < width; f++) {
        const key = FACET_KEYS[f];
        if (failed && failed !== key) continue;
        const col = tally[f];
        let value = columns[offset + f];
        if (changed) {
          const text = r.k[key], dictionary = keys[f];
          if (!text) continue;
          value = dictionary.get(text) || col.extra.get(text);
          if (!value) { value = dictionary.size + col.extra.size + 1; col.extra.set(text, value); }
          adjusted[f] = value;
        }
        if (value) { col.hits[value]++; if (at < col.first[value]) col.first[value] = at; }
      }
    }
    const n = candidates?.length ?? order.length;
    if (!updates?.size && !familyMatches.length) {
      if (candidates) for (const i of candidates) add(i, false);
      else for (let i = 0; i < n; i++) add(i, false);
    } else {
      // A changed row or a family-only match can lie outside the base postings.
      const extra = updates?.size ? [...new Set([...familyMatches, ...updates])].sort((a, b) => a - b) : familyMatches;
      const addExtra = i => {
        const changed = !!updates?.has(i);
        add(i, changed, !changed);
      };
      let cursor = 0;
      for (let j = 0; j < n; j++) {
        const i = candidates ? candidates[j] : j;
        while (cursor < extra.length && extra[cursor] < i) addExtra(extra[cursor++]);
        if (i === extra[cursor]) { addExtra(i); cursor++; }
        else add(i, false);
      }
      while (cursor < extra.length) addExtra(extra[cursor++]);
    }
    if (count) {
      for (const k of FACET_KEYS) counts[k] = new Map();
      // Enumerate facet labels in source order, matching the plain query's first matching label.
      if (total) for (let at = 0; at < defs.length; at++) {
        const offset = at * width, adjusted = changes.size ? changes.get(at) : null;
        for (let f = 0; f < width; f++) {
          const value = adjusted ? adjusted[f] : columns[offset + f], col = tally[f];
          if (value && col.first[value] === at) {
            const key = FACET_KEYS[f], r = adjusted ? rec(defs[at]) : rows[inverse[at]];
            counts[key].set(r.k[key], {label: r.f[key], n: col.hits[value]});
          }
        }
      }
      for (const k of active) for (const [key, label] of state[k]) if (!counts[k].has(key)) counts[k].set(key, {label, n: 0});
    }
    const items = buckets[0].concat(buckets[1], buckets[2]).slice(0, limit).map(at => defs[at]);
    return {items, counts, hidden: skipped.size, total, active: active.length, matching};
  }
  // v1: search + duplicates.
  const pick = (defs, q, o = {}) => query(defs, q, {...o, sort: false}).items;

  // ------------------------------------------------------------------ find / get (MCP, scripts)
  function pool(o = {}) {
    if (o.defs) return o.defs;
    const out = [...(o.project?.library || [])], have = new Set(out.flatMap(d => [d.id, templateId(d)]));
    let starter;
    try { starter = globalThis.WaffleStarterLibrary?.templates(); } catch { /* not loaded */ }
    for (const d of [...(starter || []), ...(globalThis.WaffleParts?.catalogue || [])]) if (!have.has(d.id)) { have.add(d.id); out.push(d); }
    return out;
  }
  function summary(d) {
    const r = rec(d);
    return {id: d.id, name: d.name, category: r.cat, group: r.group, prefix: d.prefix || "", ...r.f, state: r.state, footprint: d.footprint?.name || "",
      symbol: !!d.symbol, source: (typeof d.source === "string" ? d.source : d.source?.kind) || (/^std-/.test(templateId(d)) ? "atrium-builtin" : "project"), description: d.description || "",
      ...(SUPERSEDED[templateId(d)] ? {supersededBy: SUPERSEDED[templateId(d)]} : {})};
  }
  // find("10k 0603"), find("starter-r-0603"), find("cat:diode mount:smd"). Ids are stable; an exact id
  // (hidden duplicates included) comes back alone.
  function find(q, o = {}) {
    const defs = pool(o), id = String(q ?? "").trim(), exact = defs.find(d => d.id === id);
    if (exact) return [summary(exact)];
    const members = o.project ? globalThis.WaffleComponentFamilies?.memberships(o.project) : null;
    return query(defs, q, {all: !!o.all, members}).items.slice(0, Math.max(1, o.limit ?? 25)).map(summary);
  }
  const get = (id, o = {}) => pool(o).find(d => d.id === id || d.catalogueId === id) || null;

  // ------------------------------------------------------------------ UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const uiEmpty = text => globalThis.WaffleUIKit ? WaffleUIKit.empty({text}) : el("p", text, "ui-empty");
  const uiNotice = (tone, text) => {
    if (globalThis.WaffleUIKit) return WaffleUIKit.notice({tone, text});
    const n = el("p", text, "ui-notice"); if (tone) n.dataset.tone = tone; return n;
  };
  const states = new Map();
  function stateOf(key) {
    let s = states.get(key);
    if (!s) { s = {facets: {}, more: new Set(), selected: null}; states.set(key, s); }
    return s;
  }
  const clearFacets = key => { const s = stateOf(key); for (const k in s.facets) s.facets[k].clear(); };
  const GROUP_ORDER = [...GROUPS.map(x => x[0]), "Other"];
  const rankCat = c => { const i = LEAVES.indexOf(c); return i < 0 ? 1e3 : i; };
  const categoryOrder = (a, b) => rankCat(a) - rankCat(b) || natural(a, b);
  function groupByCategory(defs) {
    const byGroup = new Map();
    for (const d of defs) {
      const r = rec(d);
      let m = byGroup.get(r.group);
      if (!m) byGroup.set(r.group, m = new Map());
      let list = m.get(r.cat);
      if (!list) m.set(r.cat, list = []);
      list.push(d);
    }
    return [...byGroup.keys()].sort((a, b) => GROUP_ORDER.indexOf(a) - GROUP_ORDER.indexOf(b)).map(g => {
      const cats = [...byGroup.get(g)].sort((a, b) => categoryOrder(a[0], b[0]));
      return [g, cats, cats.reduce((n, c) => n + c[1].length, 0)];
    });
  }
  function familyPackageRows(family, part) {
    const labels = new Map();
    for (const v of part.options) labels.set(v.packageName, (labels.get(v.packageName) || 0) + 1);
    return part.options.map(v => {
      const label = v.packageName || (v.def.symbol ? "Symbol only" : "Footprint");
      const exactName = v.def.name === part.name ? "" : v.def.name;
      const description = labels.get(v.packageName) > 1 ? [exactName, sourced(v.def), v.id].filter(Boolean).join(" · ") : exactName;
      return {def: v.def, variant: {label, description, context: family.name + ", " + part.name}};
    });
  }
  // Both canvases read their laid-out sizes. A newer selection or a closed
  // surface can discard the entire pending frame before either drawing starts.
  const previewFrames = new WeakMap();
  function cancelPreview(host) {
    const frame = previewFrames.get(host);
    if (frame === undefined) return false;
    cancelAnimationFrame(frame); previewFrames.delete(host);
    return true;
  }
  const sourced = def => param(def, /^(lcsc ?#?|lcsc part|mpn|manufacturer part number|supplier part number|jlc ?#?)$/i);
  // Symbol and footprint side by side (live renders through WaffleCanvas.preview), then the
  // parameters. o.params === false shows the pictures only (the Library panel has its own list). o.rows (the Component
  // library) draws them as the library does: each picture in its well under an overlay label, the parameters as
  // property rows.
  function preview(host, def, o = {}) {
    cancelPreview(host);
    const box = el("div", null, "cat-pv"); box.dataset.def = def?.id || "";
    if (!def) {
      box.append(uiEmpty(o.choosePackage ? "Choose a package." : "Choose a component to preview."));
      host.append(box); return box;
    }
    const r = rec(def);
    if (o.title !== false) {
      const t = el("div", null, "cat-pv-title");
      const location = o.member ? o.member.name + " › " + o.member.part : r.group === r.cat ? r.cat : r.group + " › " + r.cat;
      t.append(el("strong", def.name));
      if (def.description) t.append(el("small", def.description));
      if (o.member || !def.description) t.append(el("small", location));
      if (o.onPlace) {
        const head = el("div", null, "cat-pv-head"), place = el("button", "Place", "cat-place ui-button"); place.dataset.variant = "primary";
        const obsolete = r.state === "obsolete";
        place.type = "button"; place.disabled = obsolete; place.onclick = () => o.onPlace(def);
        if (obsolete) place.title = "Obsolete components cannot be placed.";
        else globalThis.WaffleNavCommon?.shortcutTitle(place, "Place " + def.name, "Enter", " from the selected row");
        head.append(t, place); box.append(head);
      } else box.append(t);
    }
    if (r.state === "obsolete" || r.state === "deprecated") {
      box.append(uiNotice(r.state === "obsolete" ? "danger" : "warning",
        r.state === "obsolete" ? "Obsolete: this component cannot be placed. Choose a replacement or change its lifecycle state." : "Deprecated: prefer a newer replacement for new designs."));
    }
    const pics = el("div", null, "cat-pv-pics"), drawings = [];
    for (const [kind, label] of [["schematic", "Symbol"], ["pcb", "Footprint"]]) {
      const c = el("canvas"), g = kind === "pcb" ? def.footprint : def.symbol;
      const caption = g ? (kind === "pcb" ? (o.rows ? label : def.footprint.name || label) : label + (def.symbol.parts > 1 ? " · " + def.symbol.parts + " gates" : "")) : "No " + label.toLowerCase();
      const fig = el("figure"), well = o.rows ? el("div", null, "ui-cad-well") : fig;
      if (o.rows && kind === "schematic") well.dataset.face = "paper";
      c.dataset.kind = kind;
      well.append(c);
      if (o.rows) fig.append(well);
      fig.append(el("figcaption", caption));
      if (g) {
        c.setAttribute("role", "img"); c.setAttribute("aria-label", label + " of " + def.name); drawings.push([c, kind]);
      } else {
        c.setAttribute("aria-hidden", "true"); fig.classList.add("empty");
      }
      pics.append(fig);
    }
    box.append(pics);
    const pins = def.symbol?.pins;
    if (o.pins && pins?.length) {
      const disclosure = el("details", null, "cat-pv-pins"), gated = def.symbol.parts > 1;
      // In the Component library the disclosure is the library's: its chevron and a count.
      const summary = el("summary", o.rows ? "Pins" : "Pins (" + pins.length + ")", o.rows ? "ui-disclosure-marker" : null);
      if (o.rows) summary.append(" ", WaffleUIKit.count(pins.length));
      WaffleUI.labelBy(summary, disclosure);
      disclosure.append(summary);
      disclosure.addEventListener("toggle", () => {
        if (!disclosure.open || disclosure.children.length > 1) return;
        const table = el("table", null, "ui-table"), head = table.createTHead().insertRow(), body = table.createTBody();
        table.setAttribute("aria-label", "Symbol pins");
        for (const column of gated ? ["Number", "Name", "Gate"] : ["Number", "Name"]) {
          const header = el("th", column); header.scope = "col"; head.append(header);
        }
        for (const pin of pins) {
          const row = body.insertRow();
          row.insertCell().textContent = pin.number ?? "—";
          row.insertCell().textContent = pin.name || "—";
          if (gated) row.insertCell().textContent = pin.part > 0 ? pin.part : "All";
        }
        disclosure.append(table);
      });
      box.append(disclosure);
    }
    if (o.params !== false) {
      const facts = [], add = (k, v) => { if (v !== "" && v != null) facts.push([k, String(v)]); };
      const f = r.f, seen = new Set(["value", "tolerance", "voltage", "package", "case", "lcsc #"]);
      if (o.rows) add("State", lifeLabel(r.state));
      if (!o.rows || f.value !== def.name) add("Value", f.value);
      add("Package", f.package); add("Mounting", f.mounting); if (!o.rows || !pins?.length) add("Pins", f.pins); add("Tolerance", f.tolerance); add("Voltage", f.voltage);
      for (const [k, v] of Object.entries(def.parameters || {})) if (!seen.has(fold(k)) && typeof v !== "object" && String(v).trim()) add(k, v);
      if (o.rows) {
        const rows = el("div", null, "cat-pv-rows");
        // A package name breaks only after its "_" separators.
        const wrapped = v => { const n = el("span", null, "ui-prop-value ui-selectable"); v.split("_").forEach((part, i) => n.append(...(i ? ["_", el("wbr")] : []), part)); return n; };
        rows.append(...[...facts, ["Library id", def.id]].map(([k, v]) => WaffleUIKit.propRow(k, k === "Package" ? wrapped(v) : v)));
        box.append(rows);
      } else {
        const dl = el("dl", null, "cat-pv-params");
        for (const [k, v] of facts) dl.append(el("dt", k), el("dd", v));
        dl.append(el("dt", "Library id"), el("dd", def.id, "cat-id"));
        box.append(dl);
      }
      const s = sourced(def);
      box.append(uiNotice(s ? "success" : "warning", s ? "Supplier part: " + s : "Generic part: needs sourcing before ordering (BOM › Optimise › Suppliers)."));
      if (o.title === false && def.description) box.append(el("p", def.description, "cat-pv-desc"));
    }
    host.append(box);
    if (drawings.length) previewFrames.set(host, requestAnimationFrame(() => {
      previewFrames.delete(host);
      if (!box.isConnected || document.visibilityState === "hidden" || globalThis.WaffleKernelHost?.get?.("power")?.visible?.() === false ||
          box.closest("[hidden], .dock-inactive, dialog:not([open])") || box.checkVisibility?.() === false) return;
      for (const [canvas, kind] of drawings) try { (o.draw || globalThis.WaffleCanvas?.preview)?.(canvas, def, kind); } catch {}
    }));
    return box;
  }
  return Object.freeze({fold, compact, natural, GROUPS, LEAVES, FACETS, SUPERSEDED, category, groupOf, groupFor, hidden, uniqueFootprints, fpKey,
    packageOf, facets, pinCount, mounting, matches, parse, query, prepare, queryPrepared, pick, find, get, summary, record: rec, built: () => built,
    categoryOrder, groupByCategory, familyPackageRows, sourced, preview, cancelPreview, clearFacets, state: stateOf});
})();
