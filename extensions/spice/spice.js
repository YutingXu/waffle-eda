"use strict";
// WaffleSpice: a small clean-room SPICE netlist parser and modified-nodal-analysis simulator.
// DOM-free and dependency-free: it runs in the SPICE extension's sandboxed worker, under Node or
// JavaScriptCore (tests/spice.cjs, cli.js) and anywhere else plain JavaScript runs.
//   Devices:  R C L V I, E (VCVS) F (CCCS) G (VCCS) H (CCVS), D (Shockley + RS, CJO, BV),
//             Q (Ebers–Moll transport model + VAF), M (level 1, Shichman–Hodges), X (subcircuits),
//             B (behavioural: V={expr}, I={expr}, or Q={expr} for a charge whose current is dQ/dt;
//             expressions from expr.js, loaded on the first B card, with automatic derivatives).
//   Analyses: .op, .dc (source sweep), .ac (complex small-signal), .tran (trapezoidal or backward
//             Euler, divided-difference LTE step control, source breakpoints).
//   parse(text) -> deck; simulate(textOrDeck, analysis?, options?) -> result; signal(result, "v(out)").
(function () {
  const Q = 1.602176634e-19, K = 1.380649e-23, VT = K * 300.15 / Q; // thermal voltage at 27 °C
  const SCALE = {t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15};
  // A SPICE number: 4.7k, 10meg, 1e-3, 2.2uF (letters after the scale are ignored), and 4k7 / 1r5.
  function num(text) {
    if (typeof text === "number") return text;
    const s = String(text ?? "").trim().toLowerCase().replace(/[µμ]/g, "u");
    let m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|mil|[tgkmunpf])?[a-z]*$/.exec(s);
    if (m) return Number(m[1]) * (m[2] ? SCALE[m[2]] : 1);
    m = /^(\d+)(meg|[tgkmunpfr])(\d+)[a-z]*$/.exec(s);
    return m ? Number(m[1] + "." + m[3]) * (m[2] === "r" ? 1 : SCALE[m[2]]) : NaN;
  }
  const isNum = t => Number.isFinite(num(t));
  // Engineering format: 4.7k, 1.25m, 330n.
  function eng(v, unit = "", digits = 4) {
    if (!Number.isFinite(v)) return String(v);
    if (v === 0) return "0 " + unit;
    const steps = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
    const [s, p] = steps.find(([x]) => Math.abs(v) >= x * 0.99995) || steps[steps.length - 1];
    return Number((v / s).toPrecision(digits)) + " " + p + unit;
  }
  const fail = msg => { throw Error(msg); };

  // ------------------------------------------------------------------ parsing
  // Lines: the first is the title; "*" comments; ";" and " $ " end-of-line comments; "+" continues.
  function cards(text) {
    const raw = String(text).replace(/\r\n?/g, "\n").split("\n"), out = [];
    raw.forEach((l, i) => {
      if (i === 0) { out.push({title: l.replace(/^\*\s*/, ""), line: 1}); return; }
      l = l.replace(/;.*$/, "").replace(/\s\$\s.*$/, "").trim();
      if (!l || l[0] === "*") return;
      if (l[0] === "+" && out.length > 1) out[out.length - 1].text += " " + l.slice(1).trim();
      else out.push({text: l, line: i + 1});
    });
    return out;
  }
  const tokens = text => {
    // Keep {...} and '...' expressions intact as single tokens while splitting on whitespace/commas/parens outside them.
    const out = [];
    let i = 0, s = String(text);
    const readTok = () => {
      let tok = "";
      while (i < s.length && !/[\s,()]/.test(s[i])) {
        if (s[i] === "{") {
          let d = 0;
          do { if (s[i] === "{") d++; else if (s[i] === "}") d--; tok += s[i++]; } while (i < s.length && d > 0);
        } else if (s[i] === "'") {
          tok += s[i++];
          while (i < s.length && s[i] !== "'") tok += s[i++];
          if (i < s.length) tok += s[i++];
        } else {
          tok += s[i++];
        }
      }
      return tok;
    };
    while (i < s.length) {
      while (i < s.length && /[\s,()]/.test(s[i])) i++;
      if (i >= s.length) break;
      const tok = readTok();
      // Collapse `key = val` into `key=val` when `=` is surrounded by spaces.
      if (tok === "=" && out.length) {
        while (i < s.length && /\s/.test(s[i])) i++;
        out[out.length - 1] += "=" + readTok();
      } else if (tok.endsWith("=") && i < s.length) {
        while (i < s.length && /\s/.test(s[i])) i++;
        out.push(tok + readTok());
      } else if (tok) out.push(tok);
    }
    return out;
  };
  const kv = list => { const o = {}; for (const t of list) { const m = /^(\w+)=(.+)$/.exec(t); if (m) o[m[1].toLowerCase()] = m[2]; } return o; };
  // Independent source specification: [DC] v, AC mag [phase], PULSE/SIN/EXP/PWL(...).
  function sourceSpec(list, where) {
    const s = {dc: null, acMag: 0, acPhase: 0, wave: null};
    for (let i = 0; i < list.length; i++) {
      const t = list[i].toLowerCase();
      if (t === "dc") { s.dc = num(list[++i]); continue; }
      if (t === "ac") { s.acMag = isNum(list[i + 1]) ? num(list[++i]) : 1; if (isNum(list[i + 1])) s.acPhase = num(list[++i]); continue; }
      if (/^(pulse|sin|exp|pwl|sffm)$/.test(t)) {
        const args = []; while (i + 1 < list.length && isNum(list[i + 1])) args.push(num(list[++i]));
        if (t === "sffm") fail(where + ": SFFM sources are not supported.");
        if (t === "pwl" && (args.length < 2 || args.length % 2)) fail(where + ": PWL needs time-value pairs.");
        s.wave = {type: t, args}; continue;
      }
      if (isNum(t) && s.dc == null && !s.wave) { s.dc = num(t); continue; }
      fail(where + ": cannot read the source specification at \"" + list[i] + "\".");
    }
    if (s.dc != null && !Number.isFinite(s.dc)) fail(where + ": bad DC value.");
    return s;
  }
  function line1CardWarning(text) {
    const rawFirst = (String(text).replace(/\r\n?/g, "\n").split("\n")[0] || "").trim();
    if (!rawFirst || rawFirst[0] === "*") return null;
    let looksCard = /^\.(?:op|dc|ac|tran|noise|four|meas|measure|step|temp|func|model|subckt|ends|param|ic|options?|probe|print|plot|save|include|lib|end)\b/i.test(rawFirst);
    if (!looksCard) {
      const stripped = rawFirst.replace(/;.*$/, "").replace(/\s\$.*$/, "").trim();
      const tk = tokens(stripped);
      const prosePrep = /^(?:is|are|was|with|and|or|for|to|of)$/i;
      const proseTail = /^(?:and|or|the|test|circuit|clamp|stage|filter)$/i;
      looksCard = tk.length >= 4 && (
        (/^B\w*$/i.test(tk[0]) && /^[VIQ]=/i.test(tk[3])) ||
        (/^[VI](?:\d[A-Za-z0-9_]*|[A-Za-z0-9_]{0,3})$/i.test(tk[0]) && (isNum(tk[3]) || /^(dc|ac|pulse|sin|exp|pwl)$/i.test(tk[3]))) ||
        (/^[RCL]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && isNum(tk[3])) ||
        (/^D\d+[A-Za-z0-9_]*$/i.test(tk[0]) && !prosePrep.test(tk[1]) && !prosePrep.test(tk[2]) && (isNum(tk[3]) || !proseTail.test(tk[3]))) ||
        (tk.length >= 5 && /^[QM]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && !prosePrep.test(tk[1]) && !prosePrep.test(tk[2]) && !proseTail.test(tk[3])) ||
        (tk.length >= 5 && /^[EG]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && isNum(tk[4])) ||
        (tk.length >= 5 && /^[FH]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && /^[VI]\w*$/i.test(tk[3]) && isNum(tk[4]))
      );
    }
    if (!looksCard) return null;
    return "line 1 was read as the SPICE title card (\"" + rawFirst.slice(0, 80) + "\") and ignored as a circuit element; prepend a title line (e.g. \"* Circuit\") if this was meant to be a netlist card.";
  }
  function parseStepCard(t, tk, where) {
    // .step [oct|dec|lin] param <name> <start> <stop> <step>
    // .step param <name> list <v1> <v2> ...
    // .step temp <start> <stop> <step> | .step temp list <v1> <v2> ...
    // .step <src> <start> <stop> <step> | .step <src> list <v1> <v2> ...
    let i = 1, sweep = "lin";
    if (tk[i] && /^(lin|dec|oct)$/i.test(tk[i])) sweep = tk[i++].toLowerCase();
    let kind = "source", target = "";
    if (tk[i] && /^param$/i.test(tk[i])) { kind = "param"; target = (tk[++i] || "").toLowerCase(); i++; }
    else if (tk[i] && /^temp$/i.test(tk[i])) { kind = "temp"; target = "temp"; i++; }
    else { kind = "source"; target = tk[i++] || ""; }
    if (!target) fail(where + ": .step needs a target parameter, temp, or source.");
    if (tk[i] && /^list$/i.test(tk[i])) {
      const vals = tk.slice(i + 1).map(num);
      if (!vals.length || vals.some(v => !Number.isFinite(v))) fail(where + ": .step list needs numeric values.");
      return {kind, target, sweep: "list", values: vals};
    }
    if (tk[i] && /^(lin|dec|oct)$/i.test(tk[i])) sweep = tk[i++].toLowerCase();
    const start = num(tk[i]), stop = num(tk[i + 1]), step = num(tk[i + 2]);
    if (![start, stop, step].every(Number.isFinite)) fail(where + ": .step needs start stop step (or list ...).");
    return {kind, target, sweep, start, stop, step};
  }
  function parseNoiseCard(t, where) {
    // .noise v(out[,ref]) <src> <dec|oct|lin> <pts> <fstart> <fstop>
    const m = /^\.noise\s+(v\(\s*[^)]+\s*\))\s+(\S+)\s+(dec|oct|lin)\s+(\S+)\s+(\S+)\s+(\S+)/i.exec(t);
    if (!m) fail(where + ": .noise needs v(out[,ref]) source dec|oct|lin points fstart fstop.");
    const vm = /^v\(\s*([^,\s)]+)(?:\s*,\s*([^)\s]+))?\s*\)$/i.exec(m[1]);
    if (!vm) fail(where + ": .noise output must be v(node) or v(node,ref).");
    return {type: "noise", outPos: vm[1], outNeg: vm[2] || "0", source: m[2], sweep: m[3].toLowerCase(), points: num(m[4]), fstart: num(m[5]), fstop: num(m[6])};
  }
  function parseFourCard(t, where) {
    // .four <freq> v(out) [i(v1) ...]
    const m = /^\.four\s+(\S+)\s+(.+)$/i.exec(t);
    if (!m) fail(where + ": .four needs fundamental frequency and at least one signal.");
    const freq = num(m[1]);
    if (!(freq > 0)) fail(where + ": .four frequency must be positive.");
    const sigs = [];
    for (const sm of m[2].matchAll(/\b([vi]\(\s*[^)]+\s*\))/gi)) sigs.push(sm[1].replace(/\s+/g, ""));
    if (!sigs.length) fail(where + ": .four needs signals like v(out) or i(v1).");
    return {freq, signals: sigs};
  }
  function parseMeasCard(t, where) {
    // .meas [tran|ac|dc|op|noise] <name> <rest>
    const m = /^\.meas(?:ure)?\s+(?:(tran|ac|dc|op|noise)\s+)?([A-Za-z_][\w.]*)\s+(.+)$/i.exec(t);
    if (!m) fail(where + ": bad .meas card.");
    return {analysis: m[1] ? m[1].toLowerCase() : null, name: m[2], spec: m[3].trim(), where};
  }
  function parseFuncCard(t, where) {
    // .func name(a, b) = expr  or  .func name(a, b) {expr}
    const m = /^\.func\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=?\s*(.+)$/i.exec(t);
    if (!m) fail(where + ": bad .func card.");
    const name = m[1].toLowerCase();
    const args = m[2].split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
    let body = m[3].trim();
    if (/^\{[^]*\}$/.test(body) || /^'[^]*'$/.test(body)) body = body.slice(1, -1).trim();
    return {name, args, body};
  }
  function parse(text) {
    const all = cards(text), deck = {title: all[0]?.title || "", elements: [], models: {}, subckts: {}, analyses: [], ic: {}, options: {}, params: {}, funcs: {}, steps: [], temps: [], fours: [], measures: [], probes: [], warnings: []};
    const line1Warn = line1CardWarning(text);
    if (line1Warn) deck.warnings.push(line1Warn);
    let target = deck.elements, sub = null;
    const pendingB = [];
    for (const c of all.slice(1)) {
      const t = c.text, where = "line " + c.line;
      if (t[0] === ".") {
        const tk = tokens(t), cmd = tk[0].toLowerCase();
        if (cmd === ".end") break;
        if (cmd === ".model") {
          const m = /^\.model\s+(\S+)\s+([a-z0-9_]+)\s*\(?([^]*?)\)?\s*$/i.exec(t) || fail(where + ": bad .model card.");
          const params = {}; for (const [, k, v] of m[3].matchAll(/(\w+)\s*=\s*([^\s,)]+)/g)) params[k.toLowerCase()] = num(v);
          deck.models[m[1].toLowerCase()] = {name: m[1], type: m[2].toLowerCase(), params};
        } else if (cmd === ".subckt") {
          if (sub) fail(where + ": nested .subckt definitions are not supported.");
          const ports = [], defaults = {};
          let inParams = false;
          for (const tok of tk.slice(2)) {
            if (/^params:?$/i.test(tok)) { inParams = true; continue; }
            if (inParams || tok.includes("=")) {
              const eq = /^(\w+)=(.+)$/.exec(tok);
              if (eq) defaults[eq[1].toLowerCase()] = eq[2];
            } else ports.push(tok);
          }
          sub = {name: tk[1], ports, defaults, elements: []}; deck.subckts[String(tk[1]).toLowerCase()] = sub; target = sub.elements;
        } else if (cmd === ".ends") { sub = null; target = deck.elements; }
        else if (cmd === ".op") deck.analyses.push({type: "op"});
        else if (cmd === ".dc") {
          if (tk.length < 5) fail(where + ": .dc needs source start stop step.");
          deck.analyses.push({type: "dc", source: tk[1], start: num(tk[2]), stop: num(tk[3]), step: num(tk[4])});
        } else if (cmd === ".ac") {
          if (tk.length < 5) fail(where + ": .ac needs dec|oct|lin points fstart fstop.");
          deck.analyses.push({type: "ac", sweep: tk[1].toLowerCase(), points: num(tk[2]), fstart: num(tk[3]), fstop: num(tk[4])});
        } else if (cmd === ".tran") {
          const n = tk.slice(1).filter(isNum).map(num);
          if (n.length < 2) fail(where + ": .tran needs tstep tstop.");
          deck.analyses.push({type: "tran", tstep: n[0], tstop: n[1], tstart: n[2] || 0, tmax: n[3] || 0, uic: /\buic\b/i.test(t)});
        } else if (cmd === ".noise") deck.analyses.push(parseNoiseCard(t, where));
        else if (cmd === ".four") deck.fours.push(parseFourCard(t, where));
        else if (cmd === ".meas" || cmd === ".measure") deck.measures.push(parseMeasCard(t, where));
        else if (cmd === ".step") deck.steps.push(parseStepCard(t, tk, where));
        else if (cmd === ".temp") {
          const vals = tk.slice(1).map(num);
          if (!vals.length || vals.some(v => !Number.isFinite(v))) fail(where + ": .temp needs one or more temperatures in °C.");
          deck.temps.push(...vals);
        } else if (cmd === ".func") {
          const fn = parseFuncCard(t, where);
          deck.funcs[fn.name] = fn;
        } else if (cmd === ".ic") { for (const [, n, v] of t.matchAll(/v\(\s*([^)\s]+)\s*\)\s*=\s*([^\s]+)/gi)) deck.ic[n.toLowerCase()] = num(v); }
        else if (cmd === ".options" || cmd === ".option") Object.assign(deck.options, kv(tk.slice(1)));
        else if (cmd === ".param") for (const [k, v] of Object.entries(kv(tk.slice(1)))) deck.params[k] = v;
        else if (cmd === ".probe" || cmd === ".print" || cmd === ".plot" || cmd === ".save") { for (const [, k, n] of t.matchAll(/\b([vi])\(\s*([^)\s]+)\s*\)/gi)) deck.probes.push(k.toLowerCase() + "(" + n + ")"); }
        else if (cmd === ".include" || cmd === ".lib") deck.warnings.push(where + ": " + cmd + " is ignored (the sandbox reads no files); paste the models into the netlist.");
        else if (cmd === ".global" || cmd === ".control" || cmd === ".endc" || cmd === ".title") deck.warnings.push(where + ": " + cmd + " is ignored.");
        else deck.warnings.push(where + ": unknown control card " + cmd + " ignored.");
        continue;
      }
      if (/^b/i.test(t)) {
        const idx = target.length;
        target.push(null);
        pendingB.push({target, idx, raw: t, where});
        continue;
      }
      const tk = tokens(t), name = tk[0], letter = name[0].toUpperCase();
      if (!"RCLVIEFGHDQMXKSW".includes(letter)) fail(where + ": unsupported element " + name + ".");
      target.push({letter, name, tokens: tk, where});
    }
    if (sub) fail("A .subckt " + sub.name + " is missing its .ends.");
    for (const pb of pendingB) pb.target[pb.idx] = behaviouralCard(pb.raw, pb.where, deck.funcs);
    return deck;
  }

  // Bname n+ n- V=expr | I=expr | Q=expr, the expression bare, in {braces} or in 'quotes'.
  const EX = () => (typeof require === "function" ? require("./expr.js") : globalThis.WaffleSpiceExpr) || fail("expr.js is not loaded.");
  function behaviouralCard(t, where, funcs) {
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+([viq])\s*=\s*([^]+)$/i.exec(t) || fail(where + ": a B source reads Bname n+ n- V=expr, I=expr or Q=expr.");
    let src = m[5].trim();
    if (/^\{[^]*\}$/.test(src) || /^'[^]*'$/.test(src)) src = src.slice(1, -1);
    let parsed;
    try { parsed = EX().parse(src, {funcs}); } catch (e) { fail(where + " (" + m[1] + "): " + e.message); }
    return {letter: "B", name: m[1], tokens: [m[1], m[2], m[3]], where, kind: m[4].toLowerCase(), parsed};
  }

  // ------------------------------------------------------------------ linear algebra
  // Dense LU with partial pivoting; circuits here have tens to a few hundred unknowns.
  function solveReal(A, b, n) {
    for (let k = 0; k < n; k++) {
      let p = k, best = Math.abs(A[k * n + k]);
      for (let i = k + 1; i < n; i++) { const v = Math.abs(A[i * n + k]); if (v > best) { best = v; p = i; } }
      if (!(best > 1e-300)) { const e = Error("singular"); e.row = k; throw e; }
      if (p !== k) { for (let j = 0; j < n; j++) { const t = A[k * n + j]; A[k * n + j] = A[p * n + j]; A[p * n + j] = t; } const t = b[k]; b[k] = b[p]; b[p] = t; }
      const d = A[k * n + k];
      for (let i = k + 1; i < n; i++) {
        const f = A[i * n + k] / d; if (f === 0) continue;
        for (let j = k + 1; j < n; j++) A[i * n + j] -= f * A[k * n + j];
        b[i] -= f * b[k];
      }
    }
    const x = new Float64Array(n);
    for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let j = i + 1; j < n; j++) s -= A[i * n + j] * x[j]; x[i] = s / A[i * n + i]; }
    return x;
  }
  // In-place complex LU factorization with partial pivoting: P*M = L*U (L unit-diagonal stored below diagonal).
  function factorComplexLU(Ar, Ai, n, piv = new Int32Array(n)) {
    for (let i = 0; i < n; i++) piv[i] = i;
    for (let k = 0; k < n; k++) {
      let p = k, best = Math.hypot(Ar[k * n + k], Ai[k * n + k]);
      for (let i = k + 1; i < n; i++) { const v = Math.hypot(Ar[i * n + k], Ai[i * n + k]); if (v > best) { best = v; p = i; } }
      if (!(best > 1e-300)) { const e = Error("singular"); e.row = k; throw e; }
      if (p !== k) {
        for (let j = 0; j < n; j++) {
          let t = Ar[k * n + j]; Ar[k * n + j] = Ar[p * n + j]; Ar[p * n + j] = t;
          t = Ai[k * n + j]; Ai[k * n + j] = Ai[p * n + j]; Ai[p * n + j] = t;
        }
        const pt = piv[k]; piv[k] = piv[p]; piv[p] = pt;
      }
      const dr = Ar[k * n + k], di = Ai[k * n + k], dd = dr * dr + di * di;
      for (let i = k + 1; i < n; i++) {
        const ar = Ar[i * n + k], ai = Ai[i * n + k];
        if (ar === 0 && ai === 0) continue;
        const fr = (ar * dr + ai * di) / dd, fi = (ai * dr - ar * di) / dd;
        Ar[i * n + k] = fr; Ai[i * n + k] = fi;
        for (let j = k + 1; j < n; j++) {
          const cr = Ar[k * n + j], ci = Ai[k * n + j];
          Ar[i * n + j] -= fr * cr - fi * ci;
          Ai[i * n + j] -= fr * ci + fi * cr;
        }
      }
    }
    return piv;
  }
  // Solve M*x = b (transpose=false) or M^T*x = b (transpose=true, algebraic transpose) using a factored LU.
  function solveComplexLU(Ar, Ai, piv, n, br, bi, transpose = false, xr = new Float64Array(n), xi = new Float64Array(n), yr = null, yi = null) {
    if (!transpose) {
      for (let i = 0; i < n; i++) { xr[i] = br[piv[i]]; xi[i] = bi[piv[i]]; }
      for (let i = 1; i < n; i++) {
        let sr = xr[i], si = xi[i];
        const row = i * n;
        for (let j = 0; j < i; j++) { const lr = Ar[row + j], li = Ai[row + j]; sr -= lr * xr[j] - li * xi[j]; si -= lr * xi[j] + li * xr[j]; }
        xr[i] = sr; xi[i] = si;
      }
      for (let i = n - 1; i >= 0; i--) {
        let sr = xr[i], si = xi[i];
        const row = i * n;
        for (let j = i + 1; j < n; j++) { const ur = Ar[row + j], ui = Ai[row + j]; sr -= ur * xr[j] - ui * xi[j]; si -= ur * xi[j] + ui * xr[j]; }
        const dr = Ar[row + i], di = Ai[row + i], dd = dr * dr + di * di;
        xr[i] = (sr * dr + si * di) / dd; xi[i] = (si * dr - sr * di) / dd;
      }
      return [xr, xi];
    }
    // M^T z = b => U^T L^T (P z) = b. Step 1: U^T y = b; Step 2: L^T w = y; Step 3: z[piv[k]] = w[k].
    const wr = yr || new Float64Array(n), wi = yi || new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sr = br[i], si = bi[i];
      for (let j = 0; j < i; j++) { const ur = Ar[j * n + i], ui = Ai[j * n + i]; sr -= ur * wr[j] - ui * wi[j]; si -= ur * wi[j] + ui * wr[j]; }
      const dr = Ar[i * n + i], di = Ai[i * n + i], dd = dr * dr + di * di;
      wr[i] = (sr * dr + si * di) / dd; wi[i] = (si * dr - sr * di) / dd;
    }
    for (let i = n - 1; i >= 0; i--) {
      let sr = wr[i], si = wi[i];
      for (let j = i + 1; j < n; j++) { const lr = Ar[j * n + i], li = Ai[j * n + i]; sr -= lr * wr[j] - li * wi[j]; si -= lr * wi[j] + li * wr[j]; }
      wr[i] = sr; wi[i] = si;
    }
    for (let k = 0; k < n; k++) { xr[piv[k]] = wr[k]; xi[piv[k]] = wi[k]; }
    return [xr, xi];
  }
  function solveComplex(Ar, Ai, br, bi, n) {
    const piv = factorComplexLU(Ar, Ai, n);
    return solveComplexLU(Ar, Ai, piv, n, br, bi, false);
  }

  // ------------------------------------------------------------------ devices
  const E80 = Math.exp(80);
  const expl = a => (a > 80 ? E80 * (1 + a - 80) : Math.exp(a)), dexpl = a => (a > 80 ? E80 : Math.exp(a));
  const V = (x, i) => (i < 0 ? 0 : x[i]);
  // SPICE junction voltage limiting: grow forward-biased junctions logarithmically.
  function pnjlim(ctx, vnew, vold, vt, vcrit) {
    if (ctx.noLimit || !(vnew > vcrit && Math.abs(vnew - vold) > 2 * vt)) return vnew;
    ctx.limited = true;
    if (vold > 0) { const arg = 1 + (vnew - vold) / vt; return arg > 0 ? vold + vt * Math.log(arg) : vcrit; }
    return vt * Math.log(vnew / vt);
  }
  const add = (ctx, i, j, v) => { if (i >= 0 && j >= 0) ctx.A[i * ctx.n + j] += v; };
  const rhs = (ctx, i, v) => { if (i >= 0) ctx.b[i] += v; };
  function conductance(ctx, a, b, g) { add(ctx, a, a, g); add(ctx, b, b, g); add(ctx, a, b, -g); add(ctx, b, a, -g); }
  function incidence(ctx, a, b, br) { add(ctx, a, br, 1); add(ctx, b, br, -1); add(ctx, br, a, 1); add(ctx, br, b, -1); }
  // A nonlinear device linearised at V0: I[k] is the current into the device at terminal k and
  // J[k][j] = dI[k]/dV[j]. The Jacobian goes into A and the companion current into b.
  function stampNL(ctx, nodes, I, J, V0) {
    for (let k = 0; k < nodes.length; k++) {
      const r = nodes[k]; if (r < 0) continue;
      let s = I[k];
      for (let j = 0; j < nodes.length; j++) { s -= J[k][j] * V0[j]; add(ctx, r, nodes[j], J[k][j]); }
      ctx.b[r] -= s;
    }
  }
  // Time-dependent value of an independent source.
  function waveAt(w, t, dc, step, stop) {
    const a = w.args, g = (i, d) => (a[i] != null ? a[i] : d);
    switch (w.type) {
      case "pulse": {
        const v1 = g(0, 0), v2 = g(1, 0), td = g(2, 0), tr = g(3, 0) || step, tf = g(4, 0) || step, pw = a[5] != null ? a[5] : stop, per = a[6] || Infinity;
        if (t < td) return v1;
        let u = t - td; if (Number.isFinite(per) && per > 0) u %= per;
        if (u < tr) return v1 + (v2 - v1) * u / tr;
        if (u < tr + pw) return v2;
        if (u < tr + pw + tf) return v2 + (v1 - v2) * (u - tr - pw) / tf;
        return v1;
      }
      case "sin": {
        const vo = g(0, 0), va = g(1, 0), f = g(2, stop > 0 ? 1 / stop : 0), td = g(3, 0), th = g(4, 0), ph = g(5, 0) * Math.PI / 180;
        if (t < td) return vo + va * Math.sin(ph);
        return vo + va * Math.exp(-(t - td) * th) * Math.sin(2 * Math.PI * f * (t - td) + ph);
      }
      case "exp": {
        const v1 = g(0, 0), v2 = g(1, 0), td1 = g(2, 0), tau1 = g(3, step) || step, td2 = g(4, td1 + step), tau2 = g(5, step) || step;
        let v = v1;
        if (t >= td1) v += (v2 - v1) * (1 - Math.exp(-(t - td1) / tau1));
        if (t >= td2) v += (v1 - v2) * (1 - Math.exp(-(t - td2) / tau2));
        return v;
      }
      case "pwl": {
        if (t <= a[0]) return a[1];
        for (let i = 2; i < a.length; i += 2) if (t <= a[i]) return a[i - 1] + (a[i + 1] - a[i - 1]) * (t - a[i - 2]) / ((a[i] - a[i - 2]) || 1);
        return a[a.length - 1];
      }
    }
    return dc;
  }
  function breakpoints(w, stop, step) {
    const a = w.args, out = [];
    if (w.type === "pulse") {
      const td = a[2] || 0, tr = a[3] || step, tf = a[4] || step, pw = a[5] != null ? a[5] : stop, per = a[6] || Infinity;
      for (let base = td; base <= stop && out.length < 20000; base += per) { out.push(base, base + tr, base + tr + pw, base + tr + pw + tf); if (!Number.isFinite(per)) break; }
    } else if (w.type === "pwl") for (let i = 0; i < a.length; i += 2) out.push(a[i]);
    else if (w.type === "exp") out.push(a[2] || 0, a[4] != null ? a[4] : (a[2] || 0) + step);
    else if (w.type === "sin") out.push(a[3] || 0);
    return out.filter(t => t > 0 && t < stop);
  }
  function source(dev, spec) {
    dev.spec = spec;
    dev.value = ctx => {
      if (dev.override != null) return dev.override * ctx.srcScale;
      const s = dev.spec;
      if (ctx.mode === "tran" && s.wave) return waveAt(s.wave, ctx.t, s.dc ?? 0, ctx.step, ctx.stop);
      return (s.dc != null ? s.dc : s.wave ? waveAt(s.wave, 0, 0, 1, 1) : 0) * ctx.srcScale;
    };
  }

  // Resolve .param table (raw strings / {expressions}) into numeric map.
  function resolveParams(rawParams, overrides, evalOpts) {
    const raw = {...(rawParams || {})};
    const out = {};
    for (const [k, v] of Object.entries(overrides || {})) {
      const kl = k.toLowerCase();
      if (typeof v === "number" && Number.isFinite(v)) out[kl] = v;
      else raw[kl] = String(v);
    }
    const keys = Object.keys(raw).filter(k => !Object.prototype.hasOwnProperty.call(out, k));
    let remaining = keys.slice(), lastErr = null;
    for (let pass = 0; pass < Math.max(4, keys.length + 2) && remaining.length; pass++) {
      const next = [];
      let progress = false;
      for (const k of remaining) {
        const s = String(raw[k]).trim();
        const lit = num(s);
        if (Number.isFinite(lit) && !/[{}(+\-*/^]/.test(s.replace(/^[+-]/, "").replace(/e[+-]?\d+/i, ""))) {
          out[k] = lit; progress = true; continue;
        }
        try {
          out[k] = EX().evalParam(s, out, evalOpts);
          progress = true;
        } catch (e) { lastErr = e; next.push(k); }
      }
      remaining = next;
      if (!progress) break;
    }
    if (remaining.length) fail("Cannot resolve .param " + remaining[0] + (lastErr ? ": " + lastErr.message : "."));
    return out;
  }

  // ------------------------------------------------------------------ circuit construction
  // Flatten the deck (subcircuits expanded, names prefixed "X1.") into device objects whose
  // terminals are matrix rows (-1 for ground). Branch rows follow the node rows.
  // Work limits: expanded elements, matrix size (n² doubles: 4000 → 128 MB) and stored samples.
  const LIMITS = {elements: 200000, unknowns: 4000, samples: 2e7, steps: 500};
  function build(deck, options = {}) {
    const temp = Number.isFinite(options.temp) ? options.temp : (deck.temps?.length === 1 ? deck.temps[0] : (deck.options.temp != null ? num(deck.options.temp) : 27));
    const tnom = deck.options.tnom != null ? num(deck.options.tnom) : 27;
    const TK = temp + 273.15, TnomK = tnom + 273.15, VT_T = K * TK / Q;
    const evalOpts = {funcs: deck.funcs, temp, rng: options.rng || null, mcMode: options.mcMode || "nominal", wcSign: options.wcSign ?? 1, nextSign: options.nextSign || null};
    const rootParams = resolveParams(deck.params, options.paramOverrides, evalOpts);
    const rows = new Map(), names = [], devices = [], byName = new Map(), couplings = [], warnings = [...deck.warnings];
    const node = n => {
      const k = String(n).toLowerCase();
      if (k === "0" || k === "gnd" || k === "gnd!") return -1;
      if (!rows.has(k)) { rows.set(k, names.length); names.push(String(n)); }
      return rows.get(k);
    };
    const model = (name, types, where) => {
      const m = deck.models[String(name).toLowerCase()];
      if (!m) fail(where + ": no .model " + name + ".");
      if (!types.includes(m.type)) fail(where + ": model " + name + " is a " + m.type + ", expected " + types.join(" or ") + ".");
      return m;
    };
    const evalToken = (tok, P, where) => {
      if (tok == null) return NaN;
      const s = String(tok).trim();
      if (!s) return NaN;
      if (s.startsWith("{") || s.startsWith("'")) {
        try { return EX().evalParam(s, P, evalOpts); } catch (e) { fail(where + ": " + e.message); }
      }
      const n0 = num(s);
      if (Number.isFinite(n0)) return n0;
      if (Object.prototype.hasOwnProperty.call(P, s.toLowerCase())) return P[s.toLowerCase()];
      return NaN;
    };
    const substTokens = (tk, P, where) => tk.map(tok => {
      if (!tok.includes("{") && !tok.startsWith("'")) return tok;
      if (/^[A-Za-z_]\w*=\{/.test(tok)) {
        const i = tok.indexOf("=");
        const v = evalToken(tok.slice(i + 1), P, where);
        return tok.slice(0, i + 1) + String(v);
      }
      if (tok.startsWith("{") || tok.startsWith("'")) return String(evalToken(tok, P, where));
      return tok.replace(/\{([^}]+)\}/g, (_, inner) => String(evalToken("{" + inner + "}", P, where)));
    });
    let internal = 0, expanded = 0;
    const branchOwners = [];
    const partTol = devName => options.partTolerances ? (options.partTolerances[devName] ?? options.partTolerances[devName.toLowerCase()] ?? options.partTolerances[devName.toUpperCase()] ?? 0) : 0;
    const mcScale = (devName, pfx) => {
      const pt = partTol(devName);
      if (!(pt > 0) || !options.rng || pfx) return 1;
      const frac = options.mcMode === "uniform" ? (options.rng.next() * 2 - 1)
        : options.mcMode === "worstcase" ? (options.nextSign ? options.nextSign() : (options.wcSign ?? 1))
        : Math.max(-1, Math.min(1, options.rng.gaussian() / 3));
      return 1 + frac * pt;
    };
    function element(el, prefix, map, depth, P = rootParams) {
      // Subcircuit fan-out is bounded while expanding (10 levels of 10 instances is 10^10
      // elements from 1 KB of text): fail fast instead of exhausting memory.
      if (++expanded > LIMITS.elements) fail("The circuit expands to more than " + LIMITS.elements.toLocaleString("en") + " elements (subcircuits included); this simulator handles board-level circuits.");
      const rawTk = el.tokens, name = prefix + rawTk[0], L = el.letter, where = el.where + " (" + name + ")";
      const tk = L === "B" ? rawTk : substTokens(rawTk, P, where);
      const nodeOf = t => { const k = t.toLowerCase(); return map && map.has(k) ? map.get(k) : node(k === "0" || k === "gnd" || !prefix ? t : prefix + t); };
      const n = i => { const t = tk[i]; if (t == null) fail(where + ": missing a node."); return nodeOf(t); };
      const value = i => { const v = evalToken(tk[i], P, where); if (!Number.isFinite(v)) fail(where + ": bad value \"" + (tk[i] ?? "") + "\"."); return v; };
      const dev = {name, letter: L, key: name.toLowerCase()};
      const branch = () => { dev.br = true; branchOwners.push(dev); };
      switch (L) {
        case "R": {
          dev.a = n(1); dev.b = n(2);
          let r0 = value(3);
          const inst = kv(tk.slice(4));
          const tc1 = inst.tc1 != null ? num(inst.tc1) : (inst.tc != null ? num(inst.tc) : 0);
          const tc2 = inst.tc2 != null ? num(inst.tc2) : 0;
          const dT = temp - tnom;
          let r = r0 * (1 + tc1 * dT + tc2 * dT * dT) * mcScale(name, prefix);
          if (r === 0) fail(where + ": zero resistance; use a 0 V source.");
          dev.r = r;
          dev.noiseless = tk.slice(4).some(w => /^noiseless$/i.test(w));
          dev.load = ctx => conductance(ctx, dev.a, dev.b, 1 / r);
          if (!dev.noiseless) dev.noise = (f, tK) => [{a: dev.a, b: dev.b, s: 4 * K * tK / Math.abs(r)}];
          break;
        }
        case "C": {
          const cVal = value(3) * mcScale(name, prefix);
          const ic = kv(tk.slice(4)).ic; capacitor(dev, n(1), n(2), cVal, ic != null ? num(ic) : null); break;
        }
        case "L": {
          dev.a = n(1); dev.b = n(2);
          dev.l = value(3) * mcScale(name, prefix);
          const ic = kv(tk.slice(4)).ic; if (ic != null) dev.ic = num(ic); branch();
          dev.ip = 0; dev.vp = 0; dev.coupled = [];
          dev.load = ctx => {
            incidence(ctx, dev.a, dev.b, dev.row);
            if (ctx.mode !== "tran") return;
            const kTr = ctx.method === "be" ? 1 : 2;
            const r = kTr * dev.l / ctx.h;
            add(ctx, dev.row, dev.row, -r);
            let rh = -r * dev.ip - (ctx.method === "be" ? 0 : dev.vp);
            for (const c of dev.coupled) {
              const rm = kTr * c.m / ctx.h;
              add(ctx, dev.row, c.other.row, -rm);
              rh -= rm * c.other.ip;
            }
            rhs(ctx, dev.row, rh);
          };
          dev.ac = (ctx, w) => {
            ctx.Ai[dev.row * ctx.n + dev.row] -= w * dev.l;
            for (const c of dev.coupled) ctx.Ai[dev.row * ctx.n + c.other.row] -= w * c.m;
          };
          dev.init = (x, uic) => { dev.ip = uic && dev.ic != null ? dev.ic : x[dev.row]; dev.vp = V(x, dev.a) - V(x, dev.b); };
          dev.accept = x => { dev.ip = x[dev.row]; dev.vp = V(x, dev.a) - V(x, dev.b); };
          break;
        }
        case "K": {
          // Kname L1 L2 [L3 ...] k
          if (tk.length < 4) fail(where + ": K coupling needs at least two inductors and a coupling factor k.");
          const kVal = evalToken(tk[tk.length - 1], P, where);
          if (!Number.isFinite(kVal) || Math.abs(kVal) >= 1) fail(where + ": coupling factor k must be in (-1, 1).");
          const inds = tk.slice(1, -1).map(x => (prefix + x).toLowerCase());
          couplings.push({name, inds, k: kVal, where});
          return;
        }
        case "V": case "I": {
          dev.a = n(1); dev.b = n(2); source(dev, sourceSpec(tk.slice(3), where));
          if (L === "V") {
            branch();
            dev.load = ctx => { incidence(ctx, dev.a, dev.b, dev.row); rhs(ctx, dev.row, dev.value(ctx)); };
            dev.acRhs = ctx => { ctx.br[dev.row] += dev.spec.acMag * Math.cos(dev.spec.acPhase * Math.PI / 180); ctx.bi[dev.row] += dev.spec.acMag * Math.sin(dev.spec.acPhase * Math.PI / 180); };
          } else {
            dev.load = ctx => { const i = dev.value(ctx); rhs(ctx, dev.a, -i); rhs(ctx, dev.b, i); };
            dev.acRhs = ctx => {
              const re = dev.spec.acMag * Math.cos(dev.spec.acPhase * Math.PI / 180), im = dev.spec.acMag * Math.sin(dev.spec.acPhase * Math.PI / 180);
              if (dev.a >= 0) { ctx.br[dev.a] -= re; ctx.bi[dev.a] -= im; } if (dev.b >= 0) { ctx.br[dev.b] += re; ctx.bi[dev.b] += im; }
            };
          }
          break;
        }
        case "E": case "G": {
          dev.a = n(1); dev.b = n(2); dev.cp = n(3); dev.cn = n(4); const g = value(5);
          if (L === "E") { branch(); dev.load = ctx => { incidence(ctx, dev.a, dev.b, dev.row); add(ctx, dev.row, dev.cp, -g); add(ctx, dev.row, dev.cn, g); }; }
          else dev.load = ctx => { add(ctx, dev.a, dev.cp, g); add(ctx, dev.a, dev.cn, -g); add(ctx, dev.b, dev.cp, -g); add(ctx, dev.b, dev.cn, g); };
          break;
        }
        case "F": case "H": {
          dev.a = n(1); dev.b = n(2); dev.ctrl = (prefix + tk[3]).toLowerCase(); dev.ctrlWhere = where; const g = value(4);
          if (L === "H") { branch(); dev.load = ctx => { incidence(ctx, dev.a, dev.b, dev.row); add(ctx, dev.row, dev.ctrlDev.row, -g); }; }
          else dev.load = ctx => { add(ctx, dev.a, dev.ctrlDev.row, g); add(ctx, dev.b, dev.ctrlDev.row, -g); };
          break;
        }
        case "S": {
          // Voltage-controlled switch: Sname n+ n- nc+ nc- model
          const m = model(tk[5], ["sw", "vswitch"], where), p = m.params;
          const ron = Math.max(1e-6, p.ron ?? 1), roff = Math.max(ron * 10, p.roff ?? 1e9);
          const gon = 1 / ron, goff = 1 / roff;
          const vt = p.vt ?? (p.von != null && p.voff != null ? 0.5 * (p.von + p.voff) : 0.5);
          const vh = Math.abs(p.vh ?? (p.von != null && p.voff != null ? 0.5 * Math.abs(p.von - p.voff) : 0.05));
          const span = Math.max(vh, 1e-3), dir = (p.von != null && p.voff != null && p.von < p.voff) ? -1 : 1;
          dev.a = n(1); dev.b = n(2); dev.cp = n(3); dev.cn = n(4); dev.model = m.name;
          dev.load = ctx => {
            const va = V(ctx.x, dev.a), vb = V(ctx.x, dev.b), vcp = V(ctx.x, dev.cp), vcn = V(ctx.x, dev.cn);
            const vsw = va - vb, vc = vcp - vcn, u = dir * (vc - vt) / span;
            const th = Math.tanh(u), s = 0.5 * (1 + th), ds = 0.5 * (1 - th * th) * dir / span;
            const g = goff + (gon - goff) * s, dg = (gon - goff) * ds;
            const i = g * vsw, di_vc = dg * vsw;
            stampNL(ctx, [dev.a, dev.b, dev.cp, dev.cn], [i, -i, 0, 0],
              [[g, -g, di_vc, -di_vc], [-g, g, -di_vc, di_vc], [0, 0, 0, 0], [0, 0, 0, 0]],
              [va, vb, vcp, vcn]);
          };
          break;
        }
        case "W": {
          // Current-controlled switch: Wname n+ n- Vctrl model
          const m = model(tk[4], ["csw", "iswitch"], where), p = m.params;
          const ron = Math.max(1e-6, p.ron ?? 1), roff = Math.max(ron * 10, p.roff ?? 1e9);
          const gon = 1 / ron, goff = 1 / roff;
          const it = p.it ?? (p.ion != null && p.ioff != null ? 0.5 * (p.ion + p.ioff) : 0.001);
          const ih = Math.abs(p.ih ?? (p.ion != null && p.ioff != null ? 0.5 * Math.abs(p.ion - p.ioff) : 1e-4));
          const span = Math.max(ih, 1e-6);
          dev.a = n(1); dev.b = n(2); dev.ctrl = (prefix + tk[3]).toLowerCase(); dev.ctrlWhere = where; dev.model = m.name;
          dev.load = ctx => {
            const va = V(ctx.x, dev.a), vb = V(ctx.x, dev.b), ic = V(ctx.x, dev.ctrlDev.row);
            const vsw = va - vb, u = (ic - it) / span, th = Math.tanh(u);
            const g = goff + (gon - goff) * 0.5 * (1 + th), dg = (gon - goff) * 0.5 * (1 - th * th) / span;
            const i = g * vsw, di_ic = dg * vsw;
            stampNL(ctx, [dev.a, dev.b, dev.ctrlDev.row], [i, -i, 0],
              [[g, -g, di_ic], [-g, g, -di_ic], [0, 0, 0]], [va, vb, ic]);
          };
          break;
        }
        case "B": behavioural(dev, el, n, nodeOf, prefix, where, P); break;
        case "D": diode(dev, n, tk, model(tk[3], ["d"], where), where); break;
        case "Q": bjt(dev, n, tk, where); break;
        case "M": mosfet(dev, n, tk, where); break;
        case "X": {
          if (depth > 20) fail(where + ": subcircuits nest too deeply.");
          const nodesTk = [], instOverrides = {};
          for (const tok of tk.slice(1)) {
            if (/^params:?$/i.test(tok)) continue;
            if (tok.includes("=")) {
              const eq = /^(\w+)=(.+)$/.exec(tok);
              if (eq) instOverrides[eq[1].toLowerCase()] = evalToken(eq[2], P, where);
            } else nodesTk.push(tok);
          }
          const subName = nodesTk.pop(), def = deck.subckts[String(subName).toLowerCase()];
          if (!def) {
            if (options.missing === "skip") { warnings.push(name + ": no .subckt " + subName + "; left out of the simulation."); return; }
            fail(where + ": no .subckt " + subName + ".");
          }
          if (def.ports.length !== nodesTk.length) fail(where + ": " + subName + " has " + def.ports.length + " pins; " + nodesTk.length + " were connected.");
          const subP = def.defaults && Object.keys(def.defaults).length || Object.keys(instOverrides).length
            ? resolveParams({...P, ...(def.defaults || {})}, instOverrides, evalOpts) : P;
          const m = new Map(def.ports.map((p, i) => [p.toLowerCase(), nodeOf(nodesTk[i])]));
          for (const e of def.elements) element(e, name + ".", m, depth + 1, subP);
          return;
        }
      }
      if (byName.has(dev.key)) fail(where + ": " + name + " is defined twice.");
      byName.set(dev.key, dev); devices.push(dev);
    }
    function capacitor(dev, a, b, c, ic) {
      Object.assign(dev, {a, b, c, ic, vp: 0, ip: 0});
      dev.load = ctx => {
        if (ctx.mode !== "tran") return;
        const g = (ctx.method === "be" ? 1 : 2) * c / ctx.h, ieq = g * dev.vp + (ctx.method === "be" ? 0 : dev.ip);
        conductance(ctx, a, b, g); rhs(ctx, a, ieq); rhs(ctx, b, -ieq);
      };
      dev.ac = (ctx, w) => { const y = w * c; for (const [i, j, s] of [[a, a, 1], [b, b, 1], [a, b, -1], [b, a, -1]]) if (i >= 0 && j >= 0) ctx.Ai[i * ctx.n + j] += s * y; };
      dev.init = (x, uic) => { dev.vp = uic && ic != null ? ic : V(x, a) - V(x, b); dev.ip = 0; };
      dev.accept = (x, ctx) => { const v = V(x, a) - V(x, b), g = (ctx.method === "be" ? 1 : 2) * c / ctx.h; dev.ip = ctx.method === "be" ? g * (v - dev.vp) : g * (v - dev.vp) - dev.ip; dev.vp = v; };
    }
    // Behavioural source. The expression's V() nodes and I() sources become the variables x; its
    // value f and gradient d linearise it for Newton: V: v(a)-v(b) = f; I: current f leaves a and
    // enters b; Q: the current is dQ/dt (trapezoidal or backward Euler companion; jw*dQ/dx in AC).
    function behavioural(dev, el, n, nodeOf, prefix, where, P) {
      dev.a = n(1); dev.b = n(2); dev.kind = el.kind;
      let f;
      try { f = EX().compile(el.parsed, P, evalOpts); } catch (e) { fail(where + ": " + e.message); }
      dev.vars = el.parsed.vars.map(v => (v.t === "v" ? {row: nodeOf(v.node)} : {ctrl: (prefix + v.name).toLowerCase()}));
      if (dev.vars.some(v => v.ctrl)) { dev.ctrlList = dev.vars.filter(v => v.ctrl); dev.ctrlWhere = where; }
      const rowsOf = () => dev.rows || (dev.rows = dev.vars.map(v => (v.ctrl ? v.dev.row : v.row)));
      const evalAt = (x, ctx) => { const r = rowsOf(), xs = r.map(i => V(x, i)); return {r, xs, ...f(xs, {time: ctx.mode === "tran" ? ctx.t : 0, temp})}; };
      const current = (ctx, i, d, r, xs) => {
        let s = i;
        for (let k = 0; k < r.length; k++) { add(ctx, dev.a, r[k], d[k]); add(ctx, dev.b, r[k], -d[k]); s -= d[k] * xs[k]; }
        rhs(ctx, dev.a, -s); rhs(ctx, dev.b, s);
      };
      if (el.kind === "v") {
        dev.br = true; branchOwners.push(dev);
        dev.load = ctx => {
          const {r, xs, v, d} = evalAt(ctx.x, ctx);
          incidence(ctx, dev.a, dev.b, dev.row);
          let s = v; for (let k = 0; k < r.length; k++) { add(ctx, dev.row, r[k], -d[k]); s -= d[k] * xs[k]; }
          rhs(ctx, dev.row, s);
        };
      } else if (el.kind === "i") {
        dev.load = ctx => { const {r, xs, v, d} = evalAt(ctx.x, ctx); current(ctx, v, d, r, xs); };
      } else {
        dev.qp = 0; dev.ip = 0; dev.qd = null;
        dev.load = ctx => {
          const {r, xs, v, d} = evalAt(ctx.x, ctx);
          if (ctx.mode !== "tran") { dev.qd = d; dev.qr = r; return; }
          const g = (ctx.method === "be" ? 1 : 2) / ctx.h, i = g * (v - dev.qp) - (ctx.method === "be" ? 0 : dev.ip);
          current(ctx, i, d.map(x => x * g), r, xs);
        };
        dev.ac = (ctx, w) => {
          if (!dev.qd) return;
          for (let k = 0; k < dev.qr.length; k++) for (const [row, s] of [[dev.a, 1], [dev.b, -1]]) if (row >= 0 && dev.qr[k] >= 0) ctx.Ai[row * ctx.n + dev.qr[k]] += s * w * dev.qd[k];
        };
        dev.init = x => { dev.qp = evalAt(x, {mode: "dc"}).v; dev.ip = 0; };
        dev.accept = (x, ctx) => { const q = evalAt(x, ctx).v, g = (ctx.method === "be" ? 1 : 2) / ctx.h; dev.ip = ctx.method === "be" ? g * (q - dev.qp) : g * (q - dev.qp) - dev.ip; dev.qp = q; };
      }
    }
    function diode(dev, n, tk, m, where) {
      const p = m.params, area = isNum(tk[4]) ? num(tk[4]) : 1, nn = p.n ?? 1, eg = p.eg ?? 1.11, xti = p.xti ?? 3;
      const tRatio = TK / TnomK;
      const isScale = temp === tnom ? 1 : Math.pow(tRatio, xti / nn) * Math.exp((eg / nn) * (tRatio - 1) / VT_T);
      const is = (p.is ?? 1e-14) * area * isScale;
      const dT = temp - tnom;
      const rs = ((p.rs ?? 0) / area) * (1 + (p.trs1 ?? 0) * dT + (p.trs2 ?? 0) * dT * dT);
      const nvt = nn * VT_T;
      const bv = p.bv, ibv = p.ibv ?? 1e-3, cjo = (p.cjo ?? 0) * area, kf = p.kf ?? 0, af = p.af ?? 1;
      dev.a = n(1); dev.k = n(2); dev.model = m.name;
      if (rs > 0) {
        const mid = node(dev.name + "#a" + internal++);
        devices.push({name: dev.name + "#rs", load: ctx => conductance(ctx, dev.a, mid, 1 / rs), noise: (f, tK) => [{a: dev.a, b: mid, s: 4 * K * tK / rs}]});
        dev.ai = mid;
      } else dev.ai = dev.a;
      if (cjo > 0) { const cap = {name: dev.name + "#cj", letter: "C"}; capacitor(cap, dev.ai, dev.k, cjo, null); devices.push(cap); }
      const vcrit = nvt * Math.log(nvt / (Math.SQRT2 * is));
      dev.vd = 0;
      dev.load = ctx => {
        let vd = V(ctx.x, dev.ai) - V(ctx.x, dev.k);
        vd = pnjlim(ctx, vd, dev.vd, nvt, vcrit);
        if (bv != null && !ctx.noLimit && vd < -bv) vd = -bv - pnjlim(ctx, -bv - vd, -bv - dev.vd, nvt, vcrit);
        dev.vd = vd;
        let id = is * (expl(vd / nvt) - 1), gd = is * dexpl(vd / nvt) / nvt;
        if (bv != null) { const a = -(vd + bv) / nvt; id -= ibv * expl(a); gd += ibv * dexpl(a) / nvt; }
        id += ctx.gmin * vd; gd += ctx.gmin; dev.id = id; dev.gd = gd;
        const vk = V(ctx.x, dev.k);
        stampNL(ctx, [dev.ai, dev.k], [id, -id], [[gd, -gd], [-gd, gd]], [vk + vd, vk]);
      };
      dev.noise = f => [{a: dev.ai, b: dev.k, s: 2 * Q * Math.abs(dev.id || 0) + (kf > 0 ? kf * Math.pow(Math.max(Math.abs(dev.id || 0), 1e-30), af) / Math.max(f, 1e-30) : 0)}];
      dev.info = () => ({vd: dev.vd, id: dev.id});
    }
    function pickModel(tk, from, types, where) {
      let mi = -1;
      for (let i = from; i < tk.length; i++) if (!tk[i].includes("=") && deck.models[tk[i].toLowerCase()]) { mi = i; break; }
      if (mi < 0) for (let i = tk.length - 1; i >= from; i--) if (!tk[i].includes("=") && !isNum(tk[i])) { mi = i; break; }
      if (mi < 0) fail(where + ": missing a model name.");
      return [mi, model(tk[mi], types, where)];
    }
    function bjt(dev, n, tk, where) {
      const [mi, m] = pickModel(tk, 4, ["npn", "pnp"], where), p = m.params, pol = m.type === "pnp" ? -1 : 1;
      if (mi < 4) fail(where + ": a BJT needs collector, base and emitter nodes.");
      const area = isNum(tk[mi + 1]) ? num(tk[mi + 1]) : 1, eg = p.eg ?? 1.11, xti = p.xti ?? 3, xtb = p.xtb ?? 0;
      const tRatio = TK / TnomK;
      const isScale = temp === tnom ? 1 : Math.pow(tRatio, xti) * Math.exp(eg * (tRatio - 1) / VT_T);
      const is = (p.is ?? 1e-16) * area * isScale;
      const bf = (p.bf ?? 100) * (temp === tnom ? 1 : Math.pow(tRatio, xtb)), br = p.br ?? 1, nf = p.nf ?? 1, nr = p.nr ?? 1;
      const vaf = p.vaf || Infinity, vtf = nf * VT_T, vtr = nr * VT_T, vcrit = VT_T * Math.log(VT_T / (Math.SQRT2 * is));
      const kf = p.kf ?? 0, af = p.af ?? 1;
      dev.c = n(1); dev.b = n(2); dev.e = n(3); dev.model = m.name; dev.vbe = 0; dev.vbc = 0;
      dev.load = ctx => {
        const x = ctx.x, vc = V(x, dev.c), vb = V(x, dev.b), ve = V(x, dev.e);
        let vbe = pol * (vb - ve), vbc = pol * (vb - vc);
        vbe = pnjlim(ctx, vbe, dev.vbe, vtf, vcrit); vbc = pnjlim(ctx, vbc, dev.vbc, vtr, vcrit);
        dev.vbe = vbe; dev.vbc = vbc;
        const iF = is * (expl(vbe / vtf) - 1) + ctx.gmin * vbe, gF = is * dexpl(vbe / vtf) / vtf + ctx.gmin;
        const iR = is * (expl(vbc / vtr) - 1) + ctx.gmin * vbc, gR = is * dexpl(vbc / vtr) / vtr + ctx.gmin;
        const kq = 1 - vbc / vaf, ict = (iF - iR) * kq;
        const ic = ict - iR / br, ib = iF / bf + iR / br;
        const dIc_be = gF * kq, dIc_bc = -gR * kq - (iF - iR) / vaf - gR / br, dIb_be = gF / bf, dIb_bc = gR / br;
        dev.ic = pol * ic; dev.ib = pol * ib;
        // Terminal currents into the device and their derivatives with respect to (vc, vb, ve).
        const rowC = [-dIc_bc, dIc_be + dIc_bc, -dIc_be], rowB = [-dIb_bc, dIb_be + dIb_bc, -dIb_be], rowE = rowC.map((v, i) => -(v + rowB[i]));
        const Ic = pol * ic, Ib = pol * ib;
        // Linearise around the limited junction voltages (consistent terminal voltages).
        const v0 = [vb - pol * vbc, vb, vb - pol * vbe];
        stampNL(ctx, [dev.c, dev.b, dev.e], [Ic, Ib, -(Ic + Ib)], [rowC, rowB, rowE], v0);
      };
      dev.noise = f => [
        {a: dev.c, b: dev.e, s: 2 * Q * Math.abs(dev.ic || 0)},
        {a: dev.b, b: dev.e, s: 2 * Q * Math.abs(dev.ib || 0) + (kf > 0 ? kf * Math.pow(Math.max(Math.abs(dev.ib || 0), 1e-30), af) / Math.max(f, 1e-30) : 0)}
      ];
      dev.info = () => ({ic: dev.ic, ib: dev.ib, vbe: dev.vbe * pol, vce: pol * (dev.vbe - dev.vbc)});
    }
    function mosfet(dev, n, tk, where) {
      const [mi, m] = pickModel(tk, 4, ["nmos", "pmos"], where), p = m.params, pol = m.type === "pmos" ? -1 : 1, inst = kv(tk.slice(mi + 1));
      const w = inst.w != null ? num(inst.w) : p.w ?? 1e-4, l = inst.l != null ? num(inst.l) : p.l ?? 1e-4;
      const kpScale = temp === tnom ? 1 : Math.pow(TK / TnomK, -1.5);
      const beta = (p.kp ?? 2e-5) * kpScale * w / l, vth = pol * (p.vto ?? 0), lambda = p.lambda ?? 0;
      const kf = p.kf ?? 0, af = p.af ?? 1, cox = p.cox ?? 3.45e-4;
      dev.d = n(1); dev.g = n(2); dev.s = n(3); dev.model = m.name; dev.vgs = 0; dev.vds = 0; dev.gm = 0; dev.gds = 0;
      dev.load = ctx => {
        const x = ctx.x, vd = V(x, dev.d), vg = V(x, dev.g), vs = V(x, dev.s);
        let vgs = pol * (vg - vs), vds = pol * (vd - vs);
        if (!ctx.noLimit) {
          const cl = (v, o, s) => (Math.abs(v - o) > s ? (ctx.limited = true, o + Math.sign(v - o) * s) : v);
          vgs = cl(vgs, dev.vgs, Math.max(0.5, Math.abs(dev.vgs - vth) * 0.5)); vds = cl(vds, dev.vds, Math.max(2, Math.abs(dev.vds) * 0.5));
        }
        dev.vgs = vgs; dev.vds = vds;
        // Reverse mode: the terminals swap roles so vds' >= 0.
        const rev = vds < 0, vgsN = rev ? vgs - vds : vgs, vdsN = rev ? -vds : vds, vov = vgsN - vth, cl = 1 + lambda * vdsN;
        let id = 0, gm = 0, gds = 0, region = "cutoff";
        if (vov > 0) {
          if (vdsN < vov) { region = "triode"; id = beta * (vov * vdsN - vdsN * vdsN / 2) * cl; gm = beta * vdsN * cl; gds = beta * (vov - vdsN) * cl + beta * (vov * vdsN - vdsN * vdsN / 2) * lambda; }
          else { region = "saturation"; id = beta / 2 * vov * vov * cl; gm = beta * vov * cl; gds = beta / 2 * vov * vov * lambda; }
        }
        gds += ctx.gmin;
        id += ctx.gmin * vdsN;
        const D = rev ? dev.s : dev.d, S = rev ? dev.d : dev.s, vS = rev ? vd : vs;
        const Id = pol * id;
        dev.id = rev ? -Id : Id; dev.region = region; dev.gm = gm; dev.gds = gds;
        const rowD = [gds, gm, -(gm + gds)], rowS = rowD.map(v => -v);
        stampNL(ctx, [D, dev.g, S], [Id, 0, -Id], [rowD, [0, 0, 0], rowS], [vS + pol * vdsN, vS + pol * vgsN, vS]);
      };
      dev.noise = (f, tK) => {
        const sTherm = dev.region === "saturation" ? (8 / 3) * K * tK * dev.gm : 4 * K * tK * dev.gds;
        const sFlick = kf > 0 ? kf * Math.pow(Math.max(Math.abs(dev.id || 0), 1e-30), af) / Math.max(cox * l * l * f, 1e-30) : 0;
        return [{a: dev.d, b: dev.s, s: sTherm + sFlick}];
      };
      dev.info = () => ({id: dev.id, vgs: pol * dev.vgs, vds: pol * dev.vds, region: dev.region});
    }
    for (const el of deck.elements) element(el, "", null, 0, rootParams);
    for (const c of couplings) {
      const ls = c.inds.map(k => {
        const d = byName.get(k);
        if (!d || d.letter !== "L") fail(c.where + ": coupled element " + k + " must be an inductor.");
        return d;
      });
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
        const m = c.k * Math.sqrt(ls[i].l * ls[j].l);
        ls[i].coupled.push({other: ls[j], m});
        ls[j].coupled.push({other: ls[i], m});
      }
    }
    for (const dev of devices) if (dev.ctrl) {
      dev.ctrlDev = byName.get(dev.ctrl);
      if (!dev.ctrlDev || !dev.ctrlDev.br) fail(dev.ctrlWhere + ": the controlling element " + dev.ctrl + " must be a voltage source or inductor.");
    }
    for (const dev of devices) for (const v of dev.ctrlList || []) {
      v.dev = byName.get(v.ctrl);
      if (!v.dev || !v.dev.br) fail(dev.ctrlWhere + ": I(" + v.ctrl + ") must name a voltage source, inductor or B voltage source.");
    }
    const nNodes = names.length;
    branchOwners.forEach((d, i) => { d.row = nNodes + i; });
    if (!nNodes) fail("The circuit has no nodes besides ground.");
    const unknowns = nNodes + branchOwners.length;
    if (unknowns > LIMITS.unknowns) fail("The circuit has " + unknowns + " unknowns; the dense solver is limited to " + LIMITS.unknowns + ".");
    return {names, rows, devices, byName, nNodes, n: nNodes + branchOwners.length, branches: branchOwners, warnings, temp, TK, params: rootParams};
  }

  // ------------------------------------------------------------------ Newton–Raphson
  function newton(ckt, x0, ctx, maxIter) {
    const n = ckt.n, opt = ckt.opt;
    let x = Float64Array.from(x0), polished = !ctx.polish;
    ctx.n = n;
    for (let it = 0; it < maxIter; it++) {
      // One matrix buffer per context, cleared each iteration, instead of a new n² array.
      if (ctx.A?.length === n * n) ctx.A.fill(0); else ctx.A = new Float64Array(n * n);
      if (ctx.b?.length === n) ctx.b.fill(0); else ctx.b = new Float64Array(n);
      ctx.x = x; ctx.limited = false;
      for (const d of ckt.devices) d.load(ctx);
      for (let i = 0; i < ckt.nNodes; i++) ctx.A[i * n + i] += ctx.gdiag;
      if (ctx.force) for (const [r, v] of ctx.force) { ctx.A[r * n + r] += 1; ctx.b[r] += v; }
      let xn;
      try { xn = solveReal(ctx.A, ctx.b, n); }
      catch (e) { if (e.message === "singular") throw Error("The circuit matrix is singular near " + rowName(ckt, e.row) + " (a floating node, a loop of voltage sources or inductors, or a cut set of current sources)."); throw e; }
      ckt.iterations++;
      let ok = !ctx.limited;
      for (let i = 0; i < n && ok; i++) {
        if (!Number.isFinite(xn[i])) throw Error("The solution diverged.");
        const tol = opt.reltol * Math.max(Math.abs(xn[i]), Math.abs(x[i])) + (i < ckt.nNodes ? opt.vntol : opt.abstol);
        if (Math.abs(xn[i] - x[i]) > tol) ok = false;
      }
      for (let i = 0; i < n; i++) if (!Number.isFinite(xn[i])) throw Error("The solution diverged.");
      x = xn;
      // DC solutions take one more (quadratically converging) step once within tolerance.
      if (ok && it > 0) { if (polished) return x; polished = true; }
    }
    return null;
  }
  const rowName = (ckt, r) => (r < ckt.nNodes ? "node " + ckt.names[r] : ckt.branches[r - ckt.nNodes] ? "the branch of " + ckt.branches[r - ckt.nNodes].name : "row " + r);
  // Operating point with gmin stepping and source stepping as fallbacks.
  function operatingPoint(ckt, x0, extra = {}) {
    const opt = ckt.opt, base = {mode: "dc", gmin: opt.gmin, gdiag: opt.gmin, srcScale: 1, polish: true, ...extra};
    let x = newton(ckt, x0 || new Float64Array(ckt.n), {...base}, opt.itl1);
    if (x) return x;
    x = new Float64Array(ckt.n);
    let ok = true;
    for (let g = 1e-2; g >= opt.gmin * 0.99; g /= 10) { const r = newton(ckt, x, {...base, gdiag: g}, opt.itl1); if (!r) { ok = false; break; } x = r; }
    if (ok) { const r = newton(ckt, x, {...base}, opt.itl1); if (r) return r; }
    x = new Float64Array(ckt.n);
    let s = 0, ds = 0.1;
    while (s < 1) {
      const next = Math.min(1, s + ds), r = newton(ckt, x, {...base, srcScale: next}, opt.itl1);
      if (r) { x = r; s = next; ds = Math.min(ds * 2, 0.25); }
      else { ds /= 4; if (ds < 1e-6) break; }
    }
    if (s >= 1) return x;
    throw Error("No DC operating point: Newton iterations did not converge, even with gmin and source stepping.");
  }

  // ------------------------------------------------------------------ analyses
  const sigName = (ckt, r) => (r < ckt.nNodes ? "v(" + ckt.names[r] + ")" : "i(" + ckt.branches[r - ckt.nNodes].name + ")");
  function signals(ckt) { const out = []; for (let r = 0; r < ckt.n; r++) out.push({name: sigName(ckt, r), kind: r < ckt.nNodes ? "v" : "i", re: []}); return out; }
  function push(sig, x) { for (let r = 0; r < sig.length; r++) sig[r].re.push(x[r]); }
  function icForce(ckt, ic) {
    const f = [];
    for (const [k, v] of Object.entries(ic || {})) { const r = ckt.rows.get(k); if (r == null) ckt.warnings.push(".ic names an unknown node " + k + "."); else f.push([r, v]); }
    return f;
  }
  function op(ckt, deck) {
    const x = operatingPoint(ckt, null, {force: icForce(ckt, deck.ic)});
    const nodes = {}, currents = {}, devices = {};
    for (let r = 0; r < ckt.nNodes; r++) nodes[ckt.names[r]] = x[r];
    for (const d of ckt.branches) currents[d.name] = x[d.row];
    finalLoad(ckt, x);
    for (const d of ckt.devices) if (d.info) devices[d.name] = {type: d.letter, model: d.model, ...d.info()};
    return {type: "op", nodes, currents, devices, x: Array.from(x)};
  }
  function finalLoad(ckt, x) {
    const ctx = {mode: "dc", gmin: ckt.opt.gmin, gdiag: ckt.opt.gmin, srcScale: 1, noLimit: true, n: ckt.n, A: new Float64Array(ckt.n * ckt.n), b: new Float64Array(ckt.n), x};
    for (const d of ckt.devices) d.load(ctx);
    return ctx;
  }
  function dc(ckt, an, sampleLimit = LIMITS.samples) {
    const src = ckt.byName.get(String(an.source).toLowerCase());
    if (!src || (src.letter !== "V" && src.letter !== "I")) fail(".dc sweeps an independent source; " + an.source + " is not one.");
    const {start, stop} = an; let step = Math.abs(an.step);
    if (![start, stop, step].every(Number.isFinite) || step === 0) fail(".dc needs a non-zero step.");
    const count = Math.floor(Math.abs(stop - start) / step + 1e-9) + 1;
    if (count > 1e5) fail(".dc would take more than 100 000 points.");
    if (count * ckt.n > sampleLimit) fail(".dc would store " + count * ckt.n + " samples (limit " + sampleLimit + "); sweep fewer points.");
    step *= stop >= start ? 1 : -1;
    const sig = signals(ckt), xs = [];
    let x = null;
    try {
      for (let i = 0; i < count; i++) {
        src.override = start + i * step; xs.push(src.override);
        x = operatingPoint(ckt, x); push(sig, x);
      }
    } finally { src.override = null; }
    return {type: "dc", xName: src.name, x: xs, signals: sig};
  }
  function ac(ckt, an, sampleLimit = LIMITS.samples) {
    const freqs = freqGrid(an.sweep || "dec", an.points, an.fstart, an.fstop, ".ac");
    if (freqs.length * ckt.n * 2 > sampleLimit) fail(".ac would store too many samples; use fewer points.");
    const x0 = operatingPoint(ckt, null), G = finalLoad(ckt, x0).A, n = ckt.n;
    const sig = signals(ckt); for (const s of sig) s.im = [];
    const Ar = new Float64Array(n * n), Ai = new Float64Array(n * n);
    const br = new Float64Array(n), bi = new Float64Array(n);
    const xr = new Float64Array(n), xi = new Float64Array(n), piv = new Int32Array(n);
    const ctx = {n, Ai, br, bi};
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      Ar.set(G); Ai.fill(0); br.fill(0); bi.fill(0);
      // A much smaller shunt than the DC gmin: at a resonator's motional node (|Z| ~ MΩ) 1e-12 S
      // already reads as ohms of extra loss (|Z|²·G), e.g. +4 Ω on a 50 Ω crystal ESR.
      for (let i = 0; i < ckt.nNodes; i++) Ar[i * n + i] += ckt.opt.gmin * 1e-3;
      for (const d of ckt.devices) { if (d.ac) d.ac(ctx, w); if (d.acRhs) d.acRhs(ctx); }
      try {
        factorComplexLU(Ar, Ai, n, piv);
        solveComplexLU(Ar, Ai, piv, n, br, bi, false, xr, xi);
      } catch (e) { if (e.message === "singular") fail("The AC matrix is singular at " + eng(f, "Hz") + " near " + rowName(ckt, e.row) + "."); throw e; }
      for (let k = 0; k < n; k++) { sig[k].re.push(xr[k]); sig[k].im.push(xi[k]); }
    }
    return {type: "ac", xName: "frequency", x: freqs, signals: sig};
  }
  // Divided-difference estimate of the local truncation error, relative to tolerance.
  function lteRatio(ckt, hist, t, x, order) {
    const pts = hist.slice(-(order + 1)).concat([{t, x}]);
    if (pts.length < order + 2) return 0;
    let worst = 0;
    const h = t - pts[pts.length - 2].t, opt = ckt.opt, rows = ckt.stateRows;
    for (const r of rows) {
      let dd = pts.map(p => p.x[r]);
      const ts = pts.map(p => p.t);
      for (let k = 1; k < dd.length; k++) dd = dd.slice(1).map((v, i) => (v - dd[i]) / (ts[i + k] - ts[i]));
      // trapezoidal: h^3/12 x''' = h^3 * dd3 / 2; backward Euler: h^2/2 x'' = h^2 * dd2.
      const lte = order === 2 ? Math.abs(dd[0]) * h * h * h / 2 : Math.abs(dd[0]) * h * h;
      const prev = pts[pts.length - 2].x[r];
      const tol = opt.reltol * Math.max(Math.abs(x[r]), Math.abs(prev)) + (r < ckt.nNodes ? opt.vntol : opt.abstol) * 10;
      worst = Math.max(worst, lte / tol);
    }
    return worst;
  }
  function tran(ckt, an, deck, sampleLimit = LIMITS.samples) {
    const opt = ckt.opt, tstop = an.tstop, tstep = an.tstep, tstart = an.tstart || 0;
    if (!(tstop > 0) || !(tstep > 0) || tstart >= tstop) fail(".tran needs 0 < tstep and tstart < tstop.");
    const tmax = Math.min(an.tmax > 0 ? an.tmax : Infinity, tstep, (tstop - tstart) / 50 || tstep), hmin = tstop * 1e-12;
    const method = /^(be|euler|gear)/i.test(String(an.method || opt.method || "trap")) ? "be" : "trap";
    const uic = !!an.uic;
    let x;
    if (uic) { x = new Float64Array(ckt.n); for (const [r, v] of icForce(ckt, deck.ic)) x[r] = v; }
    else x = operatingPoint(ckt, null, {force: icForce(ckt, deck.ic)});
    for (const d of ckt.devices) if (d.init) d.init(x, uic);
    const bps = new Set([tstop]);
    for (const d of ckt.devices) if (d.spec?.wave) for (const t of breakpoints(d.spec.wave, tstop, tstep)) bps.add(t);
    const bpList = [...bps].sort((a, b) => a - b);
    const sig = signals(ckt), times = [];
    const record = (t, xv) => { if (t >= tstart - hmin) { times.push(t); push(sig, xv); } };
    record(0, x);
    ckt.stateRows = [...Array(ckt.nNodes).keys(), ...ckt.devices.filter(d => d.letter === "L").map(d => d.row)];
    let t = 0, h = Math.min(tmax, (bpList[0] || tstop) / 10), afterBp = true, hist = [{t: 0, x}], bi = 0, rejected = 0, steps = 0;
    const ctxBase = {mode: "tran", gmin: opt.gmin, gdiag: opt.gmin, srcScale: 1, step: tstep, stop: tstop};
    while (t < tstop - hmin) {
      while (bi < bpList.length && bpList[bi] <= t + hmin) bi++;
      const nextBp = bpList[bi] ?? tstop;
      let hit = false;
      if (t + h >= nextBp - hmin) { h = nextBp - t; hit = true; }
      else if (t + 2 * h > nextBp) h = (nextBp - t) / 2; // avoid a sliver step before the breakpoint
      const m = method === "be" || afterBp || hist.length < 2 ? "be" : "trap";
      const ctx = {...ctxBase, t: t + h, h, method: m};
      const xn = newton(ckt, x, ctx, opt.itl4);
      if (!xn) { rejected++; h /= 8; if (h < hmin) fail("Transient analysis failed at t = " + eng(t, "s") + ": the time step became too small."); continue; }
      const order = m === "trap" ? 2 : 1, ratio = afterBp ? 0 : lteRatio(ckt, hist, t + h, xn, order);
      if (ratio > 1 && h > hmin * 10) { rejected++; h *= Math.max(0.2, 0.9 * Math.pow(ratio, -1 / (order + 1))); continue; }
      for (const d of ckt.devices) if (d.accept) d.accept(xn, ctx);
      t = hit ? nextBp : t + h; x = xn; steps++;
      record(t, x);
      if (times.length > 500000) fail("Transient analysis would store more than 500 000 points; raise the step.");
      if (times.length * sig.length > sampleLimit) fail("Transient analysis would store more than " + sampleLimit.toLocaleString("en") + " samples; raise the step or simulate a smaller circuit.");
      if (hit) { afterBp = true; hist = [{t, x}]; const gap = (bpList[bi + 1] ?? tstop) - t; h = Math.min(h, tmax, gap > 0 ? gap / 10 : tmax); continue; }
      hist.push({t, x}); if (hist.length > 4) hist.shift();
      afterBp = false;
      const grow = ratio > 0 ? Math.min(2, 0.9 * Math.pow(ratio, -1 / (order + 1))) : 2;
      h = Math.min(tmax, h * Math.max(grow, 0.5));
    }
    return {type: "tran", xName: "time", x: times, signals: sig, stats: {steps, rejected}};
  }

  function freqGrid(sweep, points, fstart, fstop, label) {
    if (!(fstart > 0) || !(fstop >= fstart) || !(points >= 1)) fail(label + " needs points >= 1 and 0 < fstart <= fstop.");
    const freqs = [];
    if (sweep === "lin") for (let i = 0; i < points; i++) freqs.push(points === 1 ? fstart : fstart + (fstop - fstart) * i / (points - 1));
    else {
      const per = sweep === "oct" ? Math.log(2) : Math.log(10), total = Math.floor(Math.log(fstop / fstart) / per * points + 1e-9);
      for (let i = 0; i <= total; i++) freqs.push(fstart * Math.exp(i * per / points));
      if (freqs[freqs.length - 1] < fstop * (1 - 1e-9)) freqs.push(fstop);
    }
    if (freqs.length > 1e5) fail(label + " would take more than 100 000 points.");
    return freqs;
  }

  function noise(ckt, an) {
    const freqs = freqGrid(an.sweep || "dec", an.points, an.fstart, an.fstop, ".noise");
    const outPos = /^(0|gnd|gnd!)$/i.test(String(an.outPos)) ? -1 : ckt.rows.get(String(an.outPos).toLowerCase());
    const outNeg = !an.outNeg || /^(0|gnd|gnd!)$/i.test(String(an.outNeg)) ? -1 : ckt.rows.get(String(an.outNeg).toLowerCase());
    if (outPos === undefined) fail(".noise output node " + an.outPos + " does not exist.");
    if (outNeg === undefined) fail(".noise reference node " + an.outNeg + " does not exist.");
    const src = ckt.byName.get(String(an.source || "").toLowerCase());
    if (!src || (src.letter !== "V" && src.letter !== "I")) fail(".noise input source " + an.source + " must be an independent V or I source.");
    const x0 = operatingPoint(ckt, null), G = finalLoad(ckt, x0).A, n = ckt.n;
    const onoise = [], inoise = [], gain = [];
    const contribMap = new Map();
    let prevF = null, prevSv = 0, prevSi = 0, intSv = 0, intSi = 0;
    const Ar = new Float64Array(n * n), Ai = new Float64Array(n * n), piv = new Int32Array(n);
    const br = new Float64Array(n), bi = new Float64Array(n);
    const xr = new Float64Array(n), xi = new Float64Array(n);
    const zr = new Float64Array(n), zi = new Float64Array(n);
    const wr = new Float64Array(n), wi = new Float64Array(n);
    const ctx = {n, Ai, br, bi};
    for (const f of freqs) {
      const w = 2 * Math.PI * f;
      Ar.set(G); Ai.fill(0);
      for (let i = 0; i < ckt.nNodes; i++) Ar[i * n + i] += ckt.opt.gmin * 1e-3;
      for (const d of ckt.devices) if (d.ac) d.ac(ctx, w);
      // Factor M = P^-1 L U once per frequency, then solve both forward (M x = b_in) and adjoint (M^T z = e_out).
      try { factorComplexLU(Ar, Ai, n, piv); }
      catch (e) { if (e.message === "singular") fail("The noise matrix is singular at " + eng(f, "Hz") + " near " + rowName(ckt, e.row) + "."); throw e; }
      // 1. Input-to-output transfer function H(f) with unit stimulus on src.
      br.fill(0); bi.fill(0);
      if (src.letter === "V") br[src.row] = 1;
      else { if (src.a >= 0) br[src.a] -= 1; if (src.b >= 0) br[src.b] += 1; }
      solveComplexLU(Ar, Ai, piv, n, br, bi, false, xr, xi);
      const hr = (outPos >= 0 ? xr[outPos] : 0) - (outNeg >= 0 ? xr[outNeg] : 0);
      const hi = (outPos >= 0 ? xi[outPos] : 0) - (outNeg >= 0 ? xi[outNeg] : 0);
      const hMag = Math.hypot(hr, hi);
      gain.push(hMag);
      // 2. Adjoint solve M^T * z = e_out reusing the same LU factorization.
      br.fill(0); bi.fill(0);
      if (outPos >= 0) br[outPos] = 1;
      if (outNeg >= 0) br[outNeg] = -1;
      solveComplexLU(Ar, Ai, piv, n, br, bi, true, zr, zi, wr, wi);
      let sv = 0;
      for (const d of ckt.devices) {
        if (!d.noise) continue;
        let devSv = 0;
        for (const srcN of d.noise(f, ckt.TK)) {
          if (!(srcN.s > 0)) continue;
          const dr = (srcN.a >= 0 ? zr[srcN.a] : 0) - (srcN.b >= 0 ? zr[srcN.b] : 0);
          const di = (srcN.a >= 0 ? zi[srcN.a] : 0) - (srcN.b >= 0 ? zi[srcN.b] : 0);
          devSv += (dr * dr + di * di) * srcN.s;
        }
        sv += devSv;
        if (devSv > 0) {
          let rec = contribMap.get(d.name);
          if (!rec) contribMap.set(d.name, rec = {name: d.name, prevSv: 0, totalSq: 0});
          if (prevF != null) rec.totalSq += 0.5 * (rec.prevSv + devSv) * (f - prevF);
          rec.prevSv = devSv;
        }
      }
      const si = hMag > 1e-30 ? sv / (hMag * hMag) : 0;
      onoise.push(Math.sqrt(Math.max(0, sv)));
      inoise.push(Math.sqrt(Math.max(0, si)));
      if (prevF != null) {
        const df = f - prevF;
        intSv += 0.5 * (prevSv + sv) * df;
        intSi += 0.5 * (prevSi + si) * df;
      }
      prevF = f; prevSv = sv; prevSi = si;
    }
    const onoiseTotal = Math.sqrt(Math.max(0, intSv));
    const inoiseTotal = Math.sqrt(Math.max(0, intSi));
    const contributors = [...contribMap.values()]
      .map(c => ({name: c.name, rms: Math.sqrt(Math.max(0, c.totalSq)), share: intSv > 0 ? c.totalSq / intSv : 0}))
      .sort((a, b) => b.rms - a.rms);
    return {
      type: "noise", xName: "frequency", x: freqs,
      signals: [
        {name: "onoise_spectrum", kind: "noise", re: onoise},
        {name: "inoise_spectrum", kind: "noise", re: inoise},
        {name: "gain", kind: "gain", re: gain}
      ],
      onoise_spectrum: onoise, inoise_spectrum: inoise,
      onoise_total: onoiseTotal, inoise_total: inoiseTotal,
      contributors, out: an.outNeg && an.outNeg !== "0" ? "v(" + an.outPos + "," + an.outNeg + ")" : "v(" + an.outPos + ")",
      source: src.name, inputUnit: src.letter === "I" ? "A" : "V"
    };
  }

  // .four <freq> <sig1> ... over the final period [tstop - 1/freq, tstop] of a .tran run.
  function fourier(res, spec, nharm = 9) {
    if (res.type !== "tran" || !res.x?.length) return [];
    const freq = spec.freq, period = 1 / freq, tEnd = res.x[res.x.length - 1], tStart = tEnd - period;
    const N = Math.max(256, Math.min(4096, Math.pow(2, Math.ceil(Math.log2(Math.max(256, nharm * 64))))));
    const out = [];
    for (const sigName of spec.signals) {
      const s = signal(res, sigName);
      if (!s) { out.push({freq, signal: sigName, error: "Signal " + sigName + " not found."}); continue; }
      const samples = new Float64Array(N);
      for (let m = 0; m < N; m++) samples[m] = at(res.x, s.re, tStart + (m / N) * period);
      let dcSum = 0;
      for (let m = 0; m < N; m++) dcSum += samples[m];
      const dcVal = dcSum / N;
      const harmonics = [];
      for (let k = 1; k <= nharm; k++) {
        let a = 0, b = 0;
        const w = 2 * Math.PI * k / N;
        for (let m = 0; m < N; m++) { a += samples[m] * Math.cos(w * m); b += samples[m] * Math.sin(w * m); }
        a = (2 / N) * a; b = (2 / N) * b;
        // Signal = c_k * sin(2π k f (t - tStart) + phi_k): c_k * sin(theta + phi) = c_k sin(phi) cos(theta) + c_k cos(phi) sin(theta)
        const magVal = Math.hypot(a, b);
        const phaseDeg = Math.atan2(a, b) * 180 / Math.PI;
        harmonics.push({n: k, freq: k * freq, mag: magVal, phase: phaseDeg, normMag: 0, normPhase: 0});
      }
      const f1 = harmonics[0] || {mag: 0, phase: 0};
      let harmSq = 0;
      for (const h of harmonics) {
        h.normMag = f1.mag > 1e-30 ? h.mag / f1.mag : 0;
        let np = h.phase - h.n * f1.phase;
        while (np > 180) np -= 360;
        while (np < -180) np += 360;
        h.normPhase = np;
        if (h.n >= 2) harmSq += h.mag * h.mag;
      }
      const thd = f1.mag > 1e-30 ? (Math.sqrt(harmSq) / f1.mag) * 100 : 0;
      out.push({freq, signal: sigName, dc: dcVal, thd, harmonics});
    }
    return out;
  }

  // Evaluate a waveform expression over a simulation result, returning a number array over res.x.
  function evalWaveform(exprText, res, params, funcs) {
    let src = String(exprText ?? "").trim();
    if (/^\{[^]*\}$/.test(src) || /^'[^]*'$/.test(src)) src = src.slice(1, -1).trim();
    const applyWrap = (w, sigObj) => {
      if (w === "db") return db(sigObj);
      if (w === "mag") return mag(sigObj);
      if (w === "ph" || w === "phase") return phase(sigObj);
      if (w === "im") return sigObj.im || sigObj.re.map(() => 0);
      return sigObj.re;
    };
    // Handle db(v(out)), mag(v(out)), ph(v(out)) wrappers only when the final ')' closes the opening '('.
    let wrap = null;
    const wm = /^(db|mag|ph|phase|re|im)\s*\(/i.exec(src);
    if (wm && src.endsWith(")")) {
      let depth = 0, closesAtEnd = true;
      for (let i = wm[0].length - 1; i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")") {
          depth--;
          if (depth === 0 && i < src.length - 1) { closesAtEnd = false; break; }
        }
      }
      if (closesAtEnd && depth === 0) {
        wrap = wm[1].toLowerCase();
        src = src.slice(wm[0].length, -1).trim();
      }
    }
    // Fast path for a direct signal like v(out), i(v1), onoise_spectrum, inoise_spectrum.
    const direct = signal(res, src) || (res.signals || []).find(g => g.name.toLowerCase() === src.toLowerCase());
    if (direct) {
      if (wrap) return applyWrap(wrap, direct);
      return res.type === "ac" ? mag(direct) : direct.re;
    }
    // Pre-resolve embedded db(v(...)), ph(v(...)), etc. inside compound expressions like `db(v(out)) - db(v(in))`.
    const extraSigs = new Map();
    let extraIdx = 0;
    src = src.replace(/\b(db|mag|ph|phase|re|im)\s*\(\s*([vi]\(\s*[^)]+\s*\))\s*\)/gi, (_, w, ref) => {
      const s = signal(res, ref);
      if (!s) fail("Signal " + ref + " not found in .meas.");
      const key = "__meas_w" + (extraIdx++);
      extraSigs.set(key, applyWrap(w.toLowerCase(), s));
      return "v(" + key + ")";
    });
    const parsed = EX().parse(src, {funcs});
    const fn = EX().compile(parsed, params || {}, {funcs});
    const varSigs = parsed.vars.map(v => {
      if (v.t === "v" && extraSigs.has(v.node)) return extraSigs.get(v.node);
      const s = signal(res, v.t === "v" ? "v(" + v.node + ")" : "i(" + v.name + ")");
      if (!s) fail("Signal " + (v.t === "v" ? "v(" + v.node + ")" : "i(" + v.name + ")") + " not found in .meas.");
      return res.type === "ac" ? mag(s) : s.re;
    });
    const n = res.x.length, out = new Array(n), xv = new Array(varSigs.length);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < varSigs.length; k++) xv[k] = varSigs[k][i];
      out[i] = fn(xv, {time: res.type === "tran" ? res.x[i] : 0, temp: res.temp ?? 27}).v;
    }
    if (wrap === "db") return out.map(v => 20 * Math.log10(Math.max(Math.abs(v), 1e-300)));
    if (wrap === "mag") return out.map(Math.abs);
    return out;
  }

  function findCrossing(xs, ys, target, mode = "cross", count = 1, td = -Infinity) {
    let hits = 0;
    const isLast = String(count).toLowerCase() === "last";
    const want = isLast ? Infinity : Math.max(1, Number(count) || 1);
    let lastX = null;
    for (let i = 1; i < xs.length; i++) {
      if (xs[i] < td) continue;
      const y0 = ys[i - 1] - target, y1 = ys[i] - target;
      const rising = y0 < 0 && y1 >= 0, falling = y0 > 0 && y1 <= 0;
      const hit = mode === "rise" ? rising : mode === "fall" ? falling : (rising || falling || y1 === 0);
      if (!hit) continue;
      const frac = y1 === y0 ? 0 : -y0 / (y1 - y0);
      const xCross = xs[i - 1] + frac * (xs[i] - xs[i - 1]);
      if (xCross < td) continue;
      hits++;
      lastX = xCross;
      if (!isLast && hits === want) return xCross;
    }
    return isLast ? lastX : null;
  }

  function evaluateMeasures(res, deck, params) {
    const list = deck.measures || [];
    if (!list.length) return [];
    const results = [], envParams = {...(params || {})};
    if (res.type === "noise") {
      envParams.onoise_total = res.onoise_total;
      envParams.inoise_total = res.inoise_total;
    }
    for (const m of list) {
      if (m.analysis && m.analysis !== res.type) continue;
      try {
        const spec = m.spec;
        let val = NaN;
        // 1. PARAM = <expr>
        const pm = /^param\s*=\s*(.+)$/i.exec(spec);
        if (pm) {
          val = EX().evalParam(pm[1], envParams, {funcs: deck.funcs, temp: res.temp ?? 27});
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
          continue;
        }
        if (res.type === "op") {
          const fm = /^(?:find\s+)?(.+)$/i.exec(spec);
          const expr = fm[1].trim();
          const fakeRes = {type: "op", temp: res.temp, x: [0], signals: [...Object.entries(res.nodes || {}).map(([k, v]) => ({name: "v(" + k + ")", kind: "v", re: [v]})), ...Object.entries(res.currents || {}).map(([k, v]) => ({name: "i(" + k + ")", kind: "i", re: [v]}))]};
          val = evalWaveform(expr, fakeRes, envParams, deck.funcs)[0];
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
          continue;
        }
        const readVal = tok => {
          const n0 = num(tok);
          if (Number.isFinite(n0)) return n0;
          return EX().evalParam(tok, envParams, {funcs: deck.funcs, temp: res.temp ?? 27});
        };
        // 2. TRIG <e1> VAL=<v1> ... TARG <e2> VAL=<v2> ...
        const tm = /^trig\s+(\S+)\s+(.+?)\s+targ\s+(\S+)\s+(.+)$/i.exec(spec);
        if (tm) {
          const parseEdge = (exprStr, rest) => {
            const valM = /\bval\s*=\s*(\S+)/i.exec(rest);
            const tdM = /\btd\s*=\s*(\S+)/i.exec(rest);
            const riseM = /\brise\s*=\s*(\S+)/i.exec(rest);
            const fallM = /\bfall\s*=\s*(\S+)/i.exec(rest);
            const crossM = /\bcross\s*=\s*(\S+)/i.exec(rest);
            const ys = evalWaveform(exprStr, res, envParams, deck.funcs);
            const target = valM ? readVal(valM[1]) : 0;
            const td = tdM ? readVal(tdM[1]) : -Infinity;
            const mode = riseM ? "rise" : fallM ? "fall" : "cross";
            const cnt = (riseM || fallM || crossM)?.[1] || 1;
            return findCrossing(res.x, ys, target, mode, cnt, td);
          };
          const x1 = parseEdge(tm[1], tm[2]), x2 = parseEdge(tm[3], tm[4]);
          if (x1 == null || x2 == null) throw Error("Trigger or target condition was not met.");
          val = x2 - x1;
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: true});
          continue;
        }
        // 3. FIND <expr> AT=<x>
        const fam = /^find\s+(.+?)\s+at\s*=\s*(\S+)$/i.exec(spec);
        if (fam) {
          const ys = evalWaveform(fam[1], res, envParams, deck.funcs);
          const xAt = readVal(fam[2]);
          val = at(res.x, ys, xAt);
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
          continue;
        }
        // 4. [FIND <expr>] WHEN <lhs>=<rhs> [RISE|FALL|CROSS=n] [TD=t]
        const wm = /^(?:find\s+(.+?)\s+)?when\s+([^\s=]+)\s*=\s*(\S+)(.*)$/i.exec(spec);
        if (wm) {
          const lhsY = evalWaveform(wm[2], res, envParams, deck.funcs);
          let rhsVal = NaN, rhsY = null;
          try { rhsVal = readVal(wm[3]); } catch { rhsY = evalWaveform(wm[3], res, envParams, deck.funcs); }
          const diffY = rhsY ? lhsY.map((v, i) => v - rhsY[i]) : lhsY;
          const rest = wm[4] || "";
          const tdM = /\btd\s*=\s*(\S+)/i.exec(rest);
          const riseM = /\brise\s*=\s*(\S+)/i.exec(rest);
          const fallM = /\bfall\s*=\s*(\S+)/i.exec(rest);
          const crossM = /\bcross\s*=\s*(\S+)/i.exec(rest);
          const mode = riseM ? "rise" : fallM ? "fall" : "cross";
          const cnt = (riseM || fallM || crossM)?.[1] || 1;
          const xCross = findCrossing(res.x, diffY, rhsY ? 0 : rhsVal, mode, cnt, tdM ? readVal(tdM[1]) : -Infinity);
          if (xCross == null) throw Error("WHEN condition was not met.");
          val = wm[1] ? at(res.x, evalWaveform(wm[1], res, envParams, deck.funcs), xCross) : xCross;
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
          continue;
        }
        // 5. MAX | MIN | PP | AVG | RMS | INTEG <expr> [FROM=a] [TO=b]
        const rm = /^(max|min|pp|avg|rms|integ)\s+(.+?)(?:\s+from\s*=\s*(\S+))?(?:\s+to\s*=\s*(\S+))?$/i.exec(spec);
        if (rm) {
          const opName = rm[1].toLowerCase();
          const ys = evalWaveform(rm[2], res, envParams, deck.funcs);
          const x0 = rm[3] ? readVal(rm[3]) : res.x[0], x1 = rm[4] ? readVal(rm[4]) : res.x[res.x.length - 1];
          const lo = Math.min(x0, x1), hi = Math.max(x0, x1);
          const sx = [], sy = [];
          for (let i = 0; i < res.x.length; i++) if (res.x[i] >= lo - 1e-18 && res.x[i] <= hi + 1e-18) { sx.push(res.x[i]); sy.push(ys[i]); }
          if (!sx.length) throw Error("No samples inside [FROM, TO].");
          if (opName === "max" || opName === "min" || opName === "pp") {
            let mn = sy[0], mx = sy[0];
            for (let i = 1; i < sy.length; i++) {
              if (sy[i] < mn) mn = sy[i];
              if (sy[i] > mx) mx = sy[i];
            }
            val = opName === "max" ? mx : opName === "min" ? mn : mx - mn;
          }
          else {
            let area = 0, areaSq = 0;
            for (let i = 1; i < sx.length; i++) {
              const dx = sx[i] - sx[i - 1];
              area += 0.5 * (sy[i] + sy[i - 1]) * dx;
              areaSq += 0.5 * (sy[i] * sy[i] + sy[i - 1] * sy[i - 1]) * dx;
            }
            const span = sx[sx.length - 1] - sx[0];
            if (opName === "integ") val = area;
            else if (opName === "avg") val = span > 0 ? area / span : sy[0];
            else if (opName === "rms") val = span > 0 ? Math.sqrt(Math.max(0, areaSq / span)) : Math.abs(sy[0]);
          }
          envParams[m.name.toLowerCase()] = val;
          results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
          continue;
        }
        throw Error("Unsupported .meas syntax: " + spec.slice(0, 60));
      } catch (e) {
        results.push({name: m.name, analysis: res.type, value: NaN, ok: false, error: e.message});
      }
    }
    return results;
  }

  function expandStep(step) {
    if (step.sweep === "list") return step.values.slice(0, LIMITS.steps);
    const {start, stop, sweep} = step;
    let inc = Math.abs(step.step);
    if (!(inc > 0)) fail(".step needs a positive increment.");
    const vals = [];
    if (sweep === "lin") {
      const dir = stop >= start ? 1 : -1;
      const count = Math.floor(Math.abs(stop - start) / inc + 1e-9) + 1;
      if (count > LIMITS.steps) fail(".step exceeds the " + LIMITS.steps + "-step limit.");
      for (let i = 0; i < count; i++) vals.push(start + dir * i * inc);
    } else {
      if (!(start > 0) || !(stop >= start)) fail(".step " + sweep + " needs 0 < start <= stop.");
      const per = sweep === "oct" ? Math.log(2) : Math.log(10);
      const total = Math.floor(Math.log(stop / start) / per * inc + 1e-9);
      if (total + 1 > LIMITS.steps) fail(".step exceeds the " + LIMITS.steps + "-step limit.");
      for (let i = 0; i <= total; i++) vals.push(start * Math.exp(i * per / inc));
      if (vals[vals.length - 1] < stop * (1 - 1e-9)) vals.push(stop);
    }
    return vals;
  }

  function statsOf(values, bins = 10) {
    const clean = values.filter(Number.isFinite).sort((a, b) => a - b);
    const n = clean.length;
    if (!n) return {count: 0, min: NaN, max: NaN, mean: NaN, std: NaN, median: NaN, p5: NaN, p95: NaN, values: [], histogram: []};
    const mean = clean.reduce((s, v) => s + v, 0) / n;
    const variance = clean.reduce((s, v) => s + (v - mean) * (v - mean), 0) / n;
    const pct = p => clean[Math.min(n - 1, Math.max(0, Math.floor(p * (n - 1))))];
    const min = clean[0], max = clean[n - 1];
    const hist = [];
    const span = max - min;
    const nb = span > 0 ? Math.min(bins, Math.max(4, Math.ceil(Math.sqrt(n)))) : 1;
    for (let i = 0; i < nb; i++) hist.push({lo: min + (span * i) / nb, hi: min + (span * (i + 1)) / nb, count: 0});
    for (const v of clean) {
      const bi = span > 0 ? Math.min(nb - 1, Math.floor(((v - min) / span) * nb)) : 0;
      hist[bi].count++;
    }
    return {count: n, min, max, mean, std: Math.sqrt(variance), median: pct(0.5), p5: pct(0.05), p95: pct(0.95), values: clean, histogram: hist};
  }

  function simulateSingle(deck, an, options) {
    const started = Date.now();
    const ckt = build(deck, options);
    const o = deck.options;
    ckt.opt = {reltol: num(o.reltol ?? 1e-3), abstol: num(o.abstol ?? 1e-12), vntol: num(o.vntol ?? 1e-6), gmin: num(o.gmin ?? 1e-12),
      itl1: num(o.itl1 ?? 150), itl4: num(o.itl4 ?? 40), method: o.method, ...options.tolerances};
    if (options.sourceOverrides) {
      for (const [name, val] of Object.entries(options.sourceOverrides)) {
        const src = ckt.byName.get(name.toLowerCase());
        if (src && (src.letter === "V" || src.letter === "I")) src.override = val;
      }
    }
    ckt.iterations = 0;
    const sampleLimit = Math.min(LIMITS.samples, options.maxSamples || LIMITS.samples);
    let res;
    if (an.type === "op") res = op(ckt, deck);
    else if (an.type === "dc") res = dc(ckt, an, sampleLimit);
    else if (an.type === "ac") res = ac(ckt, an, sampleLimit);
    else if (an.type === "tran") res = tran(ckt, an, deck, sampleLimit);
    else if (an.type === "noise") res = noise(ckt, an);
    else fail("Unknown analysis " + an.type + ".");
    res.analysis = an; res.title = deck.title; res.warnings = ckt.warnings;
    res.temp = ckt.temp;
    res.nodes = res.nodes || undefined;
    const fourSpecs = [...(deck.fours || []), ...(an.four ? [an.four] : []), ...(options.four ? (Array.isArray(options.four) ? options.four : [options.four]) : [])];
    if (res.type === "tran" && fourSpecs.length) {
      res.fourier = fourSpecs.flatMap(spec => fourier(res, spec));
    }
    const measList = evaluateMeasures(res, deck, ckt.params);
    if (measList.length) res.measures = measList;
    res.stats = {...(res.stats || {}), unknowns: ckt.n, iterations: ckt.iterations, ms: Date.now() - started};
    return res;
  }

  // ------------------------------------------------------------------ entry points
  function simulate(input, analysis, options = {}) {
    const started = Date.now();
    const deck = typeof input === "string" ? parse(input) : input;
    const an = analysis || deck.analyses[0] || {type: "op"};
    // Monte Carlo execution when requested via options.monteCarlo or an.monteCarlo.
    const mc = options.monteCarlo || an.monteCarlo || null;
    if (mc && (mc.runs > 0 || mc.mode === "worstcase")) {
      const dist = mc.distribution || mc.mode || "gaussian"; // "gaussian" | "uniform" | "worstcase"
      const seed = Number.isFinite(mc.seed) ? mc.seed : 1;
      const runs = dist === "worstcase" ? Math.max(4, Math.min(LIMITS.steps, Math.round(mc.runs || 8))) : Math.max(1, Math.min(LIMITS.steps, Math.round(mc.runs || 20)));
      const rng = EX().makeRng(seed);
      const samples = [];
      let totalSamples = 0;
      for (let i = 0; i < runs; i++) {
        let bit = 0;
        const nextSign = dist === "worstcase" ? () => {
          const k = bit++;
          if (k < 20) return ((i >> k) & 1) ? 1 : -1;
          return rng.next() < 0.5 ? -1 : 1;
        } : null;
        const wcSign = i % 2 === 0 ? -1 : 1;
        const remaining = LIMITS.samples - totalSamples;
        if (remaining <= 0) fail("Monte Carlo exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce runs or points.");
        const r = simulateSingle(deck, an, {...options, monteCarlo: null, rng, mcMode: dist, wcSign, nextSign, maxSamples: remaining});
        totalSamples += (r.x?.length || 1) * (r.signals?.length || 1) * (r.type === "ac" ? 2 : 1);
        if (totalSamples > LIMITS.samples) fail("Monte Carlo exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce runs or points.");
        samples.push({run: i + 1, result: r, measures: r.measures || []});
      }
      const measByName = {};
      for (const s of samples) {
        for (const m of s.measures) {
          if (!measByName[m.name]) measByName[m.name] = [];
          measByName[m.name].push(m.value);
        }
      }
      const measStats = {};
      for (const [k, vals] of Object.entries(measByName)) measStats[k] = statsOf(vals);
      const primary = {...samples[0].result};
      primary.monteCarlo = {runs, seed, distribution: dist, samples, measures: measStats};
      primary.steps = samples.map(s => ({label: "MC #" + s.run, params: {run: s.run}, temp: s.result.temp, result: s.result, measures: s.measures}));
      primary.stepped = true;
      primary.stats = {...primary.stats, runs, ms: Date.now() - started};
      return primary;
    }
    // Collect steps from .step cards, options.steps, or multi-value .temp cards.
    const stepDefs = [...(deck.steps || []), ...(options.steps || [])];
    if (!stepDefs.some(s => s.kind === "temp") && deck.temps?.length > 1) {
      stepDefs.push({kind: "temp", target: "temp", sweep: "list", values: deck.temps});
    }
    if (!stepDefs.length) return simulateSingle(deck, an, options);
    if (stepDefs.length > 2) fail("At most 2 nested .step sweeps are supported.");
    const grids = stepDefs.map(s => ({def: s, values: expandStep(s)}));
    const totalRuns = grids.reduce((acc, g) => acc * g.values.length, 1);
    if (totalRuns > LIMITS.steps) fail("Nested .step sweeps total " + totalRuns + " runs (limit " + LIMITS.steps + ").");
    const combos = [];
    const walk = (idx, acc) => {
      if (idx === grids.length) { combos.push(acc); return; }
      const {def, values} = grids[idx];
      for (const v of values) walk(idx + 1, [...acc, {def, value: v}]);
    };
    walk(0, []);
    const STOCHASTIC_RE = /\b(?:mc|wc|gauss|flat|unif|aunif|agauss)\s*\(/i;
    const scanStochastic = list => (list || []).some(el => (el.tokens || []).some(t => STOCHASTIC_RE.test(String(t))) || (el.parsed?.text && STOCHASTIC_RE.test(el.parsed.text)));
    const usesStochastic = (deck.params && Object.values(deck.params).some(v => STOCHASTIC_RE.test(String(v))))
      || scanStochastic(deck.elements)
      || Object.values(deck.subckts || {}).some(s => scanStochastic(s.elements));
    const rng = options.rng || (usesStochastic ? EX().makeRng(options.seed || 1) : null);
    const stepResults = [];
    let totalStepSamples = 0;
    for (const combo of combos) {
      const paramOverrides = {...(options.paramOverrides || {})};
      const sourceOverrides = {...(options.sourceOverrides || {})};
      let temp = options.temp;
      const labelParts = [], paramsUsed = {};
      for (const {def, value} of combo) {
        if (def.kind === "param") { paramOverrides[def.target] = value; paramsUsed[def.target] = value; labelParts.push(def.target + "=" + eng(value)); }
        else if (def.kind === "temp") { temp = value; paramsUsed.temp = value; labelParts.push("T=" + value + "°C"); }
        else { sourceOverrides[def.target] = value; paramsUsed[def.target] = value; labelParts.push(def.target + "=" + eng(value)); }
      }
      const remaining = LIMITS.samples - totalStepSamples;
      if (remaining <= 0) fail(".step exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce steps or points.");
      const r = simulateSingle(deck, an, {...options, paramOverrides, sourceOverrides, temp, rng, mcMode: rng ? (options.mcMode || "gaussian") : "nominal", maxSamples: remaining});
      totalStepSamples += (r.x?.length || 1) * (r.signals?.length || 1) * (r.type === "ac" ? 2 : 1);
      if (totalStepSamples > LIMITS.samples) fail(".step exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce steps or points.");
      stepResults.push({label: labelParts.join(", "), params: paramsUsed, temp: r.temp, result: r, measures: r.measures || []});
    }
    const primary = {...stepResults[0].result};
    primary.steps = stepResults;
    primary.stepped = true;
    primary.stepParams = stepDefs.map(s => ({kind: s.kind, target: s.target}));
    primary.stats = {...primary.stats, runs: stepResults.length, ms: Date.now() - started};
    return primary;
  }
  // A signal by name, case-insensitive: "v(out)", "out", "i(v1)", "v(a,b)" (difference).
  function signal(result, name) {
    let s = String(name).trim().toLowerCase();
    const diff = /^v\(\s*([^,\s)]+)\s*,\s*([^)\s]+)\s*\)$/.exec(s);
    if (diff) {
      const a = signal(result, "v(" + diff[1] + ")"), b = diff[2] === "0" ? null : signal(result, "v(" + diff[2] + ")");
      if (!a || (diff[2] !== "0" && !b)) return null;
      return {name: s, kind: "v", re: a.re.map((v, i) => v - (b ? b.re[i] : 0)), im: a.im && a.im.map((v, i) => v - (b ? b.im[i] : 0))};
    }
    if (!/^[vi]\(/.test(s)) s = "v(" + s + ")";
    if (s === "v(0)" || s === "v(gnd)") return {name: s, kind: "v", re: result.x.map(() => 0), im: result.type === "ac" ? result.x.map(() => 0) : undefined};
    return (result.signals || []).find(g => g.name.toLowerCase() === s) || null;
  }
  // Complex helpers for AC results.
  const mag = s => s.re.map((r, i) => Math.hypot(r, s.im ? s.im[i] : 0));
  const db = s => mag(s).map(m => 20 * Math.log10(m || 1e-300));
  function phase(s) { // degrees, unwrapped
    const out = []; let off = 0, prev = null;
    s.re.forEach((r, i) => { let p = Math.atan2(s.im ? s.im[i] : 0, r) * 180 / Math.PI + off; if (prev != null) { while (p - prev > 180) { p -= 360; off -= 360; } while (p - prev < -180) { p += 360; off += 360; } } out.push(p); prev = p; });
    return out;
  }
  // Linear interpolation of y over x at a point (x ascending or descending).
  function at(xs, ys, x) {
    const n = xs.length; if (!n) return NaN;
    const up = xs[n - 1] >= xs[0];
    if (up ? x <= xs[0] : x >= xs[0]) return ys[0];
    if (up ? x >= xs[n - 1] : x <= xs[n - 1]) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((xs[mid] <= x) === up) lo = mid; else hi = mid; }
    const f = (x - xs[lo]) / ((xs[hi] - xs[lo]) || 1);
    return ys[lo] + (ys[hi] - ys[lo]) * f;
  }
  const api = {version: "1.1.0", VT, num, eng, parse, simulate, signal, mag, db, phase, at, solveReal, solveComplex, fourier, evaluateMeasures, expandStep, statsOf};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpice = api;
})();
