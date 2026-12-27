"use strict";
// Git for designs: the revision picker and the Git commands of Project › Git (lazy).
//
//   WaffleGit            the data layer over WaffleHost.gitQuery (native/git_head.py): refs, log, file log,
//                        status, read a revision, merge base, commit-graph lanes, compare two revisions.
//   WaffleGitPicker      pick(o) -> one revision spec; pickPair(o) -> {before, after}; the Compare, Compare
//                        Branches, Changes Since Last Opened and merge-driver commands; onProjectOpened.
//
// A revision spec is plain data:
//   {type:"working"}                       the design in the editor, with unsaved edits
//   {type:"worktree"}                      the project file on disk          (Git)
//   {type:"index"}                         the staged project                (Git)
//   {type:"commit", rev, label}            a commit                          (Git)
//   {type:"ref", kind, name, short, rev}   a branch, remote branch or tag    (Git)
//   {type:"stage", stage}                  base | ours | theirs of a merge conflict (Git)
//   {type:"file", name, project}           a saved Waffle project ZIP the user chose
//   {type:"undo", mark, label}             a state in the current editor's Undo timeline
//   {type:"snapshot", id, slot, label}      a private recovery snapshot
//   {type:"revision", id, label}            a released revision of the active design
// Without Git (the browser build, an unsaved project or a folder outside a repository) the picker offers
// the working design and saved files only: "compare two files".
//
// The page sends allowlisted operations that the native host and git_head.py validate again.
// History reads use read-only plumbing. Commit and merge setup require an explicit action.
// Commit messages, author names and ref names are untrusted text and only ever set textContent.
globalThis.WaffleGit = (() => {
  const G = globalThis;
  const H = () => G.WaffleHost;
  const folder = () => !!H()?.folderGitGrant;
  const binding = () => H()?.folderGitGrant || null;
  const available = () => !!(H()?.gitQuery && binding());
  function bound() {
    const host = H(), grant = binding(), generation = host?.projectGeneration;
    return () => !!grant && host === H() && grant === binding() && generation === host?.projectGeneration;
  }
  const short = id => String(id || "").slice(0, 7);
  const workerURL = new URL("./diff-worker.js", document.currentScript?.src || new URL("packages/history-diff-merge/git-picker.js", document.baseURI)).href;
  let cache;
  function reset() { cache = {refs:null, refsAt:0, pending:null, current:bound()}; }
  async function q(op, args, options) {
    if (!available()) throw Error("Git history is available in the desktop app for a project saved inside a Git repository.");
    return H().gitQuery(op, args || {}, options);
  }
  async function refs(force) {
    if (!cache?.current()) reset();
    const scope = cache;
    if (!force && scope.pending) return scope.pending;
    if (!force && scope.refs && Date.now() - scope.refsAt < 15000) return scope.refs;
    const request = q("refs").then(result => {
      if (!scope.current()) throw Error("The active project changed. Open revision review again.");
      if (cache === scope && scope.pending === request) {
        scope.refs = result;
        scope.refsAt = Date.now();
      }
      return result;
    }).finally(() => {
      if (scope.pending === request) scope.pending = null;
    });
    scope.pending = request;
    return request;
  }
  const log = (o = {}) => q("log", clean(o, ["refs", "limit", "skip", "search"]));
  const status = options => q("status",undefined,options);
  const mergeBase = (a, b) => q("mergeBase", {a, b}).then(r => r.base || null);
  function clean(o, keys) { const out = {}; for (const k of keys) if (o[k] != null && o[k] !== "") out[k] = o[k]; return out; }
  async function chooseReference() {
    const reference = await (await G.WaffleLazy.need("WaffleProjectArchiveUI")).chooseReference();
    return reference && {type:"file", ...reference};
  }
  async function folderProject(revision, pinned, active = bound()) {
    const stage = ["index", "base", "ours", "theirs"].includes(revision);
    const bundle = pinned || await q("folderRevisions", stage ? {stage: revision} : {revisions: [revision]});
    if (!active()) throw Error("The active project changed. Open revision review again.");
    if (!bundle.revisions?.some(item => item.revision === revision && item.blob)) throw Error("This project is unavailable in the selected revision.");
    return readFolder({bundle, project:revision}, active);
  }
  async function diffRequest(request, message, signal) {
    if (!G.WaffleWorkerPool) await G.WaffleLazy.need("WaffleWorkerPool");
    if (signal?.aborted) throw signal.reason;
    const worker = G.WaffleWorkerPool.script(workerURL);
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        if (signal) {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, {once:true});
        }
        worker.onmessage = e => e.data?.error ? reject(Error(e.data.error)) : resolve(e.data.result);
        worker.onerror = worker.onmessageerror = () => reject(Error(message));
        worker.postMessage(request);
      });
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      worker.terminate();
    }
  }
  async function readFolder(request, active) {
    if (!active()) throw Error("The active project changed. Open revision review again.");
    const result = await diffRequest({folder:request}, "The comparison worker could not read the saved revision.");
    if (!active()) throw Error("The active project changed. Open revision review again.");
    // (A saved design, or the three of a conflict.)
    for (const {project} of result?.value?.stages ?? [result?.value]) project?.documents.forEach(G.WaffleCopper.reads);
    return result?.value;
  }
  async function graph(request, signal) {
    try { return await diffRequest({gitGraph:request}, "The worker could not lay out the Git graph.", signal); }
    catch {
      if (signal?.aborted) throw signal.reason;
      const CG = G.WaffleCommitGraph || await G.WaffleLazy.need("WaffleCommitGraph");
      if (signal?.aborted) throw signal.reason;
      return CG.revisionPage(request);
    }
  }
  function specLabel(s) {
    if (!s) return "";
    switch (s.type) {
      case "working": return "Working design";
      case "worktree": return "Saved file (working tree)";
      case "index": return "Staged";
      case "commit": return short(s.rev) + (s.label ? " · " + String(s.label).slice(0, 60) : "");
      case "ref": return (s.kind === "tag" ? "Tag " : s.kind === "remote" ? "Remote " : "Branch ") + (s.short || s.name);
      case "stage": return ({base: "Merge base", ours: "Ours", theirs: "Theirs"})[s.stage] || s.stage;
      case "file": return String(s.name || "File").slice(0, 80);
      case "base": return "Merge base " + short(s.rev);
    }
    return String(s.type);
  }
  // A pending comparison belongs to the file and grant it was started in.
  function readBound(host, active = () => true) {
    const opened = host.project?.(), session = host.fileSession?.();
    const native = H(), projectGeneration = native?.projectGeneration, grant = binding();
    return () => active() && host.project?.() === opened && host.fileSession?.() === session &&
      native === H() && projectGeneration === native?.projectGeneration && grant === binding();
  }
  // After a verified read, open that historical project as a dirty unsaved copy.
  async function openPrivateCopy(host, project, revision, current) {
    project.name = String(project.name || "Untitled") + " (" + short(revision) + ")";
    // Copper that an earlier build signed is judged now: nothing tells of the edits of a copy that has no folder.
    await G.WaffleCopper.lookFirst(project);
    project.documents.forEach(G.WaffleCopper.edited);
    return host.replaceProject(project, {copy: true, dirty: true, current});
  }
  // {project, label, spec}. host: WaffleNavHost (for the working design).
  async function readSpec(s, host, pinned, active) {
    if (!s) throw Error("Choose a revision.");
    const opened = host.project?.(), session = host.fileSession?.(), current = readBound(host, active);
    const check = () => { if (!current()) throw Error("The active project changed. Open revision review again."); };
    check();
    if (s.type === "working") {
      host.putMoveBack?.();
      const project = await host.requireProjectClosure({purpose: "comparison"});
      check();
      return {project, label: "Working design", working: true, spec: s};
    }
    if (s.type === "file") {
      const reference = s.project ? s : await chooseReference();
      check();
      return reference && {project: reference.project, label: specLabel(reference), spec: reference};
    }
    if (s.type === "undo") {
      const mark = s.mark;
      if (!mark || mark.fileSession && mark.fileSession !== session) throw Error("This history step belongs to another file.");
      const U = G.WaffleUndoStore || await G.WaffleLazy.need("WaffleUndoStore");
      check();
      if (s.reviewed ? !U.sinceReview(mark) : !U.timeline(host).has(mark)) throw Error("This undo state has expired.");
      await G.WaffleCopper.lookFirst(opened);   // (a copy of an earlier state holds what was found on these boards)
      check();
      const project = U.project(mark);
      if (!project) throw Error("This undo state has expired.");
      return {project, label:s.label};
    }
    if (s.type === "snapshot") {
      const saved = await G.WaffleAutosave.read(s.id);
      check();
      if (s.slot && saved.meta?.slot !== s.slot) throw Error("This snapshot belongs to another project.");
      return {project:JSON.parse(typeof saved === "string" ? saved : saved.text ?? saved.json), label:s.label, spec:s};
    }
    if (s.type === "revision") {
      const R = G.WaffleRevisions || await G.WaffleLazy.need("WaffleRevisions");
      await host.requireRevisions?.();
      check();
      return {project:R.designOf(opened, {id:s.id}), label:s.label, spec:s};
    }
    if (host.folderProject?.() && s.type === "worktree") {
      const {project, version} = await host.requireProjectClosure({purpose: "comparison", saved: true});
      check();
      return {project, version, label: "Saved folder (working tree)", spec: s};
    }
    const granted = bound();
    const authorized = () => current() && granted();
    const revision = s.type === "worktree" ? "worktree" : s.type === "index" ? "index" : s.type === "stage" ? s.stage :
      s.type === "head" ? (await refs(true)).head : s.rev;
    if (!revision) throw Error("This Git worktree has no HEAD commit.");
    if (!folder()) throw Error("Open a Waffle project folder to compare its Git history.");
    let result;
    if (!pinned && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) {
      const history = G.WaffleProjectHistoryData || await G.WaffleLazy.need("WaffleProjectHistoryData");
      result = await history.readCommit(G.WaffleGit, revision, {active:authorized});
      if (!result.project) throw Error("This project is unavailable in the selected revision.");
    } else result = await folderProject(revision, pinned, authorized);
    return {...result, label: s.type === "head" ? "HEAD · " + short(revision) : specLabel(s), spec: {...s, rev: revision}};
  }
  async function readStages(conflicts, active = bound()) {
    const bundle = await q("folderRevisions", {stages:["base", "ours", "theirs"]});
    const review = await readFolder({bundle, reviewStages:conflicts}, active);
    if (review.exact) {
      review.versions = conflicts.map(({path, stages}) => {
        const removed = bundle.removedOwners?.[path];
        return {path, removed, stages:bundle.revisions.flatMap(side => {
          const digest = removed?.stages[side.revision] || side.files?.[path];
          return stages.includes(side.revision) && Object.hasOwn(bundle.objects,digest) ?
            [{label:side.revision,data:bundle.objects[digest]}] : [];
        })};
      });
    }
    return review;
  }
  const planRemovedOwner = (resolveOwner, active) => readFolder({resolveOwner}, active);
  function comparisonScope(host, active = () => true) {
    if (!host) return active;
    const revision = host.revision?.(), current = readBound(host, active);
    return () => current() && host.revision?.() === revision;
  }
  let comparison;
  async function openComparison(open, active) {
    comparison?.notice?.close();
    const request = {};
    comparison = request;
    const current = () => comparison === request && active();
    try {
      while (current()) {
        try {
          const viewer = await G.WaffleLazy?.need("WaffleDiffView") || G.WaffleDiffView;
          if (!viewer) throw Error("The comparison viewer could not load.");
          if (!current()) break;
          const result = await open(viewer, current);
          if (result || current()) return result;
          break;
        } catch (error) {
          if (!current()) break;
          if (!G.WaffleShell?.dialog) throw error;
          request.notice = G.WaffleShell.dialog({
            title: "Comparison could not open",
            body: [G.WaffleNavCommon.elWithAttributes("p", error.message, null, {role: "alert"})],
            actions: [{label: "Close", role: "dismiss"}, {label: "Try again", role: "primary"}]
          });
          if (await request.notice.done !== "Try again") return null;
          request.notice = null;
        }
      }
      if (comparison === request && !active()) throw Error("The active project changed. Open Compare again.");
      return null;
    } finally {
      if (comparison === request) comparison = null;
    }
  }
  function compare(b, a, options = {}) {
    return openComparison((viewer, active) => viewer.start(b, a, {...options, active}),
      comparisonScope(G.WaffleNavHost, options.active));
  }
  function reviewChanges(host) {
    return openComparison((viewer, active) => viewer.sinceSave(active), comparisonScope(host));
  }
  function ago(date) {
    const t = Date.parse(date);
    if (!Number.isFinite(t)) return "";
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " h ago";
    if (s < 86400 * 1.5) return "yesterday";
    if (s < 86400 * 14) return Math.round(s / 86400) + " days ago";
    return new Date(t).toISOString().slice(0, 10);
  }
  return Object.freeze({available, bound, q, refs, log, status, mergeBase, chooseReference, specLabel, readSpec, readStages, planRemovedOwner, compare, reviewChanges, readBound, openPrivateCopy, graph, ago, short, reset});
})();

globalThis.WaffleGitPicker = (() => {
  const G = globalThis, GIT = G.WaffleGit;
  // A ref label is a library badge: branches in the accent tone, tags in info, HEAD in warning, remotes neutral.
  const REF_TONES = {branch: "accent", tag: "info", head: "warning"};
  const SVG = "http://www.w3.org/2000/svg";
  const MAX_LANES = 8;
  const PAGE = 150;
  const SEARCH_SETTLE = 8, SEARCH_QUIET = 40;
  const count = (n, one, many) => n + " " + (n === 1 ? one : many);
  let host = null;

  // ------------------------------------------------------------------ graph cell
  let patternId = 0;
  function appendEdges(parent, edges) {
    for (const [lane, d] of edges) {
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      p.setAttribute("class", "gp-edge gp-lane-" + lane); parent.append(p);
    }
  }
  // The row's leading column: the commit's lanes and node, or (searching, filtering by file) the node alone. It is as
  // tall as the row (owner.height), so the lanes of one row meet the next.
  function graphCell(cell, owner, touches) {
    const s = document.createElementNS(SVG, "svg");
    s.setAttribute("class", "gp-graph ui-row-icons"); s.setAttribute("width", String(owner.width)); s.setAttribute("height", String(owner.height));
    s.setAttribute("aria-hidden", "true");
    if (cell.key) {
      if (!owner.defs) {
        // All graph rows mount together. The first dense row carries the definitions
        // across paging and the file filter without adding a layout element.
        owner.defs = document.createElementNS(SVG, "defs");
        owner.patterns = new Map();
        s.append(owner.defs);
      }
      let id = owner.patterns.get(cell.key);
      if (!id) {
        id = "gp-edge-set-" + ++patternId;
        owner.patterns.set(cell.key, id);
        const group = document.createElementNS(SVG, "g");
        group.id = id;
        appendEdges(group, cell.edges);
        owner.defs.append(group);
      }
      const use = document.createElementNS(SVG, "use");
      use.setAttribute("href", "#" + id);
      s.append(use);
    } else appendEdges(s, cell.edges);
    const dot = document.createElementNS(SVG, "circle");
    dot.setAttribute("cx", String(cell.x)); dot.setAttribute("cy", String(owner.height / 2)); dot.setAttribute("r", cell.merge ? "4.5" : "3.5");
    dot.setAttribute("class", "gp-node gp-lane-" + cell.lane + (cell.merge ? " is-merge" : "") + (touches ? " touches" : ""));
    s.append(dot);
    return s;
  }
  const NODE = {x: 6, lane: 0, edges: []};

  // ------------------------------------------------------------------ the picker
  // o: {title, mode:"single"|"pair", before, after, allowWorking, allowFiles, base:true (offer merge-base)}
  // Resolves to a spec (single), {before, after, mergeBase} (pair) or null.
  function open(o = {}) {
    const K = G.WaffleUIKit;
    return K ? build(K, o) : G.WaffleLazy.need("WaffleUIKit").then(kit => build(kit, o));
  }
  function build(K, o) {
    const pair = o.mode === "pair", git = GIT.available();
    const active = GIT.readBound(G.WaffleNavHost || {});
    const parallelReads = G.WaffleHost?.parallelGitReads;
    const parallel = parallelReads === true;
    return new Promise(resolve => {
      // Toolbar: the slots the list fills (pair: Before, Swap, After and the merge-base option; single: one slot).
      const slots = {before: o.before || null, after: o.after || (pair ? {type: "working"} : null)};
      let slot = pair ? (slots.before ? "after" : "before") : "before";
      const slotButton = {};
      const slotField = (key, caption) => {
        const b = K.button("", {run: () => { slot = key; paintSlots(); search.focus(); }});
        b.classList.add("gp-slot");
        b.dataset.slot = key;
        slotButton[key] = b;
        return K.toolbarField(caption, b);
      };
      const swap = K.button("Swap", {variant: "quiet", title: "Swap before and after",
        run: () => { [slots.before, slots.after] = [slots.after, slots.before]; paintSlots(); }});
      const baseRow = K.checkbox("Since the merge base", {checked: !!o.base,
        detail: "With the merge base on, you see only what After changed since it branched off."});
      baseRow.title = "With the merge base on, you see only what After changed since it branched off.";
      const baseBox = baseRow.querySelector("input");
      const baseSep = K.el("span", "ui-toolbar-sep");
      const toolbar = pair ? [slotField("before", "Before"), swap, slotField("after", "After"), baseSep, baseRow] : [slotField("before", "Revision")];
      // Main: the filter, the file option and the commit list.
      const placeholder = git ? "Filter commits" : "Filter revisions";
      const search = K.field({type: "search", placeholder, label: placeholder}), searchBox = G.WaffleUI.searchField(search);
      search.classList.add("gp-search");
      const onlyFile = K.checkbox("Only commits that changed this file", {checked: !!o.onlyFile}), onlyBox = onlyFile.querySelector("input");
      const bar = K.el("div", "ui-manager-bar");
      bar.append(searchBox);
      if (git) bar.append(onlyFile);
      const list = K.list([], {label: "Revisions"});
      list.classList.add("gp-list"); list.tabIndex = 0;
      const more = K.row({title: "Load more commits", press: true, run: () => loadCommits(true)});
      const main = K.el("div", "ui-manager-main");
      main.append(bar, list);
      const side = K.el("nav", "ui-manager-side gp-side"); side.setAttribute("aria-label", "Revision groups");
      const split = K.el("div", "ui-split-manager");
      split.append(side, main);
      const statusLine = K.statusLine(""), statusText = statusLine.querySelector(".ui-status-text");
      const setStatus = text => { statusText.textContent = text; };
      const ok = {label: pair ? "Compare" : "Choose", role: "primary", run: () => { if (!collect()) return false; }};
      let refs = null, refsError, query, requested, page, frame = 0, retry = 0, composing = false;
      let quietUntil = 0, quietDelay = 0;
      let waitingForRefs = git && parallelReads === false;
      let cursor = -1, result = null, refFilter = null;
      const files = [], tips = new Map(), pending = new Set(), filters = new Map();
      const entries = []; // what the list shows: {spec, node}
      const d = G.WaffleShell.dialog({title: o.title || (pair ? "Compare revisions" : "Choose a revision"), size: "large", frame: "banded",
        height: 640, className: "gp-dialog", toolbar, body: [split], status: statusLine,
        actions: [{label: "Cancel", role: "dismiss"}, ok], initialFocus: () => git ? search : list});
      // Resolves once the dialog has left the document.
      d.addEventListener("close", () => {
        page?.graphAbort?.abort();
        cancelAnimationFrame(frame);
        clearTimeout(retry);
        G.removeEventListener("atrium-git-binding", current);
        resolve(active() ? result : null);
      }, {once: true});
      function current() {
        if (!d.open) return false;
        if (active()) return true;
        d.close();
        return false;
      }

      function paintSlots() {
        for (const [key, b] of Object.entries(slotButton)) {
          b.textContent = slots[key] ? GIT.specLabel(slots[key]) : "Choose in the list";
          if (pair) b.setAttribute("aria-pressed", String(key === slot));
        }
        const commitish = s => s && (s.type === "commit" || s.type === "ref");
        baseRow.hidden = baseSep.hidden = !(pair && commitish(slots.before) && commitish(slots.after));
        ok.button.disabled = pair && !(slots.before && slots.after);
      }
      function assign(spec) {
        if (!pair) { slots.before = spec; paintSlots(); return; }
        slots[slot] = spec;
        if (slot === "before" && !o.keepSlot) slot = "after"; else if (slot === "after" && !slots.before) slot = "before";
        paintSlots();
      }
      const choose = spec => { assign(spec); if (!pair) finish(); };
      // Left: pseudo-revisions, branches and tags (a click filters the graph to that ref's history).
      function paintSide() {
        filters.clear();
        const groups = [];
        const group = (title, rows) => { if (rows.length) groups.push(K.section(title, {quiet: true}, sideList(title, rows))); };
        const sideList = (title, rows) => { const l = K.list(rows, {label: title, role: "group"}); l.classList.add("ui-manager-side-list"); return l; };
        const pseudo = [];
        if (o.allowWorking !== false) pseudo.push(K.row({title: "Working design", detail: "unsaved edits included", icon: "schematic", run: () => choose({type: "working"})}));
        if (git) {
          pseudo.push(K.row({title: "Saved file", detail: "working tree on disk", icon: "save", run: () => choose({type: "worktree"})}));
          pseudo.push(K.row({title: "Staged", detail: "the index", icon: "layers", run: () => choose({type: "index"})}));
        }
        if (o.allowFiles !== false) pseudo.push(K.row({title: "Saved project ZIP…", detail: git ? "any project ZIP on disk" : "compare two files", icon: "open",
          run: async () => { const spec = await chooseFile(); if (spec) choose(spec); }}));
        for (const f of files) pseudo.push(K.row({title: f.name, detail: "chosen file", icon: "open", run: () => choose(f)}));
        group("This design", pseudo);
        if (refs) {
          const pick = r => ({type: "ref", kind: r.kind, name: r.name, short: r.short, rev: r.revision});
          const filter = (key, row) => { filters.set(key, row); return row; };
          const refRow = r => {
            const row = filter(r.name, K.row({title: r.short, detail: r.name === refs.ref ? "current branch" : GIT.ago(r.date), icon: "branch",
              meta: r.kind === "tag" ? K.badge("Tag", "info") : null, selected: refFilter === r.name,
              run: () => { assign(pick(r)); if (!pair) { finish(); return; } setFilter(r.name); }}));
            row.ondblclick = () => { assign(pick(r)); if (!pair) finish(); };
            return row;
          };
          group("History", [filter(null, K.row({title: "All branches", detail: "commit graph", icon: "history", selected: !refFilter, run: () => setFilter(null)}))]);
          group("Branches", refs.refs.filter(r => r.kind === "branch").sort((a, b) => (b.name === refs.ref) - (a.name === refs.ref) || String(b.date).localeCompare(String(a.date))).map(refRow));
          group("Remote branches", refs.refs.filter(r => r.kind === "remote").slice(0, 60).map(refRow));
          group("Tags", refs.refs.filter(r => r.kind === "tag").sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 80).map(refRow));
        }
        side.replaceChildren(...groups);
      }
      // The ref the graph shows takes the row selection.
      function setFilter(name) {
        refFilter = name;
        for (const [key, row] of filters) row.setAttribute("aria-pressed", String(key === refFilter));
        queueSearch();
      }
      async function chooseFile() {
        try {
          const spec = await GIT.chooseReference();
          if (!spec || !current()) return null;
          files.push(spec); paintSide();
          return spec;
        } catch (e) { setStatus(e.message); return null; }
      }
      function addBadges(title, revision) {
        const labels = tips.get(revision) || [];
        // The current branch's badge takes the outline face.
        const badges = labels.map(r => {
          const b = K.badge(r.short, REF_TONES[r.kind]);
          b.classList.add("gp-chip");
          if (r.name === refs.ref) b.dataset.outline = "";
          return b;
        });
        if (revision === refs.head && !labels.some(r => r.name === refs.ref)) badges.push(K.badge("HEAD", REF_TONES.head));
        title.prepend(...badges.flatMap(b => [b, " "]));
      }
      // A page needs graph work only for revisions not yet laid out. The worker tail
      // carries the open lanes across native pages, including merge edges at the boundary.
      function graphFor(owner) {
        const start = owner.cells.length;
        if (start === owner.commits.length) return;
        owner.graphAbort ??= new AbortController();
        owner.graphJob ??= GIT.graph({
          commits: owner.commits.slice(start).map(({revision, parents}) => ({revision, parents})),
          tail: owner.tail, max: MAX_LANES, height: owner.height
        }, owner.graphAbort.signal).then(({cells, width, tail}) => {
          for (const cell of cells) owner.cells.push(cell);
          owner.tail = tail;
          if (width > owner.width) {
            owner.width = width;
            for (const {svg} of owner.rows.values()) svg?.setAttribute("width", String(width));
          }
        }).finally(() => { owner.graphJob = null; });
        return owner.graphJob;
      }
      function rowFor(commit, i, graph) {
        let row = page.rows.get(commit);
        if (!row) {
          const c = commit, spec = {type: "commit", rev: c.revision, label: c.subject}, age = GIT.ago(c.date);
          const node = K.row({title: "", detail: [c.author, age, GIT.short(c.revision)].filter(Boolean).join(" · ")});
          node.classList.add("gp-row");
          if (c.touches) node.classList.add("touches");
          const title = node.querySelector(".ui-row-title");
          title.append(K.el("span", "gp-subject", c.subject || "(no message)"));
          if (refs) addBadges(title, c.revision);
          node.setAttribute("aria-label", (c.subject || "Commit") + ", " + c.author + ", " + age + (c.touches ? ", changed this file" : ""));
          node.title = c.revision + "\n" + (c.date || "");
          row = {spec, node, title, text: node.querySelector(".ui-row-text")};
          node.onclick = () => { focusRow(row.index); assign(spec); };
          node.ondblclick = () => { assign(spec); finish(); };
          page.rows.set(c, row);
        }
        if (row.index !== i) {
          row.index = i;
          row.node.id = "gp-opt-" + i;
        }
        if (row.graph !== graph) {
          row.graph = graph;
          if (graph && !row.svg) {
            row.svg = graphCell(page.cells[i], page, commit.touches);
            page.cells[i] = null;
          }
          if (!graph && !row.dot) {
            row.dot = graphCell(NODE, {width: 12, height: rowHeight}, commit.touches);
            row.dot.dataset.tooltip = commit.touches ? "Changed this file" : "Did not change this file";
          }
          row.node.replaceChildren(graph ? row.svg : row.dot, row.text);
        }
        return row;
      }
      let paintTicket = 0;
      // Right: keep existing rows intact when more commits arrive and keep selection by revision when filtering.
      async function paintList(append = false) {
        if (!page && git) return;
        const ticket = ++paintTicket, owner = page, fileOnly = onlyBox.checked, searching = !!owner?.text;
        const graph = !!owner && !searching && !fileOnly;
        if (graph && owner.cells.length < owner.commits.length) {
          await graphFor(owner);
          if (ticket !== paintTicket || owner !== page || !current()) return;
        }
        const shown = (fileOnly ? owner?.touching : owner?.commits) || [];
        const start = append ? entries.length : 0, keep = entries[cursor];
        const nodes = document.createDocumentFragment();
        if (!start) { focusRow(-1, true); entries.length = 0; }
        for (let i = start; i < shown.length; i++) {
          const row = rowFor(shown[i], i, graph);
          entries.push(row); nodes.append(row.node);
        }
        if (owner?.more) nodes.append(more); else more.remove();
        if (start) { list.append(nodes); return; }
        if (!shown.length) nodes.append(git ? K.empty({text: searching ? "No commits match." : fileOnly ? "No commits changed this file." : "No commits yet."})
          : K.empty({title: "No Git history", text: "Git history appears here for a project saved in a Git repository (desktop app)."}));
        list.replaceChildren(nodes);
        focusRow(entries.indexOf(keep), true);
      }
      function focusRow(i, quiet) {
        if (cursor >= 0 && entries[cursor]) entries[cursor].node.setAttribute("aria-selected", "false");
        cursor = i;
        const e = entries[i];
        if (!e) { list.removeAttribute("aria-activedescendant"); return; }
        e.node.setAttribute("aria-selected", "true"); list.setAttribute("aria-activedescendant", e.node.id);
        if (!quiet) e.node.scrollIntoView?.({block: "nearest"});
      }
      list.onkeydown = e => {
        if (!entries.length) return;
        const to = ({ArrowDown: Math.min(cursor + 1, entries.length - 1), ArrowUp: Math.max(cursor - 1, 0), Home: 0, End: entries.length - 1,
          PageDown: Math.min(cursor + 10, entries.length - 1), PageUp: Math.max(cursor - 10, 0)})[e.key];
        if (to != null) { e.preventDefault(); focusRow(to); return; }
        if ((e.key === "Enter" || e.key === " ") && entries[cursor]) { e.preventDefault(); assign(entries[cursor].spec); if (e.key === "Enter" && (!pair || (slots.before && slots.after))) finish(); }
      };
      search.onkeydown = e => {
        if (composing || e.isComposing) return;
        if (e.key === "ArrowDown") { e.preventDefault(); list.focus(); focusRow(entries.length ? Math.max(0, cursor) : -1); }
        else if (e.key === "Enter") { e.preventDefault(); queueSearch("immediate"); }
      };
      search.oninput = e => { composing = e.isComposing; queueSearch("input"); };
      search.oncompositionstart = () => { composing = true; };
      search.oncompositionend = () => { composing = false; queueSearch("input"); };
      onlyBox.onchange = () => paintList().catch(e => { if (e.name !== "AbortError" && current()) setStatus(e.message); });
      const sameQuery = (a, b) => a && a.text === b.text && a.ref === b.ref;
      const matches = request => sameQuery(query, request) && (!request.previous || page === request.previous);
      function showLoading(message) {
        more.disabled = true;
        if (!list.hasAttribute("aria-busy")) list.setAttribute("aria-busy", "true");
        if (statusText.textContent !== message) setStatus(message);
      }
      function queueSearch(trigger) {
        if (!git || !current()) return;
        const next = {ref: refFilter, text: search.value.trim()};
        const changed = !sameQuery(query, next);
        if (changed) {
          query = next;
          clearTimeout(retry);
          if (page) {
            page.graphAbort?.abort();
            page = null;
            entries.length = 0;
            focusRow(-1, true);
            list.replaceChildren();
          }
        }
        if (page) return;
        // Carry a short typing burst across a frame. Once a native read has
        // started, use the longer quiet period until its replacement can start.
        const coalescing = quietUntil > 0;
        if (trigger !== "input") quietUntil = quietDelay = 0;
        else if (!composing && (changed || pending.size || coalescing)) {
          quietDelay = pending.size ? SEARCH_QUIET : quietDelay || SEARCH_SETTLE;
          quietUntil = performance.now() + quietDelay;
          showLoading(query.text ? "Searching…" : "Reading the history…");
        }
        if (trigger === "immediate") {
          cancelAnimationFrame(frame);
          frame = 0;
          loadCommits();
        } else if (!frame && !composing) {
          if (coalescing && quietUntil) { loadCommits(); return; }
          frame = requestAnimationFrame(() => { frame = 0; loadCommits(); });
        }
      }
      async function loadCommits(append = false) {
        if (!current() || !query || frame || composing || waitingForRefs || (append ? !page?.more : page)) return;
        if (pending.size && (!parallel || pending.size > 1 || [...pending].some(matches))) return;
        const wait = quietUntil - performance.now();
        clearTimeout(retry);
        if (wait > 0) {
          retry = setTimeout(loadCommits, Math.ceil(wait));
          return;
        }
        quietUntil = quietDelay = 0;
        const previous = page, request = {...query, previous};
        requested = query;
        pending.add(request);
        showLoading(append ? "Reading more commits…" : request.text ? "Searching…" : "Reading the history…");
        try {
          const r = await GIT.log({refs: request.ref ? [request.ref] : "all", skip: previous?.commits.length || 0,
            limit: PAGE, search: request.text});
          if (!current() || !matches(request)) return;
          quietUntil = quietDelay = 0;
          const loaded = page = previous || {text: request.text, commits: [], touching: [], cells: [], width: 0, height: rowHeight, rows: new Map()};
          loaded.commits.push(...r.commits);
          for (const c of r.commits) if (c.touches) loaded.touching.push(c);
          loaded.more = !!r.more;
          await paintList(append);
          if (!current() || page !== loaded) return;
          setStatus(refsError?.message || (loaded.commits.length ? (loaded.more ? loaded.commits.length + "+ commits" :
            count(loaded.commits.length, "commit", "commits")) + " · " + loaded.touching.length + " changed this file" : ""));
        } catch (e) {
          if (current() && matches(request)) {
            requested = query;
            quietUntil = quietDelay = 0;
            setStatus(e.message);
          }
        } finally {
          pending.delete(request);
          const queued = requested !== query && !page;
          if (![...pending].some(matches) && !(queued && quietUntil && !composing)) {
            more.disabled = false;
            list.removeAttribute("aria-busy");
          }
          if (queued) loadCommits();
        }
      }
      // The result of the primary: false while a slot is empty.
      function collect() {
        if (!current()) return false;
        if (pair) { if (!slots.before || !slots.after) return false; result = {before: slots.before, after: slots.after, mergeBase: !baseRow.hidden && baseBox.checked}; }
        else {
          if (!slots.before && entries[cursor]) slots.before = entries[cursor].spec;
          if (!slots.before) return false;
          result = slots.before;
        }
        return true;
      }
      function finish() { if (collect()) d.close(); }
      d.addEventListener("keydown", e => {
        if (e.key === "Escape") return;
        if (e.target === d && e.key.length === 1 && !e.metaKey && !e.ctrlKey) search.focus();
      });
      // Rows are as tall as a title and detail; the graph cells take that height.
      const probe = K.row({title: "A", detail: "A"});
      list.append(probe);
      const rowHeight = Math.round(probe.getBoundingClientRect().height) || 30;
      probe.remove();
      paintSlots(); paintSide(); paintList();
      if (git) {
        G.addEventListener("atrium-git-binding", current);
        GIT.refs().then(r => {
          if (!current()) return;
          refs = r;
          for (const ref of r.refs) {
            if (!tips.has(ref.revision)) tips.set(ref.revision, []);
            tips.get(ref.revision).push(ref);
          }
          paintSide();
          for (const {title, spec} of page?.rows.values() || []) addBadges(title, spec.rev);
        }, error => {
          if (!current()) return;
          refsError = error;
          if (page && !list.hasAttribute("aria-busy")) setStatus(error.message);
        }).finally(() => {
          // A serial host queues log behind refs. Keep the latest query here
          // until that native read can actually start.
          if (!waitingForRefs) return;
          waitingForRefs = false;
          loadCommits();
        });
        // Start the default log once the picker can take input. A committed
        // search entered during its first frame can take the native read slot.
        G.WaffleIdle.afterFrame(() => { if (!query) queueSearch("immediate"); });
      } else setStatus("Without Git, compare the working design with saved project ZIPs.");
    });
  }
  const pick = o => open({...o, mode: "single"});
  const pickPair = o => open({...o, mode: "pair"});

  // ------------------------------------------------------------------ commands
  const say = m => host?.info?.(m);
  async function compareSpecs(b, a, o = {}) {
    say("Reading " + GIT.specLabel(b) + " and " + GIT.specLabel(a) + "…");
    const active = GIT.readBound(host, o.active);
    let before = await GIT.readSpec(b, host, undefined, active); if (!before) return;
    const after = await GIT.readSpec(a, host, undefined, active); if (!after) return;
    if (o.mergeBase && (b.type === "commit" || b.type === "ref") && (a.type === "commit" || a.type === "ref")) {
      const base = await GIT.mergeBase(b.rev, a.rev);
      if (!base) throw Error("These revisions have no common ancestor.");
      if (base !== b.rev) before = await GIT.readSpec({type: "base", rev: base}, host, undefined, active);
      before.label = "Merge base " + GIT.short(base) + " (" + GIT.specLabel(b) + " … " + GIT.specLabel(a) + ")";
    }
    return GIT.compare(before, after, {...o, active});
  }
  async function comparePick(o = {}) {
    const r = await pickPair({title: o.title || "Compare revisions", before: o.before, after: o.after, base: o.base});
    if (r) await compareSpecs(r.before, r.after, {mergeBase: r.mergeBase});
  }
  async function compareBranches() {
    if (!GIT.available()) { await comparePick({title: "Compare two files"}); return; }
    const r = await GIT.refs();
    const current = r.refs.find(x => x.name === r.ref);
    const spec = x => x && {type: "ref", kind: x.kind, name: x.name, short: x.short, rev: x.revision};
    const other = r.refs.find(x => x.kind === "branch" && x.name !== r.ref) || r.refs.find(x => x.kind === "remote");
    await comparePick({title: "Compare branches", before: spec(current), after: spec(other), base: true});
  }
  // "What changed since I last opened": the commit HEAD was at when this project was last opened here.
  const SEEN_KEY = "atrium.git.seen.v2";
  const store = {get() { try { return JSON.parse(localStorage.getItem(SEEN_KEY) || "{}") || {}; } catch { return {}; } },
    set(v) { try { localStorage.setItem(SEEN_KEY, JSON.stringify(v)); } catch { /* private mode */ } }};
  let lastSeen = null, conflictNote = null, observed = null;
  const keyOf = st => typeof st.projectKey === "string" && /^[a-f0-9]{64}$/.test(st.projectKey) ? st.projectKey : null;
  function remember(st, active) {
    const key = keyOf(st);
    if (!key) return null;
    const all = store.get(), prev = all[key];
    if (!observed?.active() || observed.key !== key) {
      lastSeen = prev?.head ? prev : null;
      observed = {active,key};
      if (st.head) {
        const previous = prev?.head && prev.head !== st.head ? {head:prev.head,at:prev.at} : prev?.previous || null;
        all[key] = {head:st.head,at:Date.now(),previous};
        const keys = Object.keys(all);
        if (keys.length > 200) for (const k of keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - 200)) delete all[k];
        store.set(all);
      }
    }
    return all[key] || null;
  }
  async function onProjectOpened(h) {
    host = h || host || G.WaffleNavHost;
    GIT.reset();
    if (!observed?.active()) lastSeen = conflictNote = null;
    if (!GIT.available()) return null;
    const active = GIT.bound();
    let st;
    try { st = await GIT.status({advisory:true}); } catch { return null; }
    if (!active()) return null;
    remember(st,active);
    conflictNote = st.conflicted ? st : null;
    if (st.conflicted) {
      const text = "This project has Git merge conflicts" + (st.mergeHead ? " (merging " + GIT.short(st.mergeHead) + ")" : "") + ". Project › Git › Resolve merge conflicts… shows Base, Ours and Theirs.";
      try { G.WaffleMessages?.update?.("Git", [{class: "Warning", source: "Git", text}]); } catch { /* the toast still says it */ }
      say(text);
    }
    return st;
  }
  async function changesSinceOpened() {
    if (!GIT.available()) { say("Git history is available in the desktop app for a project saved in a Git repository."); return; }
    const active = GIT.bound();
    const st = await GIT.status();
    if (!active()) return;
    if (!st.head) { say("This Git worktree has no HEAD commit."); return; }
    const entry = remember(st,active);
    const previous = observed?.active() && observed.key === keyOf(st) ? lastSeen : null;
    const seen = [entry, previous, entry?.previous].find(value => value?.head && value.head !== st.head);
    if (!seen?.head) {
      say("Nothing new since you last opened this project: HEAD is where it was" + (entry?.at ? " on " + new Date(entry.at).toLocaleString() : "") + ".");
      await compareSpecs({type: "commit", rev: st.head, label: "HEAD"}, {type: "working"}, {active});
      return;
    }
    const before = {type: "commit", rev: seen.head, label: "Last opened " + new Date(seen.at).toLocaleString()};
    await compareSpecs(before, {type: "working"}, {active});
  }
  async function setupMergeDriver() {
    const K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    const intro = K.el("p", null, "Once it is set up, Git uses record IDs to combine independent Waffle edits. Review competing changes in Project › Git › Resolve merge conflicts.");
    const close = [{label: "Close", role: "dismiss"}];
    if (!GIT.available()) {
      const how = document.createDocumentFragment();
      how.append("Open a project saved in a Git repository in the desktop app, or run this in a terminal:",
        K.codeBlock("python3 native/git_head.py --install-merge-driver <repository folder>"));
      G.WaffleShell.dialog({title: "Set up the Waffle merge driver", labelWidth: 120,
        body: [intro, K.notice({title: "Needs the desktop app.", text: how})], actions: close});
      return;
    }
    // The exact files (mergeDriverPlan, read-only); Set up sends the plan back, so it writes only these.
    let plan = null;
    // Set up keeps the dialog open: it shows Done and leaves Close, or shows the error.
    const setUp = {label: "Set up", role: "primary", default: false, disabled: true, async run(d) {
      d.update({status: "Writing the repository settings…"});
      try {
        const r = await GIT.q("installMergeDriver", {confirm: true, plan: plan.plan});
        d.update({actions: close, status: K.statusLine("Done. " + (r.attributeAdded ? ".gitattributes now has the merge entries. " : "") + (r.note || ""), {tone: "success"})});
      } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); }
      return false;
    }};
    const d = G.WaffleShell.dialog({title: "Set up the Waffle merge driver", labelWidth: 120, body: [intro],
      actions: [{label: "Cancel", role: "dismiss", focus: true}, setUp]});
    GIT.q("mergeDriverPlan").then(p => {
      if (!d.open) return;
      plan = p;
      const entries = K.el("div", "ui-prop-value");
      entries.append("Adds these entries (commit this file to share them):", K.codeBlock(p.attributeLines));
      d.update({body: [intro, K.section("Changes", {quiet: true},
        K.propRow(p.config, "Sets merge.waffle.name and merge.waffle.driver (this clone only)."), K.propRow(p.attributes, entries))]});
      setUp.button.disabled = false;
    }, e => { if (d.open) d.update({actions: close, status: K.statusLine(e.message, {tone: "danger"})}); });
  }
  async function commitProject() {
    const active = GIT.bound();
    const [K, preview] = await Promise.all([G.WaffleUIKit || G.WaffleLazy.need("WaffleUIKit"), GIT.q("commitPlan")]);
    if (!active()) return;
    if (!preview.paths.length) {
      say("Stage the project files you want to commit in Git, then open Commit again.");
      return;
    }
    const files = K.el("div", "ui-checkbox-list");
    const selections = preview.paths.map(({path, change}) => {
      const row = K.checkbox(path + " (" + change + ")");
      files.append(row);
      return {path, input: row.querySelector("input")};
    });
    const message = K.field({label: "Commit message"});
    message.maxLength = 256;
    const choose = () => selections.filter(({input}) => input.checked).map(({path}) => path);
    const why = "Choose at least one file and enter a commit message.";
    // A failure stays in the status until the next attempt.
    let failed = false;
    const fail = (d, text) => { failed = true; d.update({status: K.statusLine(text, {tone: "danger"})}); return false; };
    const commit = {label: "Commit", role: "primary", default: false, async run(d) {
      failed = false;
      if (!active()) return fail(d, "The active project changed. Open Commit again.");
      const paths = choose(), subject = message.value.trim();
      if (!paths.length || paths.length > 256 || !subject) return false;
      try {
        const result = await GIT.q("commitStaged", {confirm: true, message: subject, paths, plan: preview.plan});
        GIT.reset();
        say("Committed " + count(result.paths.length, "staged project file", "staged project files") + " as " + GIT.short(result.commit) + ".");
        return true;
      } catch (error) { return fail(d, error.message); }
    }};
    const dialog = G.WaffleShell.dialog({title: "Commit staged project files", labelWidth: 120, status: why,
      body: [K.propRow("Branch", preview.branch.replace(/^refs\/heads\//, ""), {clip: true}),
        K.propRow("Files", files, {help: "Choose the staged project files to include.", top: true}), K.propRow("Commit message", message)],
      actions: [{label: "Cancel", role: "dismiss", focus: true}, commit]});
    // While Commit is disabled the status says why.
    const update = () => {
      const n = choose().length, ready = n && n <= 256 && message.value.trim();
      commit.button.disabled = !ready;
      if (!failed) dialog.update({status: ready ? null : why});
    };
    files.addEventListener("change", update);
    message.addEventListener("input", update);
    update();
  }
  // Create Git branch, from the History panel and the History view: its name and the commit it starts at.
  // query runs the Git operation (the caller's bound source); active says the chosen commit is still current.
  async function createBranch(commit, {query = GIT.q, active = () => true, done} = {}) {
    const K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    const field = K.field({label: "Branch name"}), at = GIT.short(commit.revision), name = K.propRow("Name", field);
    field.autocomplete = "off";
    // An empty name is said under the field, in place, so the field keeps the focus and what was typed.
    const error = K.el("span", "ui-prop-error", "Enter a branch name.");
    field.addEventListener("input", () => { error.remove(); field.removeAttribute("aria-invalid"); });
    const create = {label: "Create branch", role: "primary", async run(dialog) {
      const value = field.value.trim();
      if (!value) { name.append(error); field.setAttribute("aria-invalid", "true"); field.focus(); return false; }
      if (!active()) return false;
      try {
        const r = await query("createBranch", {name: value, revision: commit.revision, confirm: true});
        say("Created branch " + (r?.branch || value) + " at " + at + ".");
        done?.();
      } catch (error) { dialog.update({status: K.statusLine(error.message, {tone: "danger"})}); return false; }
    }};
    return G.WaffleShell.dialog({title: "Create Git branch", labelWidth: 120, initialFocus: field, actions: [{label: "Cancel", role: "dismiss"}, create],
      body: [name, K.propRow("At", at + (commit.subject ? " · " + commit.subject : ""), {clip: true}), K.el("p", null, "The branch is local; your current checkout stays open.")]});
  }
  const run = (fn) => () => Promise.resolve().then(fn).catch(e => say(e.message));
  function attach(h) {
    host = h;
    h.registerAction?.("review-changes", run(() => {
      say("Changes since last save…");
      return GIT.reviewChanges(h);
    }));
    h.registerAction?.("compare-branches", run(compareBranches));
    h.registerAction?.("changes-since-opened", run(changesSinceOpened));
    h.registerAction?.("git-merge-driver", run(setupMergeDriver));
    h.registerAction?.("git-commit", run(commitProject));
  }
  if (typeof document !== "undefined") G.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({open, pick, pickPair, graphCell, comparePick, compareSpecs, compareBranches, changesSinceOpened, setupMergeDriver, createBranch, onProjectOpened, attach,
    lastSeen: () => observed?.active() ? lastSeen : null, conflicts: () => observed?.active() ? conflictNote : null});
})();
