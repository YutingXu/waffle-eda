"use strict";
// xSignals: signal paths through series parts, and the wizard that builds them (Design ›
// xSignals…), after Altium's xSignals and Allegro's extended nets (XNets).
//
// An xSignal is a source pin → load pin path that may pass through series resistors, ferrites,
// AC-coupling capacitors or resistor-network elements, so one constraint covers the whole path:
//   {name, from:{ref, pin}, to:{ref, pin}, through:[refs], nets:[net...], class?}
// xSignals and xSignal classes are the signal model's (project.signals paths and tags, signals.js); the
// topology orders stay with the length-tuning store: board.lengthTuning.topologies {net or class: {order, source}}.
//
//   Model       list, classes, netsOf, add, remove, setClass (DOM-free).
//   Discovery   discover(board, defs, from, to): from the netlist (pin nets), not the copper, so it
//               works before routing. Two-pin series parts (R, L, FB, C, RN/RA/RP elements) are
//               crossed up to `depth` times; resistor networks pair pins i ↔ N+1−i.
//   Wizard      plan(board, defs, {from, to:[...], preset}) classifies each xSignal by its net names:
//               DDR3/DDR4/DDR5/LPDDR4 byte lanes (DQ, DQS pair, DM/DBI), address/command/control,
//               clock pairs; "generic" groups by bus stem. It proposes xSignal classes, Matched
//               Delays (or Lengths) rules scoped InxSignalClass('…'), and a fly-by topology for the
//               address bus. apply(board, plan) writes them (one undo step in the UI).
//   Rules       Rules scoped with InxSignal / InxSignalClass (query.js) are matched per xSignal, not
//               per net: rules.js skips them in the net checks and calls drc() here, which measures
//               each xSignal pad to pad through its series parts (WaffleLength.xSignalLength).
//   Pin delays  importPinDelays(board, csv): package pin delay or length per component pin
//               (Designator, Pin, Delay ps | Length mm/mil). length-tuning.js adds them to
//               lengths and delays.
//   MCP         headless(args, host) → the `xsignals` tool.
globalThis.WaffleXSignals = (() => {
  const fail = m => { throw Error(m); };
  const clone = v => JSON.parse(JSON.stringify(v));
  const L = () => globalThis.WaffleLength, Rl = () => globalThis.WaffleRules;
  // Rails and grounds: net-intent.js (isSupply) when loaded, else this regex (one release).
  const POWER_RE = /^(?:[ADPS]?GND\w*|GND\w*|VSS\w*|VCC\w*|VDD\w*|VEE\w*|VBUS\w*|VBAT\w*|VIN\w*|VREF\w*|VTT\w*|VPP\w*|PWR\w*|[+-]?\d+V\d*\w*|[+-]?\d+(?:\.\d+)?V\w*|P\d+V\d*\w*|\+\w+)$/i;
  const POWER = {test: n => { const N = globalThis.WaffleNetIntent; return N?.isSupply ? N.isSupply(n) : POWER_RE.test(n); }};
  const SERIES = /^(R|C|L|FB|JP|NT|Z)\d/i;
  const classScope = name => globalThis.WaffleDesignQueryRecord.selector("xsignalclass", name);
  const natural = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true, sensitivity: "base"});

  // ------------------------------------------------------------------ model
  // xSignals and their classes are the signal model's (signals.js: paths and xSignal-class tags). Reads take the
  // board's view; writes change a copy of it and hand it back to the model (one edit).
  const S = () => globalThis.WaffleSignals || fail("Signals are not loaded.");
  const view = (board, project) => S().xsView(board, project);
  function write(board, project, fn) {
    const cur = view(board, project), v = {xSignals: clone(cur.xSignals), xSignalClasses: clone(cur.xSignalClasses)}, out = fn(v);
    S().applyClasses(project || S().projectOf(board) || fail("Open the board in a project to change its xSignals."), board, v);
    globalThis.WaffleLength?.invalidate?.(board);
    return out;
  }
  function topologies(board) {
    if (!board.lengthTuning || typeof board.lengthTuning !== "object") board.lengthTuning = {version: 1, groups: [], targets: {}};
    return board.lengthTuning.topologies ||= {};
  }
  function partsByRef(board) { const m = new Map(); for (const i of board.items || []) if (i.kind === "part" && i.ref) m.set(i.ref, i); return m; }
  // Nets an xSignal runs through: stored by the wizard, else the end pins' nets.
  function netsOf(board, x, parts = partsByRef(board)) {
    if (Array.isArray(x.nets) && x.nets.length) return [...x.nets];
    const out = [], a = parts.get(x.from?.ref)?.pinNets?.[x.from?.pin], b = parts.get(x.to?.ref)?.pinNets?.[x.to?.pin];
    if (a) out.push(a); if (b && b !== a) out.push(b);
    return out;
  }
  function classes(board, project) {
    const out = {};
    for (const [k, v] of Object.entries(view(board, project).xSignalClasses)) out[k] = [...v];
    return out;
  }
  function list(board, indexedParts, project) {
    const all = view(board, project).xSignals;
    if (!all.length) return [];
    const parts = indexedParts || partsByRef(board), cls = classes(board, project), of = new Map();
    for (const [c, names] of Object.entries(cls)) for (const n of names) { if (!of.has(n)) of.set(n, []); of.get(n).push(c); }
    return all.map(x => ({...clone(x), nets: netsOf(board, x, parts), classes: of.get(x.name) || []}));
  }
  const putClass = (v, name, members, append) => {
    if (!name || typeof name !== "string") fail("An xSignal class needs a name.");
    const cur = append ? v.xSignalClasses[name] || [] : [];
    v.xSignalClasses[name] = [...new Set([...cur, ...members])].sort(natural);
    if (!v.xSignalClasses[name].length) delete v.xSignalClasses[name];
    return v.xSignalClasses[name] || [];
  };
  function addTo(v, items, cls) {
    const names = new Map(v.xSignals.map((x, i) => [x.name, i]));
    let added = 0, updated = 0;
    for (const x of items) {
      if (!x?.name || !x.from?.ref || !x.to?.ref) fail("An xSignal needs a name and from/to pins.");
      const rec = {name: x.name, from: {ref: x.from.ref, pin: String(x.from.pin)}, to: {ref: x.to.ref, pin: String(x.to.pin)}};
      if (x.through?.length) rec.through = [...x.through];
      if (x.nets?.length) rec.nets = [...x.nets];
      if (names.has(x.name)) { v.xSignals[names.get(x.name)] = rec; updated++; } else { names.set(x.name, v.xSignals.length); v.xSignals.push(rec); added++; }
      if (cls || x.class) putClass(v, cls || x.class, [x.name], true);
    }
    return {added, updated, total: v.xSignals.length};
  }
  const add = (board, items, cls, project) => write(board, project, v => addTo(v, items, cls));
  function remove(board, names, project) {
    return write(board, project, v => {
      const drop = new Set(names), before = v.xSignals.length;
      v.xSignals = v.xSignals.filter(x => !drop.has(x.name));
      for (const [k, list] of Object.entries(v.xSignalClasses)) { v.xSignalClasses[k] = list.filter(n => !drop.has(n)); if (!v.xSignalClasses[k].length) delete v.xSignalClasses[k]; }
      return {removed: before - v.xSignals.length, total: v.xSignals.length};
    });
  }
  const setClass = (board, name, members, append = false, project) => write(board, project, v => putClass(v, name, members, append));

  // ------------------------------------------------------------------ discovery (netlist)
  // Pins of each net: net -> [{ref, pin}].
  function pinIndex(board) {
    const m = new Map();
    for (const p of board.items || []) if (p.kind === "part" && p.ref) for (const [pin, net] of Object.entries(p.pinNets || {})) {
      if (!net) continue; if (!m.has(net)) m.set(net, []); m.get(net).push({ref: p.ref, pin: String(pin)});
    }
    return m;
  }
  // The pin across a series element: signals.js (WaffleSignals.seriesAcross) is the single source of truth.
  function across(part, pin, store, defs) {
    const def = (defs?.get ? defs.get(part.def) : defs?.[part.def]) || null, key = String(pin);
    const S = globalThis.WaffleSignals;
    if (S?.seriesAcross) return S.seriesAcross(part, key, def, store);
    const pins = Object.keys(part.pinNets || {}).filter(k => part.pinNets[k]);
    return pins.length === 2 && SERIES.test(part.ref || "") ? (pins.find(k => k !== key) ?? null) : null;
  }
  // Every path from each signal pin of `fromRef` to a pin of a `to` part, crossing at most `depth`
  // series elements. One xSignal per (source pin, load pin).
  function discover(board, defs, fromRef, toRefs, o = {}) {
    const parts = partsByRef(board), src = parts.get(fromRef);
    if (!src) fail("No component " + fromRef + " on the board.");
    const targets = new Set((Array.isArray(toRefs) ? toRefs : [toRefs]).filter(Boolean));
    for (const r of targets) if (!parts.has(r)) fail("No component " + r + " on the board.");
    const proj = o.project || globalThis.WaffleSignals?.projectOf?.(board) || null;
    if (!defs && Array.isArray(proj?.library) && proj.library.length) defs = new Map(proj.library.map(d => [d.id, d]));
    const pins = pinIndex(board), depth = o.depth ?? 2, out = [], sigStore = proj?.signals || null;
    for (const [pin, net0] of Object.entries(src.pinNets || {}).sort((a, b) => natural(a[0], b[0]))) {
      if (!net0 || (!o.includePower && POWER.test(net0))) continue;
      // Breadth-first over nets; a state is (net, nets so far, parts crossed, used pins, hop count).
      const queue = [{net: net0, nets: [net0], through: [], usedPins: new Set(), hops: 0}], seen = new Set([net0]);
      for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        for (const q of pins.get(cur.net) || []) {
          if (q.ref === fromRef) continue;
          if (targets.has(q.ref)) {
            out.push({name: null, from: {ref: fromRef, pin: String(pin)}, to: {ref: q.ref, pin: q.pin}, through: [...new Set(cur.through)], nets: [...cur.nets]});
            continue;
          }
          if (cur.hops >= depth) continue;
          const part = parts.get(q.ref); if (!part) continue;
          const kIn = part.ref + "\0" + String(q.pin);
          if (cur.usedPins.has(kIn)) continue;
          const other = across(part, q.pin, sigStore, defs); if (other == null) continue;
          const kOut = part.ref + "\0" + String(other);
          if (cur.usedPins.has(kOut)) continue;
          const net = part.pinNets?.[other];
          if (!net || seen.has(net) || POWER.test(net)) continue;
          seen.add(net);
          const usedPins = new Set(cur.usedPins); usedPins.add(kIn); usedPins.add(kOut);
          queue.push({net, nets: [...cur.nets, net], through: [...cur.through, part.ref], usedPins, hops: cur.hops + 1});
        }
      }
    }
    for (const x of out) x.name = (o.prefix ?? "") + nameFor(x, o);
    // Unique names: a source pin that reaches several loads (fly-by) gets the load as a suffix.
    const counts = new Map(); for (const x of out) counts.set(x.name, (counts.get(x.name) || 0) + 1);
    for (const x of out) if (counts.get(x.name) > 1) x.name += "_" + x.to.ref;
    const final = new Map(); for (const x of out) final.set(x.name, (final.get(x.name) || 0) + 1);
    for (const x of out) if (final.get(x.name) > 1) x.name += "_" + x.to.pin;
    return out.sort((a, b) => natural(a.name, b.name));
  }
  // The cleanest net name along the path: the one without a series-part suffix, else the source net.
  function nameFor(x) {
    const nets = x.nets, clean = nets.find(n => !/(_R|_SER|_S|_T|_TERM|_AC|_RN)\d*$/i.test(n) && !/^Net[-_(]/i.test(n));
    return (clean || nets[0]).replace(/[^\w+.\-[\]]/g, "_");
  }

  // ------------------------------------------------------------------ classification (wizard)
  const PRESETS = {
    ddr4: {label: "DDR4", lane: 5, pair: 1, acc: 10, clk: 1, basis: "delay", topology: "flyBy", stub: 1.5},
    ddr3: {label: "DDR3", lane: 10, pair: 2, acc: 20, clk: 2, basis: "delay", topology: "flyBy", stub: 2},
    ddr5: {label: "DDR5", lane: 3, pair: 1, acc: 8, clk: 1, basis: "delay", topology: "flyBy", stub: 1},
    lpddr4: {label: "LPDDR4", lane: 3, pair: 1, acc: 6, clk: 1, basis: "delay", topology: "daisyChainSimple", stub: 1},
    generic: {label: "Generic bus", lane: 10, pair: 2, acc: 20, clk: 2, basis: "length", topology: null, stub: 2}
  };
  // Tokens of a net name: "DDR4_DQS0_T" -> ["DDR4","DQS0","T"], "DQ[12]" -> ["DQ12"].
  function tokens(net) { return String(net).toUpperCase().replace(/\[(\d+)\]/g, "$1").split(/[^A-Z0-9#]+/).filter(Boolean); }
  const polarity = t => /^(P|T|\+)$/.test(t) ? "P" : /^(N|C|-|B|#)$/.test(t) ? "N" : null;
  // {role: dq|dqs|dm|clk|acc|other, lane, polarity}
  function classify(net) {
    const tk = tokens(net), s = String(net).toUpperCase();
    const pol = polarity(tk[tk.length - 1] || "") || (/[_-]?(N|C|#)$/.test(s) && /DQS|CK|CLK/.test(s) ? "N" : /[_-]?(P|T)$/.test(s) && /DQS|CK|CLK/.test(s) ? "P" : null);
    for (const t of tk) {
      let m;
      if ((m = /^DQS([LU]|\d+)?([PNTC])?$/.exec(t))) return {role: "dqs", lane: m[1] === "L" ? 0 : m[1] === "U" ? 1 : m[1] != null ? +m[1] : 0, polarity: m[2] ? (m[2] === "P" || m[2] === "T" ? "P" : "N") : pol};
      if ((m = /^(?:DM|DBI|DMI|LDM|UDM)([LU]|\d+)?$/.exec(t))) return {role: "dm", lane: t.startsWith("U") || m[1] === "U" ? 1 : m[1] === "L" || t.startsWith("L") ? 0 : m[1] != null ? +m[1] : 0};
      if ((m = /^DQ(\d+)$/.exec(t))) return {role: "dq", lane: Math.floor(+m[1] / 8), bit: +m[1]};
      if ((m = /^(?:CK|CLK|DCK|MCK)(\d*)([PNTC])?$/.exec(t)) && !/CKE/.test(t)) return {role: "clk", lane: m[1] ? +m[1] : 0, polarity: m[2] ? (m[2] === "P" || m[2] === "T" ? "P" : "N") : pol};
      if (/^(?:A\d{1,2}|ADDR\d+|MA\d+|BA\d|BG\d|CA\d+|ACT|RAS|CAS|WE|PAR|PARITY|CS\d*|CKE\d*|ODT\d*|CID\d|C\d)$/.test(t)) return {role: "acc", lane: 0};
      if (/^(?:RESET|RST|ALERT|ZQ|TEN|VREFCA)/.test(t)) return {role: "other", lane: 0};
    }
    return {role: "other", lane: 0};
  }
  // Bus stem for the generic preset: "D12" -> "D", "ADC_DATA3" -> "ADC_DATA".
  const stem = net => { const m = /^(.*?)[_[]?(\d+)\]?$/.exec(String(net)); return m && m[1] ? m[1].replace(/_$/, "") : null; };

  function plan(board, defs, o = {}) {
    const preset = PRESETS[o.preset || "ddr4"] || fail("Unknown preset " + o.preset + ". Use ddr3, ddr4, ddr5, lpddr4 or generic.");
    const from = o.from || fail("Choose the source component (for example the memory controller).");
    const to = (Array.isArray(o.to) ? o.to : String(o.to || "").split(/[\s,;]+/)).filter(Boolean);
    if (!to.length) fail("Choose at least one load component.");
    const prefix = o.classPrefix ?? (preset.label.replace(/\W/g, "") + "_");
    const found = discover(board, defs, from, to, {prefix: o.prefix ?? "", depth: o.depth, project: o.project});
    const groups = new Map(), pairs = [], unmatched = [];
    const put = (cls, x, kind) => { if (!groups.has(cls)) groups.set(cls, {name: cls, kind, members: []}); groups.get(cls).members.push(x.name); x.class = cls; };
    for (const x of found) {
      const nets = x.nets, c = nets.map(classify).find(k => k.role !== "other") || classify(nets[0]);
      x.role = c.role; x.lane = c.lane; x.polarity = c.polarity || null;
      if (o.preset === "generic") {
        const st = stem(nets[0]); if (st) put(prefix + st, x, "bus"); else unmatched.push(x.name);
        continue;
      }
      if (c.role === "dq" || c.role === "dm" || c.role === "dqs") put(prefix + "BYTE" + c.lane + (to.length > 1 && o.perLoad ? "_" + x.to.ref : ""), x, "lane");
      else if (c.role === "clk") put(prefix + "CLK", x, "clock");
      else if (c.role === "acc") put(prefix + "ADDR_CMD", x, "acc");
      else unmatched.push(x.name);
    }
    // Pairs among xSignals: the same load, same role and lane, P and N.
    const byKey = new Map();
    for (const x of found) if (x.polarity && (x.role === "dqs" || x.role === "clk")) {
      const k = x.role + x.lane + x.to.ref; if (!byKey.has(k)) byKey.set(k, {});
      byKey.get(k)[x.polarity] = x.name;
    }
    for (const v of byKey.values()) if (v.P && v.N) pairs.push({positive: v.P, negative: v.N});
    const clsList = [...groups.values()].sort((a, b) => natural(a.name, b.name));
    const ps = preset.basis === "delay";
    const rules = [];
    for (const g of clsList) {
      const tol = g.kind === "lane" ? preset.lane : g.kind === "acc" ? preset.acc : g.kind === "clock" ? preset.clk : preset.lane;
      const scope = classScope(g.name);
      const pairIn = pairs.some(p => g.members.includes(p.positive));
      if (ps) rules.push({type: "matchedDelays", name: g.name + "_Match", scope, tolerance: tol, withinPair: pairIn, pairTolerance: preset.pair});
      else rules.push({type: "matchedLengths", name: g.name + "_Match", scope, tolerance: +(tol * 0.15).toFixed(3), withinPair: pairIn, pairTolerance: 0.127});
    }
    // Relative delay rules between signal classes (e.g. ADDR_CMD vs CLK on DDR presets).
    const clk = clsList.find(g => g.kind === "clock");
    const acc = clsList.find(g => g.kind === "acc");
    if (ps && clk && acc) {
      rules.push({type: "relativeDelay", name: acc.name + "_vs_" + clk.name, scope: classScope(acc.name), scope2: classScope(clk.name),
        minOffset: -preset.acc, maxOffset: preset.acc, reference: "max"});
    }
    // Fly-by / daisy chain for the address bus when there are several loads.
    if (acc && preset.topology && to.length > 1) rules.push({type: "routingTopology", name: acc.name + "_Topology", scope: classScope(acc.name),
      topology: preset.topology, maxStub: preset.stub});
    const topologies = acc && to.length > 1 ? {[acc.name]: {source: from, order: [...to]}} : {};
    return {preset: o.preset || "ddr4", from, to, xSignals: found, classes: Object.fromEntries(clsList.map(g => [g.name, g.members])), kinds: Object.fromEntries(clsList.map(g => [g.name, g.kind])),
      pairs, rules, topologies, unmatched,
      summary: found.length + (found.length === 1 ? " xSignal" : " xSignals") + " in " + clsList.length + (clsList.length === 1 ? " class" : " classes") + " (" + clsList.map(g => g.name + " " + g.members.length).join(", ") + ")" + (unmatched.length ? "; " + unmatched.length + " not classified" : "")};
  }
  // What apply() writes, as the undo journal's hints: the signal model and the rule book (what a rule edit
  // writes) and the board's topology orders. No object's content.
  const applyHint = board => [{fields: ["rules", "signals"]}, {doc: board, items: [], fields: ["lengthTuning"]}];
  // Write a plan: xSignals, classes, topology orders and rules. Mutates board (wrap in ctx.edit).
  function apply(board, p, o = {}) {
    const keep = o.only ? new Set(o.only) : null, chosen = p.xSignals.filter(x => !keep || keep.has(x.name));
    const res = write(board, o.project, v => {
      const r = addTo(v, chosen.map(x => ({name: x.name, from: x.from, to: x.to, through: x.through, nets: x.nets})));
      for (const [cls, members] of Object.entries(p.classes)) { const m = members.filter(n => !keep || keep.has(n)); if (m.length) putClass(v, cls, m, o.append !== false); }
      return r;
    });
    if (Object.keys(p.topologies || {}).length) Object.assign(topologies(board), clone(p.topologies));
    let rules = 0;
    if (o.rules !== false && p.rules.length && Rl()) rules = addRules(board, p.rules, o.project);
    globalThis.WaffleLength?.invalidate?.(board);
    return {...res, classes: Object.keys(p.classes).length, rules};
  }
  // Add (or replace by name) rules at the top priority of their type.
  function addRules(board, list, project) {
    const R = Rl(), set = clone(R.effective(board, project));
    let n = 0;
    for (const spec of list) {
      const T = R.types[spec.type]; if (!T) continue;
      const i = set.list.findIndex(r => r.type === spec.type && r.name.toLowerCase() === spec.name.toLowerCase());
      const r = {id: i >= 0 ? set.list[i].id : globalThis.Waffle.id(), type: spec.type, name: spec.name, comment: "xSignals wizard", enabled: true, priority: 0, scope: spec.scope};
      if (T.two) r.scope2 = spec.scope2 || globalThis.WaffleDesignQueryRecord.selector("all");
      for (const f of T.fields) { const d = f.def; r[f.key] = Array.isArray(d) ? [...d] : d && typeof d === "object" ? {...d} : d; if (f.omitNull && r[f.key] == null) delete r[f.key]; }
      for (const [k, v] of Object.entries(spec)) if (k !== "type" && k !== "scope" && k !== "scope2" && k !== "name" && T.fields.some(f => f.key === k)) r[k] = v;
      for (const f of T.fields) if (r[f.key] === undefined && f.optional) delete r[f.key];
      if (i >= 0) set.list[i] = r; else set.list.push(r);
      n++;
    }
    R.store(board, project, set);
    return n;
  }

  // ------------------------------------------------------------------ rules scoped to xSignals
  const isXsRule = r => Rl()?.isXsScope(r) === true;
  // xSignals a compiled rule (r.m1) covers: the matcher sees {net, xSignal}.
  function members(board, rule, parts = partsByRef(board), paths = view(board).xSignals) {
    const out = [];
    for (const x of paths) { const nets = netsOf(board, x, parts); if (rule.m1({kind:"signal",name:x.name,net:nets[0] || "",xSignal:x.name})) out.push(x); }
    return out;
  }
  // Groups for the Length Manager and DRC: one per xSignal-scoped Matched Lengths / Delays rule.
  function ruleGroups(board, R, indexedParts, project) {
    const out = [], stored = view(board, project);
    if (!R || !stored.xSignals.length) return out;
    const parts = indexedParts || partsByRef(board);
    const pairsOf = list => {
      const P = [], dp = R.pairOfNet;
      const used = new Set(), netsByX = new Map(), byTargetNet = new Map();
      for (const x of list) {
        const nets = netsOf(board, x, parts);
        netsByX.set(x, nets);
        for (const n of nets) {
          const k = x.to.ref + "\0" + n;
          let b = byTargetNet.get(k);
          if (!b) byTargetNet.set(k, b = []);
          b.push(x);
        }
      }
      for (const x of list) {
        if (used.has(x.name)) continue;
        const nets = netsByX.get(x), p = nets.map(n => dp.get(n)).find(Boolean); if (!p) continue;
        const wantNet = nets.includes(p.positive) ? p.negative : p.positive;
        const cands = byTargetNet.get(x.to.ref + "\0" + wantNet) || [];
        const mate = cands.find(y => y !== x && !used.has(y.name));
        if (mate) {
          const pos = nets.includes(p.positive) ? x : mate, neg = pos === x ? mate : x;
          P.push({name: p.name + "@" + x.to.ref, positive: netsByX.get(pos)[0], negative: netsByX.get(neg)[0]});
          used.add(x.name); used.add(mate.name);
        }
      }
      return P;
    };
    const claimed = new Map([["matchedLengths", new Set()], ["matchedDelays", new Set()]]);
    for (const type of ["matchedLengths", "matchedDelays"]) for (const r of R.byType[type] || []) {
      if (!isXsRule(r)) continue;
      const used = claimed.get(type), m = members(board, r, parts, stored.xSignals).filter(x => !used.has(x.name));
      if (!m.length) continue;
      for (const x of m) used.add(x.name);
      const delay = type === "matchedDelays";
      out.push({key: "rule:" + r.id, kind: "matched", name: r.name, rule: true, ruleId: r.id, ruleType: type, xs: true,
        tolerance: delay ? 0.254 : r.tolerance, withinPair: !!r.withinPair, pairTolerance: delay ? 0.127 : r.pairTolerance,
        ...(delay ? {basis: "delay", delayTolerance: r.tolerance, pairDelayTolerance: r.pairTolerance} : {}),
        members: m.map(x => ({name: x.name, kind: "xsignal", xs: x, nets: []})), pairs: pairsOf(m), explicit: stored.targets?.["rule:" + r.id] ?? null});
    }
    return out;
  }
  // DRC (rules.js): Length, Propagation Delay, Matched Lengths and Matched Delays rules scoped to
  // xSignals. rules.js removes these rules from its net checks and passes them here. Each xSignal
  // belongs to the first (highest-priority) rule of a type that scopes it, as nets do.
  function drc(doc, defs, {R, active, flag, notes, routingIndex, project, filterNets}) {
    const E = L();
    const types = ["length", "delay", "matchedLengths", "matchedDelays"].filter(t => active(t) && (R.byType[t] || []).some(isXsRule));
    if (!types.length) return;
    if (!E?.xSignalLength || !E?.evaluateGroup) { notes.push("xSignal rules need the length engine."); return; }
    routingIndex ??= E.routingIndex(doc, defs);
    const options = {routingIndex, ...(project ? {project} : null)}, parts = routingIndex.parts, cache = new Map();
    const run = x => { if (!cache.has(x.name)) { let r; try { r = E.xSignalLength(doc, defs, x, options); } catch (e) { r = {unrouted: true, reason: e.message}; } cache.set(x.name, r); } return cache.get(x.name); };
    for (const type of ["length", "delay"]) {
      if (!types.includes(type)) continue;
      const rules = R.byType[type].filter(isXsRule), ps = type === "delay";
      for (const x of view(doc, project).xSignals) {
        const nets = netsOf(doc, x, parts), r = rules.find(q => q.m1({kind:"signal",name:x.name,net:nets[0] || "",xSignal:x.name}));
        if (!r || filterNets && !nets.some(n => filterNets.has(n))) continue;
        const m = run(x); if (m.unrouted) continue;
        const v = ps ? m.delay : m.length, min = r.min ?? 0, max = r.max ?? null, low = v + 1e-6 < (ps ? min : R.least(min, 1e-6)), high = max != null && v - 1e-6 > (ps ? max : R.most(max, 1e-6));
        if (!low && !high) continue;
        const at = firstAt(doc, m.nets, routingIndex);
        const base = {id: at?.id ?? null, title: "xSignal " + x.name + " (" + m.nets.join(" → ") + ")", what: ps ? "Delay" : "Length", at: at?.at ?? null, xSignal: x.name};
        if (ps) flag(r, {...base, detail: "Delay " + v.toFixed(1) + " ps " + (low ? "< " + min : "> " + max) + " ps", unit: "ps", delay: {actual: v, required: low ? min : max, limit: low ? "min" : "max"}});
        else flag(r, {...base, actual: v, required: low ? min : max, limit: low ? "min" : "max"});
      }
    }
    for (const g of ruleGroups(doc, R, parts, project)) {
      if (!types.includes(g.ruleType)) continue;
      if (filterNets && !g.members.some(m => (m.xs ? netsOf(doc, m.xs, parts) : m.nets || []).some(n => filterNets.has(n)))) continue;
      const r = R.byType[g.ruleType].find(x => x.id === g.ruleId), ev = E.evaluateGroup(doc, defs, g, options);
      const ps = g.ruleType === "matchedDelays";
      for (const m of ev.members) {
        if (m.status === "pass" || m.status === "unrouted" || m.status === "length") continue;
        if (filterNets && !(m.nets || []).some(n => filterNets.has(n))) continue;
        const at = m.at ? {id: m.id, at: m.at} : firstAt(doc, m.nets, routingIndex);
        const what = m.status === "skew" ? (ps ? "Phase skew" : "Intra-pair skew") : ps ? "Delay" : "Length";
        const v = {id: at?.id ?? null, title: "xSignal " + m.name + (m.nets?.length ? " (" + m.nets.join(" → ") + ")" : ""), what, at: at?.at ?? null, xSignal: m.name,
          detail: ps ? m.note + " (target " + (+ev.targetDelay).toFixed(1) + " ps ±" + g.delayTolerance + " ps)" : [...m.said, " (target ", ev.target, " ±", g.tolerance, ")"]};
        if (ps) { v.unit = "ps"; v.delay = {actual: m.status === "skew" ? Math.abs(m.skewDelay || 0) : m.delay, required: m.status === "skew" ? g.pairDelayTolerance : ev.targetDelay, limit: m.status === "long" || m.status === "skew" ? "max" : "min"}; }
        else { v.actual = m.status === "skew" ? Math.abs(m.skew || 0) : m.length; v.required = m.status === "skew" ? g.pairTolerance : m.status === "long" ? ev.target + g.tolerance : ev.target - g.tolerance; v.target = ev.target; v.limit = m.status === "long" || m.status === "skew" ? "max" : "min"; }
        flag(r, v);
      }
      const unrouted = ev.members.filter(m => m.status === "unrouted").length;
      if (unrouted) notes.push(g.name + ": " + unrouted + " xSignal" + (unrouted === 1 ? " is" : "s are") + " not routed end to end yet.");
    }
  }
  // First track of the nets, for a marker position.
  function firstAt(doc, nets, routingIndex = null) {
    if (routingIndex?.groups) {
      let best = null, bestOrd = Infinity;
      for (const n of nets || []) {
        const g = routingIndex.groups.get(n);
        if (!g) continue;
        for (const row of g.rows.values()) {
          if (row.order < bestOrd && row.item.kind === "track" && row.item.points?.length) {
            bestOrd = row.order; best = row.item;
          }
        }
      }
      return best ? {id: best.id, at: [...best.points[0]]} : null;
    }
    const s = new Set(nets || []);
    for (const i of doc.items || []) if (i.kind === "track" && s.has(i.net) && i.points?.length) return {id: i.id, at: [...i.points[0]]};
    return null;
  }

  // ------------------------------------------------------------------ package pin delays
  // CSV/TSV with a header: Designator (or Ref), Pin (or Pin Number), and Delay (ps) and/or
  // Length (mm; "mil" in the header or unit column converts). Lines starting with # are comments.
  // o.touched (optional): a list that receives the parts whose pin delays or lengths were written. Locked parts are left as they are.
  function importPinDelays(board, text, o = {}) {
    const lines = String(text || "").split(/\r?\n/).filter(l => l.trim() && !/^\s*#/.test(l));
    if (!lines.length) fail("The pin delay file is empty.");
    const sep = lines[0].includes("\t") ? "\t" : lines[0].includes(";") && !lines[0].includes(",") ? ";" : ",";
    const split = l => { const out = []; let cur = "", q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur.trim()); cur = ""; } else cur += ch; } out.push(cur.trim()); return out; };
    const head = split(lines[0]).map(h => h.toLowerCase());
    const col = re => head.findIndex(h => re.test(h));
    const cRef = col(/^(designator|ref|refdes|component|part)/), cPin = col(/^(pin|pin ?number|pad|ball)/), cDelay = col(/delay|ps|time/), cLen = col(/length|len|mm|mil/), cUnit = col(/^unit/);
    if (cRef < 0 || cPin < 0 || (cDelay < 0 && cLen < 0)) fail("The header needs Designator, Pin and Delay (ps) or Length columns.");
    const milHead = cLen >= 0 && /mil/.test(head[cLen]), nsHead = cDelay >= 0 && /\bns\b/.test(head[cDelay]);
    const parts = partsByRef(board), stats = {pins: 0, parts: new Set(), unknown: new Set(), locked: new Set(), skipped: 0};
    for (const l of lines.slice(1)) {
      const c = split(l), ref = c[cRef], pin = c[cPin];
      if (!ref || !pin) { stats.skipped++; continue; }
      const part = parts.get(ref); if (!part) { stats.unknown.add(ref); continue; }
      if (Waffle.locks.is(part)) { stats.locked.add(ref); continue; }
      const unit = cUnit >= 0 ? String(c[cUnit] || "").toLowerCase() : "";
      const d = cDelay >= 0 ? parseFloat(c[cDelay]) : NaN, len = cLen >= 0 ? parseFloat(c[cLen]) : NaN;
      if (Number.isFinite(d)) { part.pinDelays ||= {}; part.pinDelays[pin] = +(nsHead || unit === "ns" ? d * 1000 : d).toFixed(4); }
      if (Number.isFinite(len)) { part.pinLengths ||= {}; part.pinLengths[pin] = +(milHead || unit === "mil" ? len * 0.0254 : unit === "in" ? len * 25.4 : len).toFixed(5); }
      if (!Number.isFinite(d) && !Number.isFinite(len)) { stats.skipped++; continue; }
      stats.pins++; stats.parts.add(ref); o.touched?.push(part);
    }
    globalThis.WaffleLength?.invalidate?.(board);
    return {pins: stats.pins, parts: [...stats.parts].sort(natural), unknown: [...stats.unknown].sort(natural), locked: [...stats.locked].sort(natural), skipped: stats.skipped};
  }

  // ------------------------------------------------------------------ evaluation (Constraint Manager, MCP)
  function measure(board, defs, options = {}) {
    const E = L(), out = [];
    const idx = options.routingIndex || (E?.routingIndex && Array.isArray(board?.items) ? E.routingIndex(board, defs, options) : null);
    const parts = idx?.parts || partsByRef(board);
    const xsOpts = {...options, ...(idx ? {routingIndex: idx} : {revision: options.revision !== undefined ? options.revision : {}, _parts: parts})};
    for (const x of list(board, parts, options.project)) {
      let r = null;
      try { r = E?.xSignalLength?.(board, defs, x, xsOpts) || null; } catch (e) { r = {unrouted: true, reason: e.message}; }
      out.push({name: x.name, from: x.from.ref + "." + x.from.pin, to: x.to.ref + "." + x.to.pin, through: x.through || [], nets: x.nets, classes: x.classes,
        length: r && !r.unrouted ? r.length : null, delay: r && !r.unrouted ? r.delay : null, die: r?.die ?? null, routed: !!r && !r.unrouted, reason: r?.unrouted ? r.reason : null});
    }
    return out;
  }

  // ------------------------------------------------------------------ MCP (headless.js op "xsignals")
  const r4 = v => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 + 0 : v;
  function headless(a, H) {
    const action = a.action || "list";
    const p = action === "list" || action === "plan" || action === "discover" ? H.project() : H.mutable(), doc = H.board(p, a.document_id), defs = H.defsOf(p);
    if (action === "list") {
      const rows = (a.measure === false ? list(doc, null, p).map(x => ({name: x.name, from: x.from.ref + "." + x.from.pin, to: x.to.ref + "." + x.to.pin, through: x.through || [], nets: x.nets, classes: x.classes})) : measure(doc, defs, {project: p}))
        .map(x => ({...x, length: r4(x.length), delay: r4(x.delay)}));
      const f = String(a.filter || "").toLowerCase(), cls = a.class;
      return {document_id: doc.id, units: {length: "mm", delay: "ps"}, classes: classes(doc, p), ...H.page(rows.filter(x => (!f || x.name.toLowerCase().includes(f)) && (!cls || x.classes.includes(cls))), a)};
    }
    if (action === "plan" || action === "wizard") {
      const pl = plan(doc, defs, {from: a.from, to: a.to, preset: a.preset, classPrefix: a.class_prefix, prefix: a.prefix, depth: a.depth, perLoad: a.per_load, project: p});
      const out = {document_id: doc.id, preset: pl.preset, summary: pl.summary, classes: pl.classes, pairs: pl.pairs, rules: pl.rules, topologies: pl.topologies, unmatched: pl.unmatched,
        xsignals: pl.xSignals.map(x => ({name: x.name, from: x.from.ref + "." + x.from.pin, to: x.to.ref + "." + x.to.pin, through: x.through, nets: x.nets, class: x.class || null, role: x.role}))};
      if (action === "plan") return out;
      const res = apply(doc, pl, {rules: a.rules !== false, project: p});
      H.touched();
      return {...out, applied: res};
    }
    if (action === "add") { const r = add(doc, a.xsignals || [], a.class, p); H.touched(); return {document_id: doc.id, ...r}; }
    if (action === "remove") { const r = remove(doc, a.names || [], p); H.touched(); return {document_id: doc.id, ...r}; }
    if (action === "set_class") { const m = setClass(doc, a.class, a.names || [], !!a.append, p); H.touched(); return {document_id: doc.id, class: a.class, members: m}; }
    if (action === "discover") return {document_id: doc.id, xsignals: discover(doc, defs, a.from, a.to, {depth: a.depth, project: p})};
    if (action === "import_pin_delays") { const r = importPinDelays(doc, a.csv || a.text || ""); H.touched(); return {document_id: doc.id, ...r}; }
    fail("Unknown xsignals action " + action + ". Use list, plan, wizard, add, remove, set_class, discover or import_pin_delays.");
  }

  // ------------------------------------------------------------------ wizard dialog
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, title, variant = "secondary", size = null) {
    const b = el("button", text, "ui-button");
    b.dataset.variant = variant;
    if (size) b.dataset.size = size;
    b.type = "button";
    b.onclick = fn;
    if (title) b.title = title;
    return b;
  }
  function topologySvg(sourceRef, loadRefs, preset) {
    const NS = "http://www.w3.org/2000/svg";
    const s = (tag, attrs, txt) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, String(v));
      if (txt != null) n.textContent = txt;
      return n;
    };
    const svg = s("svg", {viewBox: "0 0 264 68", "aria-hidden": "true"});
    const src = (sourceRef || "Source").slice(0, 8);
    const l1 = (loadRefs[0] || "Load 1").slice(0, 10);
    const l2 = loadRefs[1] ? loadRefs[1].slice(0, 10) : loadRefs.length > 2 ? "+" + (loadRefs.length - 1) + " more" : "";
    const multi = !!l2;
    svg.append(
      s("rect", {x: 6, y: 17, width: 58, height: 34, rx: 4, fill: "var(--tint-accent)", stroke: "var(--accent)", "stroke-width": 1.2}),
      s("text", {x: 35, y: 31, "text-anchor": "middle", "font-size": 9.5, "font-weight": 600, fill: "var(--accent-text)", "font-family": "var(--font-ui)"}, src),
      s("text", {x: 35, y: 43, "text-anchor": "middle", "font-size": 8, fill: "var(--muted)", "font-family": "var(--font-ui)"}, "Source"),
      s("line", {x1: 64, y1: 34, x2: 102, y2: 34, stroke: "var(--accent)", "stroke-width": 1.5}),
      s("rect", {x: 102, y: 25, width: 46, height: 18, rx: 3, fill: "var(--surface)", stroke: "var(--line-strong)", "stroke-width": 1.1}),
      s("text", {x: 125, y: 37, "text-anchor": "middle", "font-size": 8.5, "font-weight": 600, fill: "var(--ink)", "font-family": "var(--font-ui)"}, "Series"),
      s("line", {x1: 148, y1: 34, x2: 186, y2: multi ? 22 : 34, stroke: "var(--accent)", "stroke-width": 1.5})
    );
    if (multi) {
      const dash = preset?.topology ? "2.5 2" : "none";
      svg.append(
        s("line", {x1: 168, y1: 28, x2: 168, y2: 50, stroke: "var(--accent)", "stroke-width": 1.2, "stroke-dasharray": dash}),
        s("line", {x1: 168, y1: 50, x2: 186, y2: 50, stroke: "var(--accent)", "stroke-width": 1.2, "stroke-dasharray": dash}),
        s("rect", {x: 186, y: 10, width: 72, height: 23, rx: 4, fill: "var(--surface)", stroke: "var(--line-strong)", "stroke-width": 1.1}),
        s("text", {x: 222, y: 25, "text-anchor": "middle", "font-size": 9, "font-weight": 600, fill: "var(--ink)", "font-family": "var(--font-ui)"}, l1),
        s("rect", {x: 186, y: 39, width: 72, height: 22, rx: 4, fill: "var(--surface)", stroke: "var(--line-strong)", "stroke-width": 1.1}),
        s("text", {x: 222, y: 53, "text-anchor": "middle", "font-size": 9, "font-weight": 600, fill: "var(--ink)", "font-family": "var(--font-ui)"}, l2)
      );
    } else {
      svg.append(
        s("rect", {x: 186, y: 20, width: 72, height: 28, rx: 4, fill: "var(--surface)", stroke: "var(--line-strong)", "stroke-width": 1.1}),
        s("text", {x: 222, y: 37, "text-anchor": "middle", "font-size": 9.5, "font-weight": 600, fill: "var(--ink)", "font-family": "var(--font-ui)"}, l1)
      );
    }
    return svg;
  }
  let dlg = null;
  const val = v => typeof v === "function" ? v() : v;
  // The board as it is now: the project can come back as new objects while the dialog is open.
  function boardNow(host, id) {
    const project = val(host.project), board = project.documents.find(d => d.id === id);
    return board && {project, board, defs: val(host.defs)};
  }
  async function open(host) {
    if (dlg?.open) { dlg.focus?.(); return dlg; }
    let project = val(host.project), board = Waffle.currentBoard(project, val(host.doc)), defs = val(host.defs);
    if (!board) { host.info?.("Open a board layout first."); return null; }
    const owner = typeof host.project === "function" ? WaffleProjectSession.capture(host, {document: true, object: false}) : host.isCurrent;
    const K = await WaffleLazy.need("WaffleUIKit");
    if (owner?.() === false || dlg?.open) return dlg;
    const active = () => {
      const now = dialog.open && owner?.() !== false && boardNow(host, board.id);
      if (now) ({project, board, defs} = now);
      return !!now;
    };
    const parts = [...partsByRef(board).values()].sort((a, b) => natural(a.ref, b.ref));
    const ics = parts.filter(p => Object.keys(p.pinNets || {}).length >= 8);
    const pool = ics.length ? ics : parts;

    // Rail: the interface and its topology, the endpoints, the loads and the rules.
    const tolBadge = K.badge("");
    const preset = K.select(Object.entries(PRESETS).map(([k, v]) => [k, v.label]), {value: "ddr4", label: "Interface"});
    const topoBox = el("div", null, "xs-topo");
    const from = K.select(pool.map(p => [p.ref, p.ref + (p.value ? " · " + p.value : "")]), {label: "Source",
      value: (ics.slice().sort((a, b) => Object.keys(b.pinNets || {}).length - Object.keys(a.pinNets || {}).length)[0] || parts[0])?.ref || ""});
    const loadsCount = K.count(0);
    const toggleAll = K.button("Select all", {variant: "quiet", size: "sm", run: () => {
      const boxes = [...loadsList.querySelectorAll('input[type="checkbox"]')];
      const allOn = boxes.length && boxes.every(b => b.checked);
      for (const b of boxes) b.checked = !allOn;
      preview();
    }});
    const loadsList = el("div", null, "xs-loads"); loadsList.setAttribute("role", "group"); loadsList.setAttribute("aria-label", "Load components");
    const selectedLoads = () => [...loadsList.querySelectorAll('input[type="checkbox"]:checked')].map(b => b.value);
    function fillTo() {
      const prev = new Set(selectedLoads());
      loadsList.replaceChildren(...pool.filter(p => p.ref !== from.value).map((p, idx) => {
        const row = K.checkbox(p.ref + (p.value ? " · " + p.value : ""), {checked: prev.size ? prev.has(p.ref) : idx === 0, onChange: preview});
        row.querySelector("input").value = p.ref;
        return row;
      }));
    }
    fillTo();
    const prefix = K.field({placeholder: "DDR4_", label: "Class prefix"});
    const rules = K.checkbox("Add matching and topology rules", {checked: true, onChange: preview}), rulesBox = rules.querySelector("input");
    // (One block in the rail: the sections keep the library's spacing between them, not the rail's gap as well.)
    const side = el("div", null, "ui-workspace-controls"), sections = el("div");
    side.append(sections);
    sections.append(K.section("Topology", {actions: [tolBadge]}, K.propRow("Interface", preset), topoBox),
      K.section("Endpoints", {}, K.propRow("Source", from)),
      K.section("Loads", {actions: [loadsCount, toggleAll]}, loadsList),
      K.section("Rules", {}, K.propRow("Class prefix", prefix), K.propRow("", rules)));

    // Stage: the paths found, the classes they fall in and the rules they bring.
    const xsBadge = K.badge("0 xSignals"), clsBadge = K.badge("0 classes");
    const statusSr = el("span", "", "visually-hidden"); statusSr.setAttribute("role", "status");
    const out = el("div", null, "xs-preview");
    const rulesSummary = el("div"); rulesSummary.hidden = true;
    const stage = el("div", null, "ui-workspace-stage");
    stage.append(K.section("Discovered paths", {actions: [xsBadge, clsBadge]}, out, statusSr), rulesSummary);
    const body = el("div", null, "ui-split-workspace");
    body.append(side, stage);

    let current = null;
    const create = {label: "Create xSignals", role: "primary", title: "Write the xSignals, classes and rules to the board", run: () => {
      if (!current?.xSignals.length || !active()) return false;
      const shown = JSON.stringify(current);
      preview();
      if (JSON.stringify(current) !== shown) { statusSr.textContent = "The board changed. Review the changes again."; host.info?.(statusSr.textContent); return false; }
      let res = null;
      try {
        if (host.edit(() => { res = apply(board, current, {rules: rulesBox.checked, project}); }, undefined, applyHint(board)) === false) return false;
      } catch (e) { statusSr.textContent = e.message; return false; }
      host.info?.("Created " + res.added + (res.added === 1 ? " xSignal" : " xSignals") + " (" + res.updated + " updated) in " + res.classes + (res.classes === 1 ? " class" : " classes") + (res.rules ? ", " + res.rules + (res.rules === 1 ? " rule" : " rules") : "") + ".");
      host.invalidate?.();
    }};
    const importDelays = {label: "Import pin delays…", role: "utility", title: "Package pin delays (CSV: Designator, Pin, Delay ps or Length mm)", run: async () => {
      try {
        if (!active()) return false;
        const f = await (host.pickFile || globalThis.WaffleIO?.pickFile)?.([".csv", ".tsv", ".txt"]);
        const text = typeof f === "string" ? f : await f?.text?.();
        if (!text || !active()) return false;
        const touched = [];
        let r;
        if (host.edit(() => { r = importPinDelays(board, text, {touched}); }, undefined, () => [{doc: board, items: touched}]) === false) return false;
        preview();
        const msg = "Imported " + r.pins + (r.pins === 1 ? " pin delay" : " pin delays") + " for " + r.parts.length + (r.parts.length === 1 ? " part" : " parts") + Waffle.locks.kept(r.locked.length) + (r.unknown.length ? "; unknown: " + r.unknown.join(", ") : "") + ".";
        statusSr.textContent = msg; host.info?.(msg);
      } catch (e) { if (active()) { statusSr.textContent = e.message; host.info?.(e.message); } }
      return false;
    }};

    const noPaths = text => K.empty({title: text || "No paths found between these components",
      text: text ? undefined : "Check that the selected source and load components share nets or series passives from the schematic.", centred: true});
    function preview() {
      const p = PRESETS[preset.value] || PRESETS.ddr4;
      tolBadge.textContent = p.basis === "delay" ? "±" + p.lane + " ps match" : "±" + Waffle.units.format(p.lane * 0.15, project.units, project.units === "mil" ? 1 : 2) + " match";
      prefix.placeholder = p.label.replace(/\W/g, "") + "_";
      const sel = selectedLoads();
      loadsCount.textContent = String(sel.length);
      const boxes = [...loadsList.querySelectorAll('input[type="checkbox"]')];
      toggleAll.textContent = boxes.length && boxes.every(b => b.checked) ? "Clear" : "Select all";
      topoBox.replaceChildren(topologySvg(from.value, sel, p));
      rulesSummary.hidden = true; rulesSummary.replaceChildren();
      const button = create.button;
      try {
        current = plan(board, defs, {preset: preset.value, from: from.value, to: sel, classPrefix: prefix.value || undefined, project});
        const clsCount = Object.keys(current.classes).length;
        xsBadge.textContent = current.xSignals.length + " xSignal" + (current.xSignals.length === 1 ? "" : "s");
        if (current.xSignals.length) xsBadge.dataset.tone = "accent";
        else delete xsBadge.dataset.tone;
        clsBadge.textContent = clsCount + " class" + (clsCount === 1 ? "" : "es");
        statusSr.textContent = current.summary;
        if (button) { button.disabled = !current.xSignals.length; button.textContent = current.xSignals.length ? "Create " + current.xSignals.length + (current.xSignals.length === 1 ? " xSignal" : " xSignals") : "Create xSignals"; }
        if (!current.xSignals.length) out.replaceChildren(noPaths());
        else {
          const table = el("table", null, "ui-table"), thead = el("thead"), tr = el("tr");
          table.dataset.flush = "";
          for (const h of ["Class", "xSignal", "From", "To", "Through"]) tr.append(el("th", h));
          thead.append(tr); table.append(thead);
          const tbody = el("tbody");
          for (const x of current.xSignals.slice(0, 600)) {
            const r = el("tr"), cTd = el("td");
            if (x.class) cTd.append(K.badge(x.class)); else cTd.textContent = "—";
            r.append(cTd, el("td", x.name), el("td", x.from.ref + "." + x.from.pin), el("td", x.to.ref + "." + x.to.pin), el("td", (x.through || []).join(", ") || "—"));
            tbody.append(r);
          }
          table.append(tbody); out.replaceChildren(table);
        }
        if (current.rules.length && rulesBox.checked) {
          const ul = el("ul", null, "xs-rules");
          for (const r of current.rules) ul.append(el("li", r.name + ": " + (r.type === "matchedDelays" ? "Matched Delays ±" + r.tolerance + " ps" + (r.withinPair ? ", pairs ±" + r.pairTolerance + " ps" : "") : r.type === "relativeDelay" ? "Relative Delay " + r.minOffset + " to " + r.maxOffset + " ps" : r.type === "matchedLengths" ? "Matched Lengths ±" + Waffle.units.format(r.tolerance, project.units) : "Routing Topology " + r.topology + ", max stub " + Waffle.units.format(r.maxStub, project.units))));
          rulesSummary.append(K.section("Rules to create", {}, ul));
          rulesSummary.hidden = false;
        }
      } catch (e) {
        current = null;
        xsBadge.textContent = "0 xSignals"; delete xsBadge.dataset.tone; clsBadge.textContent = "0 classes";
        statusSr.textContent = e.message;
        if (button) { button.disabled = true; button.textContent = "Create xSignals"; }
        out.replaceChildren(noPaths(e.message));
      }
    }
    preset.onchange = preview; from.onchange = () => { fillTo(); preview(); }; prefix.oninput = preview;
    preview();
    // Enter in a field changes it, never creates.
    create.default = false;
    const dialog = dlg = WaffleShell.dialog({title: "xSignals · " + board.name, label: "xSignals", size: "large", height: 640, labelWidth: 120, className: "xs-dialog",
      body: [body], initialFocus: preset, actions: [importDelays, {label: "Cancel", role: "dismiss"}, create], onClose: () => { if (dlg === dialog) dlg = null; }});
    preview();
    return dlg;
  }
  let H = null;
  function install(host) {
    if (H === host) return;
    H = host;
    host.registerAction("xsignal-wizard", () => open(host));
  }
  if (typeof document !== "undefined" && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);

  return Object.freeze({PRESETS, list, classes, netsOf, add, remove, setClass, discover, classify, plan, apply, addRules, isXsRule, members, ruleGroups, drc, firstAt, importPinDelays, measure, headless, open, install});
})();
