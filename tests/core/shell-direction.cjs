"use strict";
// Shell direction & WaffleKernelHost port checks:
// 1. app/shell/ may not gain uses of app/packages/ (globals or paths). Today's uses are counted per
//    file and target in shell-direction-baseline.json, which may only shrink (tests/support/ratchet.cjs).
//    Generated shell/commands-keymap/command-catalog.js is left out until Step 1 moves it, so the count
//    never depends on whether scripts/butter-catalog.py has been run.
// 2. Globals defined in both app/shell/ and app/packages/ must match REDEFINED below (no new stand-ins).
// 3. WaffleKernelHost port checks over all non-generated app/ scripts (and index.html inline scripts):
//    - Every port asked for via get(), when() or version() must have at least one provide() provider in app/.
//    - Every port that app/packages/ provides and app/shell/ asks for must be listed in SHELL_PORTS
//      with its providing owner file (with no extra package providers), and SHELL_PORTS may only shrink.
//    - Non-literal port names, dynamic bracket access, and indirect non-call references to port method
//      bindings fail so nothing hides.
// 4. App-root scripts' references to app/packages/ are printed in the summary (not ratcheted).
const assert = require("node:assert/strict");
const path = require("node:path");
const {appScripts, scan, INLINE} = require("../support/app-scripts.cjs");
const {LAYERS, layerOf, defines, homesOf, upward, tokensOf} = require("../support/layer-scan.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const SHELL = LAYERS.indexOf("shell"), PACKAGES = LAYERS.indexOf("packages");
const ENFORCED = ["shell"];
const COMMAND_CATALOG = "shell/commands-keymap/command-catalog.js";
const WORKER_SOURCE = /(?:^|\/)(?:[\w-]+-)?worker-source\.js$/;
const KERNEL_HOST_FILE = "kernel/trace/kernel-host.js";
const PORT_METHODS = new Set(["provide", "get", "when", "version"]);
const BEFORE_EXPR = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

// Globals that app/shell and app/packages both define, with the reason. May only shrink.
const REDEFINED = {};

// Ports that app/packages/ provides and app/shell/ asks for (port -> owner file in app/packages/).
// May only shrink: remove an entry once app/shell/ stops asking for it or the owner moves down.
const SHELL_PORTS = {
  importSidecars: "packages/translator-worker/import-sidecars.js",
  prefs: "packages/drc/drc-worker.js", // only for the DRC worker; shell/prefs-theme-i18n/{theme,prefs}.js provide "prefs" in the page
  translatorProvenance: "packages/translator-worker/translator-provenance.js",
};

// Extract convenience getters/helpers exported by app/kernel/trace/kernel-host.js that read
// ports via get()/when()/version() internally (methodName -> sorted port list, null if non-literal).
function hostConveniencePorts(tok) {
  const n = tok.length;
  const P = (k, v) => tok[k]?.t === "p" && tok[k].v === v;
  const I = (k, v) => tok[k]?.t === "id" && (v == null || tok[k].v === v);
  const match = new Int32Array(n).fill(-1), open = [];
  for (let k = 0; k < n; k++) {
    if (tok[k].t !== "p") continue;
    const v = tok[k].v;
    if (v === "(" || v === "[" || v === "{") open.push(k);
    else if (v === ")" || v === "]" || v === "}") { const o = open.pop(); if (o != null) { match[o] = k; match[k] = o; } }
  }
  const notMember = k => !(P(k - 1, ".") || P(k - 1, "?."));
  const ENDS_STMT = t => t.t === "str" || t.t === "num" || t.t === "re" || t.t === "tmpl" ||
    t.t === "id" && !BEFORE_EXPR.has(t.v) || t.t === "p" && (t.v === ")" || t.v === "]" || t.v === "}");
  const CONTINUES_LINE = t => t.t === "tmpl" || t.t === "id" && (t.v === "in" || t.v === "instanceof") ||
    t.t === "p" && !["{", "!", "~", "++", "--", "@", "#"].includes(t.v);
  function exprEnd(start, limit = n - 1) {
    for (let j = start; j <= limit; j++) {
      const t = tok[j];
      if (j > start && t.line > tok[j - 1].line && ENDS_STMT(tok[j - 1]) && !CONTINUES_LINE(t)) return j - 1;
      if (t.t !== "p") continue;
      if ((t.v === "(" || t.v === "[" || t.v === "{") && match[j] > j) { j = match[j]; continue; }
      if (t.v === ")" || t.v === "]" || t.v === "}" || t.v === "," || t.v === ";") return j - 1;
    }
    return limit;
  }
  const READ_METHODS = new Set(["get", "when", "version"]);
  const scanBody = (from, to) => {
    const ports = new Set(), calls = new Set();
    for (let j = from; j <= to; j++) {
      if (!I(j) || !notMember(j) || I(j - 1, "function")) continue;
      const o = P(j + 1, "?.") ? j + 2 : j + 1;
      if (!P(o, "(") || match[o] <= o) continue;
      const name = tok[j].v;
      if (READ_METHODS.has(name)) {
        let argEnd = match[o] - 1;
        for (let a = o + 1; a < match[o]; a++) {
          if ((P(a, "(") || P(a, "[") || P(a, "{")) && match[a] > a) { a = match[a]; continue; }
          if (P(a, ",")) { argEnd = a - 1; break; }
        }
        ports.add(o + 1 === argEnd && tok[o + 1]?.t === "str" ? tok[o + 1].v : null);
      } else if (!PORT_METHODS.has(name)) {
        calls.add(name);
      }
    }
    return {ports, calls};
  };
  const defs = new Map();
  const recordDef = (name, from, to) => {
    if (PORT_METHODS.has(name)) return;
    const found = scanBody(from, to), prev = defs.get(name);
    if (!prev) defs.set(name, found);
    else { for (const p of found.ports) prev.ports.add(p); for (const c of found.calls) prev.calls.add(c); }
  };
  for (let k = 0; k < n; k++) {
    if (I(k, "function") && I(k + 1) && P(k + 2, "(") && match[k + 2] > k + 2) {
      const b = match[k + 2] + 1;
      if (P(b, "{") && match[b] > b) recordDef(tok[k + 1].v, b + 1, match[b] - 1);
    } else if (P(k, "=>")) {
      const openP = P(k - 1, ")") && match[k - 1] >= 0 ? match[k - 1] : I(k - 1) ? k - 1 : -1;
      if (openP >= 2 && P(openP - 1, "=") && I(openP - 2) && notMember(openP - 2)) {
        const isBlock = P(k + 1, "{") && match[k + 1] > k + 1;
        recordDef(tok[openP - 2].v, isBlock ? k + 2 : k + 1, isBlock ? match[k + 1] - 1 : exprEnd(k + 1));
      }
    }
  }
  let freezeObj = -1;
  for (let k = 0; k < n; k++) {
    if (I(k, "Object") && P(k + 1, ".") && I(k + 2, "freeze") && P(k + 3, "(") && P(k + 4, "{") && match[k + 4] > k + 4) freezeObj = k + 4;
  }
  const exported = new Map();
  if (freezeObj >= 0) {
    for (let j = freezeObj + 1; j < match[freezeObj]; j++) {
      if ((P(j, "(") || P(j, "[") || P(j, "{")) && match[j] > j) { j = match[j]; continue; }
      if (!I(j) || !(P(j - 1, "{") || P(j - 1, ","))) continue;
      const key = tok[j].v;
      if (P(j + 1, ",") || P(j + 1, "}")) exported.set(key, key);
      else if (P(j + 1, "(") && match[j + 1] > j + 1 && P(match[j + 1] + 1, "{")) {
        const b = match[j + 1] + 1;
        recordDef(key, b + 1, match[b] - 1); exported.set(key, key);
      } else if (P(j + 1, ":")) {
        const vEnd = exprEnd(j + 2, match[freezeObj] - 1);
        if (j + 2 === vEnd && I(j + 2)) exported.set(key, tok[j + 2].v);
        else { recordDef(key, j + 2, vEnd); exported.set(key, key); }
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const info of defs.values()) {
      for (const callee of info.calls) {
        const target = defs.get(callee);
        if (!target) continue;
        for (const p of target.ports) if (!info.ports.has(p)) { info.ports.add(p); changed = true; }
      }
    }
  }
  const out = new Map();
  const names = exported.size ? [...exported.entries()] : [...defs.keys()].map(k => [k, k]);
  for (const [exp, target] of names) {
    if (PORT_METHODS.has(exp)) continue;
    const ports = defs.get(target)?.ports;
    if (ports?.size) out.set(exp, [...ports].sort((a, b) => a === null ? 1 : b === null ? -1 : a < b ? -1 : 1));
  }
  return out;
}

// Extract all WaffleKernelHost.{provide,get,when,version} calls (and convenience getters extracted
// from kernel-host.js) in one token stream, following local aliases (including guarded, ternary,
// parenthesized and destructured), getter helpers, copied and destructured methods, bracket accesses,
// .call/.apply/.bind, optional chaining, and single-parameter wrappers (including multi-method wrappers).
function hostPortCalls(tok, conveniencePorts = new Map()) {
  const n = tok.length;
  const P = (k, v) => tok[k]?.t === "p" && tok[k].v === v;
  const I = (k, v) => tok[k]?.t === "id" && (v == null || tok[k].v === v);
  const isTracked = name => PORT_METHODS.has(name) || conveniencePorts.has(name);
  const match = new Int32Array(n).fill(-1), open = [];
  for (let k = 0; k < n; k++) {
    if (tok[k].t !== "p") continue;
    const v = tok[k].v;
    if (v === "(" || v === "[" || v === "{") open.push(k);
    else if (v === ")" || v === "]" || v === "}") { const o = open.pop(); if (o != null) { match[o] = k; match[k] = o; } }
  }
  const hostVars = new Set(["WaffleKernelHost"]), hostGetters = new Set();
  const methodVars = new Map(); // localName -> Set<method>
  const declTokens = new Set(), copiedRefs = new Set(), forwarded = new Set();
  const addMethodVar = (name, method) => {
    let set = methodVars.get(name);
    if (!set) methodVars.set(name, set = new Set());
    if (set.has(method)) return false;
    set.add(method);
    return true;
  };
  const notMember = k => !(P(k - 1, ".") || P(k - 1, "?."));
  const chainStart = k => { while ((P(k - 1, ".") || P(k - 1, "?.")) && I(k - 2)) k -= 2; return k; };
  const isHostRefAt = k => I(k) && hostVars.has(tok[k].v) && (tok[k].v === "WaffleKernelHost" || notMember(k));
  const isHostGetterCallEnd = k => {
    if (!P(k, ")") || match[k] < 0) return false;
    const o = match[k], callee = P(o - 1, "?.") ? o - 2 : o - 1;
    return I(callee) && hostGetters.has(tok[callee].v) && notMember(callee);
  };
  const isHostParenEnd = k => {
    if (!P(k, ")") || match[k] < 0 || isHostGetterCallEnd(k)) return false;
    const o = match[k];
    if (I(o - 1) && !BEFORE_EXPR.has(tok[o - 1].v) || P(o - 1, ")") || P(o - 1, "]") || P(o - 1, "?.")) return false;
    return isHostValueRange(o + 1, k - 1);
  };
  const isHostExprEnd = k => isHostRefAt(k) || isHostGetterCallEnd(k) || isHostParenEnd(k);
  const exprStart = k => {
    if (isHostGetterCallEnd(k)) { const o = match[k]; return P(o - 1, "?.") ? o - 2 : o - 1; }
    if (isHostParenEnd(k)) return match[k];
    return chainStart(k);
  };
  const ENDS_STMT = t => t.t === "str" || t.t === "num" || t.t === "re" || t.t === "tmpl" ||
    t.t === "id" && !BEFORE_EXPR.has(t.v) || t.t === "p" && (t.v === ")" || t.v === "]" || t.v === "}");
  const CONTINUES_LINE = t => t.t === "tmpl" || t.t === "id" && (t.v === "in" || t.v === "instanceof") ||
    t.t === "p" && !["{", "!", "~", "++", "--", "@", "#"].includes(t.v);
  function exprEnd(start) {
    for (let j = start; j < n; j++) {
      const t = tok[j];
      if (j > start && t.line > tok[j - 1].line && ENDS_STMT(tok[j - 1]) && !CONTINUES_LINE(t)) return j - 1;
      if (t.t !== "p") continue;
      if ((t.v === "(" || t.v === "[" || t.v === "{") && match[j] > j) { j = match[j]; continue; }
      if (t.v === ")" || t.v === "]" || t.v === "}" || t.v === "," || t.v === ";") return j - 1;
    }
    return n - 1;
  }
  // Whether the expression tokens [from..to] can evaluate to the WaffleKernelHost object.
  function isHostValueRange(from, to) {
    while (from <= to && P(from, "(") && match[from] === to) { from++; to--; }
    if (from > to) return false;
    let q = -1, colon = -1, tDepth = 0, orAt = -1, andAt = -1;
    for (let j = from; j <= to; j++) {
      if ((P(j, "(") || P(j, "[") || P(j, "{")) && match[j] > j) { j = match[j]; continue; }
      if (P(j, "?")) { if (q < 0) q = j; else tDepth++; }
      else if (P(j, ":") && q >= 0 && colon < 0) { if (tDepth === 0) colon = j; else tDepth--; }
      else if (q < 0) {
        if ((P(j, "||") || P(j, "??")) && orAt < 0) orAt = j;
        else if (P(j, "&&")) andAt = j;
      }
    }
    if (q >= 0 && colon > q) return isHostValueRange(q + 1, colon - 1) || isHostValueRange(colon + 1, to);
    if (orAt >= 0) return isHostValueRange(from, orAt - 1) || isHostValueRange(orAt + 1, to);
    if (andAt >= 0) return isHostValueRange(andAt + 1, to);
    return isHostExprEnd(to) && exprStart(to) === from;
  }
  const assignedTokenBefore = s => P(s - 1, "=") && I(s - 2) && notMember(s - 2) ? s - 2 : -1;
  const blockReturnsHost = (bodyOpen, bodyClose) => {
    if (!I(bodyOpen + 1, "return")) return false;
    const end = Math.min(exprEnd(bodyOpen + 2), bodyClose - 1);
    return isHostValueRange(bodyOpen + 2, end);
  };
  // Identify a host port-method expression anchored at token k (dot access, bracket access, or methodVar).
  const hostMemberAt = k => {
    if ((P(k - 1, ".") || P(k - 1, "?.")) && I(k) && isTracked(tok[k].v) && isHostExprEnd(k - 2))
      return {methods: [tok[k].v], start: exprStart(k - 2), end: k, line: tok[k].line, key: k};
    if (P(k, "[") && match[k] > k) {
      const h = P(k - 1, "?.") ? k - 2 : k - 1;
      if (isHostExprEnd(h)) {
        if (tok[k + 1]?.t === "str" && k + 2 === match[k]) {
          return isTracked(tok[k + 1].v)
            ? {methods: [tok[k + 1].v], start: exprStart(h), end: match[k], line: tok[k].line, key: k}
            : null;
        }
        return {methods: ["dynamic"], dynamic: true, start: exprStart(h), end: match[k], line: tok[k].line, key: k};
      }
    }
    if (I(k) && notMember(k) && !I(k - 1, "function") && methodVars.has(tok[k].v))
      return {methods: [...methodVars.get(tok[k].v)], start: k, end: k, line: tok[k].line, key: k, isVar: true};
    return null;
  };
  // Split top-level arguments inside parens (o..match[o]) into [from, to] ranges.
  const splitArgs = o => {
    const args = [];
    for (let j = o + 1, s = o + 1; j <= match[o]; j++) {
      if (j === match[o] || P(j, ",")) {
        if (j > s) args.push([s, j - 1]);
        s = j + 1;
      } else if ((P(j, "(") || P(j, "[") || P(j, "{")) && match[j] > j) {
        j = match[j];
      }
    }
    return args;
  };
  // Extract a single-arg .bind(ctx) call ending at close, or null.
  const simpleBindClose = endTok => {
    if (!(P(endTok + 1, ".") || P(endTok + 1, "?.")) || !I(endTok + 2, "bind")) return -1;
    const o = P(endTok + 3, "?.") ? endTok + 4 : endTok + 3;
    if (!P(o, "(") || match[o] <= o) return -1;
    return splitArgs(o).length <= 1 ? match[o] : -1;
  };
  // Extract a call (direct, .call, .apply, or .bind(...)(...)) immediately following endTok.
  const extractCall = endTok => {
    const o = P(endTok + 1, "?.") ? endTok + 2 : endTok + 1;
    if (P(o, "(") && match[o] > o && !P(match[o] + 1, "{") && !P(match[o] + 1, "=>")) {
      const args = splitArgs(o), first = args[0];
      const literal = first && first[0] === first[1] && tok[first[0]].t === "str";
      return {arg: first, name: literal ? tok[first[0]].v : null, close: match[o]};
    }
    if ((P(endTok + 1, ".") || P(endTok + 1, "?.")) && (I(endTok + 2, "call") || I(endTok + 2, "apply"))) {
      const inv = tok[endTok + 2].v, p = P(endTok + 3, "?.") ? endTok + 4 : endTok + 3;
      if (!P(p, "(") || match[p] <= p) return null;
      const args = splitArgs(p);
      if (inv === "call") {
        const second = args[1];
        const literal = second && second[0] === second[1] && tok[second[0]].t === "str";
        return {arg: second, name: literal ? tok[second[0]].v : null, close: match[p]};
      }
      const arr = args[1];
      if (arr && P(arr[0], "[") && match[arr[0]] === arr[1]) {
        const elems = splitArgs(arr[0]), first = elems[0];
        const literal = first && first[0] === first[1] && tok[first[0]].t === "str";
        return {arg: first, name: literal ? tok[first[0]].v : null, close: match[p]};
      }
      return {arg: null, name: null, close: match[p]};
    }
    const bc = simpleBindClose(endTok);
    if (bc > 0) {
      const next = P(bc + 1, "?.") ? bc + 2 : bc + 1;
      if (P(next, "(") && match[next] > next) return extractCall(bc);
    }
    return null;
  };
  // Extract destructured tracked methods from an object pattern { ... } starting at braceOpen.
  const extractDestructuredMethods = braceOpen => {
    let added = false;
    for (let j = braceOpen + 1, depth = 0; j < match[braceOpen]; j++) {
      if (P(j, "{") || P(j, "[") || P(j, "(")) { depth++; continue; }
      if (P(j, "}") || P(j, "]") || P(j, ")")) { depth--; continue; }
      if (depth === 0 && I(j) && isTracked(tok[j].v) && (P(j - 1, "{") || P(j - 1, ","))) {
        const localTok = P(j + 1, ":") && I(j + 2) ? j + 2 : j;
        declTokens.add(j);
        declTokens.add(localTok);
        if (addMethodVar(tok[localTok].v, tok[j].v)) added = true;
      }
    }
    return added;
  };
  const scanWrapper = (nameTok, param, from, to) => {
    const name = tok[nameTok].v;
    let found = false;
    for (let j = from; j <= to; j++) {
      const m = hostMemberAt(j);
      if (!m || m.dynamic) continue;
      const portMethods = m.methods.filter(method => PORT_METHODS.has(method));
      if (!portMethods.length) continue;
      const call = extractCall(m.end);
      if (!call || !call.arg) continue;
      if (call.arg[0] === call.arg[1] && I(call.arg[0], param)) {
        forwarded.add(m.key);
        declTokens.add(nameTok);
        for (const method of portMethods) if (addMethodVar(name, method)) found = true;
      }
    }
    return found;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (let k = 0; k < n; k++) {
      // 1. Local alias or copied method: name = <rhs>
      if (P(k, "=") && I(k - 1) && notMember(k - 1)) {
        const lhs = k - 1, name = tok[lhs].v, rhsStart = k + 1, rhsEnd = exprEnd(rhsStart);
        if (isHostValueRange(rhsStart, rhsEnd)) {
          if (!hostVars.has(name)) { hostVars.add(name); changed = true; }
        } else {
          let s = rhsStart, e = rhsEnd;
          while (s <= e && P(s, "(") && match[s] === e) { s++; e--; }
          for (let j = s; j <= e; j++) {
            const m = hostMemberAt(j);
            if (!m || m.dynamic || m.start !== s) continue;
            const bc = simpleBindClose(m.end);
            if (m.end === e || bc === e) {
              declTokens.add(lhs);
              copiedRefs.add(m.key);
              for (const method of m.methods) if (addMethodVar(name, method)) changed = true;
              break;
            }
          }
        }
      }
      // 2. Destructuring: const {get, when: onPort, provide, version} = <hostExpr>
      //    or const {WaffleKernelHost: H} = globalThis / const {WaffleKernelHost: {get}} = globalThis
      if (P(k, "{") && match[k] > k && P(match[k] + 1, "=")) {
        const rhsStart = match[k] + 2, rhsEnd = exprEnd(rhsStart);
        if (isHostValueRange(rhsStart, rhsEnd)) {
          if (extractDestructuredMethods(k)) changed = true;
        } else {
          for (let j = k + 1, depth = 0; j < match[k]; j++) {
            if (P(j, "{") || P(j, "[") || P(j, "(")) { depth++; continue; }
            if (P(j, "}") || P(j, "]") || P(j, ")")) { depth--; continue; }
            if (depth === 0 && I(j, "WaffleKernelHost") && (P(j - 1, "{") || P(j - 1, ","))) {
              if (P(j + 1, ":") && I(j + 2) && !hostVars.has(tok[j + 2].v)) {
                hostVars.add(tok[j + 2].v); changed = true;
              } else if (P(j + 1, ":") && P(j + 2, "{") && match[j + 2] > j + 2) {
                if (extractDestructuredMethods(j + 2)) changed = true;
              }
            }
          }
        }
      }
      // 3. Arrow getter or single-parameter wrapper
      if (P(k, "=>")) {
        const openP = P(k - 1, ")") && match[k - 1] >= 0 ? match[k - 1] : I(k - 1) ? k - 1 : -1;
        const nameTok = openP >= 0 ? assignedTokenBefore(openP) : -1;
        if (nameTok >= 0) {
          const name = tok[nameTok].v;
          const isBlock = P(k + 1, "{") && match[k + 1] > k + 1;
          const bodyStart = isBlock ? k + 2 : k + 1, bodyEnd = isBlock ? match[k + 1] - 1 : exprEnd(k + 1);
          const firstParam = P(openP, "(") ? (I(openP + 1) ? tok[openP + 1].v : null) : (I(openP) ? tok[openP].v : null);
          if (!firstParam && !hostGetters.has(name)) {
            if (isBlock ? blockReturnsHost(k + 1, match[k + 1]) : isHostValueRange(bodyStart, bodyEnd)) {
              hostGetters.add(name); changed = true;
            }
          } else if (firstParam && scanWrapper(nameTok, firstParam, bodyStart, bodyEnd)) {
            changed = true;
          }
        }
      }
      // 4. Function declaration or assigned function expression: getter or single-parameter wrapper
      if (I(k, "function")) {
        const fnTok = I(k + 1) ? k + 1 : -1;
        const pOpen = fnTok >= 0 ? k + 2 : k + 1;
        if (P(pOpen, "(") && match[pOpen] > pOpen && P(match[pOpen] + 1, "{") && match[match[pOpen] + 1] > match[pOpen] + 1) {
          const assignedTok = assignedTokenBefore(k), nameTok = assignedTok >= 0 ? assignedTok : fnTok;
          const bodyOpen = match[pOpen] + 1, bodyClose = match[bodyOpen];
          const firstParam = I(pOpen + 1) ? tok[pOpen + 1].v : null;
          if (nameTok >= 0 && !firstParam && !hostGetters.has(tok[nameTok].v) && blockReturnsHost(bodyOpen, bodyClose)) {
            hostGetters.add(tok[nameTok].v); changed = true;
          } else if (nameTok >= 0 && firstParam && scanWrapper(nameTok, firstParam, bodyOpen + 1, bodyClose - 1)) {
            changed = true;
          }
        }
      }
    }
  }

  const calls = [];
  for (let k = 0; k < n; k++) {
    if (forwarded.has(k) || copiedRefs.has(k) || declTokens.has(k)) continue;
    const m = hostMemberAt(k);
    if (!m) continue;
    if (m.isVar) {
      if (P(k + 1, ":") && (P(k - 1, "{") || P(k - 1, ","))) continue; // object key
      if (P(k + 1, "(") && match[k + 1] > k + 1 && P(match[k + 1] + 1, "{")) continue; // method definition
    }
    if (m.dynamic) {
      calls.push({method: "dynamic", name: null, line: m.line});
      continue;
    }
    const call = extractCall(m.end);
    for (const method of m.methods) {
      if (conveniencePorts.has(method)) {
        if (m.isVar || !I(m.start - 1, "typeof")) {
          for (const port of conveniencePorts.get(method)) calls.push({method, name: port, line: m.line});
        }
      } else if (call) {
        calls.push({method, name: call.name, line: m.line});
      } else if (m.isVar || !I(m.start - 1, "typeof")) {
        // Non-call reference (e.g. ["secret"].map(ask), fn(ask), Host.get passed as a value) fails loudly.
        calls.push({method, name: null, line: m.line});
      }
    }
  }
  return calls;
}

// Check WaffleKernelHost port invariants across a map of file -> hostPortCalls(tok).
function checkHostPorts(callsByFile, shellPorts) {
  const provided = new Map(), asked = new Map(), nonLiteral = [], problems = [];
  for (const [f, calls] of callsByFile) {
    if (f === KERNEL_HOST_FILE) continue;
    for (const c of calls) {
      if (c.name == null) { nonLiteral.push({f, method: c.method, line: c.line}); continue; }
      const bucket = c.method === "provide" ? provided : asked;
      bucket.set(c.name, [...bucket.get(c.name) || [], {f, method: c.method, line: c.line}]);
    }
  }
  for (const {f, method, line} of nonLiteral) {
    problems.push("app/" + f + ":" + line + " calls WaffleKernelHost." + method + "() with a non-literal or indirect port name; pass a string literal directly so port checks can verify it.");
  }
  for (const [port, list] of [...asked].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    if (!provided.has(port)) {
      const where = list.map(a => "app/" + a.f + ":" + a.line).join(", ");
      problems.push("WaffleKernelHost port \"" + port + "\" is asked for at " + where + " but no file in app/ calls WaffleKernelHost.provide(\"" + port + "\", ...).");
    }
  }
  const shellPkgPorts = new Map();
  for (const [port, askList] of [...asked].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const shellAsks = askList.filter(a => layerOf(a.f) === SHELL);
    if (!shellAsks.length) continue;
    const pkgProvs = (provided.get(port) || []).filter(p => layerOf(p.f) === PACKAGES);
    if (!pkgProvs.length) continue;
    shellPkgPorts.set(port, {shellAsks, pkgProvs});
    if (!Object.hasOwn(shellPorts, port)) {
      const where = shellAsks.map(a => "app/" + a.f + ":" + a.line).join(", ");
      const owners = [...new Set(pkgProvs.map(p => p.f))].join(", ");
      problems.push("app/shell asks for package-provided WaffleKernelHost port \"" + port + "\" (" + where + "; provided by " + owners + "), which is not listed in SHELL_PORTS in tests/core/shell-direction.cjs.");
    }
  }
  for (const [port, owner] of Object.entries(shellPorts).sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const pkgProvs = (provided.get(port) || []).filter(p => layerOf(p.f) === PACKAGES);
    if (layerOf(owner) !== PACKAGES) {
      problems.push("SHELL_PORTS[\"" + port + "\"] names \"" + owner + "\", which is not in app/packages/; remove it from SHELL_PORTS.");
    } else if (!pkgProvs.some(p => p.f === owner)) {
      const actual = [...new Set(pkgProvs.map(p => p.f))].sort();
      problems.push("SHELL_PORTS[\"" + port + "\"] names \"" + owner + "\", which does not call WaffleKernelHost.provide(\"" + port + "\", ...)" +
        (actual.length ? " (provided by " + actual.join(", ") + ")" : "") + ".");
    } else {
      const extra = [...new Set(pkgProvs.map(p => p.f).filter(f => f !== owner))].sort();
      if (extra.length) {
        problems.push("SHELL_PORTS[\"" + port + "\"] names \"" + owner + "\", but other package file(s) also call WaffleKernelHost.provide(\"" + port + "\", ...): " + extra.join(", ") + ".");
      }
    }
    if (!shellPkgPorts.has(port)) {
      problems.push("SHELL_PORTS[\"" + port + "\"] is no longer asked for by app/shell/ from app/packages/; remove it from SHELL_PORTS in tests/core/shell-direction.cjs.");
    }
  }
  return {provided, asked, nonLiteral, shellPkgPorts, problems};
}

// Collect shell -> packages uses from parsed scripts, always excluding generated command-catalog.js.
function collectShellUses(scripts, homes) {
  const found = new Map();
  let total = 0, fileCount = 0;
  for (const {f, layer, tok} of scripts) {
    if (layer !== SHELL || f === COMMAND_CATALOG) continue;
    const uses = upward(tok, SHELL, homes);
    if (!uses.size) continue;
    fileCount++;
    for (const [target, lines] of uses) {
      total += lines.length;
      found.set(f + "|" + target, lines);
    }
  }
  return {found, total, fileCount};
}

// Count package references in app-root scripts (reported, not ratcheted).
function countRootPackageRefs(rootScripts, homes) {
  const byFile = [];
  let total = 0;
  for (const {f, tok} of rootScripts) {
    const uses = upward(tok, SHELL, homes);
    let n = 0;
    for (const lines of uses.values()) n += lines.length;
    if (n > 0) { total += n; byFile.push([f, n]); }
  }
  return {total, byFile};
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const homes = new Map([["WaffleShared", 0], ["WaffleKernel", 1], ["WaffleShell", 2], ["WafflePackage", 3]]);
  // 1. Shell -> packages upward uses and command-catalog.js exclusion
  const sampleScripts = [
    {f: "shell/a.js", layer: SHELL, tok: scan("WafflePackage.f(); WaffleShell.g(); WaffleKernel.h(); require('../../packages/p/x.js'); // WafflePackage.z()")},
    {f: COMMAND_CATALOG, layer: SHELL, tok: scan("WafflePackage.f(); require('packages/p/y.js');")},
    {f: "kernel/k.js", layer: 1, tok: scan("WafflePackage.f();")},
  ];
  const shellUses = collectShellUses(sampleScripts, homes);
  assert.equal(shellUses.total, 2);
  assert.equal(shellUses.fileCount, 1);
  assert.deepEqual([...shellUses.found.keys()], ["shell/a.js|WafflePackage", "shell/a.js|packages/p/x.js"]);
  const withoutCatalog = collectShellUses(sampleScripts.filter(s => s.f !== COMMAND_CATALOG), homes);
  assert.deepEqual([...withoutCatalog.found], [...shellUses.found]);

  // 2. Dual-layer twice detection for shell + packages only
  const both = homesOf([
    ["WaffleDual", 2], ["WaffleDual", 3],
    ["WaffleKernelPkg", 1], ["WaffleKernelPkg", 3],
    ["WaffleKernelShell", 1], ["WaffleKernelShell", 2],
    ["WaffleShellOnly", 2], ["WaffleShellOnly", 2],
  ], ENFORCED);
  assert.deepEqual([...both.twice], ["WaffleDual"]);

  // 3. WaffleKernelHost port scanner: direct, optional chaining, version, aliases, getters, copied/destructured, wrappers
  const callsOf = src => hostPortCalls(scan(src)).map(c => c.method + ":" + c.name);
  assert.deepEqual(callsOf(`
    WaffleKernelHost.provide("a", 1);
    globalThis.WaffleKernelHost?.provide?.("b", 2);
    G.WaffleKernelHost?.get?.("a");
    self.WaffleKernelHost?.when?.("b", fn);
    WaffleKernelHost.version("a");
    WaffleKernelHost.version(dyn);
  `), ["provide:a", "provide:b", "get:a", "when:b", "version:a", "version:null"]);
  assert.deepEqual(callsOf(`
    const H = G.WaffleKernelHost, ok = G.WaffleKernelHost && run();
    const Host = globalThis.WaffleKernelHost || null;
    const H2 = H;
    const H3 = G && G.WaffleKernelHost;
    const H4 = typeof WaffleKernelHost !== "undefined" ? WaffleKernelHost : null;
    const val = G.WaffleKernelHost
      .get("e");
    H.get("a"); Host?.when?.("b", fn); H2.provide("c", 1); H3.get("f"); H4?.version?.("g");
    ok.get("ignored"); val.get("ignored");
  `), ["get:e", "get:a", "when:b", "provide:c", "get:f", "version:g"]);
  assert.deepEqual(callsOf(`
    const Host = () => G.WaffleKernelHost;
    const Host2 = () => { return globalThis.WaffleKernelHost; };
    function host() { return G.WaffleKernelHost; }
    const H = host();
    Host()?.get?.("a"); Host2().when("b", fn); host().provide("c", 1); H.get("d");
  `), ["get:a", "when:b", "provide:c", "get:d"]);
  assert.deepEqual(callsOf(`
    const {get, when: onPort, provide} = (G.WaffleKernelHost || {});
    const {WaffleKernelHost: RH} = globalThis;
    const ask = G.WaffleKernelHost.get;
    const bound = G.WaffleKernelHost.get.bind(G.WaffleKernelHost);
    const optBound = G.WaffleKernelHost?.get?.bind(G.WaffleKernelHost);
    provide("a", 1); get?.("a"); onPort("b", fn); ask("c"); bound("d"); optBound("e"); RH.get("f");
    map.get("notHost"); const obj = { get(x) { return x; } };
  `), ["provide:a", "get:a", "when:b", "get:c", "get:d", "get:e", "get:f"]);
  // Bracket access, parenthesized host, .call / .apply
  assert.deepEqual(callsOf(`
    WaffleKernelHost["get"]("a");
    WaffleKernelHost?.["when"]?.("b", fn);
    WaffleKernelHost[m]("c");
    (G.WaffleKernelHost).get("d");
    WaffleKernelHost.get.call(WaffleKernelHost, "e");
    WaffleKernelHost.get.apply(WaffleKernelHost, ["f"]);
    WaffleKernelHost.get.apply(WaffleKernelHost, args);
    WaffleKernelHost["pref"]("ignored");
  `), ["get:a", "when:b", "dynamic:null", "get:d", "get:e", "get:f", "get:null"]);
  // Single-parameter and multi-method wrappers, plus indirect non-call references to methodVars
  assert.deepEqual(callsOf(`
    const Host = G.WaffleKernelHost;
    const service = (slot, label) => { const api = Host.get(slot); return api; };
    const both = p => { WaffleKernelHost.provide(p, 1); return WaffleKernelHost.get(p); };
    service("p", "P"); service(dyn); both("dual");
  `), ["get:p", "get:null", "provide:dual", "get:dual"]);
  assert.deepEqual(callsOf(`
    const ask = G.WaffleKernelHost.get;
    ["secret"].map(ask);
    ask.call(null, "called");
    fn(ask);
  `), ["get:null", "get:called", "get:null"]);
  assert.deepEqual(callsOf(`G.WaffleKernelHost.get(dynamicPort);`), ["get:null"]);

  // 4. WaffleKernelHost port invariants
  const runCheck = (filesObj, table) => checkHostPorts(new Map(Object.entries(filesObj).map(([f, s]) => [f, hostPortCalls(scan(s))])), table);
  // Valid case
  assert.deepEqual(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("pPort"); WaffleKernelHost.version("sPort");',
    "shell/p.js": 'WaffleKernelHost.provide("sPort", {});',
  }, {pPort: "packages/p/a.js"}).problems, []);
  // Missing provider caught (including via version)
  assert.equal(runCheck({
    "shell/s.js": 'WaffleKernelHost.get("ghost");',
  }, {}).problems.length, 1);
  assert.equal(runCheck({
    "shell/s.js": 'WaffleKernelHost.version("ghost");',
  }, {}).problems.length, 1);
  // Unlisted package -> shell port caught (including via version)
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("sneaky", {});',
    "shell/s.js": 'WaffleKernelHost.when("sneaky", fn);',
  }, {}).problems.length, 1);
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("sneaky", {});',
    "shell/s.js": 'WaffleKernelHost.version("sneaky");',
  }, {}).problems.length, 1);
  // Wrong owner in SHELL_PORTS caught
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("pPort");',
  }, {pPort: "packages/p/other.js"}).problems.length, 1);
  // Second unlisted package provider for a SHELL_PORTS entry caught
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "packages/p/b.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("pPort");',
  }, {pPort: "packages/p/a.js"}).problems.length, 1);
  // Stale SHELL_PORTS entry caught (shell stopped asking)
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("sPort");',
    "shell/p.js": 'WaffleKernelHost.provide("sPort", {});',
  }, {pPort: "packages/p/a.js"}).problems.length, 1);
  // Non-literal call caught
  assert.equal(runCheck({
    "shell/s.js": 'WaffleKernelHost.get(name);',
  }, {}).problems.length, 1);
  // Convenience getters extracted from kernel-host.js are treated as port reads, catching package-provided ports in app/shell
  const synthConvenience = hostConveniencePorts(scan(`
    const activeEditor = () => get("editor");
    const collab = () => get("collab");
    function pref(k, f) { const P = get("prefs"); return P ? P.get(k, f) : f; }
    function helper() { return get("indirectPkg"); }
    const viaHelper = () => helper();
    const clone = x => x;
    return Object.freeze({provide, get, version, when, activeEditor, collab, pref, viaHelper, inlinePkg: () => get("inlinePkg"), clone});
  `));
  assert.deepEqual([...synthConvenience.entries()], [
    ["activeEditor", ["editor"]],
    ["collab", ["collab"]],
    ["pref", ["prefs"]],
    ["viaHelper", ["indirectPkg"]],
    ["inlinePkg", ["inlinePkg"]],
  ]);
  const callsWithConv = src => hostPortCalls(scan(src), synthConvenience).map(c => c.method + ":" + c.name);
  assert.deepEqual(callsWithConv(`
    WaffleKernelHost.collab();
    WaffleKernelHost?.["pref"]?.("pcb.grid");
    const {viaHelper: vh} = WaffleKernelHost; vh();
    const c = WaffleKernelHost.inlinePkg; c();
    WaffleKernelHost.clone({});
    typeof WaffleKernelHost.collab;
  `), ["collab:collab", "pref:prefs", "viaHelper:indirectPkg", "inlinePkg:inlinePkg"]);
  const runCheckConv = (filesObj, table) => checkHostPorts(new Map(Object.entries(filesObj).map(([f, s]) => [f, hostPortCalls(scan(s), synthConvenience)])), table);
  assert.equal(runCheckConv({
    "packages/p/a.js": 'WaffleKernelHost.provide("collab", {});',
    "shell/s.js": 'WaffleKernelHost.collab();',
  }, {}).problems.length, 1, "convenience getter pointing to a package-provided port in app/shell is caught");
  assert.equal(runCheckConv({
    "packages/p/a.js": 'WaffleKernelHost.provide("indirectPkg", {});',
    "shell/s.js": 'const {viaHelper} = WaffleKernelHost; viaHelper();',
  }, {}).problems.length, 1, "destructured convenience getter pointing to a package-provided port in app/shell is caught");
  assert.deepEqual(runCheckConv({
    "shell/e.js": 'WaffleKernelHost.provide("editor", {});',
    "shell/s.js": 'WaffleKernelHost.activeEditor();',
  }, {}).problems, [], "convenience getter pointing to a shell-provided port is allowed");

  // 5. App-root package reference counting
  const rootCounts = countRootPackageRefs([
    {f: "lazy.js", tok: scan("WafflePackage.f(); load('packages/a/b.js'); WaffleShell.g();")},
    {f: "index.html", tok: scan("load('packages/c/d.js');")},
  ], homes);
  assert.equal(rootCounts.total, 3);
  assert.deepEqual(rootCounts.byFile, [["lazy.js", 2], ["index.html", 1]]);
}

// ---- The app ---------------------------------------------------------------------------------
const {files, source} = appScripts();
const scripts = files.filter(f => layerOf(f) >= 0 && f !== COMMAND_CATALOG).map(f => ({f, layer: layerOf(f), tok: tokensOf(f)}));
const {homes, twice} = homesOf(scripts.flatMap(({layer, tok}) => defines(tok).map(name => [name, layer])), ENFORCED);
assert.deepEqual([...twice].sort(), Object.keys(REDEFINED).sort(),
  "Globals that app/shell and app/packages both define, against REDEFINED in this check. A stand-in in app/shell hides every use of the package's global.");

// ---- 1. Shell -> packages ratchet ------------------------------------------------------------
const BASELINE = path.join(__dirname, "shell-direction-baseline.json"), update = process.argv.includes("--update");
const {found, total, fileCount} = collectShellUses(scripts, homes);
const {over, fallen} = settle(BASELINE, new Map([...found].map(([key, lines]) => [key, lines.length])), update);
const ratchetProblems = over.map(({key, n, known}) => {
  const [f, target] = key.split("|");
  return "app/" + f + ":" + [...new Set(found.get(key))].join(", :") + " uses " + target + " from app/packages" +
    (known ? " (" + n + " uses, baseline " + known + ")" : "") +
    "; app/shell may not gain dependencies on app/packages. Move shared code down, or register through a shell/kernel port.";
});
assert.deepEqual(ratchetProblems, [], "\n" + ratchetProblems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));

// ---- 2. WaffleKernelHost port checks ---------------------------------------------------------
const conveniencePorts = hostConveniencePorts(tokensOf(KERNEL_HOST_FILE));
const portFiles = [...files, INLINE].filter(f => f !== COMMAND_CATALOG && !WORKER_SOURCE.test(f) && !f.startsWith("extensions/"));
const callsByFile = new Map();
for (const f of portFiles) {
  if (!source(f).includes("WaffleKernelHost")) continue;
  const calls = hostPortCalls(tokensOf(f), conveniencePorts);
  if (calls.length) callsByFile.set(f, calls);
}
const ports = checkHostPorts(callsByFile, SHELL_PORTS);
assert.deepEqual(ports.problems, [], "\n" + ports.problems.join("\n"));

// ---- 3. App-root package references (reported, not ratcheted) --------------------------------
// Exclude generated worker bundles and generated app/extensions/ bundles (whose "packages/" paths
// point to app/extensions/packages/, not app/packages/).
const rootFiles = [...files.filter(f => layerOf(f) === -1 && !WORKER_SOURCE.test(f) && !f.startsWith("extensions/")), INLINE];
const rootRefs = countRootPackageRefs(rootFiles.map(f => ({f, tok: tokensOf(f)})), homes);
const rootBreakdown = rootRefs.byFile.map(([f, n]) => f + ": " + n).join(", ");

console.log("shell direction: " + total + " uses of app/packages in app/shell (" + found.size + " file|target pairs in " + fileCount + " files, baseline); " +
  "WaffleKernelHost: " + ports.provided.size + " provided, " + ports.asked.size + " asked, " + ports.shellPkgPorts.size + " shell->package ports; " +
  "app root: " + rootRefs.total + " package refs (" + rootBreakdown + "; not checked)");
