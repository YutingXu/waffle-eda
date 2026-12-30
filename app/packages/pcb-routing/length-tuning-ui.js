"use strict";
// Length tuning user interface: the Length tuning manager (matched-length groups, targets, auto-tune, placed meanders
// and CSV export), the tuning tools with their Tab dialog, and a placed meander's handles, commands and Properties
// section. The engine is WaffleLength (length-tuning.js), which the workers and the MCP server load without this file;
// app/lazy.js loads this file after it.
//   open(ctx)                                            the manager
//   properties(options, {unit, apply, closed, current})  the live pattern's settings
//   inspector(panel, ctx)                                a placed meander in Properties
//   inspectSelection(panel, items)                       the one that the selected copper (items) belongs to
//   tuning()                                             the pattern being tuned: {net, mode, overlay}, or null
if (!globalThis.WaffleLength && typeof require === "function") require("./length-tuning.js");
globalThis.WaffleLengthUI = (() => {
  const {STYLES: STYLE_NAMES, ROUNDINGS, MIN_AMPLITUDE, roundingOf, supportsStyle, supportsSides, supportsMiter, supportsRounding,
    evaluate, setTargetFromLongest, targetsHint, invalidate, autoTune, csv, applyPlan, planHint, hasPlanChanges, touchedOf,
    meanderById, meanderItems, meanderStatus, retune, removeMeanderPlan} = globalThis.WaffleLength;

  // Applies a plan in one undo step. False when the edit was refused.
  function commit(ctx, doc, plan, label) {
    const touched = touchedOf(doc, plan);
    return ctx.edit(() => applyPlan(doc, plan, touched), label, planHint(doc, touched)) !== false;
  }
  // What a change leaves selected: the meander's copper, or what took its place.
  function left(doc, plan, id) {
    const def = meanderById(doc, id);
    return (def ? meanderItems(doc, def) : plan.add?.length ? plan.add : plan.modify || []).map(i => i.id);
  }
  // Changes a placed meander and says what became of it. Returns whether it did.
  function change(ctx, plan, label, id, done, none) {
    const why = plan.failed?.[0]?.reason, made = hasPlanChanges(plan), text = why || (made ? done : none);
    if (made) {
      if (!commit(ctx, ctx.doc, plan, label)) return false;
      ctx.select?.(left(ctx.doc, plan, id));
    }
    if (text) ctx.info?.(text);
    return made;
  }

  // ------------------------------------------------------------------ manager dialog
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(text, fn, title) { return WaffleUI.nativeButton(text, fn, null, title, {variant: "quiet", size: "sm"}); }
  globalThis.WaffleI18n?.scope?.(".length-dialog, .length-properties", ["tuning"]);
  // A number with its unit inside the box; the input is .input of the returned node.
  function unitField(K, label, unit, value) {
    const box = K.field({value: value ?? "", unit, label});
    box.input = box.querySelector("input");
    return box;
  }
  function miterInput(K, value) {
    const box = unitField(K, "Mitre", "%", String(Math.round(100 * (value ?? .5)))), input = box.input;
    input.type = "number"; input.dataset.numericUnit = "%"; input.min = "0"; input.max = "100"; input.step = "any"; input.required = true;
    return box;
  }
  // A field's error replaces its help in the row (.ui-prop-error) until the next edit.
  function fieldError(input, message) {
    const row = input.closest(".ui-prop-row"), line = el("span", message, "ui-prop-error");
    input.setAttribute("aria-invalid", "true");
    row.append(line);
    input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); line.remove(); }, {once: true});
    input.focus();
  }
  // The tuner's Tab dialog: the live pattern's settings, applied with Apply. current: whether it is still wanted once
  // its controls have loaded.
  async function properties(options, {unit, apply, closed, current}) {
    const K = await WaffleLazy.need("WaffleUIKit"), fields = {}, rows = [];
    if (current && !current()) return;
    function field(label, key, choices) {
      let box;
      if (choices) box = fields[key] = K.select(choices.map(c => [c.value, c.label]), {value: String(options[key] ?? (key === "sides" ? 1 : 0)), label});
      else if (key === "miter") { box = miterInput(K, options.miter); fields[key] = box.input; }
      else {
        box = unitField(K, label, unit, options[key] == null ? "" : String(globalThis.Waffle.units.value(options[key], unit)));
        fields[key] = box.input; box.input.dataset.unit = unit;
      }
      rows.push(K.propRow(label, box));
    }
    field("Pattern", "style", options.styles);
    if (!options.phase) field("Sides", "sides", [{value: "1", label: "One-sided"}, {value: "2", label: "Two-sided"}]);
    const lengths = options.phase ? [["distance", "Compensation distance"], ["tolerance", "Tolerance"]] :
      [["target", "Target length"], ["tolerance", "Tolerance"], ["amplitude", "Amplitude"], ["gap", "Gap"]];
    for (const [key, label] of lengths) field(label, key);
    if (!options.phase) field("Mitre", "miter");
    if (options.roundings) field("Rounding", "rounding", options.roundings);
    const sync = () => {
      const st = fields.style.value;
      if (fields.sides) fields.sides.disabled = !supportsSides(st);
      if (fields.miter) fields.miter.disabled = !supportsMiter(st);
      if (fields.rounding) fields.rounding.disabled = !supportsRounding(st);
    };
    fields.style.onchange = sync; sync();
    const submit = () => {
      const next = {style: fields.style.value};
      if (fields.sides) next.sides = +fields.sides.value;
      if (fields.miter && !fields.miter.disabled) next.miter = fields.miter.valueAsNumber / 100;
      if (fields.rounding) next.rounding = +fields.rounding.value;
      for (const [key] of lengths) {
        const text = fields[key].value.trim();
        if (!text) continue;
        const value = globalThis.Waffle.units.parse(text, unit);
        if (!Number.isFinite(value) || value < 0 || (!value && (options.phase || ["amplitude", "gap"].includes(key)))) {
          fieldError(fields[key], "Enter a positive length, such as 0.25 mm or 10 mil.");
          return false;
        }
        next[key] = value;
      }
      apply(next);
    };
    // A form, as on main: one Enter after typing a number applies it.
    WaffleShell.dialog({title: "Length tuning properties", size: "small", labelWidth: 120, className: "length-properties", body: rows, form: true,
      initialFocus: fields.style, onClose: closed,
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Apply", role: "primary", run: submit}]});
  }
  const STATUS = {pass: "Pass", short: "Short", long: "Long", unrouted: "Unrouted", length: "Length rule", skew: "Pair skew"};
  const KINDS = {matched: "Matched Lengths rule", delay: "Matched Delays rule", pairs: "Differential pairs", class: "Net class", custom: "Group"};
  const TONES = {pass: "success", short: "warning", skew: "warning", long: "danger", length: "danger", unrouted: "danger"};
  // A number and its unit, a non-breaking space between them; the sign of a difference with a true minus.
  const amount = (value, prec, unit, signed) => (signed && value >= 0 ? "+" : "") + value.toFixed(prec).replace("-", "−") + " " + unit;
  // A table of rows under a section head: headers (a number column is [label, true]) and its cells.
  function table(headers, rows) {
    const t = el("table", null, "ui-table"), head = el("tr"), body = el("tbody");
    for (const h of headers) { const [label, number] = [].concat(h), th = el("th", label); if (number) th.className = "is-number"; head.append(th); }
    const thead = el("thead"); thead.append(head);
    body.append(...rows); t.append(thead, body);
    return t;
  }
  const hidden = text => { const th = el("th"); th.append(el("span", text, "visually-hidden")); return th; };
  function cell(text, number, title) { const td = el("td", text); if (number) td.className = "is-number"; if (title) td.title = title; return td; }
  const lengthText = (mm, unit, signed) => (signed && mm >= 0 ? "+" : "") + Waffle.units.readout(mm, unit).replace("-", "−");
  // The section head's muted meta before its actions (kind, target, result).
  const meta = text => el("span", text, "ui-split-meta");
  async function open(ctx) {
    const board = () => Waffle.currentBoard(ctx.project, ctx.doc);
    if (!board()) { ctx.info?.("Open a board layout first."); return; }
    const K = await WaffleLazy.need("WaffleUIKit");
    if (ctx.isCurrent?.() === false) return;
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter nets or groups"; search.setAttribute("aria-label", "Filter nets or groups");
    const style = K.select(Object.entries(STYLE_NAMES), {label: "Pattern"});
    const unit = () => Waffle.units.normal(ctx.project?.units);
    // The two boxes keep the unit they are labelled with, also when the project's changes.
    const typed = unit(), length = input => Waffle.units.toMm(+input.value, typed) || undefined;
    const amp = unitField(K, "Amplitude", typed), gap = unitField(K, "Gap", typed);
    for (const field of [amp.input, gap.input]) {
      Object.assign(field, {type: "number", step: "any", min: "0"}); field.dataset.numericUnit = typed;
      field.oninput = () => field.setCustomValidity(field.valueAsNumber === 0 ? "Enter a positive length." : "");
    }
    amp.input.value = Waffle.units.reading(1, typed, 1); gap.input.value = Waffle.units.reading(.3, typed, 1);
    const vias = K.checkbox("Via length", {checked: true}), viaBox = vias.querySelector("input");
    const rounding = K.select(ROUNDINGS.map(v => [v, v + " %"]), {label: "Rounding"}); rounding.title = "Corner rounding of sawtooth teeth, 0–50 % in 5 % steps";
    const miter = miterInput(K, .5), sided = K.select([["1", "One-sided"], ["2", "Two-sided"]], {label: "Sides"});
    const syncPattern = () => { rounding.disabled = !supportsRounding(style.value); sided.disabled = !supportsSides(style.value); miter.input.disabled = !supportsMiter(style.value); };
    style.addEventListener("change", syncPattern); syncPattern();
    const phase = K.checkbox("Phase match pairs"), phaseBox = phase.querySelector("input");
    phase.title = "Static phase matching: compensate each pair's skew near the bend that creates it";
    // Two columns of rows, filled across: Pattern beside Amplitude, Sides beside Gap, Mitre beside Rounding.
    const pattern = el("div", null, "length-pattern");
    pattern.append(...[["Pattern", style], ["Amplitude", amp], ["Sides", sided], ["Gap", gap], ["Mitre", miter], ["Rounding", rounding]].map(([label, control]) => K.propRow(label, control)));
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "nets", project: () => ctx.project || globalThis.WaffleNavHost?.project?.(), doc: board, onReady: () => paint(), onAccept: () => paint()});
    const head = K.section("Meander pattern", {}, pattern);
    const report = el("div"); report.setAttribute("aria-live", "polite");
    let evaluated = [], evalCache = null, placedCache = null, searchTimer = 0, d = null, body = [], status = "";
    const opts = () => ({vias: viaBox.checked, unit: unit(), revision: ctx.revision?.(), project: ctx.project});
    const cacheKey = () => (ctx.revision?.() ?? board().items?.length ?? 0) + "|" + viaBox.checked;
    const clearEvalCache = () => { evalCache = null; placedCache = null; };
    function locate(m) { if (!m.id) return; d.close(); ctx.locate?.(m.id, m.at); }
    // The result of a tune or a meander edit: a sentence and the members it could not fix.
    function say(text, failures) {
      const body = el("div"); body.append(el("p", text));
      if (failures.length) { const ul = el("ul"); for (const f of failures.slice(0, 60)) ul.append(el("li", f)); body.append(ul); }
      report.replaceChildren(K.notice({tone: failures.length ? "warning" : undefined, text: body}));
    }
    const targets = button("Set group targets", () => { ctx.edit(() => setTargetFromLongest(board(), ctx.defs, null, opts()), undefined, targetsHint(board())); invalidate(board()); paint(); }, "Use the longest length or slowest delay in each group");
    const tuneAll = button("Auto-tune all", () => runTune(null));
    function paint() {
      const ck = cacheKey();
      if (!evalCache || evalCache.key !== ck) {
        evaluated = evaluate(board(), ctx.defs, opts());
        evalCache = {key: ck, data: evaluated};
      } else {
        evaluated = evalCache.data;
      }
      targets.disabled = tuneAll.disabled = !evaluated.length;
      const action = document.activeElement?.getAttribute("data-group-action");
      const focusGroup = action && document.activeElement.closest("[data-group]")?.dataset.group;
      const rawQ = search.value.trim(), q = rawQ.toLowerCase(), list = [];
      let focus = null;
      const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, ctx.project || globalThis.WaffleNavHost?.project?.(), board(), {defs: ctx.defs, domain: "nets"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      let visible = 0, members = 0, fails = 0;
      for (const g of evaluated) {
        const rows = g.members.filter(m => {
          if (!rawQ) return true;
          if (useQuery) return (m.nets?.length ? m.nets : [m.name]).some(n => qf.matchesNet(n));
          return g.name.toLowerCase().includes(q) || m.name.toLowerCase().includes(q);
        });
        if (!rows.length) continue;
        visible++; members += rows.length; fails += rows.filter(m => m.status !== "pass").length;
        const timed = g.basis === "delay", measured = (value, signed) => timed ? amount(value, 2, "ps", signed) : lengthText(value, unit(), signed);
        const target = timed ? g.targetDelay : g.target, tolerance = timed ? g.delayTolerance : g.tolerance;
        const fromMax = button(timed ? "Target from slowest" : "Target from longest", () => { ctx.edit(() => setTargetFromLongest(board(), ctx.defs, [g.key], opts()), undefined, targetsHint(board())); invalidate(board()); clearEvalCache(); paint(); }, "Store this group's largest measured value as its target");
        const tuneGroup = button("Tune group", () => runTune([g.key]), "Add patterns to every short member of this group");
        fromMax.dataset.groupAction = "target"; tuneGroup.dataset.groupAction = "tune";
        const trs = rows.slice(0, 400).map(m => {
          const row = el("tr"); row.dataset.status = m.status;
          const name = el("td"); name.append(el("span", m.name)); if (m.kind === "xsignal") name.append(el("small", " xSignal · " + m.nets.join(" → ")));
          const layers = Object.entries(m.layers).map(([k, v]) => k + " " + Waffle.units.readout(v, unit(), 2)).join(", ");
          const st = el("td"), badge = K.badge(STATUS[m.status] || m.status, TONES[m.status]); badge.dataset.status = m.status;
          if (m.note) badge.title = m.note;
          st.append(badge);
          const loc = el("td"), acts = el("span", null, "ui-row-actions"); acts.dataset.reveal = "";
          acts.append(K.iconButton("locate", "Show " + m.name + " on the board", {size: "sm", run: () => locate(m)})); loc.append(acts);
          row.append(name, cell(m.unrouted ? "—" : lengthText(m.length, unit()), true, layers + (m.mode === "total" ? " · total routed copper" : "")),
            cell(m.unrouted ? "—" : measured(timed ? m.deltaDelay : m.delta, true), true), cell(m.unrouted ? "—" : amount(m.delay, 2, "ps"), true),
            cell(String(m.vias), true), st, loc);
          return row;
        });
        const tbl = table(["Member", ["Length", true], ["Δ target", true], ["Delay", true], ["Vias", true], "Status"], trs);
        tbl.querySelector("thead tr").append(hidden("Locate"));
        const box = K.section(g.name, {actions: [meta((KINDS[g.kind] || "Group") + " · target " + measured(target) + " ±" + measured(tolerance) + " · " + (g.fails ? g.fails + " failing" : "all pass")), fromMax, tuneGroup]}, tbl);
        box.dataset.group = g.key;
        if (rows.length > 400) box.append(el("p", "Showing 400 of " + rows.length + " members. Filter to narrow the list.", "ui-section-note"));
        list.push(box);
        if (focusGroup === g.key) focus = action === "tune" ? tuneGroup : fromMax;
      }
      const applyMeanderEdit = (p, label, okMsg) => {
        report.replaceChildren();
        const changed = hasPlanChanges(p);
        if (changed) {
          if (!commit(ctx, board(), p, label)) return;
          invalidate(board());
          clearEvalCache();
          paint();
        }
        if (p?.failed?.length || !changed) {
          const msg = p?.failed?.[0]?.reason || "No meander changes could be applied.";
          say(msg, (p?.failed || []).map(f => (f.name || f.id) + ": " + f.reason));
          ctx.info?.(msg);
        } else if (okMsg) ctx.info?.(okMsg);
      };
      if (!placedCache || placedCache.key !== ck) {
        placedCache = {key: ck, data: meanderStatus(board(), ctx.defs, {project: ctx.project})};
      }
      const allPlaced = placedCache.data;
      const placed = allPlaced.filter(m => {
        if (!rawQ) return true;
        if (useQuery) return [m.net, m.partner].filter(Boolean).some(n => qf.matchesNet(n));
        return m.name.toLowerCase().includes(q) || m.net.toLowerCase().includes(q) ||
          (m.partner && m.partner.toLowerCase().includes(q)) || (STYLE_NAMES[m.style] || m.style || "").toLowerCase().includes(q);
      });
      if (placed.length) {
        const sub = placed.length === allPlaced.length
          ? placed.length + " editable tuning object" + (placed.length === 1 ? "" : "s")
          : placed.length + " of " + allPlaced.length + " editable tuning object" + (allPlaced.length === 1 ? "" : "s");
        const regenerate = button("Regenerate all", () => {
          const ids = placed.map(x => x.id);
          applyMeanderEdit(retune(board(), ctx.defs, ids, {project: ctx.project, unit: unit()}), "Regenerate meanders", "Regenerated placed meanders");
        }, "Regenerate all visible placed meanders");
        const trs = placed.map(m => {
          const r = el("tr"), stTd = el("td"), actTd = el("td"), acts = el("span", null, "ui-row-actions"); acts.dataset.reveal = "";
          stTd.append(K.badge(m.stale ? "Stale" : "Up to date", m.stale ? "warning" : "success"));
          acts.append(
            K.button("Regenerate", {size: "sm", run: () => applyMeanderEdit(retune(board(), ctx.defs, [m.id], {project: ctx.project, unit: unit()}), "Regenerate meander", "Regenerated meander")}),
            K.button("Remove", {size: "sm", run: () => applyMeanderEdit(removeMeanderPlan(board(), [m.id]), "Remove meander", "Meander removed")}));
          actTd.append(acts);
          r.append(cell(m.name), cell(m.partner ? m.net + " / " + m.partner : m.net), cell(STYLE_NAMES[m.style] || m.style),
            cell(lengthText(m.added || 0, unit()), true), stTd, actTd);
          return r;
        });
        const tbl = table(["Meander", "Net", "Style", ["Added", true], "Status"], trs);
        tbl.querySelector("thead tr").append(hidden("Actions"));
        list.push(K.section("Placed meanders", {actions: [meta(sub), regenerate]}, tbl));
      }
      if (!list.length) list.push(K.section("Length groups", {}, K.empty({text: q ? "No matching nets." : "No length groups. Add Matched Lengths rules, differential pairs, net classes or xSignals to compare lengths."})));
      // Each group is a section of the body, so sections keep the library's spacing.
      body = [head, ...list, report];
      status = visible + " group" + (visible === 1 ? "" : "s") + " · " + WaffleI18n.plural(members, "member") + " · " + (!visible ? "nothing to measure" : fails ? fails + " failing" : "all within tolerance");
      d?.update({body, status});
      focus?.focus();
    }
    async function runTune(keys) {
      const fields=globalThis.WaffleNumericFields;
      if(fields?.pending(d) && !await fields.flush(d))return;
      for (const field of [amp.input, gap.input, miter.input]) if (!field.disabled && !field.reportValidity()) return;
      const res = autoTune(board(), ctx.defs, {...opts(), keys, requireAll: !!keys, style: style.value, amplitude: length(amp.input), gap: length(gap.input),
        sides: +sided.value, miter: miter.input.valueAsNumber / 100, rounding: +rounding.value || 0, ...(phaseBox.checked ? {phase: {tolerance: .025, distance: 5}} : {})});
      const netCount = new Set(touchedOf(board(), res.plan).map(i => i.net)).size;
      if (hasPlanChanges(res.plan) && !commit(ctx, board(), res.plan, "Tune matched group")) return;
      invalidate(board());
      clearEvalCache();
      const result = keys && res.failed.length ? "Group unchanged" + Waffle.locks.kept(res.locked.length) + "." : "Tuned " + netCount + " net" + (netCount === 1 ? "" : "s") + Waffle.locks.kept(res.locked.length) + " in " + res.ms.toFixed(0) + " ms.";
      say(result + (res.failed.length ? " " + res.failed.length + " could not be fixed:" : ""), res.failed.map(f => f.group + " · " + f.name + ": " + f.reason));
      paint();
    }
    search.oninput = () => {
      clearTimeout(searchTimer);
      if (globalThis.WaffleQueryFilter?.looksLikeQuery?.(search.value)) searchTimer = setTimeout(paint, 90);
      else paint();
    };
    viaBox.onchange = () => { clearEvalCache(); paint(); };
    paint();
    const exportCsv = async () => { try { await ctx.exportFile?.((board().name || "board") + " lengths.csv", csv(evaluated)); } catch (e) { ctx.info?.(e.message); } return false; };
    // Enter in a field changes it, never closes the manager.
    d = WaffleShell.dialog({title: "Length tuning", size: "large", labelWidth: 120, className: "length-dialog",
      toolbar: [WaffleUI.searchField(search), vias, phase, "->", targets, tuneAll],
      body, status,
      actions: [{label: "Export CSV…", role: "utility", run: exportCsv}, {label: "Close", role: "primary", default: false}],
      onClose: () => { clearTimeout(searchTimer); disposeQF?.(); }});
    return d;
  }

  function inspector(panel, ctx) {
    const ui = ctx.ui || globalThis.WaffleNavHost?.ui;
    if (!ui) return null;
    const doc = ctx.doc, id = ctx.meanderId, def = meanderById(doc, id);
    if (!def) return null;
    const st = meanderStatus(doc, ctx.defs, {project: ctx.project, ids: [id]})[0];
    const fmt = v => Waffle.units.format(v, ctx.units);
    const applyPatch = (patch, label = "Edit meander") => {
      for (const k of ["amplitude", "gap", "miter", "sides", "rounding", "target"]) {
        if (k in patch && !Number.isFinite(patch[k])) {
          ctx.info?.("Enter a valid number.");
          return false;
        }
      }
      if (ctx.guard && !ctx.guard(meanderItems(doc, def).map(i => i.id), label)) return false;
      return change(ctx, retune(doc, ctx.defs, [id], {project: ctx.project, unit: ctx.units, ...patch}), label, id, label + " applied", "Could not update meander");
    };
    const s = ui.section(panel, def.name || "Meander"), row = (k, v) => ui.row(s, k, v);
    const hasField = typeof ui.field === "function";
    const styleVal = def.params?.style || (def.kind === "skew" ? "sawtooth" : "accordion");
    if (hasField && ctx.meanders?.length > 1 && typeof ctx.selectMeander === "function") {
      ui.field(s, "Meander", id, v => ctx.selectMeander(v), {
        values: ctx.meanders.map(m => [m.id, m.name || (m.net ? m.net + " meander" : m.id)])
      });
    }
    row("Net", def.partner ? def.net + " / " + def.partner : def.net || "");
    if (def.added != null) row("Added length", fmt(def.added));
    if (hasField) {
      if (supportsStyle(def.kind)) {
        ui.field(s, "Pattern", styleVal, v => applyPatch({style: v}, "Change meander pattern"),
          {values: Object.entries(STYLE_NAMES)});
      }
      if (supportsSides(styleVal, def.kind)) {
        ui.field(s, "Sides", String(def.params?.sides || 1), v => applyPatch({sides: Number(v)}, "Change meander sides"),
          {values: [["1", "One-sided"], ["2", "Two-sided"]]});
      }
      ui.field(s, "Amplitude", def.params?.amplitude ?? 1, v => applyPatch({amplitude: v}, "Resize meander amplitude"), {length: true, min: MIN_AMPLITUDE});
      ui.field(s, "Gap", def.params?.gap ?? 0.3, v => applyPatch({gap: v}, "Change meander gap"), {length: true, min: 0.05});
      if (supportsRounding(styleVal, def.kind)) {
        ui.field(s, "Rounding", String(roundingOf(def.params?.rounding)), v => applyPatch({rounding: Number(v)}, "Change meander rounding"),
          {values: ROUNDINGS.map(r => [String(r), r + " %"])});
      } else if (supportsMiter(styleVal, def.kind)) {
        ui.field(s, "Miter (%)", Math.round((def.params?.miter ?? 0.5) * 100), v => applyPatch({miter: Math.max(0, Math.min(1, v / 100))}, "Change meander miter"),
          {number: true, numericUnit: "%", step: 1, min: 0, max: 100});
      }
      if (def.params?.target != null) {
        ui.field(s, "Target", def.params.target, v => applyPatch({target: v}, "Retune meander target"), {length: true, min: 0.01});
      }
    } else {
      row("Pattern", STYLE_NAMES[styleVal] || styleVal || "Accordion");
      if (def.params?.amplitude != null) row("Amplitude", fmt(def.params.amplitude));
      if (def.params?.gap != null) row("Gap", fmt(def.params.gap));
    }
    row("Source", def.source?.origin === "altium" && def.sig == null ? "Altium SmartUnion" : st?.stale ? "Changed — regenerate" : "Up to date");
    const actBtns = [];
    if (ctx.startRetune) {
      actBtns.push(ui.button("Retune…", () => ctx.startRetune(id)));
    }
    actBtns.push(
      ui.button("Regenerate", () => applyPatch({}, "Regenerate meander")),
      ui.button("Remove meander", () => {
        if (ctx.guard && !ctx.guard(meanderItems(doc, def).map(i => i.id), "Remove meander")) return;
        change(ctx, removeMeanderPlan(doc, [id]), "Remove meander", id, "Meander removed");
      })
    );
    const acts = el("div", null, "inspect-actions"); acts.append(...actBtns);
    s.append(acts);
    return s;
  }

  // ------------------------------------------------------------------ on the board
  // Interactive length tuning (Route menu, T R / T I): the first click picks a track segment, moving previews the
  // meander, the second click commits it as one undo step. A placed one has handles while its copper is selected.
  const TOOLS = {"length-tune": {}, "length-tune-pair": {pair: true}, "length-tune-skew": {pair: true, skew: true}, "length-tune-phase": {pair: true, phase: true}};
  const prefs = {style: "accordion"};
  // session: the pattern being tuned, moved to `at`, its lengths told in the unit `reads`; one taken up again stays as it is until the pointer leaves there.
  // handle: the one being dragged. current: the meander last pointed at, of the several that the selected copper can
  // belong to.
  let H, session = null, at = null, reads, handle = null, current = null, asked = null;
  const tell = r => { if (r?.gauge?.text) H.info(r.gauge.text); };
  const holds = s => s && (() => s.copper(H.doc()));
  const basis = () => ({revision: H.revision(), project: H.project(), unit: H.units()});
  const guard = def => WafflePCBEdit.guardLocked(meanderItems(H.doc(), def).map(i => i.id));
  const context = more => ({get doc() { return H.doc(); }, defs: H.defs(), project: H.project(), units: H.units(), ui: H.ui,
    edit: H.edit, info: H.info, select: ids => H.select(ids), guard: WafflePCBEdit.guardLocked, ...more});
  function follow(p = H.pointer()) {
    if (reads !== H.units()) session.readIn(reads = H.units());
    if (!p || at && at[0] === p[0] && at[1] === p[1]) return;
    at = p; tell(session.move(p));
  }
  function start(s) { session = s; at = null; reads = H.units(); H.addLiveTool(live); H.redraw(); }
  function drop() { session = null; H.redraw(); return H.info("Length tuning cancelled."); }
  function click(p, {middle = false} = {}) {
    const doc = H.doc(), tool = H.tool(), point = H.pointer() || p;
    if (session) {
      if (!middle) follow(point);
      const plan = session.commit(), used = session.properties(), changed = new Set([...(plan.remove || []), ...(plan.modify || []).map(m => m.id)]);
      const chosen = H.selection().some(id => changed.has(id));
      session = null;
      for (const k of ["style", "amplitude", "gap", "miter", "sides", "rounding"]) if (used[k] != null && !(used.phase && k === "style")) prefs[k] = used[k];
      if (hasPlanChanges(plan) && commit(H, doc, plan, "Length tuning") && chosen) H.select(left(H.doc(), plan, plan.meanders?.set?.[0]?.id));
      H.info("Click another track to tune, or Escape to finish."); H.redraw(); return;
    }
    const item = H.trackHit(point);
    if (!item) { H.info("Click a track to tune."); return; }
    const placed = !TOOLS[tool].phase && WaffleLength.meanderOfItem(doc, item, point, true);
    if (placed) { startRetune(placed); return; }
    const partner = !TOOLS[tool].pair ? null : TOOLS[tool].phase ? item.net : WaffleLength.pairPartner(doc, item.net, H.project())?.partner;
    if (!WafflePCBEdit.guardLocked([item.id, ...(partner ? doc.items.filter(t => t.kind === "track" && t.net === partner && t.layer === item.layer).map(t => t.id) : [])])) return;
    try { start(WaffleLength.begin(doc, H.defs(), {trackId: item.id, at: point, ...TOOLS[tool], ...basis(), ...prefs})); follow(point); }
    catch (e) { session = null; H.info(e.message); }
  }
  function startRetune(id) {
    H.settle();
    const doc = H.doc(), def = meanderById(doc, id), tool = "length-tune" + (["pair", "skew"].includes(def.kind) ? "-" + def.kind : ""), ids = H.selection();
    if (!guard(def)) return;
    let s;
    try { s = WaffleLength.begin(doc, H.defs(), {meanderId: id, ...TOOLS[tool], ...basis()}); }
    catch (e) { H.info(e.message); return; }
    if (H.setTool(tool) === false) return;
    H.select(ids); start(s); at = H.pointer();
    H.info("Move cursor to retune meander; click to commit[, {length-properties} for properties], Escape to cancel.");
  }
  function key(k) {
    follow();
    const r = session.key(k);
    if (r?.properties) openProperties(r.properties); else { tell(r); H.redraw(); }
  }
  // Of several requests while its controls load, only the last opens the dialog, and none once the tuning has ended.
  function openProperties(options) {
    const s = session, mine = asked = {};
    properties(options, {unit: H.units(), current: () => asked === mine && session === s, closed: () => H.canvas().focus(),
      apply(values) { if (session === s) { follow(); tell(s.set(values)); H.redraw(); } }}).catch(e => H.info(e.message));
  }
  const live = {name: "length tuning", live: () => !!session, back: drop, finish: drop, cancel: drop, enter: click,
    get tool() { const t = H.tool(); return TOOLS[t] ? t : "length-tune"; },
    get holds() { return holds(session); },
    get commands() { return session && {"length-key": key}; }};

  // The meander of the selected copper that Properties and the commands take.
  function pointed(items) {
    const list = meandersOf(items);
    return list.includes(current) ? current : list[0];
  }
  const meandersOf = items => WaffleLength.meandersOfSelection(H.doc(), new Set(H.selection()), items);
  function inspectSelection(panel, items) {
    const doc = H.doc();
    inspector(panel, context({meanderId: pointed(items), meanders: meandersOf(items).map(id => meanderById(doc, id)),
      selectMeander(id) { current = id; H.inspect(); H.redraw(); }, startRetune}));
  }
  const plain = e => !e?.shiftKey && !e?.ctrlKey && !e?.metaKey;
  const handleAt = (p, scale) => H.doc().lengthTuning?.meanders?.length && H.selection().length ? WaffleLength.resizeAt(H.doc(), H.selection(), p, 7 / scale) : null;
  // The arrows of a handle, along the meander or across it, as the view shows it.
  function arrows({handle, def}) {
    const [a, b] = [def.source.a, def.source.b].map(p => H.view().worldToScreen(p));
    const turn = Math.round(Math.atan2(b[1] - a[1], b[0] - a[0]) / (Math.PI / 4)) + (handle === "amplitude" ? 2 : 0);
    return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][(turn + 8) % 4];
  }
  function release() { handle = null; H.clearCursor("length-tuning"); H.redraw(); }
  const held = {name: "meander resize", drag: true, live: () => !!handle, get holds() { return holds(handle?.session); },
    at(p, scale, e) {
      const hit = p && plain(e) && handleAt(p, scale);
      return hit ? {grip: true, cursor: arrows(hit)} : null;
    },
    press(p, e) {
      if (!plain(e) || !H.doc().lengthTuning?.meanders?.length) return false;
      const hit = handleAt(p, H.view().scale()), item = !hit && H.pickAt(p);
      const id = hit ? hit.meanderId : item?.kind === "track" && WaffleLength.meanderOfItem(H.doc(), item, p, true);
      if (id && id !== current) { current = id; if (hit || H.selection().includes(item.id)) H.inspect(); }
      if (!hit) return false;
      if (!guard(hit.def)) return true;
      const session = WaffleLength.beginResize(H.doc(), H.defs(), id, hit.handle, basis());
      if (!session) return false;
      handle = {session, moved: false};
      H.setCursor("length-tuning", arrows(hit), {layer: "gesture"});
      H.info("Drag handle to resize meander. Escape cancels.");
      return true;
    },
    move(p) { handle.moved = true; tell(handle.session.move(p)); },
    drop() {
      const {session, moved} = handle;
      release();
      if (moved) change(context(), session.commit(), "Resize meander", session.meanderId);
    },
    cancel() { release(); return H.info("Move cancelled."); }};

  function command(a) {
    if (H.doc().kind !== "pcb") return;
    H.settle();
    const doc = H.doc(), target = WaffleLength.takeContextTarget(), p = target?.at || H.pointer();
    const id = meanderById(doc, target?.id) ? target.id : WaffleLength.meanderOfSelection(doc, H.selection(), p, true) || pointed();
    if (!id) { H.info("Select a placed meander first."); return; }
    current = id;
    if (a === "meander-retune") { startRetune(id); return; }
    if (!guard(meanderById(doc, id))) return;
    if (a === "meander-remove") change(context(), removeMeanderPlan(doc, [id]), "Remove meander", id, "Meander removed");
    else change(context(), retune(doc, H.defs(), [id], {project: H.project(), unit: H.units()}), "Regenerate meander", id, "Meander regenerated", "Could not regenerate meander");
  }
  function render(doc, info) {
    if (!info.active) return null;
    if (session) follow();
    const s = session || handle?.session, ids = !s && doc.lengthTuning?.meanders?.length ? H.selection() : [];
    return s ? {overlay: (ctx, view) => WaffleLength.draw(ctx, s.overlay(), view)}
      : ids.length ? {overlay: (ctx, view) => WaffleLength.drawSelected(ctx, doc, ids, view)} : null;
  }
  const tuning = () => session && {net: session.net, mode: session.mode, overlay: session.overlay()};
  // What the tool says of its keys, under the names that the pattern has for them.
  const keys = (...names) => ["amplitude", "gap", "miter", "rounding"].map((id, n) => names[n] ? "[ {length-" + id + "-down}/{length-" + id + "-up}: " + names[n] + ".]" : "").join("") + "[ {length-properties} opens the properties.]";
  globalThis.WaffleNavCommon?.ready?.(host => {
    H = host;
    host.addRenderer(render); host.addLiveTool(held); host.addLiveTool(live);
    for (const a of Object.keys(TOOLS)) host.registerAction(a, () => {
      if (host.setTool(a) !== false) host.info(TOOLS[a].phase ? "Click a track of a differential pair: bumps keep it in phase up to the cursor." + keys("distance", "tolerance", "", "rounding")
        : "Click a track to tune its length." + keys("amplitude", "gap", "mitre", "rounding"));
    });
    for (const a of ["meander-retune", "meander-regenerate", "meander-remove"]) host.registerAction(a, () => command(a));
    host.registerAction("phase-tune-static", () => WaffleLength.matchPhase(host.doc(), host.defs(), {project: host.project?.(), rounding: prefs.rounding, edit: host.edit, info: host.info}));
    host.redraw();
  });

  return Object.freeze({open, properties, inspector, inspectSelection, tuning});
})();
