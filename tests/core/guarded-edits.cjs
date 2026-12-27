"use strict";
// Guarded edits: work started on one project or draft must not land on another. Opening another draft keeps the
// project object and its document objects (#622), so a guard that compares objects passes while the kernel says the
// work is no longer current (app/kernel/runtime/project-session.js). Three shapes:
//   tool       a WaffleShell.openTool spec (written in the call or held in a variable) without isCurrent, the
//              predicate the tool surface closes it on and its own writes check
//              (WaffleProjectSession.command(host, {live: true}).isCurrent, or a capture).
//   wait       an edit through the editor host (host, h, H, HOST, navHost, editor, WaffleNavHost or any .host; .edit or
//              .amend, ?. included) after an await or in a .then() callback, with no check of the kernel in between:
//              the dialog, lazy load or pick it waited on may have outlived the draft it started on.
//   identity   an edit through the editor host in a function that guards it by comparing .project() objects, and
//              does not ask the kernel before the edit.
// A check of the kernel is the result of a call, used in a condition or returned: of a name bound to
// WaffleProjectSession.capture, hold, holdDraft or command (or of a function that returns such a check), of
// isCurrent, of a method whose body checks, or of the editor's revision() or authoredRevision() compared with an
// earlier one (every edit and draft switch moves it on). A call of a function that throws when its check fails
// (if (…check…) throw …), or of a name bound to WaffleProjectSession.exportCheck, counts as it stands.
// It counts only where it runs on the way to the edit: in the edit's own function or one around it. An edit inside
// a command's whileCurrent(fn) is checked. The editor's command contexts (boardCommand, schCtx, workflowContext,
// ctx.edit) are guarded where they are made (app/shell/workbench/editor.js), so an edit through them is not counted.
// Not seen (a tokenizer cannot follow them): a wait in a helper with the edit in its caller; an edit aliased or
// destructured (const {edit} = host), or handed to the awaited call itself; a dialog, worker or event callback that
// edits with no await before it; a capture taken after the wait; an object comparison kept in a variable.
// Cases that are right by design are in ALLOW, keyed by file, rule and function, with the reason; the rest are
// counted per file and rule in guarded-edits-baseline.json, which may only shrink (tests/support/ratchet.cjs).
const assert = require("node:assert/strict");
const path = require("node:path");
const {scan, structure, appScripts, closure} = require("../support/app-scripts.cjs");
const {settle, lower} = require("../support/ratchet.cjs");

const HOST = /^(?:host|h|H|HOST|navHost|WaffleNavHost|editor)$/, KERNEL = /^(?:capture|hold|holdDraft|command|exportCheck)$/;
const CONDITION = new Set(["if", "while", "return"]);
const USES = new Set(["!", "&&", "||", "?", ":", "===", "!==", "==", "!=", "=>"]);
// The cases of one script: [{line, rule, fn}], fn the name of the function the edit is in.
function cases(src) {
  const tok = scan(src), S = structure(tok), {P, I, fns, owner, match} = S, out = [];
  const dot = j => P(j, ".") || P(j, "?.");
  // Names bound to the kernel: const x = …WaffleProjectSession.capture(…), const f = (…) => …command(…).
  // Methods that check it: {current: () => held() && …} makes target.current() a check.
  // A function that throws when its check fails is a check wherever it is called (check(); host.edit(…)).
  const bound = new Set(), methods = new Set(), throwing = new Set();
  for (let k = 0; k < tok.length; k++) {
    if (!I(k, "WaffleProjectSession") || !P(k + 1, ".") || !I(k + 2) || !KERNEL.test(tok[k + 2].v)) continue;
    for (let j = k - 1, depth = 0; j > 0; j--) {
      if (P(j, ")") || P(j, "]") || P(j, "}")) depth++;
      else if (P(j, "(") || P(j, "[") || P(j, "{")) { if (!depth--) break; }
      else if (!depth && (P(j, ";") || P(j, ","))) break;
      else if (!depth && P(j, "=") && I(j - 1) && (I(j - 2, "const") || I(j - 2, "let") || I(j - 2, "var") || P(j - 2, ","))) { (I(k + 2, "exportCheck") ? throwing : bound).add(tok[j - 1].v); bound.add(tok[j - 1].v); break; }
    }
  }
  const declared = j => P(j + 1, "=") && (I(j - 1, "const") || I(j - 1, "let") || I(j - 1, "var") || P(j - 1, ","));
  // The call that starts at token a (x(…), x?.(…), x.isCurrent(…)): the index of its closing ")", or -1.
  const callEnd = (a, b) => P(b, "(") ? match[b] : P(b, "?.") && P(b + 1, "(") ? match[b + 1] : -1;
  // Whether the value of the expression from a to e is used: tested, negated, compared or returned.
  const used = (a, e) => {
    let b = a - 1;
    // Out through grouping parentheses; an argument of another call is not a use.
    while (P(b, "(")) {
      if (I(b - 1) && CONDITION.has(tok[b - 1].v)) return true;
      if (I(b - 1) || P(b - 1, ")") || P(b - 1, "]")) return false;
      b--;
    }
    return I(b, "return") || tok[b]?.t === "p" && USES.has(tok[b].v) || tok[e + 1]?.t === "p" && USES.has(tok[e + 1].v);
  };
  const checks = j => {
    if (!I(j) || declared(j)) return false;
    // x(), x?.() of a bound name; isCurrent() bare or on any receiver; x.isCurrent() of a bound command; o.m() of a
    // method that checks, or of a bound name handed on as a property ({current: held}, {current}).
    let a = j, e = -1;
    if ((methods.has(tok[j].v) || bound.has(tok[j].v)) && dot(j - 1) && I(j - 2)) {
      e = callEnd(j, j + 1);
      a = j - 2;
    } else if (bound.has(tok[j].v) && !dot(j - 1)) {
      e = callEnd(j, j + 1);
      if (e > 0 && throwing.has(tok[j].v)) return true;
      if (e < 0 && dot(j + 1) && I(j + 2, "isCurrent")) e = callEnd(j, j + 3);
    } else if (I(j, "isCurrent")) {
      e = callEnd(j, j + 1);
      if (dot(j - 1) && I(j - 2)) a = j - 2;
    } else if ((I(j, "revision") || I(j, "authoredRevision")) && dot(j - 1) && I(j - 2)) {
      e = callEnd(j, j + 1);
      return e > 0 && (P(j - 3, "!==") || P(j - 3, "===") || P(e + 1, "!==") || P(e + 1, "==="));
    }
    return e > 0 && used(a, e);
  };
  const checked = (a, b, on) => { for (let j = a; j < b; j++) if (on(j) && checks(j)) return true; return false; };
  // A local function that checks the kernel is a check too (const stale = () => !held() || …), and so is what one
  // returns (let owner = capture(); const selected = target()).
  for (let grew = true; grew;) {
    grew = false;
    for (const f of fns) for (const n of f.names || []) {
      const names = n[0] === "." ? methods : bound, m = n.replace(/^\./, "");
      if (names.has(m)) continue;
      for (let j = f.s; j <= f.e; j++) if (checks(j)) {
        names.add(m); grew = true;
        break;
      }
      // if (…check…) throw …, or a call of such a function: the call stops its caller when the check fails.
      for (let t = f.s; t <= f.e && !throwing.has(m); t++) {
        if (fns[owner[t]] !== f) continue;
        const calls = I(t) && throwing.has(tok[t].v) && !dot(t - 1) && callEnd(t, t + 1) > 0;
        const c = I(t, "if") && P(t + 1, "(") ? match[t + 1] : -1, then = P(c + 1, "{") ? c + 2 : c + 1;
        if (calls || c > 0 && I(then, "throw") && checked(t + 2, c, () => true)) { throwing.add(m); grew = true; }
      }
    }
    for (let j = 1; j < tok.length; j++) {
      if (!I(j) || bound.has(tok[j].v) || !declared(j) || !I(j + 2) || !bound.has(tok[j + 2].v) || !P(j + 3, "(")) continue;
      bound.add(tok[j].v); grew = true;
    }
  }
  // A function passed to f(…): f's name, or "" (the first argument of then(…), whileCurrent(…)).
  const calledBy = f => {
    if (!P(f.s - 1, "(")) return "";
    return I(f.s - 2) && dot(f.s - 3) ? tok[f.s - 2].v : "";
  };
  const name = chain => { for (const x of chain) { const n = fns[x].names?.find(n => n); if (n) return n.replace(/^\./, ""); } return ""; };
  const identity = k => I(k, "project") && P(k - 1, ".") && P(k + 1, "(") && P(k + 2, ")") &&
    (P(k + 3, "!==") || P(k + 3, "===") || P(k - 3, "!==") || P(k - 3, "==="));
  // An openTool spec: the object in the call, or the one a variable passed to it was declared with.
  const spec = o => {
    if (P(o, "{")) return o;
    if (!I(o) || !P(o + 1, ")")) return -1;
    for (let j = 0; j < o; j++) if (I(j, tok[o].v) && declared(j) && P(j + 2, "{")) return j + 2;
    return -1;
  };
  // Tools: their specs, and whether each passes isCurrent. A tool that does closes once its work is no longer current,
  // so what its controls do waits on nothing outside the spec.
  const tools = [];
  for (let k = 0; k < tok.length; k++) {
    if (!I(k, "openTool") || !(P(k + 1, "(") || P(k + 1, "?.") && P(k + 2, "("))) continue;
    const o = spec(P(k + 1, "(") ? k + 2 : k + 3);
    if (o < 0 || !(match[o] > o)) continue;
    let has = false;
    for (let j = o + 1; j < match[o]; j++) {
      if (match[j] > j && (P(j, "{") || P(j, "(") || P(j, "["))) j = match[j];
      else if (I(j, "isCurrent") && (P(j + 1, ":") && !I(j + 2, "undefined") || P(j + 1, ",") || P(j + 1, "}"))) has = true;
    }
    if (has) tools.push([o, match[o]]);
    else out.push({line: tok[k].line, rule: "tool", fn: name(chainOf(k))});
  }
  for (let k = 0; k < tok.length; k++) {
    if (!(I(k, "edit") || I(k, "amend")) || !dot(k - 1) || !(P(k + 1, "(") || P(k + 1, "?.") && P(k + 2, "(")) || !I(k - 2)) continue;
    // The receiver: a host name, or any .host.
    const r = tok[k - 2].v;
    if (dot(k - 3) ? r !== "host" && r !== "WaffleNavHost" : !HOST.test(r)) continue;
    const tool = tools.filter(([o, e]) => o < k && k < e).reduce((m, [o]) => Math.max(m, o), -1);
    const chain = chainOf(k).filter(x => fns[x].s > tool), fn = name(chainOf(k));
    if (chain.some(x => calledBy(fns[x]) === "whileCurrent")) continue;
    const mine = new Set(chain), onPath = j => owner[j] < 0 || mine.has(owner[j]);
    for (const x of chain) {
      let last = calledBy(fns[x]) === "then" ? fns[x].s : -1;
      // An await of the call the edit is handed to (await repour(…, fn => host.edit(fn))) has not ended yet.
      for (let j = fns[x].s; j < k; j++) if (I(j, "await") && owner[j] === x && S.exprEnd(j + 1) < k) last = j;
      if (last < 0) continue;
      if (!checked(last, k, onPath)) out.push({line: tok[k].line, rule: "wait", fn});
      break;
    }
    const outer = chain.filter(x => fns[x].kind !== "immediate").pop();
    if (outer == null) continue;
    let compared = false;
    for (let j = fns[outer].s; j < k; j++) if (mine.has(owner[j]) && identity(j)) compared = true;
    if (compared && !checked(fns[outer].s, k, onPath)) out.push({line: tok[k].line, rule: "identity", fn});
  }
  function chainOf(k) {
    const chain = [];
    for (let x = owner[k]; x >= 0; x = fns[x].parent) chain.push(x);
    return chain;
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
    // Waits: a .then() callback, an optional edit, a host held by another object; not the await of the call the
    // edit is handed to.
    ['function f(host) { need("K").then(() => host.edit(() => {})); }', ["wait"]],
    ['async function f(host) { await need("K"); host.edit?.(() => {}); host?.edit(() => {}); }', ["wait", "wait"]],
    ['async function f(c, editor) { await need("K"); c.host.edit(() => {}); G.WaffleNavHost.amend(() => {}); editor.edit(() => {}); }', ["wait", "wait", "wait"]],
    ['async function f(host) { await repour(fn => host.edit(fn)); }', []],
    // A check is used, and runs on the way to the edit.
    ['async function f(host) { const cmd = WaffleProjectSession.command(host); await need("K"); cmd.isCurrent(); host.edit(() => {}); }', ["wait"]],
    ['async function f(host) { const held = WaffleProjectSession.capture(host); await need("K"); held; host.edit(() => {}); }', ["wait"]],
    ['async function f(h) { await need("K"); h.revision(); h.edit(() => {}); }', ["wait"]],
    ['async function f(h) { const at = h.authoredRevision(); await need("K"); if (h.authoredRevision() !== at) return; h.edit(() => {}); }', []],
    ['async function f(host) { const held = WaffleProjectSession.capture(host); await need("K"); list.forEach(() => { if (!held()) return; }); host.edit(() => {}); }', ["wait"]],
    ['function f(host, project) { const held = WaffleProjectSession.capture(host); if (host.project() !== project) return; host.edit(() => {}); return held(); }', ["identity"]],
    ['async function f(host) { const cmd = WaffleProjectSession.command(host); await need("K"); cmd.whileCurrent(() => host.edit(() => {}))(); }', []],
    ['async function f(host) { const held = WaffleProjectSession.capture(host); const check = () => { if (!held()) throw Error("x"); };\n' +
      'await need("K"); check(); host.edit(() => {}); }', []],
    ['async function f(host) { const check = WaffleProjectSession.exportCheck(WaffleProjectSession.capture(host)); await need("K"); check(); host.edit(() => {}); }', []],
    ['async function f(host) { const check = WaffleProjectSession.exportCheck(WaffleProjectSession.capture(host)); await need("K"); host.edit(() => {}); }', ["wait"]],
    ['async function f(host) { const held = WaffleProjectSession.capture(host); const t = {current: () => held() && ok};\n' +
      'await need("K"); if (!t.current()) return; host.edit(() => {}); }', []],
    // A tool that passes isCurrent closes when its work is stale: its controls wait on nothing before the spec.
    ['async function f(host) { await need("K"); WaffleShell.openTool({id: "a", isCurrent, build() { button(() => host.edit(() => {})); }}); }', []],
    ['async function f(host) { await need("K"); const spec = {id: "a", build() { button(() => host.edit(() => {})); }}; WaffleShell.openTool(spec); }', ["tool", "wait"]],
    ['WaffleShell.openTool({id: "a", isCurrent: undefined, build() {}});', ["tool"]],
  ];
  for (const [src, want] of each) assert.deepEqual(got(src), want, src);
}

// ---- The app ---------------------------------------------------------------------------------
const {source} = appScripts(), {scripts} = closure();
const update = process.argv.includes("--update");
const BASELINE = path.join(__dirname, "guarded-edits-baseline.json");
// "file|rule|function": why the cases of that rule in that function are right.
const ALLOW = {
  "packages/ai-assistant/ai.js|wait|applyEditorProposal": "editorDraft(), asked again after the wait, throws unless the binding's current() still holds: the same project, revision, document and selection (editor-command-host.js)",
  "packages/calculations/calculation-sheet.js|identity|commit": "every caller asks just before commit(): Insert and Apply value through WaffleCalculationActions.target(), which refuses an answer computed at another revision, and the calculation editor's save through check(), which compares host.revision() with the revision it opened at",
  "packages/editor-tools/drop-editor.js|wait|prepareModel": "the edit runs inside editPlan, after the drop receiver's commit() re-checks live(): the project, document and revision the drop started on",
  "packages/editor-tools/drop-editor.js|wait|import-table": "the edit runs inside editPlan, after the drop receiver's commit() re-checks live(): the project, document and revision the drop started on",
  "packages/pcb-pours/polygon-pour.js|wait|settle": "the edit is the callback repour() applies with: it takes its own document capture when called, and its worker path applies only while still() (that capture and the revision) holds; settle reads the board in front again after every wait",
  "shell/workbench/editor.js|wait|adopt": "the reader calls it (design-reader.js open) in the task where unchanged() held: the project and revision the import was planned on",
  "shell/workbench/workspace-tools.js|identity|applyOps": "applyOps' one caller (macros-ui.js run) checks its WaffleProjectSession capture, with the revision, in the same task just before",
};
const found = new Map(), all = new Map(), allowed = new Set();
let parsed = 0;
for (const f of scripts) {
  const src = source(f);
  // Generated bundles repeat their sources; vendored code is not ours; the kernel is what the others ask.
  if (f.includes("/vendor/") || /^(?:"use strict";\s*)?\/\/ Generated by /.test(src) || f === "kernel/runtime/project-session.js" ||
    !/openTool|\.(?:edit|amend)(?:\?\.)?\(/.test(src)) continue;
  parsed++;
  for (const c of cases(src)) {
    const key = f + "|" + c.rule;
    if (ALLOW[key + "|" + c.fn]) { allowed.add(key + "|" + c.fn); continue; }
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
