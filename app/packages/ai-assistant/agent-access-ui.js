"use strict";
// Activity, Access views, and credential / local-CLI pinning actions for Agent Workbench (WaffleAgentAccessUI).
globalThis.WaffleAgentAccessUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const smBtn = (label, run, opts = {}) => K.button(label, {variant: "quiet", size: "sm", run, ...opts});
  const hasDesktopAgent = () => !!(G.WaffleHost?.agentAvailable && typeof G.WaffleHost.agentList === "function");

  function copyText(host, text, label = "Copied to clipboard.") {
    const clip = G.navigator?.clipboard;
    if (clip && typeof clip.writeText === "function") {
      clip.writeText(String(text)).then(() => host()?.info?.(label), () => host()?.info?.("Unable to write to the clipboard."));
    } else {
      host()?.info?.("Clipboard is unavailable here.");
    }
  }

  async function runLocalCliAction(host, refresh, adapter, fn) {
    if (!hasDesktopAgent() || !adapter) return;
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    try {
      const result = await fn();
      if (owner && !owner()) return;
      if (result !== null) await refresh();
    } catch (error) {
      if (!owner || owner()) host()?.info?.(error.message);
    }
  }

  const pinLocalCli = (host, refresh, adapter, detectedPath) => runLocalCliAction(host, refresh, adapter, () =>
    G.WaffleHost.agentChoose({id: adapter.id, name: adapter.label, ...(detectedPath ? {path: detectedPath} : {})})
  );
  const forgetLocalCli = (host, refresh, adapter) => runLocalCliAction(host, refresh, adapter, () => G.WaffleHost.agentForget(adapter.id));

  async function configure({host, credential, getState, render}, provider) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const res = await credential(provider, "configure");
    const st = getState();
    if ((owner && !owner()) || !st) return;
    st.credentials.set(provider, res);
    render();
  }

  async function forget({host, credential, getState, render}, provider) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const d = G.WaffleShell.dialog({
      scope: "app", title: "Forget this key?",
      body: [K.el("p", null, "The key is removed from the system keychain. Requests to this provider stop until you add a key again.")],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Forget", role: "primary", variant: "danger"}]
    });
    if (await d.done !== "Forget") return;
    if (owner && !owner()) return;
    await credential(provider, "forget");
    const st = getState();
    if ((owner && !owner()) || !st) return;
    st.credentials.set(provider, {state: "missing"});
    render();
  }

  async function renderActivity({hasButter, readCmd, applyCmd, state, host, maxLog, onRefresh}) {
    if (!hasButter()) return [K.empty({text: "Enable AI providers to record request activity."})];
    const requests = (await readCmd("butter.ai.activity")).requests.slice().reverse();
    const names = new Map((state?.providers ?? []).map(p => [p.id, p.label]));
    const clear = smBtn("Clear…", () => confirmClear({applyCmd, host, onRefresh}), {disabled: !requests.length});
    const head = K.section("Recent requests", {
      actions: [K.count(requests.length, {label: requests.length + " of " + maxLog + " kept"}), clear],
      note: requests.length >= maxLog ? "Full: the oldest request is dropped as each new one is added."
        : "The last " + maxLog + " requests for this project, kept on this computer. Prompts and answers are shortened and redacted; keys and raw tool data are never kept."
    });
    if (!requests.length) { head.append(K.empty({text: "No requests yet for this project."})); return [head]; }
    const tone = {answered: "success", stale_source: "warning", cancelled: undefined, permission_denied: "warning"};
    const label = {answered: "Answered", stale_source: "Out of date", permission_denied: "Not allowed", cancelled: "Stopped"};
    const rows = requests.map(r => {
      const fields = new Set((r.readTools ?? []).flatMap(t => t.fields ?? []));
      const rowsRead = (r.readTools ?? []).reduce((n, t) => n + t.rows, 0);
      const detail = [WaffleNavCommon.when(r.at), WaffleI18n.plural(r.readTools?.length ?? 0, "tool"), WaffleI18n.plural(fields.size, "field"), WaffleI18n.plural(rowsRead, "row")].join(" · ");
      const row = K.row({title: r.promptExcerpt || "(empty)", detail, meta: K.badge(label[r.result] ?? "Failed", r.result in tone ? tone[r.result] : "danger"), role: "listitem"});
      row.title = [detail, names.get(r.provider) ?? r.provider, r.answerExcerpt].filter(Boolean).join("\n");
      return row;
    });
    head.append(K.list(rows, {role: "list", label: "Recent requests"}));
    return [head];
  }

  async function confirmClear({applyCmd, host, onRefresh}) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const d = G.WaffleShell.dialog({
      title: "Clear AI activity?",
      body: [K.el("p", null, "This removes the request log for this project on this computer.")],
      actions: [
        {label: "Cancel", role: "dismiss"},
        {label: "Clear", role: "primary", variant: "danger", run: async () => { if (owner && !owner()) return; await applyCmd("butter.ai.clear-activity", {}); }}
      ]
    });
    if (await d.done === "Clear" && (!owner || owner())) onRefresh();
  }

  function renderLocalCliSection({state, adapters, host, refresh}) {
    const snippet = adapters ? adapters.mcpSnippet({platform: state?.localPlatform, mcpServerPath: G.WaffleHost?.mcpServerPath || ""}) : "";
    const copyBtn = smBtn("Copy external MCP config", () => copyText(host, snippet, "Copied external MCP config snippet (mcp/server.py)."));
    if (!state?.desktopAgent) {
      return K.section("Local CLI agents", {actions: [copyBtn]},
        K.notice({
          tone: "info", title: "Desktop app only.",
          text: "Auto-detected local CLIs run inside the Waffle desktop app. Copy the MCP config to connect an external client."
        }));
    }
    const rows = (adapters ? adapters.list() : []).map(adapter => {
      const pinned = state.localTools?.[adapter.id], detectedPath = state.detected?.get(adapter.id);
      if (pinned) {
        return K.row({
          title: adapter.label, detail: pinned.resolvedPath || pinned.path, meta: K.badge("Pinned", "success"),
          actions: [smBtn("Change…", () => pinLocalCli(host, refresh, adapter)), smBtn("Forget", () => forgetLocalCli(host, refresh, adapter))], reveal: false, role: "listitem"
        });
      }
      if (detectedPath) {
        return K.row({
          title: adapter.label, detail: detectedPath, meta: K.badge("Detected", "accent"),
          actions: [smBtn("Pin…", () => pinLocalCli(host, refresh, adapter, detectedPath), {variant: "primary"}), smBtn("Choose…", () => pinLocalCli(host, refresh, adapter))], reveal: false, role: "listitem"
        });
      }
      return K.row({
        title: adapter.label, detail: 'Install and run "' + adapter.loginCmd + '"', meta: K.badge("Not found"),
        actions: [smBtn("Choose…", () => pinLocalCli(host, refresh, adapter))], reveal: false, role: "listitem"
      });
    });
    return K.section("Local CLI agents", {
      actions: [copyBtn],
      note: "Pinned binaries are verified by SHA-256 before every launch. Waffle never edits your CLI's global config files or reads its auth files."
    }, K.list(rows, {role: "list", label: "Local CLI agents"}));
  }

  async function renderAccess(ctx) {
    const {hasButter, state, tools, maxSelection, applyCmd, host, refresh} = ctx;
    const out = [];
    if (!hasButter()) {
      out.push(renderLocalCliSection(ctx), K.empty({text: "Enable AI providers in Preferences to also manage extension providers."}));
      return out;
    }
    const p = state.policy, butterProviders = state.providers.filter(pr => pr.kind !== "local");
    const providerRows = butterProviders.map(provider => {
      const key = state.credentials.get(provider.id);
      // The panel is narrow: what is in order stands in the row's second line, and only a fault takes a badge.
      const actions = []; let words = "No key needed", fault;
      if (provider.credential) {
        if (key.state === "saved") {
          words = "Key in keychain";
          actions.push(smBtn("Replace…", () => configure(ctx, provider.id)), smBtn("Forget", () => forget(ctx, provider.id)));
        } else if (key.state === "unavailable") { words = null; fault = K.badge("Keychain unavailable", "warning"); }
        else { words = "No key"; actions.push(smBtn("Add key…", () => configure(ctx, provider.id))); }
      }
      const detail = [words, provider.hosts.length ? provider.hosts.join(", ") : "Runs on this computer"].filter(Boolean).join(" · ");
      const row = K.row({title: provider.label, detail, meta: fault, actions, reveal: false, role: "listitem"});
      row.title = provider.label + "\n" + detail;
      return row;
    });
    for (const e of state.pending) {
      providerRows.push(K.row({
        title: e.name, detail: "Waiting for approval in extensions",
        actions: [smBtn("Review…", () => G.WaffleExtensions?.openManager?.())], reveal: false, role: "listitem"
      }));
    }
    const providers = K.list(providerRows, {role: "list", label: "Providers"});
    delete providers.dataset.columns;
    providers.dataset.wrap = "";
    out.push(K.section("Providers", {}, providerRows.length ? providers : K.empty({text: "No provider is installed. Providers come from extensions."})));
    out.push(renderLocalCliSection(ctx));
    const setPolicy = next => applyCmd("butter.ai.set-policy", next).then(() => refresh(), error => host().info(error.message));
    const allow = K.switchRow("Allow AI requests for this project", {
      checked: p.allowed,
      onChange: on => setPolicy({allowed: on, tools: on ? p.tools : [], proposeEdits: false})
    });
    const queryOff = !U.enabled("query");
    const toolChecks = tools.map(([id, label]) => K.checkbox(label, {
      checked: p.tools.includes(id), disabled: !p.allowed || (id === "query" && queryOff),
      onChange: on => setPolicy({allowed: true, tools: on ? [...p.tools, id] : p.tools.filter(t => t !== id), proposeEdits: p.proposeEdits})
    }));
    const canPropose = butterProviders.some(provider => provider.proposals);
    const propose = K.switchRow("Allow suggested edits", {
      checked: p.proposeEdits, disabled: !p.allowed || !canPropose,
      onChange: on => setPolicy({allowed: true, tools: p.tools, proposeEdits: on})
    });
    const toolGroup = K.el("div", "intel-checks");
    toolGroup.setAttribute("role", "group"); toolGroup.setAttribute("aria-label", "Read tools");
    toolGroup.append(...toolChecks);
    out.push(K.section("This project", {
      note: "Applies to this project on this computer. A request shares only the active document, up to " +
        maxSelection + " selected objects and the tools allowed here. Nothing is sent until you choose Ask."
    },
    allow, K.section("Read tools", {quiet: true, level: 4}, toolGroup,
      ...(queryOff ? [K.el("p", "ui-section-note", "Design queries are turned off in this profile's settings.")] : [])),
    K.section("Suggested edits", {quiet: true, level: 4}, propose,
      ...(canPropose ? [] : [K.el("p", "ui-section-note", "Suggested edits need a provider with the propose edits permission.")]))));
    return out;
  }

  return Object.freeze({renderActivity, renderAccess, configure, pinLocalCli, copyText});
})();
