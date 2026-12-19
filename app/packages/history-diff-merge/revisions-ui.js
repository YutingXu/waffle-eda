"use strict";
// Board revisions in the editor (Project › Revisions…, the status-bar chip, the read-only banner).
// The model lives in revisions.js (WaffleRevisions); this module is the UI and loads with it.
//
//   open(ctx)           the Board revisions dialog: the working revision (notes, New revision from…)
//                       and the frozen revisions (compare, start from)
//   compareWith(ctx)    Compare with a revision…: picks a revision, opens the visual diff (diff-view.js)
//   newFrom(ctx)        Start a new revision…  ·  release(ctx)  Release revision…, refused (below)
//   blocked(p)          called by WaffleRevisions.guard when an edit hits a released revision
// No hover pop-ups: everything is a click, a key or a visible line of text (its dialogs opt out of cut-text tooltips).
//
// Releasing a revision, and marking a frozen one obsolete or released again, are refused until a saved project keeps
// frozen revisions (issue 577): the folder format writes neither project.revisions nor revisionStore and reads neither
// back (format-2-model.js UNSTORED, folder-project-engine.js), so a release would lock the design with no record of it
// after a save. Each way in ends here: the menu command, the palette and key bindings run release(), which says so and
// opens Board revisions; there the actions are disabled and a notice says why. Proposals are refused in proposal.js.
globalThis.WaffleRevisionsUI = (() => {
  const G = globalThis, RV = () => G.WaffleRevisions;
  const T = G.WaffleI18n.define({
    "revisions.release_unavailable": "Revisions cannot be released in this version.",
    "revisions.release_unavailable_why": "Revisions cannot be released in this version. A saved project does not keep the frozen copy yet, so a release would lock the design and leave no record. Use Project › Git › Commit… or File › Save as Zip… to keep this state.",
    "revisions.status_unavailable": "Frozen revisions cannot be changed in this version.",
    "revisions.frozen_copy_lost": "Rev {letter} is marked {status}, but its frozen copy was not saved. This version cannot keep frozen revisions. Start a new revision to continue editing."
  });
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + w + (n === 1 ? "" : "s");
  const size = n => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(2) + " MB";
  function el(tag, text, cls, attrs) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs, {omitNull:true}); }
  // A revision status is a library badge; obsolete stays neutral.
  const STATUS_TONES = {draft: "info", released: "success"};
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
    const info = m => (ctx?.info || host?.info)?.(m);
    // One undo step, allowed through the read-only gate (these are the revision operations).
    // touched: what fn changes, for the undo journal (the project fields the operation writes).
    const edit = (fn, label, touched) => {
      let out;
      RV().allow(() => { const run = () => { out = fn(live()); }; if (host?.edit) host.edit(run, label, touched); else if (typeof ctx?.edit === "function") ctx.edit(run, undefined, touched); else run(); });
      sync(true);
      return out;
    };
    return {live, info, edit};
  }

  // ------------------------------------------------------------ status bar chip + banner
  function sync(force) {
    if (!hasDOM() || !host) return;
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
      chip.onclick = () => open({});
      const anchor = bar.querySelector(".variant-switch") || bar.querySelector(".hv-status") || bar.querySelector(".status-sep-project") || bar.querySelector("#doc-kind");
      if (anchor) anchor.after(chip); else bar.append(chip);
    }
  }
  function paintBanner(p) {
    const R = RV(), w = R.working(p);
    if (!R.locked(p)) { banner?.remove(); banner = null; return; }
    if (!banner) {
      // A floating library notice over the canvas (shell/ui/components.css): dot, text, actions.
      banner = el("div", null, "ui-notice revision-banner", {role: "status", "data-floating": "", "data-tone": "success"});
      document.body.append(banner);
    }
    const text = el("div", null, "ui-notice-text"), actions = el("div", null, "ui-notice-actions");
    text.append(el("span", "Rev " + w.letter, "ui-notice-title"), " " + R.statusLabel(w.status) + " · read-only. Edits start in a new revision.");
    actions.append(btn("New revision from " + w.letter, () => newFrom({}, null), "revision-banner-primary"), btn("Revisions…", () => open({}), "revision-banner-more"));
    for (const b of actions.children) delete /** @type {HTMLElement} */ (b).dataset.size; // the notice sizes its actions
    banner.replaceChildren(el("span", null, "ui-dot", {"aria-hidden": "true", "data-tone": "success"}), text, actions);
  }
  function blocked(p) {
    sync(true);
    host?.info?.(RV().message(p));
    if (banner && hasDOM()) { banner.classList.remove("is-cue"); void banner.offsetWidth; banner.classList.add("is-cue"); }
  }

  // ------------------------------------------------------------ dialog
  async function open(ctx = {}) {
    if (!hasDOM()) throw Error("Board revisions need a window.");
    return build(G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit"), ctx);
  }
  // One frame: the first revision to start, or the working revision and the frozen revisions.
  function build(K, ctx) {
    document.querySelectorAll("dialog.revisions-dialog").forEach(d => d.close());
    const c = ctxOf(ctx), R = RV();
    let focusRow = 0, message = "", bad = false, stats = "";
    // The footer status: the last message, else how much the frozen revisions take.
    const line = () => message ? K.statusLine(message, {tone: bad ? "danger" : null}) : stats || null;
    const say = (m, error) => { message = m || ""; bad = !!error; d.update({status: line()}); };
    const run = (fn, label, done, touched) => { try { const r = c.edit(fn, label, touched); say(done ? done(r) : ""); } catch (e) { say(e.message, true); } paint(); };
    const d = G.WaffleShell.dialog({title: "Board revisions", size: "large", frame: "banded", labelWidth: 120, className: "revisions-dialog"});
    d.dataset.noCutTooltip = "";

    function paint() {
      const p = c.live(), w = R.working(p), revs = R.list(p), st = R.storeStats(p);
      const meta = w ? "Working: Rev " + w.letter + " · " + R.statusLabel(w.status) + (w.from ? " · from Rev " + w.from : "") + " · " + plural(revs.length, "frozen revision")
        : "Revision tracking is off for this project";
      stats = revs.length ? plural(revs.length, "revision") + " stored in " + size(st.bytes) + ": each revision keeps only the parts of the design that changed." : "";
      const [body, actions] = w ? overview(p, w, revs) : start(p);
      d.update({body, actions, meta, status: line()});
    }
    // Why releasing is unavailable; for a working revision saved as released without its frozen copy (by 0.8.0 to
    // 0.8.6), what happened and the way out.
    const notice = (w, lost) => K.notice({tone: "warning", text: lost ? T("revisions.frozen_copy_lost", {letter: w.letter, status: R.statusLabel(w.status).toLowerCase()})
      : T("revisions.release_unavailable_why")});
    // A disabled action with its reason as tooltip and description.
    const refused = (b, reason) => { b.setAttribute("aria-description", reason); return b; };
    const frozen = (...content) => K.section("Frozen revisions", {}, ...content);

    // No revisions yet: what a revision is, the first letter and Start Rev A.
    function start(p) {
      const letter = K.field({value: R.nextLetter(p), label: "First revision", short: true});
      letter.maxLength = 8;
      // As on main, Enter in a field of this dialog presses nothing: every action here writes.
      const go = {label: "Start Rev " + R.nextLetter(p), role: "primary", default: false, run() {
        run(q => R.start(q, {letter: letter.value}), "Start revision " + letter.value, r => "Rev " + r.letter + " started as a draft.", REVISION);
        return false;
      }};
      letter.oninput = () => { go.button.textContent = "Start Rev " + (letter.value.trim().toUpperCase() || "?"); };
      return [[notice(), K.el("p", null, "A revision is a named stage of the board (A, B, C…). Start Rev A and edit as usual. Start a new revision… starts the next one."),
        K.propRow("First revision", letter), frozen(K.empty({text: "No revisions yet"}))],
        [{label: "Cancel", role: "dismiss"}, go]];
    }

    function overview(p, w, revs) {
      // The working revision, its actions on its heading row.
      const quiet = (label, fn, title) => K.button(label, {variant: "quiet", size: "sm", run: fn, title});
      const why = T("revisions.release_unavailable"), lost = w.status !== "draft" && !w.legacy && !R.find(p, w.letter);
      const acts = [w.status === "draft" ? refused(K.button("Release Rev " + w.letter + "…", {variant: "quiet", size: "sm", title: why, disabled: true}), why)
        : quiet("New revision from " + w.letter, () => newFrom(ctx, null).then(paint))];
      if (revs.length) acts.push(quiet("Compare with a revision…", () => compareWith(ctx)));
      const notes = K.el("textarea", "ui-field");
      notes.rows = 3;
      notes.setAttribute("aria-label", "Revision notes");
      notes.placeholder = "What changed in this revision (shown in the release and in =RevisionNotes)";
      notes.value = w.notes || "";
      if (w.status === "draft") notes.onchange = () => run(q => R.setNotes(q, notes.value), "Edit revision notes", () => "Notes saved.", REVISION);
      else notes.readOnly = true;
      const started = [w.date, w.from ? "from Rev " + w.from : ""].filter(Boolean).join(" · "), status = K.el("span", "ui-prop-value");
      status.append(chipOf(w.status));
      const working = K.section("Rev " + w.letter, {actions: acts, note: w.status === "draft" ? null : "Rev " + w.letter + " is " + R.statusLabel(w.status).toLowerCase() + " and read-only."},
        K.propRow("Status", status), ...started ? [K.propRow("Started", started, {clip: true})] : [], K.propRow("Notes", notes));
      return [[notice(w, lost), working, frozen(revs.length ? table(revs) : K.empty({text: "No frozen revisions"}))],
        [{label: "Close", role: "dismiss"}]];
    }
    function table(revs) {
      const t = K.el("table", "ui-table"), head = K.el("tr"), tb = K.el("tbody");
      t.dataset.flush = "";
      t.setAttribute("role", "grid"); t.setAttribute("aria-label", "Frozen revisions");
      for (const h of ["Rev", "Status", "Date", "Notes", "Checks", "Stored", ""]) {
        const th = K.el("th", h === "Stored" ? "is-number" : null, h);
        th.scope = "col";
        head.append(th);
      }
      const thead = K.el("thead");
      thead.append(head);
      revs.slice().reverse().forEach((r, i) => {
        const tr = K.el("tr");
        tr.tabIndex = i === focusRow ? 0 : -1;
        tr.setAttribute("aria-selected", String(i === focusRow));
        tr.setAttribute("aria-rowindex", String(i + 1));
        const fails = (r.checks || []).filter(x => x.status === "fail").length, over = (r.overrides || []).length;
        const checks = !r.checks?.length ? "—" : fails ? (over ? plural(over, "override") : plural(fails, "failure")) : "Passed";
        const action = (label, fn, title) => { const b = K.button(label, {size: "sm", run: fn, title}); b.setAttribute("aria-label", title); return b; };
        const cmp = action("Compare", () => startDiff(ctx, r.id, "working"), "Compare Rev " + r.letter + " with the working design");
        const from = action("Start from", () => newFrom(ctx, r.id).then(paint), "Start the next revision from Rev " + r.letter);
        const kept = T("revisions.status_unavailable"), flip = refused(K.button(r.status === "obsolete" ? "Reinstate" : "Obsolete", {size: "sm", title: kept, disabled: true}), kept);
        flip.setAttribute("aria-label", r.status === "obsolete" ? "Mark Rev " + r.letter + " released again" : "Mark Rev " + r.letter + " obsolete");
        const cell = (content, cls) => { const td = K.el("td", cls); td.append(content); return td; };
        const tools = K.el("span", "ui-row-actions");
        tools.dataset.reveal = "";
        tools.append(cmp, from, flip);
        tr.append(cell(r.letter), cell(chipOf(r.status)), cell(r.date || ""), cell(r.notes || "—"), cell(checks), cell(r.stored ? "+" + size(r.stored.bytes) : "—", "is-number"), cell(tools));
        if (fails && !over) tr.children[4].dataset.state = "error";
        tr.onfocus = () => { focusRow = i; };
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
      return t;
    }
    const chipOf = s => statusBadge(R.statusLabel(s), s);

    paint();
    return d;
  }

  // ------------------------------------------------------------ actions
  async function newFrom(ctx = {}, ref) {
    const c = ctxOf(ctx), R = RV(), p = c.live(), w = R.working(p);
    if (ref === undefined) return pick(ctx, "Start a new revision", "Start the next revision from", true, r => newFrom(ctx, r === "working" ? null : r));
    const src = ref ? R.find(p, ref) : null;
    // A frozen revision's design is in its chunks, which a folder project reads on demand.
    if (src) try { await host?.requireRevisions?.(); } catch (e) { c.info(e.message); return null; }
    let replace = false;
    if (w?.status === "draft" && !w.legacy) {
      if (!src) { c.info("Rev " + w.letter + " is still a draft: keep editing it."); return null; }
      if (!G.confirm?.("Rev " + w.letter + " is a draft. Starting from Rev " + src.letter + " replaces the draft's design with Rev " + src.letter + "'s. Undo restores it. Continue?")) return null;
      replace = true;
    }
    try {
      // Starting from a stored revision replaces the whole design with it.
      const r = c.edit(q => R.newFrom(q, ref, {replaceDraft: replace}), src ? "New revision from " + src.letter : "New revision", src ? host?.touchedAll : REVISION);
      c.info("Rev " + r.letter + " is a draft" + (r.from ? " from Rev " + r.from : "") + ". Edit away.");
      host?.moduleLoaded?.();
      return r;
    } catch (e) { c.info(e.message); return null; }
  }
  async function startDiff(ctx, a, b) {
    const c = ctxOf(ctx), R = RV(), p = c.live();
    let pair;
    try { await host?.requireRevisions?.(); pair = R.compare(p, a, b); } catch (e) { c.info(e.message); return; }
    document.querySelectorAll("dialog.revisions-dialog").forEach(d => d.close());
    const after = b === "working" ? {project: p, label: pair.to, working: true} : {project: pair.after, label: pair.to};
    const L = G.WaffleLazy;
    (L ? L.need("WaffleDiffView") : Promise.resolve(G.WaffleDiffView)).then(V => V.start({project: pair.before, label: pair.from}, after), e => c.info(e.message));
  }
  function compareWith(ctx = {}) {
    return pick(ctx, "Compare with a revision", "Compare the working design with", false, r => startDiff(ctx, r, "working"));
  }
  function release(ctx = {}) {
    ctxOf(ctx).info(T("revisions.release_unavailable"));
    return open(ctx);
  }
  // A small list dialog: choose a frozen revision (and, to start a new revision, the working design).
  async function pick(ctx, title, prompt, withWorking, done) {
    if (!hasDOM()) throw Error("Board revisions need a window.");
    const K = G.WaffleUIKit || await G.WaffleLazy.need("WaffleUIKit");
    const c = ctxOf(ctx), R = RV(), p = c.live(), revs = R.list(p).slice().reverse(), w = R.working(p);
    const opts = [];
    if (withWorking && w && w.status !== "draft") opts.push({id: "working", text: "Rev " + w.letter + " (working, " + R.statusLabel(w.status).toLowerCase() + ")"});
    for (const r of revs) opts.push({id: r.id, text: "Rev " + r.letter + " · " + R.statusLabel(r.status) + " · " + r.date + (r.notes ? " — " + r.notes.slice(0, 60) : "")});
    let d, body, actions, list = null;
    if (!opts.length && !(withWorking && w)) {
      body = [K.el("p", null, "No frozen revisions to compare with. " + T("revisions.release_unavailable"))];
      actions = [{label: "Close", role: "dismiss"}, {label: "Open board revisions", role: "primary", run: () => { d.close(); open(ctx); }}];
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
      const go = () => { const o = opts[at]; d.close(); if (o) done(o.id); };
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
  return Object.freeze({open, newFrom, compareWith, release, blocked, sync});
})();
