"use strict";
// Fab Capability Presets (Design › Apply fab profile…).
//
// A preset is one board house's offer as data: design rules, the layer stack (with the house's
// own impedance stack-up and calculator inputs), board limits, DFM limits and the files the house
// wants (Gerber/drill naming, BOM and pick-and-place layouts, the release package). Vendors are data
// files, app/fab-presets/<vendor>.json, with a generated loader <vendor>.js that the app loads lazily
// (no fetch from file://) and headless runners require directly. Adding a fab is adding a file and
// one line in VENDORS below.
//
// Every value in a data file is either plain or {v, src, q?} (src names an entry of `sources`, which
// carries the URL and the date it was read) or {v, unverified:true, note} (a conservative default the
// source pages did not confirm). The UI shows both. A preset read later than the rest of its file has its own
// dataVersion, retrieved and sources, so that adding it does not mark boards on the older presets as out of date.
//
// A stackup with main.flex is a flexible circuit: the board's main stack becomes flex and the preset adds the
// flex rules. Bend lines, stiffeners and a single region stay; a board with several regions or substacks keeps
// its own stack.
//
//   WaffleFabPresets.define(data)              register a vendor file (the loaders call this)
//   WaffleFabPresets.load(vendor) -> Promise    lazy-load a vendor file in the app
//   WaffleFabPresets.list() / get(id)           resolved presets (extends applied)
//   WaffleFabPresets.plan(project, doc, id, {defs, unit})   what applying would change (nothing is changed)
//   WaffleFabPresets.apply(project, doc, id, {defs})  apply inside the caller's undoable edit; idempotent
//   WaffleFabPresets.update(doc)               the recorded preset against the current data (diff)
//   WaffleFabPresets.limits(doc | id)          numeric DFM limits for WaffleDFM
//   WaffleFabPresets.nearest(doc, layers, vendor)     the preset to check a board against when it records none
//   WaffleFabPresets.outputLayout(vendor)      the order-upload layout output-jobs.js reads
//   WaffleFabPresets.headless(op, args, env)   MCP: list_fab_presets, apply_fab_preset
//
// The project records the preset on the board: doc.fabPreset = {format, version, vendor, id, name,
// dataVersion, hash}. It is an optional field (older Waffle keeps it untouched) and has no dates, so
// applying twice writes the same bytes. WaffleCompat.stores lists it as "fab-preset".
globalThis.WaffleFabPresets = (() => {
  const FORMAT = "atrium-fab-preset", VERSION = 1, MIL = .0254, DASH = " – ";
  const VENDORS = Object.freeze([{vendor: "JLCPCB", global: "WaffleFabPresetsJLCPCB", script: "packages/fab-outputs/presets/jlcpcb.js"}]);
  const plain = o => o !== null && typeof o === "object" && !Array.isArray(o);
  const val = x => plain(x) && "v" in x ? x.v : x;
  const round = v => Math.round(v * 1e6) / 1e6 + 0;
  const clone = o => JSON.parse(JSON.stringify(o));
  const data = new Map();
  const fail = m => { throw Object.assign(Error(m), {quiet:true}); }; // a refusal: the caller shows the reason

  // ---------------------------------------------------------------- data files
  function readData(raw) {
    if (!plain(raw) || raw.format !== FORMAT) fail("Not a fab preset file (format " + FORMAT + ").");
    if (!Number.isInteger(raw.version) || raw.version < 1) fail("The fab preset file has no version.");
    if (raw.version > VERSION) fail("This fab preset file was made by a newer Waffle (version " + raw.version + "). Update Waffle to use it.");
    if (typeof raw.vendor !== "string" || !raw.vendor || !Array.isArray(raw.presets) || !raw.presets.length) fail("A fab preset file needs a vendor and presets.");
    const ids = new Set();
    for (const p of raw.presets) {
      if (!plain(p) || typeof p.id !== "string" || !/^[\w.-]{1,80}$/.test(p.id) || ids.has(p.id)) fail("Each preset needs a unique id.");
      ids.add(p.id);
      if (p.extends && !raw.presets.some(q => q.id === p.extends)) fail(p.id + " extends an unknown preset.");
    }
    return raw;
  }
  function define(raw) {
    const d = readData(raw);
    data.set(d.vendor, Object.freeze(d));
    return d;
  }
  function load(vendor) {
    const v = VENDORS.find(x => x.vendor === vendor);
    if (!v) return Promise.reject(Error("Unknown fab " + vendor + "."));
    if (data.has(vendor)) return Promise.resolve(data.get(vendor));
    const L = globalThis.WaffleLazy;
    if (!L) return Promise.reject(Error("The " + vendor + " presets are not loaded."));
    if (!L.modules?.().includes(v.global)) L.register(v.global, {scripts: [v.script], deps: ["WaffleFabPresets"]});
    return L.need(v.global).then(() => data.get(vendor));
  }
  const loadAll = () => Promise.all(VENDORS.map(v => load(v.vendor)));
  const vendors = () => VENDORS.map(v => v.vendor);

  // ---------------------------------------------------------------- resolving
  function merge(a, b) {
    if (!plain(a) || !plain(b) || "v" in b) return clone(b);
    const out = clone(a);
    for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : clone(v);
    return out;
  }
  function stackFrom(parent, child) {
    if (!child) return parent ? clone(parent) : null;
    if (child.layers) return clone(child);
    const st = clone(parent);
    if (child.name) st.name = child.name;
    if (child.core != null) for (const l of st.layers) if (l.type === "Dielectric") l.thickness = child.core;
    for (const [name, patch] of Object.entries(child.replace || {})) for (const l of st.layers) if (l.name === name) Object.assign(l, patch);
    for (const [i, patch] of Object.entries(child.replaceAt || {})) if (st.layers[+i]) Object.assign(st.layers[+i], patch);
    if (child.sourceNotes) st.sourceNotes = [...child.sourceNotes, ...(st.sourceNotes || []).filter(n => !child.sourceNotes.some(c => c.key === n.key))];
    return st;
  }
  const cache = new Map();
  function resolveIn(d, id, depth = 0) {
    const raw = d.presets.find(p => p.id === id);
    if (!raw || depth > 8) return null;
    let p;
    if (raw.extends) {
      const base = resolveIn(d, raw.extends, depth + 1);
      const {extends: _, stackup, ...rest} = raw;
      p = merge(base, rest);
      p.stackup = stackFrom(base.stackup, stackup);
      p.base = base.base || base.id;
      delete p.impedanceChecks;
      if (!raw.impedanceChecks && base.impedanceChecks && !stackup) p.impedanceChecks = clone(base.impedanceChecks);
    } else {
      p = clone(raw);
      p.limits = merge(d.common?.limits || {}, raw.limits || {});
      p.board = merge(d.common?.board || {}, raw.board || {});
      p.capabilities = clone(d.common?.capabilities || {});
      p.outputs = clone(d.outputs?.[raw.outputs] || {});
    }
    return p;
  }
  function get(id) {
    if (plain(id) && id.id) id = id.id;
    for (const d of data.values()) {
      if (!d.presets.some(p => p.id === id)) continue;
      const key = d.vendor + "|" + d.dataVersion + "|" + id;
      if (!cache.has(key)) {
        const p = resolveIn(d, id);
        p.vendor = d.vendor; p.dataVersion ??= d.dataVersion; p.retrieved ??= d.retrieved; p.notice = d.notice;
        p.sources = clone({...d.sources, ...p.sources});
        p.hash = hash(JSON.stringify(canon(p)));
        cache.set(key, Object.freeze(p));
      }
      return cache.get(key);
    }
    return null;
  }
  const list = () => [...data.values()].flatMap(d => d.presets.map(p => get(p.id)));
  const flexible = p => !!p.stackup?.main?.flex;
  // The preset nearest a board's copper count, flexible for a flexible board where there is one. Variants are left out.
  function nearest(doc, layers, vendor) {
    const all = list().filter(p => !p.variant && (!vendor || p.vendor === vendor)), flex = !!doc?.stackup?.main?.flex;
    const same = all.filter(p => flexible(p) === flex);
    return (same.length ? same : all).sort((a, b) => Math.abs(a.layers - layers) - Math.abs(b.layers - layers))[0] || null;
  }
  function canon(v) {
    if (Array.isArray(v)) return v.map(canon);
    if (!plain(v)) return v;
    const o = {};
    for (const k of Object.keys(v).sort()) if (k !== "hash") o[k] = canon(v[k]);
    return o;
  }
  function hash(s) {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619); h2 = Math.imul(h2 ^ c, 2246822519); }
    return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"));
  }
  // Values that the sources did not confirm: [{key, value, note}].
  function unverified(p) {
    p = typeof p === "string" ? get(p) : p;
    const out = [];
    const walk = (o, path) => {
      if (Array.isArray(o)) { o.forEach((x, i) => walk(x, path + "[" + i + "]")); return; }
      if (!plain(o)) return;
      if (o.unverified) out.push({key: path, value: "v" in o ? o.v : null, note: o.note || ""});
      for (const [k, v] of Object.entries(o)) if (k !== "sources") walk(v, path ? path + "." + k : k);
    };
    walk(p, "");
    return out;
  }
  // The source of one value: {url, title, retrieved, quote, note} or {unverified, note}.
  function sourceOf(p, x) {
    if (!plain(x)) return null;
    if (x.unverified) return {unverified: true, note: x.note || ""};
    const s = x.src && p.sources?.[x.src];
    return s ? {url: s.url, title: s.title, retrieved: s.retrieved, quote: x.q || "", note: x.note || ""} : null;
  }
  // Numeric DFM limits of a preset (or of the preset recorded on a board).
  function limits(ref) {
    const p = typeof ref === "string" ? get(ref) : ref?.fabPreset ? get(ref.fabPreset.id) : ref?.limits ? ref : null;
    if (!p) return null;
    const L = {};
    for (const [k, x] of Object.entries(p.limits)) L[k] = val(x);
    L.layers = p.layers;
    L.thickness = val(p.build?.thickness); L.material = val(p.build?.material);
    L.minSize = val(p.board?.minSize); L.maxSize = val(p.board?.maxSize);
    for (const [k, x] of Object.entries(p.capabilities || {})) L[k] = val(x);
    L.preset = p.id; L.name = p.name; L.vendor = p.vendor;
    return L;
  }

  // ---------------------------------------------------------------- stack-up
  const ST = () => globalThis.WaffleStackup || fail("The layer stack module is not loaded.");
  // Layers ready for WaffleStackup.plan, with impedance profiles (calculator etch per layer).
  function stackLayers(p) {
    return p.stackup.layers.map(l => { const o = {...l}; delete o.key; return o; });
  }
  function profilesFor(p, layers) {
    const imp = p.impedance;
    if (!imp?.profiles?.length) return [];
    const cuIdx = layers.map((l, i) => ST().isCopper(l) ? i : -1).filter(i => i >= 0), n = cuIdx.length;
    const keys = cuIdx.map((_, i) => ST().keyAt(i, n));
    const planes = cuIdx.map((i, k) => layers[i].type === "Plane" ? k : -1).filter(k => k >= 0);
    const undercut = val(imp.etchMil) * MIL / 2, tol = val(p.limits.impedanceTolerance) ?? 10;
    const rows = {};
    cuIdx.forEach((i, k) => {
      if (layers[i].type === "Plane") return;
      const up = [...planes].reverse().find(q => q < k), down = planes.find(q => q > k);
      const reference = [up != null ? keys[up] : null, down != null ? keys[down] : null];
      if (reference[0] == null && reference[1] == null) return;
      rows[keys[k]] = {enabled: true, reference, etch: round(layers[i].thickness / undercut)};
    });
    return imp.profiles.map(pr => ({id: pr.id, name: pr.name, type: pr.type, target: pr.target, tolerance: tol,
      layers: Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, {...r, ...(pr.gap ? {gap: pr.gap} : {})}]))}));
  }
  const STACK_KEYS = ["type", "name", "material", "thickness", "dielectric", "dk", "df"];
  function stackPlan(project, doc, defs, p, unit) {
    const layerText = l => l.name + " · " + l.type + (l.dielectric ? " (" + l.dielectric + ")" : "") + " · " + Waffle.units.format(l.thickness, unit, Waffle.units.normal(unit) === "mm" ? 6 : 3) + (l.dk ? " · Dk " + l.dk : "");
    const S = ST(), before = S.get(doc, defs), oldKeys = S.copperLayers(doc, defs);
    if (before.substacks?.length || before.regions?.length > 1)
      return {ok: false, skipped: true, problems: [flexible(p)
        ? "The board has rigid-flex substacks or regions. This preset is one flexible stack, not a rigid-flex build, so it leaves the board's layer stack alone."
        : "The board has rigid-flex substacks or regions: the preset leaves its layer stack alone. Apply the stack-up in the Layer stack manager."], changes: []};
    const layers = stackLayers(p), cu = layers.filter(S.isCopper);
    cu.forEach((l, i) => { const was = i === 0 ? "Top" : i === cu.length - 1 ? "Bottom" : S.keyAt(i, cu.length); if (oldKeys.includes(was)) l.source = was; });
    const presetProfiles = profilesFor(p, layers), ours = new Set(presetProfiles.map(x => x.id));
    const keep = oldKeys.length === cu.length ? (before.impedanceProfiles || []).filter(x => !ours.has(x.id)) : [];
    // Bend lines, stiffeners, a region and custom materials name no copper layer: they stay as they are.
    const flex = flexible(p), turned = flex === !!before.main?.flex ? null : flex ? "flexible" : "rigid";
    // A name of the user's own stays with the stack; one a preset gave goes with it.
    const name = list().some(x => x.stackup?.main?.name === before.main?.name) ? p.stackup.main?.name : before.main?.name || p.stackup.main?.name;
    const extras = {...before, main: turned ? {name, flex} : before.main, impedanceProfiles: [...keep, ...presetProfiles]};
    const result = S.plan(doc, defs, layers, {project, drillPairs: [], extras});
    if (!result.ok) return {ok: false, problems: result.problems, changes: []};
    const next = result.stackup;
    next.source = "preset:" + p.id;
    const a = before.layers, b = next.layers, changes = [];
    if (turned) changes.push({kind: "changed", from: "Board · " + (flex ? "Rigid" : "Flexible"), text: "Board · " + (flex ? "Flexible" : "Rigid")});
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i], y = b[i];
      if (!x) changes.push({kind: "added", text: layerText(y)});
      else if (!y) changes.push({kind: "removed", text: layerText(x)});
      else if (STACK_KEYS.some(k => (x[k] ?? null) !== (y[k] ?? null))) changes.push({kind: "changed", from: layerText(x), text: layerText(y)});
    }
    const was = JSON.stringify(canon(stripDerived(doc.stackup || null))), now = JSON.stringify(canon(stripDerived(next)));
    if (was !== now && !changes.length) changes.push({kind: "changed", text: "Impedance profiles and stack-up settings"});
    return {ok: true, problems: [], changes, same: was === now, turned, result, layers: S.copperLayers({...doc, stackup: next}, defs).length,
      thickness: round(next.layers.reduce((s, l) => s + (l.thickness || 0), 0))};
  }
  function stripDerived(st) { if (!st) return null; const c = clone(st); delete c.derived; return c; }

  // ---------------------------------------------------------------- rules
  const R = () => globalThis.WaffleRules || fail("Design rules are unavailable in this build.");
  function ruleRecords(p) {
    const L = limits(p), short = p.vendor, Rs = R();
    const scopes = globalThis.WaffleDesignQueryRecord;
    const base = (key, type, label, props, scope = scopes.selector("all")) => {
      const presetKey = "fp-" + p.id + "-" + key;
      return {id: presetKey, presetKey, type, name: (short + DASH + label).slice(0, 128),
        comment: "From fab preset " + p.name + " (" + p.dataVersion + ").", enabled: true, priority: 1, scope, ...(Rs.types[type].two ? {scope2: scopes.selector("all")} : {}), ...props};
    };
    const out = [
      base("clearance", "clearance", "Clearance", {gap: L.space}),
      base("width", "width", "Width", {min: L.track, preferred: round(Math.max(L.track, .25)), max: null}),
      base("vias", "viaStyle", "Routing Vias", {diameterMin: L.viaDiameter, diameterPreferred: round(Math.max(L.viaDiameter, L.viaDiameterPreferred)), diameterMax: null,
        holeMin: L.viaDrill, holePreferred: round(Math.max(L.viaDrill, L.viaDrillPreferred)), holeMax: null}),
      base("holes", "holeSize", "Hole Size", {min: L.minHole, max: L.maxHole}),
      base("ring", "annularRing", "Annular Ring (vias)", {min: L.viaRing}),
      base("h2h", "holeToHole", "Hole To Hole", {gap: L.holeToHoleVia}),
      base("edge", "boardOutlineClearance", "Board Outline Clearance", {gap: L.edgeClearance}),
      base("mask", "solderMask", "Solder Mask Expansion", {expansion: L.maskExpansion}),
      base("silk", "silkToMask", "Silk To Mask", {gap: L.silkToPad})
    ];
    if (flexible(p)) {
      const [static1, static2, staticMulti] = L.bendStatic, [dynamic1, dynamic2, dynamicMulti] = L.bendDynamic;
      out.push(base("flexvias", "flexVias", "Flex Via Keepout", {allowInFlex: true, bendKeepout: L.viaToBend}),
        base("bend", "bendRadius", "Minimum Bend Radius", {static1, static2, staticMulti, dynamic1, dynamic2, dynamicMulti}),
        base("bendparts", "bendKeepout", "Bend Zone Components", {keepout: L.partToBend, padKeepout: L.padToBend}),
        base("stiffeners", "stiffener", "Stiffener Placement", {padMargin: L.stiffenerBeyondPad}),
        base("coverlay", "flexBuild", "Flex Construction", {coverlayExpansion: L.maskExpansion, minWeb: L.maskWeb, stiffenerGap: L.stiffenerToBend}));
    }
    // Plated component holes have their own (larger) ring: a query-scoped rule ahead of the via ring.
    out.splice(5, 0, {...base("pthring", "annularRing", "Annular Ring (PTH)", {min: L.pthRing}, scopes.create("pad")), priority: 0});
    return out;
  }
  const boardWide = r => globalThis.WaffleDesignQueryRecord.isAll(r.scope) && (!r.scope2 || globalThis.WaffleDesignQueryRecord.isAll(r.scope2));
  // Rules in a rule set other than Default (rules.js, format 1.3) belong to that set: a preset never replaces them.
  const otherSet = r => typeof r.set === "string" && r.set.toLowerCase() !== "default";
  function rulesPlan(project, doc, p, unit) {
    const rules = R(), key = rules.presetRuleKey;
    const current = rules.migrate(rules.stored(doc, project)), records = ruleRecords(p), own = new Set(records.map(r => r.type));
    // A type only the last preset covered (the flex rules) goes back to Waffle's default rule.
    const left = new Set(current.list.filter(r => key(r)?.startsWith("fp-") && !otherSet(r) && !own.has(r.type)).map(r => r.type));
    if (left.size) records.push(...rules.create().list.filter(r => left.has(r.type)));
    const covered = new Set(records.map(r => r.type));
    const kept = [], replaced = [];
    const sig = r => r.type + "|" + JSON.stringify(r.scope) + "|" + JSON.stringify(r.scope2 || null);
    for (const r of current.list) {
      const presetKey = key(r);
      const generated = presetKey?.startsWith("fp-") || presetKey?.startsWith("fab-");
      (covered.has(r.type) && !otherSet(r) && (generated || boardWide(r)) ? replaced : kept).push(r);
    }
    const priorRules = replaced.filter(r => key(r)?.startsWith("fp-"));
    const priorKeys = new Map(priorRules.map(r => [key(r), r]));
    const incoming = new Set(records.map(r => r.presetKey));
    const priorSlots = new Map(priorRules.filter(r => !incoming.has(key(r))).map(r => [sig(r), r]));
    const names = new Set(kept.map(r => r.name.toLowerCase())), ids = new Set(kept.map(r => r.id)), added = new Set();
    const list = [...kept];
    for (const r of records) {
      let name = r.name, n = 2;
      while (names.has(name.toLowerCase())) name = r.name + " " + n++;
      names.add(name.toLowerCase());
      const exact = priorKeys.get(r.presetKey);
      const previous = !r.presetKey ? null : exact?.type === r.type ? exact : priorSlots.get(sig(r));
      let id = previous?.id ?? r.id;
      while (ids.has(id)) id = r.id + "-" + n++;
      ids.add(id);
      added.add(id);
      list.push({...r, id, presetKey: previous && key(previous) === r.presetKey ? previous.presetKey : r.presetKey, name});
    }
    const next = rules.validate(rules.normalize({...current, list}));
    // Diff by rule type and scope: added, changed (with the fields), removed, unchanged.
    const FIELDS = r => R().types[r.type].fields.map(f => f.key);
    // Each replaced rule is listed: the first of a type and scope as the one changed, any others as removed.
    const was = new Map(), rows = [], removedToo = [];
    for (const r of replaced) { if (was.has(sig(r))) removedToo.push(r); else was.set(sig(r), r); }
    for (const r of next.list.filter(r => added.has(r.id))) {
      const old = was.get(sig(r));
      was.delete(sig(r));
      if (!old) { rows.push({kind: "added", type: r.type, name: r.name, text: rules.describe(r, unit)}); continue; }
      const diff = FIELDS(r).filter(k => JSON.stringify(old[k] ?? null) !== JSON.stringify(r[k] ?? null)).map(k => ({field: k, from: old[k] ?? null, to: r[k] ?? null}));
      rows.push({kind: diff.length || old.name !== r.name ? "changed" : "unchanged", type: r.type, name: r.name, from: old.name, diff, text: rules.describe(r, unit)});
    }
    for (const r of [...was.values(), ...removedToo]) rows.push({kind: "removed", type: r.type, name: r.name, text: rules.describe(r, unit)});
    const same = JSON.stringify(canon(current)) === JSON.stringify(canon(next));
    return {rules: next, rows, same, kept: kept.length};
  }

  // ---------------------------------------------------------------- plan and apply
  function recordOf(p) {
    return {format: FORMAT, version: VERSION, vendor: p.vendor, id: p.id, name: p.name, dataVersion: p.dataVersion, hash: p.hash};
  }
  // Sizes as "100 × 80 mm".
  const sizeText = (v, unit) => Waffle.units.sentence([v].flat().flatMap((mm, i, all) => i < all.length - 1 ? [Waffle.units.length(mm, undefined, "#"), " × "] : [mm]), unit);
  function boardChecks(doc, p, stack, unit) {
    const out = [], L = limits(p), ol = Array.isArray(doc?.outline) ? doc.outline : [];
    if (ol.length >= 3) {
      const xs = ol.map(q => q[0]), ys = ol.map(q => q[1]), w = round(Math.max(...xs) - Math.min(...xs)), h = round(Math.max(...ys) - Math.min(...ys));
      const [a, b] = [Math.max(w, h), Math.min(w, h)];
      if (L.maxSize && (a > Math.max(...L.maxSize) || b > Math.min(...L.maxSize))) out.push({level: "error", text: "The board (" + sizeText([w, h], unit) + ") is larger than " + sizeText(L.maxSize, unit) + "."});
      if (L.minSize && (a < Math.max(...L.minSize) || b < Math.min(...L.minSize))) out.push({level: "warning", text: "The board (" + sizeText([w, h], unit) + ") is smaller than " + sizeText(L.minSize, unit) + "."});
    } else out.push({level: "info", text: "The board has no outline yet: size limits are " + sizeText(L.minSize || [], unit) + " to " + sizeText(L.maxSize || [], unit) + "."});
    if (stack?.turned === "rigid") {
      const st = ST().get(doc), n = st.bends?.length || 0;
      out.push({level: "warning", text: "This preset turns the flexible board rigid." + (n ? " Its " + (n === 1 ? "bend line stays" : n + " bend lines stay") + ", but a rigid board cannot bend." : "")});
    }
    return out;
  }
  // Profile and preset previews are local to the project and board they read.
  // Keep that identity out of the serializable report.
  const plans = new WeakMap();
  function bindPlan(project, doc, result, unit) {
    if (!project || Waffle.findDocument(project, doc, "pcb") !== doc) fail("Choose a board layout in this project.");
    plans.set(result, {project, doc, unit, id:doc.id, rules:R().stored(doc, project),
      stack:result.stack && ST().revision(doc), record:doc.fabPreset});
    return result;
  }
  function checkPlan(project, doc, result) {
    const owner = plans.get(result);
    if (!owner || owner.doc !== doc || owner.id !== doc.id || !project || Waffle.findDocument(project, doc, "pcb") !== doc ||
        owner.project !== project || owner.rules !== R().stored(doc, project) ||
        result.stack && owner.stack !== ST().revision(doc) || owner.record !== doc.fabPreset)
      fail("This fab plan no longer matches the board. Preview the changes again.");
  }
  const definitions = project => new Map((project?.library || []).map(d => [d.id, d]));
  function plan(project, doc, id, o = {}) {
    const p = typeof id === "string" ? get(id) : id;
    if (!p) fail("Unknown fab preset " + id + ".");
    if (!project || doc?.kind !== "pcb") fail("Choose a board layout in this project.");
    const defs = o.defs || definitions(project);
    const rules = rulesPlan(project, doc, p, o.unit), stack = o.stackup === false ? null : stackPlan(project, doc, defs, p, o.unit);
    const record = recordOf(p), recordSame = JSON.stringify(doc.fabPreset || null) === JSON.stringify(record);
    const noop = rules.same && (!stack || !stack.ok || stack.same) && recordSame;
    return bindPlan(project, doc, {preset: p, record, recordSame, rules, stack, board: boardChecks(doc, p, stack, o.unit), unverified: unverified(p), noop,
      summary: summaryOf(rules, stack, recordSame)}, o.unit);
  }
  // noun: what the dialog calls a preset ("profile"); headless results keep "preset".
  function summaryOf(rules, stack, recordSame, noun = "preset") {
    const n = k => rules.rows.filter(r => r.kind === k).length, bits = [];
    if (n("added")) bits.push(n("added") + " rule" + (n("added") === 1 ? "" : "s") + " added");
    if (n("changed")) bits.push(n("changed") + " changed");
    if (n("removed")) bits.push(n("removed") + " removed");
    if (stack?.ok && !stack.same) bits.push("layer stack: " + stack.changes.length + " change" + (stack.changes.length === 1 ? "" : "s"));
    if (stack?.turned) bits.push("the board becomes " + stack.turned);
    if (stack && !stack.ok) bits.push("layer stack not changed");
    if (!recordSame) bits.push(noun + " recorded on the board");
    return bits.join(", ") || "Nothing to change: the board already uses this " + noun + ".";
  }
  // Applies a plan (or a preset id) to the board. Call inside one undoable edit.
  // o.touched (optional): a list that receives what the call changed, as the undo journal's hints: the rules
  // (what a rule edit writes), the board's fields and what a changed layer stack renamed (WaffleStackup.apply).
  function apply(project, doc, ref, o = {}) {
    // A library map passed for a preview may be stale or belong to another project.
    const defs = definitions(project);
    let pl = ref?.preset && ref.rules ? ref : plan(project, doc, ref, {defs, stackup:o.stackup});
    if (pl === ref) {
      checkPlan(project, doc, pl);
      if (pl.stack) {
        // Tracks, placed footprints and shared definitions can change without a stack revision.
        const stack = stackPlan(project, doc, defs, pl.preset, plans.get(pl).unit);
        if (stack.ok !== pl.stack.ok || stack.same !== pl.stack.same ||
            JSON.stringify(stack.changes) !== JSON.stringify(pl.stack.changes) ||
            JSON.stringify(stack.problems) !== JSON.stringify(pl.stack.problems))
          fail("The layer stack plan changed. Preview the changes again.");
        pl = {...pl, stack};
      }
    }
    return commit(project, doc, pl, defs, o.touched);
  }
  function commit(project, doc, pl, defs, touched) {
    if (pl.noop) return {changed: false, summary: pl.summary, preset: pl.preset.id};
    if (!pl.rules.same) {
      const rules = R();
      // A preset is the choice of one board (doc.fabPreset): the others keep the rules they share with it.
      rules.store(doc, project, rules.materializePresetRules(pl.rules.rules, rules.stored(doc, project)), undefined, {alone:true});
    }
    const moved = pl.stack?.ok && !pl.stack.same ? ST().apply(doc, defs, pl.stack.result, touched) : 0;
    doc.fabPreset = pl.record;
    touched?.push({doc, items: [], fields: true});
    const F = globalThis.WaffleFabProfiles;
    if (doc.fabProfile && F && !F.get(doc.fabProfile.id)) delete doc.fabProfile;
    return {changed: true, summary: pl.summary, preset: pl.preset.id, moved};
  }
  // The board's recorded preset against the loaded data: {recorded, current, outdated, plan} or null.
  function update(project, doc, o = {}) {
    const rec = doc?.fabPreset;
    if (!plain(rec) || rec.format !== FORMAT) return null;
    if (rec.version > VERSION) return {recorded: rec, current: null, outdated: false, newer: true};
    const p = get(rec.id);
    if (!p) return {recorded: rec, current: null, outdated: false, missing: true};
    const outdated = p.hash !== rec.hash;
    return {recorded: rec, current: recordOf(p), outdated, plan: outdated ? plan(project, doc, p, o) : null};
  }

  // ---------------------------------------------------------------- outputs
  // The upload layout output-jobs.js (vendor bundles) and fab-profiles.js read.
  function outputLayout(vendor) {
    const d = data.get(vendor);
    if (!d) return null;
    const o = d.outputs?.[d.presets[0].outputs] || Object.values(d.outputs || {})[0];
    if (!o) return null;
    const src = Object.values(d.sources).map(s => s.url);
    return Object.freeze({vendor, gerberZip: val(o.gerber.zip), gerberUnits: val(o.gerber.units), drillUnits: val(o.drill.units), x2: val(o.gerber.x2),
      gerberFormat: val(o.gerber.format), sources: Object.freeze(src), orderNotes: "{stem}-Order-Notes.txt",
      pnp: Object.freeze({style: o.cpl.style, name: o.cpl.name}), bom: Object.freeze({style: o.bom.style, format: o.bom.format, name: o.bom.name}),
      notes: Object.freeze(["Upload the Gerber zip for the PCB, then " + o.bom.name.replace("{stem}", "*") + " and " + o.cpl.name.replace("{stem}", "*") + " for assembly.",
        "BOM columns: " + val(o.bom.columns).join(", ") + " (from an LCSC/JLC part number parameter).",
        "CPL: " + val(o.cpl.columns).join(", ") + " in mm; rotation in degrees, counter-clockwise; check JLC's placement preview."])});
  }
  // A release job set (File › Release…) for a preset: the vendor bundle with the DFM gate on.
  function releaseSet(id, opts = {}) {
    const p = get(id);
    if (!p) fail("Unknown fab preset " + id + ".");
    const L = outputLayout(p.vendor), o = (kind, options = {}, extra = {}) => ({id: kind, kind, enabled: true, options, ...extra});
    const pnpOpts = {style: L.pnp.style, units: "mm", name: L.pnp.name, ...(opts.assembler ? {assembler: opts.assembler} : {}), ...(opts.centroid ? {centroid: opts.centroid} : {})};
    return {name: p.name + " order", fabPreset: p.id, package: {mode: "vendor", vendor: p.vendor}, folder: "{project}-{rev}-" + p.vendor + "-{date}",
      description: "The files " + p.vendor + " asks for, from the " + p.name + " preset.", gates: {dfm: true}, outputs: [
        o("drc", {failOver: 0, format: "html"}),
        o("gerber", {units: L.gerberUnits, drillUnits: L.drillUnits, readme: false, pack: L.gerberZip, x2: L.x2}, {folder: ""}),
        o("bom", {style: L.bom.style, format: L.bom.format, source: "pcb", name: L.bom.name}, {folder: ""}),
        o("pnp", pnpOpts, {folder: ""}),
        o("notes", {vendor: p.vendor}, {folder: ""}), o("readme")]};
  }
  const pnpAssemblerFor = vendor => globalThis.WafflePickAndPlace?.assemblerForVendor?.(vendor) || "none";

  // ---------------------------------------------------------------- headless (MCP)
  function presetRow(p, full) {
    const row = {id: p.id, name: p.name, vendor: p.vendor, layers: p.layers, variant: p.variant || null, base: p.base || null, cost_tier: val(p.costTier) || "base",
      cost_tier_verified: !(plain(p.costTier) && p.costTier.unverified), stackup: p.stackup?.name || null, data_version: p.dataVersion, retrieved: p.retrieved, hash: p.hash};
    if (full) Object.assign(row, {limits: limits(p), outputs: clone(p.outputs), unverified: unverified(p), sources: p.sources, summary: p.summary || ""});
    return row;
  }
  function presetBoard(project, ref) {
    if (ref == null) return project && Waffle.boardSelection(project, {}).board;
    return project && Waffle.findDocument(project, ref, "pcb") ||
      fail("No board layout " + ref + ". list_documents lists the documents with their IDs and kinds.");
  }
  function headless(op, a = {}, env = {}) {
    if (op === "fab_presets_list") {
      if (a.id && list().length && !list().some(p => p.id === a.id)) fail("id " + a.id + " names no fab preset. list_fab_presets without id lists them with their IDs.");
      const rows = list().filter(p => !a.vendor || p.vendor === a.vendor).filter(p => !a.layers || p.layers === a.layers);
      const project = env.project?.(), doc = presetBoard(project, a.document_id);
      const up = doc ? update(project, doc) : null;
      return {presets: rows.map(p => presetRow(p, a.detail === true || a.id === p.id)).filter(r => !a.id || r.id === a.id), board_preset: doc?.fabPreset || null,
        update_available: !!up?.outdated, notice: [...data.values()][0]?.notice || ""};
    }
    if (op === "fab_preset_apply") {
      const p = get(a.preset) || fail("Unknown fab preset " + a.preset + ". list_fab_presets lists them.");
      const proj = a.plan_only ? clone(env.project()) : env.mutable();
      const doc = presetBoard(proj, a.document_id) || fail("No board layout.");
      const defs = definitions(proj);
      const pl = plan(proj, doc, p, {defs, stackup: a.stackup !== false});
      const report = {document_id: doc.id, preset: p.id, name: p.name, noop: pl.noop, summary: pl.summary,
        rules: pl.rules.rows.filter(r => r.kind !== "unchanged"), stackup: pl.stack ? {ok: pl.stack.ok, problems: pl.stack.problems, changes: pl.stack.changes, copper_layers: pl.stack.layers ?? null} : null,
        board: pl.board, unverified: pl.unverified.map(u => u.key)};
      if (a.plan_only || pl.noop) return report;
      commit(proj, doc, pl, defs);
      env.touched?.();
      return {...report, applied: true};
    }
    fail("Unknown fab preset operation " + op + ".");
  }

  // ---------------------------------------------------------------- dialog (Design › Apply fab profile…)
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  const LIMIT_ROWS = [["track", "Min track"], ["space", "Min spacing"], ["viaDrill", "Min via drill"], ["viaDiameter", "Min via diameter"], ["pthRing", "Min PTH annular ring"],
    ["minHole", "Min hole"], ["npthMin", "Min NPTH"], ["npthSlotMin", "Min unplated slot"], ["pthSlotMin", "Min plated slot"], ["holeToHolePad", "Pad hole to hole"],
    ["edgeClearance", "Copper to routed edge"], ["vScoreClearance", "Copper to V-score"], ["maskWeb", "Min solder mask web"], ["silkWidth", "Min silkscreen line"],
    ["silkHeight", "Min text height"], ["silkToPad", "Silkscreen to pad"], ["drillTolPlus", "Drill tolerance (+)"], ["acidTrapAngle", "Acid-trap angle", v => v + "°"],
    ["bendStatic", "Static bend radius, 1 / 2 / 3+ layers", v => v.join(" / ") + " × thickness"], ["bendDynamic", "Dynamic bend radius, 1 / 2 / 3+ layers", v => v.join(" / ") + " × thickness"], ["viaToBend", "Via to bend zone"],
    ["partToBend", "Component to bend zone"], ["padToBend", "Pad to bend zone"], ["stiffenerToBend", "Stiffener to bend zone"], ["stiffenerBeyondPad", "Stiffener edge beyond pads"]];
  // A library table: header cells, then rows of cells (text or nodes). Number columns are end-aligned.
  function table(head, rows, numbers = []) {
    const t = el("table", null, "ui-table fps-table"), thead = el("thead"), hr = el("tr"), tb = el("tbody");
    head.forEach((h, i) => hr.append(el("th", h, numbers.includes(i) ? "is-number" : null, {scope: "col"})));
    for (const cells of rows) {
      const tr = el("tr");
      cells.forEach((c, i) => { const td = el("td", null, numbers.includes(i) ? "is-number" : null); td.append(c ?? ""); tr.append(td); });
      tb.append(tr);
    }
    thead.append(hr); t.append(thead, tb);
    return t;
  }
  // The twins Apply fab profile and Fab profiles (fab-profiles.js) share one manager: a side list of rows under their
  // group heads, and the selected item's detail scrolling beside it. Each group is a K.list picker (its keys: one tab
  // stop, arrows, Enter or Space or a press picks).
  function manager(K, {heading} = {}) {
    const body = el("div", null, "ui-split-manager"), side = el("div", null, "ui-manager-side"), lists = el("div", null, "ui-manager-side-list");
    const main = el("div", null, "ui-manager-main"), detail = el("div", null, "ui-manager-detail fps-detail");
    side.append(heading ? K.section(heading.title, {quiet: true, actions: heading.actions}, lists) : lists);
    main.append(detail); body.append(side, main);
    const selected = () => lists.querySelector(".ui-row[aria-selected=true]");
    // rows: [{id, group, title, detail, meta}]; pick(id) repaints, and the picked row keeps the focus.
    function paintList(rows, current, pick) {
      const groups = new Map();
      for (const r of rows) {
        const row = K.row({title: r.title, detail: r.detail, meta: r.meta, selected: r.id === current});
        row.dataset.id = r.id;
        if (!groups.has(r.group)) groups.set(r.group, []);
        groups.get(r.group).push(row);
      }
      const onSelect = row => { pick(row.dataset.id); selected()?.focus({preventScroll: true}); };
      lists.replaceChildren(...[...groups].map(([group, list]) => K.section(group, {quiet: true}, K.list(list, {label: group, onSelect}))));
    }
    return {body, detail, paintList, selected};
  }
  const KIND = {added: ["Added", "success"], changed: ["Changed", "warning"], removed: ["Removed", "danger"], unchanged: ["Unchanged"]};
  const CHECK_TONE = {error: "danger", warning: "warning"};
  // Rule fields read as words: diameterMin → "min diameter", holePreferred → "preferred hole".
  const fieldName = f => { const w = String(f).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(" "); if (w.length > 1 && /^(min|max|preferred)$/.test(w[w.length - 1])) w.unshift(w.pop()); return w.join(" "); };
  async function open(ctx, opts = {}) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout to choose a fab preset."); return null; }
    const presets = list();
    if (!presets.length) { ctx.info?.("No fab presets are loaded."); return null; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    let current = opts.preset || doc.fabPreset?.id || presets[0].id;
    if (!get(current)) current = presets[0].id;
    const view = manager(K), main = view.detail;
    const up = update(ctx.project, doc, {defs: ctx.defs});
    const tier = p => { const t = val(p.costTier) || "base"; return t === "base" ? "Lowest-cost options" : t === "extra" ? "Extra-cost option" : "Standard option"; };
    const rows = () => presets.map(p => ({id: p.id, group: p.vendor + " · " + p.layers + " layers", title: p.variant ? p.variant : p.name,
      detail: tier(p) + (p.stackup?.name ? " · " + p.stackup.name : ""), meta: ctx.doc.fabPreset?.id === p.id ? K.badge("Applied") : null}));
    let pl = null;
    const unit = () => ctx.project?.units, len = v => sizeText(v, unit());
    // A rule's value: a length in the project's unit, any other as it is.
    const fieldText = (type, key, v) => v == null ? "—" : R().types[type].fields.find(f => f.key === key).kind === "length" ? len(v) : String(v);
    function paintMain() {
      const p = get(current), uv = unverified(p);
      const outdated = up?.outdated && up.recorded.id === p.id ? " The " + p.vendor + " data was updated (" + up.recorded.dataVersion + " → " + p.dataVersion + "). The changes below adopt it." : "";
      main.replaceChildren(K.section(p.name, {quiet: true, note: p.summary || ""}, K.notice({tone: "warning", title: "Read from " + p.vendor + "'s pages on " + p.retrieved + ".",
        text: uv.length + " value" + (uv.length === 1 ? " is" : "s are") + " unverified and use conservative defaults (marked ⚠). Check " + p.vendor + "'s current capabilities before ordering." + outdated})));
      try { pl = plan(ctx.project, ctx.doc, p, {defs: ctx.defs, unit: unit()}); } catch (e) { main.append(K.statusLine(e.message, {tone: "danger"})); pl = null; applyAction.button.disabled = true; d.update({status: null}); return; }
      // Rule changes: the kind as a badge, changed fields as before → after; the whole rule as the row's tooltip.
      const rules = table(["Rule", "Kind", "Change"], pl.rules.rows.map(r => {
        const what = r.kind !== "changed" ? r.text : el("span");
        if (r.kind === "changed") r.diff.forEach((x, i) => what.append(i ? ", " : "", fieldName(x.field) + " ", K.diff(fieldText(r.type, x.field, x.from), fieldText(r.type, x.field, x.to))));
        return [r.name, K.badge(...KIND[r.kind]), what];
      }));
      pl.rules.rows.forEach((r, i) => { rules.tBodies[0].rows[i].title = r.text; });
      main.append(K.section("Rule changes", {}, rules, ...pl.board.map(b => K.statusLine(b.text, {tone: CHECK_TONE[b.level]}))));
      if (pl.stack) {
        const name = c => c.text.split(" · ")[0], rest = t => t.split(" · ").slice(1).join(" · ");
        const stack = !pl.stack.ok ? pl.stack.problems.map(m => K.statusLine(m, {tone: "danger"})) : pl.stack.same ? [K.statusLine("Unchanged.")]
          : [table(["Layer", "Change"], pl.stack.changes.map(c => {
            const same = c.from && name({text: c.from}) === name(c);
            // A layer that is new or gone reads "—" on its missing side, as a rule field that was not set does.
            return [name(c), c.kind === "changed" && c.from ? K.diff(same ? rest(c.from) : c.from, same ? rest(c.text) : c.text)
              : c.kind === "removed" ? K.diff(rest(c.text) || c.text, null) : K.diff(null, rest(c.text) || c.text)];
          }))];
        main.append(K.section("Layer stack" + (p.stackup?.name ? ": " + p.stackup.name : ""), {}, ...stack));
      }
      // Limits with their sources.
      const limits = LIMIT_ROWS.filter(([k]) => p.limits[k] != null).map(([k, label, format = len]) => {
        const x = p.limits[k], s = sourceOf(p, x), v = val(x), source = el("span");
        if (s?.unverified) source.textContent = "Unverified: " + s.note;
        else if (s) source.append(s.quote ? "“" + s.quote + "” " : "", el("span", s.title + ", " + s.retrieved, "fps-src", {title: s.url}), s.note ? " " + s.note : "");
        return [label, format(v) + (s?.unverified ? " ⚠" : ""), source];
      });
      const outs = p.outputs || {}, files = [];
      if (outs.gerber) files.push(["Gerber", val(outs.gerber.format) + (val(outs.gerber.x2) ? " with X2" : ", no X2 attributes") + ", " + val(outs.gerber.units) + ", Protel names (.GTL, .GBL, .GTS…), flat " + val(outs.gerber.zip)]);
      if (outs.drill) files.push(["Drill", val(outs.drill.format) + ", " + val(outs.drill.units) + ", " + outs.drill.files]);
      if (outs.bom) files.push(["BOM", outs.bom.name + " · " + val(outs.bom.columns).join(", ")]);
      if (outs.cpl) files.push(["CPL", outs.cpl.name + " · " + val(outs.cpl.columns).join(", ") + " (" + val(outs.cpl.units) + ", " + val(outs.cpl.rotation) + ")"]);
      main.append(K.section("Limits", {}, table(["Limit", "Value", "Source"], limits, [1])),
        K.section("Outputs (File › Release… vendor bundle)", {}, ...files.map(([what, text]) => K.propRow(what, text))));
      // The primary says why it is off: the board already uses this preset (the status).
      applyAction.button.disabled = !!pl.noop;
      applyAction.button.textContent = pl.noop ? "Applied" : "Apply profile";
      d.update({status: summaryOf(pl.rules, pl.stack, pl.recordSame, "profile")});
    }
    const pick = id => { current = id; view.paintList(rows(), current, pick); paintMain(); };
    const applyAction = {label: "Apply profile", role: "primary", default: false, run() {
      if (!pl || pl.noop) return false;
      try {
        // The changes are worked out again on the board as it is now; what was not on show is shown first.
        const shown = JSON.stringify(pl), next = plan(ctx.project, ctx.doc, pl.preset, {defs: ctx.defs, unit: unit()});
        if (JSON.stringify(next) !== shown) { pick(current); throw Error("The board changed. Review the changes again."); }
        pl = next;
        let out;
        const touched = [];
        Waffle.editOrThrow(ctx, () => { out = apply(ctx.project, ctx.doc, pl, {defs: ctx.defs, touched}); }, "Apply fab preset " + pl.preset.name, () => touched);
        ctx.info?.(pl.preset.name + ": " + out.summary + ".");
        ctx.refresh?.();
      } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
    }};
    view.paintList(rows(), current, pick);
    const d = globalThis.WaffleShell.dialog({title: "Apply fab profile · " + (doc.name || "Board"), size: "large", height: 640, className: "fps-dialog",
      body: [view.body], initialFocus: view.selected,
      actions: [{label: "DFM check", role: "utility", title: "Check the board against this preset's manufacturing limits", run() { d.close(); ctx.act?.("dfm-check"); }},
        {label: "Cancel", role: "dismiss"}, applyAction]});
    paintMain();
    return d;
  }
  function attach(host) {
    host.registerAction("fab-preset", () => {
      const ctx = WaffleProjectSession.command(host);
      return loadAll().then(() => ctx.isCurrent() && open(Object.assign(ctx, {act: host.act, refresh: () => host.invalidate?.()})), e => host.info?.(e.message));
    });
    // A board whose preset data changed since it was applied: say so once per session.
    const seen = new WeakSet();
    host.on?.("document", () => {
      const doc = host.doc?.();
      if (doc?.kind !== "pcb" || !doc.fabPreset || seen.has(doc)) return;
      const current = WaffleProjectSession.capture(host, {document: true});
      loadAll().then(() => {
        if (!current() || seen.has(doc)) return;
        seen.add(doc);
        const u = update(host.project(), doc, {defs: host.defs()});
        if (u?.outdated) host.info?.("New " + u.recorded.vendor + " preset data (" + u.current.dataVersion + "): Design › Apply fab profile… shows the changes.");
      }, () => {});
    });
  }
  globalThis.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({FORMAT, VERSION, VENDORS, define, readData, load, loadAll, vendors, get, list, nearest, unverified, sourceOf, limits, plan, apply, update, recordOf,
    bindPlan, checkPlan, outputLayout, releaseSet, pnpAssemblerFor, profilesFor, ruleRecords, headless, open, manager, attach, val, hash});
})();
