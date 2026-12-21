"use strict";
// Guarded edits: work started on one project or draft must not land on another. Opening another draft keeps the
// project object and its document objects (#622), so a guard that compares objects passes while the kernel says the
// work is no longer current (app/kernel/runtime/project-session.js). Three shapes:
//   tool       a WaffleShell.openTool spec without isCurrent, the predicate the tool surface closes it on and its
//              own writes check (WaffleProjectSession.command(host, {live: true}).isCurrent, or a capture).
//   wait       an edit through the editor host (host, h, H, HOST, navHost .edit or .amend) after an await, with
//              no check of the kernel in between: the dialog, lazy load or pick it waited on may have outlived the
//              draft it started on.
//   identity   an edit through the editor host in a function that guards it by comparing .project() objects, and
//              never asks the kernel.
// A check of the kernel is a call or read of a name bound to WaffleProjectSession.capture, hold, holdDraft or
// command (or of a function that uses one), isCurrent, guard, or the editor's revision(), which every edit and
// every draft switch moves on. The editor's command contexts (boardCommand, schCtx, workflowContext, ctx.edit) are
// guarded where they are made (app/shell/workbench/editor.js), so an edit through them is not counted.
// Cases that are right by design are in ALLOW with the reason; the rest are counted per file and rule in
// guarded-edits-baseline.json, which may only shrink (tests/support/ratchet.cjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const {scan, structure, appScripts, closure} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const HOST = /^(?:host|h|H|HOST|navHost)$/, KERNEL = /^(?:capture|hold|holdDraft|command)$/;
// The cases of one script: [{line, rule}].
function cases(src) {
  const tok = scan(src), S = structure(tok), {P, I, fns, owner, match} = S, out = [];
  // Names bound to the kernel: const x = …WaffleProjectSession.capture(…), const f = (…) => …command(…).
  const bound = new Set(["isCurrent", "guard"]);
  for (let k = 0; k < tok.length; k++) {
    if (!I(k, "WaffleProjectSession") || !P(k + 1, ".") || !I(k + 2) || !KERNEL.test(tok[k + 2].v)) continue;
    for (let j = k - 1, depth = 0; j > 0; j--) {
      if (P(j, ")") || P(j, "]") || P(j, "}")) depth++;
      else if (P(j, "(") || P(j, "[") || P(j, "{")) { if (!depth--) break; }
      else if (!depth && (P(j, ";") || P(j, ","))) break;
      else if (!depth && P(j, "=") && I(j - 1) && (I(j - 2, "const") || I(j - 2, "let") || I(j - 2, "var") || P(j - 2, ","))) { bound.add(tok[j - 1].v); break; }
    }
  }
  const declared = j => P(j + 1, "=") && (I(j - 1, "const") || I(j - 1, "let") || I(j - 1, "var") || P(j - 1, ","));
  const checks = j => I(j) && !P(j - 1, ".") && bound.has(tok[j].v) && !declared(j) ||
    I(j, "revision") && (P(j - 1, ".") || P(j - 1, "?.")) && (P(j + 1, "(") || P(j + 1, "?."));
  // A local function that checks the kernel is a check too (const stale = () => !held() || …), and so is what one
  // returns (let owner = capture(); const selected = target()).
  for (let grew = true; grew;) {
    grew = false;
    for (const f of fns) for (const n of f.names || []) {
      if (n[0] === "." || bound.has(n)) continue;
      for (let j = f.s; j <= f.e; j++) if (checks(j)) { bound.add(n); grew = true; break; }
    }
    for (let j = 1; j < tok.length; j++) {
      if (!I(j) || bound.has(tok[j].v) || !declared(j) || !I(j + 2) || !bound.has(tok[j + 2].v) || !P(j + 3, "(")) continue;
      bound.add(tok[j].v); grew = true;
    }
  }
  const checked = (a, b) => { for (let j = a; j < b; j++) if (checks(j)) return true; return false; };
  const identity = k => I(k, "project") && P(k - 1, ".") && P(k + 1, "(") && P(k + 2, ")") &&
    (P(k + 3, "!==") || P(k + 3, "===") || P(k - 3, "!==") || P(k - 3, "==="));
  for (let k = 0; k < tok.length; k++) {
    if (I(k, "openTool") && (P(k + 1, "(") || P(k + 1, "?.") && P(k + 2, "("))) {
      const o = P(k + 1, "(") ? k + 2 : k + 3;
      if (!P(o, "{") || !(match[o] > o)) continue;
      let has = false;
      for (let j = o + 1; j < match[o]; j++) {
        if (match[j] > j && (P(j, "{") || P(j, "(") || P(j, "["))) j = match[j];
        else if (I(j, "isCurrent") && (P(j + 1, ":") || P(j + 1, ",") || P(j + 1, "}"))) has = true;
      }
      if (!has) out.push({line: tok[k].line, rule: "tool"});
      continue;
    }
    if (!(I(k, "edit") || I(k, "amend")) || !P(k - 1, ".") || !P(k + 1, "(") || !I(k - 2) || P(k - 3, ".") || P(k - 3, "?.") || !HOST.test(tok[k - 2].v)) continue;
    const chain = [];
    for (let x = owner[k]; x >= 0; x = fns[x].parent) chain.push(x);
    for (const x of chain) {
      let last = -1;
      for (let j = fns[x].s; j < k; j++) if (I(j, "await") && owner[j] === x) last = j;
      if (last < 0) continue;
      if (!checked(last, k)) out.push({line: tok[k].line, rule: "wait"});
      break;
    }
    const outer = chain.filter(x => fns[x].kind !== "immediate").pop();
    if (outer == null) continue;
    let compared = false;
    for (let j = fns[outer].s; j < k; j++) if (identity(j)) compared = true;
    if (compared && !checked(fns[outer].s, fns[outer].e)) out.push({line: tok[k].line, rule: "identity"});
  }
  return out;
}

// ---- Self-test -------------------------------------------------------------------------------
{
  const got = src => cases(src).map(c => c.rule);
  const each = [
    ['WaffleShell.openTool({id: "a", build() {}});', ["tool"]],
    ['WaffleShell.openTool({id: "a", isCurrent: cmd.isCurrent, build() {}}); G.WaffleShell?.openTool?.({id: "b", isCurrent, build: () => null});', []],
    ['async function f(host) { await need("K"); host.edit(() => {}); }', ["wait"]],
    ['async function f(host) { const cmd = WaffleProjectSession.command(host); await need("K"); if (!cmd.isCurrent()) return; host.edit(() => {}); }', []],
    ['async function f(host) { const held = G.WaffleProjectSession.capture(host, {document: true}); const stale = () => !held();\n' +
      'await need("K"); run(() => { if (stale()) return; host.edit(() => {}); }); }', []],
    ['async function f(h) { const rev = h.revision(); await need("K"); if (rev !== h.revision?.()) return; h.edit(() => {}); }', []],
    ['async function f(host) { const capture = () => WaffleProjectSession.capture(host); let owner = capture(); const live = () => owner();\n' +
      'await need("K"); if (!live()) return; host.edit(() => {}); }', []],
    ['async function f(ctx) { await need("K"); ctx.edit(() => {}); }', []],
    ['function f(host, project) { if (host.project() !== project) return; host.edit(() => {}); }', ["identity"]],
    ['function f(host, project) { const held = WaffleProjectSession.capture(host); if (host.project() !== project || !held()) return; host.edit(() => {}); }', []],
    ['function f(H) { H.edit(() => {}); }', []],
  ];
  for (const [src, want] of each) assert.deepEqual(got(src), want, src);
}

// ---- The app ---------------------------------------------------------------------------------
const {source} = appScripts(), {scripts} = closure();
const update = process.argv.includes("--update");
const BASELINE = path.join(__dirname, "guarded-edits-baseline.json");
// "file|rule": why the case is right.
const ALLOW = {
  "packages/calculations/calculation-sheet.js|identity": "commit() runs right after its caller's WaffleCalculationActions.target(), which refuses an answer computed at another revision",
  "packages/editor-tools/drop-editor.js|wait": "each edit runs inside editPlan, after the drop receiver's commit() re-checks live(): the project, document and revision the drop started on",
  "packages/pcb-pours/pour-manager.js|wait": "the edit is the callback WafflePolygonPour.repour calls once its own revision check (still()) passes",
  "shell/workbench/workspace-tools.js|identity": "applyOps' one caller (macros-ui.js run) checks its WaffleProjectSession capture, with the revision, in the same task just before",
};
const found = new Map(), all = new Map(), allowed = new Set();
let parsed = 0;
for (const f of scripts) {
  const src = source(f);
  // Generated bundles repeat their sources; vendored code is not ours; the kernel is what the others ask.
  if (f.includes("/vendor/") || /^(?:"use strict";\s*)?\/\/ Generated by /.test(src) || f === "kernel/runtime/project-session.js" ||
    !/openTool|\.(?:edit|amend)\(/.test(src)) continue;
  parsed++;
  for (const c of cases(src)) {
    const key = f + "|" + c.rule;
    if (ALLOW[key]) { allowed.add(key); continue; }
    found.set(key, (found.get(key) || 0) + 1);
    all.set(key, [...all.get(key) || [], c.line]);
  }
}
const stale = Object.keys(ALLOW).filter(key => !allowed.has(key));
assert.deepEqual(stale, [], "ALLOW names cases that are gone; take them out of tests/core/guarded-edits.cjs");

// ---- The ratchet -----------------------------------------------------------------------------
const FIX = {
  tool: "an openTool spec without isCurrent. Pass the predicate its writes check: WaffleProjectSession.command(host, {live: true}).isCurrent for a tool that re-reads the design, or the capture it holds.",
  wait: "an edit through the editor host after an await, with no kernel check in between. Take WaffleProjectSession.command(host) before the wait and edit through it (cmd.edit refuses, and says why, once the project or draft is another), or check cmd.isCurrent() after the wait.",
  identity: "an edit guarded by comparing .project() objects, which another draft opened in place passes. Ask WaffleProjectSession (capture, holdDraft or command) instead.",
};
const {over, fallen} = settle(BASELINE, found, update);
const problems = over.map(({key, n, known}) => {
  const [f, rule] = key.split("|");
  return "app/" + f + ": " + n + " cases, baseline " + known + ", at lines " + all.get(key).join(", ") + ": " + FIX[rule];
});
assert.deepEqual(problems, [], "\n" + problems.join("\n"));
if (fallen.length) assert.fail(lower(fallen));
const totals = {};
for (const [key, n] of found) { const rule = key.split("|")[1]; totals[rule] = (totals[rule] || 0) + n; }
console.log("guarded edits: " + parsed + " app files parsed; " + (Object.entries(totals).map(([rule, n]) => n + " " + rule).join(", ") || "no cases") +
  " in the baseline; " + allowed.size + " allowed with a reason");
