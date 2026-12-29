"use strict";
// Board revision commands and the editor's read-only gate. Native saves and
// history reads use the same kernel store without activating this package.
if (!globalThis.WaffleProjectSelection && typeof require === "function") require("../../kernel/model/project-selection.js");
globalThis.WaffleRevisions = (() => {
  const G = globalThis, store = G.WaffleRevisionStore, {locked} = G.WaffleRevisionRecord;
  const {working, list, statusLabel, nextLetter, storeStats, unavailable,
    labelOf, compare, freeze, newFrom, setStatus, isDraft, isWorkingRef} = store;
  const fail = m => { throw Error(m); };
  // Bill of materials for a variant (and optionally a frozen revision): grouped lines. children, release and designs
  // are WaffleProjectSelection.resolve's.
  function bom(p, {variant, revision, children, release, designs} = {}) {
    const B = G.WaffleBOM || fail("The bill of materials module is not loaded.");
    const selected = G.WaffleProjectSelection.resolve({project: p, revision, variant}, {children, release, designs});
    const {clean} = G.Waffle.partParameters, natural = B.naturalCompare;
    // Order placements once, so equal designators and their occurrences don't depend on traversal.
    if (children) selected.sort(({path: a}, {path: b}) => {
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return natural(a[i], b[i]);
      return a.length - b.length;
    });
    const lines = new Map(), reports = new Map(), notFitted = [], excluded = [], away = [], extra = [];
    // Keep just the grouped refs, so repeated positions reuse collection and
    // grouping without retaining the BOM's applied model or its query indexes.
    function prepare(project, board) {
      const {parts, dnp, source} = B.collect(project, board === null ? {} : {board});
      // A placement that installs one board takes the parts on it that the schematic has. What is on only one of them is told apart.
      const on = e => board === null || source === "pcb" || !!e.mate;
      const unlisted = board === null || source === "pcb" ? [] : B.collect(project, {board, source: "pcb"}).parts.filter(e => !e.mate).map(e => e.ref);
      const rows = parts.filter(on).map(e => {
        const comment = clean(e.comment), footprint = clean(e.footprint), mpn = clean(e.mpn);
        const manufacturer = clean(e.manufacturer), key = JSON.stringify([comment, footprint, mpn, manufacturer]);
        let line = lines.get(key);
        if (!line) {
          line = {comment, footprint, mpn, manufacturer, designators: []};
          if (children) line.occurrences = [];
          lines.set(key, line);
        }
        return {line, ref: e.ref};
      });
      return {rows, omitted: dnp.map(e => e.ref), unplaced: parts.filter(e => !on(e)).map(e => e.ref), unlisted};
    }
    for (const {project, path, variant: chosen, board} of selected) {
      if (chosen && !G.WaffleVariants) fail("The variants module is not loaded.");
      let boards = reports.get(project);
      if (!boards) reports.set(project, boards = new Map());
      if (!boards.has(board)) boards.set(board, prepare(project, board));
      const {rows, omitted, unplaced, unlisted} = boards.get(board);
      for (const {line, ref} of rows) {
        line.designators.push(ref);
        if (children) line.occurrences.push({path, ref});
      }
      for (const ref of omitted) {
        notFitted.push(ref);
        if (children) excluded.push({path, ref});
      }
      for (const ref of unplaced) away.push({path, ref});
      for (const ref of unlisted) extra.push({path, ref});
    }
    const out = [...lines.values()].map(l => ({...l, designators: l.designators.sort(natural), quantity: l.designators.length}))
      .sort((a, b) => natural(a.designators[0], b.designators[0]));
    const v = selected[0].variant;
    return {variant: v ? {id: v.id, name: v.name} : null, revision: labelOf(p, revision),
      lines: out, parts: out.reduce((n, l) => n + l.quantity, 0), notFitted: notFitted.sort(natural),
      ...(children ? {notFittedOccurrences: excluded, unplacedOccurrences: away, unlistedOccurrences: extra} : {})};
  }
  function summary(p) {
    const w = working(p), s = storeStats(p);
    return {working: w ? {letter: w.letter, status: w.status, date: w.date || null, from: w.from || null, notes: w.notes || "", locked: locked(p)} : null,
      next: nextLetter(p), store: s, ...(unavailable(p).length ? {unavailable: unavailable(p).map(x => ({letter: x.letter, reason: x.reason}))} : {}),
      revisions: list(p).map(r => ({id: r.id, letter: r.letter, status: r.status, date: r.date, released: r.released || null, from: r.from || null, notes: r.notes || "",
        stored: r.stored || null, outputs: r.outputs || null, checks: (r.checks || []).map(c => ({id: c.id, status: c.status})), overrides: (r.overrides || []).length}))};
  }
  // "<project>-outputs/<rev>": the stem of the saved project's file (its folder session's manifest, as the MCP server
  // names it), else the project name.
  const fileStem = () => { const f = G.WaffleNavHost?.folderProject?.()?.manifestPath; return f ? String(f).split("/").pop().replace(/\.(?:waffle|atrium)$/i, "") : null; };
  const outputsFolder = (p, letter, stem = fileStem()) => String(stem || p?.name || "Project").replace(/[^\w.-]+/g, "_") + "-outputs/" + String(letter).replace(/[^\w.-]+/g, "_");

  // ------------------------------------------------------------ the read-only gate (editor.js)
  let noticeAt = 0;
  function message(p) {
    return G.WaffleRevisionRecord.message(p, nextLetter(p));
  }
  // true: refuse this edit (the working revision is frozen). The editor says why (message); the banner draws the eye to
  // it at most every 1.5 s.
  function guard(p) {
    if (!G.WaffleRevisionRecord.blocked(p)) return false;
    const now = Date.now();
    if (now - noticeAt > 1500) {
      noticeAt = now;
      try { G.WaffleRevisionsUI?.blocked(); } catch { /* notice only */ }
    }
    return true;
  }

  // ------------------------------------------------------------ headless (mcp/commands.py run_command)
  const checksOf = (p, a) => {
    const R = G.WaffleRelease, J = G.WaffleOutputJobs;
    if (!R?.preflight || !R.blocking || !J) fail("Release preflight is unavailable. The revision cannot be frozen.");
    const set = J.resolve(p, a.job || J.list(p)[0]?.name || "Generic fab + assembly", a);
    // Leave the job’s named variants in place unless the caller chooses another set.
    const pre = R.preflight(p, set, {reportOnly: true, variants: a.variants, unsaved: false, git: {available: false}, odbEnabled: a.odbEnabled});
    const checks = pre.checks.filter(c => c.id !== "git"), overrides = a.overrides || [];
    if (!pre.targets.length) fail("Release blocked: " + checks.find(c => c.id === "variants").summary);
    const blocked = R.blocking(checks, overrides);
    if (blocked.length) fail("Release blocked by failed checks: " + blocked.map(c => c.label + " (" + c.summary + ")").join("; ") + ". Fix them or pass overrides with a reason." +
      (blocked.some(c => c.id === "assembly") ? " The tool release_assembly with freeze releases a product with the boards of other projects." : ""));
    return {checks, job: set.name, overrides};
  };
  // host.page paginates results. host.designFiles supplies this command’s working folder snapshot.
  function headless(name, p, a = {}, host = {}) {
    switch (name) {
      case "list_revisions": return summary(p);
      case "variant_bom": {
        const r = bom(p, {variant: a.variant, revision: a.revision});
        const w = (host.page || (x => ({items: x, next_offset: null})))(r.lines, {offset: a.offset || 0, limit: a.limit || 200});
        return {variant: r.variant?.name || "base design", revision: r.revision, total: r.parts, count: r.lines.length,
          lines: w.items, next_offset: w.next_offset, not_fitted: r.notFitted};
      }
      case "compare_revisions": {
        const D = G.WaffleDiff || fail("The comparison module is not loaded.");
        const before = a.before, after = a.after || null;
        const working = isWorkingRef(p, before) || isWorkingRef(p, after) ? host.designFiles?.(p) : undefined;
        const c = compare(p, before, after, {working});
        const res = D.compare(c.before, c.after, {validate: false, geometry: false});
        return {from: c.from, to: c.to, identical: res.summary.identical, total: res.summary.total, text: res.summary.text,
          headline: res.summary.headline, bySeverity: res.summary.bySeverity, ...(a.format === "markdown" ? {markdown: D.toMarkdown(res, {title: "Revision comparison", from: c.from, to: c.to, limit: 200})} : {})};
      }
      case "new_revision":
      case "switch_revision": {
        const before = working(p), create = name === "new_revision";
        // Only the store knows whether this transition parks a working design.
        const opts = {...(create && {letter: a.letter, notes: a.notes}), get files() { return host.designFiles?.(p); }};
        const w = create ? newFrom(p, a.from, opts) : store.switchTo(p, a.revision, opts);
        return {working: w.letter, status: w.status, ...(isDraft(before) && {parked: before.letter}),
          ...(create && {before: before ? before.letter + " (" + before.status + ")" : null, from: w.from || null})};
      }
      case "delete_revision": { const r = store.remove(p, a.revision); return {deleted: r.letter}; }
      case "release_revision": {
        const w = working(p), ref = a.revision || null;
        const parked = isWorkingRef(p, ref) ? null : store.find(p, ref) || fail("There is no revision " + ref + ".");
        if (parked && !isDraft(parked)) fail("Rev " + parked.letter + " is already " + statusLabel(parked.status).toLowerCase() + ".");
        const {checks, job, overrides} = checksOf(parked ? store.designOf(p, parked) : p, a);
        const opts = {notes: a.notes, checks, overrides};
        const letter = w && !w.legacy ? w.letter : a.letter || nextLetter(p);
        const entry = parked ? store.freezeEntry(p, parked, opts) :
          freeze(p, {...opts, letter, files: host.designFiles?.(p), outputs: outputsFolder(p, letter) + "/"});
        // release takes a package label and always reads the working design.
        const outputs = parked ? {note: "The release tool packages the working design. No output command is available for a parked draft."} :
          checks.some(c => c.id === "assembly") ? {tool: "release_assembly", args: {build: 1, notes: entry.notes, dry_run: true},
            note: "The boards of other projects in this product were not checked here. Give the number of products as build. dry_run lists the checks and board orders; without it the files are made."} :
          {tool: "release", args: {job, ...(a.variants != null && {variants: a.variants}), overrides, notes: entry.notes, revision: entry.letter, output_dir: String(entry.letter).replace(/[^\w.-]+/g, "_"), mode: "write"},
            note: "output_dir is relative to <project>-outputs/, so the files land in <project>-outputs/" + entry.letter + "/."};
        return {revision: entry.letter, status: entry.status, date: entry.date, stored: entry.stored,
          checks: checks.map(c => ({id: c.id, status: c.status, summary: c.summary})), checks_ran: true, outputs};
      }
      case "set_revision_status": { const r = setStatus(p, a.revision, a.status); return {revision: r.letter, status: r.status}; }
      case "variant_edit": {
        const V = G.WaffleVariants || fail("The variants module is not loaded.");
        // Designators are resolved whatever the operation: one that names no component is refused, never ignored.
        const byRef = new Map();
        if (a.designators?.length) for (const row of V.rows(p)) {
          const ref = row.ref.toUpperCase();
          if (!byRef.has(ref)) byRef.set(ref, row);
          else if (!ref.includes("?")) byRef.set(ref, null); // Keep the first unannotated match.
        }
        const rows = (a.designators || []).map(ref => {
          const row = byRef.get(String(ref).toUpperCase());
          if (row === null) fail("designators: " + ref + " is ambiguous. Select the component in Variant management.");
          return row || fail("designators: The project has no component " + ref + ". list_components lists the components with their designators.");
        });
        if (a.op === "create") { const v = V.create(p, {name: a.name, description: a.description, from: a.from}); return {variant: v.name, id: v.id}; }
        const v = V.find(p, a.variant) || fail("The project has no variant " + a.variant + ".");
        if (a.op === "rename") { V.rename(p, v.id, {name: a.name ?? v.name, description: a.description ?? v.description}); return {variant: v.name, id: v.id}; }
        if (a.op === "delete") { V.remove(p, v.id); return {deleted: v.name}; }
        if (a.op === "set_parts") {
          const keys = rows.flatMap(row => row.keys);
          const change = a.reset ? {reset: true} : a.fitted != null ? {fitted: a.fitted} : a.alternate !== undefined ? {alternate: a.alternate} : a.params !== undefined ? {params: a.params} : fail("Say what to set: fitted, alternate, params or reset.");
          V.setParts(p, v.id, keys, change);
          return {variant: v.name, designators: a.designators, set: Object.keys(change)[0]};
        }
        fail("Unknown variant operation " + a.op + ".");
      }
    }
    fail("Unknown revisions command " + name + ".");
  }

  // ------------------------------------------------------------ editor wiring
  // The UI module (revisions-ui.js) adds the panel, the status-bar chip and the banner.
  function install(h) {
    const L = G.WaffleLazy, want = () => { const p = h.project?.(); if (p && (p.revision != null || p.revisions != null)) L?.need?.("WaffleRevisionsUI").catch(() => {}); };
    want();
    h.on?.("change", want);
  }
  if (typeof document !== "undefined") G.WaffleNavCommon?.ready?.(install);

  return Object.freeze({...store, bom, summary, outputsFolder, guard, message, headless});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleRevisions;
