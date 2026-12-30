// SPICE Simulation: a first-party extension running in a sandboxed worker with no network,
// through the public API. Benches and model assignments are reviewed project edits.
let S = null, X = null, MD = null, V = null, PW = null;
const lib = () => { S ||= require("./spice.js"); X ||= require("./export.js"); MD ||= require("./models.js"); PW ||= require("./power.js"); };
const vendor = () => (V ||= require("./vendor.js"));
const PANEL = "waffle.spice", MAX_TRACES = 8, PLOT_POINTS = 1200, MAX_ROWS = 400;
const ANALYSES = [["op", "Operating point"], ["dc", "DC sweep"], ["ac", "AC"], ["tran", "Transient"], ["noise", "Noise"]];
const ENGINES = {builtin: "Built-in", auto: "Auto", "ngspice-wasm": "ngspice (WASM)", ngspice: "ngspice", ltspice: "LTspice"};
const MC_MODES = {off: "Off", gaussian: "Gaussian (3σ)", uniform: "Uniform", worstcase: "Worst case"};
const METHODS = {trap: "Trapezoidal", be: "Backward Euler"};
const SRC_CHOICES = ["datasheet", "user", "derived", "default", "ai"];
const byLabel = (map, v, fallback) => Object.keys(map).find(k => k === v || map[k] === v) ?? fallback;
const engineId = v => Object.keys(ENGINES).find(k => k === v || ENGINES[k] === v || k === String(v).toLowerCase().replace(/\s+/g, "-")) || null;
const defaults = () => ({
  analysis: "tran", tran: {tstep: "10u", tstop: "5m", method: "trap", fourFreq: ""},
  ac: {sweep: "dec", points: 20, fstart: "10", fstop: "1meg"},
  dc: {source: "", start: "0", stop: "5", step: "50m"},
  noise: {outPos: "", outNeg: "0", source: "", sweep: "dec", points: 20, fstart: "10", fstop: "1meg"},
  temp: "27", stepCard: "", measCards: "", mcMode: "off", mcRuns: 20, mcSeed: 1,
  probes: [], engine: "builtin", bench: null, name: "Test bench"
});

const cols = (...defs) => defs.map(([key, title, align, type]) => ({key, title, ...(align ? {align} : {}), ...(type ? {type} : {})}));
const hdr = text => ({type: "heading", text});
const txt = (text, extra) => ({type: "text", text, ...extra});
const btns = items => ({type: "buttons", items});
const tbl = (columns, rows, extra) => ({type: "table", columns, rows, ...extra});
const fld = (key, label, value, extra) => ({key, label, type: "string", value, ...extra});
const safeFile = n => String(n).replace(/[\\/:*?"<>|]+/g, "-").slice(0, 80);

exports.activate = function (api, context) {
  const st = {...defaults(), benches: [], project: null, showNetlist: false, design: null, result: null, error: null, errorRefs: [], view: null, wizard: null, input: null};
  let generation = 0, refreshTimer = null, saving = false, paintQueue = Promise.resolve(), paintRequest = 0;
  const painted = new Map(), paintTimes = [];
  // What is entered in a form stays while the design changes. A command that uses or sets the values behind a form makes it
  // another form, which shows them.
  const forms = {bench: 0, probes: 0, view: 0, wizard: 0};
  const setProbes = nets => { st.probes = nets.slice(0, 50); forms.probes++; };

  const clearResult = (bump = false, dropWizard = false) => {
    if (bump) generation++;
    st.result = null; st.lastPowerLoss = null; st.view = null; st.error = null; st.errorRefs = [];
    if (dropWizard) st.wizard = null;
  };
  const applyFields = (values = {}) => {
    forms.bench++;
    const into = st[st.analysis];
    if (into) for (const k of Object.keys(into)) if (values[k] != null) into[k] = k === "points" ? Number(values[k]) : k === "method" ? byLabel(METHODS, String(values[k]), String(values[k])) : String(values[k]);
    if (values.name != null) st.name = String(values.name).trim().slice(0, 120);
    for (const k of ["temp", "stepCard", "measCards"]) if (values[k] != null) st[k] = String(values[k]).trim();
    if (values.mcMode != null) st.mcMode = byLabel(MC_MODES, String(values.mcMode), "off");
    if (values.mcRuns != null && Number.isFinite(Number(values.mcRuns))) st.mcRuns = Math.max(1, Math.min(500, Math.round(Number(values.mcRuns))));
    if (values.mcSeed != null && Number.isFinite(Number(values.mcSeed))) st.mcSeed = Math.round(Number(values.mcSeed));
    if (values.engine != null) {
      const id = engineId(values.engine) || String(values.engine).toLowerCase().replace("-", "");
      if (!Object.hasOwn(ENGINES, id)) throw Error("Unknown SPICE engine.");
      st.engine = id;
    }
  };
  function selectBench(bench) {
    Object.assign(st, defaults()); forms.bench++; forms.probes++;
    clearResult(true, true);
    if (!bench) return;
    st.bench = bench; st.name = bench.name || "Test bench";
    st.engine = Object.hasOwn(ENGINES, bench.engine) ? bench.engine : "builtin";
    const a = bench.analyses?.[0] || {}, kind = a.type || a.kind;
    if (ANALYSES.some(([k]) => k === kind)) { st.analysis = kind; applyFields(a); }
    applyFields({temp: bench.temp, stepCard: bench.stepCard, measCards: bench.measCards, mcMode: bench.mcMode, mcRuns: bench.mcRuns, mcSeed: bench.mcSeed});
    if (Array.isArray(bench.probes)) setProbes(bench.probes.filter(n => typeof n === "string"));
  }
  async function syncBenches() {
    const [info, simulation] = await Promise.all([api.project.info(), api.simulation.get()]);
    const key = JSON.stringify([info.name, info.documents[0]?.id]);
    st.benches = simulation.benches || [];
    if (key !== st.project) {
      st.project = key; st.design = null; st.input = null;
      selectBench(st.benches.find(b => typeof b?.id === "string"));
      if (painted.size) await drawProbes();
    }
  }
  async function saveBench(values) {
    if (saving) throw Error("A bench is already waiting for review.");
    saving = true;
    try {
      await syncBenches(); applyFields(values);
      if (!st.name) throw Error("Enter a name for the test bench.");
      analysisSpec();
      const before = st.bench, other = st.benches.find(b => b?.id === before?.id);
      if (before && JSON.stringify(before) !== JSON.stringify(other)) throw Error("This bench changed. Reopen it before saving.");
      const id = before?.id || ("spice-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10));
      const owner = st.project, existing = Array.isArray(before?.analyses) ? before.analyses : [], prior = existing[0];
      const bench = {
        ...before, id, name: st.name, engine: st.engine, probes: st.probes,
        temp: st.temp, stepCard: st.stepCard, measCards: st.measCards, mcMode: st.mcMode, mcRuns: st.mcRuns, mcSeed: st.mcSeed,
        analyses: [{...((prior?.type || prior?.kind) === st.analysis ? prior : {}), type: st.analysis, ...st[st.analysis]}, ...existing.slice(1)]
      };
      const benches = before ? st.benches.map(b => b?.id === id ? bench : b) : [...st.benches, bench];
      const reply = await api.proposals.propose([{target: "project", path: ["simulation", "benches"], value: benches}], {label: "Save SPICE bench " + st.name});
      if (owner === st.project && (reply.applied || reply.unchanged)) { st.benches = benches; if (st.bench === before) st.bench = bench; }
      if (reply.applied) await refresh(); else await render();
      return reply;
    } finally { saving = false; }
  }

  // ---------------------------------------------------------------- design → netlist
  async function design() {
    lib();
    const [info, netlist] = await Promise.all([api.project.info(), api.project.netlist({format: "json"})]);
    const parts = [];
    for (const doc of info.documents.filter(d => d.kind === "schematic"))
      parts.push(...await api.items.list({doc: doc.id, kind: "part", fields: ["id", "ref", "value", "def", "unit", "part", "parameters", "dnp", "doNotPopulate", "populate", "fitted", "sim"]}));
    const defs = await api.defs.list({fields: ["id", "name", "parameters", "category", "package", "generic", "sim", "spiceModel", "models"]});
    const sch = new Set((netlist.components || []).map(c => c.id)), schParts = parts.filter(p => sch.has(p.id));
    let fitted = {}, variant = null, overrides = null;
    const names = new Set();
    for (const p of [...schParts, ...defs]) for (const k of Object.keys(p.parameters || {})) if (X.isSimParam(k)) names.add(k.toUpperCase().replace(/[_\s]+/g, " "));
    try {
      const r = await api.bom({source: "schematic", showDnp: true, groupBy: [], columns: ["designator", "dnp", ...[...names].map(n => "p:" + n)]});
      variant = r.variant || null; overrides = {};
      for (const row of r.rows || []) {
        const ref = String(row[0]).toUpperCase();
        if (row[1]) fitted[ref] = false;
        const o = {}; [...names].forEach((n, i) => { if (row[i + 2] !== "" && row[i + 2] != null) o[n] = row[i + 2]; });
        if (Object.keys(o).length) overrides[ref] = o;
      }
    } catch {
      for (const p of schParts) if (p.dnp === true || p.doNotPopulate === true || p.populate === false || p.fitted === false || /^(dnp|dni|dnf)$/i.test(String(p.value || "").trim())) fitted[String(p.ref).toUpperCase()] = false;
    }
    const simModels = {};
    try {
      const simInfo = await api.simulation.get();
      for (const m of (simInfo.models || []).filter(x => x.kind === "spice")) {
        const full = await api.simulation.model(m.key);
        if (full?.text) { simModels[m.key] = full.text; if (m.sha256) simModels[m.sha256] = full.text; }
      }
    } catch {}
    return {title: info.name, netlist, parts: schParts, defs, fitted, variant, overrides, simModels};
  }
  function analysisSpec() {
    lib();
    const a = st.analysis, need = (v, what) => { const n = S.num(v); if (!Number.isFinite(n)) throw Error(what + " \"" + v + "\" is not a number (use SPICE suffixes: 10u, 2.2k, 1meg)."); return n; };
    if (a === "op") return {type: "op"};
    if (a === "tran") {
      const spec = {type: "tran", tstep: need(st.tran.tstep, "Step"), tstop: need(st.tran.tstop, "Stop time"), method: st.tran.method};
      if (String(st.tran.fourFreq || "").trim()) {
        const f0 = need(st.tran.fourFreq, "Fourier fundamental");
        if (!(f0 > 0)) throw Error("Fourier fundamental frequency must be positive.");
        const sigs = (st.probes.length ? st.probes : Object.values(st.design?.out.nodeMap || {}).slice(0, 1)).map(n => "v(" + (st.design?.out.nodeOf ? st.design.out.nodeOf(n) : n) + ")");
        if (sigs.length) spec.four = {freq: f0, signals: sigs};
      }
      return spec;
    }
    if (a === "ac") return {type: "ac", sweep: st.ac.sweep, points: need(st.ac.points, "Points"), fstart: need(st.ac.fstart, "Start frequency"), fstop: need(st.ac.fstop, "Stop frequency")};
    if (a === "noise") {
      if (!st.noise.source) throw Error("Choose an input source for noise analysis.");
      const outPos = st.noise.outPos || st.probes[0] || Object.values(st.design?.out.nodeMap || {})[0] || "";
      if (!outPos) throw Error("Choose an output node for noise analysis.");
      const mapNode = n => (st.design?.out.nodeOf ? st.design.out.nodeOf(n) : n);
      const outNegRaw = String(st.noise.outNeg || "").trim();
      return {type: "noise", outPos: mapNode(outPos), outNeg: !outNegRaw || outNegRaw === "0" ? "0" : mapNode(outNegRaw), source: st.noise.source,
        sweep: st.noise.sweep, points: need(st.noise.points, "Points"), fstart: need(st.noise.fstart, "Start frequency"), fstop: need(st.noise.fstop, "Stop frequency")};
    }
    if (!st.dc.source) throw Error("Choose a source to sweep.");
    return {type: "dc", source: st.dc.source, start: need(st.dc.start, "Start"), stop: need(st.dc.stop, "Stop"), step: need(st.dc.step, "Step")};
  }
  const analysisSpecSafe = () => { try { return analysisSpec(); } catch { return null; } };
  function extraDirectives(src = st, existing = []) {
    const dirs = [], has = re => existing.some(d => re.test(d));
    const t = String(src.temp ?? "").trim(), sc = String(src.stepCard ?? "").trim();
    if (t && t !== "27" && !has(/^\.temp\b/i)) dirs.push(".temp " + t);
    if (sc && !has(/^\.step\b/i)) dirs.push(/^\.step\b/i.test(sc) ? sc : ".step " + sc);
    for (const raw of String(src.measCards ?? "").split(/\r?\n|;/)) { const s = raw.trim(); if (s) dirs.push(/^\.meas/i.test(s) ? s : ".meas " + s); }
    return dirs;
  }
  function buildNetlist(d, analysis, extraDirs) {
    const dirs = extraDirs !== undefined ? (Array.isArray(extraDirs) ? extraDirs : extraDirs ? [extraDirs] : []) : extraDirectives();
    const out = X.exportNetlist({...d, analysis, probes: st.probes, directives: dirs});
    st.input = d; st.title = d.title;
    const sources = out.elements.map(e => e.line.split(/\s+/)[0]).filter(n => /^[VI]/i.test(n));
    st.design = {variant: d.variant, out, sources};
    if (!st.dc.source || !sources.includes(st.dc.source)) st.dc.source = sources[0] || "";
    if (!st.noise.source || !sources.includes(st.noise.source)) st.noise.source = sources[0] || "";
    if (!st.noise.outPos) st.noise.outPos = st.probes[0] || Object.values(out.nodeMap).find(n => !/^NC_|^Net/i.test(n)) || "";
    return out;
  }
  const netlist = async (analysis, extraDirs) => { lib(); return buildNetlist(await design(), analysis, extraDirs); };

  // ---------------------------------------------------------------- simulation & probe decorations
  async function solve(engine, text, an, out, simOpts = {}) {
    const opts = {missing: "skip", partTolerances: out?.partTolerances, ...simOpts};
    if (engine === "builtin") return S.simulate(text, an, opts);
    if (engine === "ngspice-wasm") return require("./ngspice-wasm.js").run(api, text, an, out, opts);
    if (engine === "auto") {
      const wasm = require("./ngspice-wasm.js");
      if (await wasm.available(api)) { try { return await wasm.run(api, text, an, out, opts); } catch {} }
      return S.simulate(text, an, opts);
    }
    return require("./external.js").run(api, engine, text, an, out);
  }
  async function run() {
    lib(); clearTimeout(refreshTimer);
    const token = ++generation, engine = st.engine;
    st.error = null; st.errorRefs = [];
    try {
      const d = await design();
      if (token !== generation) return {error: "The bench changed during the run."};
      buildNetlist(d, null);
      const an = analysisSpec(), out = buildNetlist(d, an);
      if (token !== generation) return {error: "The bench changed during the run."};
      const mc = st.mcMode !== "off" ? {distribution: st.mcMode, runs: st.mcRuns, seed: st.mcSeed} : null;
      const res = await solve(engine, out.text, an, out, mc ? {monteCarlo: mc} : {});
      if (token !== generation) return {error: "The bench changed during the run."};
      st.result = {res, an, engine: res.engine || engine, deck: out.text, out, nodeMap: out.nodeMap, nodeOf: out.nodeOf,
        powerLoss: res.type === "tran" ? safePowerLoss(res, out) : null};
      st.view = initialView(res); forms.view++;
    } catch (e) {
      if (token !== generation) return {error: "The bench changed during the run."};
      st.error = e.message; st.errorRefs = e.refs || []; st.result = null; st.view = null;
    }
    await drawProbes(); await render();
    return st.result ? {analysis: st.result.an.type, points: st.result.res.x?.length || 0, warnings: st.result.res.warnings.length} : {error: st.error};
  }
  function drawProbes(focus) {
    const request = ++paintRequest;
    paintQueue = paintQueue.then(async () => {
      if (request !== paintRequest) return;
      const selected = new Set(st.probes), result = st.result, nodes = result?.res.type === "op" ? result.res.nodes : null, sheets = new Map();
      if (st.input && (selected.size || nodes)) {
        const parts = new Map(st.input.parts.map(p => [p.id, p]));
        const readings = nodes && new Map(Object.entries(nodes).map(([n, v]) => [result.nodeMap[n] || n, v]));
        for (const c of st.input.netlist.components) {
          const part = parts.get(c.id); let nets = sheets.get(c.sheet);
          for (const pin of c.pins) {
            if (!pin.net || /^NC_/.test(pin.net) || nets?.has(pin.net) || pin.unit && pin.unit !== (part?.unit || part?.part || 1)) continue;
            const probed = selected.has(pin.net), volts = readings && (X.GROUND.test(pin.net) ? 0 : readings.get(pin.net));
            if (!probed && !Number.isFinite(volts)) continue;
            if (!nets) sheets.set(c.sheet, nets = new Map());
            if (nets.size >= 2000 && !probed) continue;
            nets.set(pin.net, {kind: "probe", text: pin.net.slice(0, 88) + (Number.isFinite(volts) ? "  " + S.eng(volts, "V") : ""), anchor: {id: c.id, pin: String(pin.number)}, tone: probed ? "accent" : "info"});
          }
        }
      }
      let ids = [...sheets.keys()];
      if (ids.length > 32) {
        const active = focus || (await api.documents.active()).id;
        ids = ids.filter(id => id !== active);
        if (sheets.has(active)) ids.unshift(active);
        ids = ids.slice(0, 32);
      }
      if (!ids.length && painted.size) { await api.ui.decorations.clear(); painted.clear(); return; }
      for (const id of painted.keys()) if (!ids.includes(id)) { await api.ui.decorations.clear(id); painted.delete(id); }
      for (const id of ids) {
        let items = [...sheets.get(id).values()];
        if (items.length > 2000) items = items.filter(it => it.tone === "accent").concat(items.filter(it => it.tone !== "accent")).slice(0, 2000);
        const signature = JSON.stringify(items);
        if (painted.get(id) === signature) continue;
        const now = Date.now();
        while (paintTimes.length && now - paintTimes[0] >= 1000) paintTimes.shift();
        if (paintTimes.length >= 20) await new Promise(resolve => setTimeout(resolve, 1010 - (now - paintTimes[0])));
        if (request !== paintRequest) return;
        await api.ui.decorations.set(id, items);
        paintTimes.push(Date.now()); painted.set(id, signature);
      }
    }).catch(e => api.log(e.message));
    return paintQueue;
  }
  function safePowerLoss(res, circuit, opts = {}) {
    try { return PW.integratePower(res, circuit, opts); } catch { return null; }
  }
  function traces(res) {
    const want = st.probes.length ? st.probes : Object.values(st.result.nodeMap).filter(n => !/^NC_|^Net/i.test(n)).slice(0, 4), out = [];
    for (const net of want) {
      const node = st.result.nodeOf(net), s = node === "0" ? null : S.signal(res, "v(" + node + ")");
      if (s) out.push({name: net, s});
      if (out.length >= MAX_TRACES) break;
    }
    return out;
  }

  // ---------------------------------------------------------------- waveform viewer
  const isLog = res => res.type === "ac" || res.type === "noise";
  const ax = (res, x) => (isLog(res) ? Math.log10(x) : x), unax = (res, u) => (isLog(res) ? 10 ** u : u);
  function initialView(res) {
    if (res.type === "op" || !res.x.length) return null;
    const lo = Math.min(res.x[0], res.x[res.x.length - 1]), hi = Math.max(res.x[0], res.x[res.x.length - 1]), a = ax(res, lo), b = ax(res, hi);
    return {lo, hi, a: unax(res, a + (b - a) * 0.25), b: unax(res, a + (b - a) * 0.75)};
  }
  function setViewAxis(r, v, full, x0, x1) {
    const f0 = ax(r, full.lo), f1 = ax(r, full.hi);
    x0 = Math.max(f0, x0); x1 = Math.min(f1, x1);
    if (x1 - x0 > (f1 - f0) * 1e-6) { v.lo = unax(r, x0); v.hi = unax(r, x1); }
  }
  function viewAction(action) {
    const r = st.result?.res, v = st.view; if (!r || !v) return;
    const full = initialView(r), a = ax(r, v.lo), b = ax(r, v.hi), span = b - a, mid = (a + b) / 2;
    if (action === "in") setViewAxis(r, v, full, mid - span / 4, mid + span / 4);
    else if (action === "out") setViewAxis(r, v, full, mid - span, mid + span);
    else if (action === "left") { const d = Math.min(span / 2, a - ax(r, full.lo)); setViewAxis(r, v, full, a - d, b - d); }
    else if (action === "right") { const d = Math.min(span / 2, ax(r, full.hi) - b); setViewAxis(r, v, full, a + d, b + d); }
    else if (action === "fit") { v.lo = full.lo; v.hi = full.hi; }
    else if (action === "cursors") { const c0 = Math.min(ax(r, v.a), ax(r, v.b)), c1 = Math.max(ax(r, v.a), ax(r, v.b)); if (c1 > c0) setViewAxis(r, v, full, c0, c1); }
    else if (action === "center") { v.a = unax(r, a + span / 3); v.b = unax(r, a + span * 2 / 3); }
  }
  function decimate(xs, ys, lo, hi) {
    const idx = [];
    for (let i = 0; i < xs.length; i++) {
      const x = xs[i], prev = xs[i - 1], next = xs[i + 1];
      if ((x >= lo && x <= hi) || (x < lo && (prev >= lo || next >= lo)) || (x > hi && (prev <= hi || next <= hi))) idx.push(i);
    }
    if (idx.length <= PLOT_POINTS) return {x: idx.map(i => xs[i]), y: idx.map(i => ys[i])};
    const x = [], y = [], per = Math.ceil(idx.length / (PLOT_POINTS / 2));
    for (let k = 0; k < idx.length; k += per) {
      let mn = idx[k], mx = idx[k];
      for (let j = k; j < Math.min(idx.length, k + per); j++) { if (ys[idx[j]] < ys[mn]) mn = idx[j]; if (ys[idx[j]] > ys[mx]) mx = idx[j]; }
      for (const i of mn < mx ? [mn, mx] : mn > mx ? [mx, mn] : [mn]) { x.push(xs[i]); y.push(ys[i]); }
    }
    return {x, y};
  }
  function xUnit(res, lo, hi) {
    if (isLog(res)) return {k: 1, label: "Frequency (Hz)", u: "Hz"};
    const span = Math.max(Math.abs(lo), Math.abs(hi)), base = res.type === "tran" ? "s" : /^i/i.test(res.xName) ? "A" : "V";
    const [k, p] = [[1, ""], [1e3, "m"], [1e6, "µ"], [1e9, "n"], [1e12, "p"]].find(([s]) => span * s >= 1) || [1e12, "p"];
    return {k, label: (res.type === "tran" ? "Time" : res.xName) + " (" + p + base + ")", u: base};
  }
  function plot(res, title, yLabel, list, view) {
    const xu = xUnit(res, view.lo, view.hi);
    const series = list.map(t => { const d = decimate(res.x, t.y, view.lo, view.hi); return {name: t.name, x: d.x.map(x => x * xu.k), y: d.y}; });
    const vlines = [["A", view.a], ["B", view.b]].filter(([, c]) => Number.isFinite(c)).map(([label, c]) => ({x: c * xu.k, label}));
    return {type: "plot", size: "large", title, xLabel: xu.label, yLabel, xLog: isLog(res), xRange: [view.lo * xu.k, view.hi * xu.k], series, vlines, zoomCommand: "spice.zoom", cursorCommand: "spice.cursor"};
  }
  function cursorTable(res, list, view, fmt) {
    const xu = xUnit(res, view.lo, view.hi), dx = Math.abs(view.b - view.a);
    const rows = [
      {sig: res.type === "tran" ? "time" : res.xName, a: S.eng(view.a, xu.u), b: S.eng(view.b, xu.u), d: S.eng(view.b - view.a, xu.u)},
      ...list.map(t => { const va = S.at(res.x, t.y, view.a), vb = S.at(res.x, t.y, view.b); return {sig: t.name, a: fmt(va), b: fmt(vb), d: fmt(vb - va)}; }),
      ...(res.type !== "ac" && list.length ? [{sig: "1/Δ", a: "", b: "", d: dx > 0 ? S.eng(1 / dx, res.type === "tran" ? "Hz" : "") : "—"}] : [])
    ];
    return tbl(cols(["sig", "Cursor"], ["a", "A", "right"], ["b", "B", "right"], ["d", "Δ", "right"]), rows);
  }
  const sourceVolts = (res, name) => {
    const line = st.design?.out.elements.find(e => e.line.split(/\s+/)[0].toLowerCase() === name.toLowerCase())?.line.split(/\s+/);
    return line ? (res.nodes[line[1]] ?? 0) - (res.nodes[line[2]] ?? 0) : 0;
  };
  function resultView() {
    const R = st.result; if (!R) return [];
    const res = R.res, stats = res.stats || {};
    const out = [txt([ENGINES[R.engine], res.type === "op" ? null : res.x.length + (res.x.length === 1 ? " point" : " points"),
      stats.steps != null ? stats.steps + (stats.steps === 1 ? " step" : " steps") + " (" + stats.rejected + " rejected)" : null,
      stats.unknowns != null ? stats.unknowns + (stats.unknowns === 1 ? " unknown" : " unknowns") : null, stats.iterations != null ? stats.iterations + (stats.iterations === 1 ? " Newton iteration" : " Newton iterations") : null, stats.ms + " ms"].filter(Boolean).join(" · "), {muted: true})];
    const extraTables = () => {
      const extra = [];
      if (res.measures?.length) extra.push(hdr("Measurements (.meas)"), tbl(cols(["name", "Name"], ["val", "Value", "right"], ["status", ""]),
        res.measures.map(m => ({name: m.name, val: m.ok ? S.eng(m.value) : (m.error || "failed"), status: m.ok ? "ok" : "error"}))));
      for (const f of res.fourier || []) {
        extra.push(hdr("Fourier (.four) · " + f.signal + " · THD " + (Number.isFinite(f.thd) ? f.thd.toFixed(3) + "%" : "—")));
        if (f.error) { extra.push(txt(f.error, {level: "warn"})); continue; }
        extra.push(txt("Fundamental " + S.eng(f.freq, "Hz") + " · DC " + S.eng(f.dc, "V"), {muted: true}),
          tbl(cols(["n", "Harmonic"], ["f", "Freq", "right"], ["mag", "Mag", "right"], ["ph", "Phase", "right"], ["norm", "Norm", "right"]),
            f.harmonics.map(h => ({n: String(h.n), f: S.eng(h.freq, "Hz"), mag: S.eng(h.mag), ph: h.phase.toFixed(1) + "°", norm: (h.normMag * 100).toFixed(2) + "%"}))));
      }
      if (res.monteCarlo) {
        const mc = res.monteCarlo, mEntries = Object.entries(mc.measures || {});
        extra.push(hdr("Monte Carlo · " + mc.runs + (mc.runs === 1 ? " run" : " runs") + " (" + mc.distribution + ", seed " + mc.seed + ")"));
        if (mEntries.length) extra.push(tbl(cols(["name", "Measure"], ["min", "Min", "right"], ["mean", "Mean", "right"], ["std", "σ", "right"], ["max", "Max", "right"]),
          mEntries.map(([k, s]) => ({name: k, min: S.eng(s.min), mean: S.eng(s.mean), std: S.eng(s.std), max: S.eng(s.max)}))));
      }
      if (R.powerLoss?.losses?.length) {
        const pl = R.powerLoss, w = pl.window;
        extra.push(hdr("Steady-state power loss · " + S.eng(pl.totalW, "W") + " (" + S.eng(w.startS, "s") + " – " + S.eng(w.endS, "s") + ")"),
          tbl(cols(["ref", "Part"], ["type", "Type"], ["power", "Avg power", "right"], ["peak", "Peak", "right"], ["irms", "Irms", "right"]),
            pl.losses.slice(0, 40).map(l => ({ref: l.ref, type: l.type, power: S.eng(l.powerW, "W"), peak: S.eng(l.peakW, "W"), irms: S.eng(l.rmsCurrentA, "A")}))));
      }
      return extra;
    };
    if (res.type === "op") {
      const cur = Object.entries(res.currents).filter(([n]) => /^[VEH]/i.test(n) && !n.includes(".")).slice(0, MAX_ROWS);
      if (cur.length) out.push(hdr("Source currents"), tbl(cols(["n", "Source"], ["i", "Current (into +)", "right"], ["p", "Power", "right"]),
        cur.map(([n, i]) => ({n, i: S.eng(i, "A"), p: n[0].toUpperCase() === "V" ? S.eng(-i * sourceVolts(res, n), "W") : ""}))));
      const devs = Object.entries(res.devices).filter(([n]) => !n.includes(".")).slice(0, MAX_ROWS);
      if (devs.length) out.push(hdr("Semiconductors"), tbl(cols(["n", "Part"], ["m", "Model"], ["a", "Operating point"]),
        devs.map(([n, d]) => ({n, m: d.model, a: d.type === "D" ? "Id " + S.eng(d.id, "A") + ", Vd " + S.eng(d.vd, "V")
          : d.type === "Q" ? "Ic " + S.eng(d.ic, "A") + ", Ib " + S.eng(d.ib, "A") + ", Vbe " + S.eng(d.vbe, "V") + ", Vce " + S.eng(d.vce, "V")
          : "Id " + S.eng(d.id, "A") + ", Vgs " + S.eng(d.vgs, "V") + ", Vds " + S.eng(d.vds, "V") + ", " + d.region}))));
      return out.concat(extraTables());
    }
    const v = st.view;
    if (res.type === "noise") {
      const nList = [{name: "Output noise", y: res.onoise_spectrum}, {name: "Input-referred", y: res.inoise_spectrum}];
      out.push(txt("Integrated output noise (" + res.out + "): " + S.eng(res.onoise_total, "Vrms") + " · Input-referred (" + res.source + "): " + S.eng(res.inoise_total, res.inputUnit + "rms")),
        plot(res, "Noise spectral density", "V/√Hz", nList, v), cursorTable(res, nList, v, x => S.eng(x, "V/√Hz")));
      if (res.contributors?.length) out.push(hdr("Top noise contributors"), tbl(cols(["name", "Device"], ["rms", "Integrated RMS", "right"], ["share", "Share", "right"]),
        res.contributors.slice(0, 20).map(c => ({name: c.name, rms: S.eng(c.rms, "Vrms"), share: (c.share * 100).toFixed(1) + "%"}))));
    } else {
      const list = traces(res);
      if (!list.length) return [...out, txt("No probed net is in the simulated circuit. Probe nets that connect to simulated parts.", {level: "warn"}), ...extraTables()];
      if (res.type === "ac") {
        const mags = list.map(t => ({name: t.name, y: S.db(t.s)})), phs = list.map(t => ({name: t.name, y: S.phase(t.s)}));
        const both = list.map((t, i) => ({name: t.name, y: mags[i].y, p: phs[i].y}));
        const tab = cursorTable(res, both, v, x => x.toFixed(2) + " dB");
        tab.rows.splice(1 + both.length, 0, ...both.map(t => ({sig: t.name + " ∠", a: S.at(res.x, t.p, v.a).toFixed(1) + "°", b: S.at(res.x, t.p, v.b).toFixed(1) + "°", d: (S.at(res.x, t.p, v.b) - S.at(res.x, t.p, v.a)).toFixed(1) + "°"})));
        out.push(plot(res, "Magnitude", "dB", mags, v), plot(res, "Phase", "degrees", phs, v), tab);
      } else {
        const ys = list.map(t => ({name: t.name, y: t.s.re}));
        out.push(plot(res, res.type === "tran" ? "Transient" : "DC sweep", "V", ys, v), cursorTable(res, ys, v, x => S.eng(x, "V")));
      }
    }
    const xu = xUnit(res, v.lo, v.hi), f = x => String(Number((x * xu.k).toPrecision(6)));
    return [...out, ...extraTables(),
      btns([["Zoom in", "in"], ["Zoom out", "out"], ["◀ Pan", "left"], ["Pan ▶", "right"], ["Zoom to cursors", "cursors"], ["Cursors to view", "center"], ["Fit", "fit"]].map(([label, a]) => ({label, command: "spice.view", args: [a]}))),
      txt("Drag across the plot to zoom, Ctrl/⌘+wheel zooms, double-click fits. Click places cursor A, Shift+click cursor B.", {muted: true}),
      {type: "form", retainDraft: true, id: forms.view, fields: [fld("a", "Cursor A (" + xu.label.replace(/^.*\(|\)$/g, "") + ")", f(v.a)), fld("b", "Cursor B", f(v.b)), fld("lo", "View from", f(v.lo)), fld("hi", "View to", f(v.hi))],
        submit: {label: "Set cursors and view", primary: false, command: "spice.cursors"}}
    ];
  }

  // ---------------------------------------------------------------- panel
  function form() {
    const t = st.analysis, srcs = st.design?.sources?.length ? st.design.sources : [""];
    const common = [
      fld("temp", "Temp (°C)", st.temp),
      fld("stepCard", ".step sweep", st.stepCard, {placeholder: "param R 1k 10k 1k"}),
      fld("measCards", ".meas cards", st.measCards, {placeholder: "max v(out)"}),
      {key: "mcMode", label: "Monte Carlo", type: "enum", options: Object.values(MC_MODES), value: MC_MODES[st.mcMode] || MC_MODES.off},
      ...(st.mcMode !== "off" ? [{key: "mcRuns", label: "MC runs", type: "number", value: st.mcRuns}, {key: "mcSeed", label: "MC seed", type: "number", value: st.mcSeed}] : [])
    ];
    const freqFlds = (o, ptsLabel) => [
      {key: "sweep", label: "Sweep", type: "enum", options: ["dec", "oct", "lin"], value: o.sweep},
      {key: "points", label: ptsLabel, type: "number", value: o.points},
      fld("fstart", "Start (Hz)", o.fstart), fld("fstop", "Stop (Hz)", o.fstop)
    ];
    const defs = {
      op: [[], "Run operating point"],
      tran: [[fld("tstop", "Stop time", st.tran.tstop), fld("tstep", "Max step", st.tran.tstep),
        {key: "method", label: "Integration", type: "enum", options: Object.values(METHODS), value: METHODS[st.tran.method] || METHODS.trap},
        fld("fourFreq", ".four freq (Hz)", st.tran.fourFreq || "", {placeholder: "optional, e.g. 1k"})], "Run transient"],
      ac: [freqFlds(st.ac, "Points (per decade)"), "Run AC"],
      noise: [[fld("outPos", "Output node", st.noise.outPos), {key: "source", label: "Input source", type: "enum", options: srcs, value: st.noise.source}, ...freqFlds(st.noise, "Points")], "Run noise"],
      dc: [[{key: "source", label: "Source", type: "enum", options: srcs, value: st.dc.source}, fld("start", "Start", st.dc.start), fld("stop", "Stop", st.dc.stop), fld("step", "Step", st.dc.step)], "Run DC sweep"]
    };
    const [fields, label] = defs[t] || defs.dc;
    return {type: "form", retainDraft: true, id: forms.bench, fields: [...fields, ...common], submit: {label, command: "spice.run"}};
  }
  async function render() {
    const d = st.design, benches = st.benches.filter(b => typeof b?.id === "string"), view = [hdr("Test benches")];
    if (benches.length) view.push({type: "list", items: benches.map(b => ({label: b.name || "Test bench", badge: b.id === st.bench?.id ? "Selected" : undefined, detail: ENGINES[b.engine] || ENGINES.builtin, command: "spice.selectBench", args: [b.id]}))});
    view.push(btns([{label: "New bench", command: "spice.selectBench"}, {label: "Configure simulators…", command: "spice.configure"}]));
    if (d) view.push(txt("Variant: " + (d.variant || "base design") + " · " + d.out.elements.length + (d.out.elements.length === 1 ? " simulated part" : " simulated parts") + (d.out.omitted.length ? " · " + d.out.omitted.length + " left out" : ""), {muted: true}));
    view.push(btns(ANALYSES.map(([k, label]) => ({label, pressed: st.analysis === k, command: "spice.analysis", args: [k]}))));
    const settings = form();
    settings.fields.unshift(fld("name", "Bench name", st.name), {key: "engine", label: "Engine", type: "enum", options: Object.values(ENGINES), value: ENGINES[st.engine]});
    settings.secondarySubmit = {label: "Save bench", command: "spice.saveBench"};
    view.push(settings, hdr("Probes"));
    if (!st.probes.length) view.push(txt("The first named nets are plotted. Select wires, labels or parts on the sheet to choose probes.", {muted: true}));
    view.push(btns([{label: "Probe selection", command: "spice.probeSelection"}, {label: "Clear probes", command: "spice.clearProbes"}]),
      {type: "form", retainDraft: true, id: forms.probes, fields: [fld("nets", "Probe nets", st.probes.join(", "), {wide: true, placeholder: "Net names, separated by commas"})], submit: {label: "Set probes", primary: false, command: "spice.setProbes"}});
    if (st.error) view.push(txt(st.error, {level: "error"}));
    if (st.errorRefs.length) view.push({type: "list", items: st.errorRefs.map(ref => ({label: ref, detail: "Show on schematic", command: "spice.locatePart", args: [ref]}))});
    if (st.result) view.push(hdr("Results"), ...resultView());
    const notes = [...(d?.out.warnings || []), ...(st.result?.res.warnings || [])];
    if (notes.length) view.push(hdr("Notes"), {type: "list", items: notes.slice(0, 40).map(n => ({label: n}))});
    view.push(...(d ? coverageView(d.out.coverage) : [{type: "button", label: "Refresh model coverage", command: "spice.coverage"}]));
    if (st.wizard) view.push(...wizardView());
    view.push(hdr("Netlist"), btns([
      {label: st.showNetlist ? "Hide netlist" : "Show netlist", command: "spice.toggleNetlist"}, {label: "Export netlist…", command: "spice.exportNetlist"},
      ...(st.result && st.result.res.type !== "op" ? [{label: "Export results (CSV)…", command: "spice.exportCsv"}] : [])
    ]));
    if (st.showNetlist && d) view.push({type: "code", text: d.out.text.length > 200000 ? d.out.text.slice(0, 200000) + "\n… (preview truncated; export for the full netlist)" : d.out.text});
    await api.ui.setPanel(PANEL, view);
  }
  async function refresh() {
    clearTimeout(refreshTimer);
    try {
      await syncBenches();
      const out = await netlist(analysisSpecSafe());
      followPart();
      if (st.result && (st.result.deck !== out.text || st.result.engine !== st.engine)) { st.result = null; st.view = null; }
      await drawProbes();
    } catch (e) {
      st.error = e.message; st.result = null; st.view = null; st.input = null; st.design = null;
      if (painted.size) await drawProbes();
    }
    await render();
  }

  async function probeSelection() {
    const doc = await api.documents.active();
    if (doc.kind !== "schematic") throw Error("Select wires, net labels or parts on a schematic sheet.");
    const items = await api.selection.items({fields: ["id", "kind", "text"]}), c = await api.query.connectivity({doc: doc.id}), nets = [];
    const addNet = n => { lib(); if (n && !X.GROUND.test(n) && !nets.includes(n)) nets.push(n); };
    for (const i of items) {
      if (i.kind === "wire") addNet(c.byWire?.[i.id]);
      else if (c.byTag?.[i.id]) addNet(c.byTag[i.id]);
      else if (i.kind === "part") for (const [k, n] of Object.entries(c.byPin || {})) if (k.startsWith(i.id + "/")) addNet(n);
    }
    if (!nets.length) throw Error("The selection touches no nets. Select wires, net labels or parts.");
    setProbes([...new Set([...st.probes, ...nets])]);
    return nets;
  }

  function summary(R, probes, text, useUiProbes = true) {
    const res = R.res, base = {
      analysis: res.analysis, warnings: res.warnings, stats: res.stats, temp: res.temp,
      ...(res.measures ? {measures: res.measures} : {}), ...(res.fourier ? {fourier: res.fourier} : {}),
      ...(res.monteCarlo ? {monteCarlo: {runs: res.monteCarlo.runs, seed: res.monteCarlo.seed, distribution: res.monteCarlo.distribution, measures: res.monteCarlo.measures}} : {}),
      ...(res.steps ? {steps: res.steps.map(s => ({label: s.label, params: s.params, temp: s.temp, measures: s.measures}))} : {}),
      ...(text ? {netlist: text} : {})
    };
    if (res.type === "op") return {...base, nodes: Object.fromEntries(Object.entries(res.nodes).map(([n, v]) => [R.nodeMap[n] || n, v])), currents: res.currents, devices: res.devices};
    if (res.type === "noise") return {...base, x: res.x, onoise_spectrum: res.onoise_spectrum, inoise_spectrum: res.inoise_spectrum, onoise_total: res.onoise_total, inoise_total: res.inoise_total, contributors: res.contributors};
    const names = probes || (useUiProbes && st.probes.length ? st.probes : null), sigs = {};
    for (const s of res.signals) {
      const node = s.name.slice(2, -1), net = s.kind === "v" ? R.nodeMap[node] || node : s.name;
      if (names && !names.some(p => String(p).toLowerCase() === String(net).toLowerCase() || R.nodeOf(p) === node)) continue;
      sigs[s.kind === "v" ? net : s.name] = res.type === "ac" ? {db: S.db(s), phase: S.phase(s)} : s.re;
    }
    return {...base, x: res.x, signals: sigs};
  }

  // ---------------------------------------------------------------- model assignments & wizard (§5, §12)
  const modelEdit = (id, value, target = "item") => ({target, id, path: ["sim"], value});
  const covRow = ref => st.design?.out.coverage.rows.find(r => r.ref.toUpperCase() === String(ref || "").toUpperCase());
  async function proposeModels(edits, label) {
    const reply = edits.length ? await api.proposals.propose(edits, {label}) : {applied: 0, unchanged: true};
    if (reply.applied) clearResult(true);
    return reply;
  }
  function partContext(row) {
    const d = st.input, part = (d.parts || []).find(p => p.id === row.part) || {}, def = (d.defs || []).find(x => x.id === part.def) || {};
    const c = (d.netlist.components || []).find(x => String(x.ref).toUpperCase() === row.ref.toUpperCase()) || {ref: row.ref, value: row.value, pins: []};
    return {part, def, c, params: {...(def.parameters || {}), ...(part.parameters || {})}};
  }
  function genericEdit(ref, o = {}) {
    lib();
    const row = covRow(ref); if (!row) throw Error("No part " + ref + " in the simulated design.");
    const id = o.template || row.suggest || row.template?.replace(/@\d+$/, "");
    if (!id) throw Error(row.ref + ": Waffle cannot tell what kind of part this is. Open the model wizard and choose a category.");
    const {t, error} = MD.template(id); if (error) throw Error(error);
    const x = partContext(row);
    return modelEdit(row.part, {template: t.id + "@" + t.v, params: MD.fromPart(t.id, x.c, x.def, x.params)});
  }
  function coverageView(cov) {
    if (!cov?.total) return [];
    const tone = rung => ({Vendor: "success", Fitted: "success", Generic: "info", Missing: "warning"})[rung] || "muted";
    const action = r => r.rung === "Missing" ? (r.suggest ? "Use generic " + r.suggest : "Choose a model…") : r.rung === "Excluded" && r.source === "assigned" ? "Include again" : r.template ? "Review…" : "—";
    const missing = cov.rows.filter(r => r.rung === "Missing" && r.suggest).length;
    return [
      hdr("Simulation coverage · " + (cov.variant || "base design")),
      txt(cov.simulated + " of " + cov.total + (cov.total === 1 ? " part" : " parts") + (cov.simulated === 1 ? " simulates" : " simulate") + (cov.defaults ? " · " + cov.defaults + (cov.defaults === 1 ? " Waffle default value" : " Waffle default values") + " in generic models" : "")),
      {type: "chips", items: MD.RUNGS.filter(r => cov.counts[r]).map(r => ({text: r + " " + cov.counts[r], tone: tone(r)}))},
      tbl(cols(["ref", "Ref"], ["value", "Value"], ["model", "Model"], ["rung", "Model source", null, "chip"], ["pins", "Pins", "right"], ["action", "Action"]),
        cov.rows.slice(0, MAX_ROWS).map(r => ({ref: r.ref, value: r.value, model: r.rung === "Missing" || r.rung === "Excluded" ? r.reason : r.model,
          rung: {text: r.rung + (r.placeholder ? " (placeholder)" : ""), tone: tone(r.rung)}, pins: r.pins, action: action(r)})),
        {layout: "details", rowCommand: "spice.coverageRow"}),
      btns([...(missing ? [{label: "Use generic for all Missing (" + missing + ")", command: "spice.useGenericAll"}] : []), {label: "Model wizard…", command: "spice.modelWizard"}])
    ];
  }
  function openWizard(ref, template) {
    lib();
    const row = ref ? covRow(ref) : null, x = row && partContext(row), prior = x && (x.part.sim || x.def.sim), priorId = prior?.template || prior?.model?.id;
    const id = template || priorId || row?.template || (row?.suggest ? row.suggest + "@" + MD.TEMPLATES[row.suggest].v : ({C: "capacitor", L: "inductor", D: "diode", Q: "bjt", M: "mosfet", Y: "crystal", FB: "ferrite", SW: "switch"}[String(row?.ref || "").match(/^[A-Z]+/i)?.[0].toUpperCase()] || "opamp") + "@1");
    const {t} = MD.template(id), params = prior && priorId === id ? prior.params : x ? MD.fromPart(t.id, x.c, x.def, x.params) : {};
    st.wizard = {form: ++forms.wizard, ref: row?.ref || null, part: row?.part || null, def: row?.def || null, template: t.id + "@" + t.v, params: JSON.parse(JSON.stringify(params || {})), check: null, plots: [], scope: "part"};
  }
  // The wizard stays with its part while the design changes, and shows its values until some are entered.
  function followPart() {
    const w = st.wizard; if (!w?.part) return;
    const row = st.design.out.coverage.rows.find(r => r.part === w.part);
    if (!row) { st.wizard = null; return; }
    w.ref = row.ref;
    if (w.entered) return;
    openWizard(row.ref, w.template); st.wizard.scope = w.scope;
    if (JSON.stringify(st.wizard.params) === JSON.stringify(w.params)) st.wizard = w;
  }
  function readWizard(values = {}) {
    const w = st.wizard, {t} = MD.template(w.template), params = {};
    for (const f of t.fields) {
      const v = String(values["f_" + f.k] ?? "").trim(); if (!v) continue;
      let src = String(values["s_" + f.k] || "user");
      if (src === "default" || src === "derived") src = "user";
      params[f.k] = {v, src, ...(values["p_" + f.k] ? {page: String(values["p_" + f.k]).slice(0, 12)} : {})};
      const old = w.params[f.k]; if (old && typeof old === "object" && old.quote && old.v === v) params[f.k].quote = old.quote;
    }
    if (values.scope === "component" || values.scope === "part") w.scope = values.scope;
    if (JSON.stringify(params) !== JSON.stringify(w.params)) { w.entered = true; w.params = params; w.check = null; w.plots = []; }
  }
  function benchPlot(m) {
    const res = m.res, sig = ["out", "vout", "a", "k", "i(vg)"].map(n => S.signal(res, n)).find(Boolean) || res.signals[0];
    const step = Math.max(1, Math.ceil(res.x.length / 400)), keep = arr => arr.filter((_, i) => i % step === 0);
    return {type: "plot", title: m.label, xLabel: res.type === "tran" ? "Time (s)" : res.type === "ac" ? "Frequency (Hz)" : res.xName,
      yLabel: res.type === "ac" ? "|" + sig.name + "|" : sig.name, xLog: res.type === "ac" && res.x.length > 1,
      series: [{name: sig.name, x: keep(res.x), y: keep(res.type === "ac" ? S.mag(sig) : sig.re)}],
      ...(m.want != null && res.type === "dc" ? {vlines: [{x: m.want, label: "entered " + m.key}]} : {})};
  }
  function previewWizard() {
    const w = st.wizard, {t} = MD.template(w.template), r = MD.benchCheck(t, w.params, {keep: true});
    w.check = {passed: r.passed, date: new Date().toISOString().slice(0, 10), measures: r.measures.map(({key, label, unit, got, want, ok, error}) => ({key, label, unit, got, want, ok, error}))};
    w.plots = r.measures.filter(m => m.res && m.res.type !== "op").slice(0, 4).map(benchPlot);
    return r;
  }
  function wizardView() {
    const w = st.wizard, {t} = MD.template(w.template), v = MD.values(t, w.params), rung = MD.rungOf(t, v.recs, {check: w.check});
    const fmtUnit = (val, u) => u === "dB" ? S.eng(val) + " dB" : S.eng(val, u || "");
    const fields = [];
    for (const f of t.fields) {
      const r = MD.rec(w.params[f.k]);
      fields.push({key: "f_" + f.k, label: f.label + (f.req ? " *" : "") + (f.unit && f.unit !== "text" ? " (" + f.unit + ")" : ""),
        type: f.options ? "enum" : "string", options: f.options ? ["", ...f.options] : undefined,
        value: r ? r.v : "", placeholder: v.recs[f.k] && !r ? v.recs[f.k].v + " (" + MD.chip(v.recs[f.k]) + ")" : ""},
        {key: "s_" + f.k, label: "source", type: "enum", options: SRC_CHOICES, value: r ? r.src : "default"},
        fld("p_" + f.k, "page", r?.page || ""));
    }
    if (w.ref) fields.push({key: "scope", label: "Save for", type: "enum", options: ["part", "component"], value: w.scope});
    const row = w.ref && covRow(w.ref), x = row && partContext(row);
    return [
      hdr("Model wizard" + (w.ref ? " · " + w.ref : "")),
      btns(Object.values(MD.TEMPLATES).map(m => ({label: (m.id + "@" + m.v === w.template ? "● " : "") + m.title, command: "spice.wizardTemplate", args: [m.id + "@" + m.v]}))),
      txt(t.title + " (" + w.template + ") · rung " + rung + (v.defaults.length ? " · " + v.defaults.length + (v.defaults.length === 1 ? " Waffle default" : " Waffle defaults") : "") + (w.check ? " · bench " + (w.check.passed ? "passed" : "failed") : " · bench not run")),
      tbl(cols(["k", "Field"], ["v", "Value"], ["src", "Source"], ["req", ""]), t.fields.filter(f => v.recs[f.k]).map(f => ({k: f.label, v: v.recs[f.k].v, src: "[" + MD.chip(v.recs[f.k]) + "]", req: f.req ? "required" : ""}))),
      {type: "form", retainDraft: true, id: w.form, fields, submit: {label: "Preview bench", command: "spice.wizardPreview"}, ...(w.ref ? {secondarySubmit: {label: "Save model for " + w.ref, command: "spice.wizardSave"}} : {})},
      ...(w.check ? [tbl(cols(["m", "Bench"], ["got", "Measured", "right"], ["want", "Entered", "right"], ["ok", ""]),
        w.check.measures.map(m => ({m: m.label, got: m.error || fmtUnit(m.got, m.unit), want: m.want == null ? "" : fmtUnit(m.want, m.unit), ok: m.ok == null ? "" : m.ok ? "pass" : "FAIL"}))), ...w.plots] : []),
      txt("Not modelled: " + t.notModelled.join("; ") + ".", {muted: true}),
      btns([...(x?.part.sim ? [{label: "Clear " + w.ref + "'s model", command: "spice.clearModel", args: [w.ref]}] : []),
        ...(x?.def.sim ? [{label: "Clear shared component model", command: "spice.clearModel", args: [w.ref, "definition"]}] : []),
        {label: "Close wizard", command: "spice.wizardClose"}]),
      ...(w.ref ? [{type: "form", retainDraft: true, fields: [fld("reason", "Exclude " + w.ref + " with reason", "", {wide: true})], submit: {label: "Exclude", command: "spice.exclude"}}] : [])
    ];
  }

  // ---------------------------------------------------------------- commands
  // (Said in the status line too: a command from a menu may run with the panel closed.)
  const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { st.error = e.message; await api.ui.showMessage(e.message); await render(); return {error: e.message}; } };
  const reg = (id, fn) => api.commands.register("spice." + id, fn);
  const regG = (id, fn) => reg(id, guard(fn));
  const ensureDesign = async () => { if (!st.design) await netlist(analysisSpecSafe()); };
  const useGeneric = async (ref, template) => {
    await ensureDesign();
    const r = await proposeModels([genericEdit(ref, {template})], "Use generic model for " + ref);
    await refresh(); return r.applied || r.unchanged ? ref : r;
  };
  reg("show", async () => { await api.ui.showPanel(PANEL); await refresh(); });
  regG("saveBench", saveBench);
  regG("selectBench", async id => { await syncBenches(); const bench = id && st.benches.find(b => b?.id === id); if (id && !bench) throw Error("This bench no longer exists."); selectBench(bench); await refresh(); });
  regG("configure", () => api.external.configure(st.engine === "ltspice" ? "ltspice" : "ngspice"));
  regG("locatePart", async ref => { const c = st.input?.netlist.components.find(x => x.ref === ref); if (c) { await api.documents.activate(c.sheet); await api.ui.locate(c.id); } });
  regG("run", async values => { await syncBenches(); applyFields(values); return run(); });
  regG("analysis", async kind => {
    await syncBenches();
    if (st.analysis !== kind && ANALYSES.some(([k]) => k === kind)) { st.analysis = kind; clearResult(true); await drawProbes(); }
    await render();
  });
  regG("probeSelection", async () => { await syncBenches(); const nets = await probeSelection(); await api.ui.showPanel(PANEL); await refresh(); return nets; });
  regG("setProbes", async values => { setProbes([...new Set(String(values?.nets ?? "").split(",").map(s => s.trim()).filter(Boolean))]); await drawProbes(); await render(); return st.probes; });
  regG("removeProbe", async net => { setProbes(st.probes.filter(p => p !== net)); await drawProbes(); await render(); });
  regG("clearProbes", async () => { setProbes([]); await drawProbes(); await render(); });
  regG("toggleNetlist", async () => { st.showNetlist = !st.showNetlist; if (st.showNetlist) await refresh(); else await render(); });
  const renderView = async () => { forms.view++; await render(); return st.view; };
  regG("view", async action => { viewAction(action); await renderView(); });
  regG("zoom", async o => {
    const r = st.result?.res, v = st.view, full = r && v && initialView(r); if (!full) return null;
    if (o?.fit) { v.lo = full.lo; v.hi = full.hi; }
    else if (Number.isFinite(o?.x0) && Number.isFinite(o?.x1) && o.x1 > o.x0) {
      const k = xUnit(r, v.lo, v.hi).k, a = Math.max(full.lo, o.x0 / k), b = Math.min(full.hi, o.x1 / k);
      if (b > a && (!isLog(r) || a > 0)) setViewAxis(r, v, full, ax(r, a), ax(r, b));
    }
    return renderView();
  });
  regG("cursor", async o => {
    const r = st.result?.res, v = st.view, full = r && v && Number.isFinite(o?.x) && initialView(r); if (!full) return null;
    const x = Math.max(full.lo, Math.min(full.hi, o.x / xUnit(r, v.lo, v.hi).k));
    if (!isLog(r) || x > 0) v[o.cursor === "b" ? "b" : "a"] = x;
    return renderView();
  });
  regG("cursors", async values => {
    const r = st.result?.res, v = st.view; if (!r || !v) return;
    lib();
    const k = xUnit(r, v.lo, v.hi).k, read = (t, d) => { const n = S.num(t); return Number.isFinite(n) ? n / k : d; };
    const lo = read(values?.lo, v.lo), hi = read(values?.hi, v.hi);
    if (hi > lo && (!isLog(r) || lo > 0)) { v.lo = lo; v.hi = hi; }
    v.a = read(values?.a, v.a); v.b = read(values?.b, v.b);
    await renderView();
  });
  regG("exportNetlist", async () => { await syncBenches(); const out = await netlist(analysisSpecSafe()); return api.files.export(safeFile(st.title || "design") + ".cir", out.text); });
  regG("exportCsv", async () => {
    const res = st.result?.res; if (!res || res.type === "op") throw Error("Run a DC, AC, transient or noise analysis first.");
    let head, dataCols;
    if (res.type === "noise") {
      head = ["frequency", "onoise_spectrum (V/sqrt(Hz))", "inoise_spectrum (" + (res.inputUnit || "V") + "/sqrt(Hz))", "gain"];
      dataCols = [res.onoise_spectrum || [], res.inoise_spectrum || [], res.signals?.find(s => s.name === "gain")?.re || []];
    } else {
      const list = traces(res), ac = res.type === "ac";
      head = [res.type === "tran" ? "time" : res.xName, ...list.flatMap(t => ac ? [t.name + " dB", t.name + " deg"] : [t.name])];
      dataCols = list.flatMap(t => ac ? [S.db(t.s), S.phase(t.s)] : [t.s.re]);
    }
    const rows = res.x.map((x, i) => [x, ...dataCols.map(c => c[i] ?? "")].join(","));
    return api.files.export("simulation-" + res.type + ".csv", head.join(",") + "\n" + rows.join("\n") + "\n");
  });
  const sourcesOf = text => text.split(/\r?\n/).slice(1).map((line, i) => ({line, at: i + 1, name: /^\s*([VI]\S*)\s/i.exec(line)?.[1]})).filter(s => s.name);
  // The netlist with this source as the input of an AC analysis: 1 V (or 1 A), where it has no AC amplitude of its own.
  function driven(text, name) {
    const all = sourcesOf(text), found = all.find(s => s.name.toLowerCase() === String(name).toLowerCase());
    if (!found) throw Error("No source of the circuit is called " + name + ". " + (all.length ? "It has " + all.map(s => s.name).join(", ") + "." : "It has none: place a source part first."));
    if (/\sac\b/i.test(found.line)) return text;
    return text.split(/\r?\n/).map((line, i) => i === found.at ? line.replace(/^(\s*\S+\s+\S+\s+\S+)/, "$1 AC 1") : line).join("\n");
  }
  reg("simulate", async (args = {}) => {
    lib();
    if (args.bench || !args.netlist) await syncBenches();
    const bench = args.bench ? st.benches.find(b => b?.id === args.bench) : null;
    if (args.bench && !bench) throw Error("Unknown SPICE bench.");
    const spec = args.analysis || bench?.analyses?.[0] || "op";
    const a = typeof spec === "object" ? {...spec, type: spec.type || spec.kind} : {type: spec};
    for (const k of ["tstep", "tstop", "tstart", "tmax", "method", "uic", "fstart", "fstop", "sweep", "points", "source", "outPos", "outNeg", "start", "stop", "step", "four"]) if (args[k] != null) a[k] = args[k];
    for (const k of ["tstep", "tstop", "tstart", "tmax", "fstart", "fstop", "start", "stop", "step", "points"]) if (typeof a[k] === "string") a[k] = S.num(a[k]);
    const extraDirs = (Array.isArray(args.directives) ? args.directives : typeof args.directives === "string" ? args.directives.split(/\r?\n/) : []).map(s => String(s || "").trim()).filter(Boolean);
    if (bench) extraDirs.push(...extraDirectives(args.temp != null ? {...bench, temp: ""} : bench, extraDirs));
    let text = args.netlist, nodeOf = n => n, out = null;
    if (!text) { out = await netlist(a, extraDirs); text = out.text; nodeOf = out.nodeOf; }
    else if (extraDirs.length) { const block = extraDirs.join("\n"); text = /^\s*\.end\b/im.test(text) ? text.replace(/^\s*\.end\b/im, block + "\n.end") : text + "\n" + block; }
    if (a.type === "ac" && a.source != null) text = driven(text, a.source);
    const engine = args.engine || (Object.hasOwn(ENGINES, bench?.engine) ? bench.engine : "builtin"), simOpts = {};
    if (args.temp != null) simOpts.temp = typeof args.temp === "string" ? S.num(args.temp) : args.temp;
    if (args.monteCarlo) simOpts.monteCarlo = args.monteCarlo;
    else if (bench?.mcMode && bench.mcMode !== "off") simOpts.monteCarlo = {distribution: bench.mcMode, runs: bench.mcRuns || 20, seed: bench.mcSeed ?? 1};
    if (args.four) simOpts.four = args.four;
    const res = await solve(engine, text, a, out || {}, simOpts);
    const nets = out && new Set(Object.values(out.nodeMap).map(n => n.toLowerCase())), lost = nets && (args.probes || []).filter(p => !X.GROUND.test(p) && !nets.has(String(p).toLowerCase())); // before summary: nodeOf takes any name in
    const outSummary = summary({res, an: a, nodeOf, nodeMap: out?.nodeMap || {}}, args.probes || (!args.netlist ? bench?.probes : null), text, !args.netlist);
    if (lost?.length) outSummary.warnings = [...outSummary.warnings, "The circuit has no net " + lost.join(", ") + "."];
    const unmodelled = (out?.coverage?.rows || []).filter(r => r.rung === "Missing").map(r => r.ref);
    if (unmodelled.length) outSummary.warnings = [...outSummary.warnings, "Left out, because they have no SPICE model: " + unmodelled.join(", ") + "."];
    if (!sourcesOf(text).length) outSummary.warnings = [...outSummary.warnings, "The circuit has no source, so every voltage is 0. Place a source part."];
    else if (res.type === "ac" && !sourcesOf(text).some(s => /\sac\b/i.test(s.line))) outSummary.warnings = [...outSummary.warnings, "No source drives the AC analysis, so every signal is 0. Name one with source: " + sourcesOf(text).map(s => s.name).join(", ") + "."];
    if (res.type === "tran") {
      const pl = safePowerLoss(res, out || text);
      if (pl) {
        outSummary.powerLoss = pl;
        st.lastPowerLoss = pl;
      }
    }
    return outSummary;
  });
  reg("powerLoss", async (args = {}) => {
    lib();
    const o = args && typeof args === "object" ? args : {};
    const numOpt = (name, v) => {
      if (v == null) return undefined;
      const n = typeof v === "string" ? S.num(v) : typeof v === "number" ? v : NaN;
      if (!Number.isFinite(n)) throw Error(name + " must be a finite number (got \"" + v + "\").");
      return n;
    };
    const startS = numOpt("startS", o.startS), endS = numOpt("endS", o.endS), periodS = numOpt("periodS", o.periodS);
    if (startS != null && endS != null && startS >= endS) throw Error("startS must be less than endS.");
    const lossOpts = {
      ...(startS != null ? {startS} : {}),
      ...(endS != null ? {endS} : {}),
      ...(o.tailFraction != null ? {tailFraction: numOpt("tailFraction", o.tailFraction)} : {}),
      ...(o.cycles != null ? {cycles: numOpt("cycles", o.cycles)} : {}),
      ...(periodS != null ? {periodS} : {}),
      ...(o.includeSources ? {includeSources: true} : {})
    };
    if (o.netlist || o.tstop != null || o.bench) {
      if (o.bench || !o.netlist) await syncBenches();
      const bench = o.bench ? st.benches.find(b => b?.id === o.bench) : null;
      if (o.bench && !bench) throw Error("Unknown SPICE bench.");
      const a = {type: "tran", tstep: numOpt("tstep", o.tstep) ?? 1e-6, tstop: numOpt("tstop", o.tstop) ?? 1e-3,
        ...(o.tstart != null ? {tstart: numOpt("tstart", o.tstart)} : {}), ...(o.tmax != null ? {tmax: numOpt("tmax", o.tmax)} : {}),
        ...(o.method ? {method: o.method} : {}), ...(o.uic ? {uic: true} : {})};
      let text = o.netlist, out = null;
      if (!text) { out = await netlist(a); text = out.text; }
      const engine = o.engine || (Object.hasOwn(ENGINES, bench?.engine) ? bench.engine : "builtin");
      const res = await solve(engine, text, a, out || {}, {});
      const pl = PW.integratePower(res, out || text, lossOpts);
      st.lastPowerLoss = pl;
      return pl;
    }
    if (st.result?.res?.type === "tran") {
      const pl = PW.integratePower(st.result.res, st.result.out || st.result.deck, lossOpts);
      st.result.powerLoss = pl;
      st.lastPowerLoss = pl;
      return pl;
    }
    const hasCustomOpts = Object.keys(lossOpts).length > 0;
    if (st.lastPowerLoss && !hasCustomOpts) return st.lastPowerLoss;
    throw Error(hasCustomOpts
      ? "Custom window/integration options require an active transient (.tran) result or a netlist."
      : "No transient (.tran) SPICE result available yet. Run a transient simulation first.");
  });
  regG("coverage", async () => { await syncBenches(); await netlist(analysisSpecSafe()); await render(); return JSON.parse(JSON.stringify(st.design.out.coverage)); });
  regG("useGeneric", useGeneric);
  regG("useGenericAll", async () => {
    await ensureDesign();
    const rows = st.design.out.coverage.rows.filter(r => r.rung === "Missing" && r.suggest);
    const reply = await proposeModels([...new Map(rows.map(r => [r.part, genericEdit(r.ref)])).values()], "Assign generic SPICE models");
    await refresh(); return reply.declined ? reply : rows.filter(r => covRow(r.ref)?.rung !== "Missing").map(r => r.ref);
  });
  regG("coverageRow", async row => {
    await ensureDesign();
    const r = covRow(row?.ref); if (!r) return;
    if (r.rung === "Missing" && r.suggest) return useGeneric(r.ref);
    if (r.rung === "Excluded" && r.source === "assigned") { await proposeModels([modelEdit(r.part, null)], "Include " + r.ref + " in simulation"); await refresh(); return; }
    if (!r.template && !r.suggest && r.rung !== "Missing" && r.rung !== "Generic") return;
    openWizard(r.ref); await render();
  });
  regG("modelWizard", async ref => { await syncBenches(); await api.ui.showPanel(PANEL); await ensureDesign(); openWizard(typeof ref === "string" ? ref : null); await render(); return st.wizard.template; });
  regG("wizardTemplate", async id => { openWizard(st.wizard?.ref, id); await render(); });
  regG("wizardPreview", async values => { lib(); readWizard(values); const r = previewWizard(); await render(); return {passed: r.passed, measures: st.wizard.check.measures}; });
  regG("wizardSave", async values => {
    lib(); const w = st.wizard; if (!w?.ref) throw Error("Open the wizard from a part to save its model.");
    if (values) readWizard(values);
    if (!w.check) previewWizard();
    const {t} = MD.template(w.template), shared = w.scope === "component" && w.def;
    const value = {template: w.template, params: w.params, check: {passed: w.check.passed, date: w.check.date, bench: t.id + "@" + t.v}};
    const reply = await proposeModels(shared ? [modelEdit(w.def, value, "definition"), modelEdit(w.part, null)] : [modelEdit(w.part, value)], "Save SPICE model for " + w.ref);
    if (!reply.applied && !reply.unchanged) return reply;
    st.wizard = null; await refresh();
    const row = covRow(w.ref), after = row && partContext(row), saved = shared ? after?.def.sim : after?.part.sim;
    return {...reply, saved: JSON.stringify(saved) === JSON.stringify(value) ? (shared ? "def:" + w.def : "part:" + w.part) : null, rung: row?.rung};
  });
  regG("exclude", async (values, refArg) => {
    const r = covRow(refArg || st.wizard?.ref); if (!r) throw Error("Choose a part to exclude.");
    const reason = String(values?.reason ?? values ?? "").trim().slice(0, 200);
    if (!reason) throw Error("Give a reason for leaving " + r.ref + " out of the simulation.");
    const reply = await proposeModels([modelEdit(r.part, {exclude: reason})], "Exclude " + r.ref + " from simulation");
    if (!reply.applied && !reply.unchanged) return reply;
    st.wizard = null; await refresh(); return r.ref;
  });
  regG("clearModel", async (ref, scope) => {
    const row = covRow(ref); if (!row) return;
    const reply = await proposeModels([scope === "definition" ? modelEdit(row.def, null, scope) : modelEdit(row.part, null)], "Clear SPICE model for " + ref);
    if (reply.applied || reply.unchanged) st.wizard = null;
    await refresh(); return reply;
  });
  regG("wizardClose", async () => { st.wizard = null; await render(); });
  reg("parseVendor", async (text, options = {}) => vendor().importText(String(text ?? ""), typeof options === "string" ? {file: options} : (options || {})));
  reg("suggestPins", async (pins, ports, commentHints = {}) => vendor().suggestPinMap(pins || [], ports || [], commentHints || {}));

  context.subscriptions.push(
    api.events.on("panelShown", e => { if (e.id === PANEL) return refresh(); }),
    api.events.on("activeDocumentChanged", e => { if (painted.size === 32) return drawProbes(e.document); }),
    api.events.on("documentChanged", () => {
      generation++;
      if (!st.input) return;
      st.design = null; st.error = null; st.errorRefs = [];
      if (st.result || st.wizard || painted.size || st.probes.length) {
        clearTimeout(refreshTimer); refreshTimer = setTimeout(() => refresh().catch(e => api.log(e.message)), 150);
      } else { st.input = null; return render(); }
    })
  );
};
exports.deactivate = function () {};
