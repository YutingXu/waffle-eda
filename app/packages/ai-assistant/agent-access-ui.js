"use strict";
// Activity, Access views, and credential / local-CLI pinning actions for the Agent view (WaffleAgentAccessUI).
globalThis.WaffleAgentAccessUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const t = G.WaffleI18n.define({"agentAccess.connected": "Connected", "agentAccess.changed": "Changed on disk", "agentAccess.again": "Connect again…",
    "agentAccess.confined": "{names} {count, plural, one {works} other {work}} with Waffle's tools only and {count, plural, one {sees} other {see}} no files or commands.",
    "agentAccess.account": "{name} also tells its model the email address of your account, and has no setting to stop that."});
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

  const changed = new Set(); // agents whose program was not the one that the user connected, until it is chosen again or forgotten
  async function runLocalCliAction(host, refresh, adapter, fn) {
    if (!hasDesktopAgent() || !adapter) return;
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    try {
      const result = await fn();
      if (result !== null) changed.delete(adapter.id);
      if (result === null || owner && !owner()) return;
      await refresh();
      return true;
    } catch (error) {
      if (!owner || owner()) host()?.info?.(error.message);
    }
  }

  /** Answers true once the user has connected the program. */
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
    const d = G.WaffleShell.dialog({className: "agent-dialog",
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
    const tone = {answered: undefined, stale_source: "warning", cancelled: undefined, permission_denied: "warning"};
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
    const d = G.WaffleShell.dialog({className: "agent-dialog",
      title: "Clear AI activity?",
      body: [K.el("p", null, "This removes the request log for this project on this computer.")],
      actions: [
        {label: "Cancel", role: "dismiss"},
        {label: "Clear", role: "primary", variant: "danger", run: async () => { if (owner && !owner()) return; await applyCmd("butter.ai.clear-activity", {}); }}
      ]
    });
    if (await d.done === "Clear" && (!owner || owner())) onRefresh();
  }

  // The rest of what a row can do, behind its ⋯, so that a row shows its name, its state and one action at most.
  const rowMenu = (name, entries) => G.WaffleNavCommon.actionMenu(K.iconButton("more", "More for " + name, {size: "sm"}), entries);

  /** What Waffle cannot turn off in these agents, or nothing for the ones that have Waffle's tools only. */
  function ownTools(adapters) {
    const open = adapters.filter(a => !a.confined).map(a => a.label);
    return open.length ? open.join(" and ") + (open.length > 1 ? " also keep their" : " also keeps its") + " own tools, settings and hooks, which Waffle cannot turn off." : "";
  }

  const confined = adapters => { const shut = adapters.filter(a => a.confined).map(a => a.label); return shut.length ? t("agentAccess.confined", {names: G.WaffleAgentView.listed(shut), count: shut.length}) : ""; };

  const account = adapters => adapters.filter(a => a.tellsAccount).map(a => t("agentAccess.account", {name: a.label})).join(" ");

  /** The agents that this computer has and those that are connected, as ai-ui.js offers them. */
  async function localReadiness(Adapters) {
    const desktopAgent = hasDesktopAgent(), detected = new Map(), localProviders = [];
    let localPlatform = "macos", localTools = {};
    if (!desktopAgent) return {desktopAgent, localPlatform, localTools, detected, localProviders};
    const listing = await G.WaffleHost.agentList().catch(() => null); // silent: probe
    if (listing && typeof listing === "object") {
      localPlatform = listing.platform || "macos";
      localTools = listing.tools && typeof listing.tools === "object" ? listing.tools : {};
    }
    const adapters = Adapters ? Adapters.list() : [];
    const unpinned = adapters.filter(a => !localTools[a.id]);
    const probed = await Promise.all(unpinned.map(a =>
      G.WaffleHost.agentProbe(Adapters.candidatePaths(a.id, localPlatform)).catch(() => []) // silent: probe
    ));
    unpinned.forEach((a, idx) => {
      const hit = Array.isArray(probed[idx]) ? probed[idx][0] : null;
      if (hit) detected.set(a.id, hit);
    });
    for (const a of adapters) {
      if (!localTools[a.id]) continue;
      localProviders.push({
        id: "local:" + a.id, label: a.label + " (Local)", kind: "local",
        agentId: a.id, adapter: a, pinned: localTools[a.id], hosts: [], credential: false, proposals: true
      });
    }
    return {desktopAgent, localPlatform, localTools, detected, localProviders};
  }

  /** The first page while no agent is connected: what one is here for, and how to connect it. */
  function connectPage({host, refresh, state, adapters: Adapters, setTab}, code) {
    if (code === "none") return K.empty({title: "No AI provider",
      text: "Providers come from extensions. Install one, then allow it for this project.",
      actions: [K.button("Extensions…", {size: "sm", run: () => G.WaffleExtensions?.openManager?.()})]});
    const hit = code === "local-detected" ? [...state.detected.entries()].map(([id, path]) => ({adapter: Adapters.get(id), path})).find(x => x.adapter) : null;
    if (hit) return G.WaffleAgentView.page({title: "Connect " + hit.adapter.label,
      text: "It is on this computer. Connected, it can read the open design, answer questions about it and suggest changes that you review. " + [ownTools([hit.adapter]), account([hit.adapter])].filter(Boolean).join(" "),
      actions: [K.button("Connect " + hit.adapter.label + "…", {variant: "primary", run: () => pinLocalCli(host, refresh, hit.adapter, hit.path)}),
        K.button("Other agents", {variant: "quiet", run: () => setTab("access")})],
      hint: "Found at " + hit.path});
    return G.WaffleAgentView.page({title: "Connect an agent",
      text: state?.desktopAgent
        ? "An agent reads the open design, answers questions about it and suggests changes that you review. Waffle works with Claude Code, Codex and other agents that you install on this computer."
        : "An agent reads the open design, answers questions about it and suggests changes that you review. Local agents run in the desktop app; here, connect one over MCP.",
      actions: [...(state?.desktopAgent ? [K.button("Choose an agent", {variant: "primary", run: () => setTab("access")})] : []),
        K.button("Connect over MCP…", {variant: state?.desktopAgent ? "quiet" : "primary", run: () => host()?.act?.("mcp")})],
      hint: "AI providers from extensions are turned on in Preferences."});
  }

  // What is connected first, then what this computer has, then the rest by name.
  function renderLocalCliSection({state, adapters, host, refresh, connectAgain}) {
    const snippet = adapters ? adapters.mcpSnippet({platform: state?.localPlatform, mcpServerPath: G.WaffleHost?.mcpServerPath || ""}) : "";
    const copyBtn = K.button("Copy MCP configuration", {size: "sm", run: () => copyText(host, snippet, "Copied the MCP configuration.")});
    if (!state?.desktopAgent) {
      return K.section("Agents on this computer", {foot: [copyBtn],
        note: "Agents run inside the Waffle desktop app. Here, connect a client of your own over MCP."});
    }
    const all = adapters ? adapters.list() : [], tools = state.localTools || {}, rows = [], missing = [];
    const anyConnected = all.some(a => tools[a.id]);
    for (const adapter of all) {
      const pinned = tools[adapter.id], found = state.detected?.get(adapter.id), choose = () => pinLocalCli(host, refresh, adapter);
      if (pinned) rows.unshift(K.row({
        title: adapter.label, detail: (changed.has(adapter.id) ? t("agentAccess.changed") : t("agentAccess.connected")) + " · " + (pinned.resolvedPath || pinned.path), role: "listitem", reveal: false,
        actions: [...(changed.has(adapter.id) ? [K.button(t("agentAccess.again"), {size: "sm", run: () => connectAgain(adapter)})] : []), rowMenu(adapter.label, [{label: "Choose another program…", run: choose}, {label: "Forget", run: () => forgetLocalCli(host, refresh, adapter)}])]
      }));
      else if (found) rows.push(K.row({
        title: adapter.label, detail: "Found at " + found, role: "listitem", reveal: false,
        actions: [K.button("Connect…", {size: "sm", variant: anyConnected ? "secondary" : "primary", run: () => pinLocalCli(host, refresh, adapter, found)})]
      }));
      else missing.push(adapter);
    }
    const section = K.section("Agents on this computer", {foot: [copyBtn]});
    const foot = section.lastElementChild;
    if (rows.length) foot.before(K.list(rows, {role: "list", label: "Agents on this computer"}));
    if (missing.length) {
      const others = K.section(rows.length ? "Other agents" : "Agents Waffle works with", {quiet: true, level: 4, collapsible: true, open: !rows.length},
        K.list(missing.map(a => K.row({title: a.label, detail: "Not found. Install it and run " + a.loginCmd, role: "listitem", reveal: false,
          actions: [K.button("Choose…", {variant: "quiet", size: "sm", run: () => pinLocalCli(host, refresh, a)})]})), {role: "list", label: "Other agents"}));
      foot.before(others);
    }
    foot.before(K.el("p", "ui-section-note", [confined(all), ownTools(all), account(all)].filter(Boolean).join(" ") + " Waffle checks an agent's program before every run. It never changes the agent's settings or reads its sign-in."));
    return section;
  }

  // The trust mode in full: the same choice as in the composer, with what each one means.
  function renderTrust({trust, trustModes, setTrustMode}) {
    return K.section("What an agent may do", {}, K.radioGroup(trustModes.map(([value, label, detail]) => ({value, label, detail})),
      {value: trust, label: "Trust mode", onChange: v => void setTrustMode(v)}));
  }

  async function renderAccess(ctx) {
    const {hasButter, state, tools, maxSelection, applyCmd, host, refresh} = ctx;
    const out = [];
    if (!hasButter()) {
      out.push(renderLocalCliSection(ctx), renderTrust(ctx), K.section("Providers", {}, K.empty({text: "AI providers from extensions are off. Turn them on in Preferences."})));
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
          actions.push(rowMenu(provider.label, [{label: "Replace key…", run: () => configure(ctx, provider.id)}, {label: "Forget key…", run: () => forget(ctx, provider.id)}]));
        } else if (key.state === "unavailable") { words = null; fault = K.badge("Keychain unavailable", "warning"); }
        else { words = "No key"; actions.push(K.button("Add key…", {size: "sm", run: () => configure(ctx, provider.id)})); }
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
    out.push(renderLocalCliSection(ctx), renderTrust(ctx));
    out.push(K.section("Providers", {}, providerRows.length ? providers : K.empty({text: "No provider is installed. Providers come from extensions."})));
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
      note: "For providers, in this project on this computer. A request shares the open document, up to " +
        maxSelection + " selected objects, what that provider was asked before in the thread and what is allowed here. Nothing is sent until you choose Ask."
    },
    allow, K.section("Read tools", {quiet: true, level: 4}, toolGroup,
      ...(queryOff ? [K.el("p", "ui-section-note", "Design queries are turned off in this profile's settings.")] : [])),
    K.section("Suggested edits", {quiet: true, level: 4}, propose,
      ...(canPropose ? [] : [K.el("p", "ui-section-note", "Suggested edits need a provider with the propose edits permission.")]))));
    return out;
  }

  return Object.freeze({renderActivity, renderAccess, configure, changed, pinLocalCli, localReadiness, connectPage, copyText, hasDesktopAgent});
})();
