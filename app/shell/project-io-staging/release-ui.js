"use strict";

// File › Release…: Altium Output Job-inspired master-detail workbench for output job sets,
// pre-flight checks and release history. Three tabs in the order of the work:
//   Outputs     compact hairline rows grouped by destination on the left (toggle, summary,
//               primary file, status badge) + resizable right inspector with large live preview,
//               output files and directly editable settings (no boxed cards or nested <details>).
//   Pre-flight  DRC, ERC, BOM completeness, variants, saved/committed: Fix jumps to the problem,
//               Override… records a reason in the release.
//   Releases    past releases (project.releases); pick two to compare.
// WaffleReleaseUI.open(ctx, {tab}) -> the dialog. ctx is the editor's workflow context.
globalThis.WaffleReleaseUI = (() => {
  const J = () => WaffleOutputJobs, R = () => WaffleRelease, P = () => WaffleReleasePreview;
  const clone = v => JSON.parse(JSON.stringify(v));
  const plural = (n, w, ws) => globalThis.WaffleI18n?.plural?.(n, w, ws || w + "s") ?? n + " " + (n === 1 ? w : ws || w + "s");
  const sizeText = n => n == null ? "" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB";
  const INSP_MIN = 320, INSP_MAX = 560, INSP_DEFAULT = 440, INSP_KEY = "atrium-rel-insp-w";
  const loadInspW = () => { try { const v = Number(globalThis.localStorage?.getItem(INSP_KEY)); return Number.isFinite(v) && v >= INSP_MIN && v <= INSP_MAX ? v : INSP_DEFAULT; } catch { return INSP_DEFAULT; } };
  const saveInspW = w => { try { globalThis.localStorage?.setItem(INSP_KEY, String(Math.round(w))); } catch {} };
  // Kept for the session: the draft being edited and design snapshots per release.
  const sessions = new WeakMap();
  // The ODB++ card's progress, problem, fidelity and receipt lines (butter.odb, release-odb.js).
  globalThis.WaffleLazy?.register("WaffleODBCard", {scripts: ["packages/fab-outputs/release-odb.js"], css: ["packages/fab-outputs/release-odb.css"]});
  const odbCard = run => globalThis.WaffleLazy.need("WaffleODBCard").then(run, () => {});
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs, {omitNull:true}); }
  // A release state is a library badge (docs/ui-library.md › Badges); tone accent by default.
  function badge(text, tone = "accent") { return el("span", text, "ui-badge rel-chip", {"data-tone": tone}); }
  const button = (text, fn, cls, title, opts) => globalThis.WaffleUI.nativeButton(text, fn, cls, title, title ? {ariaLabel: title, ...opts} : opts);
  const STATE_TONE = {ok: "success", warn: "warning", bad: "danger", muted: null};
  function applyStateBadge(node, text, cls) {
    if (!node) return;
    node.textContent = text || "";
    node.className = "ui-badge rel-state" + (cls ? " is-" + cls : "");
    const tone = STATE_TONE[cls];
    if (tone) node.dataset.tone = tone; else delete node.dataset.tone;
  }

  async function gitState(project) {
    const H = globalThis.WaffleHost, editor = globalThis.WaffleNavHost, folder = editor?.folderProject?.();
    const grant = folder?.grant, generation = H?.projectGeneration;
    const current = () => H === globalThis.WaffleHost && grant === H.folderGitGrant && generation === H.projectGeneration &&
      editor.folderProject() === folder && editor.project() === project;
    if (!H?.gitQuery || !grant || folder.temporary || !current())
      return {available:false, reason:"Open a saved Waffle folder in a Git working copy to record its commit."};
    try {
      const s = await H.gitQuery("status", {});
      if (!current()) return {available:false, reason:"The active project changed. Run the release checks again."};
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s?.head || ""))
        return {available:false, reason:"The project folder has no Git commit yet."};
      const dirty = s.dirty || (s.worktreeBlob && s.headBlob !== s.worktreeBlob) || (s.indexBlob && s.indexBlob !== s.headBlob);
      return {available:true, commit:s.head, branch:s.ref || null, dirty:!!dirty, conflicted:!!s.conflicted};
    } catch (e) { return {available:false, reason:current() ? "Git: " + e.message : "The active project changed. Run the release checks again."}; }
  }

  // What the dialog's edits change, for the undo journal: the project's job sets, or its release records.
  const JOBS = [{fields: ["outputJobs"]}], RELEASES = [{fields: ["releases"]}];
  function open(ctx, options = {}) {
    const K = globalThis.WaffleUIKit, host = globalThis.WaffleNavHost;
    const owner = host && WaffleProjectSession.capture(host, {object:false}), projectNow = () => host ? host.project() : ctx.currentProject ? ctx.currentProject() : project;
    let project = ctx.project || ctx.currentProject?.();
    if (projectNow() !== project) return null;
    // A workspace window's refresh brings the same project as a new object, and the dialog goes on with that one.
    // (release.js refuses a package whose design changed while it was made.)
    const ownsProject = () => {
      if (host ? !owner() : projectNow() !== project) return false;
      if (projectNow() !== project) { project = projectNow(); sessions.set(project, memory); }
      return true;
    };
    document.querySelectorAll("dialog.rel-dialog").forEach(x => { x.close(); x.waffleTeardown?.(); });
    const active = () => !torn && d.open && ownsProject();
    const working = WaffleRevisionRecord.workingId(project);
    let memory = sessions.get(project);
    if (!memory || memory.working !== working) {
      memory = {working, draft: null, tab: "outputs", snapshots: new WeakMap(), notes: ""};
      sessions.set(project, memory);
    }
    // The checks, the previews and the releases of this dialog, one at a time, in one worker.
    const session = WaffleReleaseSession.open(), provenance = () => globalThis.WaffleImportReports?.provenance();
    let tab = options.tab || memory.tab || "outputs", current = null, run = null, lastRun = null, pre = null, reasons = {}, released = null, busy = false, work = null, releasing = false, unfinished = false, pickA = null, pickB = null, compareOut = null;
    let selectedId = null, inspEntry = null, inspW = loadInspW(), d = null;
    // Teardown runs once, on the close or before a jump elsewhere (Fix), whichever comes first.
    let torn = false, unsubscribe;
    const teardown = () => { if (torn) return; torn = true; unsubscribe?.(); clearTimeout(timer); stopRun(); session.close(); if (releasing) WaffleToast.show("Release cancelled"); P().revokeAll(); memory.tab = tab; if (current) memory.draft = current; };

    // ------------------------------------------------------------ job set state
    function firstInGroupOrder(list) {
      for (const g of J().GROUPS) {
        const hit = list.find(o => J().groupOf(o.kind) === g.id || (!J().KINDS[o.kind] && g.id === "reports"));
        if (hit) return hit;
      }
      return list[0] || null;
    }
    const jobDraft = (set, preset) => ({set: clone(set), preset: !!preset, original: set.name, dirty: false});
    function pick(set, preset) {
      current = jobDraft(set, preset);
      selectedId = firstInGroupOrder(current.set.outputs)?.id || null;
      pre = null; reasons = {}; released = null; lastRun = null; paint(); refresh();
    }
    function touch(repaint) {
      current.dirty = true; pre = null;
      if (repaint) paint(); else { paintHead(); paintBar(); paintActions(); }
      schedule();
    }
    const uniqueName = base => { let n = base, i = 2; while (J().find(project, n)) n = base + " " + i++; return n; };
    function saveSet(asNew) {
      try {
        if (!active()) return;
        const s = clone(current.set);
        if (current.preset || asNew) { s.from = current.preset ? current.set.name : current.set.from; s.name = uniqueName(current.preset ? current.set.name + " (custom)" : s.name + " copy"); }
        let v = J().normalise(s);
        const write = () => {
          if (!current.preset && !asNew && current.original && current.original.toLowerCase() !== v.name.toLowerCase()) J().remove(project, current.original);
          v = J().save(project, v);
        };
        Waffle.editOrThrow(ctx, write, undefined, JOBS);
        current = jobDraft(v);
        say("Saved " + v.name + " in the project.");
        paint();
      } catch (e) { say(e.message, true); }
    }
    async function removeAfterConfirmation(message, title, confirmLabel, write, fields) {
      const unchanged = host && WaffleProjectSession.capture(host, {revision:true});
      if (!await WaffleShell.confirm(message, {title, confirmLabel})) return false;
      if (!active() || unchanged && !unchanged()) return false;
      if (typeof ctx.edit !== "function") write();
      else if (ctx.edit(write, undefined, fields) === false) { say(host.lastInfo(), true); return false; }
      return true;
    }
    async function deleteSet() {
      const name = current.original;
      if (!await removeAfterConfirmation("Releases made with it stay in the history.",
        "Delete the job set " + name + "?", "Delete", () => J().remove(project, name), JOBS)) return;
      say("Deleted " + name + ".");
      pick(J().presets()[0], true);
    }
    // The footer's status line: progress, results and what went wrong.
    const say = (t, bad) => active() && d.update({status: globalThis.WaffleUI.statusLine(t, {tone: bad ? "danger" : undefined})});

    // ------------------------------------------------------------ head: the job set (head actions)
    // The nodes stay for the dialog's life; paintHead fills them. On the Releases tab they keep their place but are
    // not shown (output-jobs.css), so the head keeps its height.
    const jobs = el("select", null, "ui-field rel-job-select", {id: "rel-job", "aria-label": "Job set"});
    const tagBadge = badge("", "accent");
    const jobName = el("input", null, "ui-field rel-job-name", {"aria-label": "Job set name", maxlength: "80"});
    const duplicate = button("Duplicate", () => saveSet(true), null, "Save a copy under a new name", {variant: "quiet", size: "sm"});
    const del = button("Delete", deleteSet, null, "Delete this job set", {variant: "quiet", size: "sm"});
    const saveJob = button("Save", () => saveSet(false), null, "Save the job set", {variant: "quiet", size: "sm"});
    jobName.oninput = () => { current.set.name = jobName.value; current.dirty = true; paintActions(); };
    jobName.onchange = () => paintHead();
    jobs.onchange = async () => {
      const mine = J().list(project), back = () => { jobs.value = jobValue(); };
      if (current.dirty && !await WaffleShell.confirm("They are not saved in the project.", {title: "Discard the changes to " + current.set.name + "?", confirmLabel: "Discard", danger: true})) { back(); return; }
      if (!active()) return;
      const [k, i] = jobs.value.split(":");
      if (k === "p") pick(J().presets()[+i], true); else pick(J().normalise(mine[+i]), false);
    };
    const jobValue = () => current.preset ? "p:" + J().presets().findIndex(x => x.name === current.original) : "j:" + J().list(project).findIndex(x => x.name === current.original);
    function paintHead() {
      if (d) d.dataset.tab = tab;
      syncTabs();
      if (!current) return;
      const s = current.set, mine = J().list(project);
      const og1 = el("optgroup", null, null, {label: "Presets"}), og2 = el("optgroup", null, null, {label: "This project"});
      J().presets().forEach((x, i) => og1.append(new Option(x.name, "p:" + i)));
      mine.forEach((x, i) => og2.append(new Option(x.name, "j:" + i)));
      jobs.replaceChildren(og1, ...(mine.length ? [og2] : []));
      jobs.value = jobValue();
      jobs.title = s.description || "";
      const tag = current.preset ? (current.dirty ? "Edited preset" : "Preset") : current.dirty ? "Unsaved" : s.from ? "Custom" : "Saved";
      tagBadge.textContent = tag; tagBadge.dataset.tone = current.dirty ? "warning" : "accent";
      tagBadge.title = current.preset ? (current.dirty ? "Preset, edited: Save keeps a copy in this project" : s.description || "Built-in preset") : current.dirty ? "Unsaved changes" : s.from ? "Based on " + s.from : "Saved in project";
      // A preset is saved as a new job set, which asks for nothing more than the copy's name it makes.
      saveJob.textContent = current.preset ? "Save as job set…" : "Save";
      saveJob.title = current.preset ? "Save a copy of this preset in the project" : "Save the job set";
      saveJob.setAttribute("aria-label", saveJob.title);
      saveJob.disabled = busy || (!current.dirty && !current.preset);
      // A preset has no name to edit and nothing to duplicate or delete: those leave the head, Save stays at its end.
      if (current.preset) for (const n of [jobName, duplicate, del]) n.remove();
      else if (!jobName.isConnected && saveJob.parentElement) saveJob.before(jobName, duplicate, del);
      if (document.activeElement !== jobName) jobName.value = s.name;
      del.disabled = busy;
    }
    // The strip's counts: enabled outputs, the pre-flight checks still blocking, the releases made.
    function syncTabs() {
      const strip = d?.querySelector?.(".ui-tabs[data-strip]");
      if (!strip) return;
      const enabled = current ? current.set.outputs.filter(o => o.enabled).length : 0;
      const fails = pre ? R().blocking(pre.checks, pre.overrides).length : 0, made = R().list(project).length;
      for (const [value, n, tone] of [["outputs", enabled], ["preflight", fails, "danger"], ["releases", made]]) {
        const b = strip.querySelector('[role=tab][value="' + value + '"]');
        if (!b) continue;
        b.querySelector(".ui-count")?.remove();
        if (n) b.append(K.count(n, {tone}));
      }
      strip.select?.(tab);
    }

    // ------------------------------------------------------------ toolbar: package, variant, revision, path
    const seg = el("div", null, "ui-segmented", {role: "radiogroup", "aria-label": "Package"});
    for (const [mode, label, title] of [["folder", "Folder", "Files in one folder (saved as a .zip of the folder in the app)"], ["zip", "Zip", "One .zip with everything"],
      ["vendor", "Vendor", "Laid out flat for a board house's upload form"]]) {
      const b = button(label, () => { const s = current.set; s.package = mode === "vendor" ? {mode, vendor: s.package?.vendor || "JLCPCB"} : {mode}; s.zip = mode === "zip"; touch(true); }, "ui-segment", title);
      b.setAttribute("role", "radio"); b.value = mode;
      seg.append(b);
    }
    const vendor = el("select", null, "ui-field rel-vendor", {"aria-label": "Board house"});
    for (const x of J().VENDORS) vendor.add(new Option(x, x));
    vendor.onchange = () => { current.set.package.vendor = vendor.value; touch(true); };
    const variant = el("select", null, "ui-field rel-variant-select", {"aria-label": "Variant", id: "rel-variant"});
    variant.onchange = () => {
      const s = current.set;
      delete s.variantIds;
      if (variant.value === "active") delete s.variants;
      else if (variant.value.startsWith("v:")) { s.variants = [variant.value.slice(2)]; s.variantIds = true; }
      else s.variants = variant.value;
      touch(false);
    };
    const rev = el("input", null, "ui-field", {id: "rel-rev", "aria-label": "Revision", maxlength: "40", "data-short": ""});
    rev.oninput = () => { const s = current.set; if (rev.value.trim()) s.revision = rev.value.trim(); else delete s.revision; current.dirty = true; pre = null; paintTarget(); paintActions(); };
    rev.onchange = () => schedule();
    const outName = el("output", null, "rel-pkgname", {"aria-live": "polite"});
    const toolbar = [K.toolbarField("Package", seg), vendor, K.toolbarField("Variant", variant), K.toolbarField("Rev", rev), "->", outName];
    function paintBar() {
      const band = seg.closest?.(".ui-sheet-toolbar");
      if (band) band.hidden = tab === "releases";
      if (!current) return;
      const s = current.set, mode = s.package?.mode || "folder";
      for (const b of seg.children) { const on = b.value === mode; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; }
      vendor.hidden = mode !== "vendor";
      if (mode === "vendor") vendor.value = s.package.vendor;
      const variants = Waffle.variants.list(project), active = Waffle.variants.current(project);
      variant.replaceChildren(new Option(variants.length ? "Active (" + (active?.name || "base design") + ")" : "Base design", "active"));
      if (variants.length) { variant.add(new Option("Base design", "base")); for (const v of variants) variant.add(new Option(v.name, "v:" + v.id)); variant.add(new Option("All variants (" + (variants.length + 1) + ")", "all")); }
      variant.disabled = !variants.length;
      if (document.activeElement !== rev) rev.value = s.revision || "";
      outName.title = s.description || "Release package path";
      paintTarget();
    }
    function paintTarget() {
      const s = current.set;
      try {
        // Resolve saved names the same way as the release, without rewriting a job just by opening it.
        const single = Array.isArray(s.variants) && s.variants.length === 1;
        variant.value = single ? "" : s.variants === "base" || s.variants === "all" ? s.variants : "active";
        const targets = R().targets(project, s);
        if (single) variant.value = targets[0].ref == null ? "base" : "v:" + targets[0].ref;
        rev.placeholder = R().revisionOf(project, {...s, revision: undefined});
        const revision = s.revision ?? rev.placeholder;
        const named = Waffle.variants.list(project).length > 0, ext = s.package?.mode === "zip" ? ".zip" : "/";
        const one = v => R().packageName(project, s, {revision, variant: named ? v : ""}) + ext;
        outName.textContent = targets.length > 1 ? one("{variant}") + "  ×" + targets.length : one(targets[0].name);
      } catch (e) {
        rev.placeholder = "";
        outName.textContent = e.message;
      }
    }

    // ------------------------------------------------------------ outputs tab (list and inspector)
    const rows = new Map(); // output id -> {node, title, sub, file, chip}
    let inspHost = null, groupCountEls = new Map();
    function ensureSelected() {
      if (!current) { selectedId = null; return null; }
      const list = current.set.outputs;
      let out = list.find(o => o.id === selectedId);
      if (!out) { out = firstInGroupOrder(list); selectedId = out?.id || null; }
      return out;
    }
    const inGroup = g => o => J().groupOf(o.kind) === g.id || (!J().KINDS[o.kind] && g.id === "reports");
    function syncGroupCounts() {
      const s = current?.set;
      if (!s) return;
      for (const g of J().GROUPS) {
        const span = groupCountEls.get(g.id), outs = s.outputs.filter(inGroup(g));
        if (span) span.textContent = outs.filter(o => o.enabled).length + " of " + outs.length + " on";
      }
      syncTabs();
    }
    function paintOutputs() {
      rows.clear();
      groupCountEls = new Map();
      inspEntry = null;
      const s = current.set;
      ensureSelected();
      // Not a library split layout: its panes take the dialog's edge rules (flush lists, actions ending on the edge).
      const split = el("div", null, "rel-split");
      const listPane = el("div", null, "rel-list-pane", {"aria-label": "Outputs"});
      const splitter = el("div", null, "ui-splitter", {role: "separator", "aria-orientation": "vertical", "aria-label": "Resize output inspector", tabindex: "0"});
      inspHost = el("div", null, "rel-insp-pane");
      split.append(listPane, splitter, inspHost);
      const setInspW = (w, persist) => {
        inspW = Math.max(INSP_MIN, Math.min(INSP_MAX, Math.round(w)));
        split.style.setProperty("--rel-insp-w", inspW + "px");
        splitter.setAttribute("aria-valuenow", String(inspW));
        splitter.setAttribute("aria-valuemin", String(INSP_MIN));
        splitter.setAttribute("aria-valuemax", String(INSP_MAX));
        if (persist) saveInspW(inspW);
      };
      setInspW(inspW, false);
      splitter.addEventListener("pointerdown", e => {
        if (e.button !== 0) return;
        const startX = e.clientX, startW = inspW;
        splitter.dataset.dragging = "";
        globalThis.WafflePointerDrag?.follow(splitter, e, {
          move: ev => setInspW(startW - (ev.clientX - startX), false),
          end: () => { delete splitter.dataset.dragging; saveInspW(inspW); }
        });
      });
      splitter.addEventListener("dblclick", () => setInspW(INSP_DEFAULT, true));
      splitter.addEventListener("keydown", e => {
        const step = e.shiftKey ? 32 : 12;
        if (e.key === "ArrowLeft") { e.preventDefault(); setInspW(inspW + step, true); }
        else if (e.key === "ArrowRight") { e.preventDefault(); setInspW(inspW - step, true); }
        else if (e.key === "Home") { e.preventDefault(); setInspW(INSP_MIN, true); }
        else if (e.key === "End") { e.preventDefault(); setInspW(INSP_MAX, true); }
      });

      for (const g of J().GROUPS) {
        const outs = s.outputs.filter(inGroup(g));
        const countEl = el("span", outs.filter(o => o.enabled).length + " of " + outs.length + " on", "rel-hint");
        groupCountEls.set(g.id, countEl);
        const addableKinds = () => g.kinds.filter(k => (k !== "odb" || (globalThis.WafflePrefs ?? globalThis.WafflePref)?.get("butter.odb") !== false)
          && (k !== "readme" || !current.set.outputs.some(o => o.kind === "readme")));
        const add = K.menuButton("Add", () => addableKinds().map(k => ({
          label: J().KINDS[k].label,
          run: () => {
            const added = {id: globalThis.Waffle.id(), kind: k, enabled: true, options: J().defaultsOf(k)};
            current.set.outputs.push(added);
            selectedId = added.id;
            touch(true);
          }
        })), {title: "Add an output to " + g.label});
        add.setAttribute("aria-label", "Add an output to " + g.label);
        add.prepend(K.icon("plus"));
        add.disabled = !addableKinds().length;
        const content = outs.length ? K.list(outs.map(outputRow), {label: g.label}) : K.empty({text: "No outputs in " + g.label.toLowerCase()});
        listPane.append(K.section(g.label, {actions: [countEl, add]}, content));
      }
      paintInspector();
      return split;
    }

    // An output row: its checkbox (made with Release or not), label and summary, file and state.
    function outputRow(out) {
      const kind = J().KINDS[out.kind], label = out.label || kind?.label || out.kind;
      const box = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": "Make " + label});
      box.checked = !!out.enabled;
      box.onclick = e => e.stopPropagation();
      const file = el("span", "", "rel-file"), chip = el("span", "", "ui-badge rel-state"), meta = el("span", null, "ui-row-meta rel-meta");
      meta.append(file, chip);
      if (kind?.needs && !globalThis[kind.needs] && !["pdf", "drawing"].includes(out.kind)) applyStateBadge(chip, "Unavailable", "warn");
      const item = K.row({icon: box, title: label, detail: out.enabled ? "Preparing preview…" : "Switched off", meta, selected: out.id === selectedId});
      item.classList.add("rel-output");
      item.classList.toggle("is-off", !out.enabled);
      item.dataset.kind = out.kind; item.dataset.id = out.id;
      item.tabIndex = out.id === selectedId ? 0 : -1;
      box.onchange = () => {
        out.enabled = box.checked;
        item.classList.toggle("is-off", !box.checked);
        syncGroupCounts();
        if (out.id === selectedId) paintInspector();
        touch(false);
      };
      item.onclick = () => selectOutput(out.id);
      item.onkeydown = e => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const all = [...(inspHost?.parentElement || item.parentElement).querySelectorAll(".rel-output")];
        const next = all[all.indexOf(item) + (e.key === "ArrowDown" ? 1 : -1)];
        if (next) { selectOutput(next.dataset.id); next.focus(); }
      };
      const entry = {node: item, title: item.querySelector(".ui-row-title"), sub: item.querySelector(".ui-row-detail"), file, chip};
      rows.set(out.id, entry);
      const cached = lastRun?.byId.get(out.id);
      if (cached && out.enabled) fillRow(entry, out, cached.row);
      else if (out.enabled) file.textContent = (kind?.folder ? kind.folder + "/" : "") + "…";
      return item;
    }

    function selectOutput(id) {
      if (selectedId === id && inspEntry) return;
      selectedId = id;
      for (const [oid, r] of rows) {
        const on = oid === selectedId;
        r.node.setAttribute("aria-selected", String(on));
        r.node.tabIndex = on ? 0 : -1;
      }
      paintInspector();
    }

    function paintInspector() {
      if (!inspHost) return;
      inspHost.replaceChildren();
      inspEntry = null;
      const out = ensureSelected();
      if (!out) {
        inspHost.append(K.empty({text: "Select an output to inspect its preview, files and settings."}));
        return;
      }
      const index = current.set.outputs.indexOf(out);
      const kind = J().KINDS[out.kind], label = out.label || kind?.label || out.kind;
      const art = el("article", null, "rel-inspector" + (out.enabled ? "" : " is-off"), {"data-kind": out.kind, "data-id": out.id, "aria-label": label});
      const top = el("header", null, "rel-insp-head");
      const titleEl = el("h3", label, "ui-section-title");
      const chip = el("span", "", "ui-badge rel-state");
      const tools = el("div", null, "ui-section-actions");
      tools.append(
        button("Duplicate", () => {
          const c = clone(out); c.id = globalThis.Waffle.id(); c.label = label + " (2)";
          current.set.outputs.splice(index + 1, 0, c); selectedId = c.id; touch(true);
        }, null, "Duplicate " + label, {variant: "quiet", size: "sm"}),
        button("Remove", () => {
          current.set.outputs.splice(index, 1);
          selectedId = current.set.outputs[Math.min(index, current.set.outputs.length - 1)]?.id || null;
          touch(true);
        }, null, "Remove " + label, {variant: "quiet", size: "sm"})
      );
      top.append(titleEl, chip, tools);
      const thumb = el("div", null, "ui-cad-well rel-thumb", {"aria-hidden": "false"});
      thumb.append(K.empty({text: out.enabled ? "Preparing preview…" : "Switched off.", centred: true}));
      // Keep summary as a direct child of <article> so WaffleODBCard inserts :scope > .odb-lines right after it.
      const summary = el("p", out.enabled ? "" : "Switched off.", "rel-summary");
      const filesActions = [];
      const files = K.list([], {label: "Files", role: "list"});
      const filesSec = K.section("Output files", {actions: filesActions}, files);
      filesSec.classList.add("rel-insp-files");
      const setSec = K.section("Settings", {}, settings(out, newLabel => {
        const display = newLabel || kind?.label || out.kind;
        titleEl.textContent = display;
        const r = rows.get(out.id);
        if (r) r.title.textContent = display;
      }));
      art.append(top, thumb, summary, filesSec, setSec);
      inspHost.append(art);
      inspEntry = {id: out.id, node: art, thumb, files, filesActions: filesSec.querySelector(".ui-section-actions") || null, filesHead: filesSec.firstElementChild, summary, chip};
      const cached = lastRun?.byId.get(out.id);
      if (cached && out.enabled) fillInspector(inspEntry, out, cached.row, cached.files);
      else if (out.enabled) {
        files.replaceChildren(K.row({title: (kind?.folder ? kind.folder + "/" : "") + "…", role: "listitem"}));
        const r = rows.get(out.id);
        if (r?.node.classList.contains("is-busy")) {
          art.classList.add("is-busy");
          applyStateBadge(chip, r.chip.textContent || "Making…", "muted");
          if (out.kind === "odb" && run) odbCard(C => { if (inspEntry?.id === out.id) C.busy(inspEntry); });
        }
      }
    }

    function stateOf(row) {
      return {ok: ["Ready", "ok"], warning: ["Warnings", "warn"], failed: ["Gate fails", "bad"], error: ["Error", "bad"], skipped: ["Skipped", "muted"]}[row.status] || [row.status, "muted"];
    }
    function fillRow(entry, out, row) {
      const [label, cls] = stateOf(row);
      applyStateBadge(entry.chip, label, cls);
      entry.node.classList.remove("is-busy");
      const brief = [row.summary, row.message].filter(Boolean).join(" — ");
      entry.sub.textContent = brief || (out.enabled ? "Ready" : "Switched off");
      const f0 = (row.files || [])[0];
      if (f0) {
        const fname = typeof f0 === "string" ? f0 : f0.name;
        const extra = row.files.length > 1 ? " +" + (row.files.length - 1) : "";
        entry.file.textContent = fname.split("/").pop() + extra + (f0.bytes != null ? " · " + sizeText(f0.bytes) : "");
        entry.file.title = fname;
      } else entry.file.textContent = "";
    }
    function camPayload(files, isCamJob) {
      const list = files instanceof Map ? [...files.entries()].map(([name, data]) => ({name, data})) :
        Array.isArray(files) ? files.map(f => ({name: f.name || f.path || "", data: f.data ?? f.content ?? f.text})) : [];
      return list.filter(f => {
        const base = String(f.name || "").split("/").pop();
        if (!base || base.startsWith(".") || /__MACOSX/.test(f.name)) return false;
        if (/\.(?:gbr|gtl|gbl|gto|gbo|gts|gbs|gtp|gbp|gko|gm\d+|gml|gd\d+|gp\d+|g\d+|drl|xln|ncd)$/i.test(base)) return true;
        if (isCamJob && /\.zip$/i.test(base)) return true;
        if (/(?:report|readme|notes|summary|manifest)/i.test(base)) return false;
        return /(?:^|[-_])(?:roundholes|slotholes|rectholes|plated|non[-_]?plated)\.txt$/i.test(base)
          || /(?:round|slot|rect)holes\.txt$/i.test(base)
          || /^drill(?:[-_]?(?:pth|npth|plated|non[-_]?plated))?\.txt$/i.test(base);
      });
    }

    function fillInspector(entry, out, row, files) {
      entry.thumb.replaceChildren(P().thumb(out.kind, files, row, {project, board: current.set.board, out}));
      const isCamJob = out.kind === "gerber" || out.kind === "gerbers" || out.kind === "drill" || out.kind === "fabrication";
      const camFiles = camPayload(files, isCamJob);
      // The CAM tools act on the whole file list: quiet buttons on its head.
      let acts = entry.filesHead.querySelector(".ui-section-actions");
      if (!acts) { acts = el("div", null, "ui-section-actions"); entry.filesHead.append(acts); }
      if (camFiles.length) {
        const launch = async (modName, fn) => {
          const unchanged = host && WaffleProjectSession.capture(host, {revision:true});
          try {
            const {board} = J().selection(project, current.set);
            const mod = await globalThis.WaffleLazy?.need?.(modName);
            if (!active() || inspEntry !== entry || host && !unchanged()) return;
            d.close();
            fn(mod, project, board);
          } catch (e) { if (ownsProject()) ctx.info(e.message); }
        };
        const tool = (text, fn, title) => button(text, fn, null, title, {variant: "quiet", size: "sm"});
        acts.replaceChildren(
          tool("Inspect in viewer…", () => void launch("WaffleGerberViewer", (v, project, doc) => v.open({files: camFiles, project, doc, title: out.label || "Gerber output"})), "Open generated CAM layers in the Gerber viewer"),
          tool("Overlay on PCB", () => void launch("WaffleGerberOverlay", (ov, project, doc) => ov.open({files: camFiles, project, doc})), "Overlay generated CAM layers over the live PCB layout"),
          tool("Diff vs PCB…", () => void launch("WaffleGerberDiff", (df, project, doc) => df.open({afterFiles: camFiles, afterLabel: out.label || "Output job", vsPcb: true, project, doc})), "Visual diff between output files and live PCB")
        );
      } else acts.replaceChildren();
      entry.files.replaceChildren(...(row.files || []).slice(0, 8).map(f =>
        K.row({title: typeof f === "string" ? f : f.name, meta: f.bytes != null ? sizeText(f.bytes) : undefined, role: "listitem"})));
      if ((row.files || []).length > 8) entry.files.append(K.row({title: "and " + (row.files.length - 8) + " more", role: "listitem"}));
      entry.summary.textContent = [row.summary, row.message].filter(Boolean).join(" — ");
      if (row.warnings?.length) {
        const ul = el("ul", null, "rel-warn-list");
        row.warnings.slice(0, 20).forEach(m => ul.append(el("li", m)));
        entry.summary.append(K.section(plural(row.warnings.length, "warning"), {collapsible: true, open: false, level: 4}, ul));
      }
      const [label, cls] = stateOf(row);
      applyStateBadge(entry.chip, label, cls);
      entry.node.classList.remove("is-busy");
      if (out.kind === "odb") odbCard(C => {
        if (!active() || inspEntry !== entry) return;
        C.fill(entry, row, {project, retry: schedule,
          act: action => { if (active()) { d.close(); host?.act(action); } }});
      });
    }
    function fill(out, row, files) {
      const r = rows.get(out.id);
      if (r) fillRow(r, out, row);
      if (inspEntry && inspEntry.id === out.id) fillInspector(inspEntry, out, row, files);
    }

    // An output's settings as property rows (prop-row markup, on the dialog's 120 px caption column): a unit in a
    // caption ("(mm)") goes inside its field, a sentence about a field is its help line, an on/off a checkbox.
    function settings(out, onLabelChange) {
      const kind = J().KINDS[out.kind], box = el("div", null, "rel-form");
      out.options ||= {};
      const field = (label, control, hint) => {
        const unit = /^(.*?)\s*\((mm|mil|°|%)\)$/.exec(label), row = el(control.matches?.("input,select") ? "label" : "div", null, "ui-prop-row");
        let value = control;
        if (unit) { value = el("span", null, "ui-field-measure"); value.append(control, el("span", unit[2], "ui-field-unit")); }
        row.append(el("span", unit ? unit[1] : label), value);
        if (hint) row.append(el("span", hint, "ui-prop-help"));
        return row;
      };
      const input = (value, on, attrs) => {
        const i = el("input", null, "ui-field", attrs); i.value = value ?? "";
        i.oninput = () => {
          on(i.value); pre = null;
          if (!current.dirty) { current.dirty = true; paintHead(); }
          paintActions();
        };
        i.onchange = schedule;
        return i;
      };
      const check = (value, on, label) => {
        const i = el("input", null, "ui-checkbox", {type: "checkbox", "aria-label": label});
        i.checked = !!value; i.onchange = () => { on(i.checked); touch(false); };
        return i;
      };
      const choose = (values, value, on, label) => {
        const sel = el("select", null, "ui-field", {"aria-label": label});
        for (const [v, t] of values) sel.add(new Option(t, v));
        sel.value = value ?? values[0]?.[0] ?? "";
        sel.onchange = () => { on(sel.value); touch(false); };
        return sel;
      };
      box.append(
        field("Label", input(out.label || "", v => { if (v.trim()) out.label = v; else delete out.label; onLabelChange?.(v.trim()); }, {"aria-label": "Output label", placeholder: kind?.label || out.kind})),
        field("Sub-folder", input(out.folder ?? "", v => { out.folder = v; }, {"aria-label": "Sub-folder", placeholder: kind?.folder || "(top level)"}))
      );
      let tileScaleRow, bottomConvRow, bottomConvSelect;
      for (const [key, label, type, values, hint, attributes] of kind?.fields || []) {
        const v = out.options[key], set = x => { if (x === "" || x === undefined) delete out.options[key]; else out.options[key] = x; }, notes = [];
        if (out.kind === "pdf" && key.startsWith("infinite") && !project.documents.some(d => d.sheet?.infinite === true)) continue;
        let c;
        if (type === "ratio") c = input(v ?? "", x => { if (x === "" || +x === 1) set(undefined); else if (+x > 0) set(+x); },
          {type: "number", min: "0.000001", step: "any", "aria-label": label, placeholder: String(values)});
        else if (type === "bool") c = check(v ?? values, x => set(x), label);
        else if (type === "select") c = choose(values, key === "infiniteLayout" && !values.some(([k]) => k === v) ? "" : v ?? values[0][0], x => {
          set(x);
          if (key === "infiniteLayout" && tileScaleRow) tileScaleRow.hidden = x !== "tile";
          if (key === "assembler") {
            if (x !== "custom") {
              delete out.options.bottomConvention;
              if (bottomConvSelect) bottomConvSelect.value = "";
            }
            if (bottomConvRow) bottomConvRow.hidden = x !== "custom";
          }
        }, label);
        else if (type === "number") c = input(v ?? "", x => set(x === "" ? undefined : Number(x)), {type: "number", step: "0.01", "aria-label": label, placeholder: String(values), ...attributes});
        else if (type === "count") c = input(v == null ? "" : String(v), x => { if (x === "") out.options[key] = null; else if (Number.isInteger(+x) && +x >= 0) out.options[key] = +x; }, {type: "number", min: "0", step: "1", "aria-label": label});
        else if (type === "view") { const views = globalThis.WaffleBOM?.views(project) || []; c = choose([["", "Default columns"], ...views.map(w => [w.name, w.name])], v || "", x => set(x || undefined), label); }
        else {
          const textVal = key === "rotationOverrides" && Array.isArray(v) && globalThis.WafflePickAndPlace?.formatOverrides
            ? globalThis.WafflePickAndPlace.formatOverrides(v, notes) : (v ?? "");
          c = input(textVal, x => set(x || undefined), {"aria-label": label, placeholder: String(values || "")});
        }
        const row = field(label, c, notes.length ? notes.join(" ") : hint);
        if (key === "infiniteScale") { tileScaleRow = row; row.hidden = out.options.infiniteLayout !== "tile"; }
        if (key === "bottomConvention") { bottomConvRow = row; bottomConvSelect = c; row.hidden = out.options.assembler !== "custom" && !out.options.bottomConvention; }
        box.append(row);
      }
      return box;
    }

    // ------------------------------------------------------------ live previews
    let timer = 0;
    function schedule() { clearTimeout(timer); timer = setTimeout(refresh, 350); }
    function stopRun(state = "Cancelled") {
      if (!run) return;
      const job = run; run = null; job.cancel();
      for (const r of rows.values()) if (r.node.classList.contains("is-busy") || (!r.chip.textContent && !r.node.classList.contains("is-off"))) {
        r.node.classList.remove("is-busy"); applyStateBadge(r.chip, state, "muted");
      }
      if (inspEntry?.node.classList.contains("is-busy")) {
        inspEntry.node.classList.remove("is-busy"); applyStateBadge(inspEntry.chip, state, "muted");
        if (inspEntry.node.dataset.kind === "odb") odbCard(C => C.clear(inspEntry));
      }
    }
    // quiet: made again after checks that they gave way to, whose result stays in the status line.
    async function refresh(quiet = false) {
      if (!current || !active()) return;
      stopRun(); work?.cancel(); unfinished = false;
      const set = clone(current.set), job = run = session.preview(project, set, {provenance: provenance()}), byId = new Map();
      paintActions();
      const wanted = id => set.outputs.find(o => o.id === id && o.enabled);
      const queue = entry => { entry.node.classList.add("is-busy"); applyStateBadge(entry.chip, "Queued", "muted"); };
      for (const [id, r] of rows) if (wanted(id)) queue(r);
      if (inspEntry && wanted(inspEntry.id)) queue(inspEntry);
      const tell = text => { if (!quiet) say(text); };
      tell("Making previews…");
      job.subscribe(p => {
        if (run !== job) return;
        const {id, row, files} = p, out = wanted(id);
        if (id && !row) tell("Making previews: " + (p.index + 1) + " of " + p.total + "…");
        if (!id) tell(session.words(p) + "…");
        else if (row) { byId.set(id, {row, files}); if (out) fill(out, row, files); }
        else {
          const r = rows.get(id);
          if (r) applyStateBadge(r.chip, "Making…", "muted");
          if (inspEntry?.id !== id) return;
          applyStateBadge(inspEntry.chip, "Making…", "muted");
          if (out?.kind === "odb") odbCard(C => { if (run === job && inspEntry?.id === id) C.busy(inspEntry); });
        }
      });
      try {
        const {report} = await job.done;
        if (run !== job) return;
        for (const row of report.outputs) {
          const x = byId.get(row.id), out = wanted(row.id);
          if (!x) continue;
          x.row = row;
          if (out) fill(out, row, x.files);
        }
        lastRun = {byId, report};
        tell("Previews ready: " + plural(report.outputs.filter(o => o.status !== "skipped").length, "output") + ".");
      } catch (e) { if (run === job) say(e.message, true); }
      finally { if (run === job) { run = null; if (active()) paintActions(); } }
    }

    // ------------------------------------------------------------ pre-flight tab
    // Checks and releases show in the footer, with Cancel. Previews give way to them, and are made after checks.
    // The keyboard waits on the dialog, not on a disabled button, goes to Cancel, and comes back to the button that
    // started the job or to the result (letGo). busy holds the footer's buttons, so their actions return no promise,
    // for which the dialog would hold them too and keep the focus off them.
    let pressed = null, give = null;
    async function follow(job) {
      const line = K.statusLine("");
      work = job; d.update({status: line});
      const back = K.jobProgress(line, job, session.words, document.activeElement === d ? d : null);
      try { return await job.done; } finally { work = null; give = back; }
    }
    const press = () => { const at = document.activeElement; if (!pressed && d.contains(at)) pressed = at.closest("button"); return at; };
    function hold() {
      const at = press();
      give?.(d); give = null;
      unfinished ||= !!run; stopRun("Queued"); busy = true; paintActions();
      if (pressed && at === pressed) d.focus({preventScroll: true});
    }
    function letGo(next) {
      busy = false;
      if (!active()) return;
      if (document.activeElement === pressed) give ||= button => button.focus();   // no job ran
      paint();
      const to = next?.() || checks.button;
      give?.(to);
      give = pressed = null;
      if (unfinished) refresh(true);
    }
    async function check(then = () => letGo()) {
      if (busy || !current || !active()) return;
      pre = null;
      const job = current, set = clone(job.set);
      hold();
      try {
        const git = await gitState(project);
        if (!active()) return;
        const unsaved = !!host?.isDirty?.();
        const checked = await follow(session.check(project, set, {git, unsaved}));
        if (!active()) return;
        if (current !== job || JSON.stringify(set) !== JSON.stringify(job.set))
          throw Error("The design or job changed. Run the release checks again.");
        pre = {...checked, git, unsaved, overrides: []};
        const b = R().blocking(pre.checks, pre.overrides);
        say(b.length ? R().blockingMessage(b) : "Pre-flight passed. Ready to release.");
      } catch (e) { say(e.cancelled ? (releasing ? "Release cancelled." : "Checks cancelled.") : e.message, !e.cancelled); }
      finally { then(); }
    }
    // A check's state as a tone dot: passed, warnings, failed, overridden, not applicable.
    const TONE = {pass: "success", warn: "warning", fail: "danger", skip: null};
    // A list whose rows hold rows of their own, [{id, row, items}]: a row opens and closes by a press on it or its keys.
    const folded = new Map();
    function foldList(label, entries) {
      const tree = K.list(entries.flatMap(e => [e.row, ...e.items]), {label, role: "tree"}), all = [...tree.children], entry = new Map();
      const stop = row => { for (const r of all) r.tabIndex = r === row ? 0 : -1; };
      const fold = (e, open) => { folded.set(e.id, open); e.row.setAttribute("aria-expanded", String(open)); for (const r of e.items) r.hidden = !open; };
      for (const e of entries) {
        for (const r of [e.row, ...e.items]) entry.set(r, e);
        if (!e.items.length) continue;
        fold(e, e.row.getAttribute("aria-expanded") === "true");
        e.row.addEventListener("click", event => { if (!event.target.closest("button")) fold(e, e.items[0].hidden); });
      }
      stop(all[0]);
      tree.addEventListener("focusin", event => { if (entry.has(event.target)) stop(event.target); });
      tree.addEventListener("keydown", event => {
        const row = event.target, e = entry.get(row), key = event.key;
        if (!e || event.altKey || event.ctrlKey || event.metaKey) return;
        const shown = all.filter(r => !r.hidden), at = shown.indexOf(row), parent = row === e.row && e.items.length > 0, open = parent && !e.items[0].hidden;
        let to = null;
        if (key === "ArrowDown") to = shown[at + 1]; else if (key === "ArrowUp") to = shown[at - 1];
        else if (key === "Home") to = shown[0]; else if (key === "End") to = shown.at(-1);
        else if (key === "ArrowRight") { if (open) to = e.items[0]; else if (parent) fold(e, true); }
        else if (key === "ArrowLeft") { if (open) fold(e, false); else if (row !== e.row) to = e.row; }
        else if (parent && (key === "Enter" || key === " ")) fold(e, !open);
        else return;
        event.preventDefault(); to?.focus();
      });
      return tree;
    }
    function paintPreflight() {
      const wrap = el("div", null, "rel-pre");
      if (!pre) { wrap.append(K.empty({text: "Checks have not run yet.", actions: [button("Run checks", () => check())]})); return wrap; }
      // Each check is a row that holds what it found.
      const checks = foldList("Pre-flight checks", pre.checks.map(c => {
        const ov = c.overridable !== false && pre.overrides.find(o => o.check === c.id), overridden = ov && c.status === "fail";
        const acts = [];
        if (c.fix && c.status !== "pass" && c.status !== "skip") acts.push(button(c.fix.label || "Fix", () => fix(c, null), null, c.fix.label + " for " + c.label, {size: "sm"}));
        if (c.status === "fail" && c.overridable !== false) acts.push(ov ? button("Undo override", () => { pre.overrides = pre.overrides.filter(o => o.check !== c.id); paint(); }, null, null, {size: "sm"})
          : button("Override…", () => overrideBox(row, c), null, null, {size: "sm"}));
        const row = K.row({depth: 0, expanded: c.items.length ? folded.get(c.id) ?? (c.status === "fail" && c.items.length <= 6) : undefined, icon: K.dot(overridden ? "info" : TONE[c.status], {label: overridden ? "Overridden" : c.status}), title: c.label,
          detail: Waffle.units.told(c, "summary", projectNow().units) + (overridden ? " · Overridden: " + ov.reason : ""), actions: acts, reveal: false});
        row.classList.add("rel-check", "is-" + (overridden ? "override" : c.status));
        const items = c.items.slice(0, 30).map(it => {
          const text = Waffle.units.told(it, "text", projectNow().units);
          const show = it.target?.id || it.target?.doc ? [button("Show", () => fix(c, it), null, "Show " + text, {variant: "quiet", size: "sm"})] : [];
          return K.row({depth: 1, icon: K.dot(TONE[it.level || c.status]), title: text, actions: show});
        });
        if (c.items.length + c.more > 30) items.push(K.row({depth: 1, title: "and " + (c.items.length + c.more - 30) + " more"}));
        return {id: c.id, row, items};
      }));
      const notes = el("textarea", null, "ui-field", {rows: "3", "aria-label": "Release notes"});
      notes.value = memory.notes; notes.oninput = () => { memory.notes = notes.value; };
      const nl = el("label", null, "ui-prop-row");
      nl.append(el("span", "Release notes"), notes, el("span", "What changed in this release (goes into RELEASE.md and release.json)", "ui-prop-help"));
      wrap.append(checks, nl);
      if (released) wrap.append(resultPanel());
      return wrap;
    }
    function overrideBox(row, c) {
      if (row.nextElementSibling?.matches(".rel-override")) return;
      const why = el("input", null, "ui-field", {"aria-label": "Reason for overriding " + c.label, placeholder: "Reason (recorded in the release)", maxlength: "500"});
      why.value = reasons[c.id] || ""; // typed for this gate before the checks ran again: offered, never applied unseen
      const box = el("div", null, "rel-override");
      const ok = button("Override", () => { if (!why.value.trim()) { why.focus(); return; } reasons[c.id] = why.value.trim(); pre.overrides = [...pre.overrides.filter(o => o.check !== c.id), {check: c.id, reason: why.value.trim()}]; paint(); }, null, null, {size: "sm"});
      why.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); ok.click(); } };
      box.append(K.fieldWith(why, ok), button("Cancel", () => box.remove(), null, null, {variant: "quiet", size: "sm"}));
      row.after(box); why.focus();
    }
    function fix(c, item) {
      if (!active()) return;
      const t = item?.target;
      if (c.fix?.action === "save" && !t?.id) {
        globalThis.dispatchEvent?.(new CustomEvent("atrium-command", {detail: "save"}));
        let n = 0;
        const wait = () => { if (!active()) return; if (!host?.isDirty?.() || ++n > 60) { check(); return; } setTimeout(wait, 300); };
        setTimeout(wait, 300);
        return;
      }
      d.close(); teardown();
      if (t?.id && typeof ctx.select === "function") { try { ctx.select(t.id); return; } catch { /* fall through to the action */ } }
      const act = c.fix?.action;
      if (!act) return;
      const id = {history: "history-panel"}[act] || act;
      if (["save", "history-panel", "variants", "bom", "compile", "drc"].includes(id)) globalThis.dispatchEvent?.(new CustomEvent("atrium-command", {detail: id}));
    }

    // ------------------------------------------------------------ release
    async function doRelease() {
      if (busy || !current || !active()) return;
      releasing = true; press();
      let made = false, checked = null;
      try {
        if (!pre) await check(() => {});
        if (!pre || !active()) return;
        const b = R().blocking(pre.checks, pre.overrides);
        if (b.length) { tab = "preflight"; say(R().blockingMessage(b), true); return; }
        hold();
        const set = clone(current.set);
        checked = pre;
        const res = await follow(session.release(project, set, {preflight: checked, overrides: checked.overrides, notes: memory.notes, git: checked.git, unsaved: checked.unsaved,
          provenance: provenance(), archive: "packages"}));
        if (!active()) return;
        if (checked !== pre) throw Error("The design or job changed. Run the release checks again.");
        Waffle.editOrThrow(ctx, () => R().add(project, res.record), undefined, RELEASES);
        // The stored copy owns its snapshot, so evicting a record also releases its design.
        const record = R().list(project).find(r => r.id === res.record.id);
        if (!record) throw Error("The release record was not saved.");
        WaffleReleaseSession.copy(project).then(design => { if (design) memory.snapshots.set(record, design); }, () => {});   // silent: probe: Compare says that it has no design
        released = {...res, saved: []}; unfinished = false; made = true;
        tellReleased();
        tab = "preflight";
      } catch (e) {
        if (e.preflight && checked === pre) { // the checks ran again: the new ones show, with the reasons that still hold
          pre = {...checked, ...e.preflight, overrides: checked.overrides.filter(o => !e.others.includes(o.check))}; tab = "preflight";
        } else if (!e.cancelled) pre = null;
        say(e.cancelled ? "Release cancelled." : e.message, !e.cancelled);
      }
      finally { releasing = false; letGo(() => made ? showResult() : release.button); }
    }
    // The status line of the release made, which follows what was saved of it.
    function tellReleased() {
      const {name, ok, packages, saved} = released, left = packages.length - saved.length, one = packages.length === 1;
      say("Released " + name + (saved.length ? ". Saved " + saved.join(", ") + "." : ", not saved yet.") + (ok ? "" : " Some outputs failed (see Outputs).") +
        (!left ? "" : saved.length ? " " + plural(left, "package") + " not saved yet." : one ? " Save the package." : " Save the packages."), !ok);
    }
    // Brings the release made into view, below the checks, and gives the button that saves it.
    function showResult() {
      d.querySelector(".rel-result")?.scrollIntoView({block: "nearest"});
      return save.button;
    }
    const filesOf = pkg => released.files.filter(f => f.name === pkg.name + ".zip" || f.name.startsWith(pkg.name + "/"));
    const packageFile = pkg => { const files = filesOf(pkg); return files.length === 1 ? files[0].name : pkg.name + ".zip"; };
    const unsaved = () => released ? released.packages.filter(pkg => !released.saved.includes(packageFile(pkg))) : [];
    // The release made: one row per package, which holds its single files. The footer saves what is not saved yet.
    function resultPanel() {
      const singles = released.packages.some(pkg => filesOf(pkg).length > 1);
      const list = foldList("Packages", released.packages.map(pkg => {
        const files = filesOf(pkg), single = files.length === 1, id = "package:" + pkg.name;
        return {id, row: K.row({depth: 0, expanded: single ? undefined : !!folded.get(id), title: pkg.name, reveal: false,
          detail: plural(pkg.manifest.files.length + 1, "file") + (pkg.ok ? "" : " · some outputs failed"),
          actions: [button("Save…", () => saveFiles(files, pkg), null, "Save " + packageFile(pkg), {size: "sm"})]}),
        items: single ? [] : files.map(f => K.row({depth: 1, title: f.name.slice(pkg.name.length + 1),
          actions: [button("Save…", () => saveFiles([f]), null, "Save " + f.name, {variant: "quiet", size: "sm"})]}))};
      }));
      const box = K.section("Released: " + released.name, {note: singles ? "Open a package to save single files, for upload forms." : undefined}, list);
      box.setAttribute("aria-label", "Released packages"); box.classList.add("rel-result");
      return box;
    }
    // Resolves with true once the file is saved. A second press while it is being saved does nothing.
    const saving = new Set();
    async function saveFiles(files, pkg) {
      const of = released, file = files.length === 1 ? files[0] : null, item = file || pkg;
      if (!active() || saving.has(item)) return false;
      saving.add(item);
      try {
        const name = file ? (pkg ? file.name : file.name.split("/").pop()) : pkg.name + ".zip";
        const data = file ? file.data : released.archives.find(a => a.name === pkg.name).data;
        if (!await ctx.exportFile(name, data, {manufacturing:true}) || !active()) return false;
        ctx.info?.("Saved " + name);
        if (!pkg) { say("Saved " + name + "."); return true; }
        if (!of.saved.includes(name)) of.saved.push(name);
        if (of === released) {
          // With nothing left to save its button goes, and the keyboard to Close: one more Enter must not release again.
          const here = save.button === document.activeElement;
          tellReleased(); paintActions();
          if (here) (unsaved().length ? save : close).button.focus();
        }
        return true;
      } catch (e) { say(e.message, true); return false; }
      finally { saving.delete(item); }
    }
    async function savePackages() {
      const of = released;
      for (const pkg of unsaved()) if (of !== released || !await saveFiles(filesOf(pkg), pkg)) return;
    }

    // ------------------------------------------------------------ releases tab
    function paintReleases() {
      const wrap = el("div", null, "rel-history"), recs = R().list(project).slice().reverse();
      if (!recs.length) { wrap.append(K.empty({title: "No releases yet", text: "Releases you make are listed here with their files, checks and overrides, and you can compare any two."})); return wrap; }
      const t = el("table", null, "ui-table"), th = el("thead"), tb = el("tbody"), hr = el("tr");
      for (const h of ["A", "B", "Release", "Date", "Rev", "Job set", "Checks", "Files"]) hr.append(el("th", h, h === "Files" ? "is-number" : null, {scope: "col"}));
      th.append(hr);
      for (const r of recs) {
        const tr = el("tr", null, null, r.id === pickA || r.id === pickB ? {"aria-selected": "true"} : null);
        const target = r.panel || r.board;
        const label = target ? r.name + " · " + (project.documents.find(doc => doc.id === target)?.name || target) : r.name;
        const radio = (which) => { const i = el("input", null, "ui-radio", {type: "radio", name: "rel-" + which, "aria-label": "Compare " + (which === "a" ? "from" : "to") + " " + label}); i.checked = (which === "a" ? pickA : pickB) === r.id; i.onchange = () => { if (which === "a") pickA = r.id; else pickB = r.id; compareOut = null; paint(); }; const td = el("td"); td.append(i); return td; };
        const overrides = (r.overrides || []).length, fails = (r.gates || []).filter(g => g.status === "fail").length;
        const gates = el("td"); gates.append(badge(fails ? (overrides ? plural(overrides, "override") : plural(fails, "failure")) : "All passed", fails ? overrides ? "warning" : "danger" : "success"));
        if (overrides) gates.title = r.overrides.map(o => o.check + ": " + o.reason).join("\n");
        tr.append(radio("a"), radio("b"), el("td", label + (r.packages.length > 1 ? " (" + r.packages.length + " variants)" : "")), el("td", r.date.slice(0, 16).replace("T", " ")), el("td", r.revision), el("td", r.job), gates,
          el("td", String(r.packages.reduce((n, p) => n + p.files.length, 0)), "is-number"));
        tb.append(tr);
      }
      t.append(th, tb);
      const cmp = button("Compare A → B", compareNow, null, null, {size: "sm"}); cmp.disabled = !pickA || !pickB || pickA === pickB;
      const del = button("Remove record", async () => {
        const id = pickB || pickA, record = recs.find(r => r.id === id);
        if (!record) return;
        if (!await removeAfterConfirmation("Its files are not touched.",
          "Remove this release from the history?", "Remove", () => R().remove(project, id), RELEASES)) return;
        memory.snapshots.delete(record);
        if (pickA === id) pickA = null; if (pickB === id) pickB = null; compareOut = null; paint();
      }, null, "Remove the B release (or A) from the history", {size: "sm"});
      del.disabled = !pickA && !pickB;
      // Compare and Remove act on the picked rows, under the table.
      const foot = el("div", null, "ui-section-foot");
      foot.append(cmp, del, el("span", "Pick A and B, then compare.", "rel-hint"));
      wrap.append(t, foot);
      if (compareOut) wrap.append(compareView(compareOut));
      return wrap;
    }
    async function designOf(rec) {
      if (memory.snapshots.has(rec)) return memory.snapshots.get(rec);
      if (rec.designHash && rec.designHash === R().designHash(project)) return project;
      if (rec.git?.commit && !rec.git.dirty && typeof ctx.gitRevision === "function") {
        try { const item = await ctx.gitRevision(rec.git.commit); if (item && typeof item.text === "string") return JSON.parse(item.text); } catch { /* no design diff */ }
      }
      return null;
    }
    async function compareNow() {
      const recs = R().list(project), a = recs.find(r => r.id === pickA), b = recs.find(r => r.id === pickB);
      if (!a || !b) return;
      const unchanged = host && WaffleProjectSession.capture(host, {revision:true});
      const currentPair = () => active() && (!unchanged || unchanged()) && pickA === a.id && pickB === b.id;
      say("Comparing…");
      try {
        const [before, after] = await Promise.all([designOf(a), designOf(b)]);
        if (before && after && !globalThis.WaffleDiff && globalThis.WaffleLazy) { try { await WaffleLazy.need("WaffleDiff"); } catch { /* file-level only */ } }
        if (!currentPair()) return;
        compareOut = R().compare(a, b, {before, after});
        say("Compared " + a.name + " with " + b.name + ".");
      } catch (e) { if (!currentPair()) return; say(e.message, true); }
      paint();
    }
    function compareView(c) {
      const box = el("section", null, "rel-compare", {"aria-label": "Comparison"});
      box.append(el("h3", c.a.name + " → " + c.b.name));
      for (const n of c.notes) box.append(el("p", n, "rel-hint"));
      const stats = el("div", null, "rel-compare-stats");
      for (const [n, label, tone] of [[c.files.added.length, "files added", "ok"], [c.files.removed.length, "removed", "bad"], [c.files.changed.length, "changed", "warn"], [c.files.datesOnly.length, "only dates differ", "muted"], [c.files.same.length, "identical", "muted"]])
      { const s = el("div", null, "rp-stat is-" + tone); s.append(el("strong", String(n)), el("span", label)); stats.append(s); }
      box.append(stats);
      const list = (title, rows, fmt) => { if (!rows.length) return; const det = el("details", null, "rel-items"); det.open = rows.length <= 12; det.append(el("summary", title + " (" + rows.length + ")")); const ul = el("ul"); rows.slice(0, 200).forEach(r => ul.append(el("li", fmt(r)))); det.append(ul); box.append(det); };
      list("Changed files", c.files.changed, f => f.path + "  " + sizeText(f.before) + " → " + sizeText(f.after));
      list("Added files", c.files.added, f => f.path);
      list("Removed files", c.files.removed, f => f.path);
      if (c.bom.available) {
        box.append(el("h4", "Bill of materials"));
        if (!c.bom.incomplete && !c.bom.added.length && !c.bom.removed.length && !c.bom.changed.length) box.append(el("p", "No BOM changes.", "rel-hint"));
        const ref = r => r.variant ? r.variant + " · " + r.ref : r.ref;
        const part = r => ref(r) + " " + r.comment + (r.mpn ? " (" + r.mpn + ")" : "");
        list("Parts changed", c.bom.changed, r => ref(r) + ": " + r.fields.map(f => f + " " + (r.before[f] || "—") + " → " + (r.after[f] || "—")).join(", "));
        list("Parts added", c.bom.added, part);
        list("Parts removed", c.bom.removed, part);
      }
      if (c.design) {
        box.append(el("h4", "Design"));
        const s = c.design.summary || {};
        box.append(el("p", typeof s === "string" ? s : Object.entries(s.bySeverity || s.severity || {}).map(([k, v]) => v + " " + k).join(", ") || plural(c.design.changes.length, "change"), "rel-hint"));
        list("Design changes", c.design.changes, x => "[" + x.severity + "] " + x.text);
      }
      return box;
    }

    // ------------------------------------------------------------ paint
    // The footer: Refresh previews (and, while outputs are made, Cancel, which stops them) at the start; Run checks · Close ·
    // Release at the end. After a release, saving its packages is the main action until they are saved. Close is the dismiss in every view and cancels checks or a release that run. Releases has
    // only Close. The actions keep their objects, so an update keeps the buttons it keeps.
    const close = {label: "Close", role: "dismiss"};
    const again = {label: "Refresh previews", role: "utility", title: "Make every preview again", run: () => { refresh(); return false; }};
    const stop = {label: "Cancel", role: "utility", title: "Stop making outputs", run: () => { stopRun(); say("Cancelled."); paintActions(); return false; }};
    const checks = {label: "Run checks", run: () => { check(); return false; }};
    const release = {label: "Release", role: "primary", default: false, title: "Run pre-flight, then make the versioned release package", run: () => { doRelease(); return false; }};
    const save = {label: "Save package…", role: "primary", default: false, run: () => { savePackages(); return false; }};
    function paintActions() {
      if (!d) return;
      const left = busy ? 0 : unsaved().length;
      release.role = left ? "alternative" : "primary"; save.label = left > 1 ? "Save packages…" : "Save package…";
      const list = tab === "releases" ? [close] : [again, ...(run ? [stop] : []), checks, close, release, ...(left ? [save] : [])];
      d.update({actions: list});
      if (tab === "releases") return;
      let n = 1;
      try { n = R().targets(project, current?.set || {}).length; } catch { n = 1; }
      again.button.disabled = checks.button.disabled = busy;
      release.button.textContent = busy ? "Working…" : n > 1 ? "Release " + n + " packages" : "Release";
      release.button.disabled = busy || !current || !current.set.outputs.some(o => o.enabled);
      paintHead();
    }
    function paint() {
      paintHead(); paintBar();
      const pane = tab === "outputs" ? paintOutputs() : tab === "preflight" ? paintPreflight() : paintReleases();
      d.update({body: [pane]});
      paintActions();
    }
    // Keep unsaved edits in this draft. A saved job may have changed while closed.
    const remembered = memory.draft;
    if (options.job) {
      try { const set = J().resolve(project, options.job); current = jobDraft(set, set.preset); } catch { /* fall back to the remembered job */ }
    }
    if (!current) {
      const saved = remembered && !remembered.preset && J().find(project, remembered.original);
      if (remembered?.preset || saved && remembered.dirty) current = remembered;
      else {
        const set = saved || J().list(project)[0];
        current = set ? jobDraft(J().normalise(set)) : jobDraft(J().presets()[0], true);
      }
    }
    selectedId = firstInGroupOrder(current.set.outputs)?.id || null;
    // One frame and one size for the three tabs and for the result of a release (workspace, banded).
    const name = project?.name;
    d = globalThis.WaffleShell.dialog({title: "Release" + (name ? " · " + name : ""), size: "workspace", className: "rel-dialog", labelWidth: 120,
      headActions: [jobs, tagBadge, jobName, duplicate, del, saveJob], toolbar,
      tabs: {items: [["outputs", "Outputs"], ["preflight", "Pre-flight"], ["releases", "Releases"]], value: tab,
        onChange: id => { tab = id; paint(); if (id === "preflight" && !pre) check(); }},
      body: [], actions: [close], onClose: teardown, initialFocus: jobs});
    d.waffleTeardown = teardown;
    // Undo and the first save (which reopens the design from its folder) can put another object in the place of the
    // checked one.
    unsubscribe = host?.on?.("replace", () => {
      if (active()) { if (run && !busy) schedule(); return paintActions(); }
      d.close(); teardown();
    });
    paint();
    if (tab === "preflight") check(); else refresh();
    return d;
  }
  return Object.freeze({open});
})();
