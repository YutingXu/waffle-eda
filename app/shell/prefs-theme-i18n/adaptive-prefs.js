"use strict";
// WaffleAdaptivePrefs: Preferences › Adaptive page (self-registered, lazy-loaded).
// Controls the 6 adaptive.* switches, renders the plain-language local learning summary,
// and exposes Clear / Export habits / Import habits actions through the Preferences page api (the
// library's settings groups and rows), with zero custom CSS and zero idle CPU.
globalThis.WaffleAdaptivePrefs = (() => {
  const MASTER_KEY = "adaptive.enabled";
  const ROWS = Object.freeze([
    Object.freeze({
      key: "adaptive.enabled",
      master: true,
      label: "Enable adaptive processing",
      help: "Learn local interaction timing and workflow habits to hide latency and quiet noisy suggestions. Everything stays on this device.",
      keywords: "master toggle adaptive local device"
    }),
    Object.freeze({
      key: "adaptive.timing",
      label: "Interaction timing and speculation",
      help: "Measure drag pause-before-release and settle timing to run cancelable work ahead of commit.",
      keywords: "drag pause release settle speculative"
    }),
    Object.freeze({
      key: "adaptive.prewarm",
      label: "Predictive module warm-up",
      help: "Preload your most likely next tool during idle frames. Paused in Efficiency mode.",
      keywords: "prewarm preload prefetch idle efficiency"
    }),
    Object.freeze({
      key: "adaptive.suppression",
      label: "Adaptive hover dwell and quiet suggestions",
      help: "Hold route previews during fast cursor sweeps and back off when you dismiss suggestions.",
      keywords: "hover dwell sweep quiet suggestions route"
    }),
    Object.freeze({
      key: "adaptive.namingPrior",
      label: "Cross-project naming defaults",
      help: "Seed inline net name completion in new projects. Project and group conventions always take precedence.",
      keywords: "naming net completion prior conventions"
    }),
    Object.freeze({
      key: "adaptive.contextualSearch",
      label: "Context-aware quick search ranking",
      help: "Rank quick search results using your recent choices per document type and selection.",
      keywords: "quick search palette ranking contextual"
    })
  ]);
  const DEFAULTS = Object.freeze(
    globalThis.WaffleAdaptive?.PREF_DEFAULTS
      ? {...globalThis.WaffleAdaptive.PREF_DEFAULTS}
      : Object.fromEntries(ROWS.map(spec => [spec.key, true]))
  );
  const PREF_KEYS = Object.freeze(Object.keys(DEFAULTS));

  const SUMMARY_SECTIONS = Object.freeze(["timing", "transitions", "suppression", "naming", "frecency"]);
  const EMPTY_DOMAIN_LINE = /^(?:nothing learned yet\b|no .+ learned yet\b)/i;
  const PAGE_KEYWORDS = "adaptive personalisation preemptive speculative timing dwell hover habits naming search privacy reset clear";
  const PRIVACY_NOTE = "Local timing stays strictly on this device and is never exported. Design rules and project or group conventions always take precedence, and zero work runs while Waffle is idle.";
  const containerDisposers = new WeakMap();

  function summaryLines(adaptive) {
    if (!adaptive || typeof adaptive.describe !== "function") {
      return ["Adaptive processing is ready. Local timing and workflow habits appear here as you work."];
    }
    let raw;
    try { raw = adaptive.describe(); } catch { raw = null; }
    const out = [];
    const textOf = item => typeof item === "string"
      ? item.trim()
      : item && typeof item === "object" ? String(item.text || item.summary || item.label || "").trim() : "";
    const pushDomain = dom => {
      if (!dom || typeof dom !== "object") return;
      const title = String(dom.title || "").trim();
      for (const rawLine of Array.isArray(dom.lines) ? dom.lines : []) {
        const line = textOf(rawLine);
        if (!line || EMPTY_DOMAIN_LINE.test(line)) continue;
        const prefixed = title && line.toLowerCase().startsWith(title.toLowerCase() + ":");
        out.push(title && !prefixed ? title + ": " + line : line);
      }
    };
    const pushItem = item => {
      if (item && typeof item === "object" && Array.isArray(item.lines)) pushDomain(item);
      else { const s = textOf(item); if (s) out.push(s); }
    };

    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (SUMMARY_SECTIONS.some(k => Array.isArray(raw[k]))) {
        for (const key of SUMMARY_SECTIONS) {
          if (Array.isArray(raw[key])) for (const item of raw[key]) pushItem(item);
        }
        if (Array.isArray(raw.domains)) for (const dom of raw.domains) pushDomain(dom);
      } else {
        const list = Array.isArray(raw.lines) ? raw.lines : Array.isArray(raw.summary) ? raw.summary : null;
        if (list) {
          for (const item of list) pushItem(item);
          if (Array.isArray(raw.domains)) for (const dom of raw.domains) pushDomain(dom);
        } else {
          for (const [key, v] of Object.entries(raw)) {
            if (key === "domains" && Array.isArray(v)) for (const dom of v) pushDomain(dom);
            else if (Array.isArray(v)) for (const item of v) pushItem(item);
            else pushItem(v);
          }
        }
      }
    } else if (Array.isArray(raw)) {
      for (const item of raw) pushItem(item);
    } else if (typeof raw === "string") {
      pushItem(raw);
    }
    return out;
  }

  function renderPage(container, prefs, api) {
    const P = prefs || globalThis.WafflePrefs;
    const d = container?.ownerDocument || globalThis.document;
    if (!container || !d) return () => {};

    const prevDispose = containerDisposers.get(container);
    if (prevDispose) try { prevDispose(); } catch {}

    const {el} = api;
    const findDialog = () => container.closest?.("dialog") || null;
    const dialogStatus = () => {
      const dlg = findDialog();
      if (!dlg || typeof dlg.querySelector !== "function") return null;
      try {
        const direct = dlg.querySelector(":scope > .prf-status");
        if (direct) return direct;
      } catch {}
      return dlg.querySelector(".prf-status") || null;
    };
    let disposed = false;
    let fallbackStatus = null;
    let learnedGroup = null;
    const status = (msg, bad) => {
      if (disposed) return;
      let target = dialogStatus();
      if (!target) {
        if (findDialog()) return;
        if (!msg && !fallbackStatus) return;
        if (!fallbackStatus && learnedGroup) {
          fallbackStatus = el("p", "ui-status-line prf-status");
          fallbackStatus.setAttribute("role", "status");
          learnedGroup.append(fallbackStatus);
        }
        target = fallbackStatus;
      }
      if (!target) return;
      target.textContent = msg || "";
      if (bad) target.dataset.tone = "danger";
      else delete target.dataset.tone;
    };

    const prefOn = key => {
      const v = P?.get?.(key);
      return v === undefined ? DEFAULTS[key] !== false : v !== false;
    };

    const switchesGroup = api.group(container, "Adaptive and preemptive processing");
    const inputs = new Map();

    const syncSwitches = () => {
      const masterOn = prefOn(MASTER_KEY);
      for (const [key, input] of inputs) {
        input.checked = prefOn(key);
        if (key !== MASTER_KEY) input.disabled = !masterOn;
        // A reset from outside the row (Restore defaults, another window) hides the row's own Reset.
        input.closest?.(".ui-settings-row")?.setModified?.(input.checked !== (DEFAULTS[key] !== false));
      }
    };

    for (const spec of ROWS) {
      const input = api.row(switchesGroup, spec.key, spec.label, spec.help, {keywords: spec.keywords + " adaptive"});
      input.dataset.prefKey = spec.key;
      input.addEventListener?.("change", syncSwitches);
      inputs.set(spec.key, input);
    }
    syncSwitches();

    // An action needs the adaptive module; each one reports what it did in the window's status line.
    const active = need => {
      const A = globalThis.WaffleAdaptive;
      if (A && typeof A[need] === "function") return A;
      status("Adaptive processing is not active yet.", true);
      return null;
    };
    const exportHabits = async () => {
      const A = active("exportHabits");
      if (!A) return;
      try {
        const raw = A.exportHabits();
        const text = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
        const exportFile = globalThis.WaffleIO?.exportFile;
        if (typeof exportFile !== "function") {
          status("File export is not available.", true);
          return;
        }
        const saved = await exportFile("waffle-adaptive-habits.json", text);
        if (disposed) return;
        if (saved === false) return;
        status("Adaptive habits exported.");
      } catch (e) {
        if (disposed) return;
        status(e.message, true);
      }
    };
    const importHabits = async () => {
      const A = active("importHabits");
      if (!A) return;
      try {
        const file = await globalThis.WaffleIO?.pickFile?.([".json"], {doc: d});
        if (disposed) return;
        const text = file?.text ? await file.text() : typeof file === "string" ? file : null;
        if (disposed) return;
        if (!text) return;
        A.importHabits(text);
        refresh();
        status("Adaptive habits imported.");
      } catch (e) {
        if (disposed) return;
        status(e.message, true);
      }
    };
    learnedGroup = api.group(container, "Learned locally", {note: PRIVACY_NOTE, actions: [
      api.headAction("Export habits…", exportHabits, "Save learned workflow habits as JSON. Device-local timing is never exported."),
      api.headAction("Import habits…", importHabits, "Load a previously exported adaptive habits JSON file.")]});
    learnedGroup.dataset.search = "learned locally timing hit rate transitions suppression naming priors routing habits summary export import habits privacy";

    // What has been learned, or the empty state in its place.
    const list = el("ul", "ui-list");
    list.dataset.layout = "stacked";
    list.setAttribute("role", "list");
    const none = api.kit().empty({title: "Nothing learned yet", text: "Local timing and workflow habits appear here as you work."});
    learnedGroup.append(list, none);

    const refresh = () => {
      if (disposed) return;
      const lines = summaryLines(globalThis.WaffleAdaptive);
      list.replaceChildren(...lines.map(line => el("li", null, line)));
      list.hidden = !lines.length;
      none.hidden = !!lines.length;
    };
    refresh();

    api.actionRow(learnedGroup, "Timing data", "Clear timing data", () => {
      const A = active("clear");
      if (!A) return;
      try {
        A.clear("timing");
        refresh();
        status("Local timing data cleared.");
      } catch (e) {
        status(e.message, true);
      }
    }, {help: "Clear locally measured drag and hover timing without forgetting workflow habits.", search: "clear timing data"});
    api.actionRow(learnedGroup, "All learned data", "Clear all learned data…", async () => {
      const A = active("clear");
      if (!A) return;
      try {
        if (globalThis.WaffleShell?.dialog) {
          const accept = "Clear all learned data";
          const warning = globalThis.WaffleShell.dialog({
            title: "Clear all learned data?",
            scope: "app",
            body: [el("p", null, "Clear all locally measured timing, workflow habits, naming priors, and registered adaptive domains? Your preferences and projects are kept.")],
            actions: [
              {label: "Cancel", default: false},
              {label: accept, variant: "danger", default: false}
            ]
          });
          const choice = await warning.done;
          if (disposed) return;
          if (choice !== accept) return;
        }
        A.clear("all", {includeDomains: true});
        refresh();
        status("All locally learned adaptive data cleared.");
      } catch (e) {
        if (disposed) return;
        status(e.message, true);
      }
    }, {help: "Clear all locally learned timing, workflow habits, and registered adaptive domains.", search: "clear all learned data reset"});

    // Zero-leak reactive subscriptions: unsubscribe on disconnect, dialog close, or discarded search probe.
    let stopAdaptive = null;
    let stopPrefs = null;
    let boundDlg = null;
    const activeDialog = () => list.closest?.("dialog") || findDialog();
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (boundDlg?.removeEventListener) {
        try { boundDlg.removeEventListener("close", dispose); } catch {}
      }
      boundDlg = null;
      try { stopAdaptive?.(); } catch {}
      try { stopPrefs?.(); } catch {}
      stopAdaptive = null;
      stopPrefs = null;
      if (containerDisposers.get(container) === dispose) containerDisposers.delete(container);
    };
    const isAlive = () => {
      if (disposed || list.isConnected === false) return false;
      const dlg = activeDialog();
      if (dlg && dlg.open === false) return false;
      return true;
    };
    const bindDialogClose = () => {
      if (disposed || boundDlg) return;
      const dlg = activeDialog();
      if (dlg?.addEventListener) {
        boundDlg = dlg;
        dlg.addEventListener("close", dispose, {once: true});
      }
    };
    let refreshQueued = false;
    let refreshEpoch = 0;
    const flushRefresh = () => {
      refreshEpoch++;
      refreshQueued = false;
      refresh();
    };
    const scheduleRefresh = () => {
      if (refreshQueued || disposed) return;
      refreshQueued = true;
      const epoch = refreshEpoch;
      const run = () => {
        if (!refreshQueued || epoch !== refreshEpoch) return;
        refreshQueued = false;
        if (!isAlive()) { dispose(); return; }
        bindDialogClose();
        refresh();
      };
      if (typeof queueMicrotask === "function") queueMicrotask(run);
      else Promise.resolve().then(run);
    };
    const onAdaptive = ev => {
      if (!isAlive()) { dispose(); return; }
      bindDialogClose();
      if (ev?.type === "clear" || ev?.type === "import") flushRefresh();
      else scheduleRefresh();
    };
    const onPref = () => {
      if (!isAlive()) { dispose(); return; }
      bindDialogClose();
      syncSwitches();
      refresh();
    };

    const adaptive = globalThis.WaffleAdaptive;
    if (typeof adaptive?.onChange === "function") stopAdaptive = adaptive.onChange(onAdaptive);
    if (typeof P?.on === "function") stopPrefs = P.on("adaptive.", onPref);
    containerDisposers.set(container, dispose);
    bindDialogClose();
    if (typeof queueMicrotask === "function") {
      queueMicrotask(() => {
        if (disposed) return;
        if (!isAlive()) { dispose(); return; }
        bindDialogClose();
      });
    }

    return dispose;
  }

  function registerPage(prefs) {
    const P = prefs || globalThis.WafflePrefs;
    if (!P?.registerPage) return null;
    return P.registerPage({
      id: "adaptive",
      title: "Adaptive",
      order: 2.7,
      follows: true,
      keywords: PAGE_KEYWORDS,
      render: (c, api) => renderPage(c, P, api)
    });
  }

  registerPage();
  return Object.freeze({PREF_KEYS, DEFAULTS, ROWS, renderPage, registerPage});
})();

if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptivePrefs;
