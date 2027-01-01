"use strict";
// Shell direction & WaffleKernelHost port checks:
// 1. app/shell/ may not gain uses of app/packages/ (globals or paths). Today's uses are counted per
//    file and target in shell-direction-baseline.json, which may only shrink (tests/support/ratchet.cjs).
//    Generated shell/commands-keymap/command-catalog.js is left out until Step 1 moves it, so the count
//    never depends on whether scripts/butter-catalog.py has been run.
// 2. Globals defined in both app/shell/ and app/packages/ must match REDEFINED below (no new stand-ins).
// 3. WaffleKernelHost port checks over all non-generated app/ scripts (and index.html inline scripts):
//    - Every port asked for via get() or when() must have at least one provide() provider in app/.
//    - Every port that app/packages/ provides and app/shell/ asks for must be listed in SHELL_PORTS
//      with its providing owner file, and SHELL_PORTS may only shrink as shell stops asking.
//    - Non-literal port names (outside single-param wrappers and kernel-host.js) fail so nothing hides.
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
const PORT_METHODS = new Set(["provide", "get", "when"]);

// Globals that app/shell and app/packages both define, with the reason. May only shrink.
const REDEFINED = {
  WaffleDockPending: "queued dock panels registered by shell/workbench/dock.js, shell/commands-keymap/editor-command-host.js and package panel scripts",
  WaffleIO: "packages/import-export-altium/io.js and shell/project-io-staging/io-browser.js both define WaffleIO",
  WafflePref: "shell/prefs-theme-i18n/theme.js defines WafflePref and packages/drc/drc-worker.js sets a worker stand-in",
};

// Ports that app/packages/ provides and app/shell/ asks for (port -> owner file in app/packages/).
// May only shrink: remove an entry once app/shell/ stops asking for it or the owner moves down.
const SHELL_PORTS = {
  importSidecars: "packages/translator-worker/import-sidecars.js",
  translatorProvenance: "packages/translator-worker/translator-provenance.js",
};

// Extract all WaffleKernelHost.{provide,get,when} calls in one token stream, following local aliases,
// getter helpers, copied/destructured methods, optional chaining, and single-parameter wrappers.
function hostPortCalls(tok) {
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
  const hostVars = new Set(["WaffleKernelHost"]), hostGetters = new Set(), methodVars = new Map(), forwarded = new Set();
  const notMember = k => !(P(k - 1, ".") || P(k - 1, "?."));
  const chainStart = k => { while ((P(k - 1, ".") || P(k - 1, "?.")) && I(k - 2)) k -= 2; return k; };
  const isHostRefAt = k => I(k) && hostVars.has(tok[k].v) && (tok[k].v === "WaffleKernelHost" || notMember(k));
  const isHostGetterCallEnd = k => {
    if (!P(k, ")") || match[k] < 0) return false;
    const o = match[k], callee = P(o - 1, "?.") ? o - 2 : o - 1;
    return I(callee) && hostGetters.has(tok[callee].v) && notMember(callee);
  };
  const isHostExprEnd = k => isHostRefAt(k) || isHostGetterCallEnd(k);
  const exprStart = k => {
    if (isHostGetterCallEnd(k)) { const o = match[k]; return P(o - 1, "?.") ? o - 2 : o - 1; }
    return chainStart(k);
  };
  const CONTINUES = new Set([".", "?.", "(", "[", "&&", "?", "==", "===", "!=", "!=="]);
  const assignEndsAfter = k => k >= n || (!CONTINUES.has(tok[k].v) && (tok[k].line > tok[k - 1].line ||
    tok[k].t === "p" && [";", ",", "}", ")", "||", "??"].includes(tok[k].v)));
  const assignedNameBefore = s => P(s - 1, "=") && I(s - 2) && notMember(s - 2) ? tok[s - 2].v : null;
  const blockReturnsHost = (bodyOpen, bodyClose) => {
    if (!I(bodyOpen + 1, "return")) return false;
    let e = bodyOpen + 2;
    while (e < bodyClose && !P(e, ";") && !P(e, "||") && !P(e, "??")) e = P(e, "(") && match[e] > e ? match[e] + 1 : e + 1;
    return isHostExprEnd(e - 1);
  };
  const arrowBodyEnd = start => {
    let e = start;
    while (e < n && !P(e, ";") && !P(e, ",") && !P(e, ")") && !P(e, "}") && !P(e, "]"))
      e = (P(e, "(") || P(e, "[") || P(e, "{")) && match[e] > e ? match[e] + 1 : e + 1;
    return e - 1;
  };
  const scanWrapper = (name, param, from, to) => {
    let found = false;
    for (let j = from; j <= to; j++) {
      let method = null;
      if ((P(j - 1, ".") || P(j - 1, "?.")) && I(j) && PORT_METHODS.has(tok[j].v) && isHostExprEnd(j - 2)) method = tok[j].v;
      else if (I(j) && notMember(j) && !I(j - 1, "function") && methodVars.has(tok[j].v)) method = methodVars.get(tok[j].v);
      if (!method) continue;
      const o = P(j + 1, "?.") ? j + 2 : j + 1;
      if (!P(o, "(") || match[o] <= o) continue;
      if (I(o + 1, param) && (P(o + 2, ")") || P(o + 2, ","))) {
        forwarded.add(j);
        if (!methodVars.has(name)) { methodVars.set(name, method); found = true; }
      }
    }
    return found;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (let k = 0; k < n; k++) {
      // 1. Local alias: const H = G.WaffleKernelHost (or = host())
      if (isHostExprEnd(k) && assignEndsAfter(k + 1)) {
        const name = assignedNameBefore(exprStart(k));
        if (name && !hostVars.has(name)) { hostVars.add(name); changed = true; }
      }
      // 2. Arrow getter or single-parameter wrapper
      if (P(k, "=>")) {
        const openP = P(k - 1, ")") && match[k - 1] >= 0 ? match[k - 1] : I(k - 1) ? k - 1 : -1;
        const name = openP >= 0 ? assignedNameBefore(openP) : null;
        if (name) {
          const isBlock = P(k + 1, "{") && match[k + 1] > k + 1;
          const bodyStart = isBlock ? k + 2 : k + 1, bodyEnd = isBlock ? match[k + 1] - 1 : arrowBodyEnd(k + 1);
          const firstParam = P(openP, "(") ? (I(openP + 1) ? tok[openP + 1].v : null) : (I(openP) ? tok[openP].v : null);
          if (!firstParam && !hostGetters.has(name)) {
            if (isBlock) {
              if (blockReturnsHost(k + 1, match[k + 1])) { hostGetters.add(name); changed = true; }
            } else {
              let e = k + 1;
              if (P(e, "(") && match[e] > e) {
                let inner = e + 1;
                while (inner < match[e] && !P(inner, "||") && !P(inner, "??")) inner = P(inner, "(") && match[inner] > inner ? match[inner] + 1 : inner + 1;
                if (isHostExprEnd(inner - 1)) { hostGetters.add(name); changed = true; }
              } else {
                while (e <= bodyEnd && !P(e, "||") && !P(e, "??")) e = P(e, "(") && match[e] > e ? match[e] + 1 : e + 1;
                if (isHostExprEnd(e - 1)) { hostGetters.add(name); changed = true; }
              }
            }
          } else if (firstParam && scanWrapper(name, firstParam, bodyStart, bodyEnd)) {
            changed = true;
          }
        }
      }
      // 3. Function declaration or assigned function expression: getter or single-parameter wrapper
      if (I(k, "function")) {
        const fnName = I(k + 1) ? tok[k + 1].v : null;
        const pOpen = fnName ? k + 2 : k + 1;
        if (P(pOpen, "(") && match[pOpen] > pOpen && P(match[pOpen] + 1, "{") && match[match[pOpen] + 1] > match[pOpen] + 1) {
          const name = assignedNameBefore(k) || fnName;
          const bodyOpen = match[pOpen] + 1, bodyClose = match[bodyOpen];
          const firstParam = I(pOpen + 1) ? tok[pOpen + 1].v : null;
          if (name && !firstParam && !hostGetters.has(name) && blockReturnsHost(bodyOpen, bodyClose)) {
            hostGetters.add(name); changed = true;
          } else if (name && firstParam && scanWrapper(name, firstParam, bodyOpen + 1, bodyClose - 1)) {
            changed = true;
          }
        }
      }
      // 4. Copied method: const provide = G.WaffleKernelHost.provide (or .bind(...))
      if (I(k) && PORT_METHODS.has(tok[k].v) && (P(k - 1, ".") || P(k - 1, "?.")) && isHostExprEnd(k - 2) &&
          !P(k + 1, "(") && !(P(k + 1, "?.") && P(k + 2, "("))) {
        const after = P(k + 1, ".") && I(k + 2, "bind") && P(k + 3, "(") && match[k + 3] > k + 3 ? match[k + 3] + 1 : k + 1;
        const name = assignEndsAfter(after) ? assignedNameBefore(exprStart(k - 2)) : null;
        if (name && !methodVars.has(name)) { methodVars.set(name, tok[k].v); changed = true; }
      }
      // 5. Destructured methods: const {get, when: onPort, provide} = G.WaffleKernelHost (or Host())
      if (P(k, "{") && match[k] > k && P(match[k] + 1, "=")) {
        let e = match[k] + 2;
        while ((P(e + 1, ".") || P(e + 1, "?.")) && I(e + 2)) e += 2;
        if (P(e + 1, "?.") && P(e + 2, "(") && match[e + 2] > e + 2) e = match[e + 2];
        else if (P(e + 1, "(") && match[e + 1] > e + 1) e = match[e + 1];
        if (isHostExprEnd(e) && assignEndsAfter(e + 1)) {
          for (let j = k + 1, depth = 0; j < match[k]; j++) {
            if (P(j, "{") || P(j, "[") || P(j, "(")) { depth++; continue; }
            if (P(j, "}") || P(j, "]") || P(j, ")")) { depth--; continue; }
            if (depth === 0 && I(j) && PORT_METHODS.has(tok[j].v) && (P(j - 1, "{") || P(j - 1, ","))) {
              const local = P(j + 1, ":") && I(j + 2) ? tok[j + 2].v : tok[j].v;
              if (!methodVars.has(local)) { methodVars.set(local, tok[j].v); changed = true; }
            }
          }
        }
      }
    }
  }

  const calls = [];
  for (let k = 0; k < n; k++) {
    if (forwarded.has(k) || !I(k)) continue;
    let method = null;
    if ((P(k - 1, ".") || P(k - 1, "?.")) && PORT_METHODS.has(tok[k].v) && isHostExprEnd(k - 2)) method = tok[k].v;
    else if (notMember(k) && !I(k - 1, "function") && methodVars.has(tok[k].v)) method = methodVars.get(tok[k].v);
    if (!method) continue;
    const o = P(k + 1, "?.") ? k + 2 : k + 1;
    if (!P(o, "(") || match[o] <= o || P(match[o] + 1, "{") || P(match[o] + 1, "=>")) continue;
    const arg = tok[o + 1];
    const literal = arg?.t === "str" && (P(o + 2, ")") || P(o + 2, ","));
    calls.push({method, name: literal ? arg.v : null, line: tok[k].line});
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
    problems.push("app/" + f + ":" + line + " calls WaffleKernelHost." + method + "() with a non-literal port name; pass a string literal so port checks can verify it.");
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
    const provs = provided.get(port) || [];
    if (layerOf(owner) !== PACKAGES) {
      problems.push("SHELL_PORTS[\"" + port + "\"] names \"" + owner + "\", which is not in app/packages/; remove it from SHELL_PORTS.");
    } else if (!provs.some(p => p.f === owner)) {
      problems.push("SHELL_PORTS[\"" + port + "\"] names \"" + owner + "\", which does not call WaffleKernelHost.provide(\"" + port + "\", ...).");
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

  // 3. WaffleKernelHost port scanner: direct, optional chaining, aliases, getters, copied/destructured, wrappers
  const callsOf = src => hostPortCalls(scan(src)).map(c => c.method + ":" + c.name);
  assert.deepEqual(callsOf(`
    WaffleKernelHost.provide("a", 1);
    globalThis.WaffleKernelHost?.provide?.("b", 2);
    G.WaffleKernelHost?.get?.("a");
    self.WaffleKernelHost?.when?.("b", fn);
  `), ["provide:a", "provide:b", "get:a", "when:b"]);
  assert.deepEqual(callsOf(`
    const H = G.WaffleKernelHost, ok = G.WaffleKernelHost && run();
    const Host = globalThis.WaffleKernelHost || null;
    const H2 = H;
    const val = G.WaffleKernelHost
      .get("e");
    H.get("a"); Host?.when?.("b", fn); H2.provide("c", 1); ok.get("ignored"); val.get("ignored");
  `), ["get:e", "get:a", "when:b", "provide:c"]);
  assert.deepEqual(callsOf(`
    const Host = () => G.WaffleKernelHost;
    const Host2 = () => { return globalThis.WaffleKernelHost; };
    function host() { return G.WaffleKernelHost; }
    const H = host();
    Host()?.get?.("a"); Host2().when("b", fn); host().provide("c", 1); H.get("d");
  `), ["get:a", "when:b", "provide:c", "get:d"]);
  assert.deepEqual(callsOf(`
    const {get, when: onPort, provide} = G.WaffleKernelHost;
    const ask = G.WaffleKernelHost.get;
    const bound = G.WaffleKernelHost.get.bind(G.WaffleKernelHost);
    provide("a", 1); get?.("a"); onPort("b", fn); ask("c"); bound("d");
    map.get("notHost"); const obj = { get(x) { return x; } };
  `), ["provide:a", "get:a", "when:b", "get:c", "get:d"]);
  assert.deepEqual(callsOf(`
    const Host = G.WaffleKernelHost;
    const service = (slot, label) => { const api = Host.get(slot); return api; };
    service("p", "P"); service(dyn);
  `), ["get:p", "get:null"]);
  assert.deepEqual(callsOf(`G.WaffleKernelHost.get(dynamicPort);`), ["get:null"]);

  // 4. WaffleKernelHost port invariants
  const runCheck = (filesObj, table) => checkHostPorts(new Map(Object.entries(filesObj).map(([f, s]) => [f, hostPortCalls(scan(s))])), table);
  // Valid case
  assert.deepEqual(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("pPort"); WaffleKernelHost.get("sPort");',
    "shell/p.js": 'WaffleKernelHost.provide("sPort", {});',
  }, {pPort: "packages/p/a.js"}).problems, []);
  // Missing provider caught
  assert.equal(runCheck({
    "shell/s.js": 'WaffleKernelHost.get("ghost");',
  }, {}).problems.length, 1);
  // Unlisted package -> shell port caught
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("sneaky", {});',
    "shell/s.js": 'WaffleKernelHost.when("sneaky", fn);',
  }, {}).problems.length, 1);
  // Wrong owner in SHELL_PORTS caught
  assert.equal(runCheck({
    "packages/p/a.js": 'WaffleKernelHost.provide("pPort", {});',
    "shell/s.js": 'WaffleKernelHost.get("pPort");',
  }, {pPort: "packages/p/other.js"}).problems.length, 1);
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
const portFiles = [...files, INLINE].filter(f => f !== COMMAND_CATALOG && !WORKER_SOURCE.test(f));
const callsByFile = new Map();
for (const f of portFiles) {
  if (!source(f).includes("WaffleKernelHost")) continue;
  const calls = hostPortCalls(tokensOf(f));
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
