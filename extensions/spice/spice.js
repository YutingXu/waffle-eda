"use strict";
// WaffleSpice: a small clean-room SPICE netlist parser and modified-nodal-analysis simulator.
// DOM-free and dependency-free: runs in the SPICE extension worker, Node/JSC tests, and cli.js.
//   Devices:  R C L K V I, E F G H, S W, D, Q (Ebers-Moll + VAF), M (level 1), X, B (V/I/Q via expr.js).
//   Analyses: .op, .dc, .ac, .tran (trap/BE, LTE step control, breakpoints), .noise, .four, .meas, .step, MC.
(function () {
  const Q = 1.602176634e-19, K = 1.380649e-23, VT = K * 300.15 / Q; // thermal voltage at 27 °C
  const SCALE = {t: 1e12, g: 1e9, meg: 1e6, k: 1e3, mil: 25.4e-6, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15};
  const ENG_STEPS = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"]];
  const LIMITS = {elements: 200000, unknowns: 4000, samples: 2e7, steps: 500};
  const E80 = Math.exp(80);
  const fail = msg => { throw Error(msg); };
  const isGnd = n => /^(0|gnd!?)$/i.test(String(n));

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
  function eng(v, unit = "", digits = 4) {
    if (!Number.isFinite(v)) return String(v);
    if (v === 0) return "0 " + unit;
    const [s, p] = ENG_STEPS.find(([x]) => Math.abs(v) >= x * 0.99995) || ENG_STEPS[ENG_STEPS.length - 1];
    return Number((v / s).toPrecision(digits)) + " " + p + unit;
  }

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
  // Keep {...} and '...' expressions intact as single tokens while splitting on whitespace/commas/parens outside them.
  function tokens(text) {
    const out = [], s = String(text);
    let i = 0;
    const readTok = () => {
      let tok = "";
      while (i < s.length && !/[\s,()]/.test(s[i])) {
        if (s[i] === "{") { let d = 0; do { d += (s[i] === "{") - (s[i] === "}"); tok += s[i++]; } while (i < s.length && d > 0); }
        else if (s[i] === "'") { const end = s.indexOf("'", i + 1), stop = end < 0 ? s.length : end + 1; tok += s.slice(i, stop); i = stop; }
        else tok += s[i++];
      }
      return tok;
    };
    while (i < s.length) {
      while (i < s.length && /[\s,()]/.test(s[i])) i++;
      if (i >= s.length) break;
      const tok = readTok();
      if (!tok) continue;
      if ((tok === "=" && out.length) || (tok.endsWith("=") && i < s.length)) {
        while (i < s.length && /\s/.test(s[i])) i++;
        if (tok === "=" && out.length) out[out.length - 1] += "=" + readTok();
        else out.push(tok + readTok());
      } else out.push(tok);
    }
    return out;
  }
  const kv = list => { const o = {}; for (const t of list) { const m = /^(\w+)=(.+)$/.exec(t); if (m) o[m[1].toLowerCase()] = m[2]; } return o; };
  function splitParams(list, mapVal = v => v) {
    const items = [], params = {};
    let inParams = false;
    for (const tok of list) {
      if (/^params:?$/i.test(tok)) { inParams = true; continue; }
      if (inParams || tok.includes("=")) { const eq = /^(\w+)=(.+)$/.exec(tok); if (eq) params[eq[1].toLowerCase()] = mapVal(eq[2]); }
      else items.push(tok);
    }
    return {items, params};
  }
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
      const tk = tokens(rawFirst.replace(/;.*$/, "").replace(/\s\$.*$/, "").trim());
      const prep = /^(?:is|are|was|with|and|or|for|to|of)$/i, tail = /^(?:and|or|the|test|circuit|clamp|stage|filter)$/i;
      looksCard = tk.length >= 4 && (
        (/^B\w*$/i.test(tk[0]) && /^[VIQ]=/i.test(tk[3])) ||
        (/^[VI](?:\d[A-Za-z0-9_]*|[A-Za-z0-9_]{0,3})$/i.test(tk[0]) && (isNum(tk[3]) || /^(dc|ac|pulse|sin|exp|pwl)$/i.test(tk[3]))) ||
        (/^[RCL]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && isNum(tk[3])) ||
        (/^D\d+[A-Za-z0-9_]*$/i.test(tk[0]) && !prep.test(tk[1]) && !prep.test(tk[2]) && (isNum(tk[3]) || !tail.test(tk[3]))) ||
        (tk.length >= 5 && (
          (/^[QM]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && !prep.test(tk[1]) && !prep.test(tk[2]) && !tail.test(tk[3])) ||
          (/^[EG]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && isNum(tk[4])) ||
          (/^[FH]\d+[A-Za-z0-9_]*$/i.test(tk[0]) && /^[VI]\w*$/i.test(tk[3]) && isNum(tk[4]))
        ))
      );
    }
    return looksCard ? "line 1 was read as the SPICE title card (\"" + rawFirst.slice(0, 80) + "\") and ignored as a circuit element; prepend a title line (e.g. \"* Circuit\") if this was meant to be a netlist card." : null;
  }
  function parseStepCard(tk, where) {
    let i = 1, sweep = "lin";
    const takeSweep = () => { if (tk[i] && /^(lin|dec|oct)$/i.test(tk[i])) sweep = tk[i++].toLowerCase(); };
    takeSweep();
    let kind = "source", target = "";
    if (tk[i] && /^param$/i.test(tk[i])) { kind = "param"; target = (tk[++i] || "").toLowerCase(); i++; }
    else if (tk[i] && /^temp$/i.test(tk[i])) { kind = "temp"; target = "temp"; i++; }
    else target = tk[i++] || "";
    if (!target) fail(where + ": .step needs a target parameter, temp, or source.");
    if (tk[i] && /^list$/i.test(tk[i])) {
      const vals = tk.slice(i + 1).map(num);
      if (!vals.length || vals.some(v => !Number.isFinite(v))) fail(where + ": .step list needs numeric values.");
      return {kind, target, sweep: "list", values: vals};
    }
    takeSweep();
    const [start, stop, step] = [num(tk[i]), num(tk[i + 1]), num(tk[i + 2])];
    if (![start, stop, step].every(Number.isFinite)) fail(where + ": .step needs start stop step (or list ...).");
    return {kind, target, sweep, start, stop, step};
  }

  const EX = () => (typeof require === "function" ? require("./expr.js") : globalThis.WaffleSpiceExpr) || fail("expr.js is not loaded.");
  function behaviouralCard(t, where, funcs) {
    const m = /^(\S+)\s+(\S+)\s+(\S+)\s+([viq])\s*=\s*([^]+)$/i.exec(t) || fail(where + ": a B source reads Bname n+ n- V=expr, I=expr or Q=expr.");
    let parsed;
    try { parsed = EX().parse(EX().unquote(m[5]), {funcs}); } catch (e) { fail(where + " (" + m[1] + "): " + e.message); }
    return {letter: "B", name: m[1], tokens: [m[1], m[2], m[3]], where, kind: m[4].toLowerCase(), parsed};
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
          const params = {}; for (const [, k, v] of m[3].matchAll(/(\w+)\s*=\s*([^\s,)]+)/g)) { const n = num(v); if (Number.isFinite(n)) params[k.toLowerCase()] = n; }
          deck.models[m[1].toLowerCase()] = {name: m[1], type: m[2].toLowerCase(), params};
        } else if (cmd === ".subckt") {
          if (sub) fail(where + ": nested .subckt definitions are not supported.");
          const {items: ports, params: defaults} = splitParams(tk.slice(2));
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
        } else if (cmd === ".noise") {
          const m = /^\.noise\s+(v\(\s*[^)]+\s*\))\s+(\S+)\s+(dec|oct|lin)\s+(\S+)\s+(\S+)\s+(\S+)/i.exec(t) || fail(where + ": .noise needs v(out[,ref]) source dec|oct|lin points fstart fstop.");
          const vm = /^v\(\s*([^,\s)]+)(?:\s*,\s*([^)\s]+))?\s*\)$/i.exec(m[1]) || fail(where + ": .noise output must be v(node) or v(node,ref).");
          deck.analyses.push({type: "noise", outPos: vm[1], outNeg: vm[2] || "0", source: m[2], sweep: m[3].toLowerCase(), points: num(m[4]), fstart: num(m[5]), fstop: num(m[6])});
        } else if (cmd === ".four") {
          const m = /^\.four\s+(\S+)\s+(.+)$/i.exec(t) || fail(where + ": .four needs fundamental frequency and at least one signal.");
          const freq = num(m[1]); if (!(freq > 0)) fail(where + ": .four frequency must be positive.");
          const sigs = (m[2].match(/\b[vi]\(\s*[^)]+\s*\)/gi) || []).map(s => s.replace(/\s+/g, ""));
          if (!sigs.length) fail(where + ": .four needs signals like v(out) or i(v1).");
          deck.fours.push({freq, signals: sigs});
        } else if (cmd === ".meas" || cmd === ".measure") {
          const m = /^\.meas(?:ure)?\s+(?:(tran|ac|dc|op|noise)\s+)?([A-Za-z_][\w.]*)\s+(.+)$/i.exec(t) || fail(where + ": bad .meas card.");
          deck.measures.push({analysis: m[1] ? m[1].toLowerCase() : null, name: m[2], spec: m[3].trim(), where});
        } else if (cmd === ".step") deck.steps.push(parseStepCard(tk, where));
        else if (cmd === ".temp") {
          const vals = tk.slice(1).map(num);
          if (!vals.length || vals.some(v => !Number.isFinite(v))) fail(where + ": .temp needs one or more temperatures in °C.");
          deck.temps.push(...vals);
        } else if (cmd === ".func") {
          const m = /^\.func\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*=?\s*(.+)$/i.exec(t) || fail(where + ": bad .func card.");
          const name = m[1].toLowerCase();
          deck.funcs[name] = {name, args: m[2].split(",").map(s => s.trim().toLowerCase()).filter(Boolean), body: EX().unquote(m[3])};
        } else if (cmd === ".ic") { for (const [, n, v] of t.matchAll(/v\(\s*([^)\s]+)\s*\)\s*=\s*([^\s,]+)/gi)) deck.ic[n.toLowerCase()] = num(v); }
        else if (cmd === ".options" || cmd === ".option") Object.assign(deck.options, kv(tk.slice(1)));
        else if (cmd === ".param") Object.assign(deck.params, kv(tk.slice(1)));
        else if (/^\.(?:probe|print|plot|save)$/.test(cmd)) { for (const [, k, n] of t.matchAll(/\b([vi])\(\s*([^)\s]+)\s*\)/gi)) deck.probes.push(k.toLowerCase() + "(" + n + ")"); }
        else if (cmd === ".control_loop") {
          // .control_loop <name> <nodes...> <ZOH|PI|PID|PWM> <params...>
          if (tk.length < 4) fail(where + ": .control_loop needs name, nodes, type (ZOH/PI/PID/PWM), and parameters.");
          const aName = /^a/i.test(tk[1]) ? tk[1] : "A" + tk[1];
          target.push({letter: "A", name: aName, tokens: [aName, ...tk.slice(2)], where});
          continue;
        }
        else if (cmd === ".include" || cmd === ".lib") deck.warnings.push(where + ": " + cmd + " is ignored (the sandbox reads no files); paste the models into the netlist.");
        else if (/^\.(?:global|control|endc|title)$/.test(cmd)) deck.warnings.push(where + ": " + cmd + " is ignored.");
        else deck.warnings.push(where + ": unknown control card " + cmd + " ignored.");
        continue;
      }
      if (/^b/i.test(t)) { pendingB.push({target, idx: target.length, raw: t, where}); target.push(null); continue; }
      const tk = tokens(t), name = tk[0], letter = name[0].toUpperCase();
      if (!"RCLVIEFGHDQMXKSWA".includes(letter)) fail(where + ": unsupported element " + name + ".");
      target.push({letter, name, tokens: tk, where});
    }
    if (sub) fail("A .subckt " + sub.name + " is missing its .ends.");
    for (const pb of pendingB) pb.target[pb.idx] = behaviouralCard(pb.raw, pb.where, deck.funcs);
    return deck;
  }

  // ------------------------------------------------------------------ linear algebra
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
          Ar[i * n + j] -= fr * cr - fi * ci; Ai[i * n + j] -= fr * ci + fi * cr;
        }
      }
    }
    return piv;
  }
  function solveComplexLU(Ar, Ai, piv, n, br, bi, transpose = false, xr = new Float64Array(n), xi = new Float64Array(n), yr = null, yi = null) {
    const tr = transpose ? yr || new Float64Array(n) : xr, ti = transpose ? yi || new Float64Array(n) : xi;
    for (let i = 0; i < n; i++) { const src = transpose ? i : piv[i]; tr[i] = br[src]; ti[i] = bi[src]; }
    const tri = (down, unit, at) => {
      for (let i = down ? 0 : n - 1; down ? i < n : i >= 0; i += down ? 1 : -1) {
        let sr = tr[i], si = ti[i];
        for (let j = down ? 0 : i + 1; down ? j < i : j < n; j++) {
          const idx = at(i, j), mr = Ar[idx], mi = Ai[idx];
          sr -= mr * tr[j] - mi * ti[j]; si -= mr * ti[j] + mi * tr[j];
        }
        if (unit) { tr[i] = sr; ti[i] = si; }
        else { const dr = Ar[i * n + i], di = Ai[i * n + i], dd = dr * dr + di * di; tr[i] = (sr * dr + si * di) / dd; ti[i] = (si * dr - sr * di) / dd; }
      }
    };
    if (!transpose) { tri(true, true, (i, j) => i * n + j); tri(false, false, (i, j) => i * n + j); }
    else { tri(true, false, (i, j) => j * n + i); tri(false, true, (i, j) => j * n + i); for (let k = 0; k < n; k++) { xr[piv[k]] = tr[k]; xi[piv[k]] = ti[k]; } }
    return [xr, xi];
  }
  const solveComplex = (Ar, Ai, br, bi, n) => solveComplexLU(Ar, Ai, factorComplexLU(Ar, Ai, n), n, br, bi, false);

  // ------------------------------------------------------------------ devices & stamping
  const expl = a => (a > 80 ? E80 * (1 + a - 80) : Math.exp(a)), dexpl = a => (a > 80 ? E80 : Math.exp(a));
  const V = (x, i) => (i < 0 ? 0 : x[i]);
  const trapScale = ctx => (ctx.method === "be" ? 1 : 2) / ctx.h;
  const shotFlicker = (i, kf, af, denom) => 2 * Q * Math.abs(i || 0) + (kf > 0 ? kf * Math.pow(Math.max(Math.abs(i || 0), 1e-30), af) / Math.max(denom, 1e-30) : 0);
  function pnjlim(ctx, vnew, vold, vt, vcrit) {
    if (ctx.noLimit || !(vnew > vcrit && Math.abs(vnew - vold) > 2 * vt)) return vnew;
    ctx.limited = true;
    if (vold > 0) { const arg = 1 + (vnew - vold) / vt; return arg > 0 ? vold + vt * Math.log(arg) : vcrit; }
    return vt * Math.log(vnew / vt);
  }
  const add = (ctx, i, j, v) => { if (i >= 0 && j >= 0) ctx.A[i * ctx.n + j] += v; };
  const addIm = (ctx, i, j, v) => { if (i >= 0 && j >= 0) ctx.Ai[i * ctx.n + j] += v; };
  const rhs = (ctx, i, v) => { if (i >= 0) ctx.b[i] += v; };
  const conductance = (ctx, a, b, g) => { add(ctx, a, a, g); add(ctx, b, b, g); add(ctx, a, b, -g); add(ctx, b, a, -g); };
  const incidence = (ctx, a, b, br) => { add(ctx, a, br, 1); add(ctx, b, br, -1); add(ctx, br, a, 1); add(ctx, br, b, -1); };
  function stampNL(ctx, nodes, I, J, V0) {
    for (let k = 0; k < nodes.length; k++) {
      const r = nodes[k]; if (r < 0) continue;
      let s = I[k];
      for (let j = 0; j < nodes.length; j++) { s -= J[k][j] * V0[j]; add(ctx, r, nodes[j], J[k][j]); }
      ctx.b[r] -= s;
    }
  }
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
        return t < td ? vo + va * Math.sin(ph) : vo + va * Math.exp(-(t - td) * th) * Math.sin(2 * Math.PI * f * (t - td) + ph);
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
      for (let base = td; base <= stop && out.length < 100000; base += per) { out.push(base, base + tr, base + tr + pw, base + tr + pw + tf); if (!Number.isFinite(per)) break; }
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

  function resolveParams(rawParams, overrides, evalOpts) {
    const raw = {...(rawParams || {})}, out = {};
    for (const [k, v] of Object.entries(overrides || {})) {
      const kl = k.toLowerCase();
      if (typeof v === "number" && Number.isFinite(v)) out[kl] = v; else raw[kl] = String(v);
    }
    let remaining = Object.keys(raw).filter(k => !Object.hasOwn(out, k)), lastErr = null;
    const maxPass = Math.max(4, remaining.length + 2);
    for (let pass = 0; pass < maxPass && remaining.length; pass++) {
      const next = []; let progress = false;
      for (const k of remaining) {
        const s = String(raw[k]).trim(), lit = num(s);
        if (Number.isFinite(lit) && !/[{}(+\-*/^]/.test(s.replace(/^[+-]/, "").replace(/e[+-]?\d+/i, ""))) { out[k] = lit; progress = true; continue; }
        try { out[k] = EX().evalParam(s, out, evalOpts); progress = true; } catch (e) { lastErr = e; next.push(k); }
      }
      remaining = next;
      if (!progress) break;
    }
    if (remaining.length) fail("Cannot resolve .param " + remaining[0] + (lastErr ? ": " + lastErr.message : "."));
    return out;
  }

  // ------------------------------------------------------------------ circuit construction
  function build(deck, options = {}) {
    const temp = Number.isFinite(options.temp) ? options.temp : (deck.temps?.length === 1 ? deck.temps[0] : (deck.options.temp != null ? num(deck.options.temp) : 27));
    const tnom = deck.options.tnom != null ? num(deck.options.tnom) : 27;
    const TK = temp + 273.15, TnomK = tnom + 273.15, VT_T = K * TK / Q, tRatio = TK / TnomK, dT = temp - tnom;
    const isTempScale = (eg, xti, nn = 1) => temp === tnom ? 1 : Math.pow(tRatio, xti / nn) * Math.exp((eg / nn) * (tRatio - 1) / VT_T);
    const polyTemp = (tc1 = 0, tc2 = 0) => 1 + tc1 * dT + tc2 * dT * dT;
    const evalOpts = {funcs: deck.funcs, temp, rng: options.rng || null, mcMode: options.mcMode || "nominal", wcSign: options.wcSign ?? 1, nextSign: options.nextSign || null};
    const rootParams = resolveParams(deck.params, options.paramOverrides, evalOpts);
    const rows = new Map(), names = [], devices = [], byName = new Map(), couplings = [], warnings = [...deck.warnings], branchOwners = [];
    const switches = [], dynamicDevices = [];
    let internal = 0, expanded = 0;

    const node = n => {
      if (isGnd(n)) return -1;
      const k = String(n).toLowerCase();
      if (!rows.has(k)) { rows.set(k, names.length); names.push(String(n)); }
      return rows.get(k);
    };
    const model = (name, types, where) => {
      const m = deck.models[String(name).toLowerCase()] || fail(where + ": no .model " + name + ".");
      if (!types.includes(m.type)) fail(where + ": model " + name + " is a " + m.type + ", expected " + types.join(" or ") + ".");
      return m;
    };
    const evalToken = (tok, P, where) => {
      const s = String(tok ?? "").trim();
      if (!s) return NaN;
      if (s[0] === "{" || s[0] === "'") { try { return EX().evalParam(s, P, evalOpts); } catch (e) { fail(where + ": " + e.message); } }
      const n0 = num(s);
      return Number.isFinite(n0) ? n0 : Object.hasOwn(P, s.toLowerCase()) ? P[s.toLowerCase()] : NaN;
    };
    const substTokens = (tk, P, where) => tk.map(tok => {
      if (!tok.includes("{") && !tok.includes("'")) return tok;
      if (/^[A-Za-z_]\w*=[{']/.test(tok)) { const i = tok.indexOf("="); return tok.slice(0, i + 1) + evalToken(tok.slice(i + 1), P, where); }
      if (tok[0] === "{" || tok[0] === "'") return String(evalToken(tok, P, where));
      return tok.replace(/\{([^}]+)\}/g, (_, inner) => String(evalToken("{" + inner + "}", P, where)));
    });
    const swParams = (p, onK, offK, thK, hK, dTh, dH, minS) => {
      const ron = Math.max(1e-6, p.ron ?? 1), roff = Math.max(ron * 10, p.roff ?? 1e9), has = p[onK] != null && p[offK] != null;
      return {gon: 1 / ron, goff: 1 / roff, th: p[thK] ?? (has ? 0.5 * (p[onK] + p[offK]) : dTh),
        span: Math.max(Math.abs(p[hK] ?? (has ? 0.5 * Math.abs(p[onK] - p[offK]) : dH)), minS), dir: has && p[onK] < p[offK] ? -1 : 1};
    };
    const swEval = (sw, ctrl, vsw) => {
      const th = Math.tanh(sw.dir * (ctrl - sw.th) / sw.span);
      const g = sw.goff + (sw.gon - sw.goff) * 0.5 * (1 + th), dg = (sw.gon - sw.goff) * 0.5 * (1 - th * th) * sw.dir / sw.span;
      return {g, i: g * vsw, di: dg * vsw};
    };
    const mcScale = (devName, pfx) => {
      const pt = options.partTolerances ? (options.partTolerances[devName] ?? options.partTolerances[devName.toLowerCase()] ?? options.partTolerances[devName.toUpperCase()] ?? 0) : 0;
      return pt > 0 && options.rng && !pfx ? 1 + EX().sampleFrac(options) * pt : 1;
    };

    function capacitor(dev, a, b, c, ic) {
      Object.assign(dev, {a, b, c, ic, vp: 0, ip: 0});
      dev.load = ctx => {
        if (ctx.mode !== "tran") return;
        const g = trapScale(ctx) * c, ieq = g * dev.vp + (ctx.method === "be" ? 0 : dev.ip);
        conductance(ctx, a, b, g); rhs(ctx, a, ieq); rhs(ctx, b, -ieq);
      };
      dev.ac = (ctx, w) => { const y = w * c; addIm(ctx, a, a, y); addIm(ctx, b, b, y); addIm(ctx, a, b, -y); addIm(ctx, b, a, -y); };
      dev.init = (x, uic) => { dev.vp = uic && ic != null ? ic : V(x, a) - V(x, b); dev.ip = 0; };
      dev.accept = (x, ctx) => { const v = V(x, a) - V(x, b), g = trapScale(ctx) * c; dev.ip = g * (v - dev.vp) - (ctx.method === "be" ? 0 : dev.ip); dev.vp = v; };
    }

    function behavioural(dev, el, n, nodeOf, prefix, where, P) {
      dev.a = n(1); dev.b = n(2); dev.kind = el.kind;
      let f; try { f = EX().compile(el.parsed, P, evalOpts); } catch (e) { fail(where + ": " + e.message); }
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
          const g = trapScale(ctx), i = g * (v - dev.qp) - (ctx.method === "be" ? 0 : dev.ip);
          current(ctx, i, d.map(x => x * g), r, xs);
        };
        dev.ac = (ctx, w) => { if (dev.qd) for (let k = 0; k < dev.qr.length; k++) { const y = w * dev.qd[k]; addIm(ctx, dev.a, dev.qr[k], y); addIm(ctx, dev.b, dev.qr[k], -y); } };
        dev.init = x => { dev.qp = evalAt(x, {mode: "dc"}).v; dev.ip = 0; };
        dev.accept = (x, ctx) => { const q = evalAt(x, ctx).v, g = trapScale(ctx); dev.ip = g * (q - dev.qp) - (ctx.method === "be" ? 0 : dev.ip); dev.qp = q; };
      }
    }

    function pickModel(tk, from, types, where) {
      let mi = tk.findIndex((t, i) => i >= from && !t.includes("=") && deck.models[t.toLowerCase()]);
      if (mi < 0) for (let i = tk.length - 1; i >= from; i--) if (!tk[i].includes("=") && !isNum(tk[i])) { mi = i; break; }
      if (mi < 0) fail(where + ": missing a model name.");
      return [mi, model(tk[mi], types, where)];
    }

    function diode(dev, n, tk, m) {
      const p = m.params, area = isNum(tk[4]) ? num(tk[4]) : 1, nn = p.n ?? 1;
      const is = (p.is ?? 1e-14) * area * isTempScale(p.eg ?? 1.11, p.xti ?? 3, nn);
      const rs = ((p.rs ?? 0) / area) * polyTemp(p.trs1, p.trs2), nvt = nn * VT_T;
      const bv = p.bv, ibv = p.ibv ?? 1e-3, cjo = (p.cjo ?? 0) * area, kf = p.kf ?? 0, af = p.af ?? 1;
      dev.a = n(1); dev.k = n(2); dev.model = m.name; dev.vd = 0;
      if (rs > 0) {
        const mid = node(dev.name + "#a" + internal++);
        devices.push({name: dev.name + "#rs", load: ctx => conductance(ctx, dev.a, mid, 1 / rs), noise: (f, tK) => [{a: dev.a, b: mid, s: 4 * K * tK / rs}]});
        dev.ai = mid;
      } else dev.ai = dev.a;
      if (cjo > 0) { const cap = {name: dev.name + "#cj", letter: "C"}; capacitor(cap, dev.ai, dev.k, cjo, null); devices.push(cap); }
      const vcrit = nvt * Math.log(nvt / (Math.SQRT2 * is));
      dev.load = ctx => {
        let vd = pnjlim(ctx, V(ctx.x, dev.ai) - V(ctx.x, dev.k), dev.vd, nvt, vcrit);
        if (bv != null && !ctx.noLimit && vd < -bv) vd = -bv - pnjlim(ctx, -bv - vd, -bv - dev.vd, nvt, vcrit);
        dev.vd = vd;
        let id = is * (expl(vd / nvt) - 1), gd = is * dexpl(vd / nvt) / nvt;
        if (bv != null) { const a = -(vd + bv) / nvt; id -= ibv * expl(a); gd += ibv * dexpl(a) / nvt; }
        id += ctx.gmin * vd; gd += ctx.gmin; dev.id = id; dev.gd = gd;
        const vk = V(ctx.x, dev.k);
        stampNL(ctx, [dev.ai, dev.k], [id, -id], [[gd, -gd], [-gd, gd]], [vk + vd, vk]);
      };
      dev.noise = f => [{a: dev.ai, b: dev.k, s: shotFlicker(dev.id, kf, af, f)}];
      dev.info = () => ({vd: dev.vd, id: dev.id});
    }

    function bjt(dev, n, tk, where) {
      const [mi, m] = pickModel(tk, 4, ["npn", "pnp"], where), p = m.params, pol = m.type === "pnp" ? -1 : 1;
      if (mi < 4) fail(where + ": a BJT needs collector, base and emitter nodes.");
      const area = isNum(tk[mi + 1]) ? num(tk[mi + 1]) : 1;
      const is = (p.is ?? 1e-16) * area * isTempScale(p.eg ?? 1.11, p.xti ?? 3, 1);
      const bf = (p.bf ?? 100) * (temp === tnom ? 1 : Math.pow(tRatio, p.xtb ?? 0)), br = p.br ?? 1;
      const vaf = p.vaf || Infinity, vtf = (p.nf ?? 1) * VT_T, vtr = (p.nr ?? 1) * VT_T, vcrit = VT_T * Math.log(VT_T / (Math.SQRT2 * is));
      const kf = p.kf ?? 0, af = p.af ?? 1;
      dev.c = n(1); dev.b = n(2); dev.e = n(3); dev.model = m.name; dev.vbe = 0; dev.vbc = 0;
      dev.load = ctx => {
        const vc = V(ctx.x, dev.c), vb = V(ctx.x, dev.b), ve = V(ctx.x, dev.e);
        const vbe = dev.vbe = pnjlim(ctx, pol * (vb - ve), dev.vbe, vtf, vcrit);
        const vbc = dev.vbc = pnjlim(ctx, pol * (vb - vc), dev.vbc, vtr, vcrit);
        const iF = is * (expl(vbe / vtf) - 1) + ctx.gmin * vbe, gF = is * dexpl(vbe / vtf) / vtf + ctx.gmin;
        const iR = is * (expl(vbc / vtr) - 1) + ctx.gmin * vbc, gR = is * dexpl(vbc / vtr) / vtr + ctx.gmin;
        const kq = 1 - vbc / vaf, ic = (iF - iR) * kq - iR / br, ib = iF / bf + iR / br;
        const dIc_be = gF * kq, dIc_bc = -gR * kq - (iF - iR) / vaf - gR / br, dIb_be = gF / bf, dIb_bc = gR / br;
        const Ic = dev.ic = pol * ic, Ib = dev.ib = pol * ib;
        const rowC = [-dIc_bc, dIc_be + dIc_bc, -dIc_be], rowB = [-dIb_bc, dIb_be + dIb_bc, -dIb_be], rowE = rowC.map((v, i) => -(v + rowB[i]));
        stampNL(ctx, [dev.c, dev.b, dev.e], [Ic, Ib, -(Ic + Ib)], [rowC, rowB, rowE], [vb - pol * vbc, vb, vb - pol * vbe]);
      };
      dev.noise = f => [{a: dev.c, b: dev.e, s: 2 * Q * Math.abs(dev.ic || 0)}, {a: dev.b, b: dev.e, s: shotFlicker(dev.ib, kf, af, f)}];
      dev.info = () => ({ic: dev.ic, ib: dev.ib, vbe: dev.vbe * pol, vce: pol * (dev.vbe - dev.vbc)});
    }

    function mosfet(dev, n, tk, where) {
      const [mi, m] = pickModel(tk, 4, ["nmos", "pmos"], where), p = m.params, pol = m.type === "pmos" ? -1 : 1, inst = kv(tk.slice(mi + 1));
      const w = inst.w != null ? num(inst.w) : p.w ?? 1e-4, l = inst.l != null ? num(inst.l) : p.l ?? 1e-4;
      const beta = (p.kp ?? 2e-5) * (temp === tnom ? 1 : Math.pow(tRatio, -1.5)) * w / l, vth = pol * (p.vto ?? 0), lambda = p.lambda ?? 0;
      const kf = p.kf ?? 0, af = p.af ?? 1, cox = p.cox ?? 3.45e-4;
      dev.d = n(1); dev.g = n(2); dev.s = n(3); dev.model = m.name; dev.vgs = 0; dev.vds = 0; dev.gm = 0; dev.gds = 0;
      dev.load = ctx => {
        const vd = V(ctx.x, dev.d), vg = V(ctx.x, dev.g), vs = V(ctx.x, dev.s);
        let vgs = pol * (vg - vs), vds = pol * (vd - vs);
        if (!ctx.noLimit) {
          const cl = (v, o, s) => (Math.abs(v - o) > s ? (ctx.limited = true, o + Math.sign(v - o) * s) : v);
          vgs = cl(vgs, dev.vgs, Math.max(0.5, Math.abs(dev.vgs - vth) * 0.5));
          vds = cl(vds, dev.vds, Math.max(2, Math.abs(dev.vds) * 0.5));
        }
        dev.vgs = vgs; dev.vds = vds;
        const rev = vds < 0, vgsN = rev ? vgs - vds : vgs, vdsN = rev ? -vds : vds, vov = vgsN - vth, cl = 1 + lambda * vdsN;
        let id = 0, gm = 0, gds = 0, region = "cutoff";
        if (vov > 0) {
          if (vdsN < vov) { region = "triode"; id = beta * (vov * vdsN - vdsN * vdsN / 2) * cl; gm = beta * vdsN * cl; gds = beta * (vov - vdsN) * cl + beta * (vov * vdsN - vdsN * vdsN / 2) * lambda; }
          else { region = "saturation"; id = beta / 2 * vov * vov * cl; gm = beta * vov * cl; gds = beta / 2 * vov * vov * lambda; }
        }
        gds += ctx.gmin; id += ctx.gmin * vdsN;
        const D = rev ? dev.s : dev.d, S = rev ? dev.d : dev.s, vS = rev ? vd : vs, Id = pol * id;
        dev.id = rev ? -Id : Id; dev.region = region; dev.gm = gm; dev.gds = gds;
        const rowD = [gds, gm, -(gm + gds)], rowS = rowD.map(v => -v);
        stampNL(ctx, [D, dev.g, S], [Id, 0, -Id], [rowD, [0, 0, 0], rowS], [vS + pol * vdsN, vS + pol * vgsN, vS]);
      };
      dev.noise = (f, tK) => [{a: dev.d, b: dev.s, s: (dev.region === "saturation" ? (8 / 3) * K * tK * dev.gm : 4 * K * tK * dev.gds) + (kf > 0 ? kf * Math.pow(Math.max(Math.abs(dev.id || 0), 1e-30), af) / Math.max(cox * l * l * f, 1e-30) : 0)}];
      dev.info = () => ({id: dev.id, vgs: pol * dev.vgs, vds: pol * dev.vds, region: dev.region});
    }

    function element(el, prefix, map, depth, P = rootParams) {
      if (++expanded > LIMITS.elements) fail("The circuit expands to more than " + LIMITS.elements.toLocaleString("en") + " elements (subcircuits included); this simulator handles board-level circuits.");
      const rawTk = el.tokens, name = prefix + rawTk[0], L = el.letter, where = el.where + " (" + name + ")";
      const tk = L === "B" ? rawTk : substTokens(rawTk, P, where);
      const nodeOf = t => { const k = t.toLowerCase(); return map?.has(k) ? map.get(k) : node(isGnd(t) || !prefix ? t : prefix + t); };
      const n = i => tk[i] == null ? fail(where + ": missing a node.") : nodeOf(tk[i]);
      const value = i => { const v = evalToken(tk[i], P, where); return Number.isFinite(v) ? v : fail(where + ": bad value \"" + (tk[i] ?? "") + "\"."); };
      const dev = {name, letter: L, key: name.toLowerCase()};
      const branch = () => { dev.br = true; branchOwners.push(dev); };
      switch (L) {
        case "R": {
          dev.a = n(1); dev.b = n(2);
          const inst = kv(tk.slice(4)), r = value(3) * polyTemp(inst.tc1 != null ? num(inst.tc1) : (inst.tc != null ? num(inst.tc) : 0), inst.tc2 != null ? num(inst.tc2) : 0) * mcScale(name, prefix);
          if (r === 0) fail(where + ": zero resistance; use a 0 V source.");
          dev.r = r; dev.noiseless = tk.slice(4).some(w => /^noiseless$/i.test(w));
          dev.load = ctx => conductance(ctx, dev.a, dev.b, 1 / r);
          if (!dev.noiseless) dev.noise = (f, tK) => [{a: dev.a, b: dev.b, s: 4 * K * tK / Math.abs(r)}];
          break;
        }
        case "C": {
          const ic = kv(tk.slice(4)).ic;
          capacitor(dev, n(1), n(2), value(3) * mcScale(name, prefix), ic != null ? num(ic) : null);
          break;
        }
        case "L": {
          dev.a = n(1); dev.b = n(2); dev.l = value(3) * mcScale(name, prefix);
          const ic = kv(tk.slice(4)).ic; if (ic != null) dev.ic = num(ic);
          branch(); dev.ip = 0; dev.vp = 0; dev.coupled = [];
          dev.load = ctx => {
            incidence(ctx, dev.a, dev.b, dev.row);
            if (ctx.mode !== "tran") return;
            const kTr = trapScale(ctx), r = kTr * dev.l;
            add(ctx, dev.row, dev.row, -r);
            let rh = -r * dev.ip - (ctx.method === "be" ? 0 : dev.vp);
            for (const c of dev.coupled) { const rm = kTr * c.m; add(ctx, dev.row, c.other.row, -rm); rh -= rm * c.other.ip; }
            rhs(ctx, dev.row, rh);
          };
          dev.ac = (ctx, w) => { addIm(ctx, dev.row, dev.row, -w * dev.l); for (const c of dev.coupled) addIm(ctx, dev.row, c.other.row, -w * c.m); };
          dev.init = (x, uic) => { dev.ip = uic && dev.ic != null ? dev.ic : x[dev.row]; dev.vp = V(x, dev.a) - V(x, dev.b); };
          dev.accept = x => { dev.ip = x[dev.row]; dev.vp = V(x, dev.a) - V(x, dev.b); };
          break;
        }
        case "K": {
          if (tk.length < 4) fail(where + ": K coupling needs at least two inductors and a coupling factor k.");
          const kVal = evalToken(tk[tk.length - 1], P, where);
          if (!Number.isFinite(kVal) || Math.abs(kVal) >= 1) fail(where + ": coupling factor k must be in (-1, 1).");
          couplings.push({name, inds: tk.slice(1, -1).map(x => (prefix + x).toLowerCase()), k: kVal, where});
          return;
        }
        case "V": case "I": {
          dev.a = n(1); dev.b = n(2); source(dev, sourceSpec(tk.slice(3), where));
          const phasor = () => { const ph = dev.spec.acPhase * Math.PI / 180; return [dev.spec.acMag * Math.cos(ph), dev.spec.acMag * Math.sin(ph)]; };
          if (L === "V") {
            branch();
            dev.load = ctx => { incidence(ctx, dev.a, dev.b, dev.row); rhs(ctx, dev.row, dev.value(ctx)); };
            dev.acRhs = ctx => { const [re, im] = phasor(); ctx.br[dev.row] += re; ctx.bi[dev.row] += im; };
          } else {
            dev.load = ctx => { const i = dev.value(ctx); rhs(ctx, dev.a, -i); rhs(ctx, dev.b, i); };
            dev.acRhs = ctx => { const [re, im] = phasor(); if (dev.a >= 0) { ctx.br[dev.a] -= re; ctx.bi[dev.a] -= im; } if (dev.b >= 0) { ctx.br[dev.b] += re; ctx.bi[dev.b] += im; } };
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
          const m = model(tk[5], ["sw", "vswitch"], where), sw = swParams(m.params, "von", "voff", "vt", "vh", 0.5, 0.05, 1e-3);
          dev.a = n(1); dev.b = n(2); dev.cp = n(3); dev.cn = n(4); dev.model = m.name; dev.sw = sw; dev.acceptedCtrl = 0; dev.iterCtrl = 0;
          dev.ctrlVal = x => V(x, dev.cp) - V(x, dev.cn);
          dev.init = x => { dev.acceptedCtrl = dev.iterCtrl = dev.ctrlVal(x); };
          dev.resetIter = x => { dev.iterCtrl = x ? dev.ctrlVal(x) : dev.acceptedCtrl; };
          dev.accept = x => { dev.acceptedCtrl = dev.iterCtrl = dev.ctrlVal(x); };
          dev.load = ctx => {
            const va = V(ctx.x, dev.a), vb = V(ctx.x, dev.b), vcp = V(ctx.x, dev.cp), vcn = V(ctx.x, dev.cn);
            let ctrl = vcp - vcn;
            if (!ctx.noLimit) {
              const maxStep = Math.max(2 * sw.span, 0.25 * Math.abs(sw.th) + 0.5);
              if (Math.abs(ctrl - dev.iterCtrl) > maxStep) {
                ctrl = dev.iterCtrl + Math.sign(ctrl - dev.iterCtrl) * maxStep;
                ctx.limited = true;
              }
            }
            dev.iterCtrl = ctrl;
            const {g, i, di} = swEval(sw, ctrl, va - vb);
            stampNL(ctx, [dev.a, dev.b, dev.cp, dev.cn], [i, -i, 0, 0], [[g, -g, di, -di], [-g, g, -di, di], [0, 0, 0, 0], [0, 0, 0, 0]], [va, vb, vcn + ctrl, vcn]);
          };
          switches.push(dev);
          break;
        }
        case "W": {
          const m = model(tk[4], ["csw", "iswitch"], where), sw = swParams(m.params, "ion", "ioff", "it", "ih", 0.001, 1e-4, 1e-6);
          dev.a = n(1); dev.b = n(2); dev.ctrl = (prefix + tk[3]).toLowerCase(); dev.ctrlWhere = where; dev.model = m.name; dev.sw = sw; dev.acceptedCtrl = 0; dev.iterCtrl = 0;
          dev.ctrlVal = x => V(x, dev.ctrlDev.row);
          dev.init = x => { dev.acceptedCtrl = dev.iterCtrl = dev.ctrlVal(x); };
          dev.resetIter = x => { dev.iterCtrl = x ? dev.ctrlVal(x) : dev.acceptedCtrl; };
          dev.accept = x => { dev.acceptedCtrl = dev.iterCtrl = dev.ctrlVal(x); };
          dev.load = ctx => {
            const va = V(ctx.x, dev.a), vb = V(ctx.x, dev.b);
            let ic = V(ctx.x, dev.ctrlDev.row);
            if (!ctx.noLimit) {
              const maxStep = Math.max(2 * sw.span, 0.25 * Math.abs(sw.th) + 0.1);
              if (Math.abs(ic - dev.iterCtrl) > maxStep) {
                ic = dev.iterCtrl + Math.sign(ic - dev.iterCtrl) * maxStep;
                ctx.limited = true;
              }
            }
            dev.iterCtrl = ic;
            const {g, i, di} = swEval(sw, ic, va - vb);
            stampNL(ctx, [dev.a, dev.b, dev.ctrlDev.row], [i, -i, 0], [[g, -g, di], [-g, g, -di], [0, 0, 0]], [va, vb, ic]);
          };
          switches.push(dev);
          break;
        }
        case "A": {
          // Sampled discrete-time control & PWM primitives: ZOH, PI, PID, PWM.
          const {items: pos, params: rawP} = splitParams(tk.slice(1));
          const p = {};
          for (const [k, v] of Object.entries(rawP)) {
            const nv = evalToken(v, P, where);
            p[k] = Number.isFinite(nv) ? nv : String(v).toLowerCase();
          }
          let kind = typeof p.type === "string" ? p.type.toUpperCase() : "";
          const nodesList = pos.slice();
          // Match primitive keyword at the LAST positional token so earlier node names like "pwm" or "pi" never collide.
          if (!kind && nodesList.length && /^(zoh|pi|pid|pwm)$/i.test(nodesList[nodesList.length - 1])) {
            kind = nodesList.pop().toUpperCase();
          }
          if (!kind || !/^(ZOH|PI|PID|PWM)$/.test(kind)) fail(where + ": A-device needs a primitive type (ZOH, PI, PID, or PWM).");
          const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
          const epsT = 1e-13;
          if (kind === "ZOH") {
            if (nodesList.length < 2) fail(where + ": ZOH needs at least input and output nodes.");
            const fs = p.fs;
            if (!Number.isFinite(fs) || !(fs > 0)) fail(where + ": ZOH needs fs > 0.");
            const Ts = 1 / fs, t0 = Number.isFinite(p.t0) ? p.t0 : 0, hasV0 = Number.isFinite(p.v0);
            if (t0 < 0) fail(where + ": ZOH t0 must be >= 0.");
            const inp = nodeOf(nodesList[0]);
            const inn = nodesList.length >= 4 ? nodeOf(nodesList[1]) : -1;
            const out = nodeOf(nodesList.length >= 4 ? nodesList[2] : nodesList[1]);
            const ref = nodesList.length >= 4 ? nodeOf(nodesList[3]) : nodesList.length === 3 ? nodeOf(nodesList[2]) : -1;
            branch();
            const st = {y: hasV0 ? p.v0 : 0, k: 0, nextSample: t0 + Ts};
            dev.a = out; dev.b = ref; dev.kind = "ZOH";
            dev.load = ctx => {
              incidence(ctx, out, ref, dev.row);
              const val = ctx.mode === "tran" ? st.y : (hasV0 ? p.v0 : 0) * ctx.srcScale;
              rhs(ctx, dev.row, val);
            };
            dev.init = x => {
              st.y = hasV0 ? p.v0 : (t0 > 0 ? 0 : V(x, inp) - V(x, inn));
              st.k = 0;
              st.nextSample = t0 > 0 ? t0 : Ts;
            };
            dev.accept = (x, ctx) => {
              if (ctx.t >= st.nextSample - epsT) {
                st.y = V(x, inp) - V(x, inn);
                st.k = Math.floor((ctx.t - t0) / Ts + 1e-9) + 1;
                st.nextSample = t0 + st.k * Ts;
              }
            };
            dev.nextBreakpoint = (t, stop) => (st.nextSample > t + epsT && st.nextSample < stop ? st.nextSample : Infinity);
            dynamicDevices.push(dev);
          } else if (kind === "PI" || kind === "PID") {
            if (nodesList.length < 2) fail(where + ": " + kind + " needs at least 2 nodes.");
            const fs = p.fs;
            if (!Number.isFinite(fs) || !(fs > 0)) fail(where + ": " + kind + " needs fs > 0.");
            const Ts = 1 / fs, t0 = Number.isFinite(p.t0) ? p.t0 : 0;
            if (t0 < 0) fail(where + ": " + kind + " t0 must be >= 0.");
            const kp = Number.isFinite(p.kp) ? p.kp : 0, ki = Number.isFinite(p.ki) ? p.ki : 0, kd = Number.isFinite(p.kd) ? p.kd : 0;
            const umin = Number.isFinite(p.umin) ? p.umin : -Infinity, umax = Number.isFinite(p.umax) ? p.umax : Infinity;
            if (umin > umax) fail(where + ": " + kind + " umin (" + umin + ") must be <= umax (" + umax + ").");
            const aw = p.aw !== 0, hasVref = Number.isFinite(p.vref), vref = hasVref ? p.vref : 0;
            const hasU0 = Number.isFinite(p.u0) || Number.isFinite(p.ic);
            const u0 = hasU0 ? clamp(Number.isFinite(p.u0) ? p.u0 : p.ic, umin, umax) : clamp(0, umin, umax);
            let refNode = -1, fbNode = -1, outNode = -1, gndNode = -1, directErr = false;
            if (nodesList.length >= 4) {
              refNode = nodeOf(nodesList[0]); fbNode = nodeOf(nodesList[1]); outNode = nodeOf(nodesList[2]); gndNode = nodeOf(nodesList[3]);
            } else if (nodesList.length === 3) {
              refNode = nodeOf(nodesList[0]); fbNode = nodeOf(nodesList[1]); outNode = nodeOf(nodesList[2]);
            } else {
              fbNode = nodeOf(nodesList[0]); outNode = nodeOf(nodesList[1]); directErr = !hasVref;
            }
            branch();
            const st = {u: u0, integ: u0, prevE: 0, k: 0, nextSample: t0 + Ts};
            const sampleErr = x => directErr ? V(x, fbNode) : ((hasVref ? vref : V(x, refNode)) - V(x, fbNode));
            const stepControl = x => {
              const e = sampleErr(x);
              const pTerm = kp * e;
              const dTerm = kd > 0 && st.k > 0 ? kd * (e - st.prevE) / Ts : 0;
              const iCand = st.integ + ki * Ts * e;
              const uRaw = pTerm + iCand + dTerm;
              const uClamped = clamp(uRaw, umin, umax);
              if (!aw || uRaw === uClamped || (uRaw > umax && e < 0) || (uRaw < umin && e > 0)) {
                st.integ = aw && uRaw !== uClamped ? clamp(uClamped - pTerm - dTerm, umin - 1e6, umax + 1e6) : iCand;
              }
              st.u = clamp(pTerm + st.integ + dTerm, umin, umax);
              st.prevE = e;
              st.k++;
            };
            dev.a = outNode; dev.b = gndNode; dev.kind = kind;
            dev.load = ctx => {
              incidence(ctx, outNode, gndNode, dev.row);
              const val = ctx.mode === "tran" ? st.u : u0 * ctx.srcScale;
              rhs(ctx, dev.row, val);
            };
            dev.init = x => {
              st.u = u0; st.integ = u0; st.prevE = sampleErr(x); st.k = 0;
              if (!hasU0 && t0 <= 0) stepControl(x);
              st.nextSample = t0 > 0 ? t0 : Ts;
            };
            dev.accept = (x, ctx) => {
              if (ctx.t >= st.nextSample - epsT) {
                stepControl(x);
                const cyc = Math.floor((ctx.t - t0) / Ts + 1e-9) + 1;
                st.nextSample = t0 + cyc * Ts;
              }
            };
            dev.nextBreakpoint = (t, stop) => (st.nextSample > t + epsT && st.nextSample < stop ? st.nextSample : Infinity);
            dynamicDevices.push(dev);
          } else if (kind === "PWM") {
            if (nodesList.length < 2) fail(where + ": PWM needs duty input and at least one gate output node.");
            const fsw = p.fsw;
            if (!Number.isFinite(fsw) || !(fsw > 0)) fail(where + ": PWM needs fsw > 0.");
            const Tsw = 1 / fsw, t0 = Number.isFinite(p.t0) ? p.t0 : 0;
            if (t0 < 0) fail(where + ": PWM t0 must be >= 0.");
            const rawTd = p.deadtime != null ? p.deadtime : (p.td != null ? p.td : 0);
            if (!Number.isFinite(rawTd) || rawTd < 0) fail(where + ": PWM deadtime must be >= 0.");
            if (rawTd >= Tsw * 0.5) fail(where + ": PWM deadtime (" + rawTd + " s) must be less than half the switching period (" + (Tsw * 0.5) + " s).");
            const td = rawTd;
            const vlow = Number.isFinite(p.vlow) ? p.vlow : 0, vhigh = Number.isFinite(p.vhigh) ? p.vhigh : 10;
            if (vlow === vhigh) fail(where + ": PWM output vlow and vhigh must differ.");
            const tr = Math.max(1e-12, Number.isFinite(p.tr) ? p.tr : Math.min(Tsw * 0.005, 20e-9));
            const tf = Math.max(1e-12, Number.isFinite(p.tf) ? p.tf : tr);
            const dmin = Number.isFinite(p.dmin) ? p.dmin : 0, dmax = Number.isFinite(p.dmax) ? p.dmax : 1;
            if (dmin > dmax || dmin < 0 || dmax > 1) fail(where + ": PWM requires 0 <= dmin <= dmax <= 1.");
            const vlo = Number.isFinite(p.vlo) ? p.vlo : 0, vhi = Number.isFinite(p.vhi) ? p.vhi : 1;
            if (vlo === vhi) fail(where + ": PWM carrier vlo and vhi must differ.");
            const tri = p.mode === "tri" || p.mode === "triangle";
            const dutyNode = nodeOf(nodesList[0]), hiNode = nodeOf(nodesList[1]);
            const loNode = nodesList.length >= 3 ? nodeOf(nodesList[2]) : null;
            branch();
            const st = {started: false, cycStart: t0, cycEnd: t0, hiWin: [], loWin: [], bps: []};
            // Works for both active-high (vhigh > vlow) and active-low (vlow > vhigh).
            const rampEval = (wins, t) => {
              let level = 0;
              for (const [onT, offT] of wins) {
                if (t <= onT || t >= offT + tf) continue;
                if (t < onT + tr) level = Math.max(level, (t - onT) / tr);
                else if (t <= offT) level = 1;
                else level = Math.max(level, 1 - (t - offT) / tf);
              }
              return vlow + (vhigh - vlow) * level;
            };
            const latchCycle = (x, cycStart) => {
              const rawD = (V(x, dutyNode) - vlo) / (vhi - vlo);
              const d = clamp(rawD, dmin, dmax);
              const cycEnd = cycStart + Tsw;
              const hiWin = [], loWin = [], bps = [cycEnd];
              const pushWin = (arr, a, b) => {
                if (b - a > Math.max(tr * 0.5, 1e-12)) {
                  arr.push([a, b]);
                  bps.push(a, a + tr, b, b + tf);
                }
              };
              if (!tri) {
                const tOff = cycStart + d * Tsw;
                pushWin(hiWin, cycStart + td, Math.min(tOff, cycEnd - tf));
                if (loNode != null) pushWin(loWin, tOff + td, Math.max(tOff + td, cycEnd - tf));
              } else {
                const tc = cycStart + 0.5 * Tsw, hw = 0.5 * d * Tsw, htd = 0.5 * td;
                pushWin(hiWin, tc - hw + htd, tc + hw - htd);
                if (loNode != null) {
                  pushWin(loWin, cycStart + htd, tc - hw - htd);
                  pushWin(loWin, tc + hw + htd, cycEnd - htd - tf);
                }
              }
              st.started = true; st.cycStart = cycStart; st.cycEnd = cycEnd; st.hiWin = hiWin; st.loWin = loWin;
              st.bps = [...new Set(bps.filter(bt => bt > cycStart + epsT && bt <= cycEnd + epsT))].sort((a, b) => a - b);
            };
            dev.a = hiNode; dev.b = -1; dev.kind = "PWM";
            dev.load = ctx => {
              incidence(ctx, hiNode, -1, dev.row);
              const val = ctx.mode === "tran" && st.started ? rampEval(st.hiWin, ctx.t) : vlow * ctx.srcScale;
              rhs(ctx, dev.row, val);
            };
            dev.init = x => {
              if (t0 > 0) {
                st.started = false; st.cycStart = t0; st.cycEnd = t0; st.hiWin = []; st.loWin = []; st.bps = [t0];
              } else {
                latchCycle(x, 0);
              }
            };
            dev.accept = (x, ctx) => {
              if (!st.started) {
                if (ctx.t >= t0 - epsT) latchCycle(x, t0);
              } else if (ctx.t >= st.cycEnd - epsT) {
                const cyc = Math.floor((ctx.t - t0) / Tsw + 1e-9);
                latchCycle(x, t0 + cyc * Tsw);
              }
            };
            dev.nextBreakpoint = (t, stop) => {
              for (const bt of st.bps) if (bt > t + epsT && bt < stop) return bt;
              return st.cycEnd > t + epsT && st.cycEnd < stop ? st.cycEnd : Infinity;
            };
            dynamicDevices.push(dev);
            if (loNode != null) {
              const loDev = {name: name + "#lo", letter: "A", key: (name + "#lo").toLowerCase(), a: loNode, b: -1, br: true};
              branchOwners.push(loDev);
              loDev.load = ctx => {
                incidence(ctx, loNode, -1, loDev.row);
                const val = ctx.mode === "tran" && st.started ? rampEval(st.loWin, ctx.t) : vlow * ctx.srcScale;
                rhs(ctx, loDev.row, val);
              };
              devices.push(loDev);
            }
          }
          break;
        }
        case "B": behavioural(dev, el, n, nodeOf, prefix, where, P); break;
        case "D": diode(dev, n, tk, model(tk[3], ["d"], where)); break;
        case "Q": bjt(dev, n, tk, where); break;
        case "M": mosfet(dev, n, tk, where); break;
        case "X": {
          if (depth > 20) fail(where + ": subcircuits nest too deeply.");
          const {items: nodesTk, params: instOverrides} = splitParams(tk.slice(1), v => evalToken(v, P, where));
          const subName = nodesTk.pop(), def = deck.subckts[String(subName).toLowerCase()];
          if (!def) {
            if (options.missing === "skip") { warnings.push(name + ": no .subckt " + subName + "; left out of the simulation."); return; }
            fail(where + ": no .subckt " + subName + ".");
          }
          if (def.ports.length !== nodesTk.length) fail(where + ": " + subName + " has " + def.ports.length + (def.ports.length === 1 ? " pin; " : " pins; ") + nodesTk.length + (nodesTk.length === 1 ? " was" : " were") + " connected.");
          const subP = Object.keys(def.defaults || {}).length || Object.keys(instOverrides).length
            ? resolveParams({...P, ...(def.defaults || {})}, instOverrides, evalOpts) : P;
          const m = new Map(def.ports.map((p, i) => [p.toLowerCase(), nodeOf(nodesTk[i])]));
          for (const e of def.elements) element(e, name + ".", m, depth + 1, subP);
          return;
        }
      }
      if (byName.has(dev.key)) fail(where + ": " + name + " is defined twice.");
      byName.set(dev.key, dev); devices.push(dev);
    }

    for (const el of deck.elements) element(el, "", null, 0, rootParams);
    for (const c of couplings) {
      const ls = c.inds.map(k => { const d = byName.get(k); if (!d || d.letter !== "L") fail(c.where + ": coupled element " + k + " must be an inductor."); return d; });
      for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
        const m = c.k * Math.sqrt(ls[i].l * ls[j].l);
        ls[i].coupled.push({other: ls[j], m}); ls[j].coupled.push({other: ls[i], m});
      }
    }
    for (const dev of devices) {
      if (dev.ctrl) { dev.ctrlDev = byName.get(dev.ctrl); if (!dev.ctrlDev?.br) fail(dev.ctrlWhere + ": the controlling element " + dev.ctrl + " must be a voltage source or inductor."); }
      for (const v of dev.ctrlList || []) { v.dev = byName.get(v.ctrl); if (!v.dev?.br) fail(dev.ctrlWhere + ": I(" + v.ctrl + ") must name a voltage source, inductor or B voltage source."); }
    }
    const nNodes = names.length;
    branchOwners.forEach((d, i) => { d.row = nNodes + i; });
    if (!nNodes) fail("The circuit has no nodes besides ground.");
    const unknowns = nNodes + branchOwners.length;
    if (unknowns > LIMITS.unknowns) fail("The circuit has " + unknowns + " unknowns; the dense solver is limited to " + LIMITS.unknowns + ".");
    return {names, rows, devices, byName, nNodes, n: unknowns, branches: branchOwners, switches, dynamicDevices, warnings, temp, TK, params: rootParams};
  }

  // ------------------------------------------------------------------ Newton-Raphson
  const rowName = (ckt, r) => (r < ckt.nNodes ? "node " + ckt.names[r] : ckt.branches[r - ckt.nNodes] ? "the branch of " + ckt.branches[r - ckt.nNodes].name : "row " + r);
  function newton(ckt, x0, ctx, maxIter) {
    const n = ckt.n, opt = ckt.opt;
    let x = Float64Array.from(x0), polished = !ctx.polish;
    for (const swDev of ckt.switches || []) if (swDev.resetIter) swDev.resetIter(x);
    ctx.n = n;
    for (let it = 0; it < maxIter; it++) {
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
      let ok = !ctx.limited, nonFinite = false, maxDelta = 0;
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(xn[i])) { nonFinite = true; break; }
        const d = Math.abs(xn[i] - x[i]);
        if (d > maxDelta) maxDelta = d;
        if (ok && d > opt.reltol * Math.max(Math.abs(xn[i]), Math.abs(x[i])) + (i < ckt.nNodes ? opt.vntol : opt.abstol)) ok = false;
      }
      if (nonFinite) throw Error("The solution diverged.");
      // Damped step protection when oscillating late in iterations on stiff switching circuits.
      if (!ok && it >= 12 && maxDelta > 50) {
        const alpha = Math.max(0.25, 50 / maxDelta);
        for (let i = 0; i < n; i++) xn[i] = x[i] + alpha * (xn[i] - x[i]);
      }
      x = xn;
      if (ok && it > 0) { if (polished) return x; polished = true; }
    }
    return null;
  }
  function operatingPoint(ckt, x0, extra = {}) {
    const opt = ckt.opt, base = {mode: "dc", gmin: opt.gmin, gdiag: opt.gmin, srcScale: 1, polish: true, ...extra};
    let x = newton(ckt, x0 || new Float64Array(ckt.n), {...base}, opt.itl1);
    if (x) return x;
    x = new Float64Array(ckt.n); let ok = true;
    for (let g = 1e-2; g >= opt.gmin * 0.99; g /= 10) { const r = newton(ckt, x, {...base, gmin: Math.max(g, opt.gmin), gdiag: g}, opt.itl1); if (!r) { ok = false; break; } x = r; }
    if (ok) { const r = newton(ckt, x, {...base}, opt.itl1); if (r) return r; }
    x = new Float64Array(ckt.n); let s = 0, ds = 0.1;
    while (s < 1) {
      const next = Math.min(1, s + ds), r = newton(ckt, x, {...base, srcScale: next}, opt.itl1);
      if (r) { x = r; s = next; ds = Math.min(ds * 2, 0.25); } else if ((ds /= 4) < 1e-6) break;
    }
    if (s >= 1) return x;
    // Combined source + GMIN continuation for stiff high-voltage power circuits.
    x = new Float64Array(ckt.n); s = 0; ds = 0.1;
    while (s < 1) {
      const next = Math.min(1, s + ds), r = newton(ckt, x, {...base, gmin: 1e-4, gdiag: 1e-3, srcScale: next}, opt.itl1);
      if (r) { x = r; s = next; ds = Math.min(ds * 2, 0.25); } else if ((ds /= 4) < 1e-6) break;
    }
    if (s >= 1) {
      let gOk = true;
      for (let g = 1e-3; g >= opt.gmin * 0.99; g /= 10) { const r = newton(ckt, x, {...base, gmin: Math.max(g, opt.gmin), gdiag: g}, opt.itl1); if (!r) { gOk = false; break; } x = r; }
      if (gOk) { const r = newton(ckt, x, {...base}, opt.itl1); if (r) return r; }
    }
    throw Error("No DC operating point: Newton iterations did not converge, even with gmin and source stepping.");
  }

  // ------------------------------------------------------------------ analyses
  const sigName = (ckt, r) => (r < ckt.nNodes ? "v(" + ckt.names[r] + ")" : "i(" + ckt.branches[r - ckt.nNodes].name + ")");
  const signals = ckt => Array.from({length: ckt.n}, (_, r) => ({name: sigName(ckt, r), kind: r < ckt.nNodes ? "v" : "i", re: []}));
  const push = (sig, x) => { for (let r = 0; r < sig.length; r++) sig[r].re.push(x[r]); };
  function icForce(ckt, ic) {
    const f = [];
    for (const [k, v] of Object.entries(ic || {})) { const r = ckt.rows.get(k); if (r == null) ckt.warnings.push(".ic names an unknown node " + k + "."); else f.push([r, v]); }
    return f;
  }
  function finalLoad(ckt, x) {
    const ctx = {mode: "dc", gmin: ckt.opt.gmin, gdiag: ckt.opt.gmin, srcScale: 1, noLimit: true, n: ckt.n, A: new Float64Array(ckt.n * ckt.n), b: new Float64Array(ckt.n), x};
    for (const d of ckt.devices) d.load(ctx);
    return ctx;
  }
  function op(ckt, deck) {
    const x = operatingPoint(ckt, null, {force: icForce(ckt, deck.ic)}), nodes = {}, currents = {}, devices = {};
    for (let r = 0; r < ckt.nNodes; r++) nodes[ckt.names[r]] = x[r];
    for (const d of ckt.branches) currents[d.name] = x[d.row];
    finalLoad(ckt, x);
    for (const d of ckt.devices) if (d.info) devices[d.name] = {type: d.letter, model: d.model, ...d.info()};
    return {type: "op", nodes, currents, devices, x: Array.from(x)};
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
    const sig = signals(ckt), xs = []; let x = null;
    try {
      for (let i = 0; i < count; i++) { src.override = start + i * step; xs.push(src.override); x = operatingPoint(ckt, x); push(sig, x); }
    } finally { src.override = null; }
    return {type: "dc", xName: src.name, x: xs, signals: sig};
  }

  function logGrid(sweep, ptsPer, start, stop, maxN, label) {
    const per = sweep === "oct" ? Math.log(2) : Math.log(10), total = Math.floor(Math.log(stop / start) / per * ptsPer + 1e-9);
    if (total + 1 > maxN) fail(label + " exceeds the " + maxN + "-point limit.");
    const out = Array.from({length: total + 1}, (_, i) => start * Math.exp(i * per / ptsPer));
    if (out[out.length - 1] < stop * (1 - 1e-9)) out.push(stop);
    return out;
  }
  function freqGrid(sweep, points, fstart, fstop, label) {
    if (!(fstart > 0) || !(fstop >= fstart) || !(points >= 1)) fail(label + " needs points >= 1 and 0 < fstart <= fstop.");
    if (sweep !== "lin") return logGrid(sweep, points, fstart, fstop, 1e5, label);
    if (points > 1e5) fail(label + " would take more than 100 000 points.");
    return Array.from({length: points}, (_, i) => (points === 1 ? fstart : fstart + (fstop - fstart) * i / (points - 1)));
  }

  // Shared linearised small-signal matrix workspace + per-frequency LU factorization for .ac and .noise.
  function prepAcWorkspace(ckt, errKind) {
    const x0 = operatingPoint(ckt, null), G = finalLoad(ckt, x0).A, n = ckt.n;
    const Ar = new Float64Array(n * n), Ai = new Float64Array(n * n), br = new Float64Array(n), bi = new Float64Array(n);
    const xr = new Float64Array(n), xi = new Float64Array(n), piv = new Int32Array(n), ctx = {n, Ai, br, bi};
    const factorAt = (f, loadRhs) => {
      const w = 2 * Math.PI * f;
      Ar.set(G); Ai.fill(0); br.fill(0); bi.fill(0);
      for (let i = 0; i < ckt.nNodes; i++) Ar[i * n + i] += ckt.opt.gmin * 1e-3;
      for (const d of ckt.devices) { if (d.ac) d.ac(ctx, w); if (loadRhs && d.acRhs) d.acRhs(ctx); }
      try { factorComplexLU(Ar, Ai, n, piv); }
      catch (e) { if (e.message === "singular") fail("The " + errKind + " matrix is singular at " + eng(f, "Hz") + " near " + rowName(ckt, e.row) + "."); throw e; }
    };
    return {n, Ar, Ai, br, bi, xr, xi, piv, factorAt};
  }

  function ac(ckt, an, sampleLimit = LIMITS.samples) {
    const freqs = freqGrid(an.sweep || "dec", an.points, an.fstart, an.fstop, ".ac");
    if (freqs.length * ckt.n * 2 > sampleLimit) fail(".ac would store too many samples; use fewer points.");
    const ws = prepAcWorkspace(ckt, "AC"), sig = signals(ckt);
    for (const s of sig) s.im = [];
    for (const f of freqs) {
      ws.factorAt(f, true);
      solveComplexLU(ws.Ar, ws.Ai, ws.piv, ws.n, ws.br, ws.bi, false, ws.xr, ws.xi);
      for (let k = 0; k < ws.n; k++) { sig[k].re.push(ws.xr[k]); sig[k].im.push(ws.xi[k]); }
    }
    return {type: "ac", xName: "frequency", x: freqs, signals: sig};
  }

  function noise(ckt, an) {
    const freqs = freqGrid(an.sweep || "dec", an.points, an.fstart, an.fstop, ".noise");
    const outPos = isGnd(an.outPos) ? -1 : ckt.rows.get(String(an.outPos).toLowerCase());
    const outNeg = !an.outNeg || isGnd(an.outNeg) ? -1 : ckt.rows.get(String(an.outNeg).toLowerCase());
    if (outPos === undefined) fail(".noise output node " + an.outPos + " does not exist.");
    if (outNeg === undefined) fail(".noise reference node " + an.outNeg + " does not exist.");
    const src = ckt.byName.get(String(an.source || "").toLowerCase());
    if (!src || (src.letter !== "V" && src.letter !== "I")) fail(".noise input source " + an.source + " must be an independent V or I source.");
    const ws = prepAcWorkspace(ckt, "noise"), {n, Ar, Ai, br, bi, xr, xi, piv} = ws;
    const zr = new Float64Array(n), zi = new Float64Array(n), wr = new Float64Array(n), wi = new Float64Array(n);
    const onoise = [], inoise = [], gain = [], contribMap = new Map();
    let prevF = null, prevSv = 0, prevSi = 0, intSv = 0, intSi = 0;
    for (const f of freqs) {
      ws.factorAt(f, false);
      if (src.letter === "V") br[src.row] = 1; else { if (src.a >= 0) br[src.a] -= 1; if (src.b >= 0) br[src.b] += 1; }
      solveComplexLU(Ar, Ai, piv, n, br, bi, false, xr, xi);
      const hMag = Math.hypot((outPos >= 0 ? xr[outPos] : 0) - (outNeg >= 0 ? xr[outNeg] : 0), (outPos >= 0 ? xi[outPos] : 0) - (outNeg >= 0 ? xi[outNeg] : 0));
      gain.push(hMag);
      br.fill(0); bi.fill(0);
      if (outPos >= 0) br[outPos] = 1; if (outNeg >= 0) br[outNeg] = -1;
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
        if (devSv > 0 || contribMap.has(d.name)) {
          let rec = contribMap.get(d.name);
          if (!rec) contribMap.set(d.name, rec = {name: d.name, prevSv: 0, totalSq: 0});
          if (prevF != null) rec.totalSq += 0.5 * (rec.prevSv + devSv) * (f - prevF);
          rec.prevSv = devSv;
        }
      }
      const si = hMag > 1e-30 ? sv / (hMag * hMag) : 0;
      onoise.push(Math.sqrt(Math.max(0, sv))); inoise.push(Math.sqrt(Math.max(0, si)));
      if (prevF != null) { const df = f - prevF; intSv += 0.5 * (prevSv + sv) * df; intSi += 0.5 * (prevSi + si) * df; }
      prevF = f; prevSv = sv; prevSi = si;
    }
    const contributors = [...contribMap.values()].map(c => ({name: c.name, rms: Math.sqrt(Math.max(0, c.totalSq)), share: intSv > 0 ? c.totalSq / intSv : 0})).sort((a, b) => b.rms - a.rms);
    return {
      type: "noise", xName: "frequency", x: freqs,
      signals: [{name: "onoise_spectrum", kind: "noise", re: onoise}, {name: "inoise_spectrum", kind: "noise", re: inoise}, {name: "gain", kind: "gain", re: gain}],
      onoise_spectrum: onoise, inoise_spectrum: inoise, onoise_total: Math.sqrt(Math.max(0, intSv)), inoise_total: Math.sqrt(Math.max(0, intSi)),
      contributors, out: an.outNeg && an.outNeg !== "0" ? "v(" + an.outPos + "," + an.outNeg + ")" : "v(" + an.outPos + ")",
      source: src.name, inputUnit: src.letter === "I" ? "A" : "V"
    };
  }

  function lteRatio(ckt, hist, t, x, order) {
    const pts = hist.slice(-(order + 1)).concat([{t, x}]);
    if (pts.length < order + 2) return 0;
    let worst = 0;
    const h = t - pts[pts.length - 2].t, opt = ckt.opt, ts = pts.map(p => p.t);
    for (const r of ckt.stateRows) {
      let dd = pts.map(p => p.x[r]);
      for (let k = 1; k < dd.length; k++) dd = dd.slice(1).map((v, i) => (v - dd[i]) / (ts[i + k] - ts[i]));
      const lte = Math.abs(dd[0]) * h * h * (order === 2 ? h / 2 : 1);
      const tol = opt.reltol * Math.max(Math.abs(x[r]), Math.abs(pts[pts.length - 2].x[r])) + (r < ckt.nNodes ? opt.vntol : opt.abstol) * 10;
      worst = Math.max(worst, lte / tol);
    }
    return worst;
  }
  function tran(ckt, an, deck, sampleLimit = LIMITS.samples) {
    const opt = ckt.opt, {tstop, tstep} = an, tstart = an.tstart || 0;
    if (!(tstop > 0) || !(tstep > 0) || tstart >= tstop) fail(".tran needs 0 < tstep and tstart < tstop.");
    const tmax = Math.min(an.tmax > 0 ? an.tmax : Infinity, tstep, (tstop - tstart) / 50 || tstep), hmin = tstop * 1e-12;
    const method = /^(be|euler|gear)/i.test(String(an.method || opt.method || "trap")) ? "be" : "trap", uic = !!an.uic;
    let x;
    if (uic) { x = new Float64Array(ckt.n); for (const [r, v] of icForce(ckt, deck.ic)) x[r] = v; }
    else x = operatingPoint(ckt, null, {force: icForce(ckt, deck.ic)});
    for (const d of ckt.devices) if (d.init) d.init(x, uic);
    const bps = new Set([tstop]);
    for (const d of ckt.devices) if (d.spec?.wave) for (const t of breakpoints(d.spec.wave, tstop, tstep)) bps.add(t);
    const bpList = [...bps].sort((a, b) => a - b), sig = signals(ckt), times = [];
    const nextDynamicBp = curT => {
      let best = Infinity;
      for (const d of ckt.dynamicDevices || []) {
        const bt = d.nextBreakpoint(curT, tstop);
        if (bt > curT + hmin && bt < best) best = bt;
      }
      return best;
    };
    const record = (t, xv) => { if (t >= tstart - hmin) { times.push(t); push(sig, xv); } };
    record(0, x);
    ckt.stateRows = [...Array(ckt.nNodes).keys(), ...ckt.devices.filter(d => d.letter === "L").map(d => d.row)];
    const firstBp = Math.min(bpList[0] || tstop, nextDynamicBp(0));
    let t = 0, h = Math.min(tmax, firstBp / 10), afterBp = true, hist = [{t: 0, x}], bi = 0, rejected = 0, steps = 0, swBisect = 0;
    const hSwitchMin = Math.max(hmin * 100, tstep * 1e-3);
    const ctxBase = {mode: "tran", gmin: opt.gmin, gdiag: opt.gmin, srcScale: 1, step: tstep, stop: tstop};
    while (t < tstop - hmin) {
      while (bi < bpList.length && bpList[bi] <= t + hmin) bi++;
      const dynBp = nextDynamicBp(t);
      const nextBp = Math.min(bpList[bi] ?? tstop, dynBp);
      let hit = false;
      if (t + h >= nextBp - hmin) { h = nextBp - t; hit = true; }
      else if (t + 2 * h > nextBp) h = (nextBp - t) / 2;
      const m = method === "be" || afterBp || hist.length < 2 ? "be" : "trap";
      const ctx = {...ctxBase, t: t + h, h, method: m}, xn = newton(ckt, x, ctx, opt.itl4);
      if (!xn) { rejected++; h /= 8; if (h < hmin) fail("Transient analysis failed at t = " + eng(t, "s") + ": the time step became too small."); continue; }
      // Switch threshold crossing detection: refine step to exact crossing if a switch flipped across a coarse step.
      if (ckt.switches?.length && !hit && h > hSwitchMin && swBisect < 4) {
        let frac = 1;
        for (const swDev of ckt.switches) {
          const c0 = swDev.ctrlVal(x) - swDev.sw.th, c1 = swDev.ctrlVal(xn) - swDev.sw.th;
          if ((c0 < -swDev.sw.span && c1 > swDev.sw.span) || (c0 > swDev.sw.span && c1 < -swDev.sw.span)) {
            const f = Math.abs(c0) / (Math.abs(c0) + Math.abs(c1));
            if (f > 0.05 && f < 0.95 && f < frac) frac = f;
          }
        }
        if (frac < 1) { rejected++; swBisect++; h = Math.max(hSwitchMin, h * frac); continue; }
      }
      swBisect = 0;
      const order = m === "trap" ? 2 : 1, ratio = afterBp ? 0 : lteRatio(ckt, hist, t + h, xn, order);
      if (ratio > 1 && h > hmin * 10) { rejected++; h *= Math.max(0.2, 0.9 * Math.pow(ratio, -1 / (order + 1))); continue; }
      for (const d of ckt.devices) if (d.accept) d.accept(xn, ctx);
      t = hit ? nextBp : t + h; x = xn; steps++;
      record(t, x);
      if (times.length > 500000) fail("Transient analysis would store more than 500 000 points; raise the step.");
      if (times.length * sig.length > sampleLimit) fail("Transient analysis would store more than " + sampleLimit.toLocaleString("en") + " samples; raise the step or simulate a smaller circuit.");
      if (hit) {
        afterBp = true; hist = [{t, x}];
        while (bi < bpList.length && bpList[bi] <= t + hmin) bi++;
        const nextAfter = Math.min(bpList[bi] ?? tstop, nextDynamicBp(t));
        const gap = nextAfter - t;
        h = Math.min(h, tmax, gap > 0 ? gap / 10 : tmax);
        continue;
      }
      hist.push({t, x}); if (hist.length > 4) hist.shift();
      afterBp = false;
      h = Math.min(tmax, h * Math.max(ratio > 0 ? Math.min(2, 0.9 * Math.pow(ratio, -1 / (order + 1))) : 2, 0.5));
    }
    return {type: "tran", xName: "time", x: times, signals: sig, stats: {steps, rejected}};
  }

  // .four <freq> <sig1> ... over the final period [tstop - 1/freq, tstop] of a .tran run.
  function fourier(res, spec, nharm = 9) {
    if (res.type !== "tran" || !res.x?.length) return [];
    const freq = spec.freq;
    if (!(freq > 0)) return (spec.signals || []).map(sigName => ({freq, signal: sigName, error: ".four frequency must be positive."}));
    const period = 1 / freq, tStart = res.x[res.x.length - 1] - period;
    const N = Math.max(256, Math.min(4096, Math.pow(2, Math.ceil(Math.log2(Math.max(256, nharm * 64))))));
    return spec.signals.map(sigName => {
      const s = signal(res, sigName);
      if (!s) return {freq, signal: sigName, error: "Signal " + sigName + " not found."};
      const samples = Float64Array.from({length: N}, (_, m) => at(res.x, s.re, tStart + (m / N) * period));
      let dcSum = 0; for (let m = 0; m < N; m++) dcSum += samples[m];
      const harmonics = [];
      for (let k = 1; k <= nharm; k++) {
        let a = 0, b = 0; const w = 2 * Math.PI * k / N;
        for (let m = 0; m < N; m++) { a += samples[m] * Math.cos(w * m); b += samples[m] * Math.sin(w * m); }
        a *= 2 / N; b *= 2 / N;
        harmonics.push({n: k, freq: k * freq, mag: Math.hypot(a, b), phase: Math.atan2(a, b) * 180 / Math.PI, normMag: 0, normPhase: 0});
      }
      const f1 = harmonics[0] || {mag: 0, phase: 0}; let harmSq = 0;
      for (const h of harmonics) {
        h.normMag = f1.mag > 1e-30 ? h.mag / f1.mag : 0;
        let np = ((h.phase - h.n * f1.phase + 180) % 360 + 360) % 360 - 180;
        if (np === -180) np = 180;
        h.normPhase = np;
        if (h.n >= 2) harmSq += h.mag * h.mag;
      }
      return {freq, signal: sigName, dc: dcSum / N, thd: f1.mag > 1e-30 ? (Math.sqrt(harmSq) / f1.mag) * 100 : 0, harmonics};
    });
  }

  function evalWaveform(exprText, res, params, funcs) {
    const WRAPS = {db, mag, ph: phase, phase, re: s => s.re, im: s => s.im || s.re.map(() => 0)};
    let src = EX().unquote(exprText), wrap = null;
    const wm = /^(db|mag|ph|phase|re|im)\s*\(/i.exec(src);
    if (wm && src.endsWith(")")) {
      let d = 0, i = wm[0].length - 1;
      for (; i < src.length; i++) { d += (src[i] === "(") - (src[i] === ")"); if (d === 0) break; }
      if (i === src.length - 1) { wrap = wm[1].toLowerCase(); src = src.slice(wm[0].length, -1).trim(); }
    }
    const direct = signal(res, src) || (res.signals || []).find(g => g.name.toLowerCase() === src.toLowerCase());
    if (direct) return wrap ? WRAPS[wrap](direct) : res.type === "ac" ? mag(direct) : direct.re;
    const extraSigs = new Map(); let extraIdx = 0;
    src = src.replace(/\b(db|mag|ph|phase|re|im)\s*\(\s*([vi]\(\s*[^)]+\s*\))\s*\)/gi, (_, w, ref) => {
      const s = signal(res, ref) || fail("Signal " + ref + " not found in .meas.");
      const key = "__meas_w" + (extraIdx++);
      extraSigs.set(key, WRAPS[w.toLowerCase()](s));
      return "v(" + key + ")";
    });
    const parsed = EX().parse(src, {funcs}), fn = EX().compile(parsed, params || {}, {funcs});
    const varSigs = parsed.vars.map(v => {
      if (v.t === "v" && extraSigs.has(v.node)) return extraSigs.get(v.node);
      const ref = v.t === "v" ? "v(" + v.node + ")" : "i(" + v.name + ")", s = signal(res, ref) || fail("Signal " + ref + " not found in .meas.");
      return res.type === "ac" ? mag(s) : s.re;
    });
    const n = res.x.length, out = new Array(n), xv = new Array(varSigs.length);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < varSigs.length; k++) xv[k] = varSigs[k][i];
      out[i] = fn(xv, {time: res.type === "tran" ? res.x[i] : 0, temp: res.temp ?? 27}).v;
    }
    return wrap ? WRAPS[wrap]({re: out}) : out;
  }

  function findCrossing(xs, ys, target, mode = "cross", count = 1, td = -Infinity) {
    let hits = 0, lastX = null;
    const isLast = String(count).toLowerCase() === "last", want = isLast ? Infinity : Math.max(1, Number(count) || 1);
    for (let i = 1; i < xs.length; i++) {
      if (xs[i] < td) continue;
      const y0 = ys[i - 1] - target, y1 = ys[i] - target, rising = y0 < 0 && y1 >= 0, falling = y0 > 0 && y1 <= 0;
      if (!(mode === "rise" ? rising : mode === "fall" ? falling : (rising || falling || (y0 !== 0 && y1 === 0)))) continue;
      const xCross = xs[i - 1] + (y1 === y0 ? 0 : -y0 / (y1 - y0)) * (xs[i] - xs[i - 1]);
      if (xCross < td) continue;
      lastX = xCross;
      if (!isLast && ++hits === want) return xCross;
    }
    return isLast ? lastX : null;
  }

  function evaluateMeasures(res, deck, params) {
    const list = deck.measures || [];
    if (!list.length) return [];
    const results = [], envParams = {...(params || {})};
    if (res.type === "noise") { envParams.onoise_total = res.onoise_total; envParams.inoise_total = res.inoise_total; }
    const ev = (expr, r = res) => evalWaveform(expr, r, envParams, deck.funcs);
    const readVal = tok => { const n0 = num(tok); return Number.isFinite(n0) ? n0 : EX().evalParam(tok, envParams, {funcs: deck.funcs, temp: res.temp ?? 27}); };
    const edgeOpts = rest => {
      const tdM = /\btd\s*=\s*(\S+)/i.exec(rest), em = /\b(rise|fall|cross)\s*=\s*(\S+)/i.exec(rest);
      return [em ? em[1].toLowerCase() : "cross", em ? em[2] : 1, tdM ? readVal(tdM[1]) : -Infinity];
    };
    for (const m of list) {
      if (m.analysis && m.analysis !== res.type) continue;
      try {
        const spec = m.spec;
        let val, match;
        if ((match = /^param\s*=\s*(.+)$/i.exec(spec))) {
          val = EX().evalParam(match[1], envParams, {funcs: deck.funcs, temp: res.temp ?? 27});
        } else if (res.type === "op") {
          const fakeRes = {type: "op", temp: res.temp, x: [0], signals: [...Object.entries(res.nodes || {}).map(([k, v]) => ({name: "v(" + k + ")", kind: "v", re: [v]})), ...Object.entries(res.currents || {}).map(([k, v]) => ({name: "i(" + k + ")", kind: "i", re: [v]}))]};
          val = ev(/^(?:find\s+)?(.+?)(?:\s+at\s*=\s*\S+)?$/i.exec(spec)[1].trim(), fakeRes)[0];
        } else if ((match = /^trig\s+(\S+)\s+(.+?)\s+targ\s+(\S+)\s+(.+)$/i.exec(spec))) {
          const edge = (exprStr, rest) => { const vm = /\bval\s*=\s*(\S+)/i.exec(rest); return findCrossing(res.x, ev(exprStr), vm ? readVal(vm[1]) : 0, ...edgeOpts(rest)); };
          const x1 = edge(match[1], match[2]), x2 = edge(match[3], match[4]);
          if (x1 == null || x2 == null) throw Error("Trigger or target condition was not met.");
          val = x2 - x1;
        } else if ((match = /^find\s+(.+?)\s+at\s*=\s*(\S+)$/i.exec(spec))) {
          val = at(res.x, ev(match[1]), readVal(match[2]));
        } else if ((match = /^(?:find\s+(.+?)\s+)?when\s+([^\s=]+)\s*=\s*(\S+)(.*)$/i.exec(spec))) {
          const lhsY = ev(match[2]);
          let rhsVal = NaN, rhsY = null;
          try { rhsVal = readVal(match[3]); } catch { rhsY = ev(match[3]); }
          const xCross = findCrossing(res.x, rhsY ? lhsY.map((v, i) => v - rhsY[i]) : lhsY, rhsY ? 0 : rhsVal, ...edgeOpts(match[4] || ""));
          if (xCross == null) throw Error("WHEN condition was not met.");
          val = match[1] ? at(res.x, ev(match[1]), xCross) : xCross;
        } else if ((match = /^(max|min|pp|avg|rms|integ)\s+(.+?)(?:\s+from\s*=\s*(\S+))?(?:\s+to\s*=\s*(\S+))?$/i.exec(spec))) {
          const opName = match[1].toLowerCase(), ys = ev(match[2]);
          const x0 = match[3] ? readVal(match[3]) : res.x[0], x1 = match[4] ? readVal(match[4]) : res.x[res.x.length - 1];
          const lo = Math.min(x0, x1), hi = Math.max(x0, x1), sx = [], sy = [];
          for (let i = 0; i < res.x.length; i++) if (res.x[i] >= lo - 1e-18 && res.x[i] <= hi + 1e-18) { sx.push(res.x[i]); sy.push(ys[i]); }
          if (!sx.length) throw Error("No samples inside [FROM, TO].");
          if (opName === "max" || opName === "min" || opName === "pp") {
            let mn = sy[0], mx = sy[0];
            for (const y of sy) { if (y < mn) mn = y; if (y > mx) mx = y; }
            val = opName === "max" ? mx : opName === "min" ? mn : mx - mn;
          } else {
            let area = 0, areaSq = 0;
            for (let i = 1; i < sx.length; i++) { const dx = Math.abs(sx[i] - sx[i - 1]); area += 0.5 * (sy[i] + sy[i - 1]) * dx; areaSq += 0.5 * (sy[i] * sy[i] + sy[i - 1] * sy[i - 1]) * dx; }
            const span = Math.abs(sx[sx.length - 1] - sx[0]);
            val = opName === "integ" ? area : opName === "avg" ? (span > 0 ? area / span : sy[0]) : (span > 0 ? Math.sqrt(Math.max(0, areaSq / span)) : Math.abs(sy[0]));
          }
        } else throw Error("Unsupported .meas syntax: " + spec.slice(0, 60));
        envParams[m.name.toLowerCase()] = val;
        results.push({name: m.name, analysis: res.type, value: val, ok: Number.isFinite(val)});
      } catch (e) {
        results.push({name: m.name, analysis: res.type, value: NaN, ok: false, error: e.message});
      }
    }
    return results;
  }

  function expandStep(step) {
    if (step.sweep === "list") return step.values.slice(0, LIMITS.steps);
    const {start, stop, sweep} = step, inc = Math.abs(step.step);
    if (!(inc > 0)) fail(".step needs a positive increment.");
    if (sweep === "lin") {
      const dir = stop >= start ? 1 : -1, count = Math.floor(Math.abs(stop - start) / inc + 1e-9) + 1;
      if (count > LIMITS.steps) fail(".step exceeds the " + LIMITS.steps + "-step limit.");
      return Array.from({length: count}, (_, i) => start + dir * i * inc);
    }
    if (!(start > 0) || !(stop >= start)) fail(".step " + sweep + " needs 0 < start <= stop.");
    return logGrid(sweep, inc, start, stop, LIMITS.steps, ".step");
  }

  function statsOf(values, bins = 10) {
    const clean = values.filter(Number.isFinite).sort((a, b) => a - b), n = clean.length;
    if (!n) return {count: 0, min: NaN, max: NaN, mean: NaN, std: NaN, median: NaN, p5: NaN, p95: NaN, values: [], histogram: []};
    const mean = clean.reduce((s, v) => s + v, 0) / n, variance = clean.reduce((s, v) => s + (v - mean) ** 2, 0) / n;
    const pct = p => clean[Math.min(n - 1, Math.max(0, Math.floor(p * (n - 1))))];
    const min = clean[0], max = clean[n - 1], span = max - min, nb = span > 0 ? Math.min(bins, Math.max(4, Math.ceil(Math.sqrt(n)))) : 1;
    const hist = Array.from({length: nb}, (_, i) => ({lo: min + (span * i) / nb, hi: min + (span * (i + 1)) / nb, count: 0}));
    for (const v of clean) hist[span > 0 ? Math.min(nb - 1, Math.floor(((v - min) / span) * nb)) : 0].count++;
    return {count: n, min, max, mean, std: Math.sqrt(variance), median: pct(0.5), p5: pct(0.05), p95: pct(0.95), values: clean, histogram: hist};
  }

  function simulateSingle(deck, an, options) {
    const started = Date.now(), ckt = build(deck, options), o = deck.options;
    ckt.opt = {reltol: num(o.reltol ?? 1e-3), abstol: num(o.abstol ?? 1e-12), vntol: num(o.vntol ?? 1e-6), gmin: num(o.gmin ?? 1e-12),
      itl1: num(o.itl1 ?? 150), itl4: num(o.itl4 ?? 40), method: o.method, ...options.tolerances};
    for (const [name, val] of Object.entries(options.sourceOverrides || {})) {
      const src = ckt.byName.get(name.toLowerCase());
      if (src && (src.letter === "V" || src.letter === "I")) src.override = val;
    }
    ckt.iterations = 0;
    const lim = Math.min(LIMITS.samples, options.maxSamples || LIMITS.samples);
    const runners = {op: () => op(ckt, deck), dc: () => dc(ckt, an, lim), ac: () => ac(ckt, an, lim), tran: () => tran(ckt, an, deck, lim), noise: () => noise(ckt, an)};
    const res = (runners[an.type] || (() => fail("Unknown analysis " + an.type + ".")))();
    res.analysis = an; res.title = deck.title; res.warnings = ckt.warnings; res.temp = ckt.temp;
    const fourSpecs = [...(deck.fours || []), ...(an.four ? [an.four] : []), ...(options.four ? (Array.isArray(options.four) ? options.four : [options.four]) : [])];
    if (res.type === "tran" && fourSpecs.length) res.fourier = fourSpecs.flatMap(spec => fourier(res, spec));
    const measList = evaluateMeasures(res, deck, ckt.params);
    if (measList.length) res.measures = measList;
    res.stats = {...(res.stats || {}), unknowns: ckt.n, iterations: ckt.iterations, ms: Date.now() - started};
    return res;
  }

  // ------------------------------------------------------------------ entry points
  function simulate(input, analysis, options = {}) {
    const started = Date.now(), deck = typeof input === "string" ? parse(input) : input, an = analysis || deck.analyses[0] || {type: "op"};
    const runBatch = (label, count, runOne) => {
      const items = []; let total = 0;
      for (let i = 0; i < count; i++) {
        const remaining = LIMITS.samples - total;
        if (remaining <= 0) fail(label + " exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce runs or points.");
        const {r, entry} = runOne(i, remaining);
        total += (r.x?.length || 1) * (r.signals?.length || 1) * (r.type === "ac" ? 2 : 1);
        if (total > LIMITS.samples) fail(label + " exceeded the " + LIMITS.samples.toLocaleString("en") + " cumulative sample limit; reduce runs or points.");
        items.push(entry);
      }
      return items;
    };
    const mc = options.monteCarlo || an.monteCarlo || null;
    if (mc && (mc.runs > 0 || mc.mode === "worstcase")) {
      const dist = mc.distribution || mc.mode || "gaussian", seed = Number.isFinite(mc.seed) ? mc.seed : 1;
      const runs = Math.max(dist === "worstcase" ? 4 : 1, Math.min(LIMITS.steps, Math.round(mc.runs || (dist === "worstcase" ? 8 : 20))));
      const rng = EX().makeRng(seed);
      const samples = runBatch("Monte Carlo", runs, (i, maxSamples) => {
        let bit = 0;
        const nextSign = dist === "worstcase" ? () => ((bit++ < 20 ? ((i >> (bit - 1)) & 1) : rng.next() >= 0.5) ? 1 : -1) : null;
        const r = simulateSingle(deck, an, {...options, monteCarlo: null, rng, mcMode: dist, wcSign: i % 2 === 0 ? -1 : 1, nextSign, maxSamples});
        return {r, entry: {run: i + 1, result: r, measures: r.measures || []}};
      });
      const measByName = {};
      for (const s of samples) for (const m of s.measures) (measByName[m.name] ||= []).push(m.value);
      return {
        ...samples[0].result,
        monteCarlo: {runs, seed, distribution: dist, samples, measures: Object.fromEntries(Object.entries(measByName).map(([k, v]) => [k, statsOf(v)]))},
        steps: samples.map(s => ({label: "MC #" + s.run, params: {run: s.run}, temp: s.result.temp, result: s.result, measures: s.measures})),
        stepped: true, stats: {...samples[0].result.stats, runs, ms: Date.now() - started}
      };
    }
    const stepDefs = [...(deck.steps || []), ...(options.steps || [])];
    if (!stepDefs.some(s => s.kind === "temp") && deck.temps?.length > 1) stepDefs.push({kind: "temp", target: "temp", sweep: "list", values: deck.temps});
    if (!stepDefs.length) return simulateSingle(deck, an, options);
    if (stepDefs.length > 2) fail("At most 2 nested .step sweeps are supported.");
    const grids = stepDefs.map(s => ({def: s, values: expandStep(s)}));
    const totalRuns = grids.reduce((acc, g) => acc * g.values.length, 1);
    if (totalRuns > LIMITS.steps) fail("Nested .step sweeps total " + totalRuns + " runs (limit " + LIMITS.steps + ").");
    const combos = grids.reduce((acc, {def, values}) => acc.flatMap(c => values.map(value => [...c, {def, value}])), [[]]);
    const STOCH = /\b(?:mc|wc|gauss|flat|unif|aunif|agauss)\s*\(/i;
    const scanStoch = list => (list || []).some(el => (el.tokens || []).some(t => STOCH.test(String(t))) || (el.parsed?.text && STOCH.test(el.parsed.text)));
    const usesStoch = Object.values(deck.params || {}).some(v => STOCH.test(String(v))) || Object.values(deck.funcs || {}).some(f => STOCH.test(f.body))
      || scanStoch(deck.elements) || Object.values(deck.subckts || {}).some(s => scanStoch(s.elements) || Object.values(s.defaults || {}).some(v => STOCH.test(String(v))));
    const rng = options.rng || (usesStoch ? EX().makeRng(options.seed || 1) : null);
    const stepResults = runBatch(".step", combos.length, (i, maxSamples) => {
      const paramOverrides = {...(options.paramOverrides || {})}, sourceOverrides = {...(options.sourceOverrides || {})};
      let temp = options.temp;
      const labelParts = [], paramsUsed = {};
      for (const {def, value} of combos[i]) {
        if (def.kind === "param") { paramOverrides[def.target] = value; paramsUsed[def.target] = value; labelParts.push(def.target + "=" + eng(value)); }
        else if (def.kind === "temp") { temp = value; paramsUsed.temp = value; labelParts.push("T=" + value + "°C"); }
        else { sourceOverrides[def.target] = value; paramsUsed[def.target] = value; labelParts.push(def.target + "=" + eng(value)); }
      }
      const r = simulateSingle(deck, an, {...options, paramOverrides, sourceOverrides, temp, rng, mcMode: rng ? (options.mcMode || "gaussian") : "nominal", maxSamples});
      return {r, entry: {label: labelParts.join(", "), params: paramsUsed, temp: r.temp, result: r, measures: r.measures || []}};
    });
    return {
      ...stepResults[0].result, steps: stepResults, stepped: true, stepParams: stepDefs.map(s => ({kind: s.kind, target: s.target})),
      stats: {...stepResults[0].result.stats, runs: stepResults.length, ms: Date.now() - started}
    };
  }

  function signal(result, name) {
    let s = String(name).trim().toLowerCase();
    const diff = /^v\(\s*([^,\s)]+)\s*,\s*([^)\s]+)\s*\)$/.exec(s);
    if (diff) {
      const a = signal(result, "v(" + diff[1] + ")"), b = isGnd(diff[2]) ? null : signal(result, "v(" + diff[2] + ")");
      if (!a || (!isGnd(diff[2]) && !b)) return null;
      return {name: s, kind: "v", re: a.re.map((v, i) => v - (b ? b.re[i] : 0)), im: a.im?.map((v, i) => v - (b ? b.im[i] : 0))};
    }
    if (!/^[vi]\(/.test(s)) s = "v(" + s + ")";
    if (/^v\((0|gnd!?)\)$/.test(s)) return {name: s, kind: "v", re: result.x.map(() => 0), im: result.type === "ac" ? result.x.map(() => 0) : undefined};
    return (result.signals || []).find(g => g.name.toLowerCase() === s) || null;
  }
  const mag = s => s.re.map((r, i) => Math.hypot(r, s.im ? s.im[i] : 0));
  const db = s => mag(s).map(m => 20 * Math.log10(m || 1e-300));
  function phase(s) {
    const out = []; let off = 0, prev = null;
    s.re.forEach((r, i) => {
      let p = Math.atan2(s.im ? s.im[i] : 0, r) * 180 / Math.PI + off;
      if (prev != null) { while (p - prev > 180) { p -= 360; off -= 360; } while (p - prev < -180) { p += 360; off += 360; } }
      out.push(p); prev = p;
    });
    return out;
  }
  function at(xs, ys, x) {
    const n = xs.length; if (!n) return NaN;
    const up = xs[n - 1] >= xs[0];
    if (up ? x <= xs[0] : x >= xs[0]) return ys[0];
    if (up ? x >= xs[n - 1] : x <= xs[n - 1]) return ys[n - 1];
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((xs[mid] <= x) === up) lo = mid; else hi = mid; }
    return ys[lo] + (ys[hi] - ys[lo]) * ((x - xs[lo]) / ((xs[hi] - xs[lo]) || 1));
  }

  function integratePower(result, circuit, opts) {
    const P = typeof require === "function" ? require("./power.js") : globalThis.WaffleSpicePower;
    if (!P?.integratePower) fail("power.js is not loaded.");
    return P.integratePower(result, circuit, opts);
  }

  const api = {version: "1.1.0", VT, num, eng, parse, simulate, integratePower, signal, mag, db, phase, at, solveReal, solveComplex, fourier, evaluateMeasures, expandStep, statsOf};
  if (typeof module === "object" && module && module.exports) module.exports = api;
  if (typeof globalThis === "object" && globalThis) globalThis.WaffleSpice = api;
})();
