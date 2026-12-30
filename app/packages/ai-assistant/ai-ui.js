"use strict";
// The Agent view (WaffleAskUI): a dockable, floatable, tear-off WaffleToolSurface that reads like a page. One header
// row (the thread, the agent workspace, a new thread, More), the conversation, and one composer that holds what is
// attached, the trust mode, the agent and Ask. A wide view adds the list of threads. Persistent per-project threads,
// @ and # completion, canvas region snips, sandboxed artifacts, the live inspection halo, local CLI agents over native
// --mcp-stdio and the canvas preview of a suggested change. agent-view.js sets the text, agent-change.js takes a suggested
// change from its preview to its receipt; this file owns the session.
globalThis.WaffleAskUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const Overlay = G.WaffleAgentOverlay, Bridge = G.WaffleAgentBridge;
  const NDJSON = G.WaffleNDJSONStream, Adapters = G.WaffleCLIAdapters;
  const Artifact = G.WaffleAgentArtifact, Store = G.WaffleAgentStore, Snip = G.WaffleAgentSnip, Brief = G.WaffleAgentBrief, AccessUI = G.WaffleAgentAccessUI, View = G.WaffleAgentView;
  const host = () => G.WaffleNavHost;
  const isMirrorWindow = () => G.WaffleProjectWindowClient?.isMirror?.() === true;
  const hasDesktopAgent = () => !!(G.WaffleHost?.agentAvailable && typeof G.WaffleHost.agentList === "function");
  const hasButter = () => !!G.WaffleButterEditor && G.WaffleButter.state("ai")?.enabled === true;
  const applyCmd = (id, args) => {
    if (!G.WaffleButterEditor) throw Object.assign(Error("AI provider bridge is not active."), {code: "unsupported_command"});
    return G.WaffleButterEditor.apply(id, args);
  };
  const readCmd = async (id, args = {}) => (await G.WaffleButter.run(id, args, {mode: "read"})).result;
  const findingBounds = at => [at[0] - 1, at[1] - 1, at[0] + 1, at[1] + 1];
  const TOOLS = [["query", "Design queries"], ["inspect_component", "Selected components"], ["run_erc", "ERC findings"],
    ["run_drc", "DRC findings"], ["evaluate_calculation", "Selected calculations"], ["compare_revisions", "Revision comparison"],
    ["list_library", "Library search"], ["project_history", "Project history"]];
  const toolName = id => TOOLS.find(([key]) => key === id)?.[1] ?? id;
  const MAX_SELECTION = 8, MAX_ANSWER = 4000, MAX_LOG = 40;
  let handle = null, surfaceCtx = null, ui = null, tab = "ask", trust = "review", followAgent = false, workspaceMode = "eda";
  let writeConfirmed = false, confirmingWrite = false, savedEdaLayout = null, state = null, serial = 0, loadedScopeKey = null, loadSeq = 0;
  let bridgeSession = null, offBridge = null, offAgentEvents = null, offHost = [], openDocument = null;
  let mentionMenu = null, mentionItems = [], mentionIndex = 0, mentionAnchor = null, streamWindow = null, placed = 0, saveTimer = 0;
  let threads = [], activeThreadId = null, providerId = null, askClicked = false, clockTimer = 0;
  const startedAt = new WeakMap();
  const turns = [], queue = [], attachments = [], activeLocalTurns = new Map();
  // The trust modes and what each lets an agent do, in the words of the menu and of Access.
  const TRUST = [["read", "Read", "Looks at the design and never changes it.", "Read: looks at the design, never changes it"],
    ["review", "Review", "Suggests changes. You apply them.", "Review: suggests changes, you apply them"],
    ["write", "Write", "Applies each answer's changes by itself, as one Undo step.", "Write: applies its changes by itself"]];
  const {agentName} = View;
  const currentScopeKey = () => Store.scopeKey(host());
  const isOpen = () => !!(handle && handle.isOpen());
  const isWorking = () => turns.some(t => t.status === "working");
  const isBusy = () => isWorking() || turns.some(t => t.applying);
  const writeLockMessage = () => Bridge.writeLockReason(host()?.project?.(), host())?.message || null;
  const accessCtx = () => ({hasButter, state, tools: TOOLS, maxSelection: MAX_SELECTION, adapters: Adapters, applyCmd, host, refresh, credential, getState: () => state, render,
    trust, trustModes: TRUST, setTrustMode});

  function syncAppBarButton() {
    const btn = G.document?.getElementById("agent-open");
    if (btn) btn.setAttribute("aria-pressed", String(isOpen()));
  }

  function blockIfWorking(verb) {
    if (!isWorking()) return false;
    host()?.info?.("Stop the active request before " + verb + ".");
    return true;
  }

  async function setTrustMode(next) {
    if (next !== "read" && next !== "review" && next !== "write") return;
    if (next === "write") {
      const reason = writeLockMessage();
      if (reason) { host()?.info?.(reason); render(); return; }
      if (!writeConfirmed) {
        if (confirmingWrite) { render(); return; }
        confirmingWrite = true;
        const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
        try {
          const yes = await G.WaffleShell.confirm("In Write mode the agent's changes are applied by themselves at the end of each answer, as one Undo step. Released revisions and locked objects stay protected.",
            {title: "Allow changes?", confirmLabel: "Allow changes"});
          if (!yes || (owner && !owner()) || writeLockMessage()) {
            render();
            return;
          }
          writeConfirmed = true;
        } finally {
          confirmingWrite = false;
        }
      }
    }
    trust = next;
    scheduleSaveThread();
    render();
  }

  // ------------------------------------------------------------------ persistent threads (IndexedDB)
  const makeThread = scope => Store.createThreadRecord(scope, {trustMode: trust});
  const activeThread = () => threads.find(t => t.id === activeThreadId) || null;

  function cancelSaveTimer() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
  }

  function snapshotActiveThread() {
    if (!threads.length) {
      const rec = makeThread(currentScopeKey());
      threads = [rec];
      activeThreadId = rec.id;
    } else if (!activeThread()) {
      activeThreadId = threads[0].id;
    }
    const thr = activeThread(); // stored where it belongs, also when the project or draft has just changed
    thr.turns = turns.slice();
    if (ui?.input) thr.draftText = unsent();
    thr.trustMode = trust;
    thr.title = Store.deriveTitle(turns, thr.title || "New thread");
    return {...thr, turns: thr.turns.slice()};
  }

  async function persistSnapshot(snap, {checkRetention = false} = {}) {
    const saved = await Store.saveThread(snap, {checkRetention}).catch(() => { /* silent: optional-cache */ return null; });
    if (!saved) return;
    if (saved.persistError) host()?.info?.(saved.persistError);
    const live = threads.find(t => t.id === snap.id && t.scopeKey === snap.scopeKey);
    if (live) {
      live.title = saved.title;
      live.updatedAt = saved.updatedAt;
      if (isOpen()) renderThreadList();
    }
  }

  function persistActiveThread(opts) {
    cancelSaveTimer();
    return persistSnapshot(snapshotActiveThread(), opts);
  }

  function scheduleSaveThread() {
    cancelSaveTimer();
    const snap = snapshotActiveThread();
    saveTimer = setTimeout(() => { saveTimer = 0; void persistSnapshot(snap); }, 220);
  }

  /** The project or draft of the thread goes: what runs ends with what it wrote, the thread is stored, and Write ends. */
  function leaveThread() {
    cancelAllLocalTurns();
    for (const turn of turns) if (turn.status === "working") failTurn(turn, "cancelled");
    if (activeThread()) void persistActiveThread(); else cancelSaveTimer();
    queue.length = 0;
    writeConfirmed = false;
    if (trust === "write") trust = "review";
  }

  function activateThread(thr) {
    activeThreadId = thr.id;
    queue.length = 0; // what waited was stored with its own thread
    turns.splice(0, turns.length, ...(thr.turns || []));
    attachments.length = 0;
    Overlay.clearAll();
    setDraft(thr.draftText || "");
    Change.refit();
    restate();
    render();
  }

  async function loadThreadsForScope(force = false) {
    const scope = currentScopeKey();
    if (!force && scope === loadedScopeKey) return;
    if (loadedScopeKey != null) leaveThread();
    const seq = ++loadSeq;
    loadedScopeKey = scope;
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const loaded = await Store.listThreads(scope).catch(() => { /* silent: optional-cache */ return []; });
    if (seq !== loadSeq || (owner && !owner()) || currentScopeKey() !== scope) return;
    threads = loaded.length ? loaded : [makeThread(scope)];
    activateThread(threads[0]);
  }

  async function selectThread(id) {
    if (!id || id === activeThreadId || blockIfWorking("switching threads")) return;
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const scope = currentScopeKey();
    await persistActiveThread();
    if ((owner && !owner()) || currentScopeKey() !== scope) return;
    const next = threads.find(t => t.id === id);
    if (next) activateThread(next);
  }

  async function newThread() {
    if (blockIfWorking("starting a new thread")) return;
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const scope = currentScopeKey();
    await persistActiveThread({checkRetention: true});
    if ((owner && !owner()) || currentScopeKey() !== scope) return;
    const rec = makeThread(scope);
    threads.unshift(rec);
    activateThread(rec);
    ui?.input?.focus();
  }

  async function removeThread(id) {
    if (!id) return;
    if (id === activeThreadId && blockIfWorking("deleting this thread")) return;
    const target = threads.find(t => t.id === id);
    const turnCount = id === activeThreadId ? turns.length : (target?.turns?.length || 0);
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const scope = currentScopeKey();
    if (turnCount > 0) {
      const yes = await G.WaffleShell.confirm("This permanently removes its " + turnCount + (turnCount === 1 ? " saved turn" : " saved turns") + " from local storage.",
        {title: "Delete this thread?", confirmLabel: "Delete", danger: true});
      if (!yes || (owner && !owner()) || currentScopeKey() !== scope) return;
    }
    cancelSaveTimer();
    await Store.deleteThread(id);
    if ((owner && !owner()) || currentScopeKey() !== scope) return;
    threads = threads.filter(t => t.id !== id);
    if (!threads.length) {
      const fresh = makeThread(scope);
      threads = [fresh];
      activateThread(fresh);
      return;
    }
    if (activeThreadId === id) activateThread(threads[0]);
    else renderThreadList();
  }

  const threadTitle = thr => (thr?.id === activeThreadId && turns.length ? Store.deriveTitle(turns) : thr?.title) || "New thread";
  function threadEntries() {
    return [...threads.map(thr => ({label: threadTitle(thr), radio: true, checked: thr.id === activeThreadId, run: () => void selectThread(thr.id)})),
      "-", {label: "New thread", icon: "plus", run: () => void newThread()}];
  }

  function renderThreadList() {
    if (!ui?.threadList) return;
    const d = surfaceCtx?.doc?.() || G.document;
    // Let K.list manage selection (no `run` on K.row) so inner Delete icon buttons never nest inside a <button>.
    const rows = threads.map(thr => {
      const empty = thr.id === activeThreadId ? !turns.length : !thr.turns?.length;
      const delBtn = K.iconButton("delete", "Delete thread", {size: "sm", doc: d, run: e => { e.stopPropagation(); void removeThread(thr.id); }});
      const r = K.row({
        title: threadTitle(thr), detail: empty ? "Empty" : G.WaffleNavCommon.when(thr.updatedAt),
        selected: thr.id === activeThreadId, actions: threads.length > 1 ? [delBtn] : [], reveal: "hover", doc: d, role: "option"
      });
      r.dataset.threadId = thr.id;
      return r;
    });
    ui.threadList.replaceChildren(K.list(rows, {
      label: "Threads", doc: d,
      onSelect: row => { if (row?.dataset?.threadId) void selectThread(row.dataset.threadId); }
    }));
  }

  // ------------------------------------------------------------------ bridge & overlay coupling
  function resetBridge() {
    offBridge?.(); offBridge = null;
    bridgeSession?.clear();
    bridgeSession = null;
    G.WaffleAgentDraft?.rest();
  }

  function ensureBridge() {
    const h = host();
    if (!h) return null;
    Overlay.attach(h);
    if (bridgeSession) return bridgeSession;
    bridgeSession = Bridge.createSession(h, {trustMode: () => trust});
    offBridge = bridgeSession.on(ev => {
      if (ev.type === "canvas_highlight") {
        Overlay.setInspectionHalo({docId: ev.docId, itemIds: ev.itemIds, net: ev.net, bounds: ev.bounds, followAgent});
      } else if (ev.type === "proposal_staged" && ev.proposal) {
        Overlay.setProposalPreview(ev.proposal, null, {tone: "accent"});
      } else if (ev.type === "artifact_created" && ev.artifact) {
        const live = [...turns].reverse().find(t => t.status === "working");
        if (!live) return;
        if (!Array.isArray(live.artifacts)) live.artifacts = [];
        live.artifacts.push(ev.artifact);
        scheduleStreamRender();
        scheduleSaveThread();
        if (ev.artifact.placement === "pane") void Artifact.openPane(ev.artifact, widgetLinks());
      }
    });
    return bridgeSession;
  }

  /** The open problems of a document as Messages lists them, the most severe first. */
  function activeFindings(doc) {
    const h = host(), id = (doc || h?.doc?.())?.id, {RANK} = G.WaffleFindings;
    if (!id) return [];
    return (G.WaffleChecks?.violations({docs: [id], merge: true}) || []).sort((a, b) => RANK[a.severity] - RANK[b.severity])
      .map(v => G.WaffleChecks.brief(v, {doc: id, unit: h.units?.()}));
  }

  // ------------------------------------------------------------------ readiness
  async function readLocalReadiness() {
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

  async function readiness() {
    const local = await readLocalReadiness();
    if (!hasButter()) {
      return {
        providers: local.localProviders, policy: {allowed: false, tools: [], proposeEdits: false},
        pending: [], credentials: new Map(), butterOff: true, ...local
      };
    }
    const X = G.WaffleExtensions;
    const [{providers: butterProviders}, policy] = await Promise.all([readCmd("butter.ai.providers"), readCmd("butter.ai.policy")]);
    const pending = (X?.list?.() ?? []).filter(e => {
      const perms = X.permissions?.(e.id);
      return perms?.declared.includes("ai:provider") && (!perms.live["ai:provider"] || !e.enabled) &&
        !butterProviders.some(p => p.id.startsWith(e.id + ":"));
    });
    const credentials = new Map();
    for (const p of butterProviders) {
      if (!p.credential) { credentials.set(p.id, {state: "none"}); continue; }
      credentials.set(p.id, state?.credentials.get(p.id) ?? await credential(p.id, "status"));
    }
    return {
      providers: [...local.localProviders, ...butterProviders.map(p => ({...p, kind: "butter"}))],
      policy, pending, credentials, butterOff: false, ...local
    };
  }

  async function credential(provider, operation) {
    try {
      const r = (await applyCmd("butter.ai.credential", {provider, operation})).result;
      if (!r.available) return {state: "unavailable"};
      if (r.cancelled) return state?.credentials.get(provider) ?? {state: "missing"};
      return {state: r.configured ? "saved" : "missing", maxBytes: r.maxBytes};
    } catch { return {state: "unavailable"}; } // silent: probe
  }

  const chosen = () => state?.providers.find(p => p.id === providerId) ?? state?.providers[0];

  function blocker() {
    if (isMirrorWindow()) return {code: "mirror"};
    if (!state) return {code: "loading"};
    const pick = chosen();
    if (pick?.kind === "local") return null;
    const hasDetected = !!(state.desktopAgent && state.detected?.size);
    if (state.butterOff) return hasDetected ? {code: "local-detected"} : {code: "butter-off"};
    if (!state.providers.length) return {code: state.pending.length ? "approval" : hasDetected ? "local-detected" : "none"};
    if (!state.policy.allowed) return {code: "opted-out"};
    const key = state.credentials.get(pick.id);
    if (key?.state === "unavailable") return {code: "keychain"};
    if (key?.state === "missing") return {code: "key"};
    return null;
  }

  // What keeps the composer shut, said beside it with the one action that opens it.
  function stateNotice() {
    const b = blocker(), specs = {
      mirror: () => ({tone: "info", title: "Secondary project window.", text: "Agents run in the main project window, so that only one window changes the design."}),
      approval: () => ({tone: "warning", title: "Approval required.", text: state.pending.map(e => e.name).join(", ") + " asks to act as an AI provider.", actions: [K.button("Review…", {size: "sm", run: () => G.WaffleExtensions?.openManager?.()})]}),
      "opted-out": () => ({tone: "info", title: "Not shared with AI.", text: "This project has not allowed AI requests.", actions: [K.button("Allow…", {size: "sm", run: () => setTab("access")})]}),
      keychain: () => ({tone: "warning", title: "Keychain unavailable.", text: "The system keychain did not answer for " + chosen().label + ".", actions: [K.button("Try again", {size: "sm", run: () => refresh(true)})]}),
      key: () => ({tone: "info", title: "Key needed.", text: chosen().label + " needs an API key in the system keychain.", actions: [K.button("Add key…", {size: "sm", run: () => AccessUI.configure(accessCtx(), chosen().id)})]})
    };
    if (needsAgent(b?.code) && turns.length) return K.notice({tone: "info", title: "No agent is connected.", actions: [K.button("Choose an agent", {size: "sm", run: () => setTab("access")})]});
    return b && specs[b.code] ? K.notice(specs[b.code]()) : null;
  }

  // Nothing to ask yet: the page says what an agent is here for and how to connect one. The composer waits.
  const needsAgent = code => code === "none" || code === "butter-off" || code === "local-detected";
  function connectPage(code) {
    if (code === "none") return K.empty({title: "No AI provider",
      text: "Providers come from extensions. Install one, then allow it for this project.",
      actions: [K.button("Extensions…", {size: "sm", run: () => G.WaffleExtensions?.openManager?.()})]});
    const hit = code === "local-detected" ? [...state.detected.entries()].map(([id, path]) => ({adapter: Adapters.get(id), path})).find(x => x.adapter) : null;
    if (hit) return View.page({title: "Connect " + hit.adapter.label,
      text: "It is on this computer. Connected, it can read the open design, answer questions about it and suggest changes that you review. " + AccessUI.ownTools([hit.adapter]),
      actions: [K.button("Connect " + hit.adapter.label + "…", {variant: "primary", run: () => AccessUI.pinLocalCli(host, refresh, hit.adapter, hit.path)}),
        K.button("Other agents", {variant: "quiet", run: () => setTab("access")})],
      hint: "Found at " + hit.path});
    return View.page({title: "Connect an agent",
      text: state?.desktopAgent
        ? "An agent reads the open design, answers questions about it and suggests changes that you review. Waffle works with Claude Code, Codex and other agents that you install on this computer."
        : "An agent reads the open design, answers questions about it and suggests changes that you review. Local agents run in the desktop app; here, connect one over MCP.",
      actions: [...(state?.desktopAgent ? [K.button("Choose an agent", {variant: "primary", run: () => setTab("access")})] : []),
        K.button("AI integration…", {variant: state?.desktopAgent ? "quiet" : "primary", run: () => host()?.act?.("mcp")})],
      hint: "AI providers from extensions are turned on in Preferences."});
  }

  // ------------------------------------------------------------------ workspace [EDA | Agent] mode
  function syncWorkspaceButton() {
    const on = workspaceMode === "agent", b = ui?.modeBtn;
    if (!b) return;
    b.setAttribute("aria-pressed", String(on));
    b.title = on ? "Back to the editor workspace" : "Agent workspace";
    b.setAttribute("aria-label", "Agent workspace");
  }
  async function setWorkspaceMode(next) {
    if (next !== "eda" && next !== "agent") return;
    const h = host(), focusMoved = h.watchFocus(), dock = G.WaffleDock ?? await G.WaffleLazy.need("WaffleDock");
    h.afterWait(focusMoved, () => applyWorkspaceMode(next, dock));
  }
  function applyWorkspaceMode(next, dock) {
    if (next === workspaceMode) { syncWorkspaceButton(); return; }
    const hState = isOpen() ? handle.hostState?.() : null;
    const keepDetached = hState?.host === "window" || hState?.host === "float";
    if (next === "agent") {
      const cur = dock.current?.();
      if (cur && cur.name !== "Agent") {
        const snap = dock.snapshot?.() || cur;
        savedEdaLayout = {...snap, open: dock.currentOpen?.() || []};
      }
      workspaceMode = "agent";
      dock.applyBuiltin?.("agent");
      if (isOpen() && !keepDetached) handle.dock?.("left");
    } else {
      workspaceMode = "eda";
      if (savedEdaLayout) dock.apply?.(savedEdaLayout, {name: savedEdaLayout.name});
      else dock.applyBuiltin?.("default");
      if (isOpen() && !keepDetached) handle.dock?.("right");
    }
    syncWorkspaceButton();
  }

  // ------------------------------------------------------------------ context chips, Region Snip & @/# completion
  // The draft from code: the field, its height and Ask follow it as they follow typing.
  function setDraft(text) {
    if (!ui?.input) return;
    ui.input.value = text;
    syncComposer();
  }
  /** What a figure asks for joins what is typed. What it asked before (instead) gives way, the user's own words stay. */
  function addRequest({text, instead}) {
    const now = ui.input.value;
    setDraft(instead && now.includes(instead) ? now.replace(instead, () => text) : [now.trimEnd(), text].filter(Boolean).join("\n"));
    scheduleSaveThread();
  }
  function startMention(mark) {
    const input = ui?.input;
    if (!input || input.disabled) return;
    const at = input.selectionStart ?? input.value.length, before = input.value.slice(0, at);
    const add = (before && !/\s$/.test(before) ? " " : "") + mark;
    input.focus();
    setDraft(before + add + input.value.slice(at));
    input.setSelectionRange(at + add.length, at + add.length);
    updateMentionMenu();
  }
  function attachEntries() {
    const n = Math.min(host()?.selection?.()?.length ?? 0, MAX_SELECTION);
    return [
      {label: n ? "Attach selection (" + n + ")" : "Attach selection", icon: "select", enabled: n > 0, run: attachSelection},
      "-",
      {label: "Mention a part, net or sheet", icon: "chip", run: () => startMention("@")},
      {label: "Add a design query", icon: "search", run: () => startMention("#")}
    ];
  }

  function addAttachment(item) {
    if (!item?.token) return;
    const duplicate = item.itemId
      ? attachments.some(a => a.itemId === item.itemId && a.docId === item.docId)
      : attachments.some(a => a.token.toLowerCase() === item.token.toLowerCase());
    if (duplicate) return;
    attachments.push(item);
    renderChips();
  }

  function removeAttachment(att) {
    const i = attachments.indexOf(att);
    if (i >= 0) attachments.splice(i, 1);
    renderChips();
  }

  function attachSelection() {
    const h = host();
    if (!h) return;
    h.putMoveBack?.();
    const doc = h.doc?.(), ids = (h.selection?.() || []).slice(0, MAX_SELECTION);
    if (!doc || !ids.length) { h.info?.("Select objects on the canvas first."); return; }
    for (const id of ids) {
      const item = doc.items?.find(row => row.id === id);
      if (!item) continue;
      const ref = item.ref || item.net || (item.kind + ":" + String(item.id).slice(-4));
      addAttachment({
        kind: item.kind === "part" ? "part" : item.net ? "net" : "item",
        token: "@" + ref, label: "@" + ref,
        icon: item.kind === "part" ? "chip" : item.net ? "netlabel" : "locate",
        docId: doc.id, itemId: item.id, net: item.net || null
      });
    }
  }

  function attachFinding(finding) {
    if (!finding) return;
    const token = Bridge.findingToken(finding);
    addAttachment({
      kind: "finding", token, label: finding.title || token.slice("@finding:".length),
      icon: "bolt", docId: finding.documentId ?? host()?.doc?.()?.id ?? null, summary: finding.text, finding
    });
    if (finding.at) {
      Overlay.setInspectionHalo({docId: finding.documentId ?? host()?.doc?.()?.id, bounds: findingBounds(finding.at), followAgent});
    }
  }

  function startRegionSnip() {
    const h = host();
    if (!h) return;
    if (Snip.isActive()) { Snip.cancel(); ui?.snipBtn?.setAttribute("aria-pressed", "false"); return; }
    ui?.snipBtn?.setAttribute("aria-pressed", "true");
    const finish = snip => {
      ui?.snipBtn?.setAttribute("aria-pressed", "false");
      if (snip) addAttachment(snip);
      ui?.input?.focus();
    };
    Snip.start(h, {onCapture: finish, onCancel: () => finish(null)});
  }

  function focusAttachment(att) {
    if (att.datasheetId && G.WaffleDatasheetReader?.openLink) void G.WaffleDatasheetReader.openLink({id: att.datasheetId, page: att.page || 1});
    else void go(targetOf(att));
  }

  function renderChips() {
    if (!ui?.chipsBar) return;
    const targetDoc = surfaceCtx?.doc?.();
    ui.chipsBar.replaceChildren(...attachments.map(att => K.chip(att.kind === "query" ? att.label : att.label.replace(/^@/, ""), {
      ...(att.thumb ? {thumb: att.thumb} : {icon: att.icon || "chip"}),
      title: att.finding?.text || att.summary || att.token, doc: targetDoc,
      onOpen: () => focusAttachment(att), onRemove: () => removeAttachment(att)
    })));
  }

  function closeMentionMenu() {
    if (mentionMenu) { mentionMenu.remove(); mentionMenu = null; point(null); }
    if (ui?.input) {
      ui.input.setAttribute("aria-expanded", "false");
      ui.input.removeAttribute("aria-activedescendant");
    }
    mentionItems = []; mentionIndex = 0; mentionAnchor = null;
  }

  // stepped: the user went to the row that is active. As they type, the first one is active of itself, and the view stays.
  function updateMentionMenu(stepped = false) {
    if (!ui?.input || ui.input.disabled) { closeMentionMenu(); return; }
    const val = ui.input.value, pos = ui.input.selectionStart ?? val.length;
    const prefix = val.slice(0, pos);
    const atHit = /(?:^|[^\w@])@([a-zA-Z0-9_.:/-]*)$/.exec(prefix);
    const hashHit = !atHit ? /(?:^|\s)#([^\s]{0,60})$/.exec(prefix) : null;
    if (!atHit && !hashHit) { closeMentionMenu(); return; }
    const h = host();
    const list = atHit
      ? Bridge.mentionCandidates(atHit[1], {project: h?.project?.(), doc: h?.doc?.(), findings: activeFindings()})
      : Bridge.queryCandidates(hashHit[1], {project: h?.project?.(), doc: h?.doc?.()});
    if (!list.length) { closeMentionMenu(); return; }
    const tokenLen = (atHit ? atHit[1] : hashHit[1]).length;
    mentionItems = list;
    mentionIndex = Math.min(mentionIndex, list.length - 1);
    mentionAnchor = {start: pos - tokenLen - 1, end: pos};
    const d = surfaceCtx?.doc?.() || G.document;
    if (!mentionMenu) {
      mentionMenu = K.el("div", "ui-select-list agent-mention-popup", null, d);
      mentionMenu.id = "agent-mention-list";
      mentionMenu.dataset.completion = "";
      mentionMenu.setAttribute("role", "listbox");
      mentionMenu.setAttribute("aria-label", atHit ? "Design mentions" : "Design queries");
      G.WaffleLayer.attach(mentionMenu, ui.input, {leave: closeMentionMenu});
    }
    const active = targetOf(list[mentionIndex]);
    View.mentionRows(mentionMenu, list, mentionIndex, {doc: d, onPick: applyMention, target: targetOf, point: (target, went) => point(target ?? active, went)});
    point(active, stepped);
    // It stands on the composer and is as wide, so it never covers what is typed or attached.
    const rect = ui.composer.getBoundingClientRect();
    mentionMenu.style.inlineSize = Math.round(rect.width) + "px";
    G.WaffleLayer.at(mentionMenu, Math.round(rect.left), Math.max(8, Math.round(rect.top - mentionMenu.offsetHeight - 4)));
    ui.input.setAttribute("aria-expanded", "true");
    ui.input.setAttribute("aria-activedescendant", "agent-mention-opt-" + mentionIndex);
  }

  function applyMention(item) {
    if (!ui?.input || !mentionAnchor || !item) return;
    const val = ui.input.value;
    setDraft(val.slice(0, mentionAnchor.start) + item.token + " " + val.slice(mentionAnchor.end));
    const cursor = mentionAnchor.start + item.token.length + 1;
    ui.input.setSelectionRange(cursor, cursor);
    addAttachment(item.kind === "finding" ? item : {...item, label: item.token});
    closeMentionMenu();
    scheduleSaveThread();
    ui.input.focus();
  }

  // ------------------------------------------------------------------ Ask view, cached artifacts & inline proposals
  // What goes with a question: the open document, what is selected and attached.
  function contextLine() {
    const doc = host()?.doc?.(), selection = host()?.selection?.() || [], parts = [doc?.name || "the open document"];
    if (selection.length) parts.push(selection.length > MAX_SELECTION ? MAX_SELECTION + " of " + selection.length + " selected objects" : View.plural(selection.length, "selected object"));
    if (attachments.length) parts.push(View.plural(attachments.length, "attachment"));
    if (pastTurns().length) parts.push("this thread");
    return View.listed(parts);
  }
  // How the agent may work with it: a provider has the read tools that Access allows, a local agent reads over MCP.
  function toolsLine() {
    const n = state?.policy?.tools?.length ?? 0;
    return chosen()?.kind === "local" ? "" : n ? View.plural(n, "read tool") : "no read tools";
  }
  const trustName = () => TRUST.find(([id]) => id === trust)[1];
  // What is named, in an answer, a widget, a problem, a mention or an attachment: {documentId, id | net | bounds}, or {url}.
  const markOf = t => ({docId: t.documentId, itemIds: t.ids ?? (t.id ? [t.ownerId ?? t.id] : []), net: t.net, bounds: t.bounds});
  const targetOf = ({docId, itemId, net, bounds, finding}) => itemId || net || bounds ? {documentId: docId, id: itemId, net: itemId ? undefined : net, bounds}
    : finding?.at ? {documentId: docId, bounds: findingBounds(finding.at)} : null;
  /** Marks what is pointed at in the view; it selects nothing. went: the views go to it, and back to where they were. */
  function point(named, went) {
    const target = View.locate(host(), named);
    Overlay.point(target && !target.url ? markOf(target) : null, went);
  }
  /** Goes to what is named: its document opens, and it is selected, marked and brought into view. Of several, what is in the design
   *  already is selected: the rest is still a suggestion. */
  async function go(named) {
    if (!named) return;
    const h = host(), owner = G.WaffleProjectSession.capture(h), target = View.locate(h, named);
    if (!target) { h.info(View.missing(named.ref || named.net)); return; }
    point(null);
    if (!target.url) await h.selectDocument(target.documentId); // the one that is left keeps the place it had before the look
    if (!owner()) return;
    Overlay.stay();
    if (target.ids) h.select(h.doc().items.filter(i => target.ids.includes(i.id)).map(i => i.id));
    else if ((target.id || target.net || target.url) && (await U.probe(target, {focus: !!target.url})).status !== "found") return;
    if (!target.url) Overlay.setInspectionHalo({...markOf(target), followAgent: !!(target.bounds || target.ids)});
  }
  const widgetLinks = () => ({guard: G.WaffleProjectSession.capture(host()), go, point});

  // On a phone the view covers the board, so the board is shown by folding the side bar that holds the view.
  const drawer = () => G.matchMedia?.("(max-width:620px)").matches ? ui?.body.closest("#navigator,#properties") : null;
  const covered = () => !!drawer() && !G.document.body.classList.contains("hide-" + (drawer().id === "navigator" ? "left" : "right"));
  const showView = () => handle?.reveal?.(false);
  /** The keyboard goes on where an action left it: to the last such control of the conversation. */
  function focusIn(selector, root = ui?.ask) {
    /** @type {HTMLElement | undefined} */ ([...(root?.querySelectorAll(selector) || [])].at(-1))?.focus({preventScroll: true});
  }
  const mine = () => !!G.document.activeElement?.closest?.(".agent-page,.agent-preview-bar");
  const Change = G.WaffleAgentChange.create({turns, isOpen, render, save: () => scheduleSaveThread(), settled: () => sendQueued(), locked: writeLockMessage, focusIn, mine, point, go, askAgain, drawer, covered, showView});

  function firstPage() {
    const h = host();
    return View.page({
      title: h?.doc?.()?.name || "This design", text: View.facts(h), prompts: blocker() ? [] : View.starters(h),
      onPrompt: q => { setDraft(q); ui.input.focus(); ui.input.setSelectionRange(q.length, q.length); }
    });
  }

  // The conversation, kept in place: a turn whose state is the same keeps its nodes, so a figure is never reloaded.
  function renderAsk() {
    const code = blocker()?.code, page = ui.ask;
    if (code === "loading") { View.reconcile(page, [{key: "loading", sig: "", build: () => K.statusLine("Checking providers…", {busy: true})}]); return; }
    if (needsAgent(code) && !turns.length) { View.reconcile(page, [{key: "connect", sig: code, build: () => connectPage(code)}]); return; }
    if (!turns.length) {
      const h = host(), sig = [h?.doc?.()?.id, h?.doc?.()?.name, (h?.selection?.() || []).join(), code, View.problemCount(h)].join("|");
      View.reconcile(page, [{key: "first", sig, build: firstPage}]);
      return;
    }
    View.reconcile(page, [{key: "log", sig: "", build: () => {
      const log = K.el("div", "ui-transcript intel-transcript");
      log.dataset.page = "";
      log.setAttribute("role", "log");
      log.setAttribute("aria-live", "polite");
      return log;
    }}]);
    const log = page.firstChild;
    View.reconcile(log, [...turns.map(turn => ({key: turn, sig: "", build: () => K.el("section", "ui-exchange")})),
      ...queue.map(next => ({key: next, sig: "", build: () => View.queued(next.text, () => { queue.splice(queue.indexOf(next), 1); render(); ui.input.focus(); })}))]);
    turns.forEach((turn, i) => View.reconcile(log.children[i], turnParts(turn)));
  }

  function turnParts(turn) {
    const parts = [], project = host()?.project?.(), working = turn.status === "working", sources = View.sourcesOf(turn.result?.citations, project, toolName);
    const add = (key, sig, build) => parts.push({key, sig: String(sig), build});
    add("question", "", () => View.question(turn.prompt));
    if (turn.context || turn.reads?.some(r => r.state !== "running")) add("activity", (turn.reads || []).map(r => r.state).join() + turn.status, was => {
      const names = sources.filter(s => s.citation.evidence?.tool === "inspect_component").map(s => s.name);
      const box = View.activity(turn, {project, names});
      if (was?.querySelector("details")?.open) box.open = true;
      return K.turn("tool", box, {label: box.localName === "p" ? "Shared" : "What it looked at"});
    });
    const text = working ? turn.streamText : turn.result?.text; // of a question that was stopped, the answer so far
    if (text) add("answer", turn.status + text.length, () => View.answer(text.slice(0, MAX_ANSWER), sources, {host: host(), go, point, live: working, label: agentName(turn.providerLabel)}));
    for (const art of turn.artifacts || []) add("figure " + art.id, "", () => figure(art));
    if (turn.status === "answered") answerParts(turn, sources, add);
    else if (!working) add("failure", turn.code, () => View.failure(turn, {again: askAgain, access: () => setTab("access"), copy: cmd => AccessUI.copyText(host, cmd, "Copied: " + cmd)}));
    else {
      const now = turn.loading ? "Loading the project…" : View.running(turn.reads, project) || (turn.streamText ? "Writing…" : "Asking " + agentName(turn.providerLabel) + "…");
      add("progress", now + followAgent, () => progressLine(turn, now));
    }
    return parts;
  }

  function progressLine(turn, text) {
    const line = K.statusLine(text, {busy: true}), time = K.el("span", "agent-elapsed");
    line.classList.add("agent-progress");
    time.setAttribute("aria-hidden", "true");
    line.append(time);
    tick(time);
    if (turn.kind === "local") line.append(K.iconButton("locate", "Follow on canvas", {size: "sm", pressed: followAgent, run: toggleFollow}));
    return line;
  }

  // How long the agent has been at it, once that is more than a moment. Kept for this session only.
  function tick(node = /** @type {HTMLElement | null | undefined} */ (ui?.ask.querySelector(".agent-elapsed"))) {
    clearTimeout(clockTimer);
    const turn = turns.find(t => t.status === "working"), s = turn && startedAt.has(turn) ? Math.round((Date.now() - startedAt.get(turn)) / 1000) : 0;
    if (!turn) return;
    if (node && s > 2) node.textContent = s < 60 ? s + " s" : Math.floor(s / 60) + " min " + s % 60 + " s";
    clockTimer = setTimeout(tick, 1000);
  }

  function figure(art) {
    const d = surfaceCtx?.doc?.() || G.document;
    try {
      return Artifact.renderInline(art, {doc: d, ...widgetLinks()});
    } catch (err) {
      return K.notice({tone: "warning", title: "Visual skipped.", text: err.message, doc: d});
    }
  }

  function answerParts(turn, sources, add) {
    const r = turn.result, notes = [];
    if (sources.length) add("sources", sources.length, () => View.sourceLine(sources, {go, point}));
    if ((r.text || "").length >= MAX_ANSWER) notes.push("Answer shortened at 4,000 characters.");
    if (r.citationsOmitted) notes.push(r.citationsOmitted + " more " + (r.citationsOmitted === 1 ? "source" : "sources") + " not shown (16 at most).");
    if (turn.partial) notes.push(turn.partial);
    if (notes.length) add("notes", notes.length, () => K.statusLine(notes.join(" "), {tone: "warning"}));
    if (r.proposal) add("change", [turn.proposal, !!turn.applying, !!turn.ghostHidden, turn.proposalError, turn.refused, turn.unfit], () => View.change(turn, host()?.project?.(), Change.acts));
    if (r.suggestionRefused) add("refused", "", () => K.section("Suggested change", {quiet: true}, K.notice({tone: "warning", title: "Left out.", text: r.suggestionRefused})));
  }

  // ------------------------------------------------------------------ unified turn settlement & local CLI runtime
  // What arrives is shown once a frame of the window that the view is in, and only the conversation is brought up to date.
  function scheduleStreamRender() {
    const w = surfaceCtx?.doc?.().defaultView || G;
    if (streamWindow === w) return;
    streamWindow = w;
    w.requestAnimationFrame(() => {
      if (streamWindow === w) streamWindow = null;
      if (ui && isOpen() && tab === "ask" && currentScopeKey() === loadedScopeKey) renderPage();
    });
  }

  function abortLocalTurn(turnId) {
    if (!turnId) return;
    activeLocalTurns.delete(turnId);
    G.WaffleHost?.agentCancel?.(turnId);
    bridgeSession?.clear();
  }

  function cancelAllLocalTurns() {
    // Also one that still waits for the project and has no program yet.
    for (const turn of turns) if (turn.kind === "local" && turn.status === "working") { failTurn(turn, "cancelled"); scheduleSaveThread(); }
    for (const turnId of [...activeLocalTurns.keys()]) abortLocalTurn(turnId);
  }

  function stopLocalAgentRuntime() {
    cancelAllLocalTurns();
    offAgentEvents?.(); offAgentEvents = null;
    streamWindow = null;
  }

  /** A question that ends without its answer keeps what was written, and what waited for it goes back to the field.
   *  detail: how the program told the failure. Some write it as an answer too, and that is not kept as one. */
  function failTurn(turn, code, detail = "") {
    const text = String(turn.streamText || "").replace(detail, "").trim();
    turn.status = "failed";
    turn.code = code;
    if (text && code !== "stale_source") turn.result = {status: "failed", text: text.slice(0, MAX_ANSWER), citations: []};
    returnQueue();
  }
  // What is typed and not asked: the questions that wait, then the field.
  const unsent = () => [...queue.map(q => q.text), ui?.input.value].filter(Boolean).join("\n");
  function returnQueue() {
    const text = unsent();
    if (queue.splice(0).length) setDraft(text);
  }
  /** Asks the next question that waits, once the answer before it has ended and its changes are in. */
  function sendQueued() {
    if (!queue.length || isBusy()) return;
    if (ready()) void send(queue.shift().text, !scrolledAway()); else { returnQueue(); render(); }
  }

  function settleTurn(turn, outcome) {
    const h = host(), wasAway = scrolledAway();
    if (outcome.ok) {
      const rawText = outcome.result?.text || "";
      if (rawText.includes("```")) {
        const extracted = Artifact.extractFencedArtifacts(rawText);
        if (extracted.artifacts.length) {
          outcome.result = {...outcome.result, text: extracted.text};
          if (!Array.isArray(turn.artifacts)) turn.artifacts = [];
          for (const art of extracted.artifacts) turn.artifacts.push(art);
        }
      }
      turn.result = {...outcome.result, text: (outcome.result?.text || "").slice(0, MAX_ANSWER)};
      turn.status = "answered";
      if (outcome.result?.proposal) {
        turn.proposal = "pending";
        turn.proposalBaseRevision = h?.authoredRevision?.() ?? h?.revision?.();
      }
      if (outcome.partial) turn.partial = outcome.partial;
    } else {
      bridgeSession?.clear();
      failTurn(turn, outcome.code || "provider_failed", outcome.detail);
      if (outcome.detail) turn.errorDetail = outcome.detail;
      if (outcome.loginCmd) turn.loginCmd = outcome.loginCmd;
    }
    Overlay.clearInspectionHalo();
    Change.preview();
    scheduleSaveThread();
    render();
    if (!wasAway) reveal(turn); // who has scrolled to read something else stays there
    void Change.arrived(turn, trust === "write" && turn.kind === "local" && !writeLockMessage()).then(sendQueued);
  }

  const isLiveLocalTurn = (turnId, entry) => !!(entry && activeLocalTurns.has(turnId) && entry.turn.status === "working" && entry.owner());
  const replyStaleMcp = ev => G.WaffleHost?.agentMcpReply?.(ev.requestId, {
    jsonrpc: "2.0", id: ev.message?.id ?? null, error: {code: -32001, message: "The active project or agent turn changed."}
  });

  function ensureAgentEventListener() {
    if (offAgentEvents || !hasDesktopAgent() || typeof G.WaffleHost.onAgentEvent !== "function") return;
    offAgentEvents = G.WaffleHost.onAgentEvent(ev => { handleAgentEvent(ev); });
  }

  async function handleAgentEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const entry = activeLocalTurns.get(ev.turnId);
    if (ev.type === "mcp_request") {
      if (!isLiveLocalTurn(ev.turnId, entry)) { replyStaleMcp(ev); return; }
      const bridge = ensureBridge();
      const toolCallName = ev.message?.method === "tools/call" ? String(ev.message?.params?.name || "mcp") : null;
      const call = toolCallName && Adapters.noteCall(entry.turn.reads, "mcp", {name: toolCallName, input: ev.message.params.arguments});
      if (call) scheduleStreamRender();
      const reply = bridge ? await bridge.handleRequest(ev.message, now => { if (call) { Object.assign(call, now); scheduleStreamRender(); } }) : {
        jsonrpc: "2.0", id: ev.message?.id ?? null, error: {code: -32603, message: "Live editor bridge unavailable."}
      };
      if (!isLiveLocalTurn(ev.turnId, entry)) { replyStaleMcp(ev); return; }
      if (call) { Adapters.endCall(call, !!(reply?.error || reply?.result?.isError)); scheduleStreamRender(); }
      G.WaffleHost?.agentMcpReply?.(ev.requestId, reply);
      return;
    }
    if (!entry) return;
    if (ev.type === "stdout" && typeof ev.text === "string") entry.parser.push(ev.text);
    else if (ev.type === "stderr" && typeof ev.text === "string" && entry.stderrBuf.length < 8192) {
      entry.stderrBuf += ev.text.slice(0, 8192 - entry.stderrBuf.length);
    } else if (ev.type === "exit") finishLocalTurn(entry, ev);
  }

  function reportAcpFailure(entry, message, code = null, notify = true) {
    if (!activeLocalTurns.has(entry.turnId)) return;
    entry.streamError = {code: code || Adapters.classifyMessage(message) || "provider_failed", message};
    if (notify) host()?.info?.(message);
    G.WaffleHost?.agentCancel?.(entry.turnId);
  }

  function sendAcpOrFail(entry, payload) {
    const p = G.WaffleHost?.agentSend?.(entry.turnId, payload);
    if (p && typeof p.then === "function") {
      p.then(
        ok => { if (ok === false) reportAcpFailure(entry, "The local CLI closed stdin during ACP handshake.", "provider_failed"); },
        error => {
          const msg = String(error?.message || "Failed to send ACP message.");
          host()?.info?.(msg);
          reportAcpFailure(entry, msg, "provider_failed", false);
        }
      );
    }
  }

  // An answer comes as pieces of a block (delta), whole blocks (message, which stands for the pieces before it) or both.
  // Every block stays, so that nothing that was read is taken away; a call to a tool ends the block before it.
  function addText(entry, {type, text = ""}) {
    if (type === "final" && (entry.blocks.length || entry.open)) return;
    if (type === "delta") entry.open += text;
    else { if (text.trim()) entry.blocks.push(text.trim()); entry.open = ""; }
    entry.turn.streamText = [...entry.blocks, entry.open.trim()].filter(Boolean).join("\n\n");
    scheduleStreamRender();
  }

  function handleParsedCliEvent(entry, parsed) {
    if (!parsed || entry.turn.status !== "working") return;
    if (parsed.text) addText(entry, parsed);
    else if (parsed.type === "tool_start") {
      if (entry.open) addText(entry, {type: "message", text: entry.open});
      Adapters.noteCall(entry.turn.reads, "cli", parsed);
      scheduleStreamRender();
    } else if (parsed.type === "tool_end") {
      const hit = entry.turn.reads.find(r => parsed.id && r.id === parsed.id) || entry.turn.reads.find(r => r.tool === parsed.name && r.state === "running");
      if (hit) Adapters.endCall(hit, parsed.isError, parsed.result);
      scheduleStreamRender();
    } else if (parsed.type === "acp_permission") {
      const verdict = Adapters.evaluateAcpPermission(parsed.params, {trustMode: trust});
      sendAcpOrFail(entry, Adapters.buildAcpPermissionReply(parsed.id, verdict.allow, verdict.optionId));
    } else if (parsed.type === "acp_response") {
      if (parsed.error) { reportAcpFailure(entry, String(parsed.error.message || "ACP request failed.")); return; }
      if (parsed.id === 1 && entry.acpPhase === "init") {
        entry.acpPhase = "new";
        sendAcpOrFail(entry, Adapters.buildAcpNewSession({id: 2, cwd: entry.scratchDir || "", mcpCommand: entry.mcpCommand || "", mcpArgs: entry.mcpArgs, mcpEnv: entry.mcpEnv}));
      } else if (parsed.id === 2 && entry.acpPhase === "new") {
        entry.acpPhase = "prompt";
        sendAcpOrFail(entry, Adapters.buildAcpPrompt({id: 3, sessionId: parsed.result?.sessionId || "default", text: entry.fullPrompt}));
      } else if (parsed.id === 3 && entry.acpPhase === "prompt") {
        entry.acpDone = true;
        G.WaffleHost?.agentCancel?.(entry.turnId);
      }
    } else if (parsed.type === "error") {
      entry.streamError = parsed;
    }
  }

  function finishLocalTurn(entry, exitEv) {
    activeLocalTurns.delete(entry.turnId);
    entry.parser.flush();
    const turn = entry.turn, h = host();
    if (turn.status !== "working") { Overlay.clearInspectionHalo(); render(); return; }
    if (!entry.owner()) { settleTurn(turn, {ok: false, code: "stale_source"}); return; }
    const hasStaged = !!bridgeSession?.hasSteps();
    const outcome = Adapters.resolveLocalTurnOutcome({
      exitEv, streamError: entry.streamError, stderrBuf: entry.stderrBuf,
      text: turn.streamText, hasStaged, acpDone: entry.acpDone, loginCmd: entry.adapter.loginCmd
    });
    if (!outcome.ok) { settleTurn(turn, outcome); return; }
    settleTurn(turn, {
      ok: true,
      result: {
        status: "answered", text: outcome.text, citations: [], proposalRevision: h?.authoredRevision?.() ?? h?.revision?.(),
        ...bridgeSession?.finish({tool: "agent." + entry.adapter.id, summary: "Suggested by " + entry.adapter.label})
      },
      partial: outcome.truncated ? "CLI output exceeded size cap and was truncated." : null
    });
  }

  async function sendLocal(turn, provider, promptToSend, owner) {
    const turnId = "turn-" + turn.token + "-" + Date.now();
    turn.turnId = turnId;
    turn.reads = [];
    turn.streamText = "";
    ensureBridge()?.begin();
    ensureAgentEventListener();
    const spec = Adapters.buildTurnSpec({agentId: provider.agentId, turnId, prompt: promptToSend});
    const entry = {
      turnId, turn, adapter: provider.adapter, owner, blocks: [], open: "", stderrBuf: "", streamError: null,
      acpPhase: provider.adapter.protocol === "acp" ? "init" : null, acpDone: false,
      fullPrompt: Adapters.composePrompt(provider.agentId, promptToSend), parser: null
    };
    entry.parser = NDJSON.create({
      onLine: obj => { for (const ev of Adapters.parseLine(provider.agentId, obj)) handleParsedCliEvent(entry, ev); },
      onError: ({line}) => { if (line && entry.stderrBuf.length < 8192) entry.stderrBuf += line + "\n"; } // a program may say in plain words why it stops
    });
    activeLocalTurns.set(turnId, entry);
    try {
      const started = await G.WaffleHost.agentStart(spec);
      if (!isLiveLocalTurn(turnId, entry)) {
        abortLocalTurn(turnId);
        if (turn.status === "working") settleTurn(turn, {ok: false, code: "stale_source"});
        return;
      }
      entry.scratchDir = started?.scratchDir || "";
      entry.mcpCommand = started?.mcpCommand || "";
      entry.mcpArgs = Array.isArray(started?.mcpArgs) ? started.mcpArgs : ["--mcp-stdio"];
      entry.mcpEnv = started?.mcpEnv;
      if (provider.adapter.protocol === "acp") sendAcpOrFail(entry, Adapters.buildAcpInit(1));
    } catch (error) {
      abortLocalTurn(turnId);
      if (turn.status !== "working") return;
      const msg = String(error?.message || "Failed to launch local CLI.");
      host()?.info?.(msg);
      settleTurn(turn, {ok: false, code: Adapters.classifyMessage(msg) || "provider_failed", detail: msg, loginCmd: provider.adapter.loginCmd});
    }
  }

  // What the chosen agent hears of the thread. A provider hears of its own questions only: what a local agent read may be
  // more than the project grants to a provider.
  const pastTurns = (provider = chosen()) => turns.filter(t => t.status !== "working" && (provider?.kind === "local" || t.provider === provider?.id));

  /** Tells each suggested change as the design has it now: Edit › Undo takes one back and Redo brings it back. redone: the
   *  revision after a Redo, which only brings back. */
  function restate(redone = null) {
    for (const [turn, state] of Brief.standing(turns, host().project())) {
      if (turn.proposal === state || redone != null && state !== "applied") continue;
      turn.proposal = state;
      if (redone != null) turn.appliedRevision = redone;
    }
  }

  /** The record of the thread and what the editor shows, as it goes out before a question. */
  function briefing(provider) {
    const h = host(), project = h.project(), doc = h.doc(), past = pastTurns(provider), chosenIds = new Set(h.selection().slice(0, MAX_SELECTION));
    restate();
    return Brief.context({turns: past, project, attachments, trust, ...(provider.kind === "local" && {doc, problems: View.problemCount(h),
      selection: chosenIds.size ? doc.items.filter(i => chosenIds.has(i.id)) : []})});
  }

  // ------------------------------------------------------------------ request
  const ready = () => !!ui?.input && !!chosen() && !blocker() && currentScopeKey() === loadedScopeKey;
  // What is asked goes out now or, while an answer or its changes are on their way, waits in sight until those are in.
  function ask(text) {
    if (!isBusy()) { void send(text); return; }
    queue.push({text});
    scheduleSaveThread();
    render();
    ui.body.scrollTop = ui.body.scrollHeight;
  }
  function askTyped() {
    const text = ui.input.value.trim();
    if (!text || Brief.tooLong(text) || !ready()) return;
    setDraft("");
    ask(text);
  }
  // The question goes out again as it was; what is being typed stays in the field.
  function askAgain(turn) { if (ready()) ask(turn.prompt); ui?.input?.focus(); }

  async function send(raw, follow = true) {
    const h = host(), provider = chosen();
    h.putMoveBack?.();
    snapshotActiveThread();
    const local = provider.kind === "local", owner = G.WaffleProjectSession.capture(h, {document: !local}), selection = h.selection();
    const turn = {prompt: raw, provider: provider.id, providerLabel: provider.label, kind: provider.kind || "butter", status: "working", token: ++serial,
      context: [contextLine(), toolsLine(), trustName() + " mode"].filter(Boolean).join(", "), artifacts: []};
    if (selection.length > MAX_SELECTION) turn.partial = "Only " + MAX_SELECTION + " of " + selection.length + " selected objects were shared.";
    turns.push(turn);
    startedAt.set(turn, Date.now());
    closeMentionMenu();
    scheduleSaveThread();
    render();
    if (follow) reveal(turn);
    // A project folder shows its first document before the others are read. What is asked is about all of them.
    if (h.folderProject?.()) {
      const fail = (code, detail) => { if (turn.status === "working") settleTurn(turn, {ok: false, code: owner() ? code : "stale_source", detail}); };
      turn.loading = true;
      render();
      await h.requireProjectClosure({purpose: "agent", assets: false}).catch(error => fail("project_incomplete", error.message));
      delete turn.loading;
      if (!owner()) fail("stale_source");
      if (turn.status !== "working") return;
      render();
    }
    const before = briefing(provider);
    if (local) { await sendLocal(turn, provider, Brief.message(before, raw), owner); return; }
    let outcome;
    try {
      const receipt = await applyCmd("butter.ai.ask", {provider: provider.id, prompt: raw, record: before});
      if (turn.status !== "working") return;
      outcome = !owner()
        ? {ok: false, code: "stale_source"}
        : receipt.result.status === "answered"
          ? {ok: true, result: receipt.result}
          : {ok: false, code: receipt.result.code};
    } catch (error) {
      if (turn.status !== "working") return;
      outcome = {ok: false, code: !owner() ? "stale_source" : (error.code ?? "provider_failed")};
    }
    if (outcome.code !== "stale_source") {
      try {
        const activity = await readCmd("butter.ai.activity");
        turn.reads = activity.requests.at(-1)?.readTools ?? [];
      } catch { turn.reads = []; } // silent: optional-cache
    }
    if (turn.status !== "working") return;
    settleTurn(turn, owner() ? outcome : {ok: false, code: "stale_source"});
  }

  function stopTurn(turn) {
    failTurn(turn, "cancelled");
    if (turn.kind === "local") abortLocalTurn(turn.turnId);
    Overlay.clearInspectionHalo();
    const p = state?.policy;
    if (turn.kind !== "local" && p?.allowed && hasButter()) applyCmd("butter.ai.set-policy", {allowed: true, tools: p.tools, proposeEdits: p.proposeEdits}).catch(() => { /* silent: cancelled */ });
    scheduleSaveThread();
    render();
    reveal(turn);
    ui?.input?.focus();
  }

  // ------------------------------------------------------------------ WaffleToolSurface lifecycle
  // Reading starts at the question: a turn longer than the view shows its top, unless it ends in something to decide.
  function reveal(turn) {
    const body = ui?.body, node = body?.querySelector(".intel-transcript")?.children[turns.indexOf(turn)];
    if (!node) return;
    const top = node.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop, room = body.clientHeight;
    body.scrollTop = node.offsetHeight > room && turn?.proposal !== "pending" ? top - 12 : body.scrollHeight;
    placed = body.scrollTop;
    syncEdge();
  }
  const atEnd = () => ui.body.scrollHeight - ui.body.scrollTop - ui.body.clientHeight < 32;
  const scrolledAway = () => !!ui && !atEnd() && Math.abs(ui.body.scrollTop - placed) > 2;
  // A hairline under the header and over the composer, each only while the conversation runs on beneath it.
  function syncEdge() {
    const b = ui?.body;
    if (!b) return;
    ui.composerWrap.toggleAttribute("data-over", b.scrollHeight - b.scrollTop - b.clientHeight > 2);
    for (const head of [ui.head, ui.subHead]) head.toggleAttribute("data-over", b.scrollTop > 2);
  }

  const GROWS = !!G.CSS?.supports?.("field-sizing", "content");
  function syncComposer() {
    if (!ui?.input) return;
    const b = blocker(), working = isWorking(), pick = chosen(), agent = agentName(pick?.label), subject = host()?.doc?.()?.name || "this design";
    ui.input.disabled = !!b;
    ui.input.placeholder = b ? "" : turns.length ? "Ask a follow-up" : pick ? "Ask " + agent + " about " + subject : "Ask about " + subject;
    ui.askButton.hidden = working;
    ui.stopButton.hidden = !working;
    const tooLong = Brief.tooLong(ui.input.value);
    ui.askButton.disabled = !!b || !ui.input.value.trim() || !!tooLong;
    ui.askButton.dataset.variant = ui.askButton.disabled ? "secondary" : "primary"; // the accent marks what is ready
    if (!GROWS) { ui.input.style.blockSize = "auto"; ui.input.style.blockSize = ui.input.scrollHeight + "px"; }
    // One next step at a time: what is typed, else the newest change that waits.
    const waiting = [...ui.ask.querySelectorAll(".agent-apply")];
    for (const b of waiting) b.dataset.variant = b === waiting.at(-1) && !b.disabled && !ui.input.value.trim() ? "primary" : "secondary";
    ui.trustPick.set(trustName(), trust === "write" ? "warning" : null);
    ui.providerPick.b.hidden = (state?.providers?.length ?? 0) < 2;
    ui.providerPick.set(agent);
    ui.status.textContent = b ? "" : tooLong || (trust === "write" && pick?.kind === "local" ? "Changes apply by themselves." : "");
    const tools = toolsLine();
    ui.shares.textContent = b ? "" : "Shares " + contextLine() + (tools ? ", " + tools : "");
    ui.shares.title = b ? "" : ui.shares.textContent + (tools ? "." : ". " + agent + " reads the design over MCP.");
    const name = threadTitle(activeThread());
    if (ui.threadName.textContent !== name) ui.threadName.textContent = name;
    ui.threadBtn.title = name === "New thread" ? "Threads" : name;
  }

  // The conversation follows what arrives while its end is in view.
  function renderPage() {
    const follow = isWorking() && atEnd();
    K.keepFocus(ui.ask, renderAsk);
    if (follow) reveal(turns.at(-1)); else syncEdge();
  }

  async function render() {
    if (!ui || !isOpen()) return;
    if (currentScopeKey() !== loadedScopeKey) { void loadThreadsForScope(); return; }
    const version = ++render.version, asking = tab === "ask", code = blocker()?.code;
    if (asking) {
      const notice = stateNotice();
      ui.notice.replaceChildren(...(notice ? [notice] : []));
      renderPage();
    } else {
      const nodes = !state ? [K.statusLine("Checking providers…", {busy: true})]
        : tab === "activity" ? await AccessUI.renderActivity({hasButter, readCmd, applyCmd, state, host, maxLog: MAX_LOG, onRefresh: () => render()})
        : await AccessUI.renderAccess(accessCtx());
      if (version !== render.version || !ui || !isOpen()) return;
      K.keepFocus(ui.sub, () => ui.sub.replaceChildren(...nodes));
    }
    ui.ask.hidden = !asking; ui.sub.hidden = asking;
    ui.head.hidden = !asking; ui.subHead.hidden = asking;
    ui.subTitle.textContent = tab === "activity" ? "Activity" : "Access";
    ui.body.toggleAttribute("data-opening", asking && !turns.length);
    surfaceCtx?.setFooterHidden?.(!asking || needsAgent(code) && !turns.length);
    syncComposer();
    renderChips();
    renderThreadList();
    syncWorkspaceButton();
    Change.preview();
    syncEdge();
  }
  render.version = 0;

  async function refresh(recheck = false) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    if (recheck && state) state.credentials.clear();
    let next = null;
    try { next = await readiness(); } catch (error) { host()?.info?.(error.message); return; }
    if (owner && !owner()) return;
    state = next;
    if (state && !state.providers.some(p => p.id === providerId)) providerId = state.providers[0]?.id ?? null;
    render();
  }

  async function setTab(id) {
    tab = id;
    if (ui) ui.body.scrollTop = 0;
    await render();
    if (!ui || tab !== id) return;
    if (id === "ask") reveal(turns.at(-1)); else focusIn(".agent-back", ui.subHead);
  }
  function toggleFollow() { followAgent = !followAgent; render(); }

  function moreEntries() {
    return [
      {label: "Follow on canvas", checked: followAgent, title: "Move the canvas to what the agent looks at", run: toggleFollow}, "-",
      {label: "Activity", icon: "history", run: () => setTab("activity")}, {label: "Access", icon: "settings", run: () => setTab("access")}, "-",
      {label: "Delete thread…", icon: "delete", enabled: !!turns.length || threads.length > 1, run: () => void removeThread(activeThreadId)}
    ];
  }
  const trustEntries = () => TRUST.map(([id,,, label]) => ({label, radio: true, checked: trust === id, run: () => void setTrustMode(id)}));
  const providerEntries = () => (state?.providers || []).map(p => ({label: agentName(p.label), radio: true, checked: p === chosen(), run: () => { providerId = p.id; render(); }}));

  function onComposerKey(event) {
    if (mentionMenu && mentionItems.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        mentionIndex = (mentionIndex + (event.key === "ArrowDown" ? 1 : mentionItems.length - 1)) % mentionItems.length;
        updateMentionMenu(true);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); applyMention(mentionItems[mentionIndex]); return; }
      if (event.key === "Escape") { event.preventDefault(); closeMentionMenu(); return; }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      askTyped();
    } else if (event.key === "Escape") {
      const working = turns.find(t => t.status === "working");
      if (working) { event.preventDefault(); stopTurn(working); }
    }
    event.stopPropagation();
  }

  function buildSurface(ctx) {
    surfaceCtx = ctx;
    const d = ctx.doc();
    const {head, sub: subHead, subTitle, threadBtn, threadName, modeBtn} = View.header(d, {threads: threadEntries, more: moreEntries,
      onMode: () => void toggleMode(), onNew: () => void newThread(), onBack: () => { void setTab("ask"); ui?.input?.focus(); }});
    const composer = View.composer(d, {onAsk: event => { askClicked = event?.detail === 1; askTyped(); ui?.input?.focus(); },
      // Stop takes the place of Ask, so the second click of a double click on Ask lands on it. That one is not a Stop.
      onStop: event => {
        const again = askClicked && event?.detail === 2, turn = turns.find(t => t.status === "working");
        askClicked = false;
        if (turn && !again) stopTurn(turn);
      },
      onSnip: startRegionSnip, attach: attachEntries, trust: trustEntries, providers: providerEntries});
    const {composerWrap, input} = composer;
    input.addEventListener("input", () => { updateMentionMenu(); syncComposer(); scheduleSaveThread(); });
    input.addEventListener("keydown", onComposerKey);

    const threadsRail = K.el("aside", "agent-threads", null, d), threadList = K.el("div", null, null, d);
    threadsRail.setAttribute("aria-label", "Threads");
    const add = K.button("New thread", {variant: "quiet", size: "sm", doc: d, run: () => void newThread()});
    add.prepend(K.icon("plus", d));
    threadsRail.append(add, threadList);

    const body = K.el("div", "agent-body pane-scroll", null, d), ask = K.el("div", "agent-page", null, d), sub = K.el("div", "agent-page", null, d);
    body.addEventListener("scroll", syncEdge, {passive: true});
    body.append(ask, sub);
    ask.addEventListener("change", syncComposer); // with nothing chosen, Apply gives up the accent
    body.addEventListener("toggle", syncEdge, true);
    if (G.ResizeObserver) { const sizes = new G.ResizeObserver(syncEdge); for (const n of [body, ask, sub]) sizes.observe(n); }
    const content = K.el("div", "agent-root", null, d);
    content.append(threadsRail, head, subHead, body);
    ctx.setFooterHidden(false);
    ui = {head, subHead, subTitle, threadBtn, threadName, modeBtn, threadList, body, ask, sub, ...composer};
    input.value = activeThread()?.draftText || ""; // it goes on where it was closed
    bindHostEvents();
    return {content, footer: composerWrap};
  }

  function bindHostEvents() {
    for (const off of offHost.splice(0)) off?.();
    const h = host();
    if (!h) return;
    openDocument = h.currentId();
    for (const event of ["selection", "document", "change", "replace"]) {
      offHost.push(h.on?.(event, detail => {
        if (event === "replace") {
          leaveThread();
          Snip.cancel(); state = null; resetBridge(); Overlay.clearAll();
          turns.length = 0; threads = []; activeThreadId = null; attachments.length = 0;
          loadedScopeKey = null;
          if (isOpen()) { void loadThreadsForScope(true); void refresh(); }
          return;
        }
        if (event === "document") { openDocument = h.currentId(); Snip.cancel(); }
        // What was gone to is marked until the user chooses something else; while the agent works the mark is the agent's.
        // (Another document opens with nothing chosen: "selection" comes before its "document".)
        if (event === "selection" && h.currentId() === openDocument && !isWorking()) Overlay.clearInspectionHalo();
        if (event === "change") {
          Change.refitLater();
          if (detail?.source === "undo" && turns.some(t => t.proposal === "undone")) { restate(U.authored(h)); render(); }
          return;
        }
        if (isOpen()) render();
      }));
    }
    offHost.push(G.WafflePrefs?.on?.("butter.ai", () => refresh()));
    // The first page counts the open problems as they are found.
    offHost.push(G.WaffleChecks?.on?.(() => { if (isOpen() && tab === "ask" && !turns.length) render(); }));
  }

  async function open({prompt, request, finding, attachment, attachments: moreAttachments, focusMoved = host()?.watchFocus()} = {}) {
    const h = host();
    if (!h) return null;
    const owner = G.WaffleProjectSession.capture(h, {document: false});
    ensureBridge();
    const cmd = G.WaffleProjectSession.command(h, {live: true}), shut = !isOpen();
    const nextHandle = await G.WaffleShell.openTool({
      id: "agent", title: "Agent", className: "panel-ask intel-panel agent-workbench", scope: "any",
      defaultHost: workspaceMode === "agent" ? "left" : "right",
      preferredDockArea: workspaceMode === "agent" ? "left" : "right",
      tearable: true, defaultSize: {w: 380, h: 640}, minSize: {w: 300, h: 360},
      isCurrent: cmd.isCurrent, focusMoved, build: buildSurface, onReuse: () => true,
      onClose: () => {
        stopLocalAgentRuntime();
        returnQueue();
        void persistActiveThread();
        Snip.cancel();
        closeMentionMenu();
        clearTimeout(clockTimer);
        Overlay.clearAll();
        for (const off of offHost.splice(0)) off?.();
        ui = null; surfaceCtx = null; handle = null;
        syncAppBarButton();
      }
    });
    if (!nextHandle || !owner()) return null;
    handle = nextHandle;
    syncAppBarButton();
    if (tab !== "ask") setTab("ask");
    await loadThreadsForScope();
    if (!owner() || !isOpen()) return null;
    if (shut) { Change.refit(); restate(); }
    if (finding) attachFinding(finding);
    if (attachment) addAttachment(attachment);
    if (Array.isArray(moreAttachments)) for (const a of moreAttachments) addAttachment(a);
    await refresh();
    if (!owner() || !isOpen()) return null;
    if (prompt != null) setDraft(prompt);
    if (request) addRequest(request);
    if (!focusMoved?.()) ui?.input?.focus();
    return handle;
  }

  function close() { handle?.close?.(); }
  function toggle() {
    if (isOpen() && drawer() && !covered()) { showView(); return handle; }
    return isOpen() ? (close(), null) : open();
  }
  function toggleMode() { return setWorkspaceMode(workspaceMode === "agent" ? "eda" : "agent"); }
  function sync(on) {
    if (!on) {
      leaveThread();
      stopLocalAgentRuntime();
      Snip.cancel();
      Artifact.closePane();
      close();
      resetBridge();
      turns.length = 0; threads = []; activeThreadId = null; attachments.length = 0; state = null; loadedScopeKey = null;
      Overlay.clearAll();
      syncAppBarButton();
    }
  }

  G.WaffleNavCommon.ready(h => {
    h.registerAction("agent-toggle", () => toggle());
    h.registerAction("agent-mode-toggle", () => toggleMode());
    h.registerAction("agent-new-thread", () => open().then(() => newThread()));
    h.registerAction("agent-snip-region", () => open().then(() => startRegionSnip()));
  });

  return Object.freeze({
    open, close, toggle, toggleMode, setWorkspaceMode, setTrustMode, sync, refresh, setTab,
    newThread, selectThread, removeThread, startRegionSnip,
    turns, attachFinding, attachSelection, attachSnip: addAttachment, addAttachment,
    bridge: () => ensureBridge(), overlay: Overlay
  });
})();
