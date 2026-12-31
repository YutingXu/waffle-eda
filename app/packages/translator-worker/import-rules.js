"use strict";
// Imported board rules. The import report keeps the original records, or a 1.x
// board carries them inline. Until they are converted, DRC checks the board against
// Waffle's defaults (the PiDP-11 fixture has 54 markers under the defaults and 2 under its own rules).
// After an import
// this asks once, in the docked Messages panel (not a modal dialog):
//
//   This board has 41 design rules from Altium. Use them?
//   [Use the board's rules] [Keep Waffle defaults] [Review…]
//
// Use runs Rules › Altium source rules › Replace with supported rules (WaffleAltiumRuleConversion.replaceWithSource)
// as one undoable edit; Review… opens the rules editor on Altium source rules. The preference
// pcb.importRules (Preferences › PCB › Imported boards) answers for the user: "use" (default: the
// board is checked and poured under its own rules, as in its source tool), "ask" or "keep". KiCad, Eagle and EasyEDA boards are never asked: their importers convert the
// rules directly (into the project rule book), so there are no source records left to decide on.
// Rules converted from a board's source records carry origin {kind: "import", tool, board}: a board with
// source records and no such rule is pending.
//
//   WaffleImportRules.pending(project)        -> [{doc, count, tool}] boards with unconverted source rules
//   WaffleImportRules.apply(doc, project, defs?) -> {converted, total, types, repoured, kept, failed?, blocked?, why?, unchecked?, defaults?}; the board's rules in the
//                                                project rule book (headless).
//                                                With defs, Altium's stored pour fill is kept (it was poured under
//                                                these rules; `kept` pours); pours edited since import are repoured.
//   WaffleImportRules.offer(host)             -> "ask" | "use" | "keep" | null, after an import (editor.js)
globalThis.WaffleImportRules = (() => {
  const R = () => globalThis.WaffleRules, C = () => globalThis.WaffleAltiumRuleConversion;
  const source = d => { const s = globalThis.WaffleProjectRules?.sourceDocument?.(d) || d; return d?.sourceRuleLayers && s !== d ? Object.assign(Object.create(s), {sourceRuleLayers: d.sourceRuleLayers}) : s; };
  const MODES = ["ask", "use", "keep"];
  const plural = (n, one, many = one + "s") => globalThis.WaffleI18n?.plural?.(n, one, many) ?? n + " " + (n === 1 ? one : many);

  // The pours the change of rules could not fill again, for the message that tells of it.
  const unfilled = done => done.map(x => x.why || "").join("");
  const converted = (project, d) => !!d.appliedSourceRuleRecords?.length || !!globalThis.WaffleProjectRules?.book(project).list.some(r => r.origin?.kind === "import" && r.origin.board === d.id);
  function pending(project, documentIds) {
    const selected = documentIds && new Set(documentIds), list = [];
    for (const doc of project?.documents || []) {
      if (doc.kind!=="pcb" || selected&&!selected.has(doc.id) || converted(project,doc)) continue;
      const rows=source(doc).sourceRules;
      if (rows?.length) list.push({doc,count:rows.length,tool:"Altium"});
    }
    return list;
  }
  // The rules editor's Replace with supported rules, applied to the board's stored rules.
  function apply(doc, project, defs = null, original = source(doc), options) {
    const RR = R(), CC = C();
    globalThis.WaffleSignals?.attach?.(project); // pour signatures read the board's project (pcb-pours.js)
    if (!CC) throw Error("The design rule engine is not loaded.");
    const before = RR.migrate(RR.stored(doc, project)), r = CC.replaceWithSource(before, original.sourceRules || [], original);
    const selection=CC.withoutDefaults(CC.sourceCheckSelection(original)??doc.ruleCheckSelection,r.defaults), unchecked=CC.defaultsNote(r.defaults);
    if (!r.converted) {
      if(selection)doc.ruleCheckSelection=selection;
      return {converted:0, total:r.total, types:0, report:r.report, repoured:0, kept:0};
    }
    // Rules converted from the source records are marked, so the board is no longer pending.
    const origin = CC.sourceOrigins(doc, r);
    const {kept,repoured,failed,blocked,why}=CC.adoptSourcePours(doc,project,defs,()=>{
      RR.store(doc,project,r.set,origin);
      if(selection)doc.ruleCheckSelection=selection;
    },options);
    return {converted:r.converted, total:r.total, types:r.types, report:r.report, repoured, kept, failed, blocked, why, ...(unchecked&&{unchecked, defaults:r.defaults})};
  }

  async function mode() {
    try {
      const P = globalThis.WafflePrefs || (globalThis.WaffleLazy?.modules?.().includes("WafflePrefs") ? await WaffleLazy.need("WafflePrefs") : null);
      const m = P?.get?.("pcb.importRules");
      return MODES.includes(m) ? m : "use";
    } catch {return "ask";}
  }
  async function messages() {
    if (globalThis.WaffleMessages) return WaffleMessages;
    return globalThis.WaffleLazy?.modules?.().includes("WaffleMessages") ? WaffleLazy.need("WaffleMessages") : null;
  }
  const GROUP = "Imported rules";
  const used = (host, held, done) => done.flatMap(x => [
    ...row(host, held, [x], "Info", "Using " + plural(x.converted, "design rule") + " from " + x.tool + " (" + plural(x.types, "rule type") + " replaced)" +
      (x.total > x.converted ? "; " + (x.total - x.converted) + " " + (x.total - x.converted === 1 ? "record has" : "records have") + " no Waffle equivalent and stay as source rules." : ".")),
    ...(x.unchecked ? row(host, held, [x], "Warning", C().defaultsNote(x.defaults, host.units?.())) : [])]);
  const row = (host, held, list, cls, text) => list.map(x => ({
    class:cls, source:"Import", text:typeof text === "function" ? text(x) : text, document:x.doc.name, documentId:x.doc.id,
    activate:() => review(host, x, held)
  }));

  // The rule compiler must be ready before converted scopes can sign stored copper.
  async function prepareUse() {
    if (!globalThis.WaffleDesignQuery && globalThis.WaffleLazy?.need) {
      await WaffleLazy.need("WaffleDesignQuery");
      if (!globalThis.WaffleDesignQuery) throw Error("The scoped-rule compiler is not loaded.");
    }
  }

  // Converts every pending board in one undo step. Returns the rows to show.
  function use(host, list) {
    const project = host.project(), done = [];
    // Each board's fields and the project's rule book: no object's content.
    host.edit(() => {for (const x of list) done.push({...x, ...apply(x.doc, project, host.defs())});}, undefined,
      [...list.map(x => ({doc: x.doc, items: [], fields: true})), {fields: true}]);
    const skipped = done.reduce((n, x) => n + x.total - x.converted, 0);
    host.info("Using the board's design rules: " + done.map(x => x.converted + " of " + x.total + " converted").join(", ") +
      (skipped ? " · " + plural(skipped, "record") + " without a Waffle equivalent (Design › Design rules › Altium source rules)" : "") + unfilled(done));
    return used(host, holding(host), done);
  }
  // The project the rules are offered for, through every refresh that brings it back as new objects.
  const holding = host => WaffleProjectSession.capture(host, {draft:false, object:false});
  const CHANGED = "The project or board changed. Design › Design rules › Altium source rules has the board's rules.";
  async function review(host, x, held) {
    try {
      if (!held()) throw Error(CHANGED);
      await WaffleLazy.need(["WaffleQueryView", "WaffleRulesEditor"]);
      if (held() && host.currentId() !== x.doc.id) await host.selectDocument(x.doc.id);
      if (!held() || host.currentId() !== x.doc.id) throw Error(CHANGED);
      await WaffleRulesEditor.open(Object.assign(WaffleProjectSession.command(host, {document:false}), {units:host.units?.(),
        exportFile:host.exportFile, pickFile:globalThis.WaffleIO?.pickFile, section:"sources"}));
    } catch (error) {host.info(error.message);}
  }

  const offered=new WeakMap();
  async function offer(host, documentIds) {
    const project=host?.project?.();
    if(!project)return null;
    let seen=offered.get(project);if(!seen)offered.set(project,seen=new Map());
    const originals=new Map();
    let list=pending(project,documentIds).filter(({doc})=>{
      const rows=source(doc).sourceRules;
      let versions=seen.get(doc.id);if(!versions)seen.set(doc.id,versions=new WeakSet());
      if(versions.has(rows))return false;
      versions.add(rows);originals.set(doc.id,rows);return true;
    });
    if (!list.length) return null;
    const held=holding(host),same=(a,b)=>a===b||JSON.stringify(a)===JSON.stringify(b);
    const current=()=>held()?pending(host.project(),originals.keys()).filter(x=>same(source(x.doc).sourceRules,originals.get(x.doc.id))):[];
    const m = await mode();
    if (m === "keep") return m;
    const M = await messages().catch(() => null), ctx = host.messageContext?.() || {info:host.info};
    list=current();if(!list.length)return null;
    if (m === "use") {
      // The default: an imported board is checked and poured under its own rules, as in its source tool.
      try {await prepareUse();}
      catch (error) {
        for (const [id, rows] of originals) seen.get(id)?.delete(rows);
        throw error;
      }
      list=current();if(!list.length)return null;
      const rows = use(host, list);
      M?.show(ctx, {title:"Imported board rules", group:GROUP, messages:rows, focus:false,
        actions:[{label:"Review…", title:"Open Design › Design rules on the board's converted and source-only rules", run:() => review(host, list[0], held)}]});
      host.info("Using the board's own design rules. Preferences › PCB › Imported boards changes this.");
      return m;
    }
    if (!M) {host.info("This board has design rules from Altium: Design › Design rules › Altium source rules converts them."); return m;}
    const n = list.reduce((s, x) => s + x.count, 0), tools = [...new Set(list.map(x => x.tool))].join(" and ");
    let open = true;
    const finish = rows => {open = false; M.show(ctx, {title:"Imported board rules", group:GROUP, messages:rows, actions:[], focus:false});};
    const still = () => {
      if (!open) return null;
      const now = current();
      if (!now.length) {open=false;host.info(CHANGED);return null;}
      return now;
    };
    M.show(ctx, {title:"Imported board rules", group:GROUP, focus:false,
      messages:row(host, held, list, "Warning", x => (list.length > 1 ? x.doc.name + " has " : "This board has ") + plural(x.count, "design rule") + " from " + x.tool +
        ". Use them? Until then the board is checked against Waffle's default rules."),
      actions:[
        {label:"Use the board's rules", title:"Convert the supported " + tools + " rules and check the board against them (one undo step)",
          run:async () => {
            if (!still()) return;
            try {
              await prepareUse();
              const now = still();
              if (now) finish(use(host, now));
            } catch (error) {host.info(error.message);}
          }},
        {label:"Keep Waffle defaults", title:"Check the board against Waffle's default rules; Design › Design rules › Altium source rules converts them later",
          run:() => {const now = still(); if (now) {finish(row(host, held, now, "Info", "Keeping Waffle's default rules. Design › Design rules › Altium source rules converts the board's rules later.")); host.info("Keeping Waffle's default design rules");}}},
        {label:"Review…", title:"Open Design › Design rules on the board's " + plural(n, "source rule"),
          run:() => {const now = still(); if (now) review(host, now[0], held);}}]});
    host.info("This board has " + plural(n, "design rule") + " from " + tools + ": choose in Messages whether to use them.");
    return m;
  }

  // Applies pending board rules directly to a project before editor adoption (default mode "use"),
  // avoiding a spurious post-open undo entry and duplicate foreign-draft encode.
  async function applyPreAdopt(project, documentIds, sourceOf = source, {deferRepour = false, check = null} = {}) {
    if (!project || await mode() !== "use") return null;
    check?.();
    const selected = documentIds && new Set(documentIds), list = [];
    for (const doc of project.documents || []) {
      if (doc.kind !== "pcb" || (selected && !selected.has(doc.id)) || converted(project, doc)) continue;
      const orig = sourceOf(doc);
      if (orig?.sourceRules?.length) list.push({doc, count: orig.sourceRules.length, tool: "Altium", orig});
    }
    if (!list.length) return null;
    if (!C() && globalThis.WaffleLazy?.need) await WaffleLazy.need("WaffleAltiumRuleConversion");
    check?.();
    await prepareUse();
    check?.();
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const done = [], failed = [];
    for (const x of list) {
      check?.();
      try { done.push({doc: x.doc, count: x.count, tool: x.tool, ...apply(x.doc, project, defs, x.orig, deferRepour ? {deferRepour: true} : undefined)}); }
      catch (error) {
        if (error?.name === "AbortError") throw error;
        failed.push({doc: x.doc, error});
      }
    }
    return {project, done, failed};
  }
  async function notifyUsed(host, applied) {
    if (!applied?.done?.length || host?.project?.() !== applied.project) return null;
    const {project, done, failed = []} = applied, held = holding(host);
    let seen = offered.get(project); if (!seen) offered.set(project, seen = new Map());
    for (const x of done) {
      const rows = source(x.doc).sourceRules;
      if (!rows) continue;
      let versions = seen.get(x.doc.id); if (!versions) seen.set(x.doc.id, versions = new WeakSet());
      versions.add(rows);
    }
    const skipped = done.reduce((n, x) => n + x.total - x.converted, 0);
    const rows = [
      ...used(host, held, done),
      ...row(host, held, failed, "Error", x => "Source rules could not be opened: " + (x.error?.message || "unknown error"))
    ];
    const M = await messages().catch(() => null), ctx = host.messageContext?.() || {info:host.info};
    if (!held()) return null;
    M?.show(ctx, {title:"Imported board rules", group:GROUP, messages:rows, focus:false,
      actions:[{label:"Review…", title:"Open Design › Design rules on the board's converted and source-only rules", run:() => review(host, done[0], held)}]});
    host.info("Using the board's design rules: " + done.map(x => x.converted + " of " + x.total + " converted").join(", ") +
      (skipped ? " · " + plural(skipped, "record") + " without a Waffle equivalent (Design › Design rules › Altium source rules)" : "") +
      (failed.length ? " · " + plural(failed.length, "board") + " could not convert source rules" : "") + unfilled(done));
    return "use";
  }

  return Object.freeze({MODES, mode, pending, apply, applyPreAdopt, notifyUsed, offer});
})();
