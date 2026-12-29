"use strict";
// Design › Fab profiles… and Apply fab profile…: one window for the fab presets (fab-presets.js: rules, layer stack and
// order files, each value with its source) and the fab profiles (fab-profiles.js: built-in and the user's own). The
// list with the file actions is beside the chosen profile: what applying it changes, and how the board compares now.
globalThis.WaffleFabProfilesUI = (() => {
  const P = () => globalThis.WaffleFabPresets, F = () => globalThis.WaffleFabProfiles;
  const {el, elWithAttributes} = globalThis.WaffleNavCommon;
  const val = x => P().val(x);
  const LIMIT_ROWS = [["track", "Min track"], ["space", "Min spacing"], ["viaDrill", "Min via drill"], ["viaDiameter", "Min via diameter"], ["pthRing", "Min PTH annular ring"],
    ["minHole", "Min hole"], ["npthMin", "Min NPTH"], ["npthSlotMin", "Min unplated slot"], ["pthSlotMin", "Min plated slot"], ["holeToHolePad", "Pad hole to hole"],
    ["edgeClearance", "Copper to routed edge"], ["vScoreClearance", "Copper to V-score"], ["maskWeb", "Min solder mask web"], ["silkWidth", "Min silkscreen line"],
    ["silkHeight", "Min text height"], ["silkToPad", "Silkscreen to pad"], ["drillTolPlus", "Drill tolerance (+)"], ["acidTrapAngle", "Acid-trap angle", v => v + "°"],
    ["bendStatic", "Static bend radius, 1 / 2 / 3+ layers", v => v.join(" / ") + " × thickness"], ["bendDynamic", "Dynamic bend radius, 1 / 2 / 3+ layers", v => v.join(" / ") + " × thickness"], ["viaToBend", "Via to bend zone"],
    ["partToBend", "Component to bend zone"], ["padToBend", "Pad to bend zone"], ["stiffenerToBend", "Stiffener to bend zone"], ["stiffenerBeyondPad", "Stiffener edge beyond pads"]];
  const KIND = {added: ["Added", "success"], changed: ["Changed", "warning"], removed: ["Removed", "danger"], unchanged: ["Unchanged"]};
  const STATUS = {ok: ["OK", "success"], looser: ["Board allows less", "danger"], missing: ["No rule"], differs: ["Differs", "warning"]};
  const CHECK_TONE = {error: "danger", warning: "warning"};
  const count = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
  // Rule fields read as words: diameterMin → "min diameter", holePreferred → "preferred hole".
  const fieldName = f => { const w = String(f).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(" "); if (w.length > 1 && /^(min|max|preferred)$/.test(w[w.length - 1])) w.unshift(w.pop()); return w.join(" "); };
  // A library table: header cells, then rows of cells (text or nodes). Number columns are end-aligned; wide gives the
  // last column, a sentence, the rest of the row.
  function table(head, rows, {numbers = [], wide = true} = {}) {
    const t = el("table", null, "ui-table" + (wide ? " fps-table" : "")), thead = el("thead"), hr = el("tr"), tb = el("tbody");
    head.forEach((h, i) => hr.append(elWithAttributes("th", h, numbers.includes(i) ? "is-number" : null, {scope: "col"})));
    for (const cells of rows) {
      const tr = el("tr");
      cells.forEach((c, i) => { const td = el("td", null, numbers.includes(i) ? "is-number" : null); td.append(c ?? ""); tr.append(td); });
      tb.append(tr);
    }
    thead.append(hr); t.append(thead, tb);
    return t;
  }
  // Every profile once: a preset holds the fab profile made from it.
  function items() {
    const all = F().list();
    return [...P().list().map(p => ({key: "preset:" + p.id, preset: p, profile: all.find(x => x.preset?.id === p.id) || null, name: p.name})),
      ...all.filter(x => !x.preset).map(p => ({key: p.id, preset: null, profile: p, name: p.name}))];
  }
  // What applying a profile changes on the board; nothing is changed. options: {mode, stackup, templates}.
  function planOf(ctx, item, options, unit) {
    const {doc, project} = ctx, profile = item.profile, templates = profile && options.templates ? F().profileTemplates(profile) : [];
    const preset = item.preset ? P().plan(project, doc, item.preset, {defs: ctx.defs, unit, mode: options.mode, stackup: options.stackup}) : null;
    const result = preset ? null : F().applyProfile(doc, profile, {mode: options.mode, project, templates: options.templates});
    const rows = preset ? preset.rules.rows : P().ruleChanges(result.replaced, result.rules.list.filter(r => result.ids.includes(r.id)), unit);
    const has = profile ? F().recorded(doc, profile, templates) : {limits: true, templates: true};
    const recordSame = has.limits && (!preset || preset.recordSame);
    return {preset, result, templates, rows,
      noop: (preset ? preset.noop : rows.every(r => r.kind === "unchanged")) && has.limits && has.templates,
      summary: P().summaryOf({rows}, preset?.stack, recordSame, "profile", has.templates ? [] : [count(templates.length, "via template")])};
  }
  // One undoable edit: the rules, the layer stack of a preset, the via templates and the profile recorded on the board.
  function commit(ctx, item, plan) {
    const {doc, project} = ctx, touched = [];
    Waffle.editOrThrow(ctx, () => {
      if (plan.preset) P().apply(project, doc, plan.preset, {defs: ctx.defs, touched});
      else F().install(doc, plan.result, project);
      if (plan.preset && item.profile) F().record(doc, item.profile, plan.templates);
      touched.push({doc, items: [], fields: true});
    }, "Apply fab profile " + item.name, () => touched);
  }

  // The parts of the chosen profile's detail.
  function detailView(ctx, K, unit) {
    const len = v => v == null ? "—" : P().sizeText(v, unit);
    // A rule's value: a length in the project's unit, any other as it is.
    const fieldText = (type, key, v) => v == null ? "—" : WaffleRules.types[type].fields.find(f => f.key === key).kind === "length" ? len(v) : String(v);
    // A preset names the day its pages were read and what they did not confirm; any other built-in profile is approximate.
    function source({preset: p, profile}, recorded) {
      if (!p) return profile.approximate ? K.notice({tone: "warning", title: "Values are approximate.",
        text: "Built-in profiles summarise published capabilities and change without notice. Check your fab's current capabilities before ordering."}) : null;
      const open = P().unverified(p).length;
      const outdated = recorded?.outdated && recorded.recorded.id === p.id ? " The " + p.vendor + " data was updated (" + recorded.recorded.dataVersion + " → " + p.dataVersion + "). The changes below adopt it." : "";
      return K.notice({tone: "warning", title: "Read from " + p.vendor + "'s pages on " + p.retrieved + ".",
        text: open + " value" + (open === 1 ? " is" : "s are") + " unverified and use conservative defaults (marked ⚠). Check " + p.vendor + "'s current capabilities before ordering." + outdated});
    }
    // The rules: a kind as a badge, changed fields as before → after, the whole rule as the row's tooltip.
    function rules(plan) {
      const t = table(["Rule", "Kind", "Change"], plan.rows.map(r => {
        const what = r.kind !== "changed" ? r.text : el("span");
        if (r.kind === "changed" && !r.diff.length) what.append(K.diff(r.from, r.name));
        else if (r.kind === "changed") r.diff.forEach((x, i) => what.append(i ? ", " : "", fieldName(x.field) + " ", K.diff(fieldText(r.type, x.field, x.from), fieldText(r.type, x.field, x.to))));
        return [r.name, K.badge(...KIND[r.kind]), what];
      }));
      plan.rows.forEach((r, i) => { t.tBodies[0].rows[i].title = r.text; });
      return K.section("Rule changes", {}, t, ...(plan.preset?.board || []).map(b => K.statusLine(b.text, {tone: CHECK_TONE[b.level]})));
    }
    function stack(changed) {
      const name = t => t.split(" · ")[0], rest = t => t.split(" · ").slice(1).join(" · ");
      const content = !changed.ok ? changed.problems.map(m => K.statusLine(m, {tone: "danger"})) : changed.same ? [K.statusLine("Unchanged.")]
        : [table(["Layer", "Change"], changed.changes.map(c => {
          const same = c.from && name(c.from) === name(c.text);
          // A layer that is new or gone reads "—" on its missing side, as a rule field that was not set does.
          return [name(c.text), c.kind === "changed" && c.from ? K.diff(same ? rest(c.from) : c.from, same ? rest(c.text) : c.text)
            : c.kind === "removed" ? K.diff(rest(c.text) || c.text, null) : K.diff(null, rest(c.text) || c.text)];
        }))];
      return K.section("Layer stack changes", {}, ...content);
    }
    // The board as it is now against the profile. It meets the profile only when nothing below is found.
    function compared(profile) {
      let cmp;
      try { cmp = F().compare(ctx.doc, profile, {defs: ctx.defs, project: ctx.project, limit: 50}); }
      catch (e) { ctx.info(e.message); return K.section("Compared with the board", {}, K.statusLine(e.message, {tone: "danger"})); }
      const found = [], n = status => cmp.rows.filter(r => r.status === status).length, told = c => Waffle.units.told(c, "text", unit);
      if (n("looser")) found.push(count(n("looser"), "board rule allows", "board rules allow") + " less than the profile");
      if (n("differs")) found.push(count(n("differs"), "board rule differs", "board rules differ") + " from the profile");
      if (n("missing")) found.push(count(n("missing"), "limit has", "limits have") + " no board rule");
      const types = Object.entries(cmp.byType).filter(([, many]) => many).map(([type, many]) => many + " × " + (WaffleRules.types[type]?.title || type));
      if (types.length) found.push("Board objects that would violate the profile's rules: " + types.join(", "));
      for (const c of cmp.capability) found.push(told(c));
      if (cmp.viaStack.length) found.push(count(cmp.viaStack.length, "via stack problem") + ": " + told(cmp.viaStack[0]));
      return K.section("Compared with the board", {}, found.length ? K.notice({tone: "warning", title: "The board does not meet this profile.", items: found}) : K.statusLine("The board meets this profile's checked rules.", {tone: "success"}),
        table(["Constraint", "Profile", "Board rules", "Status"], cmp.rows.map(r => [r.label, len(r.profile), len(r.current), K.badge(...STATUS[r.status])]), {numbers: [1, 2], wide: false}));
    }
    function capabilities(p, sourced) {
      const facts = [["Copper layers", p.layers ? p.layers[0] + (p.layers[1] !== p.layers[0] ? "–" + p.layers[1] : "") : "—"], ["Board thickness", (p.thickness || []).map(len).join(", ") || "—"],
        ["Copper weights", ((p.copper || []).join(", ") || "—") + " oz" + (p.innerCopper ? " (inner " + p.innerCopper.join(", ") + " oz)" : "")],
        ["Max aspect ratio", p.maxAspect + ":1" + (p.microvia ? " · µvia " + p.microviaAspect + ":1" : "")], ["Via technology", F().FLAGS.filter(([k]) => p[k]).map(([, l]) => l).join(", ") || "Through vias only"],
        // A preset lists these with their sources, under Limits.
        ...(sourced ? [] : [["Solder mask web", len(p.maskWeb)], ["Silkscreen", len(p.silkWidth) + " line · " + len(p.silkHeight) + " text"], ["Edge clearance", len(p.edgeClearance)]])];
      return K.section("Capabilities", {}, ...facts.map(([what, text]) => K.propRow(what, text)));
    }
    function limits(p) {
      return K.section("Limits", {}, table(["Limit", "Value", "Source"], LIMIT_ROWS.filter(([k]) => p.limits[k] != null).map(([k, label, format = len]) => {
        const x = p.limits[k], s = P().sourceOf(p, x), v = val(x), source = el("span");
        if (s?.unverified) source.textContent = "Unverified: " + s.note;
        else if (s) source.append(s.quote ? "“" + s.quote + "” " : "", elWithAttributes("span", s.title + ", " + s.retrieved, "fps-src", {title: s.url}), s.note ? " " + s.note : "");
        return [label, format(v) + (s?.unverified ? " ⚠" : ""), source];
      }), {numbers: [1]}));
    }
    function outputs(p) {
      const outs = p.outputs || {}, files = [];
      if (outs.gerber) files.push(["Gerber", val(outs.gerber.format) + (val(outs.gerber.x2) ? " with X2" : ", no X2 attributes") + ", " + val(outs.gerber.units) + ", Protel names (.GTL, .GBL, .GTS…), flat " + val(outs.gerber.zip)]);
      if (outs.drill) files.push(["Drill", val(outs.drill.format) + ", " + val(outs.drill.units) + ", " + outs.drill.files]);
      if (outs.bom) files.push(["BOM", outs.bom.name + " · " + val(outs.bom.columns).join(", ")]);
      if (outs.cpl) files.push(["CPL", outs.cpl.name + " · " + val(outs.cpl.columns).join(", ") + " (" + val(outs.cpl.units) + ", " + val(outs.cpl.rotation) + ")"]);
      return K.section("Outputs (File › Release… vendor bundle)", {}, ...files.map(([what, text]) => K.propRow(what, text)));
    }
    return {source, rules, stack, compared, capabilities, limits, outputs};
  }

  async function open(ctx) {
    const doc = ctx.doc;
    if (doc?.kind !== "pcb") { ctx.info?.("Open a board layout to choose a fab profile."); return null; }
    const K = await globalThis.WaffleLazy.need("WaffleUIKit");
    await P().loadAll();
    if (ctx.isCurrent?.() === false) return null;
    const unit = Waffle.units.normal(ctx.project?.units), view = detailView(ctx, K, unit);
    const recorded = P().update(ctx.project, doc, {defs: ctx.defs});
    let list = items(), current = list.find(x => x.preset && x.preset.id === doc.fabPreset?.id) || list.find(x => x.profile && x.profile.id === doc.fabProfile?.id) || list[0];
    let plan = null;
    const say = text => d.update({status: text || null}), fail = e => d.update({status: K.statusLine(e.message, {tone: "danger"})});

    // ---- the list and its file actions
    // + names a new profile in place, with the board's current rules.
    async function saveRules() {
      const row = K.row({title: ""});
      lists.append(row);
      const name = await K.nameRow(row, {value: (doc.name || "Board") + " rules", label: "Profile name"});
      row.remove();
      if (ctx.isCurrent?.() === false) return;
      if (!name) { save.focus(); return; }
      try {
        const saved = F().saveUser(F().fromBoard(ctx.doc, name, {project: ctx.project, defs: ctx.defs}));
        reload(saved.id); focusRow(); say("Saved profile " + saved.name + " on this computer.");
      } catch (e) { fail(e); save.focus(); }
    }
    async function importFile() {
      try {
        const f = await ctx.pickFile([".waffle-fab", ".json"]);
        if (!f) return;
        const got = F().importText(f.text ? await f.text() : new TextDecoder().decode(await f.arrayBuffer()));
        if (ctx.isCurrent?.() === false) return;
        const saved = got.map(p => F().saveUser(p));
        reload(saved[0]?.id); say(count(got.length, "profile") + " imported.");
      } catch (e) { fail(e); }
    }
    async function exportFile() {
      const p = current.profile;
      try { await ctx.exportFile((p.short || p.name).replace(/[\\/:*?"<>|]/g, "-") + ".waffle-fab", F().exportText([p])); }
      catch (e) { fail(e); }
    }
    // Delete selects the next profile, else the one before it; the focus follows to its row.
    async function deleteProfile() {
      const item = current, at = list.indexOf(item);
      if (!await ctx.confirm("It is deleted for all your projects. This cannot be undone.", {title: "Delete the profile " + item.name + "?", confirmLabel: "Delete", danger: true})) return;
      F().removeUser(item.profile.id);
      list = items();
      pick(list[at] || list[at - 1]); focusRow();
    }
    const save = K.iconButton("plus", "Save current rules…", {size: "sm", run: saveRules}), load = K.iconButton("open", "Import…", {size: "sm", run: importFile});
    const write = K.iconButton("save", "Export…", {size: "sm", run: exportFile}), remove = K.iconButton("delete", "Delete…", {size: "sm", run: deleteProfile});
    save.title = "Store the board's current rules as a user profile";
    const lists = el("div", null, "ui-manager-side-list"), side = el("div", null, "ui-manager-side"), main = el("div", null, "ui-manager-main"), detail = el("div", null, "ui-manager-detail");
    side.append(K.section("Profiles", {quiet: true, actions: [save, load, write, remove]}, lists));
    main.append(detail);
    const body = el("div", null, "ui-split-manager");
    body.append(side, main);
    const selectedRow = () => lists.querySelector(".ui-row[aria-selected=true]"), focusRow = () => selectedRow()?.focus({preventScroll: true});
    const tier = p => { const t = val(p.costTier) || "base"; return t === "base" ? "Lowest-cost options" : t === "extra" ? "Extra-cost option" : "Standard option"; };
    // A board of an older version may carry only the fab profile of a preset.
    const applied = x => x.preset && ctx.doc.fabPreset?.id === x.preset.id || !!x.profile && ctx.doc.fabProfile?.id === x.profile.id;
    // Each group is a K.list picker (its keys: one tab stop, arrows, Enter or Space or a press picks).
    function paintList() {
      const groups = new Map();
      for (const x of list) {
        const p = x.preset, f = x.profile, group = p ? p.vendor + " · " + WaffleI18n.plural(p.layers, "layer") : f.builtin ? f.vendor : "User profiles", title = p?.variant || x.name;
        const text = p ? tier(p) : "Track/space " + Waffle.units.sentence([Waffle.units.length(f.track, undefined, "#"), " / ", Waffle.units.length(f.space)], unit);
        const row = K.row({title, detail: text, meta: applied(x) ? K.badge("Applied") : null, selected: x === current});
        row.dataset.id = x.key;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(row);
      }
      const onSelect = row => { pick(list.find(x => x.key === row.dataset.id)); focusRow(); };
      lists.replaceChildren(...[...groups].map(([group, rows]) => K.section(group, {quiet: true}, K.list(rows, {label: group, onSelect}))));
    }
    const pick = item => { current = item; paintList(); paintDetail(); };
    const reload = id => { list = items(); pick(list.find(x => x.key === id) || current); };

    // ---- the chosen profile
    // How it is applied; the choices stay when another profile is chosen.
    const options = {mode: "merge", stackup: true, templates: true};
    const set = (key, value) => { options[key] = value; paintChanges(); };
    const mode = K.select([["merge", "Merge: keep net, class and layer rules"], ["replace", "Replace manufacturing rules"]], {label: "How to apply", value: options.mode, onChange: v => set("mode", v)});
    // The sections of what applying does stand after the options; showing new ones takes the old away.
    let applyTo = null, changes = [];
    const showChanges = (...sections) => { for (const s of changes) s.remove(); applyTo.after(...sections); changes = sections; };
    function applyOptions({preset: p, profile}) {
      const rows = [K.propRow("Rules", mode, {help: "Merge keeps rules scoped to nets, classes, pairs or layers ahead of the profile's."})];
      if (p) rows.push(K.propRow("Layer stack", K.checkbox("Change the layer stack" + (p.stackup?.name ? " to " + p.stackup.name : ""), {checked: options.stackup, onChange: on => set("stackup", on)})));
      else rows.push(K.propRow("Layer stack", "This profile has none: the board keeps its own."));
      if (profile) rows.push(K.propRow("Via templates", K.checkbox("Add matching via templates", {checked: options.templates, onChange: on => set("templates", on)}),
        {help: F().profileTemplates(profile).map(t => t.name).join(", ")}));
      return K.section("Apply to " + (doc.name || "board"), {}, ...rows);
    }
    // What applying does, as the options stand.
    function paintChanges() {
      plan = null;
      try { plan = planOf(ctx, current, options, unit); }
      catch (e) { fail(e); }
      const button = applyAction.button;
      button.disabled = !plan || plan.noop;
      button.textContent = plan?.noop ? "Applied" : "Apply profile";
      if (!plan) { showChanges(); return; }
      showChanges(view.rules(plan), ...(plan.preset?.stack ? [view.stack(plan.preset.stack)] : []));
      say(plan.summary);
    }
    function paintDetail() {
      const {preset: p, profile, name} = current, own = !p && !profile.builtin, [first, ...notes] = p ? [p.summary] : profile.notes || [], notice = view.source(current, recorded);
      remove.disabled = !own;
      remove.title = own ? "Delete" : "Built-in profiles cannot be deleted.";
      write.disabled = !profile;
      write.title = profile ? "Export the selected profile as a .waffle-fab file" : "Only the main profile of each layer count can be exported.";
      detail.replaceChildren(K.section(name, {quiet: true, note: first, actions: own ? [K.badge("User profile")] : []}, ...(notice ? [notice] : []), ...notes.map(n => el("p", n, "ui-section-note"))),
        applyTo = applyOptions(current), ...(profile ? [view.compared(profile), view.capabilities(profile, !!p)] : []), ...(p ? [view.limits(p), view.outputs(p)] : []));
      detail.scrollTop = 0;
      paintChanges();
    }

    const applyAction = {label: "Apply profile", role: "primary", default: false, run() {
      if (!plan || plan.noop) return false;
      try {
        // The changes are worked out again on the board as it is now; what was not on show is shown first.
        const next = planOf(ctx, current, options, unit);
        if (JSON.stringify(next) !== JSON.stringify(plan)) { pick(current); throw Error("The board changed. Review the changes again."); }
        commit(ctx, current, next);
        ctx.info?.(current.name + " applied: " + next.summary + ".");
        ctx.refresh?.();
      } catch (e) { fail(e); return false; }
    }};
    paintList();
    const d = globalThis.WaffleShell.dialog({title: "Fab profiles · " + (doc.name || "Board"), size: "large", height: 640, labelWidth: 120, className: "fab-profiles-dialog",
      body: [body], initialFocus: selectedRow,
      actions: [{label: "DFM check", role: "utility", title: "Check the board against its fab's manufacturing limits", run() { d.close(); globalThis.WaffleNavHost.act("dfm-check"); }},
        {label: "Cancel", role: "dismiss"}, applyAction]});
    paintDetail();
    return d;
  }
  return Object.freeze({open, items, planOf});
})();
