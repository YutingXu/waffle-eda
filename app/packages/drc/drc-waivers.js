"use strict";
// DRC waivers: violations a reviewer has accepted, saved with the board (doc.drcWaivers).
//
// Since the unified checks (docs/design/unified-rules-and-checks.md §2.5) this is the board-side alias
// of kernel/findings/waivers.js (WaffleWaivers), which holds the model and takes findings; this API takes DRC violations.
// Context menu on a DRC marker › Waive… stores a waiver: the rule (type and name), the IDs of the
// objects, an optional note, a signature of each object and, for a measured violation, the value
// waived. It holds while the value is no worse ("while-not-worse"; one of an unmeasured violation holds
// "until-changed": while its objects keep their signature).
// A waived violation is hidden from the board markers and the violation counts; Messages lists it in
// a collapsible "Waived (N)" group, and DRC reports and exports keep it, marked waived. A waiver that
// no longer holds is never removed behind the user's back: it turns stale (the violation shows
// again) until the user keeps, re-waives or removes it ("Ignore until next check" stays the
// session-only alternative).
//
// Headless API (pure; no DOM):
//   add(doc, violation, {note, holds}) -> waiver (call inside edit() for undo)
//   remove(doc, id | [ids])       -> number removed
//   list(doc)                     -> waivers, each with current (objects unchanged), holds and state
//   split(doc, violations)        -> {active, waived:[{violation, waiver}]}
//   stale(doc, violations?)       -> waivers that no longer hold; prune(doc, violations?) removes them (explicitly)
//   canWaive(violation)           -> true when the violation names an object, or poured copper without a polygon
//   reportSection(waived, unit)   -> HTML section for a DRC report
if (!globalThis.WaffleDRCFindings && typeof require === "function") require("./drc-findings.js");
globalThis.WaffleDRCWaivers = (() => {
  const W = () => globalThis.WaffleWaivers, NOTE = 500;
  const ids = v => [...new Set([v?.id, v?.otherId].filter(x => typeof x === "string" && x))].sort();
  function canWaive(v) {return !!v && !!v.type && (ids(v).length > 0 || !!v.copper);}
  const all = doc => Array.isArray(doc?.drcWaivers) ? doc.drcWaivers.filter(w => W().validBoard(w)) : [];
  const scope = doc => ({documents:[doc]});
  const findings = (doc, violations) => (violations || []).map(v => globalThis.WaffleDRCFindings.fromDRC(v, doc)).filter(Boolean);
  const matched = (doc, violations) => W().match(scope(doc), findings(doc, violations), {doc});
  // What add(), remove() and keep() write, for the edit around them: the board's list of waivers.
  const touched = doc => W().touched(null, doc);
  function add(doc, v, {note = "", holds} = {}) {
    if (!doc || doc.kind !== "pcb") throw Error("Waivers belong to a PCB layout.");
    if (!canWaive(v)) throw Error("This violation names no object, so it cannot be waived. Ignore until next check hides it for this session.");
    return W().waive(scope(doc), findings(doc, [v])[0], {note, holds, doc});
  }
  function remove(doc, which) {return Array.isArray(doc?.drcWaivers) ? W().remove(scope(doc), which) : 0;}
  // Each waiver as saved, plus current (every object unchanged), holds and state (holds / stale / unused
  // against the given violations; without them, only what the objects say).
  function list(doc, violations) {
    const m = matched(doc, violations), recs = new Map(m.records.map(r => [r.id, r]));
    return all(doc).map(w => {
      const r = recs.get(w.id), current = w.objects.every(id => W().signatures(doc, id).includes(w.geometry[id]));
      // type and rule: what the MCP drc_waivers tool has always listed (the rule type, from the check id).
      return {...w, type:String(w.check || "").replace(/^layout\./, ""), rule:w.rule ?? "", current, holds:r?.holds || "until-changed", state:m.states.get(w.id) || "stale"};
    });
  }
  // Violations that name a waived object, or waived copper, are matched; the rest stay active without being looked at again.
  function split(doc, violations) {
    const ws = all(doc);
    if (!ws.length) return {active:violations, waived:[]};
    // (a short also by the ids of its island's one short of earlier versions, which a waiver may name)
    const named = new Set(ws.flatMap(w => w.objects.length ? w.objects : w.copper)), candidates = violations.filter(v => canWaive(v) && (named.has(v.id) || named.has(v.otherId) || named.has(v.copper) || v.subject?.island?.some(id => named.has(id))));
    if (!candidates.length) return {active:violations, waived:[]};
    const hit = new Map(matched(doc, candidates).waived.map(x => [x.violation.raw, x.waiver]));
    const active = [], waived = [];
    for (const v of violations) { const w = hit.get(v); if (w) waived.push({violation:v, waiver:w}); else active.push(v); }
    return {active, waived};
  }
  function stale(doc, violations) {
    if (!all(doc).length) return [];
    const gone = new Set(matched(doc, violations).stale.map(r => r.id));
    return all(doc).filter(w => gone.has(w.id));
  }
  // Removes stale and malformed waivers: only on an explicit request (Remove Stale Waivers), never after an edit.
  function prune(doc, violations) {
    if (!Array.isArray(doc?.drcWaivers)) return [];
    const bad = new Set(stale(doc, violations).map(w => w.id)), gone = doc.drcWaivers.filter(w => !W().validBoard(w) || bad.has(w.id));
    if (gone.length) {doc.drcWaivers = doc.drcWaivers.filter(w => !gone.includes(w)); if (!doc.drcWaivers.length) delete doc.drcWaivers;}
    return gone;
  }
  // A result without its waived violations (counts per rule and the total follow), plus the waived list.
  function apply(doc, result) {
    const {active, waived} = split(doc, result.violations || []);
    if (!waived.length) return {result, waived};
    const less = new Map();
    for (const {violation:v} of waived) less.set(v.ruleId, (less.get(v.ruleId) || 0) + 1);
    const rules = (result.rules || []).map(r => less.has(r.id) ? {...r, count:Math.max(0, r.count - less.get(r.id))} : r);
    return {result:{...result, violations:active, rules, total:Math.max(0, (result.total ?? active.length + waived.length) - waived.length), waived:waived.length}, waived};
  }
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", "\"":"&quot;", "'":"&#39;"})[c]);
  function reportSection(waived, unit = "mm") {
    if (!waived.length) return "";
    const fmt = x => (Math.round(x * 1000) / 1000).toFixed(3);
    const at = v => v.at ? fmt(unit === "mil" ? v.at[0] / .0254 : v.at[0]) + ", " + fmt(unit === "mil" ? v.at[1] / .0254 : v.at[1]) : "";
    return "<h2>Waived violations <small>(" + waived.length + ")</small></h2><p class=meta>Accepted by a reviewer and saved with the board; not counted above. A waiver holds while the measured value is no worse (or, for an unmeasured one, while its objects are unchanged).</p>" +
      "<table><thead><tr><th>Rule</th><th>Objects</th><th>Note</th><th>Waived</th><th>Location (" + unit + ")</th></tr></thead><tbody>" +
      waived.map(({violation:v, waiver:w}) => "<tr><td>" + esc(v.ruleName || v.type) + " <small>(waived)</small></td><td>" + esc(Waffle.units.told(v, "title", unit)) + "</td><td>" + esc(w.note) + "</td><td>" + esc(w.created) +
        "</td><td class=n>" + esc(at(v)) + "</td></tr>").join("") + "</tbody></table>";
  }

  // ------------------------------------------------------------------ UI (editor only)
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const kit = () => globalThis.WaffleLazy.need("WaffleUIKit");
  const WAIVED_FACTS = "It stays listed under Waived in Messages and DRC reports, turns stale if it gets worse or its objects are deleted, and is never removed without you.";
  // The note of a waiver: a 3-row box on the caption column, "Optional" (or "Required" for assembly) as its placeholder.
  let helps = 0;
  function noteRow(K, help, required = false) {
    const note = el("textarea", null, "ui-field drc-waive-note");
    note.rows = 3; note.maxLength = NOTE; note.placeholder = required ? "Required" : "Optional";
    if (required) note.required = true;
    // The row is the box's label and holds the help line too: the caption alone names the box, the help describes it.
    const row = K.propRow("Note", note, {help}), line = row.querySelector(".ui-prop-help");
    line.id = "drc-waive-help-" + ++helps; note.setAttribute("aria-label", "Note"); note.setAttribute("aria-describedby", line.id);
    return {row, note};
  }
  // What a waiver applies to, v being a finding: that problem, or with it those of its check and rule in `list` at one of
  // its parts, each with a waiver of its own. row is null when there is nothing to choose.
  function applyTo(K, doc, v, list) {
    if (!doc || !Array.isArray(doc.items) || v?.domain === "assembly") return {row: null, chosen: () => [v]};
    const like = list.filter(x => x.check === v.check && x.ruleName === v.ruleName), sets = [[v]], options = [["0", "This problem only"]];
    for (const {id} of v.objects) {
      const part = doc.items.find(i => i.id === id && i.kind === "part"); if (!part) continue;
      const at = new Map([v, ...like.filter(x => x.objects.some(o => o.id === id))].map(x => [x.key, x])).set(v.key, v);
      if (at.size > 1) options.push([String(sets.push([...at.values()]) - 1), "All " + at.size + " of this rule at " + (part.ref || "this part")]);
    }
    const pick = K.select(options, {label:"Apply to"});
    return {row:sets.length > 1 ? K.propRow("Apply to", pick, {help:"Each problem gets a waiver of its own."}) : null, chosen:() => sets[+pick.value]};
  }
  // The dialog of Waive violation and of Waive problem (drc-inspector.js). o: {title, lead, help, finding, list, required?} and
  // commit(note, report, chosen).
  function ask(S, K, host, o) {
    const required = !!o.required || o.finding?.domain === "assembly";
    const {row, note} = noteRow(K, o.help, required), apply = applyTo(K, host.doc?.() || null, o.finding, o.list || []);
    return S.dialog({title:o.title, className:"drc-waive-dialog", labelWidth:120, body:[el("p", o.lead), el("p", WAIVED_FACTS), row, apply.row].filter(Boolean),
      actions:[{label:"Cancel", role:"dismiss"}, {label:"Waive", role:"primary", run:d => {
        const text = note.value.trim();
        if (required && !text) { d.update({status: "Enter a reason to waive this problem."}); note.focus(); return false; }
        return o.commit(text, status => d.update({status}), apply.chosen());
      }}]});
  }
  const REOPEN = "The board changed. Open DRC waivers again.";
  const CHANGED = "The board changed. Run the design rule check again.";
  // A waiver belongs to the measurement it was asked for, so what was measured (objects(doc): findings' {doc, id, path?}) and the
  // waivers there must still be as they were; a refilled pour or an edit elsewhere leaves them so. A manager can apply
  // several edits, and goes on from its own. o: a sheet's or product's waivers (drc-inspector.js) instead of the board's.
  function waiverEdits(host, objects, {store = () => host.doc()?.drcWaivers, hint = () => touched(host.doc()), changed = CHANGED, document = true} = {}) {
    const PS = WaffleProjectSession, held = PS.capture(host, {document, object:false});
    const signed = o => {
      const p = host.project();
      if (o?.doc === null) {
        const top = o.path ? String(o.path).split("/")[0] : o.id;
        if (top && Object.hasOwn(p, "assembly." + top)) return ["a", top, p["assembly." + top]];
        if (top && Object.hasOwn(p, "interface." + top)) return ["i", top, p["interface." + top]];
        if (o.id && Array.isArray(p.variants)) return ["v", o.id, p.variants.find(x => x?.id === o.id) ?? null];
        return null;
      }
      const cur = host.doc?.();
      const doc = cur && o.doc === cur.id ? cur : (p.documents || []).find(d => d.id === o.doc);
      return doc && W().signatures(doc, o.id);
    };
    const capture = () => PS.holdValue(() => [store(), objects(host.doc?.() || null).map(signed)]);
    let same = capture();
    const current = () => held() && same();
    return {current, edit(fn, report) {
      if (!current()) { report(changed); return false; }
      try { Waffle.editOrThrow(host, () => fn(host.doc?.() || null), undefined, hint()); }
      catch (e) { report(e.message); return false; }
      same = capture();
      return true;
    }};
  }
  // Waive… on a marker: a note, then one undoable edit. list: the board's violations shown, to waive others with it.
  async function waiveDialog(host, v, done, list = []) {
    if (!canWaive(v)) {host.info("This violation names no object, so it cannot be waived. Ignore until next check hides it for this session."); return null;}
    const S = globalThis.WaffleShell, R = globalThis.WaffleRules;
    const rule = (v.ruleName || R?.types?.[v.type]?.title || v.type);
    const [finding, ...others] = findings(host.doc(), [v, ...list]), at = new Set(finding.objects.map(o => o.id));
    const like = others.filter(x => x.check === finding.check && x.ruleName === finding.ruleName && x.objects.some(o => at.has(o.id)));
    const changes = waiverEdits(host, () => [finding, ...like].flatMap(x => x.objects));
    const commit = (note, report, chosen = [finding]) => {
      if (!changes.edit(doc => { for (const x of chosen) W().waive(scope(doc), x, {note, doc}); }, report)) return false;
      done?.();
      host.info("Waived: " + rule + (chosen.length > 1 ? " (" + chosen.length + ")" : "") + ". Saved with the board; listed under Waived in Messages. It holds while the value is no worse; otherwise it is listed for review.");
      return true;
    };
    if (!S?.dialog || typeof document === "undefined") return commit("", host.info);
    const K = await kit();
    if (!changes.current()) {host.info(CHANGED); return null;}
    return ask(S, K, host, {title:"Waive violation", lead:rule + " · " + Waffle.units.told(v, "title", host.units?.()), help:"Why it is acceptable, for example checked with the fab.", finding, list:like, commit});
  }
  // DRC waivers…: every waiver on the board with its state; Keep (re-baseline) for a stale one, Remove; Remove stale and
  // Remove all in the footer. The tab order is main's: each row's Keep and Remove, then Remove stale, Remove all and
  // Close, so no key from the opening focus reaches a bulk removal sooner than it did.
  async function manage(host, done) {
    const doc = host.doc(), S = globalThis.WaffleShell, V = globalThis.WaffleDRCView;
    if (doc.kind !== "pcb") {host.info("Open a PCB layout to see its DRC waivers."); return null;}
    const shownNow = (V?.violations?.(doc.id) || []).concat((V?.waived?.(doc.id) || []));
    const rows0 = list(doc, shownNow);
    if (!S?.dialog || typeof document === "undefined") {const stale = rows0.filter(w => w.state === "stale").length; host.info(rows0.length + " DRC waiver" + (rows0.length === 1 ? "" : "s") + " on this board" + (stale ? ", " + stale + " to review." : ".")); return null;}
    const changes = waiverEdits(host, doc => all(doc).flatMap(w => w.objects.map(id => ({doc:doc.id, id})))), K = await kit();
    if (!changes.current()) {host.info(REOPEN); return null;}
    const STATE = {holds:["Holds", "success"], stale:["Stale: review it", "warning"], unused:["Unused: the violation is gone"]};
    let rows = rows0, d = null;
    const edit = (change, message) => {
      if (!d.open) return false;
      // A second window can refresh this board under the same id while the confirmation is open.
      if (!changes.current()) {d.close(); host.info(REOPEN); return false;}
      if (!changes.edit(change, status => d.update({status}))) return false;
      done?.(); host.info(message);
      return true;
    };
    const removeRows = (items, message) => edit(doc => remove(doc, items.map(w => w.id)), message);
    const named = (b, name) => { b.setAttribute("aria-label", name); return b; };
    // The list and the count; a row's own Keep and Remove leave the dialog open, the focus on the next row's first action.
    const view = (focusAt = -1) => {
      const staleRows = rows.filter(w => w.state === "stale");
      const close = {label:"Close", role:"dismiss"};
      if (!rows.length) return {body:[K.empty({title:"No violations are waived on this board", text:"Right-click a DRC marker and choose Waive… to waive it."})], status:null, actions:[close]};
      const items = rows.map((w, n) => {
        const actions = [], what = (w.rule || globalThis.WaffleFindings.title(w.check)) + " · " + (w.title || w.objects.join(", "));
        if (w.state === "stale") actions.push(named(K.button("Keep", {size:"sm", title:"Waive it again at today's value", run:() => {
          if (!edit(doc => W().keep(scope(doc), w.id, W().named(w, findings(doc, shownNow))), "Waiver kept at today's value.")) return;
          rows = rows.map(x => x === w ? {...x, state:"holds"} : x); render(n);
        }}), "Keep waiver for " + what));
        actions.push(named(K.button("Remove", {size:"sm", run:() => {
          if (!removeRows([w], "Waiver removed: the violation is checked again.")) return;
          rows = rows.filter(x => x !== w); render(n);
        }}), "Remove waiver for " + what));
        const [word, tone] = STATE[w.state];
        const row = K.row({title:what, detail:w.note || null, meta:K.badge(word, tone), actions, reveal:false, role:"listitem"});
        row.dataset.state = w.state;
        return row;
      });
      const list = K.list(items, {label:"Waivers", role:"list"});
      list.classList.add("drc-waiver-list");
      if (focusAt >= 0) queueMicrotask(() => items[Math.min(focusAt, items.length - 1)]?.querySelector("button")?.focus({preventScroll:true}));
      return {body:[K.section("Waivers", {}, list)],
        status:rows.length + " waiver" + (rows.length === 1 ? "" : "s") + (staleRows.length ? " · " + staleRows.length + " to review" : ""),
        actions:[...(staleRows.length ? [{label:"Remove stale (" + staleRows.length + ")", role:"utility", run:() => removeRows(staleRows, "Stale waivers removed.")}] : []),
          {label:"Remove all", role:"utility", run:async () => {
            if (!await S.confirm("All waived violations on this board will be checked again.",
              {title:"Remove all DRC waivers?", confirmLabel:"Remove all", danger:true})) return false;
            return removeRows(rows, "All DRC waivers removed.");
          }}, close]};
    };
    const render = focusAt => { const v = view(focusAt); d.update(v); if (!rows.length) d.querySelector(".ui-split-foot button")?.focus(); };
    const first = view();
    // Focus starts on the first row's first action, as on main, or on Close when there is none.
    d = S.dialog({title:"DRC waivers", className:"drc-waivers-dialog", frame:"banded", body:first.body, status:first.status || undefined,
      initialFocus:x => x.querySelector(".drc-waiver-list button"), actions:first.actions});
    return d;
  }

  return Object.freeze({add, remove, list, split, apply, stale, prune, canWaive, reportSection, touched, waiveDialog, manage, ask, waiverEdits});
})();
