"use strict";
// Board revisions in the editor (Project › Revisions…, the status-bar chip, the read-only banner).
// The model lives in revisions.js (WaffleRevisions); this module is the UI and loads with it.
//
//   open(ctx, {view})   the Board revisions dialog: the working revision (label, notes, Release, New draft,
//                       New revision from…), the revisions (parked drafts: open, compare, release, delete;
//                       frozen ones: compare, start from, obsolete) and the release flow (checks -> outputs ->
//                       freeze; a point Undo does not cross)
//   compareWith(ctx)    Compare with a revision…: picks a revision, opens the visual diff (diff-view.js)
//   newFrom(ctx)        Start a new revision… (an open draft is parked)  ·  release(ctx)  Release revision…
//   switchDraft(ctx, ref) / deleteDraft(ctx, ref)   open or delete a parked draft
// A live collaboration session shares the design with its one open draft, not the board revisions: every change of a
// revision is refused in it (alone, below), except the open draft's notes.
//   blocked()           called by WaffleRevisions.guard when an edit hits a released revision
// No hover pop-ups: everything is a click, a key or a visible line of text (its dialogs opt out of cut-text tooltips).
globalThis.WaffleRevisionsUI = (() => {
  const G = globalThis, RV = () => G.WaffleRevisions;
  const T = G.WaffleI18n.define({
    "revisions.frozen_copy_lost": "Rev {letter} is marked {status}, but its frozen copy was not saved: Waffle 0.8.0 to 0.8.6 did not keep it. Start a new revision to continue editing.",
    "revisions.load_failed": "The frozen revisions could not be read: {message}",
    "revisions.unavailable": "Rev {letter} is unavailable: {reason}",
    "revisions.unavailable_row": "Unavailable",
    "revisions.live": "Leave the live session to change board revisions: they are not shared in a session, so the others would not have the change.",
    "revisions.new_draft": "New draft",
    "revisions.new_draft_title": "Park Rev {letter} with its edits and start a new draft from the working design",
    "revisions.table": "Revisions",
    "revisions.label": "Label",
    "revisions.open": "Open",
    "revisions.open_title": "Open Rev {letter}: Rev {open} is parked with its edits",
    "revisions.open_only_title": "Open Rev {letter}",
    "revisions.compare_title": "Compare Rev {letter} with another revision or the open draft",
    "revisions.compare_prompt": "Compare Rev {letter} with",
    "revisions.release": "Release…",
    "revisions.release_title": "Open Rev {letter} and release it",
    "revisions.delete": "Delete",
    "revisions.delete_title": "Delete the draft Rev {letter}",
    "revisions.delete_confirm": "Delete the draft Rev {letter} and its edits?",
    "revisions.delete_heading": "Delete draft",
    "revisions.deleted": "Rev {letter} is deleted. Undo brings it back.",
    "revisions.opened": "Rev {letter} is open. Rev {parked} is parked with its edits.",
    "revisions.opened_only": "Rev {letter} is open.",
    "revisions.started": "Rev {letter} is a new draft{from}. Rev {parked} is parked with its edits.",
    "revisions.parked_count": "{count} parked",
    "revisions.label_saved": "The draft is Rev {letter} now.",
    "revisions.release_final": "Releasing Rev {letter} cannot be undone. Undo stops at the release: the edits before it can no longer be undone, and Redo and the other branches of the history are cleared. Mark it obsolete to retire it.",
    "revisions.edit_refused": "This window can't change the design now (it is read-only, locked by a collaborator or mirrors another window). Nothing changed.",
    "revisions.seal_warning": "Applying this releases Rev {letter}, which cannot be undone. Undo stops at the release: the edits before it can no longer be undone, and Redo and the other branches of the history are cleared.",
    "revisions.checks_stale": "The design changed after the checks ran. Run the checks again before releasing.",
    "revisions.busy": "The design kept changing while the open draft was being parked. Nothing changed; try again.",
    "revisions.notes_of": "Notes of Rev {letter}",
    "revisions.review_first": "Review the changed files first: another window saved documents this window has edits to.",
    "revisions.release_refused": "Rev {letter} was not released: this window can't change the design now (it is read-only, locked by a collaborator or mirrors another window). Nothing changed."
  });
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + w + (n === 1 ? "" : "s");
  const size = n => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB";
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs, {omitNull:true}); }
  // A revision or check status is a library badge; obsolete and skipped stay neutral.
  const STATUS_TONES = {draft: "info", released: "success", pass: "success", fail: "danger", warn: "warning"};
  const statusBadge = (text, status) => G.WaffleUI.badge(text, STATUS_TONES[status]);
  function btn(text, fn, cls, label) {
    const b = el("button", text, cls); b.type = "button";
    b.classList.add("ui-button"); b.dataset.size = "lg";
    if (cls === "primary" || cls === "revision-banner-primary") b.dataset.variant = "primary";
    b.onclick = fn;
    if (label) b.setAttribute("aria-label", label);
    return b;
  }
  let host = null, chip = null, banner = null, chipSig = "";
  // What starting a revision or editing its notes changes, for the undo journal: the working revision record.
  const REVISION = [{fields: ["revision"]}];

  function ctxOf(ctx) {
    const live = () => ctx?.currentProject?.() || host?.project?.() || ctx?.project;
    // The dialog can span several edits. Each asynchronous action also binds the authored revision.
    const current = G.WaffleProjectSession.capture(host, {draft: false, object: false});
    const guard = () => {
      const mark = G.WaffleProjectSession.mark(host);
      return Object.assign(() => {
        if (!current() || !mark.current()) throw Error("The design changed. Reopen Board revisions and try again.");
      }, {own: mark.own});
    };
    const info = m => (ctx?.info || host?.info)?.(m);
    // One undo step, allowed through the read-only gate (these are the revision operations).
    // touched: what fn changes, for the undo journal (the project fields the operation writes). Null: it was refused.
    // shared: the change is one of the design, which a live session carries. A command that first asks or reads calls
    // alone() before that, so its refusal comes at once.
    const alone = () => { if (G.WaffleCollabLive?.active?.()) throw Error(T("revisions.live")); };
    const edit = (fn, label, touched, shared) => {
      if (!current()) return;
      if (!shared) alone();
      let out;
      G.WaffleRevisionRecord.allow(() => { const run = () => { out = fn(live()); }; if ((host?.edit ? host.edit(run, label, touched) : typeof ctx?.edit === "function" ? ctx.edit(run, undefined, touched) : run()) === false) out = null; }, live());
      sync(true);
      return out;
    };
    // A draft is parked, opened or started from the whole design: a folder project first reads every document and
    // definition, and the frozen revisions' chunks.
    const whole = async () => {
      alone();
      const check = guard();
      await host.requireProjectClosure?.({purpose: "release"});
      check();
      await host.requireRevisions?.();
      check();
    };
    return {live, info, alone, edit, current, guard, whole, exportFile: ctx?.exportFile || host?.exportFile};
  }
  // What a whole-design change touches: every document, the library and the project's fields.
  const DESIGN = () => host?.touchedAll;

  // ------------------------------------------------------------ status bar chip + banner
  // The open Board revisions dialog's paint, so that a change from outside (another window's draft followed, a
  // reload) shows in it at once.
  let repaintDialog = null;
  function sync(force) {
    if (!hasDOM() || !host) return;
    if (force) repaintDialog?.();
    const p = host.project?.(), R = RV();
    if (!p || !R) return;
    const w = R.working(p), sig = w ? w.letter + "|" + w.status + "|" + R.list(p).length : "-";
    if (!force && sig === chipSig) return;
    chipSig = sig;
    installChip();
    if (chip) {
      chip.hidden = !w;
      if (w) {
        chip.textContent = "Rev " + w.letter + " · " + R.statusLabel(w.status);
        chip.dataset.status = w.status;
        chip.setAttribute("aria-label", "Board revision " + w.letter + ", " + R.statusLabel(w.status) + ". Open board revisions.");
      }
    }
    paintBanner(p);
  }
  function installChip() {
    if (chip?.isConnected) return;
    const bar = document.querySelector("footer.statusbar");
    if (!bar) return;
    chip = bar.querySelector(".revision-chip") || el("button", "", "revision-chip status-action", {type:"button", "data-sb-item":"revision"});
    if (!chip.isConnected) {
      chip.onclick = () => host.act("revisions");
      const anchor = bar.querySelector(".variant-switch") || bar.querySelector(".hv-status") || bar.querySelector(".status-sep-project") || bar.querySelector("#doc-kind");
      if (anchor) anchor.after(chip); else bar.append(chip);
    }
  }
  function paintBanner(p) {
    const R = RV(), w = R.working(p);
    if (!G.WaffleRevisionRecord.locked(p)) { banner?.remove(); banner = null; return; }
    if (!banner) {
      // A floating library notice over the canvas (shell/ui/components.css): dot, text, actions.
      banner = el("div", null, "ui-notice revision-banner", {role: "status", "data-floating": "", "data-tone": "success"});
      document.body.append(banner);
    }
    const text = el("div", null, "ui-notice-text"), actions = el("div", null, "ui-notice-actions");
    text.append(el("span", "Rev " + w.letter, "ui-notice-title"), " " + R.statusLabel(w.status) + " · read-only. Edits start in a new revision.");
    // (A detached window has no revisions of its own to start from: the main window asks.)
    const fromHere = () => G.WaffleProjectWindowClient?.isMirror?.() ? host.act("revision-new") : newFrom({}, null);
    actions.append(btn("New revision from " + w.letter, fromHere, "revision-banner-primary"), btn("Revisions…", () => host.act("revisions"), "revision-banner-more"));
    for (const b of actions.children) delete /** @type {HTMLElement} */ (b).dataset.size; // the notice sizes its actions
    banner.replaceChildren(el("span", null, "ui-dot", {"aria-hidden": "true", "data-tone": "success"}), text, actions);
  }
  function blocked() {
    sync(true);
    if (banner && hasDOM()) { banner.classList.remove("is-cue"); void banner.offsetWidth; banner.classList.add("is-cue"); }
  }

  // ------------------------------------------------------------ dialog
  async function open(ctx = {}, options = {}) {
    if (!hasDOM()) throw Error("Board revisions need a window.");
    const c = ctxOf(ctx), K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    if (c.current()) return build(K, ctx, options, c);
  }
  // One frame for every view: the overview (the working revision and the frozen revisions) and the release flow.
  function build(K, ctx, options, c) {
    document.querySelectorAll("dialog.revisions-dialog").forEach(d => d.close());
    const R = RV();
    // focusAfter: the revision whose row takes the focus at the next paint (after Open or Delete).
    let view = options.view || "overview", shown = view, focusRow = 0, focusAfter = null, message = "", bad = false, stats = "";
    // The checks and the release run in one worker (release-session.js), opened with the first of them. running: the
    // status line of the one that runs, over which its progress and Cancel show (K.jobProgress).
    let session = null, running = null, releasing = false, give = null;
    // The footer status: the last message, else how much the frozen revisions take.
    const line = () => running || (message ? K.statusLine(message, {tone: bad ? "danger" : null}) : stats || null);
    const report = (m, error) => { message = m || ""; bad = !!error; d.update({status: line()}); };
    const transition = {...ctx, info: m => { c.info(m); report(m); }};
    const run = (fn, label, done, touched, shared) => { try { const r = c.edit(fn, label, touched, shared); if (r === null) throw Error(T("revisions.edit_refused")); report(done ? done(r) : ""); } catch (e) { report(e.message, true); } paint(); };
    const d = G.WaffleShell.dialog({scope: "app", title: "Board revisions", size: "large", frame: "banded", labelWidth: 120, className: "revisions-dialog",
      onClose() { session?.close(); if (releasing) G.WaffleToast.show("Release cancelled"); }});
    // The keyboard on the button that started the job goes to Cancel, and then to its successor in the footer: Save, once there are outputs.
    async function follow(job) {
      const from = d.contains(document.activeElement) ? document.activeElement : null;
      running = K.statusLine(""); d.update({status: line()});
      const back = K.jobProgress(running, job, session.words, from);
      try { return await job.done; } finally { running = null; give = () => back(d.querySelector(".ui-split-foot-end " + (rel.files ? ".is-primary" : ".ui-button:not(:disabled)"))); }
    }
    const letGo = () => { rel.busy = false; releasing = false; if (d.open) { paint(); give?.(); } give = null; };
    d.dataset.noCutTooltip = "";
    // Escape in the release flow goes back to the overview.
    d.addEventListener("keydown", e => {
      if (e.key === "Escape" && view === "release" && !rel.busy && !e.defaultPrevented) { e.preventDefault(); view = "overview"; paint(); }
    }, true);

    function paint() {
      if (!c.current()) return d.close();
      const p = c.live(), w = R.working(p), revs = R.list(p), st = R.storeStats(p);
      if (shown !== view) { shown = view; message = ""; } // a message belongs to its view
      const parked = revs.filter(r => r.status === "draft").length, frozenCount = revs.length - parked;
      const meta = w ? "Working: Rev " + w.letter + " · " + R.statusLabel(w.status) + (R.fromLabel(p, w) ? " · from " + R.fromLabel(p, w) : "") + " · " + plural(frozenCount, "frozen revision") +
        (parked ? " · " + T("revisions.parked_count", {count: parked}) : "") : "Revision tracking is off for this project";
      stats = view === "overview" && revs.length ? plural(revs.length, "revision") + " stored in " + size(st.bytes) + ": each revision keeps only the parts of the design that changed." : "";
      const [body, actions] = view === "release" ? releaseView(p) : w ? overview(p, w, revs) : start(p);
      // A repaint replaces the fields. The one with the focus keeps it: the next Enter must not press a button.
      const active = document.activeElement, name = d.contains(active) && active.matches(".ui-field") && active.getAttribute("aria-label");
      d.update({body, actions, meta, status: line()});
      if (name) [...d.querySelectorAll(".ui-field")].find(field => field.getAttribute("aria-label") === name)?.focus({preventScroll: true});
    }
    const frozen = (...content) => K.section(T("revisions.table"), {}, ...content);

    // No revisions yet: what a revision is, the first letter and Start Rev A.
    function start(p) {
      const letter = K.field({value: R.nextLetter(p), label: "First revision", short: true});
      letter.maxLength = 8;
      // As on main, Enter in a field of this dialog presses nothing: every action here writes or runs the checks.
      const go = {label: "Start Rev " + R.nextLetter(p), role: "primary", default: false, run() {
        try { checkEditors(); } catch (e) { report(e.message, true); return false; }
        run(q => R.start(q, {letter: letter.value}), "Start revision " + letter.value, r => "Rev " + r.letter + " started as a draft.", REVISION);
        return false;
      }};
      letter.oninput = () => { go.button.textContent = "Start Rev " + (letter.value.trim().toUpperCase() || "?"); };
      return [[K.el("p", null, "A revision is a named, frozen copy of the board (A, B, C…). Start Rev A, edit as usual, then Release: Waffle runs the DRC and ERC, " +
        "writes the outputs to " + R.outputsFolder(p, "A") + "/ and freezes the design. Released revisions are read-only; Start a new revision… starts the next one."),
        K.propRow("First revision", letter), frozen(K.empty({text: "No revisions yet"}))],
        [{label: "Cancel", role: "dismiss"}, go]];
    }

    function overview(p, w, revs) {
      // The working revision, its actions on its heading row.
      const quiet = (label, fn, title) => K.button(label, {variant: "quiet", size: "sm", run: fn, title});
      const acts = w.status === "draft" ? [quiet("Release Rev " + w.letter + "…", () => { view = "release"; paint(); }),
        quiet(T("revisions.new_draft"), () => c.current() && newFrom(transition, null).then(paint), T("revisions.new_draft_title", {letter: w.letter}))]
        : [quiet("New revision from " + w.letter, () => c.current() && newFrom(transition, null).then(paint))];
      // A working revision saved as released without its frozen copy (by 0.8.0 to 0.8.6): what happened and the way out.
      const lost = w.status !== "draft" && !w.legacy && !R.workingCopies(p, w).length;
      if (revs.length) acts.push(quiet("Compare with a revision…", () => c.current() && compareWith(ctx)));
      const notes = K.el("textarea", "ui-field");
      notes.rows = 3;
      notes.setAttribute("aria-label", "Revision notes");
      notes.placeholder = "What changed in this revision (shown in the release and in =RevisionNotes)";
      notes.value = w.notes || "";
      if (w.status === "draft") notes.onchange = () => run(q => R.setNotes(q, notes.value), "Edit revision notes", () => "Notes saved.", REVISION, true);
      else notes.readOnly = true;
      const started = [w.date, R.fromLabel(p, w) ? "from " + R.fromLabel(p, w) : ""].filter(Boolean).join(" · "), status = K.el("span", "ui-prop-value");
      status.append(chipOf(w.status));
      // A draft's label can change until it is released.
      const label = R.isDraft(w) ? K.field({value: w.letter, label: T("revisions.label"), short: true}) : null;
      if (label) {
        label.maxLength = 8;
        // Enter commits the field only (the dialog's default button is Close); the status chip follows the edit.
        const commit = () => {
          if (label.value.trim().toUpperCase() === w.letter) return;
          run(q => R.relabel(q, null, label.value), "Relabel revision", r => T("revisions.label_saved", {letter: r.letter}), REVISION);
          sync(true);
        };
        label.onchange = commit;
        label.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); commit(); } };
      }
      const working = K.section("Rev " + w.letter, {actions: acts, note: w.status === "draft" ? null : "Rev " + w.letter + " is " + R.statusLabel(w.status).toLowerCase() + " and read-only."},
        ...label ? [K.propRow(T("revisions.label"), label)] : [], K.propRow("Status", status), ...started ? [K.propRow("Started", started, {clip: true})] : [], K.propRow("Notes", notes));
      const away = R.unavailable(p).map(x => K.notice({tone: "warning", text: T("revisions.unavailable", {letter: x.letter ?? "?", reason: x.reason})}));
      return [[...lost ? [K.notice({tone: "warning", text: T("revisions.frozen_copy_lost", {letter: w.letter, status: R.statusLabel(w.status).toLowerCase()})})] : [], ...away,
        working, frozen(...revs.length ? table(revs, w) : [K.empty({text: "Nothing frozen yet. Release Rev " + w.letter + " to freeze it; it then appears here, read-only, with its checks and outputs."})])],
        [{label: "Close", role: "dismiss"}]];
    }
    function table(revs, w, p = c.live()) {
      const t = K.el("table", "ui-table"), head = K.el("tr"), tb = K.el("tbody");
      t.dataset.flush = "";
      t.setAttribute("role", "grid"); t.setAttribute("aria-label", T("revisions.table"));
      for (const h of ["Rev", "Status", "Date", "Notes", "Checks", "Stored", ""]) {
        const th = K.el("th", h === "Stored" ? "is-number" : null, h);
        th.scope = "col";
        head.append(th);
      }
      const thead = K.el("thead");
      thead.append(head);
      const ordered = revs.slice().reverse(), landing = ordered.findIndex(r => r.id === focusAfter);
      if (landing >= 0) focusRow = landing;
      ordered.forEach((r, i) => {
        const tr = K.el("tr");
        tr.tabIndex = i === focusRow ? 0 : -1;
        tr.setAttribute("aria-selected", String(i === focusRow));
        tr.setAttribute("aria-rowindex", String(i + 1));
        const fails = (r.checks || []).filter(x => x.status === "fail").length, over = (r.overrides || []).length;
        const checks = !r.checks?.length ? "—" : fails ? (over ? plural(over, "override") : plural(fails, "failure")) : "Passed";
        const action = (label, fn, title) => { const b = K.button(label, {size: "sm", run: () => c.current() && fn(), title}); b.setAttribute("aria-label", title); return b; };
        const cmp = action("Compare", () => compareFrom(ctx, r), T("revisions.compare_title", {letter: r.letter}));
        const cell = (content, cls) => { const td = K.el("td", cls); td.append(content); return td; };
        const tools = K.el("span", "ui-row-actions");
        tools.dataset.reveal = "";
        // A revision whose frozen copy cannot be read keeps only what needs no copy: Delete on a draft, a status on a release.
        const gone = R.unavailable(p).some(x => x.id === r.id);
        if (r.status === "draft") {
          // A parked draft: open it (the open draft is parked), compare it, release it (it opens first), delete it.
          // (Opening parks the open draft only when the working revision is a draft.)
          const open = action(T("revisions.open"), () => switchDraft(transition, r).then(x => { if (x) focusAfter = R.isDraft(w) ? w.id : ordered[i + 1]?.id ?? ordered[i - 1]?.id; paint(); }),
            R.isDraft(w) ? T("revisions.open_title", {letter: r.letter, open: w.letter}) : T("revisions.open_only_title", {letter: r.letter}));
          const rel = action(T("revisions.release"), () => switchDraft(transition, r).then(x => { if (x) view = "release"; paint(); }), T("revisions.release_title", {letter: r.letter}));
          // After a delete, focus goes to the row that took its place (or the one before it).
          const del = action(T("revisions.delete"), () => deleteDraft(ctx, r).then(x => { if (x) focusAfter = ordered[i + 1]?.id ?? ordered[i - 1]?.id ?? null; paint(); }),
            T("revisions.delete_title", {letter: r.letter}));
          tools.append(...gone ? [] : [open, cmp, rel], del);
        } else {
          const from = action("Start from", () => newFrom(transition, r).then(paint), "Start the next revision from Rev " + r.letter);
          const flip = action(r.status === "obsolete" ? "Reinstate" : "Obsolete", () => run(q => R.setStatus(q, r, r.status === "obsolete" ? "released" : "obsolete"),
            "Mark revision " + r.letter + " " + (r.status === "obsolete" ? "released" : "obsolete"), x => "Rev " + x.letter + " is " + R.statusLabel(x.status).toLowerCase() + ".", [{fields: ["revision", "revisions"]}]),
            r.status === "obsolete" ? "Mark Rev " + r.letter + " released again" : "Mark Rev " + r.letter + " obsolete");
          tools.append(...gone ? [] : [cmp, from], flip);
        }
        // The notes take the rest of the row and end in an ellipsis; the cell's title holds the whole note.
        const note = cell(r.notes || "—", "revisions-notes");
        if (r.notes) note.title = r.notes;
        tr.append(cell(r.letter), cell(chipOf(r.status)), cell(r.date || ""), note, cell(checks),
          cell(gone ? T("revisions.unavailable_row") : r.stored ? "+" + size(r.stored.bytes) : "—", "is-number"), cell(tools));
        if (fails && !over) tr.children[4].dataset.state = "error";
        // The selected row's notes in full below the table (a cut note's whole text, for the keyboard and touch too).
        tr.onfocus = () => { focusRow = i; showNotes(r); };
        tr.onkeydown = e => {
          const rows = [...tb.rows];
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const n = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
            for (const x of rows) { x.tabIndex = -1; x.setAttribute("aria-selected", "false"); }
            n.tabIndex = 0; n.setAttribute("aria-selected", "true"); n.focus();
          } else if (e.key === "Enter" && e.target === tr) { e.preventDefault(); cmp.click(); }
        };
        tb.append(tr);
      });
      t.append(thead, tb);
      if (landing >= 0) { focusAfter = null; queueMicrotask(() => tb.rows[landing]?.focus()); }
      const notesRow = K.el("div", "revisions-row-notes");
      function showNotes(r) { notesRow.replaceChildren(...r?.notes ? [K.propRow(T("revisions.notes_of", {letter: r.letter}), r.notes)] : []); }
      showNotes(ordered[focusRow]);
      return [t, notesRow];
    }
    const chipOf = s => statusBadge(R.statusLabel(s), s);

    // ---------------------------------------------------------- release flow
    // Each preflight owns its override reasons. Discarding its results also discards the approvals.
    const rel = {job: null, variants: "active", outputs: true, review: null, busy: false, files: null, folder: "", draft: null};
    const draftKey = w => w ? w.id || "legacy:" + w.letter : null;
    const releaseLetter = p => { const w = R.working(p); return w && !w.legacy ? w.letter : R.nextLetter(p); };
    const stampNow = () => G.WaffleProjectSession.authoredRevision(host);
    function releaseFor(p) {
      const key = draftKey(R.working(p));
      if (rel.busy) return;
      if (rel.draft !== key) Object.assign(rel, {review: null, files: null, folder: "", draft: key});
      else if (rel.review && !rel.files && rel.review.stamp !== stampNow()) rel.review = null;
    }
    function releaseView(p) {
      releaseFor(p);
      const letter = releaseLetter(p);
      const J = G.WaffleOutputJobs;
      const names = J ? [...J.list(p).map(x => x.name), ...J.presets().map(x => x.name)] : ["Generic fab + assembly"];
      rel.job = rel.job && names.includes(rel.job) ? rel.job : names.includes("Generic fab + assembly") && !J?.list(p).length ? "Generic fab + assembly" : names[0];
      const job = K.select([...new Set(names)].map(n => [n, n]), {value: rel.job, label: "Output job set", disabled: rel.busy, onChange: v => { rel.job = v; rel.review = null; paint(); }});
      const vs = K.select([["active", "Active variant"], ["base", "Base design"], ["all", "Every variant (one package each)"]],
        {value: rel.variants, label: "Variants", disabled: rel.busy, onChange: v => { rel.variants = v; rel.review = null; paint(); }});
      const outs = K.checkbox("Generate outputs into " + R.outputsFolder(p, letter) + "/", {checked: rel.outputs, disabled: rel.busy, onChange: on => { rel.outputs = on; }});
      outs.querySelector("input").id = "rev-outputs";
      const body = [K.el("p", null, "Releasing runs the checks of the job set, makes its outputs in " + R.outputsFolder(p, letter) + "/ and freezes Rev " + letter +
        ". After that the design is read-only; New revision from " + letter + " starts the next revision."),
        // Release is a point Undo does not cross (editor.js sealHistory): said before the button, not after.
        K.notice({tone: "warning", text: T("revisions.release_final", {letter})}),
        K.section("Release Rev " + letter, {quiet: true}, K.propRow("Job set", job), K.propRow("Variants", vs), K.propRow("", outs)),
        K.section("Checks", {}, rel.review ? checksTable(rel.review) : K.empty({text: "Not run yet."}))];
      const back = {label: "Back", role: "utility", disabled: rel.busy, run: () => { view = "overview"; paint(); return false; }};
      const checks = {label: rel.review ? "Run checks again" : "Run checks", role: rel.review ? "alternative" : "primary", default: false, disabled: rel.busy, run: () => { runChecks(); return false; }};
      // Release freezes the design and writes the outputs: never from Enter in the reason field.
      const go = {label: "Release Rev " + letter, role: rel.review && !rel.files ? "primary" : "alternative", default: false, disabled: rel.busy || !rel.review, run: () => { doRelease(letter); return false; }};
      const actions = [back, checks, go, {label: rel.files ? "Close" : "Cancel", role: "dismiss"}];
      if (rel.files) actions.push({label: "Save outputs (.zip)", role: "primary", default: false, run: () => { saveOutputs(); return false; }});
      return [body, actions];
    }
    // Each check with its result; a failed one asks for the reason to release anyway.
    function checksTable({checks, overrides}) {
      const t = K.el("table", "ui-table"), tb = K.el("tbody");
      t.dataset.flush = "";
      t.setAttribute("aria-label", "Checks");
      for (const ck of checks) {
        const tr = K.el("tr"), state = K.el("td"), label = K.el("td", null, ck.label), sum = K.el("td", null, ck.summary);
        state.append(statusBadge(ck.status === "pass" ? "Passed" : ck.status === "fail" ? "Failed" : ck.status === "warn" ? "Warning" : "Skipped", ck.status));
        tr.append(state, label, sum);
        tb.append(tr);
        if (ck.status !== "fail" || ck.overridable === false) continue;
        const why = K.field({disabled: rel.busy, value: overrides[ck.id] || "", label: "Reason to release despite " + ck.label, placeholder: "Reason to release anyway (recorded)"});
        why.oninput = () => { overrides[ck.id] = why.value; };
        const reason = K.el("tr"), cell = K.el("td");
        cell.colSpan = 3;
        cell.append(why);
        reason.append(cell);
        tb.append(reason);
      }
      t.append(tb);
      return t;
    }
    // The Release page's model (release.js, release-session.js), and
    // every document and definition of a folder project, which loads them on demand: a release checks and freezes the
    // whole design, never the part a window has read so far.
    async function modules(check) {
      await G.WaffleLazy.need("WaffleReleaseUI");
      check();
      await host?.requireProjectClosure?.({purpose: "release"});
      session ||= G.WaffleReleaseSession.open();
      return G.WaffleRelease;
    }
    async function runChecks() {
      rel.review = null; rel.busy = true; report(); paint();
      try {
        await host?.settle?.(); // what is laid is checked and released too
        const unchanged = c.guard(), {job, variants, draft} = rel;
        const settings = () => {
          if (!d.open || job !== rel.job || variants !== rel.variants) throw Error("The release settings changed. Run the checks again.");
          if (draft !== draftKey(R.working(c.live()))) throw Error(T("revisions.checks_stale"));
        };
        const check = () => { settings(); unchanged(); };
        const Release = await modules(check);
        check();
        // The design is checked as it will be released, with the revision record its texts can show.
        const p = c.live(), preflight = await follow(session.check(released(p, releaseLetter(p), new Date()), job, {variants, git: {available: false}}));
        check();
        const checks = preflight.checks.filter(x => x.id !== "git");
        rel.review = {preflight, checks, settings, unchanged, stamp: stampNow(), overrides: {}};
        const blocking = Release.blocking(checks);
        report(blocking.length ? Release.blockingMessage(blocking) : "All checks passed.", !!blocking.length);
      } catch (e) { report(e.cancelled ? "Checks cancelled." : e.message, !e.cancelled); }
      letGo();
    }
    // The open design with its revision record as the release freezes it.
    function released(p, letter, date) {
      const w = R.working(p) || {letter, status: "draft"};
      return {...p, revision: {...(w.legacy ? {letter: w.letter} : w), letter, status: "released", date: date.toISOString().slice(0, 10)}};
    }
    async function doRelease(letter) {
      const {review, job, variants, outputs} = rel;
      if (rel.busy || !review) return;
      const overrides = Object.entries(review.overrides).filter(([, r]) => r && r.trim().length >= 3).map(([check, reason]) => ({check, reason: reason.trim()}));
      if (rel.draft !== draftKey(R.working(c.live())) || review.stamp !== stampNow()) {
        report(T("revisions.checks_stale"), true); paint(); return;
      }
      rel.busy = releasing = true; report(); paint();
      const {checks, preflight, settings, unchanged} = review;
      const check = () => {
        settings();
        unchanged();
        checkEditors();
        if (reviewPending()) throw Error(T("revisions.review_first"));
        c.alone();
      };
      try {
        check();
        const Release = await modules(check);
        check();
        const blocking = Release.blocking(checks, overrides);
        if (blocking.length) throw Error(Release.blockingMessage(blocking));
        const p = c.live(), date = new Date(), folder = R.outputsFolder(p, letter);
        // Freezing adds to the frozen revisions' chunks, which a folder project reads on demand, and writes the design's
        // native files, reusing the saved bytes of unchanged documents.
        const files = async () => { await host?.requireRevisions?.(); check(); const kept = await snapshotReady(p, check); check(); return kept; };
        const res = await follow(session.release(released(p, letter, date), job, {preflight, recheck: true, landing: unchanged.own, date, revision: letter, variants, overrides, notes: R.working(p)?.notes || "", git: {available: false},
          outputs, archive: {folder}, freeze: {project: p, options: {date, letter, checks, overrides, outputs: outputs ? folder + "/" : undefined}, files}}));
        check();
        const entry = c.edit(q => {
          const e = R.applyFreeze(q, res.frozen);
          if (res.record) Release.add(q, res.record);
          return e;
        }, "Release revision " + letter, [{fields: ["revision", "revisions", "releases"]}]);
        // The editor refuses an edit it cannot make (a read-only document, a collaboration lock, a mirrored window).
        if (!entry || !R.find(c.live(), entry)) throw Error(T("revisions.release_refused", {letter}));
        // (The editor seals Undo at the release, as at any edit that adds a released revision: editor.js sealHistory.)
        rel.draft = draftKey(R.working(c.live()));
        rel.files = res.archives?.[0].data ?? null;
        rel.folder = folder;
        const failed = outputs && !res.ok;
        report("Released Rev " + letter + (failed ? " (some outputs failed: see the Release page)" : "") + ", not saved yet. " + (outputs ? "Save the outputs." : "No outputs were made."), failed);
      } catch (e) {
        // The checks ran again: the new ones show, with the reasons that still hold.
        if (e.preflight) rel.review = {...review, preflight: e.preflight, checks: e.preflight.checks.filter(x => x.id !== "git"), stamp: stampNow(),
          overrides: Object.fromEntries(Object.entries(review.overrides).filter(([id]) => !e.others.includes(id)))};
        report(e.cancelled ? "Release cancelled." : e.message, !e.cancelled);
      }
      letGo();
    }
    async function saveOutputs() {
      try {
        const name = rel.folder.replace("/", "-") + ".zip";
        if (await c.exportFile?.(name, rel.files)) report("Saved " + name + " (" + rel.folder + "/ inside).");
      } catch (e) { report(e.message, true); }
    }

    paint();
    repaintDialog = () => { if (d.open) paint(); else repaintDialog = null; };
    if (view === "release" && !rel.review) runChecks();
    // The frozen revisions' chunks, read now so that a revision whose copy is missing or damaged shows as unavailable.
    if (c.live()?.revisions?.length) Promise.resolve(host?.requireRevisions?.()).then(() => { if (d.open) paint(); },
      e => report(T("revisions.load_failed", {message: e.message}), true));
    return d;
  }

  // ------------------------------------------------------------ actions
  // What writing a snapshot needs: the copper verifier for a board with certified pours (the folder writer certifies
  // them, format-2-model.js), and the saved bytes of the documents with no unsaved edit (reused, not written again).
  async function snapshotReady(p, check) {
    if (p) await WaffleCopper.lookFirst(p);
    if (p?.documents.some(WaffleCopper.savedByEngine)) await G.WaffleLazy.need("WafflePolygonPour");
    check();
    const files = await host?.designFiles?.();
    if (files) return {files}; // A complete file plan already contains the saved owners.
    check();
    return {saved: await host?.savedDocuments?.()};
  }
  // The open draft's files as a save would leave them, and the edit that parks it, with no edit landing in between: the
  // files are planned again if the design changed while they were (an edit then would be missing from the parked draft
  // and overwritten by the draft opened next), and the action is refused if it keeps changing.
  // A document another window saved while this one has edits to it waits for review (Use mine, Use disk, Merge): until
  // then the design is neither this window's nor the folder's, so no draft is parked, opened or released from it.
  const reviewPending = () => (host?.folderProject?.()?.conflicts?.size ?? 0) > 0;
  function checkEditors() {
    const held = G.WaffleLeaveProject.holding(host, {settled: true});
    if (held) throw Error("Finish editing " + held + " before changing board revisions.");
  }
  async function parkingEdit(c, parks, make) {
    const before = c.live().revision;
    const check = () => {
      if (!c.current() || before !== c.live().revision) throw Error("The design changed. Reopen Board revisions and try again.");
      checkEditors();
      if (reviewPending()) throw Object.assign(Error(T("revisions.review_first")), {quiet: true});
    };
    for (let attempt = 0; attempt < 3; attempt++) {
      check();
      const unchanged = G.WaffleProjectSession.capture(host, {revision: true});
      const snapshot = parks ? await snapshotReady(c.live(), check) : {};
      await host.settle?.(); // what is live on the canvas goes into the draft it was begun in
      check();
      if (!unchanged()) continue;
      return make(snapshot);
    }
    throw Object.assign(Error(T("revisions.busy")), {quiet: true});
  }
  // The copper of a revision that is opened is verified inside the edit (revision-store.js adopt), where nothing can be
  // waited for: what its signatures can need is loaded before. (Without it those pours are filled again.)
  const copperReady = () => Promise.allSettled(["WaffleRules", "WaffleRigidFlex", "WaffleDesignQuery", "WaffleLength"].map(name => G.WaffleLazy.need(name)));
  // A new draft from the working design or from a revision (ref). An open draft is parked, with its edits.
  async function newFrom(ctx = {}, ref) {
    const c = ctxOf(ctx), R = RV(), w = R.working(c.live());
    if (ref === undefined) return pick(ctx, "Start a new revision", "Start the next revision from", true, r => newFrom(ctx, r));
    const parks = R.isDraft(w);
    try {
      await c.whole();
      const src = ref ? R.find(c.live(), ref) : null;
      if (src) await copperReady();
      const r = await parkingEdit(c, parks, opts => c.edit(q => R.newFrom(q, src || ref, opts), src ? "New revision from " + src.letter : "New revision", src || parks ? DESIGN() : REVISION));
      if (!r) throw Error(T("revisions.edit_refused"));
      const source = R.fromLabel(c.live(), r), from = source ? " from " + source : "";
      c.info(parks ? T("revisions.started", {letter: r.letter, from, parked: w.letter}) : "Rev " + r.letter + " is a draft" + from + ". Edit away.");
      host?.moduleLoaded?.();
      return r;
    } catch (e) { c.info(e.message); return null; }
  }
  // Open a parked draft; the open one is parked. One undo step.
  async function switchDraft(ctx = {}, ref) {
    const c = ctxOf(ctx), R = RV(), w = R.working(c.live());
    try {
      await c.whole();
      const target = R.find(c.live(), ref);
      await copperReady();
      const r = await parkingEdit(c, R.isDraft(w), opts => c.edit(q => R.switchTo(q, target || ref, opts), "Open revision " + (target?.letter || ref), DESIGN()));
      if (!r) throw Error(T("revisions.edit_refused"));
      c.info(R.isDraft(w) ? T("revisions.opened", {letter: r.letter, parked: w.letter}) : T("revisions.opened_only", {letter: r.letter}));
      host?.moduleLoaded?.();
      return r;
    } catch (e) { c.info(e.message); return null; }
  }
  // Delete a parked draft, once the builder's confirmation says yes. One undo step.
  async function deleteDraft(ctx = {}, ref) {
    const c = ctxOf(ctx), R = RV(), r = R.find(c.live(), ref);
    if (!r) return null;
    try {
      c.alone();
      const check = c.guard();
      if (!await G.WaffleShell.confirm(T("revisions.delete_confirm", {letter: r.letter}), {title: T("revisions.delete_heading"), confirmLabel: T("revisions.delete"), danger: true})) return null;
      check();
      if (!c.edit(q => R.remove(q, r), "Delete revision " + r.letter, [{fields: ["revisions"]}])) throw Error(T("revisions.edit_refused"));
      c.info(T("revisions.deleted", {letter: r.letter}));
      return r;
    } catch (e) { c.info(e.message); return null; }
  }
  async function startDiff(ctx, a, b = null, {doc, active = () => true} = {}) {
    const c = ctxOf(ctx), check = c.guard(), live = b === null;
    try {
      if (live) await host.requireProjectClosure?.({purpose: "comparison"});
      check();
      await host.requireRevisions?.();
      check();
      const working = live ? await host.designFiles?.() || undefined : undefined;
      check();
      const V = await G.WaffleLazy.need("WaffleDiffView");
      check();
      if (!active()) return;
      const pair = RV().compare(c.live(), a, b, {working});
      document.querySelectorAll("dialog.revisions-dialog").forEach(d => d.close());
      // The working side is a native snapshot, just like the frozen side.
      // Rebuild it on refresh so normalization and folder membership still agree.
      return await V.start({project: pair.before, label: pair.from}, {project: pair.after, label: pair.to, working: live},
        {doc, active: () => { check(); return active(); }, refresh: live ? startDiff.bind(null, ctx, a, b) : undefined});
    } catch (e) { if (active()) c.info(e.message); }
  }
  function compareWith(ctx = {}) {
    return pick(ctx, "Compare with a revision", "Compare the working design with", false, r => startDiff(ctx, r));
  }
  // Compare one revision with the open draft (or the working design) or another revision.
  function compareFrom(ctx, r) {
    return pick(ctx, "Compare with a revision", T("revisions.compare_prompt", {letter: r.letter}), true, other => startDiff(ctx, r, other), r.id);
  }
  function release(ctx = {}) {
    const R = RV(), c = ctxOf(ctx), p = c.live(), w = R.working(p);
    if (G.WaffleRevisionRecord.locked(p)) { c.info(R.message(p)); return open(ctx); }
    return open(ctx, {view: w ? "release" : "overview"});
  }
  // A small list dialog: choose a frozen revision (and, to start a new revision, the working design).
  // except: a revision the list leaves out (the one being compared).
  async function pick(ctx, title, prompt, withWorking, done, except) {
    if (!hasDOM()) throw Error("Board revisions need a window.");
    const c = ctxOf(ctx), K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    if (!c.current()) return;
    const R = RV(), p = c.live(), revs = R.list(p).slice().reverse().filter(r => r.id !== except), w = R.working(p);
    const opts = [];
    if (withWorking && w) opts.push({ref: null, text: "Rev " + w.letter + " (" + (w.status === "draft" ? "open draft" : "working, " + R.statusLabel(w.status).toLowerCase()) + ")"});
    for (const r of revs) opts.push({ref: r, text: "Rev " + r.letter + " · " + R.statusLabel(r.status) + " · " + r.date + (r.notes ? " — " + r.notes.slice(0, 60) : "")});
    let d, body, actions, list = null;
    if (!opts.length && !(withWorking && w)) {
      body = [K.el("p", null, "No frozen revisions yet. Release the working revision first (Project › Release revision…).")];
      actions = [{label: "Close", role: "dismiss"}, {label: "Open board revisions", role: "primary", run: () => { d.close(); if (c.current()) open(ctx); }}];
    } else {
      let at = 0;
      const rows = opts.map((o, i) => {
        const row = K.row({title: o.text, selected: i === at});
        row.id = "rev-pick-" + i;
        row.onclick = () => { at = i; go(); };
        return row;
      });
      list = K.list(rows, {label: title, fixed: true});
      list.tabIndex = 0;
      const paint = () => { rows.forEach((row, i) => row.setAttribute("aria-selected", String(i === at))); list.setAttribute("aria-activedescendant", "rev-pick-" + at); };
      const go = () => { const o = opts[at]; d.close(); if (o && c.current()) done(o.ref); };
      list.onkeydown = e => {
        if (e.key === "ArrowDown") { e.preventDefault(); at = Math.min(opts.length - 1, at + 1); paint(); }
        else if (e.key === "ArrowUp") { e.preventDefault(); at = Math.max(0, at - 1); paint(); }
        else if (e.key === "Enter") { e.preventDefault(); go(); }
      };
      paint();
      body = [K.el("p", null, prompt + ":"), list];
      actions = [{label: "Cancel", role: "dismiss"}, {label: "Choose", role: "primary", run: go}];
    }
    d = G.WaffleShell.dialog({title, body, actions, initialFocus: list});
    d.dataset.noCutTooltip = "";
    return d;
  }

  function install(h) {
    host = h;
    const safe = f => () => { try { f(); } catch (e) { h.info?.(e.message); } };
    h.registerAction?.("revisions", safe(() => open({})));
    h.registerAction?.("revision-new", safe(() => newFrom({})));
    h.registerAction?.("revision-release", safe(() => release({})));
    h.registerAction?.("revision-compare", safe(() => compareWith({})));
    h.on?.("change", () => sync(false));
    sync(true);
  }
  if (hasDOM()) G.WaffleNavCommon?.ready?.(install);
  // The warning a confirmation shows before an edit that releases these revisions (a proposal, a merge, a restore):
  // the release dialog's own wording (revisions.release_final).
  const sealWarning = letters => T("revisions.seal_warning", {letter: letters.join(", ")});
  return Object.freeze({open, newFrom, switchDraft, deleteDraft, compareWith, release, blocked, sync, sealWarning});
})();
