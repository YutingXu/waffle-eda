"use strict";
// WaffleAutosave (autosave.js, eager): autosave and crash recovery (v2).
//
// Snapshots of the open project go to IndexedDB ("waffle-editor-drafts"), one slot per project, with
// metadata kept apart from the JSON so listing never reads a large board. A save is debounced
// (DEBOUNCE after the last change, at most MAX_WAIT after the first) and runs in an idle
// callback: one JSON.stringify and one IndexedDB put. stats() reports its main-thread cost.
// Without IndexedDB, small projects (≤ LS_MAX characters) fall back to one localStorage key.
//
// Retention per project: the newest KEEP snapshots plus one per 10 minutes for 2 hours, one per
// 2 hours for 2 days and one per day for 2 weeks (retain()). During continuous editing the
// newest snapshot is rewritten in place for HEAD_MS, so the history grows about once a minute.
//
// Sessions: a tiny index in localStorage ("waffle-editor-drafts-v1") records each running editor
// (heartbeat, clean exit) and the last project. At startup, after an unclean exit or with
// unsaved changes, a prompt offers Restore / Open as copy / Discard with timestamps and sizes.
// Nothing is restored silently; a project that was saved and closed cleanly is reopened with a
// status message. File › Recover… browses every snapshot. Storage errors (quota) show a warning.
//
//   WaffleAutosave.schedule()  after a change        WaffleAutosave.flush()  save now
//   WaffleAutosave.recent()    recent projects       WaffleAutosave.openRecent(slot)
//   WaffleAutosave.openBrowser() / openRecovery()    WaffleAutosave.stats()
//   WaffleAutosave.read(id) -> {meta, text}           one snapshot (stable: the layout may change)
//   WaffleAutosave.create({indexedDB, localStorage, now, schedule}) -> an instance (tests)
//
// Incremental snapshots encode the current in-memory editor model. Folder projects use owner
// drafts scoped to a verified saved folder instead.
// Recovery dialogs for WaffleAutosave (autosave.js), loaded on first use through WaffleLazy:
//   WaffleRecover.prompt(autosave, host, plan)  startup prompt: Restore / Open as copy / Discard
//   WaffleRecover.browser(autosave, host)       File › Recover…: every snapshot, by project
//   WaffleRecover.warning(autosave, host, text, owner) a persistent storage warning; hideWarning(owner)
// `autosave` is a WaffleAutosave instance, `host` the editor's WaffleNavHost.
globalThis.WaffleRecover = (() => {
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const button = (text, fn, cls) => { const b = el("button", text, cls); b.type = "button"; b.onclick = fn; return b; };
  function dialog(label, cls) {
    const d = el("dialog", null, "work-dialog recover-dialog " + cls);
    d.setAttribute("aria-label", label);
    d.addEventListener("close", () => d.remove(), {once: true});
    return d;
  }
  // Run a restore; close the dialog unless it was declined (the replace prompt said no). fail shows a failure.
  const act = (host, fn, d, fail) => () => Promise.resolve().then(fn).then(ok => { if (ok !== false) d.close(); }, e => {
    fail(e.message);
    host?.info?.(e.message);
  });

  function prompt(A, host, plan) {
    const d = dialog("Recover unsaved work", "recover-prompt"), first = plan.snapshots[0];
    const title = el("h2", first ? "Recover unsaved work?" : "Project recovery");
    d.append(title);
    if (plan.unreadable) {
      d.append(el("p", "The recovery file could not be read. " + (first ? "Choose a stored snapshot of this project." : "There are no stored snapshots for this project.") +
        " The recovery file is still on disk."));
    } else if (!first) {
      d.append(el("p", "No recovery snapshot was found for this file. You can reopen the saved project."));
    } else {
      d.append(el("p", (plan.unclean ? "Waffle didn't close cleanly last time. " : "Your last session ended with unsaved changes. ") +
        "“" + first.name + "” was autosaved " + A.fmtTimeNow(first.ts) + ". Choose a snapshot:"));
    }
    const path = plan.path || first?.path;
    if (path) d.append(el("p", path, "recover-meta"));
    const list = el("div", null, "recover-list"); list.setAttribute("role", "radiogroup"); list.setAttribute("aria-label", "Snapshots");
    let chosen = first?.id;
    plan.snapshots.forEach((m, i) => {
      const row = el("label", null, "recover-row ui-choice ui-choice-tinted"), r = el("input");
      r.type = "radio"; r.name = "recover-snap"; r.value = m.id; r.checked = i === 0; r.onchange = () => { chosen = m.id; };
      row.append(r, el("span", m.name, "recover-name"), el("span", A.describe(m), "recover-meta ui-choice-meta"));
      list.append(row);
    });
    const foot = el("div", null, "work-actions");
    foot.append(button("Browse all snapshots…", () => { d.close(); browser(A, host); }, "recover-link"));
    if (!first || plan.unreadable) foot.append(button("Close", () => { if (plan.unreadable) A.dismiss(plan.unreadable); d.close(); }, first ? undefined : "is-primary"));
    else {
      foot.append(button("Discard", () => { A.dismiss(first.id); d.close(); host?.info?.("Recovery discarded. The snapshots stay in File › Recover… until they age out."); }));
    }
    if (first) {
      d.append(list);
      const fail = text => {
        let error = d.querySelector(".recover-error");
        if (!error) { error = el("p", "", "recover-error"); error.setAttribute("role", "alert"); foot.before(error); }
        error.textContent = text;
      };
      foot.append(button("Open as copy", act(host, () => A.restore(chosen, {copy: true}), d, fail)),
        button("Restore", act(host, () => A.restore(chosen), d, fail), "is-primary"));
    }
    const body = Array.from(d.children).slice(1);
    d.append(foot);
    WaffleShell.adoptDialog(d, {title, body, actions:foot, scope:"app", initialFocus:foot.querySelector(".is-primary")});
    document.body.append(d); d.showModal();
    return d;
  }

  // Opens the project folder a draft belongs to. Its own offer (folder-project-ui.js offerDrafts) then asks what to do
  // with the draft, which stays until that is answered. False: the user kept the project in front.
  async function openDraft({scope, name}, open, host) {
    const native = globalThis.WaffleHost, [folderId, projectId] = JSON.parse(scope), title = "“" + (name || "this project") + "”";
    const find = () => host.sessions().find(s => s.fileSession?.folder?.draftKey?.() === scope), here = find();
    // (No offer: the draft was just restored, or its changes were saved since.)
    const review = () => find()?.fileSession.folder.reviewDrafts().then(offered => {
      if (!offered) host.info("The changes of this draft are already in the project.");
    }).catch(e => host.info(e.message));
    if (here) {
      if (!await host.activateProject(here)) return false;
      review();
      return true;
    }
    if (open.has(scope)) throw Error("Close " + title + " in its other window, then open it here. The draft is kept.");
    try {
      // A copy of the folder has the same project ID, so each candidate is asked which folder it is.
      for (const recent of await native?.linkRecentProjects?.(projectId) || []) {
        const folder = (await native.openRecent(recent))[0]?.folderProject;
        if (folder) await native.folderClose({grant: folder.grant});
        if (folder?.draftScope !== folderId) continue;
        // (Nothing to open here: the folder opens in a window of its own.)
        const files = await native.openRecent(recent, {activate: true});
        if (files.length && !await host.openFiles(files)) return false;
        if (files.length) review();
        return true;
      }
    } catch (e) { throw Error("Waffle could not open the folder of " + title + ". The draft is kept. " + e.message); }
    throw Error("Waffle does not know where the folder of " + title + " is. Open it with File › Open to be offered this draft. " +
      "If the folder was deleted, first put it back from the Trash or Recycle Bin. The draft is kept.");
  }

  // File › Recover…: every snapshot, by project, newest first, with the drafts of project folders and the imported
  // drafts (foreign-draft-ui.js) above them; storage use in the footer status.
  async function browser(A, host) {
    const K = globalThis.WaffleUIKit;
    const intro = el("p", "Autosaved snapshots kept in this " + (globalThis.WaffleHost ? "app" : "browser") +
      ": the newest five of each project, then one per 10 minutes for 2 hours, one per 2 hours for 2 days and one per day for 2 weeks.");
    const draftIntro = el("p", "Waffle keeps a draft of unsaved changes until you save them or discard the draft.");
    const close = {label: "Close", role: "dismiss"}, clear = {label: "Delete all snapshots…", role: "utility", run: async () => {
      if (!await WaffleShell.confirm("Every project's recovery snapshots are deleted. This cannot be undone.", {title: "Delete all snapshots?", scope: "app", confirmLabel: "Delete all", danger: true})) return false;
      await A.remove((await A.list()).map(m => m.id)); await A.refreshRecent(); await render();
      return false;
    }};
    const d = WaffleShell.dialog({scope: "app", title: "Recover", frame: "banded", className: "recover-browser", body: [], actions: [close]});
    const fail = text => d.update({status: K.statusLine(text, {tone: "danger"})});
    // The selected row shows its actions (hover and focus do too): the row the user moves to becomes the selected one.
    // To remove when the library's list keyboard navigation lands (it selects the row in focus; rows then need no tabindex).
    d.addEventListener("focusin", e => {
      const row = e.target.closest?.(".ui-row");
      if (row) for (const r of d.querySelectorAll(".ui-row")) r.setAttribute("aria-selected", String(r === row));
    });
    async function render() {
      const all = (await A.list()).sort((a, b) => b.ts - a.ts), groups = new Map(), nodes = all.length ? [intro] : [];
      for (const m of all) { if (!groups.has(m.slot)) groups.set(m.slot, []); groups.get(m.slot).push(m); }
      const foreign = await A.foreignHeads?.() || [];
      if (foreign.length) nodes.push(K.list(globalThis.WaffleForeignDraftUI.rows(foreign, host, {restored: () => d.close(), discarded: render})));
      // (The snapshots are listed all the same.)
      let kept, unlisted;
      try { kept = await A.folderDrafts?.(); }
      catch (e) { fail(unlisted = "The drafts of project folders could not be listed. Reopen this window to try again. " + e.message); }
      const {drafts = [], ...left} = kept || {}, discard = async head => {
        if (!await WaffleShell.confirm("Its unsaved changes are lost. The project folder stays as it was last saved.",
          {title: "Discard the draft of “" + (head.name || "this project") + "”?", scope: "app", confirmLabel: "Discard draft", danger: true})) return;
        await left.discard(head);
        await render();
      };
      // Why a folder did not open is a notice under the rows: the status line would cut off what to do next.
      const folders = K.section("Unsaved changes in project folders", {quiet: true}), refused = text => {
        folders.querySelector(".ui-notice")?.remove();
        const notice = K.notice({tone: "warning", text, live: true});
        folders.append(notice);
        notice.scrollIntoView({block: "nearest"});
      };
      if (drafts.length) nodes.push(folders);
      folders.append(K.list(drafts.map(head => {
        const names = head.rows?.filter(r => !r.used).map(r => r.name || r.id) || [];
        const row = K.row({title: head.name || names[0] || "Project folder", detail: names.join(", ") || "Project settings", meta: A.fmtTimeNow(head.written), actions: [
          K.button("Open project", {size: "sm", run: act(host, () => openDraft(head, left.open, host), d, refused)}),
          K.button("Discard draft…", {size: "sm", run: () => discard(head).catch(e => fail(e.message))})]});
        row.tabIndex = 0;
        return row;
      }), {label: "Unsaved changes in project folders"}));
      if (!groups.size && (foreign.length || drafts.length)) nodes.unshift(draftIntro);
      if (!groups.size && !foreign.length && !drafts.length && !unlisted) nodes.push(left.open?.size
        ? K.empty({title: "Nothing to recover", text: "Waffle keeps a draft of the unsaved changes in each open project folder."})
        : K.empty({title: "No snapshots yet", text: "Waffle autosaves a moment after each change."}));
      for (const [s, list] of groups) {
        const minutes = list.map(m => A.parts(m).time);
        const rows = list.map(m => {
          const alike = minutes.filter(minute => minute === A.parts(m).time).length > 1;
          const {time, meta, detail} = A.parts(m, {seconds: alike}), size = {size: "sm"};
          const row = K.row({title: time, detail, meta, actions: [
            K.button("Restore", {...size, run: act(host, () => A.restore(m.id), d, fail)}),
            K.button("Open as copy", {...size, run: act(host, () => A.restore(m.id, {copy: true}), d, fail)}),
            K.button("Delete…", {...size, run: async () => {
              if (!await WaffleShell.confirm("This cannot be undone.", {title: "Delete the snapshot of " + time + "?", scope: "app", confirmLabel: "Delete", danger: true})) return;
              await A.remove([m.id]); await A.refreshRecent(); render();
            }})]});
          row.tabIndex = 0;
          return row;
        });
        const title = list[0].name + (s === A.slot() ? " (open)" : "") + (list[0].path ? " — " + list[0].path : "");
        nodes.push(K.section(title, {quiet: true}, K.list(rows, {label: title})));
      }
      let est = null;
      try { est = await navigator.storage?.estimate?.(); } catch { /* unsupported */ }
      const st = A.stats(), gb = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + " GB" : A.fmtSize(n);
      const usage = all.length + " snapshot" + (all.length === 1 ? "" : "s") + " · " + A.fmtSize(all.reduce((n, m) => n + m.size, 0)) +
        (est?.quota ? " · storage " + gb(est.usage || 0) + " of " + gb(est.quota) + " used" : "") + (st.error ? " · " + st.error : "");
      // The storage backend is a developer's detail: it stays in the status line's tooltip.
      const line = unlisted ? K.statusLine(unlisted, {tone: "danger"}) : all.length || st.error ? K.statusLine(usage) : null;
      if (line && !unlisted) line.title = usage + " · " + A.backend();
      if (!d.open) return;
      d.update({body: nodes, status: line, actions: all.length ? [clear, close] : [close]});
      d.querySelector(".ui-row")?.setAttribute("aria-selected", "true");
    }
    await render();
    return d;
  }

  const FAILURE_FIELDS = ["javascriptErrors", "unhandledRejections", "scriptLoadFailures", "autosaveFailures"];
  const TERMINATION_FIELDS = ["exited", "unresponsive", "browserExited", "memoryLimit", "terminated"];
  const GPU_WORK_FIELDS = ["frames", "gridBufferAllocations", "driverFenceSubmissions", "driverMemoryChecks"];
  const MIB = 1048576, MIBS = [1, 32 * MIB, 128 * MIB, 512 * MIB], MIB_WORDS = ["none", "under-32MiB", "32-to-128MiB", "128-to-512MiB", "512MiB-or-more"];
  const read = fn => { try { return fn(); } catch { return undefined; } };
  const field = (obj, key) => read(() => Object.getOwnPropertyDescriptor(obj, key)?.value);
  const oneOf = (value, choices) => choices.includes(value) ? value : "unknown";
  const flag = value => typeof value === "boolean" ? value : null;
  const band = (value, bounds, labels, unknown = "unknown") => {
    if (!Number.isFinite(value) || value < 0 || value > 2 ** 40) return unknown;
    const index = bounds.findIndex(bound => value < bound);
    return labels[index < 0 ? bounds.length : index];
  };
  const count = value => Number.isSafeInteger(value) && value <= 32
    ? band(value, [1, 2, 5], ["none", "one", "two-to-four", "five-or-more"]) : "unknown";
  const counts = (source, fields) => Object.fromEntries(fields.map(key => [key, count(field(source, key))]));
  const editorFailures = () => counts(read(() => globalThis.WaffleDiagnostics?.failures?.()), FAILURE_FIELDS);
  // (How long ago, not when: the report carries no date.)
  const serviceFailures = () => (read(() => globalThis.WaffleDiagnostics.services()) ?? []).map(({time, ...row}) =>
    ({...row, minutesAgo: Math.max(0, Math.round((Date.now() - time) / 60000))}));
  // What is held in memory, and what was let go of last: the kinds, how large, and why it went.
  const held = () => { const size = ({bytes}) => band(bytes, MIBS, MIB_WORDS);
    return {now: (read(() => globalThis.WaffleHoldings?.list()) ?? []).map(row => ({kind: row.id, size: size(row), state: row.state})),
      letGo: (read(() => globalThis.WaffleHoldings?.gone()) ?? []).slice(-8).map(row => ({kind: row.id, size: size(row), why: row.why}))}; };
  const reportText = value => JSON.stringify(value, null, 2) + "\n";
  function gpuWork(source) {
    const available = source != null && typeof source === "object" && !Array.isArray(source);
    return {scope: available ? "active-pcb-gpu-view" : "not-applicable", ...Object.fromEntries(GPU_WORK_FIELDS.map(key => {
      const value = field(source, key);
      return [key, !available ? "not-applicable" : globalThis.WaffleDiagnostics?.countBucket?.(value) ?? "unknown"];
    }))};
  }
  function applicationVersion() {
    const value = read(() => /** @type {HTMLMetaElement | null} */ (
      document.querySelector('meta[name="application-version"]')
    )?.content);
    return typeof value === "string" && /^(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(value)
      ? value.split(".").map(Number) : null;
  }
  async function nativeState() {
    const pending = read(() => globalThis.WaffleHost?.supportDiagnostics?.());
    if (!pending) return null;
    let timeout;
    try {
      return await Promise.race([pending, new Promise(resolve => { timeout = setTimeout(() => resolve(null), 1500); })]);
    } catch { return null; }
    finally { clearTimeout(timeout); }
  }
  // The report is a one-time projection. Its keys are fixed, and no producer object, free text,
  // exception, or identifier is retained or passed to the serializer.
  async function report() {
    const G = globalThis;
    if (!G.WafflePerformanceDiagnostics) {
      try { await G.WaffleLazy?.need("WafflePerformanceDiagnostics", {measure: false}); }
      catch { /* startup failure counts are still available */ }
    }
    const viewport = read(() => G.WaffleNavHost?.viewportDiagnostics?.()), gpu = field(viewport, "gpu");
    const preference = read(() => G.WaffleCanvasGPUPref?.diagnosticState?.());
    const visible = flag(read(() => G.WafflePower?.visible?.()));
    const efficiencyActive = flag(read(() => G.WafflePower?.efficient?.()));
    const activity = read(() => G.WaffleDiagnostics?.performanceSnapshot?.({shareable: true}));
    const frame = field(activity, "frame");
    const timing = key => field(frame, key) ?? "not-measured";
    const failures = editorFailures();
    const version = applicationVersion();
    const pixelRatio = read(() => G.devicePixelRatio);
    const kind = oneOf(field(viewport, "kind"), ["home", "pcb", "schematic", "drawing", "panel", "3d"]);
    const presentation = oneOf(field(viewport, "presentation"), ["foreground", "covered", "hidden", "not-applicable"]);
    const width = field(viewport, "width"), height = field(viewport, "height");
    const area = Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0 ? width * height : null;
    const native = await nativeState();
    const platform = oneOf(field(native, "platform"), ["macos", "windows", "linux"]);
    const renderState = kind !== "pcb" ? "not-applicable" : presentation === "covered" ? "covered" :
      presentation === "hidden" ? "paused" : oneOf(field(gpu, "state"),
        ["gpu", "2d", "paused", "context-lost", "memory-limit", "disabled", "error"]);
    return reportText({
      format: "waffle-diagnostics",
      schemaVersion: 1,
      applicationVersion: version,
      host: {kind: G.WaffleHost ? "desktop" : "browser", platform,
        architecture: oneOf(field(native, "architecture"), ["arm64", "x64"]),
        availableDisplays: oneOf(field(native, "displayCount"), ["one", "two", "three-or-more"])},
      viewport: {
        kind, presentation, windowVisible: visible, efficiencyActive,
        cssArea: band(area, [500000, 1200000, 2500000], ["small", "medium", "large", "very-large"]),
        pixelRatio: band(Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : null,
          [1.25, 1.75, 2.5], ["near-1", "near-1.5", "near-2", "above-2"])
      },
      boardRenderer: {
        preference: oneOf(field(preference, "preference"), ["auto", "gpu", "2d"]),
        webgl2: oneOf(field(preference, "capability"), ["disabled", "available", "unavailable", "software"]),
        renderState, retainedContexts: count(field(gpu, "contexts")), contextLosses: count(field(gpu, "losses")),
        warmupPending: flag(field(gpu, "warmupPending")), activeParkedScenes: count(field(gpu, "parkedScenes")),
        activeEstimatedGpuBytes: band(field(gpu, "activeBytes"), MIBS, MIB_WORDS),
        activeViewWork: gpuWork(kind === "pcb" ? field(gpu, "work") : null)
      },
      performance: {
        canvasMainThreadP95: timing("drawCpuP95"),
        controlWheelToDrawP95: timing("wheelToDrawP95"),
        editCommitMainThreadP95: timing("commitCpuP95"),
        editFollowUpMainThreadP95: timing("followUpCpuP95"),
        animationCallbackIntervalP95: timing("callbackIntervalP95"),
        displayPresentedFps: "not-measured",
        systemCpuUtilization: "not-measured",
        activity: activity ?? {version: 1, recording: false, rows: []}
      },
      recordedEditorFailures: failures,
      serviceFailures: serviceFailures(),
      heldInMemory: held(),
      rendererTerminations: counts(field(native, "rendererTerminations"), TERMINATION_FIELDS)
    });
  }
  // The report's summary, in words; the report itself stays as written.
  const WORDS = {browser: "Browser", desktop: "Desktop", macos: "macOS", windows: "Windows", linux: "Linux", one: "One", two: "Two",
    "three-or-more": "Three or more", home: "Home", pcb: "PCB", schematic: "Schematic", drawing: "Drawing", panel: "Panel", "3d": "3D"};
  const FAILURES = {javascriptErrors: "JavaScript errors", unhandledRejections: "Unhandled rejections", scriptLoadFailures: "Script load failures",
    autosaveFailures: "Autosave failures"};
  const BANDS = {one: "1", "two-to-four": "2–4", "five-or-more": "5 or more", unknown: "unknown"};
  const word = value => WORDS[value] || (value == null || value === "unknown" ? "Unknown" : String(value));
  function summary(report) {
    const failures = Object.entries(report.recordedEditorFailures).filter(([, band]) => band !== "none"), services = new Map();
    for (const row of report.serviceFailures ?? []) services.set(row.service, (services.get(row.service) ?? 0) + 1);
    return [["Version", report.applicationVersion?.join(".") ?? "Unknown"], ["Host", word(report.host.kind)], ["Platform", word(report.host.platform)],
      ["Architecture", word(report.host.architecture)], ["Displays", word(report.host.availableDisplays)], ["Viewport", word(report.viewport.kind)],
      ["Editor errors", failures.length ? failures.map(([key, band]) => FAILURES[key] + ": " + BANDS[band]).join(" · ") : "None"],
      ["Background work", services.size ? [...services].map(([service, n]) => service + ": " + n + (n === 1 ? " failure" : " failures")).join(" · ") : "None"]];
  }
  // Help › Troubleshooting › Crash diagnostics: the report's summary and the report, to copy (the primary) or save.
  async function diagnostics(A, host) {
    const K = globalThis.WaffleUIKit;
    let preview;
    const rows = K.el("div"), log = K.codeBlock("");
    log.setAttribute("aria-label", "Diagnostics report");
    const show = text => {
      preview = log.textContent = text;
      rows.replaceChildren(...summary(JSON.parse(text)).map(([caption, value]) => K.propRow(caption, value, {clip: true})));
    };
    const clear = K.button("Clear error counts", {variant: "quiet", size: "sm", disabled: true, run: () => {
      globalThis.WaffleDiagnostics?.clearFailures?.();
      const report = JSON.parse(preview);
      report.recordedEditorFailures = editorFailures();
      report.serviceFailures = serviceFailures();
      show(reportText(report));
    }});
    const json = K.section("Report (JSON)", {collapsible: true, open: false}, log);
    const actions = [
      {label: "Recover unsaved work…", role: "utility", run: () => { A.openBrowser(); }},
      {label: "Save report…", disabled: true, run: async () => {
        try { await globalThis.WaffleIO.exportFile("waffle-diagnostics.json", preview, {diagnostics: true}); }
        catch { host?.info?.("Could not save the diagnostics report"); }
        return false;
      }},
      {label: "Close", role: "dismiss"},
      {label: "Copy report", role: "primary", disabled: true, run: async () => {
        try { await navigator.clipboard.writeText(preview); }
        catch {
          // Without the clipboard API: the copy command, handed the report itself. The report is opened and selected,
          // so it can still be copied by hand.
          json.open = true;
          log.textContent = preview;
          getSelection().selectAllChildren(log);
          const put = event => { event.clipboardData.setData("text/plain", preview); event.preventDefault(); };
          document.addEventListener("copy", put);
          try {
            if (!read(() => document.execCommand?.("copy"))) {
              host?.info?.("Could not copy the diagnostics report");
              return false;
            }
          } finally { document.removeEventListener("copy", put); }
        }
        host?.info?.("Diagnostics report copied");
        return false;
      }}];
    const d = WaffleShell.dialog({scope: "app", title: "Crash diagnostics", frame: "banded", className: "diagnostics-dialog", labelWidth: 120, actions, body: [
      el("p", "Preview the report you can copy or save for a bug report. Editor errors and background failures cover today and the previous six UTC days. Frame monitor samples animation callbacks and elapsed operation times. System CPU utilisation is not measured."),
      K.section("Summary", {actions: [clear]}, rows), json], initialFocus: () => actions[2].button});
    const text = await report();
    if (!d.open) return d;
    show(text);
    const [, save, close, copy] = actions.map(action => action.button);
    copy.disabled = save.disabled = false;
    clear.disabled = !globalThis.WaffleDiagnostics?.clearFailures;
    // Focus moves from Close to the primary once there is a report to copy, unless the user moved it.
    if (document.activeElement === close) copy.focus({preventScroll: true});
    return d;
  }

  let bar = null, barAutosave = null, barHost = null;
  const activeWarnings = new Map();
  function renderWarning() {
    const top = [...activeWarnings.values()].at(-1);
    if (!top) { if (bar) WaffleToast.notice(null, bar); bar = barAutosave = barHost = null; return null; }
    barAutosave = top.autosave; barHost = top.host;
    if (!bar?.isConnected) {
      // A floating library notice over the canvas (shell/ui/components.css): dot, text, actions.
      bar = el("div", null, "ui-notice recover-warning"); bar.setAttribute("role", "alert");
      bar.dataset.floating = ""; bar.dataset.tone = "warning";
      const dot = el("span", null, "ui-dot"), actions = el("div", null, "ui-notice-actions");
      dot.setAttribute("aria-hidden", "true"); dot.dataset.tone = "warning";
      actions.append(button("Save project", () => barHost?.act?.("save"), "ui-button"),
        button("Recover…", () => globalThis.WaffleProjectWindowClient && globalThis.WaffleProjectWindowClient.isMirror() ? barHost?.act?.("recover") : browser(barAutosave, barHost), "ui-button"),
        button("Dismiss", () => hideWarning(), "ui-button"));
      bar.append(dot, el("span", "", "ui-notice-text recover-warning-text"), actions);
      WaffleToast.notice(bar);
    }
    bar.querySelector(".recover-warning-text").textContent = top.text;
    return bar;
  }
  function warning(A, host, text, owner = null) {
    activeWarnings.delete(owner);
    activeWarnings.set(owner, {autosave: A, host, text});
    return renderWarning();
  }
  function hideWarning(owner) {
    if (owner === undefined) activeWarnings.clear();
    else if (!activeWarnings.delete(owner)) return;
    renderWarning();
  }
  return Object.freeze({prompt, browser, diagnostics, warning, hideWarning, report});
})();
