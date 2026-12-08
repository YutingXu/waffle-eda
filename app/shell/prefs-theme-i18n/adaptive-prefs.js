"use strict";
// WaffleAdaptivePrefs: Preferences › Adaptive page (self-registered, lazy-loaded).
// Controls the 6 adaptive.* switches, renders the plain-language local learning summary,
// and exposes Clear / Export habits / Import habits actions using only standard UI library
// (.prf-* / .ui-*) controls with zero custom CSS and zero idle CPU.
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
      label: "Context-aware Quick Search ranking",
      help: "Rank Quick Search results using your recent choices per document type and selection.",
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
  let groupSeq = 0;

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
    return out.length ? out : ["Nothing learned yet. Local timing and workflow habits appear here as you work."];
  }

  function renderPage(container, prefs, api = {}) {
    const P = prefs || globalThis.WafflePrefs;
    const d = container?.ownerDocument || globalThis.document;
    if (!container || !d) return () => {};

    const prevDispose = containerDisposers.get(container);
    if (prevDispose) try { prevDispose(); } catch {}

    const el = (tag, cls, text) => {
      if (typeof api?.el === "function") return api.el(tag, cls, text);
      const node = d.createElement(tag);
      if (cls) node.className = cls;
      if (text != null) node.textContent = String(text);
      return node;
    };
    const makeGroup = (parent, title) => {
      if (typeof api?.group === "function") return api.group(parent, title);
      const sec = el("section", "prf-group ui-settings-group");
      const heading = el("h3", "prf-heading ui-settings-group-title", title);
      heading.id = "prf-adaptive-group-" + ++groupSeq;
      sec.setAttribute("aria-labelledby", heading.id);
      const card = el("div", "prf-card");
      sec.append(heading, card);
      parent.append(sec);
      return card;
    };
    const makeButton = (text, fn, title) => {
      if (typeof api?.button === "function") return api.button(text, fn, null, title);
      const b = el("button", "ui-button", text);
      b.type = "button";
      b.onclick = fn;
      if (title) b.title = title;
      return b;
    };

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
    let actionsRow = null;
    const status = (msg, bad) => {
      if (disposed) return;
      let target = dialogStatus();
      if (!target) {
        if (findDialog()) return;
        if (!msg && !fallbackStatus) return;
        if (!fallbackStatus && actionsRow) {
          fallbackStatus = el("p", "ui-status-line prf-status");
          fallbackStatus.setAttribute("role", "status");
          actionsRow.append(fallbackStatus);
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

    // Group 1: Adaptive & preemptive processing
    const switchesGroup = makeGroup(container, "Adaptive & preemptive processing");
    const inputs = new Map();

    const syncSwitches = () => {
      const masterOn = prefOn(MASTER_KEY);
      for (const [key, input] of inputs) {
        const on = prefOn(key);
        input.checked = on;
        if (key !== MASTER_KEY) input.disabled = !masterOn;
        const rowEl = input.closest?.(".prf-row");
        const restore = rowEl?.querySelector?.(".prf-reset");
        if (restore) {
          const modified = on !== (DEFAULTS[key] !== false);
          restore.hidden = !modified;
          rowEl.toggleAttribute?.("data-modified", modified);
        }
      }
    };

    for (const spec of ROWS) {
      let input;
      if (typeof api?.row === "function") {
        input = api.row(switchesGroup, spec.key, spec.label, spec.help, {keywords: spec.keywords + " adaptive"});
        input.dataset.prefKey = spec.key;
        input.addEventListener?.("change", syncSwitches);
      } else {
        const id = "prf-" + spec.key.replace(/\W/g, "-");
        const wrap = el("div", "prf-row prf-check");
        wrap.dataset.search = (spec.label + " " + spec.help + " " + spec.key + " " + spec.keywords + " adaptive").toLowerCase();

        input = el("input", "ui-switch");
        input.type = "checkbox";
        input.setAttribute("role", "switch");
        input.id = id;
        input.dataset.prefKey = spec.key;
        input.checked = prefOn(spec.key);
        input.onchange = () => {
          try {
            P?.set?.(spec.key, !!input.checked);
            status("");
          } catch (e) {
            status(e.message, true);
          }
          syncSwitches();
        };

        const label = el("label", "ui-switch-row");
        label.htmlFor = id;
        label.append(input, el("span", null, spec.label));

        const help = el("small", "prf-help", spec.help);
        help.id = id + "-help";
        input.setAttribute("aria-describedby", help.id);

        wrap.append(label, help);
        switchesGroup.append(wrap);
      }
      inputs.set(spec.key, input);
    }
    syncSwitches();

    // Group 2: Learned locally
    const learnedGroup = makeGroup(container, "Learned locally");

    const summaryRow = el("div", "prf-row prf-link");
    summaryRow.dataset.search = "learned locally timing hit rate transitions suppression naming priors routing habits summary";
    const list = el("ul", "ui-list");
    list.dataset.layout = "stacked";
    list.setAttribute("role", "list");
    summaryRow.append(list);
    learnedGroup.append(summaryRow);

    const refresh = () => {
      if (disposed) return;
      const lines = summaryLines(globalThis.WaffleAdaptive);
      if (typeof list.replaceChildren === "function") {
        list.replaceChildren(...lines.map(line => el("li", null, line)));
      } else {
        list.textContent = "";
        for (const line of lines) list.append(el("li", null, line));
      }
    };
    refresh();

    actionsRow = el("div", "prf-row prf-link");
    actionsRow.dataset.search = "clear timing learned data export import habits privacy reset";
    const bar = el("div", "prf-inline-actions");

    bar.append(
      makeButton("Clear timing data", () => {
        const A = globalThis.WaffleAdaptive;
        if (!A || typeof A.clear !== "function") {
          status("Adaptive processing is not active yet.", true);
          return;
        }
        try {
          A.clear("timing");
          refresh();
          status("Local timing data cleared.");
        } catch (e) {
          status(e.message, true);
        }
      }, "Clear locally measured drag and hover timing without forgetting workflow habits."),
      makeButton("Clear all learned data…", async () => {
        const A = globalThis.WaffleAdaptive;
        if (!A || typeof A.clear !== "function") {
          status("Adaptive processing is not active yet.", true);
          return;
        }
        try {
          if (globalThis.WaffleShell?.dialog) {
            const accept = "Clear All Learned Data";
            const warning = globalThis.WaffleShell.dialog({
              title: "Clear all learned data?",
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
      }, "Clear all locally learned timing, workflow habits, and registered adaptive domains."),
      makeButton("Export habits…", async () => {
        const A = globalThis.WaffleAdaptive;
        if (!A || typeof A.exportHabits !== "function") {
          status("Adaptive processing is not active yet.", true);
          return;
        }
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
      }, "Save learned workflow habits as JSON. Device-local timing is never exported."),
      makeButton("Import habits…", async () => {
        const A = globalThis.WaffleAdaptive;
        if (!A || typeof A.importHabits !== "function") {
          status("Adaptive processing is not active yet.", true);
          return;
        }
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
      }, "Load a previously exported adaptive habits JSON file.")
    );

    const note = el("p", "prf-note", PRIVACY_NOTE);
    actionsRow.append(bar, note);
    learnedGroup.append(actionsRow);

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
      keywords: PAGE_KEYWORDS,
      render: (c, api) => renderPage(c, P, api)
    });
  }

  registerPage();
  return Object.freeze({PREF_KEYS, DEFAULTS, ROWS, renderPage, registerPage});
})();

if (typeof module !== "undefined") module.exports = globalThis.WaffleAdaptivePrefs;
