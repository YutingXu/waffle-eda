"use strict";

// WaffleRelease: pre-flight gates, versioned release packages and the release history behind
// File › Release… (release-ui.js). DOM-free: the MCP tools `release` and `list_releases` and the
// tests run it headless. It drives WaffleOutputJobs (output-jobs.js) and adds:
//
//   packageName(project, set, {revision, variant, date})  -> "<project>-<revision>-<variant>-<date>"
//       (the variant segment is left out when the project has no assembly variants)
//   targets(project, set, choice?)   -> the variants to release: [{ref, key, name}] (ref: undefined active,
//       null base, else a variant id). choice: "active" | "base" | "all" | [names] (default set.variants)
//   preflight(project, set, opts)    -> {checks: [{id, label, status: pass|warn|fail|skip, summary, items, fix}], ok}
//       DRC (with waivers), ERC, BOM completeness (missing MPNs warn), the variant check, unsaved and
//       uncommitted changes (opts.git: {available, commit, branch, dirty}; opts.unsaved: true).
//   blocking(checks, overrides)     -> the failed checks no override covers
//   release(project, set, opts)     -> Promise<{name, ok, packages, files, record}>: one package per variant,
//       each with release.json (files, SHA-256, tool version, git commit, rules hash, waivers, gates,
//       overrides) and RELEASE.md. opts: preflight (a preflightAsync result, refused when the design, job, git
//       state or anything else the checks read changed since; recheck: true checks again instead), date, revision, variants, overrides [{check, reason}], notes,
//       git, unsaved, cache (createCache()), worker (true: DOM-free outputs in release-worker.js),
//       signal (AbortSignal), progress(e), files (false: names only).
//   list(project) / add(project, record)   project.releases (newest last, at most 200)
//   compare(a, b, {before, after})   -> {files: {added, removed, changed, same}, bom: {added, removed, changed},
//       design: WaffleDiff summary when both designs are given (else null), notes}
//   createCache()                   -> per-output results keyed by an input hash (see inputHash)
//   inputHash(slices, kind, options, vars, variantKey) -> the cache key of one output
//   designHash(project) / rulesHash(project, board)
//
// Records (project.releases) are small: names, hashes, gates, overrides and a BOM snapshot per
// variant, never the files. The files and the full design live in the package and in Git.
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
globalThis.WaffleRelease = (() => {
  const VERSION = 1, MAX_RECORDS = 200, MAX_FILES = 2000;
  const J = () => globalThis.WaffleOutputJobs || fail("Release needs output-jobs.js.");
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const fail = m => { throw Error(m); };
  const plural = (n, w, ws) => globalThis.WaffleI18n?.plural?.(n, w, ws || w + "s") ?? n + " " + (n === 1 ? w : ws || w + "s");

  // ---------------------------------------------------------------- hashing
  // Canonical JSON (sorted keys) so the same design always hashes the same.
  function canon(v) {
    if (Array.isArray(v)) return "[" + v.map(canon).join(",") + "]";
    if (plain(v)) return "{" + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}";
    return JSON.stringify(v ?? null);
  }
  const hash = v => J().sha256(str(v) ? v : canon(v));
  const META = new Set([...WaffleRevisionRecord.snapshotData, "outputJobs", "releases", "activeVariant", "review", "ui", "view", "history"]);
  function topLevel(project) { const out = {}; for (const [k, v] of Object.entries(project)) if (k !== "documents" && !META.has(k)) out[k] = v; return out; }
  // Hashes of the slices of the design each output reads: board, schematic, everything.
  function slices(project, board) {
    const top = topLevel(project), docs = project.documents || [];
    return {
      board: hash({top, board: board || null, panels: docs.filter(d => d.kind === "panel")}),
      schematic: hash({top, sheets: docs.filter(d => d.kind === "schematic")}),
      all: hash({top, docs})
    };
  }
  // (Layers by the names the files have, so a record made before they were read as keys still matches.)
  const designInputs = project => {
    const W = WaffleLayers, top = W.projectAsWritten(topLevel(project));
    return {top: {...top, ...(top.library && {library: top.library.map(d => W.definitionAsWritten(d))})}, docs: (project.documents || []).map(d => W.documentAsWritten(d))};
  };
  const designHash = project => hash(designInputs(project));
  function rulesHash(project, board) {
    const R = globalThis.WaffleRules;
    project = WaffleLayers.projectAsWritten(project);
    let rules = board ? globalThis.WaffleRules?.stored?.(board, project) ?? null : null;
    try { if (R?.effective && board) rules = R.effective(board, project) || rules; } catch { /* the stored rules */ }
    return hash(rules || {});
  }
  // Which slice of the design an output kind reads.
  const SLICE = {gerber: "board", pnp: "board", assembly: "board", ipc2581: "board", ipc356: "board", step: "board", notes: "board", drc: "board", erc: "schematic"};
  // Outputs that never change with the assembly variant (copper, drill, DRC).
  const VARIANT_FREE = new Set(["gerber", "ipc356", "drc"]);
  function inputHash(sl, kind, options, vars, variantKey) {
    const v = {...vars}; delete v.folder; delete v.job;
    return hash({kind, slice: sl[SLICE[kind] || "all"], options: options || {}, vars: v, variant: VARIANT_FREE.has(kind) ? null : variantKey ?? null, engine: J().VERSION});
  }
  // The public slices/inputHash helpers keep their original contract. Output caching uses
  // the runner's chosen board, panel and variant, and only fingerprints inputs a job reads.
  // A board's assembly data includes schematic gates. A compile mask or
  // sheet symbol can change which of those gates participate.
  const parts = doc => (doc.items || []).filter(item => item.kind === "part");
  function boardDocuments(docs) {
    // Directives on net tags carry their own names. Others can affect
    // copper clearance through a net named anywhere in the sheet graph.
    const hasDirective = globalThis.WaffleSignals?.hasDirective;
    if (!hasDirective) return docs;
    const view = docs.slice();
    for (const [index, doc] of docs.entries()) {
      if (doc.kind !== "schematic") continue;
      const items = [];
      let whole = false;
      for (const item of doc.items) {
        if (item.kind === "compilemask" || item.kind === "sheetsymbol") whole = true;
        else if (item.kind === "part") items.push(item);
        else if (hasDirective(item)) {
          if (!Waffle.isNetTag(item)) return docs;
          items.push(item);
        }
      }
      if (!whole) view[index] = {...doc, items};
    }
    return view;
  }
  const boardOnly = kind => SLICE[kind] === "board" && kind !== "drc";
  function fingerprints(project, design) {
    const docs = project.documents || [], owners = new Map();
    let top, schematicParts, boardParts, boards;
    function owner(doc) {
      if (!doc) return null;
      if (!owners.has(doc)) owners.set(doc, hash(doc));
      return owners.get(doc);
    }
    // A sibling claiming a sheet changes the placements ERC expects on this board.
    const placements = () => boardParts ??= hash(docs.filter(doc => doc.kind === "pcb").map(doc =>
      [doc.id, doc.name, Waffle.boardScope(project, doc), parts(doc)]));
    const full = () => design ??= designHash(project);
    function slice(kind, ctx) {
      if (!boardOnly(kind) && kind !== "erc") return full();
      top ??= hash(topLevel(project));
      if (kind === "erc") {
        // ERC checks board placements against schematic parts. Scoped electrical rules
        // and calculated fields can also read board geometry.
        const scoped = ctx.calculationSnapshot || globalThis.WaffleERC?.usesBoardScopes?.(project);
        const pcb = scoped ? boards ??= ctx.boards.map(owner) : placements();
        return hash([top, docs.filter(doc => doc.kind === "schematic").map(owner), pcb]);
      }
      // Panels may refer to more than one source board, by name or ID. Sign the
      // entire board list in document order so alias changes cannot reuse a panel.
      const panel = ctx.panel ? [owner(ctx.panel), boards ??= ctx.boards.map(owner)] : null;
      // Population includes linked gates and placements on sibling boards.
      schematicParts ??= hash(boardDocuments(docs).filter(d => d.kind === "schematic"));
      return hash([top, owner(ctx.board), panel, schematicParts, ctx.boards.length > 1 ? placements() : null]);
    }
    return {slice, worker: () => hash([full(), project.activeVariant ?? null])};
  }

  function outputDate(kind, date) {
    if (kind === "pnp" || kind === "kicad") return null; // job variables already carry the local minute
    const iso = date.toISOString();
    if (kind === "assembly" || kind === "notes") return iso.slice(0, 10);
    if (["gerber", "ipc2581", "ipc356", "odb", "step", "drc", "erc", "bomcost"].includes(kind)) return iso.slice(0, 19);
    return iso;
  }
  function outputKey(inputs, out, ctx) {
    const vars = {...ctx.vars}, options = out.options || {};
    const templates = [options.name, options.pack].filter(str).join(" ");
    if (!templates.includes("{folder}")) delete vars.folder;
    if (!templates.includes("{job}")) delete vars.job;
    return hash({kind:out.kind, slice:inputs.slice(out.kind, ctx), options, vars, board:ctx.board?.id, named:ctx.namedBoard, panel:ctx.panel?.id,
      profile:ctx.fabProfile, date:outputDate(out.kind, ctx.date), active:options.variant === undefined ? ctx.project.activeVariant : undefined,
      engine:J().VERSION});
  }
  function createCache(limit = 200) {
    const map = new Map();
    return {
      get(k) { const v = map.get(k); if (v) { map.delete(k); map.set(k, v); } return v; },
      set(k, v) { map.set(k, v); while (map.size > limit) map.delete(map.keys().next().value); },
      clear() { map.clear(); }, get size() { return map.size; }
    };
  }

  // ---------------------------------------------------------------- names and variants
  const {list: variantList, find: findVariant, current: currentVariant} = globalThis.Waffle.variants;
  function variantSelection(project, set, choice) {
    const want = choice ?? set?.variants ?? "active", all = variantList(project);
    const base = all.length ? {ref: null, key: "base", name: "Base"} : {ref: undefined, key: "", name: ""};
    const target = v => v ? {ref: v.id, key: v.id, name: v.name} : base;
    // lost: outputs of this package keep following the active variant, so each says that it used the base design.
    const lost = want === "active" && globalThis.Waffle.variants.lost(project);
    let packages;
    if (want === "base") packages = [base];
    else if (want === "active") packages = [lost ? {...base, lost} : target(currentVariant(project))];
    else if (want === "all") packages = [base, ...all.map(target)];
    else if (Array.isArray(want) && want.length)
      packages = want.map(ref => target(J().packageVariant(project, ref, want === set?.variants && set.variantIds)));
    else fail("Choose at least one assembly variant or the base design.");
    // Only the variant segment differs between packages. Check it before
    // generating files, including aliases and case-insensitive destinations.
    const destinations = new Set();
    for (const t of packages) {
      const key = J().safe(t.name).normalize("NFC").toLowerCase();
      if (destinations.has(key)) fail("Two variants would write the same package path for " + t.name + ". Choose distinct variants or rename one.");
      destinations.add(key);
    }
    // A pin changes the rendered design within its package. Check each design
    // once, without creating extra package destinations for the pins.
    const checked = new Map(packages.map(t => [t.ref, t]));
    for (const out of set?.outputs || []) if (out.enabled !== false && out.options?.variant !== undefined) {
      const t = target(currentVariant(project, J().variantRef(out.options.variant)));
      checked.set(t.ref, t);
    }
    return {packages, checked: [...checked.values()]};
  }
  const targets = (project, set, choice) => variantSelection(project, set, choice).packages;
  function outputsFor(project, outputs, target) {
    const fabrication = new Map();
    return outputs.map(out => {
      const original = out.options?.variant, requested = original === undefined && !target.lost ? target.ref ?? null : original;
      let variant = requested === "" ? null : requested;
      if ((out.kind === "gerber" || out.kind === "ipc356") && variant != null) {
        if (!fabrication.has(variant)) {
          const record = findVariant(project, variant);
          const assemblyOnly = record && Object.values(record.parts || {}).every(entry => !entry?.alternate && !entry?.params);
          fabrication.set(variant, assemblyOnly ? null : variant);
        }
        // A fit-only assembly variant has no manufacturing changes. Render Gerbers
        // and bare-board test netlists from the base explicitly so the fabrication
        // README and warnings agree too.
        variant = fabrication.get(variant);
      }
      return variant === original ? out : {...out, options:{...out.options, variant}};
    });
  }
  // Persisted job sets and overrides enter the same selector used by the runner.
  // Keep IDs in the run so a worker never has to reinterpret a display name. A job that names no board
  // stays unnamed, so its outputs cover the project as a Run of the job does; the record still names the board.
  const plan = (project, ref, opts) => select(project, J().resolve(project, ref, opts), opts);
  function select(project, set, opts) {
    const selected = J().selection(project, set, opts), {board, panel} = selected;
    if (board && set.board != null) set.board = board.id;
    if (panel) set.panel = panel.id;
    else delete set.panel;
    return {set, ...selected};
  }
  const scopeOf = ({board, panel}) => ({board: board?.id ?? null, panel: panel?.id ?? null});
  const revisionOf = (project, set, opts) => J().revisionOf(project, set, opts);
  const dateOf = d => d instanceof Date ? d : d ? new Date(d) : new Date();
  function packageName(project, set, o = {}) {
    const date = dateOf(o.date), parts = [project.name || "Project", o.revision ?? revisionOf(project, set, o)];
    if (o.variant) parts.push(o.variant);
    parts.push(J().dateText(date));
    return J().joinPath(parts.map(p => J().safe(p).replace(/\//g, "-")).join("-"));
  }

  // ---------------------------------------------------------------- pre-flight
  const check = (id, label, status, summary, items = [], fix = null) => ({id, label, status, summary, items: items.slice(0, 50), more: Math.max(0, items.length - 50), fix});
  // keep: the findings per rule the job's DRC reports list. measured(board, raw) takes each check they can use.
  function drcCheck(project, boards, keep, measured, begin) {
    if (!boards.length) return check("drc", "Design rules (DRC)", "skip", "The project has no board layout.");
    const R = globalThis.WaffleRules;
    if (!R) return check("drc", "Design rules (DRC)", "skip", "The rules engine is not loaded.");
    const items = [], summaries = [];
    let total = 0;
    for (const board of boards) {
      const {result, waived, raw} = R.reportInput(board, {project, limit: 200, keep, tell: begin(board.name)});
      measured(board, raw);
      total += result.total;
      for (const v of result.violations) items.push({
        text: (boards.length > 1 ? board.name + ": " : "") + (v.ruleName ? v.ruleName + ": " : "") + (v.title || v.what || v.type),
        target: {doc: board.id, id: v.id || null, at: v.at || null}});
      const extra = waived.length ? " (" + waived.length + " waived)" : "";
      summaries.push((result.total ? plural(result.total, "violation") : "No violations") + extra + " on " + board.name + ".");
    }
    return check("drc", "Design rules (DRC)", total ? "fail" : "pass", summaries.join(" "), items, {action: "drc", label: "Open DRC"});
  }
  function ercCheck(project, about, calculationSnapshot) {
    const E = globalThis.WaffleERC;
    if (!(project.documents || []).some(d => d.kind === "schematic")) return check("erc", "Electrical rules (ERC)", "skip", "The project has no schematic.");
    if (!E) return check("erc", "Electrical rules (ERC)", "skip", "The electrical rules check is not loaded.");
    const r = E.run(project, {board: about.board?.id, ...(calculationSnapshot && {calculationSnapshot})});
    const engine = globalThis.WaffleFindings?.engine("erc"), W = globalThis.WaffleWaivers;
    const assertions = engine && W ? r.messages.filter(m => m.check === "calculationAssertion" && !m.detail?.scopeDiagnostic).map(m => engine.finding(m)).filter(Boolean) : [];
    const waived = new Set(assertions.length ? W.match(project, assertions).waived.map(x => x.violation.raw) : []);
    const msgs = r.messages.filter(m => m.check !== "summary" && !waived.has(m));
    const errors = msgs.filter(m => m.class === "Fatal" || m.class === "Error"), warns = msgs.filter(m => m.class === "Warning");
    const items = [...errors, ...warns].map(m => ({text: m.class + ": " + m.text, level: m.class === "Warning" ? "warn" : "fail", target: {doc: m.documentId || null, id: m.objectId || null, at: m.point || null}}));
    return check("erc", "Electrical rules (ERC)", errors.length ? "fail" : warns.length ? "warn" : "pass",
      errors.length ? plural(errors.length, "error") + (warns.length ? ", " + plural(warns.length, "warning") : "") + "." : warns.length ? plural(warns.length, "warning") + ", no errors." : "No errors or warnings.",
      items, {action: "compile", label: "Open Messages"});
  }
  function bomCheck(project, selected, tgts) {
    const {set} = selected;
    const B = globalThis.WaffleBOM;
    if (!B) return check("bom", "BOM completeness", "skip", "The bill of materials module is not loaded.");
    if (!tgts.length) return check("bom", "BOM completeness", "skip", "Choose an assembly variant first.");
    const vendor = set?.package?.mode === "vendor" ? set.package.vendor : null, items = [];
    let lines = 0, missing = 0, dup = 0, mismatch = 0, lcsc = 0;
    for (const t of tgts) for (const {collected, rows, label} of J().releaseBOMs(project, set, t.ref ?? null, selected)) {
      const tag = (tgts.length > 1 ? " [" + t.name + "]" : "") + (label ? " [" + label + "]" : "");
      for (const r of rows) {
        if (r.dnp) continue;
        lines++;
        const refs = r.refs.join(", "), target = {doc: r.parts[0]?.docId || null, id: r.parts[0]?.id || null};
        if (r.status.includes("missing-mpn")) { missing++; items.push({text: refs + " (" + (r.values.comment || "no comment") + "): no manufacturer part number" + tag, level: "warn", target}); }
        if (r.status.includes("duplicate")) { dup++; items.push({text: refs + ": duplicate designator" + tag, level: "fail", target}); }
        if (r.status.includes("mismatch")) { mismatch++; items.push({text: refs + ": the board differs from the schematic" + tag, level: "warn", target}); }
        if (vendor === "JLCPCB" && !r.parts.some(x => /^C\d{3,10}$/i.test(String(x.supplierPn || x.params?.["LCSC #"] || x.params?.LCSC || "").trim()))) lcsc++;
      }
      for (const m of collected.mismatches || []) if (m.kind === "schematic-only" || m.kind === "board-only") { mismatch++; items.push({text: m.ref + (m.kind === "schematic-only" ? " is on the schematic but not on the board" : " is on the board but not on the schematic") + tag, level: "warn", target: null}); }
    }
    if (lcsc) items.push({text: plural(lcsc, "BOM line") + " have no LCSC part number, so JLCPCB cannot assemble them.", level: "warn", target: null});
    const parts = [missing && plural(missing, "line") + " without an MPN", dup && plural(dup, "duplicate designator"), mismatch && plural(mismatch, "schematic/board difference"), lcsc && lcsc + " without an LCSC number"].filter(Boolean);
    return check("bom", "BOM completeness", dup ? "fail" : parts.length ? "warn" : "pass", parts.length ? parts.join(", ") + " (" + plural(lines, "fitted line") + ")." : "Every fitted line has a part number (" + plural(lines, "line") + ").", items,
      {action: "bom", label: "Open BOM"});
  }
  function variantCheck(project, tgts) {
    const all = variantList(project);
    const items = tgts.filter(t => t.lost).map(t => ({text: t.lost, level: "warn", target: null}));
    if (!all.length && !items.length) return check("variants", "Assembly variants", "skip", "The project has no assembly variants.");
    const keys = new Set(), defs = new Set(project.library.map(d => d.id));
    for (const d of project.documents || []) for (const i of d.items || []) if (i.kind === "part") keys.add(i.link || i.id);
    for (const t of tgts) {
      const v = all.find(x => x.id === t.ref);
      if (!v) continue;
      const entries = Object.entries(v.parts || {});
      const stale = entries.filter(([k]) => !keys.has(k)).length;
      if (stale) items.push({text: v.name + ": " + plural(stale, "entry", "entries") + " name parts that are no longer in the design.", level: "warn", target: null});
      for (const [k, e] of entries) if (e?.alternate?.def && !defs.has(e.alternate.def)) items.push({text: v.name + ": the alternate part for " + k + " is not in the library.", level: "fail", target: null});
      try { globalThis.WaffleVariants.resolve(project, v.id); } catch (err) { items.push({text: v.name + ": " + err.message, level: "fail", target: null}); }
    }
    const failed = items.some(i => i.level === "fail"), lost = !failed && tgts.find(t => t.lost)?.lost;
    return check("variants", "Assembly variants", failed ? "fail" : items.length ? "warn" : "pass",
      lost || (failed ? "Problems in " : items.length ? "Stale entries in " : "Checked ") + tgts.map(t => t.name).join(", ") + ".", items, {action: "variants", label: "Open variants"});
  }
  // Placeholders (placeholder-parts.js): an unresolved one is a warning that names it (a provisional
  // footprint fabricates normally); one with no footprint at all fails, since the board would lack it.
  // A set with gates.placeholders "block" (the "Release (placeholders resolved)" preset) fails on any.
  function placeholderCheck(project, set, about) {
    const defs = new Map((project.library || []).map(d => [d.id, d])), items = [], seen = new Set(), strict = set.gates?.placeholders === "block";
    for (const d of project.documents || []) if (d.kind === "schematic" && about.concerns([d])) for (const i of d.items || []) {
      const def = i.kind === "part" && about.hasPart(i) ? defs.get(i.def) : null;
      if (def?.generic?.role !== "placeholder" || seen.has(i.ref)) continue;
      seen.add(i.ref);
      const none = !def.footprint;
      items.push({text: i.ref + " (" + (def.generic.family || "placeholder") + ") " + (none ? "has no footprint: resolve it or choose a provisional package." : "has a provisional " + (def.generic.package || def.footprint.name) + " footprint."),
        level: none || strict ? "fail" : "warn", target: {doc: d.id, id: i.id, at: [i.x, i.y]}});
    }
    if (!items.length) return check("placeholders", GATE_LABEL.placeholders, "pass", "No unresolved placeholders.");
    const failed = items.some(i => i.level === "fail");
    return check("placeholders", GATE_LABEL.placeholders, failed ? "fail" : "warn", plural(items.length, "placeholder") + " not resolved" + (strict ? " (this job set requires every placeholder resolved)" : "") + ": " +
      items.slice(0, 6).map(i => i.text.split(" ")[0]).join(", ") + (items.length > 6 ? "…" : "") + ".", items, {action: "placeholder-resolve", label: "Resolve…"});
  }
  function gitCheck(opts) {
    const items = [];
    if (opts.unsaved) items.push({text: "The project has unsaved changes: the release is made from the open design, not the saved file.", level: "fail", target: null});
    const g = opts.git;
    if (!g || g.available === false) return check("git", "Saved and committed", items.length ? "fail" : "skip", items.length ? "Unsaved changes. " + (g?.reason || "No Git repository.") : (g?.reason || "No Git repository: the release records no commit."), items,
      items.length ? {action: "save", label: "Save"} : null);
    if (g.dirty) items.push({text: "The saved project differs from Git commit " + String(g.commit || "").slice(0, 10) + ".", level: "fail", target: null});
    if (g.conflicted) items.push({text: "The project has unresolved merge conflicts.", level: "fail", target: null});
    return check("git", "Saved and committed", items.length ? "fail" : "pass", items.length ? items.map(i => i.text).join(" ") : "Committed at " + String(g.commit || "").slice(0, 10) + (g.branch ? " on " + g.branch : "") + ".", items,
      items.length ? {action: opts.unsaved ? "save" : "history", label: opts.unsaved ? "Save" : "Open History"} : null);
  }
  function outputsCheck(set) {
    const K = J().KINDS, items = [];
    for (const o of set.outputs) if (o.enabled && K[o.kind]?.needs && !globalThis[K[o.kind].needs] && !["pdf", "drawing"].includes(o.kind)) items.push({text: (o.label || K[o.kind].label) + " is not available in this build.", level: "warn", target: null});
    if (!set.outputs.some(o => o.enabled)) items.push({text: "Every output is switched off.", level: "fail", target: null});
    return check("outputs", "Outputs", items.some(i => i.level === "fail") ? "fail" : items.length ? "warn" : "pass", items.length ? items[0].text : plural(set.outputs.filter(o => o.enabled).length, "output") + " switched on.", items);
  }
  const GATE_LABEL = {drc: "Design rules (DRC)", erc: "Electrical rules (ERC)", bom: "BOM completeness", variants: "Assembly variants", git: "Saved and committed", dfm: "Manufacturability (DFM)" /* fab-presets */, placeholders: "Placeholders resolved"};
  // Only reuse checks issued for this project, effective job and reviewed state.
  // In the editor derived pours can advance the view without an authored edit.
  const reviewed = new WeakMap();
  // Normalization assigns fresh IDs to outputs for which the caller supplied none.
  const jobInputs = set => ({...set, outputs: set.outputs.map(({id, ...output}) => output)});
  // The editor that has this design open: as its project, or as a copy of the project that shares its documents and
  // everything else but the revision record (Board revisions releases such a copy, with the record it will freeze).
  function openIn(project) {
    const host = globalThis.WaffleNavHost, live = host?.project?.();
    if (!live) return null;
    const same = live === project || [...new Set([...Object.keys(live), ...Object.keys(project)])].every(k => k === "revision" || live[k] === project[k]);
    return same ? host : null;
  }
  function checkKey(project, set, opts) {
    const host = openIn(project);
    // A local approval only needs to detect edits to this object. The stable,
    // sorted design hash is needed once, when writing the release manifest.
    const state = host?.authoredRevision
      ? [host.projectEpoch?.(), host.authoredRevision(), project.revision] : hash(JSON.stringify(designInputs(project)));
    // Loading a gate (or enabling an ODB++ output) changes what was reviewed.
    const gates = [!!globalThis.WaffleRules, !!globalThis.WaffleERC, !!globalThis.WaffleBOM,
      !!globalThis.WaffleVariants, !!globalThis.WaffleDFM?.releaseGate];
    const odb = set.outputs.some(o => o.enabled && o.kind === "odb") && J().odbAvailable(opts);
    return hash({state, gates, odb, set: jobInputs(set), active: project.activeVariant, variants: opts.variants, git: opts.git, unsaved: !!opts.unsaved});
  }
  function review(project, set, opts) {
    const host = openIn(project);
    const current = host ? WaffleProjectSession.capture(host, {revision:true}) : null;
    return {current, key:checkKey(project, set, opts)};
  }
  // History may retain a result after the project closes. Keep the session predicate, what the
  // checks read and their project alive only while both inputs are reachable.
  const reviewedProject = project => openIn(project)?.project() ?? project;
  function remember(checks, project, approval) {
    reviewed.set(checks, new WeakMap([[reviewedProject(project), approval]]));
  }
  // The approval of these checks for this release, while they would read what they read then. source: the project
  // the caller released; project: the one being released, a private copy of source when no editor has it open.
  function approval(checks, project, set, opts, source) {
    const prior = reviewed.get(checks)?.get(reviewedProject(source));
    return prior && prior.current?.() !== false && prior.key === checkKey(openIn(source)?.authoredRevision ? source : project, set, opts) && prior.reading.stands() ? prior : null;
  }
  // The lazy modules the ERC, BOM, variant and DFM gates use when present, besides those of the rule check
  // (WaffleRules.readModules).
  const GATE_MODULES = Object.freeze(["WaffleSchHarness", "WaffleCalculations", "WaffleCalculationChecks", "WaffleFindings", "WaffleWaivers", "WaffleQuery", "WaffleQueryFilter",
    "WafflePanel", "WaffleFabOutputs"]);
  // What the checks are about to read, and the one judge of whether they would read it again.
  // drc: the check of each board, for the DRC reports of the same release. stands(): no module that a gate uses
  // loaded, and nothing else the rule check read changed without an edit (WaffleRules.surroundings; copper that waited
  // for verification still does). same(): the rule check would also give the same result: no derived pour landed (it is
  // no authored edit, and a release settles pours itself, so it refuses none), and no copper waits.
  const loaded = () => [...GATE_MODULES, ...(globalThis.WaffleRules?.readModules || [])].filter(name => globalThis[name]).join();
  const STALE = "Something the checks read has changed since pre-flight. Run the checks again.";
  function readingOf(project, boards) {
    const host = openIn(project), held = host && WaffleProjectSession.capture(host), view = host?.revision?.(), drc = new Map();
    const surroundings = b => globalThis.WaffleRules?.surroundings(b), before = new Map(boards.map(b => [b, surroundings(b)]));
    const checked = () => boards.filter(b => drc.has(b.id)), waiting = b => drc.get(b.id).all.stats?.copperPending;
    const copper = b => WafflePolygonPour.inspectCopper(b, new Map(project.library.map(d => [d.id, d])), {project}).state;
    const modules = loaded();
    const ruled = () => checked().every(b => surroundings(b) === before.get(b) && (!waiting(b) || copper(b) === waiting(b)));
    // Without a host: a private copy, or a project whose content hash is compared (checkKey).
    const unmoved = () => !host || view !== undefined && globalThis.WaffleNavHost === host && held() && host.revision() === view;
    return {drc, stands: () => loaded() === modules && ruled(), same: () => unmoved() && !checked().some(waiting) && ruled()};
  }
  function preflight(project, ref, opts = {}) {
    const selected = plan(project, ref, opts), reading = readingOf(project, selected.sourceBoards);
    const result = evaluate(project, selected, opts, reading);
    if (!opts.reportOnly) remember(result.checks, project, {...review(project, selected.set, opts), reading});
    return result;
  }
  // The checks for the release's worker (release-jobs.js), which has no editor: with each board's full rule check, and
  // nothing remembered, since only the page can say whether they still hold.
  function examine(project, ref, opts = {}) {
    const drc = new Map();
    return {...evaluate(project, plan(project, ref, opts), opts, {drc}), drc, modules: loaded()};
  }
  function evaluate(project, selected, opts, {drc} = readingOf(project, selected.sourceBoards)) {
    const {set, sourceBoards} = selected, about = Waffle.coverage(project, set.board != null ? selected.board : null);
    const off = set.gates || {}, choice = opts.variants ?? set.variants;
    let tgts, checked, selectionError;
    try { ({packages: tgts, checked} = variantSelection(project, set, choice)); }
    catch (error) {
      tgts = [];
      // A missing assembly cannot be waived or disabled like a quality check.
      selectionError = {...check("variants", GATE_LABEL.variants, "fail", error.message, [], {action: "variants", label: "Open variants"}), overridable: false};
    }
    // One step for each board's rule check and for each other gate; opts.tell({index, total, label, part}) hears them begin.
    const gates = {
      drc: () => drcCheck(project, sourceBoards, J().drcReportLimit(set), (board, raw) => drc.set(board.id, raw), name => begin(GATE_LABEL.drc + (sourceBoards.length > 1 ? ": " + name : ""))),
      erc: () => ercCheck(project, about, opts.calculationSnapshot), bom: () => bomCheck(project, selected, tgts),
      variants: () => variantCheck(project, checked), placeholders: () => placeholderCheck(project, set, about), git: () => gitCheck(opts),
      // fab-presets: DFM against the board's fab preset (dfm.js); absent when no preset applies.
      ...(globalThis.WaffleDFM?.releaseGate && {dfm: () => WaffleDFM.releaseGate(project, set, check)})
    };
    const on = Object.keys(gates).filter(id => off[id] !== false), total = on.length + (off.drc === false ? 0 : sourceBoards.length - 1);
    let index = -1;
    const begin = label => {
      const step = {index: ++index, total, label};
      opts.tell?.(step);
      return opts.tell && (part => opts.tell({...step, part}));
    };
    const run = id => {
      if (id === "variants" && selectionError) return selectionError;
      if (off[id] === false) return check(id, GATE_LABEL[id], "skip", "Turned off for this job set.");
      if (id !== "drc") begin(GATE_LABEL[id]);
      try { return gates[id](); } catch (e) { return check(id, GATE_LABEL[id], "fail", "The check could not run: " + e.message); }
    };
    const checks = [...Object.keys(gates).map(run).filter(Boolean), outputsCheck(set)];
    // The release dialog can add override reasons, never rewrite a reviewed result.
    checks.forEach(Object.freeze);
    return {...scopeOf(selected), checks: Object.freeze(checks), ok: !checks.some(c => c.status === "fail"), targets: tgts};
  }
  async function preflightAsync(project, ref, opts = {}) {
    const selected = plan(project, ref, opts), prior = review(project, selected.set, opts);
    const calculationSnapshot = await prepareChecks(project, selected, opts);
    const unchanged = () => { if (prior.current?.() === false || prior.key !== checkKey(project, selected.set, opts)) fail("The design changed during pre-flight. Run the checks again."); };
    unchanged();
    const reading = readingOf(project, selected.sourceBoards);
    if (!opts.examine) return judge(evaluate(project, selected, {...opts, calculationSnapshot}, reading));
    // opts.examine: the same evaluation in the editor's worker (release-jobs.js), which sends each board's full check back.
    const {checks, drc, modules, ...result} = await opts.examine(selected.set, {...opts, calculationSnapshot});
    unchanged();
    // A gate does without a module that is not there, and passes: the worker must have what this window has.
    if (modules !== loaded()) fail("The checks ran with other modules than this window has. Run the checks again.");
    for (const [id, raw] of drc) reading.drc.set(id, raw);
    checks.forEach(Object.freeze);
    return judge({...result, checks: Object.freeze(checks)});
    function judge(result) { remember(result.checks, project, {...prior, reading}); return result; }
  }
  async function prepareChecks(project, {set, sourceBoards}, opts) {
    const R = globalThis.WaffleRules;
    // The DRC gate checks every rule: load the optional modules the board's rules use first.
    if (R && set.gates?.drc !== false) for (const board of sourceBoards)
      await globalThis.WaffleDRC?.prepare?.(R.stored(board, project) || R.defaults());
    return set.gates?.erc === false ? null : globalThis.WaffleERC?.prepareCalculations?.(project, {signal: opts.signal});
  }
  // Failed checks that no override (with a reason) covers.
  function blocking(checks, overrides = []) {
    const ok = new Set(overrides.filter(o => o && str(o.check) && str(o.reason) && o.reason.trim()).map(o => o.check));
    return checks.filter(c => c.status === "fail" && (c.overridable === false || !ok.has(c.id)));
  }

  function blockingMessage(blocked) {
    const required = blocked.find(c => c.overridable === false);
    return required ? required.summary : "Fix or give a reason for " + blocked.map(c => c.label).join(", ") + ".";
  }

  // ---------------------------------------------------------------- generating
  // The ODB++ writer lives in the translator worker. The file-script worker services the older generators.
  const FILE_WORKER_KINDS = new Set(["gerber", "ipc2581", "ipc356", "step", "kicad", "pnp", "assembly"]);
  const WORKER_KINDS = new Set([...FILE_WORKER_KINDS, "odb"]);
  const WORKER_GLOBALS = globalThis.WaffleReleaseWorkerModules;
  let workerUrl = null;
  try { workerUrl = typeof document !== "undefined" && document.currentScript?.src ? new URL("../../packages/fab-outputs/release-worker.js", document.currentScript.src).href : null; } catch { workerUrl = null; }
  // A worker that does not report its scripts loaded in this long is given up (the page makes the outputs).
  const START_MS = 15000;
  // One worker per release run; it keeps the project and the fabrication model between outputs.
  // Started through WaffleWorkerPool.script() (worker-pool.js, a lazy dependency): WKWebView and
  // WebKitGTK never start a worker from the file:// URL itself.
  function startWorker(project) {
    if (!workerUrl || typeof Worker !== "function" || !WORKER_GLOBALS) return null;
    const want = WORKER_GLOBALS.filter(([g]) => globalThis[g]).map(([g]) => g);
    let w;
    try { w = globalThis.WaffleWorkerPool?.script ? globalThis.WaffleWorkerPool.script(workerUrl) : new Worker(workerUrl); } catch { return null; }
    let seq = 0, broken = false, reason = "";
    const waiting = new Map();
    const ready = new Promise(resolve => {
      const give = why => { if (!broken) reason = why; broken = true; clearTimeout(dog); resolve(false); };
      const dog = setTimeout(() => { give("it did not start within " + START_MS / 1000 + " s"); try { w.terminate(); } catch { /* gone */ } }, START_MS);
      w.onmessage = e => {
        const m = e.data || {};
        if (m.type === "ready") {
          clearTimeout(dog);
          const missing = want.filter(g => !(m.globals || []).includes(g));
          if (missing.length) give("it could not load " + missing.join(", ")); else resolve(true);
        } else if (m.type === "result" && waiting.has(m.id)) { const p = waiting.get(m.id); waiting.delete(m.id); m.error ? p.reject(Error(m.error)) : p.resolve(m.result); }
      };
      w.onerror = e => { e.preventDefault?.(); give(e.message || "it stopped"); for (const p of waiting.values()) p.reject(Error("The output worker stopped.")); waiting.clear(); };
      try { w.postMessage({type: "init", globals: want}); } catch (e) { give(String(e?.message || e)); }
    });
    let version = null;
    const setProject = (p, v) => {
      if (broken || v === version) return;
      try { w.postMessage({type: "project", project: WaffleRevisionRecord.withoutSnapshotData(p)}); version = v; } catch { broken = true; }
    };
    if (project) setProject(project, "first");
    return {
      ready, setProject, get broken() { return broken; }, get reason() { return reason; },
      async run(set, out, opts) {
        if (broken || !await ready) throw Error("No worker.");
        const id = ++seq;
        // A watchdog: an output the worker has not answered in five minutes is made on the page instead.
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => { if (waiting.delete(id)) reject(Error("The output worker did not answer.")); }, 300000);
          waiting.set(id, {resolve: v => { clearTimeout(t); resolve(v); }, reject: e => { clearTimeout(t); reject(e); }});
          w.postMessage({type: "run", id, set, out, opts});
        });
      },
      stop() { try { w.terminate(); } catch { /* gone */ } for (const p of waiting.values()) p.reject(Error("Cancelled.")); waiting.clear(); broken = true; }
    };
  }
  // A worker kept between runs (the Release page): scripts load once, the project is sent again
  // only when the design changed, and cancel() ends a run in flight (the next run starts a new one).
  function workerPool() {
    let inner = null;
    return {
      for(project, version) {
        if (!inner || inner.broken) inner = startWorker(null);
        inner?.setProject(project, version);
        return inner;
      },
      cancel() { inner?.stop(); inner = null; },
      close() { inner?.stop(); inner = null; }
    };
  }
  const translatorWorker = () => !!globalThis.document && !!globalThis.WaffleLazy;
  function workerFor(opts, project, inputs) {
    let started = false, worker;
    return {
      get() {
        if (!started) {
          started = true;
          if (typeof opts.worker?.for === "function") worker = opts.worker.for(project, inputs.worker());
          else if (opts.worker === true) worker = startWorker(project);
        }
        return worker;
      },
      stop() { if (opts.worker === true) worker?.stop(); }
    };
  }
  // The runAsync hook: an output comes from the cache, else the worker, else the page.
  function interceptor({inputs, cache, workers, stats, set, date, revision, current, signal, provenance}) {
    // Retained import records can change without a corresponding editable design revision.
    const retainedSource = Array.isArray(provenance) ? provenance.some(Boolean) : !!provenance;
    let translation;
    const intercept = async (out, ctx, fallback, effective = ctx) => {
      if (signal?.aborted || !current()) return {skip: "Cancelled."};
      const canOffload = WORKER_KINDS.has(out.kind), translated = canOffload && translatorWorker();
      const host = globalThis.WaffleNavHost;
      // A folder's translator can discover retained records even before the caller has loaded them.
      const folder = translated && host?.project?.() === ctx.project ? host.folderProject?.() : null;
      const key = canOffload && (retainedSource || folder?.hasImportIndexes?.()) ? null : outputKey(inputs, out, ctx);
      const hit = key && cache.get(key);
      if (hit) { stats.cached++; return {res: copyResult(hit), cached: true}; }
      // The file worker only receives the editable project and job options.
      const worker = !translated && !ctx.panel && !retainedSource && FILE_WORKER_KINDS.has(out.kind) ? workers.get() : null;
      let res = null;
      if (translated) {
        const client = await WaffleLazy.need("WaffleTranslatorClient");
        translation ??= client.exportSession?.(ctx.project);
        const request = J().translatedOutput(effective, out, (id, model, options) =>
          (translation || client).export(id,model,{...options,provenance,signal}));
        res = request.pending ? await request.pending : request;
        stats.worker++;
      } else if (worker) {
        try { res = await worker.run({...set, outputs: [out]}, out, {date: date.toISOString(), revision}); }
        catch (e) { if (signal?.aborted) return {skip: "Cancelled."}; res = null; stats.workerError ||= worker.reason ? "The output worker could not start: " + worker.reason + "." : String(e?.message || e); }
        // An output the worker could not make is made again on the page, so a release is never short
        // of an output the page can make; the page's result (or error) is the one kept.
        if (res?.status === "error") { stats.workerError ||= (out.label || out.kind) + ": " + (res.message || "failed in the output worker") + "."; res = null; }
        if (res) stats.worker++;
      }
      if (!res) {
        const p = fallback();
        if (!p.res) return p;
        res = p.res.pending ? await p.res.pending : p.res;
        stats.page++;
      }
      if (signal?.aborted || !current()) return {skip: "Cancelled."};
      if (key && res.status !== "error" && res.status !== "skipped") cache.set(key, copyResult(res));
      return {res};
    };
    return Object.assign(intercept,{close:()=>translation?.close()});
  }
  // A standalone caller has no edit counter. Keep every output, including
  // shared variant contexts, on one private image even if the caller edits
  // and then restores the source during a progress callback.
  function renderImage(project, set, preview) {
    const image = WaffleRevisionRecord.withoutSnapshotData(project);
    // Keep board-only previews on the same inputs as the output fingerprints.
    if (preview && set.outputs.every(o => !o.enabled || o.kind === "readme" || boardOnly(o.kind)))
      image.documents = boardDocuments(project.documents);
    return JSON.stringify(image);
  }
  async function captureRun(source, ref, opts, {changed, preview = false}, body) {
    const host = globalThis.WaffleNavHost?.project?.() === source ? globalThis.WaffleNavHost : null;
    const set = J().resolve(source, ref, opts);
    const image = host?.authoredRevision || host?.revision ? null : renderImage(source, set, preview);
    // The folder translator needs the live project to look up retained records.
    const project = host ? source : JSON.parse(image), active = project.activeVariant;
    const selected = select(project, set, opts);
    function capture(revision) {
      if (!host) return () => true;
      const valid = globalThis.WaffleProjectSession.capture(host, {revision});
      return () => globalThis.WaffleNavHost === host && valid() && project.activeVariant === active &&
        (image === null || image === renderImage(source, set, preview));
    }
    // A derived pour may advance the view revision while settling.
    const sameDesign = capture(!!host?.authoredRevision);
    if (!opts.signal?.aborted) await J().settle?.(project, set, opts, opts.progress);
    if (!sameDesign()) fail(changed);
    const current = capture(true);
    let inputs, cache, workers;
    const stats = {cached: 0, worker: 0, page: 0};
    async function run(set, {date, revision, progress, changed, design, ruleChecks}) {
      if (!workers) {
        cache = opts.cache || createCache();
        inputs = fingerprints(project, design);
        workers = workerFor(opts, project, inputs);
      }
      const intercept = interceptor({inputs, cache, workers, stats, set, date, revision, current, signal: opts.signal, provenance: opts.provenance});
      try {
        const produced = await J().runAsync(project, set, {date, revision, intercept, ruleChecks, signal: opts.signal, settle: false,
          odbEnabled: opts.odbEnabled, provenance: opts.provenance}, progress);
        if (!current()) fail(changed);
        return produced;
      } finally { intercept.close(); }
    }
    try {
      const result = await body({project, selected, current, run, stats});
      if (!current() || (!host && image !== renderImage(source, set, preview))) fail(changed);
      return result;
    } finally { workers?.stop(); }
  }
  // A preview of one job set: its files as a folder, for one variant.
  function previewOf(project, {set: base, board}, opts) {
    const tg = opts.variant === undefined ? targets(project, base)[0] : {ref: currentVariant(project, opts.variant)?.id ?? null};
    return {revision: J().revisionOf(project, base, opts, board), set: {...base, zip: false, package: base.package?.mode === "zip" ? {mode: "folder"} : base.package,
      outputs: outputsFor(project, base.outputs, tg)}};
  }
  /** The editor's preview run (release-session.js): no gates and no manifest. opts.make gets {set, options}. */
  async function previewAsync(source, ref, opts) {
    const {set: base, selected, unchanged} = await settled(source, ref, opts, "The design changed while generating outputs.");
    const {set, revision} = previewOf(source, selected, opts);
    const result = await opts.make({set, options: {date: dateOf(opts.date), revision, odbEnabled: J().odbAvailable(opts), provenance: opts.provenance, calculationSnapshot: await ercInputs(source, base, opts)}});
    unchanged();
    return result;
  }
  // A preview run of one job set (the Release page's cards): no gates, no manifest, the same cache.
  async function generate(source, ref, opts = {}) {
    const date = dateOf(opts.date), changed = "The design changed while generating outputs.";
    return captureRun(source, ref, opts, {changed, preview:true}, async ({project, selected, run, stats}) => {
      const {set, revision} = previewOf(project, selected, opts);
      const produced = await run(set, {date, revision, progress: opts.progress, changed});
      return {...produced, stats};
    });
  }
  // A preview can hand binary files to a worker, which detaches their buffers.
  // Neither callers nor cached entries should share mutable output with a release.
  function copyResult(r) {
    const files = (r.files || []).map(({name, data}) => ({name, data: J().copyData(data)}));
    return {...r, files, warnings: [...(r.warnings || [])],
      ...(r.bom && {bom: r.bom.map(row => row.slice())}),
      ...(r.translationReports && {translationReports: Waffle.clone(r.translationReports)})};
  }

  // A hash that ignores what changes on every run: dates and times, and the SHA-256 lines that
  // list other files. Two releases of the same design on different days get the same stable hash,
  // so Compare shows real changes. Stored ZIPs (Gerber packs, xlsx) hash their entries' stable hashes.
  const DATES = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:?\d{2}(?::?\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?|D:\d{8,14}(?:[-+Z][\d']*)?|\b[0-9a-f]{64}\b|\b\d{8}T?\d{4,6}\b/g;
  function latin1(b) { let t = ""; for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode.apply(null, b.subarray(i, i + 8192)); return t; }
  function stableHash(data, depth = 0) {
    const b = J().bytesOf(data);
    if (depth < 2 && b.length > 22 && b[0] === 0x50 && b[1] === 0x4b) {
      const parts = storedEntries(b);
      if (parts) return J().sha256(parts.map(e => e.name + ":" + stableHash(e.data, depth + 1)).join("\n"));
    }
    const head = b.subarray(0, 4096);
    if (head.includes(0) && !/^%PDF/.test(latin1(b.subarray(0, 5)))) return J().sha256(b);
    return J().sha256(latin1(b).replace(DATES, "#"));
  }
  // Stored (uncompressed) entries only. ZIP limits as WaffleSexpr.unzip (sexpr.js): at most 10000
  // entries and 512 MB in all (entries may overlap, so the sum is capped), each inside the file.
  function storedEntries(b) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength), out = [], floor = Math.max(0, b.length - 65557);
    let end = b.length - 22, total = 0;
    while (end >= floor && v.getUint32(end, true) !== 0x06054b50) end--;
    if (end < floor || v.getUint16(end + 10, true) > 10000) return null;
    let cd = v.getUint32(end + 16, true);
    for (let i = 0, n = v.getUint16(end + 10, true); i < n; i++) {
      if (cd + 46 > b.length) return null;
      const method = v.getUint16(cd + 10, true), size = v.getUint32(cd + 20, true), nl = v.getUint16(cd + 28, true), local = v.getUint32(cd + 42, true);
      if (method !== 0 || local + 30 > b.length) return null;
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      if (start + size > b.length || (total += size) > 512 * 1024 * 1024) return null;
      out.push({name: latin1(b.subarray(cd + 46, cd + 46 + nl)), data: b.subarray(start, start + size)});
      cd += 46 + nl + v.getUint16(cd + 30, true) + v.getUint16(cd + 32, true);
    }
    return out;
  }

  // ---------------------------------------------------------------- manifest
  // The app version (about.js); headless hosts pass opts.toolVersion (the MCP reads about.js).
  let hostVersion = null;
  const toolVersion = () => globalThis.WaffleAbout?.VERSION || hostVersion || "dev";
  function waiversOf(boards) {
    const out = [];
    for (const d of boards) if (Array.isArray(d.drcWaivers)) for (const w of d.drcWaivers.slice(0, 500))
      out.push({board: d.name, id: w.id, rule: w.rule || w.ruleName || w.type || null, note: str(w.note) ? w.note.slice(0, 500) : "", objects: Array.isArray(w.objects) ? w.objects.slice(0, 20) : []});
    return out;
  }
  function bomSnapshot(project, set = {outputs: []}, variant) {
    if (!globalThis.WaffleBOM) return null;
    try { return J().bomSnapshot(J().releaseBOMs(project, set, variant).next().value.rows); }
    catch { return null; }
  }
  function packageBOM(project, set, variant, run) {
    const outputs = set.outputs.filter(o => o.kind === "bom" && o.enabled);
    if (!outputs.length) return bomSnapshot(project, set, variant);
    // Legacy records have one BOM. Distinct views or failed files cannot safely
    // be collapsed into one parts comparison. Their file hashes remain distinct.
    const first = run.boms?.get(outputs[0].id);
    if (!first || outputs.length === 1) return first || null;
    const expected = JSON.stringify(first);
    return outputs.slice(1).every(o => JSON.stringify(run.boms.get(o.id)) === expected) ? first : null;
  }
  const esc = s => String(s ?? "").replace(/[\\`*_[\]<>|]/g, "\\$&").replace(/\r?\n/g, " ");
  function releaseMarkdown(m) {
    const L = [];
    L.push("# " + esc(m.name), "", "| | |", "|---|---|", "| Project | " + esc(m.project) + " |", "| Revision | " + esc(m.revision) + " |");
    if (m.variant) L.push("| Variant | " + esc(m.variant.name) + " |");
    L.push("| Date | " + m.date + " |", "| Job set | " + esc(m.job.name) + (m.job.preset ? " (preset)" : m.job.from ? " (from " + esc(m.job.from) + ")" : "") + " |",
      "| Package | " + m.package.mode + (m.package.vendor ? " (" + esc(m.package.vendor) + ")" : "") + " |",
      "| Waffle | " + esc(m.tool.version) + " |", "| Git commit | " + (m.git?.commit ? m.git.commit + (m.git.branch ? " (" + esc(m.git.branch) + ")" : "") + (m.git.dirty ? ", uncommitted changes" : "") : "none") + " |",
      "| Rules hash | " + m.rulesHash.slice(0, 16) + " |", "| Design hash | " + m.designHash.slice(0, 16) + " |", "");
    if (m.notes) L.push("## Notes", "", esc(m.notes), "");
    L.push("## Pre-flight", "");
    for (const g of m.gates) {
      const o = m.overrides.find(x => x.check === g.id);
      L.push("- " + (g.status === "pass" ? "[x]" : g.status === "skip" ? "[-]" : "[ ]") + " **" + esc(g.label) + "**: " + esc(g.summary) + (o ? " *Overridden: " + esc(o.reason) + "*" : ""));
    }
    L.push("");
    if (m.waivers.length) { L.push("## DRC waivers", ""); for (const w of m.waivers) L.push("- " + esc(w.board) + ": " + esc(w.rule || "rule") + (w.note ? ": " + esc(w.note) : "")); L.push(""); }
    L.push("## Outputs", "", "| Output | Status | Summary |", "|---|---|---|");
    for (const o of m.outputs) {
      const label = o.variant ? o.label + " (" + o.variant.name + ")" : o.label;
      L.push("| " + esc(label) + " | " + o.status + " | " + esc([o.summary, o.message].filter(Boolean).join(" — ")) + " |");
    }
    L.push("", "## Files", "", "| File | Bytes | SHA-256 |", "|---|---:|---|");
    for (const f of m.files) L.push("| " + esc(f.path) + " | " + f.bytes + " | `" + f.sha256 + "` |");
    L.push("", "release.json has the same facts in machine-readable form. Check the files with `shasum -a 256` (macOS) or `sha256sum` (Linux).", "");
    return L.join("\n");
  }

  // The packages of a release, one per variant. opts: a settled date and revision.
  function packagesOf(project, base, opts) {
    const named = variantList(project).length > 0;
    return targets(project, base, opts.variants ?? base.variants).map(tg => {
      const name = packageName(project, base, {...opts, variant: named ? tg.name : ""});
      // The job's own folder becomes the package; outputs run on this variant unless they pin one.
      return {tg, name, named, set: {...base, folder: name, zip: false, package: base.package?.mode === "zip" ? {mode: "folder"} : base.package,
        outputs: outputsFor(project, base.outputs, tg)}};
    });
  }

  // A release stops at a failed check that nobody overrode.
  function gate(blocked, opts) {
    const required = blocked.find(c => c.overridable === false);
    if (required) fail(required.summary);
    if (blocked.length && opts.force !== true) fail("Pre-flight failed: " + blocked.map(c => c.label + " (" + c.summary + ")").join("; ") + " Fix it, or override it with a reason.");
  }

  // ---------------------------------------------------------------- release
  // The release steps as a generator: it yields one job run per variant ({set, tg, t}) and gets the
  // run back, so release() (asynchronous: cache, worker, progress, cancel) and releaseSync()
  // (headless MCP) share every other line.
  function* steps(project, selected, opts, source = project) {
    const Jo = J(), {set: base, board, sourceBoards} = selected, date = dateOf(opts.date);
    if (!Number.isFinite(date.getTime())) fail("Use an ISO 8601 date such as 2026-01-31T12:00:00Z.");
    const prior = approval(opts.preflight?.checks, project, base, opts, source);
    if (!prior && reviewed.has(opts.preflight?.checks))
      fail(STALE);
    const designH = designHash(project);
    // opts.judged: the raw checks behind opts.preflight, which the page judged for its worker (release-jobs.js).
    const reading = prior?.reading ?? (opts.judged ? {drc: new Map(opts.judged), same: () => true} : readingOf(project, sourceBoards));
    const pf = prior || opts.judged ? opts.preflight : evaluate(project, selected, {...opts, tell: null}, reading);
    // The DRC report reads the check the gate made. Not for a variant's copy of the design, which that check did not read.
    const ruleChecks = (p, doc) => p === project && reading.same() ? reading.drc.get(doc.id) : undefined;
    const overrides = (opts.overrides || []).filter(o => o && str(o.check) && str(o.reason) && o.reason.trim()).map(o => ({check: o.check, reason: o.reason.trim().slice(0, 500)}));
    const blocked = blocking(pf.checks, overrides);
    if (str(opts.toolVersion) && /^[\w.+-]{1,40}$/.test(opts.toolVersion)) hostVersion = opts.toolVersion;
    gate(blocked, opts);
    const revision = Jo.revisionOf(project, base, opts, board), planned = packagesOf(project, base, {...opts, date, revision});
    const scope = scopeOf(selected);
    const rulesH = sourceBoards.length > 1 ? hash(sourceBoards.map(d => [d.id, rulesHash(project, d)])) : rulesHash(project, board);
    const packages = [], files = [];
    {
      for (const [t, {tg, name, named, set}] of planned.entries()) {
        const run = yield {set, tg, name, t, date, revision, designH, ruleChecks, count: planned.length};
        if (opts.signal?.aborted) fail("Cancelled.");
        const r = run.report;
        // The runner already hashed the exact bytes shipped in folder packages.
        const fileRows = [], byName = new Map(run.files.map(file => [file.name, {file}]));
        for (const f of r.outputs) for (const x of f.files) {
          const entry = byName.get(name + "/" + x.name);
          if (entry) entry.sha256 = x.sha256;
          fileRows.push({path: x.name, bytes: x.bytes, sha256: x.sha256, stable: stableHash(entry?.file.data ?? ""), output: f.id});
        }
        const gates = pf.checks.map(c => ({id: c.id, label: c.label, status: c.status, summary: c.summary}));
        const manifest = {format: "atrium-release", version: VERSION, name, project: project.name || "Project", ...scope, revision, variant: named ? {id: tg.ref ?? null, name: tg.name} : null,
          date: date.toISOString(), job: {name: base.name, preset: !!base.preset, from: base.from || null}, package: {...base.package},
          tool: {name: "Waffle", version: toolVersion()}, git: opts.git && opts.git.available !== false ? {commit: opts.git.commit || null, branch: opts.git.branch || null, dirty: !!opts.git.dirty} : null,
          rulesHash: rulesH, designHash: designH, gates, overrides, waivers: waiversOf(sourceBoards), notes: str(opts.notes) ? opts.notes.slice(0, 4000) : "",
          // A gate output (DRC/ERC report over its limit) whose check was overridden does not fail the package.
          ok: !blocked.length && r.outputs.every(o => o.status !== "error" && (o.status !== "failed" || overrides.some(v => v.check === o.kind))),
          outputs: r.outputs.map(({id, kind, label, status, summary, message, warnings, variantId}) => {
            const output = {id, kind, label, status, summary, message, warnings: warnings.slice(0, 50)};
            if (variantId !== undefined && variantId !== (tg.ref ?? null))
              output.variant = {id: variantId, name: variantId === null ? "Base" : findVariant(project, {id: variantId}).name};
            return output;
          }),
          files: fileRows};
        const md = releaseMarkdown(manifest), mdBytes = Jo.utf8(md);
        const markdown = {name: name + "/RELEASE.md", data: mdBytes};
        const mdHash = Jo.sha256(mdBytes);
        byName.set(markdown.name, {file: markdown, sha256: mdHash});
        manifest.files = [...fileRows, {path: "RELEASE.md", bytes: mdBytes.length, sha256: mdHash, output: "release"}];
        const json = JSON.stringify(manifest, null, 2) + "\n";
        let out = [...run.files, markdown, {name: name + "/release.json", data: json}];
        if (base.package?.mode === "zip") out = [{name: name + ".zip", data: globalThis.WaffleZip.create(out, {date})}];
        const packageFiles = out.map(file => {
          const entry = byName.get(file.name);
          const digest = entry?.file === file ? entry.sha256 : null;
          return {name: file.name, bytes: Jo.bytesOf(file.data).length, sha256: digest ?? Jo.sha256(file.data)};
        });
        packages.push({variant: named ? tg.name : null, variantId: tg.ref ?? null, name, ok: manifest.ok, report: r, manifest,
          files: packageFiles, bom: packageBOM(project, set, tg.ref, run)});
        files.push(...out);
      }
    }
    const name = packages.length === 1 ? packages[0].name : packageName(project, base, {...opts, date, revision});
    const id = "r" + hash([name, date.toISOString(), designH, jobInputs(base), packages.map(p => [p.variantId, p.manifest.files.map(f => f.sha256)])]).slice(0, 12);
    const record = {id, name, date: date.toISOString(), ...scope, revision, job: base.name, from: base.from || (base.preset ? base.name : null),
      package: {...base.package}, tool: toolVersion(), git: packages[0]?.manifest.git || null, rulesHash: rulesH, designHash: designH, notes: str(opts.notes) ? opts.notes.slice(0, 4000) : "",
      overrides, gates: pf.checks.map(c => ({id: c.id, status: c.status, summary: c.summary})), ok: packages.every(p => p.ok),
      packages: packages.map(p => ({variant: p.variant, variantId: p.variantId, name: p.name, ok: p.ok, files: p.manifest.files.slice(0, MAX_FILES).map(f => ({path: f.path, bytes: f.bytes, sha256: f.sha256, ...(f.stable ? {stable: f.stable} : {})})),
        archive: p.files.length === 1 && /\.zip$/.test(p.files[0].name) ? p.files[0] : null, bom: p.bom}))};
    return {name, ok: record.ok, packages, files: opts.files === false ? files.map(f => ({name: f.name})) : files, record};
  }
  // The open design with its pours settled, and what refuses the run when the design moves after that.
  async function settled(source, ref, opts, changed) {
    const set = J().resolve(source, ref, opts), selected = select(source, set, opts), host = openIn(source), active = source.activeVariant;
    const capture = revision => {
      const valid = WaffleProjectSession.capture(host, {revision});
      return () => { opts.signal?.throwIfAborted(); if (!valid() || source.activeVariant !== active) fail(changed); };
    };
    const sameDesign = capture(!!host.authoredRevision);   // a derived pour may advance the view revision while settling
    await J().settle?.(source, set, opts, opts.progress);
    sameDesign();
    return {set, selected, unchanged: capture(true)};
  }
  const ercInputs = async (project, set, opts) => set.outputs.some(o => o.enabled && o.kind === "erc") ? await globalThis.WaffleERC?.prepareCalculations?.(project, {signal: opts.signal}) : null;
  /** The editor's release: the page prepares and judges, its worker (opts.pack, opts.examine: release-jobs.js) checks and
   *  makes. Refuses when the design, the job or anything else that the checks read moved meanwhile. */
  async function releaseAsync(source, ref, opts) {
    const {set, selected, unchanged} = await settled(source, ref, opts, "The design changed while making the release."), date = dateOf(opts.date);
    let preflight = opts.preflight, prior = approval(preflight?.checks, source, set, opts, source);
    if (opts.recheck ? !prior?.reading.same() : !reviewed.has(preflight?.checks)) {
      preflight = await preflightAsync(source, set, opts);
      prior = approval(preflight.checks, source, set, opts, source);
    }
    unchanged();
    if (!prior) fail(STALE);
    gate(blocking(preflight.checks, opts.overrides), opts);
    const revision = J().revisionOf(source, set, opts, selected.board);
    const result = await opts.pack({set, packages: packagesOf(source, set, {...opts, date, revision}), options: {date, revision, variants: opts.variants, overrides: opts.overrides, notes: opts.notes,
      force: opts.force, git: opts.git, toolVersion: toolVersion(), odbEnabled: J().odbAvailable(opts), provenance: opts.provenance,
      calculationSnapshot: await ercInputs(source, set, opts),
      preflight: {checks: preflight.checks}, judged: prior.reading.same() ? [...prior.reading.drc] : []}});
    unchanged();
    if (!prior.reading.stands()) fail(STALE);
    return result;
  }
  async function release(source, ref, opts = {}) {
    if (opts.signal?.aborted) throw Object.assign(Error("Cancelled."), {name:"AbortError"});
    const changed = "The design changed while preparing the release.";
    return captureRun(source, ref, opts, {changed}, async ({project, selected, current, run, stats}) => {
      const checks = opts.preflight?.checks;
      if (opts.recheck && reviewed.has(checks) && !approval(checks, project, selected.set, opts, source)?.reading.same()) opts = {...opts, preflight: null};
      if (!reviewed.has(opts.preflight?.checks)) opts = {...opts, calculationSnapshot: await prepareChecks(project, selected, opts)};
      if (!current()) fail(changed);
      const g = steps(project, selected, opts, source);
      let step = g.next();
      while (!step.done) {
        const {set, tg, t, date, revision, designH, ruleChecks, count} = step.value;
        const n = set.outputs.length, progress = opts.progress && (e => opts.progress({...e, variant: tg.name, index: t * n + e.index, total: n * count}));
        step = g.next(await run(set, {date, revision, progress, changed: "The design changed while making the release.", design: designH, ruleChecks}));
      }
      return {...step.value, stats};
    });
  }
  // The release itself, straight through: called by MCP and scripts, and by the editor's worker (release-jobs.js), which
  // adds translate (the exporters with their reports), made (outputs the page drew) and tell (how far it is).
  function releaseSync(project, ref, opts = {}) {
    const {odbEnabled, provenance, translate, made, tell, calculationSnapshot} = opts, g = steps(project, plan(project, ref, opts), opts);
    let step = g.next();
    while (!step.done) {
      const {set, name, date, revision, ruleChecks, t, count} = step.value;
      let done = 0, total = 0;   // one step for each output, and one to pack the package
      const run = J().run(project, set, {date, revision, ruleChecks, odbEnabled, provenance, translate, made, calculationSnapshot,
        tell: tell && (e => { done = t * (e.total + 1); total = count * (e.total + 1); tell({index: done + e.index, total, label: e.label}); done += e.total; })});
      tell?.({index: done, total, label: name});
      step = g.next(run);
    }
    return step.value;
  }
  // ---------------------------------------------------------------- history
  const list = project => Array.isArray(project?.releases) ? project.releases.filter(r => plain(r) && str(r.id) && str(r.name) && Array.isArray(r.packages)) : [];
  function add(project, record) {
    if (!plain(record) || !str(record.id) || !Array.isArray(record.packages)) fail("Not a release record.");
    if (!Array.isArray(project.releases)) project.releases = [];
    project.releases = project.releases.filter(r => r?.id !== record.id);
    project.releases.push(JSON.parse(JSON.stringify(record)));
    while (project.releases.length > MAX_RECORDS) project.releases.shift();
    return record;
  }
  function removeRecord(project, id) {
    const before = list(project).length;
    if (Array.isArray(project.releases)) project.releases = project.releases.filter(r => r?.id !== id);
    if (Array.isArray(project.releases) && !project.releases.length) delete project.releases;
    return before !== list(project).length;
  }

  // ---------------------------------------------------------------- compare
  // Older release records only stored the display name. Once both sides
  // have IDs, renaming a variant cannot detach its history or adopt a namesake.
  function packagePairs(a, b, requested) {
    const identified = [...a, ...b].every(p => p.variantId !== undefined);
    const key = p => identified ? p.variantId : p.variant ?? "Base";
    const pairs = new Map();
    for (const [side, packages] of [[0, a], [1, b]]) for (const p of packages) {
      const k = key(p);
      if (!pairs.has(k)) pairs.set(k, []);
      const pair = pairs.get(k);
      if (pair[side]) fail("This release has multiple packages for " + (p.variant ?? "Base") + ".");
      pair[side] = p;
    }
    if (requested === undefined) return [...pairs.values()];
    const find = test => [...pairs.values()].filter(pair => pair.some(test));
    const ids = find(p => p.variantId === requested);
    const matches = ids.length ? ids : find(p => (p.variant ?? "Base") === (requested ?? "Base"));
    if (matches.length !== 1) fail("Choose an unambiguous release variant. Could not match " + requested + ".");
    return matches;
  }
  // Prefer exact paths. Only match files renamed by revision, date or
  // variant when the remaining names pair unambiguously on both sides.
  function normalizedFiles(rec, pkg, files) {
    const word = x => new RegExp("(^|[^A-Za-z0-9])" + String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=[^A-Za-z0-9]|$)", "g");
    const patterns = [rec.revision, rec.date?.slice(0, 10), pkg.variant].filter(Boolean).map(word);
    const matched = new Map();
    for (const f of files.values()) {
      const key = patterns.reduce((s, re) => s.replace(re, "$1{}"), f.path);
      matched.set(key, matched.has(key) ? null : f);
    }
    return matched;
  }
  function compareFiles(files, a, pa, b, pb, multiple) {
    const byPath = pkg => new Map((pkg?.files || []).map(f => [f.path, f]));
    const left = byPath(pa), right = byPath(pb);
    const pathOf = (pkg, file) => multiple ? pkg.name + "/" + file.path : file.path;
    function match(o, f) {
      const path = pathOf(pb, f);
      if (o.sha256 === f.sha256) files.same.push(path);
      else if (o.stable && o.stable === f.stable) files.datesOnly.push(path);
      else files.changed.push({path, before: o.bytes, after: f.bytes});
      left.delete(o.path);
      right.delete(f.path);
    }
    for (const [path, f] of right) if (left.has(path)) match(left.get(path), f);
    if (left.size && right.size) {
      const old = normalizedFiles(a, pa, left), next = normalizedFiles(b, pb, right);
      for (const [key, f] of next) if (f && old.get(key)) match(old.get(key), f);
    }
    for (const f of left.values()) files.removed.push({path: pathOf(pa, f), bytes: f.bytes});
    for (const f of right.values()) files.added.push({path: pathOf(pb, f), bytes: f.bytes});
  }
  function byRef(rows) {
    const parts = new Map();
    for (const row of rows || []) if (!row[4]) {
      for (const ref of String(row[0]).split(",")) if (ref) parts.set(ref, row);
    }
    return parts;
  }
  function compare(a, b, opts = {}) {
    if (!plain(a) || !plain(b)) fail("Choose two releases to compare.");
    const pairs = packagePairs(a.packages || [], b.packages || [], opts.variant), multiple = pairs.length > 1;
    const files = {added: [], removed: [], changed: [], same: [], datesOnly: []};
    const bom = {added: [], removed: [], changed: [], available: false};
    const part = r => ({comment: r[1], footprint: r[2], mpn: r[3]});
    const notes = [];
    for (const [pa, pb] of pairs) {
      compareFiles(files, a, pa, b, pb, multiple);
      const pkg = pb || pa, label = pkg.variant ?? "Base";
      // A missing package is an addition/removal. A missing BOM in an
      // existing package is unknown, never an empty list of parts.
      if ((pa && !pa.bom) || (pb && !pb.bom)) {
        bom.incomplete = true;
        notes.push((multiple ? label + " — " : "") + "A complete, single BOM is unavailable for one or both releases. Compare the output files instead.");
        continue;
      }
      bom.available = true;
      const ba = byRef(pa?.bom), bb = byRef(pb?.bom);
      const position = ref => multiple ? {ref, variant: label, variantId: pkg.variantId} : {ref};
      for (const [ref, r] of bb) {
        const o = ba.get(ref);
        if (!o) { bom.added.push({...position(ref), ...part(r)}); continue; }
        const fields = ["comment", "footprint", "mpn"].filter((_, i) => o[i + 1] !== r[i + 1]);
        if (fields.length) bom.changed.push({...position(ref), fields, before: part(o), after: part(r)});
      }
      for (const [ref, r] of ba) if (!bb.has(ref)) bom.removed.push({...position(ref), ...part(r)});
    }
    const nat = (x, y) => x.ref.localeCompare(y.ref, undefined, {numeric: true});
    for (const l of [bom.added, bom.removed, bom.changed]) l.sort(nat);
    let design = null;
    if (a.board !== undefined && b.board !== undefined && a.board !== b.board) notes.push("The releases target different boards.");
    if (a.panel !== undefined && b.panel !== undefined && a.panel !== b.panel) notes.push("The panel selection changed.");
    if (a.designHash && a.designHash === b.designHash) notes.push("The design is identical (same design hash).");
    if (a.rulesHash !== b.rulesHash) notes.push("The design rules changed.");
    if (opts.before && opts.after && globalThis.WaffleDiff) {
      try { const d = WaffleDiff.compare(opts.before, opts.after); design = {summary: d.summary, changes: d.changes.slice(0, 200).map(c => ({severity: c.severity, category: c.category, text: c.text}))}; }
      catch (e) { notes.push("Design diff failed: " + e.message); }
    } else if (a.designHash !== b.designHash) notes.push(opts.before && opts.after ? "The design diff engine is not loaded." :
      "For a design diff, both designs are needed: a release made in this session, a Git commit, or the open design.");
    if (files.datesOnly.length) notes.push(files.datesOnly.length + " file" + (files.datesOnly.length === 1 ? " differs" : "s differ") + " only in dates, times or checksums.");
    return {a: {id: a.id, name: a.name}, b: {id: b.id, name: b.name}, files, bom, design, notes};
  }

  // ---------------------------------------------------------------- headless (MCP release / list_releases)
  // h: {project(), board(p, id), dateOf(text), text(data) -> {binary, body}, state}. release_run keeps
  // the files in h.state.release until release_done; the host writes them one at a time.
  const brief = r => ({id: r.id, name: r.name, board: r.board, panel: r.panel, date: r.date, revision: r.revision, job: r.job, ok: !!r.ok, package: r.package, git: r.git || null,
    overrides: r.overrides || [], gates: r.gates || [], packages: (r.packages || []).map(p => ({name: p.name, variant: p.variant, variantId: p.variantId, ok: p.ok, files: (p.files || []).length}))});
  function headless(op, a, h) {
    const p = h.project();
    const setOf = () => {
      let set = J().resolve(p, a.definition ?? a.job ?? fail("Name a job set (job) or pass a definition."), a);
      if (a.package) set = {...set, package: a.package === "vendor" ? {mode: "vendor", vendor: a.vendor || set.package?.vendor || "JLCPCB"} : {mode: a.package}, zip: a.package === "zip"};
      if (a.board != null) set.board = h.board(p, a.board).id;
      return set;
    };
    const opts = () => ({date: h.dateOf(a.date), revision: a.revision, variants: a.variants, overrides: a.overrides || [], notes: a.notes,
      odbEnabled:a.odbEnabled!==false,provenance:a.provenance,
      git: a.git || {available: false, reason: "No Git repository: the release records no commit."}, toolVersion: a.tool_version});
    if (op === "release_plan") {
      // A dry run returns a report, never a reusable approval. release_run checks
      // the live inputs again, so there is no design fingerprint to retain here.
      const set = setOf(), o = opts(), selected = plan(p, set, o);
      const pf = evaluate(p, selected, o), named = variantList(p).length > 0, blocked = blocking(pf.checks, o.overrides);
      o.revision = J().revisionOf(p, selected.set, o, selected.board);
      return {job: set.name, board: pf.board, panel: pf.panel, preset: !!set.preset, package: set.package, revision: o.revision, date: o.date.toISOString(),
        packages: pf.targets.map(t => ({variant: named ? t.name : null, variantId: t.ref ?? null, name: packageName(p, set, {...o, variant: named ? t.name : ""}) + (set.package.mode === "zip" ? ".zip" : "/")})),
        checks: pf.checks, blocking: blocked.map(c => c.id), ready: pf.targets.length > 0 && !blocked.length,
        outputs: set.outputs.map(x => ({id: x.id, kind: x.kind, group: J().groupOf(x.kind), label: x.label || J().KINDS[x.kind]?.label || x.kind, enabled: x.enabled}))};
    }
    if (op === "release_run") {
      const out = releaseSync(p, setOf(), opts());
      h.state.release = out;
      return {name: out.name, ok: out.ok, record: out.record, files: out.files.map(f => f.name),
        packages: out.packages.map(k => ({name: k.name, variant: k.variant, variantId: k.variantId, ok: k.ok, outputs: k.manifest.outputs, files: k.files}))};
    }
    if (op === "release_file") {
      const f = h.state.release?.files[a.index] || fail("Run the release first.");
      const t = h.text(f.data);
      return [{name: f.name, binary: t.binary}, t.body];
    }
    if (op === "release_done") { h.state.release = null; return {}; }
    if (op === "list_releases") return {releases: list(p).map(brief)};
    fail("Unknown release operation " + op + ".");
  }

  return Object.freeze({VERSION, GATE_MODULES, WORKER_KINDS, WORKER_GLOBALS, canon, slices, designHash, rulesHash, stableHash, storedEntries, inputHash, createCache, targets, revisionOf, packageName, packagesOf,
    preflight, preflightAsync, examine, blocking, blockingMessage, generate, workerPool, release, releaseAsync, previewAsync, releaseSync, headless, releaseMarkdown, list, add, remove: removeRecord, compare, bomSnapshot});
})();
