"use strict";
// Violation inspector: the pinned, non-blocking details of one DRC violation, shown at the top
// of the Properties pane (lazy; loaded on the first marker click or F8).
//
// Opened by clicking a marker on the board (drc-markers.js), by Tools › Next / Previous
// Violation (F8 / Shift+F8, which also fly the camera to it), or kept in step with the row
// chosen in Messages while it is open. It shows:
//   - severity (Error / Warning / Waived), the rule kind and the rule's name;
//   - the actual and the required value;
//   - the objects involved, each a button that selects it and frames it;
//   - Fix (the suggested fixes of drc-fixes.js, previewed on the board as each is hovered or
//     focused), Waive… (drc-waivers.js) or Remove Waiver, Show in Messages and Rules….
// Escape (in the Select tool) or a click on the board away from a marker closes it. Nothing is
// modal: the board, the menus and the rest of Properties keep working while it is open.
// After an edit the violation is looked up again; when online DRC no longer reports it the
// inspector says so and offers the next one.
//
// One inspector for both editors (docs/design/unified-rules-and-checks.md §2.7): on a sheet it shows a
// schematic problem from the check store (checks.js; live or compiled ERC), with the same sections:
// severity, check, message, objects (each selects and frames), Waive… (waivers.js), Show in
// Messages and Options…. F8 / Shift+F8 step through a sheet's problems as through a board's.
globalThis.WaffleDRCInspector = (() => {
  const C = () => globalThis.WaffleNavCommon, V = () => globalThis.WaffleDRCView, M = () => globalThis.WaffleDRCMarkers,
    F = () => globalThis.WaffleDRCFixes, FU = () => globalThis.WaffleDRCFixesUI, R = () => globalThis.WaffleRules;
  const SEVERITY = {error: "Error", warning: "Warning", waived: "Waived"};
  let host = null, state = null;   // state: {v, el, hidRight, fixes, resolved}
  const el = (t, x, c) => C().el(t, x, c);
  const btn = (text, fn, cls, label) => { const b = C().button(text, fn, cls);
    if (b.classList.contains("drc-insp-action")) {
      globalThis.WaffleUI?.button(b, b.classList.contains("is-primary") ? "primary" : "secondary");
    }
    if (label) b.setAttribute("aria-label", label); return b; };
  // Library parts for the head: the close button, the step arrows and the severity badge.
  const closeBtn = label => { const b = btn("×", () => closeInspector({reason: "button"}), "ui-close drc-insp-close", label); b.title = label; return b; };
  const stepBtn = (dir, label) => { const b = btn(null, () => step(dir), "ui-icon-button drc-insp-nav", label); b.dataset.size = "sm"; C().shortcutTitle(b, label, WaffleKeymap.hintKey(dir < 0 ? "drc-prev" : "drc-next", host.doc()?.kind)); b.append(C().icon(dir < 0 ? "left" : "right")); return b; };
  const TONE = {error: "danger", warning: "warning", ok: "success"};
  const badge = (text, sev) => { const b = el("span", text, "ui-badge drc-insp-sev"); b.dataset.sev = sev; if (TONE[sev]) b.dataset.tone = TONE[sev]; return b; };

  // ------------------------------------------------------------------ pure helpers
  // Violations to step through on the current board, in Messages order.
  const K = () => globalThis.WaffleChecks;
  // A problem in the check store's shape (a schematic one); a DRC violation has its own object.
  const unified = v => !!v && typeof v.key === "string" && typeof v.check === "string" && Array.isArray(v.objects);
  function navigable(docId) { return K().navigable(docId, host); }
  const key = v => !v ? "" : unified(v) ? v.key : v.type + "|" + (v.ruleName || "") + "|" + Waffle.aboutKey(v) + (v.subject?.clearanceKey ? "|" + v.subject.clearanceKey : "") + (v.subject?.pad != null ? "|pad:" + v.subject.pad : "");
  // The same violation after online DRC re-checked: identity, else rule + objects (nearest point).
  function relocate(v, list) {
    if (!v) return null;
    if (list.includes(v)) return v;
    const k = key(v), at = v.at || v.otherAt;
    let best = null, bd = Infinity;
    for (const x of list) if (key(x) === k) {
      const p = x.at || x.otherAt, d = at && p ? Math.hypot(p[0] - at[0], p[1] - at[1]) : 0;
      if (d < bd) { bd = d; best = x; }
    }
    return best;
  }
  // {actual, required} text for the values block.
  function values(v, unit = "mm") {
    const f = x => { try { return R().units.formatValue(x, unit, v.unit, false); } catch { return v.unit != null ? String(Math.round((+x) * 100) / 100) + v.unit : (+x).toFixed(3) + " mm"; } };
    if (v.delay) return {actual: v.delay.actual.toFixed(2) + " ps", required: (v.delay.limit === "max" ? "≤ " : "≥ ") + v.delay.required.toFixed(2) + " ps"};
    return {actual: v.actual != null ? f(v.actual) : "", required: v.required != null ? (v.limit === "max" ? "≤ " : "≥ ") + f(v.required) : ""};
  }
  // [{id, text}] for the objects a violation names (titles are "A ↔ B").
  function objects(v, unit) {
    const names = Waffle.units.told(v, "title", unit).split(/\s+↔\s+/).filter(Boolean), ids = [v.id, v.otherId].filter((x, i, a) => x && a.indexOf(x) === i);
    if (!ids.length) return names.map(text => ({id: null, text}));
    const out = ids.map((id, i) => ({id, text: names[i] || names[0] || id}));
    for (let i = ids.length; i < names.length; i++) out.push({id: null, text: names[i]});
    return out;
  }

  // ------------------------------------------------------------------ DOM
  function pane() { return typeof document !== "undefined" ? document.getElementById("properties") : null; }
  function mount() {
    const p = pane(); if (!p) return null;
    if (!state.el?.isConnected) {
      state.el = el("section", null, "drc-insp");
      state.el.setAttribute("role", "region"); state.el.setAttribute("aria-label", "Violation");
      const head = p.querySelector(".pane-heading");
      if (head) head.after(state.el); else p.prepend(state.el);
    }
    // Properties shows (reopened, its side unfolded) behind the Messages tab the violation came from; a side bar it
    // unfolds folds again on close.
    if (document.body.classList.contains("hide-right")) state.hidRight = true;
    globalThis.WaffleWorkbench?.revealPanel?.("properties", {front: false});
    return state.el;
  }
  function foot(surface) {
    const node = el("small", null, "drc-insp-foot");
    node.append(...C().shortcutParts("{escape} or a click on the " + surface + " closes this[ · {drc-next} next, {drc-prev} previous]", {escape: "Escape"}));
    return node;
  }
  const TIER = {fatal: "Fatal", error: "Error", warning: "Warning", hint: "Hint"};
  function placeLabel(project, pl) {
    const top = pl.path ? pl.path.split("/")[0] : pl.id;
    const row = project && top ? project["assembly." + top] || project["interface." + top] : null;
    if (row?.name) return pl.path && pl.path.includes("/") ? row.name + " (" + pl.path + ")" : row.name;
    const variant = !pl.path && project?.variants?.find?.(x => x?.id === pl.id);
    if (variant?.name) return variant.name;
    return pl.path ? pl.path + " · " + pl.id : pl.id;
  }
  function matchedUnifiedWaiver(v) {
    const W = globalThis.WaffleWaivers, p = host.project?.();
    return W && p ? W.match(p, [v]).waived[0]?.record || null : null;
  }
  function renderProblem(root, v, list) {
    const d = host.doc(), p = host.project?.(), isAsm = v.domain === "assembly";
    const at = list.findIndex(x => x.key === v.key);
    const head = el("header", null, "drc-insp-head"), title = el("h3", null, "drc-insp-title");
    const close = closeBtn("Close problem details (Escape)");
    const prev = stepBtn(-1, "Previous problem");
    const next = stepBtn(1, "Next problem");
    prev.disabled = next.disabled = !list.length;
    const count = el("span", list.length ? (at >= 0 ? at + 1 + " of " + list.length : list.length + " left") : "none left", "drc-insp-count");
    if (state.resolved) {
      title.append(badge("Resolved", "ok"), el("span", "Problem cleared"));
      head.append(title, count, prev, next, close);
      const what = isAsm ? "The assembly check" : "The schematic check";
      const none = isAsm ? " No assembly problems are left." : " No problems are left on this sheet.";
      root.replaceChildren(head, el("p", what + " no longer reports this problem after the last edit." + (list.length ? " Next shows the next one." : none), "drc-insp-note"));
      return;
    }
    const waivedRec = matchedUnifiedWaiver(v);
    const sev = waivedRec ? "waived" : v.severity === "fatal" ? "error" : v.severity === "hint" ? "waived" : v.severity;
    const chip = badge(waivedRec ? "Waived" : (TIER[v.severity] || v.severity), sev);
    root.dataset.sev = sev;
    title.append(chip, el("span", WaffleFindings.title(v.check)));
    head.append(title, count, prev, next, close);
    const body = [head, el("p", WaffleFindings.text(v, host.units?.()), "drc-insp-detail")];
    if (v.severity === "hint" && v.hint) body.push(el("p", "Found while editing; Compile reports it as " + (v.hint === "error" ? "an " : "a ") + v.hint + ".", "drc-insp-rule"));
    if (v.measure && Number.isFinite(v.measure.actual)) {
      const m = v.measure, fmt = x => String(Math.round(x * 1000) / 1000) + (m.unit ? " " + m.unit : "");
      const dl = el("dl", null, "drc-insp-values");
      dl.append(el("dt", "Actual"), el("dd", fmt(m.actual), "drc-insp-actual"));
      if (Number.isFinite(m.required)) dl.append(el("dt", "Required"), el("dd", (m.limit === "max" ? "≤ " : "≥ ") + fmt(m.required)));
      body.push(dl);
    }
    const objs = !isAsm && d ? v.objects.filter(o => (o.doc ?? d.id) === d.id) : [];
    if (isAsm && v.places?.length) {
      const ul = el("ul", null, "drc-insp-objects");
      for (const pl of v.places) { const li = el("li"); li.append(el("span", placeLabel(p, pl))); ul.append(li); }
      body.push(el("h4", "In product", "drc-insp-sub"), ul);
    } else if (objs.length) {
      const ul = el("ul", null, "drc-insp-objects");
      for (const o of objs) {
        const item = d.items.find(i => i.id === o.id), li = el("li"), text = item ? (item.ref || item.text || item.name || item.kind) : o.id;
        if (item) { const b = btn(text, () => selectObject(o.id), "drc-insp-object"); b.title = "Select and show " + text; li.append(b); } else li.append(el("span", text));
        ul.append(li);
      }
      body.push(el("h4", "Objects", "drc-insp-sub"), ul);
    }
    const where = d ? v.at.find(a => (a.doc ?? d.id) === d.id)?.point : v.at[0]?.point;
    if (where) body.push(el("p", "At " + where[0].toFixed(2) + ", " + where[1].toFixed(2), "drc-insp-where"));
    if (waivedRec) {
      const from = waivedRec.from ? " in " + waivedRec.from : "";
      const note = waivedRec.note ? ": " + waivedRec.note : "";
      const when = waivedRec.created ? " · " + String(waivedRec.created).slice(0, 10) : "";
      body.push(el("p", "Waived" + from + note + when, "drc-insp-note"));
    }
    const acts = el("div", null, "drc-insp-actions");
    const canWaive = !v.final && (isAsm ? Array.isArray(v.places) && v.places.length > 0 : objs.length > 0);
    if (waivedRec) {
      if (waivedRec.store !== "child") acts.append(btn("Remove Waiver", () => unwaiveProblem(v, waivedRec), "drc-insp-action"));
    } else if (canWaive) {
      acts.append(btn("Waive…", () => waiveProblem(v), "drc-insp-action is-primary"));
    }
    acts.append(btn("Show in Messages", () => showInMessages(v), "drc-insp-action"));
    if (v.source === "erc") acts.append(btn("Options…", () => host.act("erc"), "drc-insp-action"));
    body.push(acts);
    if (v.final) body.push(el("p", "This problem cannot be waived. Correct it.", "drc-insp-note"));
    body.push(foot(isAsm ? "tab" : "sheet"));
    root.replaceChildren(...body);
  }
  const captureFinding = v => {
    const current = WaffleProjectSession.capture(host, {document: v?.doc != null, revision: true});
    return () => current() && state?.v === v;
  };
  async function unwaiveProblem(v, rec) {
    const current = captureFinding(v), L = globalThis.WaffleLazy;
    let W = globalThis.WaffleWaivers;
    if (!W && L?.modules?.().includes("WaffleWaivers")) {
      try { W = await L.need("WaffleWaivers"); } catch (e) { host.info?.(e.message); return; }
    }
    if (!W || !rec?.id || !current()) return;
    try { Waffle.editOrThrow(host, () => W.remove(host.project(), rec.id), undefined, W.touched(host.project())); }
    catch (e) { host.info?.(e.message); return; }
    host.invalidate?.();
    host.info?.("Waiver removed: the problem is checked again.");
    render(); after();
  }
  // Waive… a schematic or assembly problem: a note (required for assembly), then one undoable edit (project.waivers).
  async function waiveProblem(v) {
    const current = captureFinding(v), L = globalThis.WaffleLazy, isAsm = v.domain === "assembly";
    let UI, DW, W;
    try { [UI, DW, W] = await L.need(["WaffleUIKit", "WaffleDRCWaivers", "WaffleWaivers"]); } catch (e) { host.info?.(e.message); return; }
    if (!current()) return;
    const storeActive = K().problemReport(host.project()).active;
    const at = new Set(v.objects.map(o => o.id));
    const list = isAsm
      ? storeActive.filter(x => x.domain === "assembly" && x.check === v.check)
      : storeActive.filter(x => x.doc === v.doc && x.check === v.check && x.objects?.some(o => at.has(o.id)));
    const targetObjects = () => isAsm
      ? (v.places || []).map(pl => ({doc: null, path: pl.path, id: pl.id}))
      : [v, ...list].flatMap(x => x.objects);
    const changes = DW.waiverEdits(host, targetObjects, {store: () => host.project().waivers,
      hint: () => W.touched(host.project()), document: v.doc != null,
      changed: isAsm ? "The product changed. Open the problem again." : "The schematic changed. Open the problem again."});
    DW.ask(WaffleShell, UI, host, {title: "Waive problem", lead: WaffleFindings.title(v.check) + " · " + WaffleFindings.text(v, host.units?.()), finding: v, list,
      required: isAsm,
      help: isAsm ? "Required for product releases, for example mechanical review accepted the gap." : "Why it is acceptable, for example a test point left open on purpose.",
      commit(note, report, chosen) {
        if (!changes.edit(() => { for (const x of chosen) W.waive(host.project(), x, {note}); }, report)) return false;
        host.invalidate?.(); render(); after();
        host.info?.("Waived: " + WaffleFindings.title(v.check) + (chosen.length > 1 ? " (" + chosen.length + ")" : "") + ". Saved with the project; it is listed for review if its objects change.");
        return true;
      }});
  }
  function render() {
    if (!state) return;
    const root = mount(); if (!root) return;
    if (unified(state.v)) {
      const d = host.doc(), list = state.v.domain === "assembly"
        ? K().problemReport(host.project()).active.filter(x => x.domain === "assembly")
        : d ? navigable(d.id) : [];
      renderProblem(root, state.v, list);
      return;
    }
    const v = state.v, unit = host.units?.() || "mm", d = host.doc();
    if (!d) { closeInspector(); return; }
    const list = navigable(d.id), at = list.indexOf(v);
    const head = el("header", null, "drc-insp-head"), title = el("h3", null, "drc-insp-title");
    const close = closeBtn("Close violation details (Escape)");
    const prev = stepBtn(-1, "Previous violation");
    const next = stepBtn(1, "Next violation");
    prev.disabled = next.disabled = !list.length;
    const count = el("span", v?.waived ? list.length + " active" : list.length ? (at >= 0 ? at + 1 + " of " + list.length : list.length + " left") : "none left", "drc-insp-count");
    if (state.resolved) {
      title.append(badge("Resolved", "ok"), el("span", "Violation cleared"));
      head.append(title, count, prev, next, close);
      root.replaceChildren(head, el("p", "Online DRC no longer reports this violation after the last edit." + (list.length ? " Next shows the next one." : " No violations are left on this board."), "drc-insp-note"));
      return;
    }
    const sev = M()?.severity?.(v) || "error", T = R()?.types?.[v.type], kind = T?.title || v.typeTitle || v.type;
    const chip = badge(SEVERITY[sev], sev);
    title.append(chip, el("span", kind));
    head.append(title, count, prev, next, close);
    const body = [head];
    root.dataset.sev = sev;
    if (v.ruleName && v.ruleName !== kind) body.push(el("p", "Rule: " + v.ruleName, "drc-insp-rule"));
    if (v.ruleSet) body.push(el("p", "Rule set: " + v.ruleSet, "drc-insp-rule"));
    const val = values(v, unit);
    if (val.actual || val.required) {
      const dl = el("dl", null, "drc-insp-values");
      if (val.actual) dl.append(el("dt", v.what ? v.what : "Actual"), el("dd", val.actual, "drc-insp-actual"));
      if (val.required) dl.append(el("dt", "Required"), el("dd", val.required));
      body.push(dl);
    }
    if (v.detail && !(val.actual && val.required)) body.push(el("p", Waffle.units.told(v, "detail", unit), "drc-insp-detail"));
    const objs = objects(v, unit);
    if (objs.length) {
      const ul = el("ul", null, "drc-insp-objects");
      for (const o of objs) {
        const li = el("li");
        if (o.id && d.items.some(i => i.id === o.id)) {
          const b = btn(o.text, () => selectObject(o.id), "drc-insp-object");
          b.title = "Select and show " + o.text;
          li.append(b);
        } else li.append(el("span", o.text));
        ul.append(li);
      }
      body.push(el("h4", "Objects", "drc-insp-sub"), ul);
    }
    const where = v.at || v.otherAt;
    if (where) { const f = x => { try { return R().units.format(x, unit); } catch { return x.toFixed(3); } }; body.push(el("p", "At " + f(where[0]) + ", " + f(where[1]), "drc-insp-where")); }
    if (v.waived) body.push(el("p", "Waived" + (v.waived.note ? ": " + v.waived.note : "") + (v.waived.created ? " · " + String(v.waived.created).slice(0, 10) : ""), "drc-insp-note"));
    // Actions: Fix and Waive… first, one click away.
    const acts = el("div", null, "drc-insp-actions"), fixable = !v.waived && !!F()?.hasFix?.(v);
    if (fixable) {
      const fix = btn(state.fixes ? "Hide Fixes" : "Fix…", () => toggleFixes(), "drc-insp-action is-primary");
      fix.title = "Suggested fix: " + (F().fixLabel?.(v) || "") + ". Previewed on the board before it is applied.";
      fix.setAttribute("aria-expanded", String(!!state.fixes));
      acts.append(fix);
    }
    if (v.waived) acts.append(btn("Remove Waiver", () => unwaive(v), "drc-insp-action"));
    else if (v.id || v.otherId || v.copper) acts.append(btn("Waive…", () => waive(v), "drc-insp-action"));
    acts.append(btn("Show in Messages", () => showInMessages(v), "drc-insp-action"), btn("Rules…", () => host.act("rules"), "drc-insp-action"));
    body.push(acts);
    if (state.fixes) body.push(state.fixes);
    else if (!fixable && !v.waived) body.push(el("p", "No automatic fix for this rule. Move or resize the objects, or waive it if it is acceptable.", "drc-insp-note"));
    body.push(foot("board"));
    root.replaceChildren(...body);
  }
  function toggleFixes() {
    if (state.fixes) { state.fixes = null; FU()?.clearPreview?.(); render(); return; }
    let p = null;
    try { p = FU()?.panel?.(host, state.v); } catch (e) { host.info?.(e.message); }
    if (!p) { host.info?.("No automatic fix applies to this violation."); return; }
    state.fixes = p; render();
    state.el?.querySelector(".drc-fix-button")?.focus({preventScroll: true});
  }
  function selectObject(id) {
    const d = host.doc(), item = d?.items?.find(i => i.id === id);
    if (!item) return;
    host.select?.([id], id);
    const b = C().itemBox?.(d, host.defs(), item);
    if (b) host.zoomTo?.(C().grow(b, Math.max(1, .3 * Math.max(b[2] - b[0], b[3] - b[1]))));
  }
  async function waive(v) {
    const current = captureFinding(v), L = globalThis.WaffleLazy;
    if (!globalThis.WaffleDRCWaivers && L?.modules?.().includes("WaffleDRCWaivers")) { try { await L.need("WaffleDRCWaivers"); } catch (e) { host.info?.(e.message); return; } }
    if (current() && host.doc()) globalThis.WaffleDRCWaivers?.waiveDialog?.(host, v, () => { V()?.refresh?.(); after(); }, V()?.violations?.(host.doc().id));
  }
  function unwaive(v) {
    const W = globalThis.WaffleDRCWaivers, d = host.doc();
    if (!W || !d || !v.waived?.id) return;
    host.edit(() => W.remove(d, v.waived.id), undefined, W.touched(d));
    V()?.refresh?.();
    host.info?.("Waiver removed: the violation is checked again.");
    after();
  }
  function showInMessages(v) {
    const current = captureFinding(v), ctx = host.messageContext?.(), L = globalThis.WaffleLazy;
    const go = () => {
      if (!current()) return;
      const Ms = globalThis.WaffleMessages;
      if (Ms?.revealProblem?.(v, ctx)) return;
      if (unified(v)) Ms?.open?.(ctx, {view: "problems"}); else host.act(Ms ? "drc" : "messages");
    };
    if (globalThis.WaffleMessages || !L?.need) go(); else L.need("WaffleMessages").then(go, e => host.info?.(e.message));
  }

  // ------------------------------------------------------------------ state
  function open(h, v, {fly = false} = {}) {
    host ||= h;
    if (!v || (host.doc()?.kind !== "pcb" && !unified(v))) return false;
    if (state?.v !== v) { FU()?.clearPreview?.(); if (state) state.fixes = null; }
    state = {...(state || {}), v, resolved: false, fixes: state?.v === v ? state.fixes : null};
    if (unified(v)) { globalThis.WaffleSchMarkers?.focus?.(v); if (fly) { const p = v.at[0]?.point; if (p) host.zoomTo?.([p[0] - 8, p[1] - 8, p[0] + 8, p[1] + 8]); } }
    else { V()?.focus?.(v); if (fly) M()?.fly?.(host, v); }
    render();
    listen(true);
    return true;
  }
  function closeInspector({reason = ""} = {}) {
    if (!state) return false;
    FU()?.clearPreview?.();
    state.el?.remove();
    if (state.hidRight && !document.body.classList.contains("hide-right")) host.act?.("toggle-right");
    state = null;
    V()?.focus?.(null); globalThis.WaffleSchMarkers?.focus?.(null);
    listen(false);
    if (reason === "escape") host.info?.("Violation details closed.");
    return true;
  }
  // Messages row chosen while the inspector is open: show that violation.
  function follow(h, v) { if (state && v && v !== state.v && !v.waived) open(h, v); }
  // After a fix, waiver or edit: find the violation again (online DRC replaced its object).
  let timer = 0;
  function after() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!state) return;
      const d = host.doc();
      if (unified(state.v)) {
        const rep = K().problemReport(host.project());
        const pool = state.v.domain === "assembly"
          ? rep.active.concat(rep.waived).filter(x => x.domain === "assembly")
          : d ? navigable(d.id).concat(rep.waived.filter(x => x.doc === d.id)) : rep.active.concat(rep.waived);
        const found = pool.find(x => x.key === state.v.key);
        if (found) { state.v = found; state.resolved = false; } else state.resolved = true;
        if (state.v.domain !== "assembly") globalThis.WaffleSchMarkers?.focus?.(found || null);
        render(); return;
      }
      if (d?.kind !== "pcb") { closeInspector(); return; }
      const pool = state.v?.waived ? V()?.waived?.(d.id) || [] : V()?.violations?.(d.id) || [];
      const found = relocate(state.v, pool);
      FU()?.clearPreview?.(); state.fixes = null;
      if (found) { state.v = found; state.resolved = false; V()?.focus?.(found); }
      else { state.resolved = true; V()?.focus?.(null); }
      render();
    }, 260);
  }
  function step(dir) {
    const h = host || globalThis.WaffleNavHost; host ||= h;
    const d = h?.doc?.();
    if (state?.v?.domain === "assembly" || (!d && K()?.hasAssemblyRows?.(h?.project?.()))) {
      const list = K().problemReport(h.project()).active.filter(x => x.domain === "assembly");
      if (!list.length) { h.info?.("No assembly problems."); if (state) { state.resolved = true; render(); } return null; }
      const cur = state && !state.resolved ? state.v : null;
      let i = cur ? list.findIndex(x => x.key === cur.key) : -1;
      i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
      open(h, list[i], {fly: false});
      h.info?.("Problem " + (i + 1) + " of " + list.length + ": " + WaffleFindings.text(list[i], h.units?.()));
      return list[i];
    }
    if (d?.kind === "schematic") {
      const list = navigable(d.id);
      if (!list.length) { h.info?.(K() ? "No problems on this sheet." : "Compile the project[ ({compile})] to check this sheet."); if (state) { state.resolved = true; render(); } return null; }
      const cur = state && !state.resolved ? state.v : globalThis.WaffleSchMarkers?.focused?.();
      let i = cur ? list.findIndex(x => x.key === cur.key) : -1;
      i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
      open(h, list[i], {fly: true});
      h.info?.("Problem " + (i + 1) + " of " + list.length + ": " + WaffleFindings.text(list[i], h.units?.()));
      return list[i];
    }
    if (d?.kind !== "pcb") { h?.info?.("Open a schematic sheet or a PCB layout to step through its problems."); return null; }
    const list = navigable(d.id);
    if (!list.length) { h.info?.(V()?.enabled?.() === false ? "No violations listed. Run the design rule check[ ({drc})]." : "No rule violations on this board."); if (state) { state.resolved = !state.v?.waived; render(); } return null; }
    const cur = state && !state.resolved ? state.v : V()?.focused?.();
    let i = cur ? list.indexOf(relocate(cur, list)) : -1;
    i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
    open(h, list[i], {fly: true});
    h.info?.("Violation " + (i + 1) + " of " + list.length + ": " + (M()?.statusText?.(list[i], h.units?.() || "mm", {hint: false}) || list[i].type));
    return list[i];
  }

  // ------------------------------------------------------------------ events
  let listening = false;
  function onKey(e) {
    if (!state || e.key !== "Escape" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector("dialog[open], .drc-fix-pop, .nav-menu")) return;
    const t = e.target, inMe = state.el?.contains(t);
    if (!inMe && t?.closest?.("input,textarea,select,[contenteditable=true]")) return;
    // Escape belongs first to the tool in use, to what it has under way and to a mode (editor.js liveTools).
    if (!inMe && host.takesEscape?.()) return;
    e.preventDefault(); e.stopPropagation();
    closeInspector({reason: "escape"});
    if (inMe) host.canvas?.()?.focus?.();
  }
  function listen(on) {
    if (typeof document === "undefined" || on === listening) return;
    listening = on;
    if (on) document.addEventListener("keydown", onKey, true); else document.removeEventListener("keydown", onKey, true);
  }
  function attach(h) {
    host = h;
    host.registerAction("drc-next", () => step(1));
    host.registerAction("drc-prev", () => step(-1));
    host.on?.("change", () => { if (state) after(); });
    host.on?.("document", () => { if (state) closeInspector(); });
  }
  globalThis.WaffleNavCommon?.ready?.(attach);

  return Object.freeze({open, close: closeInspector, follow, step, next: () => step(1), prev: () => step(-1), relocate, values, objects, navigable,
    current: () => state?.v || null, isOpen: () => !!state, attach});
})();
