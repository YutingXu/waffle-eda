"use strict";
// Agent Workbench (WaffleAskUI): a dockable, floatable, tear-off WaffleToolSurface that reads like a page. One header
// row (the thread, the agent workspace, a new thread, More), the conversation, and one composer that holds what is
// attached, the trust mode, the agent and Ask. A wide view adds the list of threads. Persistent per-project threads,
// @ and # completion, canvas region snips, sandboxed artifacts, the live inspection halo, local CLI agents over native
// --mcp-stdio and the canvas preview of a suggested change. agent-view.js sets the text; this file owns the session.
globalThis.WaffleAskUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const Overlay = G.WaffleAgentOverlay, Bridge = G.WaffleAgentBridge;
  const NDJSON = G.WaffleNDJSONStream, Adapters = G.WaffleCLIAdapters;
  const Artifact = G.WaffleAgentArtifact, Store = G.WaffleAgentStore, Snip = G.WaffleAgentSnip, AccessUI = G.WaffleAgentAccessUI, View = G.WaffleAgentView;
  const host = () => G.WaffleNavHost;
  const isMirrorWindow = () => G.WaffleProjectWindowClient?.isMirror?.() === true;
  const hasDesktopAgent = () => !!(G.WaffleHost?.agentAvailable && typeof G.WaffleHost.agentList === "function");
  const hasButter = () => !!G.WaffleButter && !!G.WaffleButterEditor && G.WaffleButter.state?.("ai")?.enabled === true;
  const applyCmd = (id, args) => {
    if (!G.WaffleButterEditor) throw Object.assign(Error("AI provider bridge is not active."), {code: "unsupported_command"});
    return G.WaffleButterEditor.apply(id, args);
  };
  const readCmd = async (id, args = {}) => {
    if (!G.WaffleButter) throw Object.assign(Error("AI provider bridge is not active."), {code: "unsupported_command"});
    return (await G.WaffleButter.run(id, args, {mode: "read"})).result;
  };
  const findingBounds = at => [at[0] - 1, at[1] - 1, at[0] + 1, at[1] + 1];
  const TOOLS = [["query", "Design queries"], ["inspect_component", "Selected components"], ["run_erc", "ERC findings"],
    ["run_drc", "DRC findings"], ["evaluate_calculation", "Selected calculations"], ["compare_revisions", "Revision comparison"],
    ["list_library", "Library search"], ["project_history", "Project history"]];
  const toolName = id => TOOLS.find(([key]) => key === id)?.[1] ?? id;
  const MAX_SELECTION = 8, MAX_ANSWER = 4000, MAX_LOG = 40;
  const FAILURES = {
    permission_denied: {title: "This project or tool is not allowed.", text: "Check Access.", tone: "danger", action: "access"},
    stale_source: {title: "The selection, project or permission changed while asking.", text: "Nothing from this request was kept.", tone: "warning", action: "retry"},
    cancelled: {title: "Stopped.", text: "The provider's answer, if it arrives, is discarded.", tone: undefined, action: "retry"},
    credential_missing: {title: "No key is saved for this provider.", text: "Add one in Access.", tone: "danger", action: null},
    credential_unavailable: {title: "The system keychain is unavailable.", text: "Add the key again or check the keychain.", tone: "danger", action: null},
    invalid_provider_result: {title: "The provider's reply could not be used.", text: "", tone: "danger", action: null},
    invalid_arguments: {title: "The question could not be sent.", text: "", tone: "danger", action: null},
    unsupported_command: {title: "This provider is unavailable here.", text: "", tone: "danger", action: null},
    auth_required: {title: agent => agent + " is signed out.", text: "Sign in from your terminal, then ask again.", tone: "warning", action: "retry"},
    rate_limited: {title: "Rate limit reached.", text: "Wait a moment and try again.", tone: "warning", action: "retry"},
    timeout: {title: "Timed out.", text: "The agent reached its time limit and was stopped.", tone: "danger", action: "retry"},
    binary_drift: {title: agent => agent + " has changed on disk.", text: "Connect it again in Access before you use it.", tone: "warning", action: "access"},
    provider_failed: {title: agent => agent + " did not answer.", text: "", tone: "danger", action: "retry"}
  };

  let handle = null, surfaceCtx = null, ui = null, tab = "ask", trust = "review", followAgent = false, workspaceMode = "eda";
  let writeConfirmed = false, confirmingWrite = false, savedEdaLayout = null, state = null, serial = 0, loadedScopeKey = null, loadSeq = 0;
  let bridgeSession = null, offBridge = null, offAgentEvents = null, offHost = [];
  let mentionMenu = null, mentionItems = [], mentionIndex = 0, mentionAnchor = null, streamTimer = 0, saveTimer = 0;
  let threads = [], activeThreadId = null, providerId = null;
  const turns = [], attachments = [], activeLocalTurns = new Map();
  // The trust modes and what each lets an agent do, in the words of the menu and of Access.
  const TRUST = [["read", "Read", "Looks at the design and never changes it.", "Read: looks, never changes"],
    ["review", "Review", "Suggests changes. You apply them.", "Review: suggests, you apply"],
    ["write", "Write", "Applies each answer's changes by itself, as one Undo step.", "Write: applies by itself"]];
  const agentName = label => String(label || "The agent").replace(/ \(Local\)$/, "");
  const currentScopeKey = () => Store.scopeKey(host());
  const isOpen = () => !!(handle && handle.isOpen());
  const isWorking = () => turns.some(t => t.status === "working");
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
          const d = G.WaffleShell.dialog({
            title: "Enable Write mode?",
            body: [K.el("p", null, "In Write mode, staged agent edits apply automatically at the end of each turn as a single Undo step. Released revisions and locked objects remain protected.")],
            actions: [
              {label: "Cancel", role: "dismiss", focus: true},
              {label: "Enable Write", role: "primary"}
            ]
          });
          if (await d.done !== "Enable Write" || (owner && !owner()) || writeLockMessage()) {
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
    const scope = currentScopeKey();
    if (!threads.length) {
      const rec = makeThread(scope);
      threads = [rec];
      activeThreadId = rec.id;
    } else if (!activeThread()) {
      activeThreadId = threads[0].id;
    }
    const thr = activeThread();
    if (!thr || thr.scopeKey !== scope) return null;
    thr.turns = turns.slice();
    thr.draftText = ui?.input?.value ?? thr.draftText ?? "";
    thr.trustMode = trust;
    thr.title = Store.deriveTitle(turns, thr.title || "New thread");
    return {...thr, turns: thr.turns.slice()};
  }

  async function persistSnapshot(snap, {checkRetention = false} = {}) {
    if (!snap) return;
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
    if (!snap) return;
    saveTimer = setTimeout(() => { saveTimer = 0; void persistSnapshot(snap); }, 220);
  }

  function activateThread(thr) {
    activeThreadId = thr.id;
    turns.splice(0, turns.length, ...(thr.turns || []));
    attachments.length = 0;
    Overlay.clearAll();
    setDraft(thr.draftText || "");
    invalidateStaleProposals();
    render();
  }

  async function loadThreadsForScope(force = false) {
    const scope = currentScopeKey();
    if (!force && scope === loadedScopeKey) return;
    cancelSaveTimer();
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
      const d = G.WaffleShell.dialog({
        title: "Delete this thread?",
        body: [K.el("p", null, "This permanently removes its " + turnCount + (turnCount === 1 ? " saved turn" : " saved turns") + " from local storage.")],
        actions: [{label: "Cancel", role: "dismiss", focus: true}, {label: "Delete", role: "primary", variant: "danger"}]
      });
      if (await d.done !== "Delete" || (owner && !owner()) || currentScopeKey() !== scope) return;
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
        selected: thr.id === activeThreadId, actions: threads.length > 1 ? [delBtn] : [], doc: d, role: "option"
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
    bridgeSession?.clearStaged?.();
    bridgeSession = null;
  }

  function ensureBridge() {
    const h = host();
    if (!h) return null;
    Overlay.attach(h);
    if (bridgeSession) return bridgeSession;
    bridgeSession = Bridge.createSession(h, {trustMode: () => trust, findings: doc => activeFindings(doc)});
    offBridge = bridgeSession.on(ev => {
      if (ev.type === "canvas_highlight") {
        Overlay.setInspectionHalo({docId: ev.docId, itemIds: ev.itemIds, net: ev.net, bounds: ev.bounds, label: ev.label, followAgent});
      } else if (ev.type === "proposal_staged" && ev.proposal) {
        Overlay.setProposalPreview(ev.proposal, null, {tone: "accent"});
      } else if (ev.type === "artifact_created" && ev.artifact) {
        const live = [...turns].reverse().find(t => t.status === "working");
        if (!live) return;
        if (!Array.isArray(live.artifacts)) live.artifacts = [];
        live.artifacts.push(ev.artifact);
        scheduleStreamRender();
        scheduleSaveThread();
        if (ev.artifact.placement === "pane") {
          const guard = h ? G.WaffleProjectSession.capture(h, {document: false}) : null;
          void Artifact.openPane(ev.artifact, {guard});
        }
      }
    });
    return bridgeSession;
  }

  function activeFindings(doc) {
    const h = host(), targetDoc = doc || h?.doc?.();
    if (!targetDoc) return [];
    const out = [];
    for (const v of (G.WaffleDRCView?.violations?.(targetDoc.id) || []).slice(0, 24)) {
      out.push({key: v.key || v.id || v.ruleName || v.type, kind: "drc", severity: v.severity || "error",
        title: v.typeTitle || v.ruleName || v.type || "DRC", text: v.detail || "", documentId: targetDoc.id});
    }
    for (const c of (G.WaffleChecks?.violations?.({docs: [targetDoc.id]}) || []).slice(0, 24)) {
      out.push({key: c.key || c.id || c.check, kind: "check", severity: c.severity || "warning",
        title: c.ruleName || c.check || "Check", text: c.message || "", documentId: targetDoc.id});
    }
    return out;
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
      text: "It is on this computer. Connected, it can read the open design, answer questions about it and suggest changes that you review.",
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
      icon: "bolt", docId: finding.documentId ?? host()?.doc?.()?.id ?? null, finding
    });
    if (finding.at) {
      Overlay.setInspectionHalo({
        docId: finding.documentId ?? host()?.doc?.()?.id,
        bounds: findingBounds(finding.at),
        label: "Agent · " + (finding.title || "finding"), followAgent
      });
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
    const h = host();
    if (!h || !att) return;
    if (att.itemId) {
      Overlay.setInspectionHalo({docId: att.docId, itemIds: [att.itemId], label: "Agent · " + att.label, followAgent: true});
      U.probe({documentId: att.docId, id: att.itemId}, {focus: false});
    } else if (att.net) {
      Overlay.setInspectionHalo({docId: att.docId, net: att.net, label: "Agent · net " + att.net, followAgent: true});
    } else if (att.bounds) {
      Overlay.setInspectionHalo({docId: att.docId, bounds: att.bounds, label: "Agent · " + att.label, followAgent: true});
    } else if (att.datasheetId && G.WaffleDatasheetReader?.openLink) {
      void G.WaffleDatasheetReader.openLink({id: att.datasheetId, page: att.page || 1});
    } else if (att.finding?.at) {
      Overlay.setInspectionHalo({docId: att.docId, bounds: findingBounds(att.finding.at), label: "Agent · " + att.label, followAgent: true});
    }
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
    if (mentionMenu) { mentionMenu.remove(); mentionMenu = null; }
    if (ui?.input) {
      ui.input.setAttribute("aria-expanded", "false");
      ui.input.removeAttribute("aria-activedescendant");
    }
    mentionItems = []; mentionIndex = 0; mentionAnchor = null;
  }

  function updateMentionMenu() {
    if (!ui?.input || ui.input.disabled) { closeMentionMenu(); return; }
    const val = ui.input.value, pos = ui.input.selectionStart ?? val.length;
    const prefix = val.slice(0, pos);
    const atHit = /(?:^|[^\w@])@([a-zA-Z0-9_.:/-]*)$/.exec(prefix);
    const hashHit = !atHit ? /(?:^|\s)#([^\s]{0,60})$/.exec(prefix) : null;
    if (!atHit && !hashHit) { closeMentionMenu(); return; }
    const h = host();
    const found = atHit
      ? Bridge.mentionCandidates(atHit[1], {project: h?.project?.(), doc: h?.doc?.(), findings: activeFindings()})
      : Bridge.queryCandidates(hashHit[1], {project: h?.project?.(), doc: h?.doc?.()});
    // Problems of one kind share a token, and a token is attached once.
    const list = found.filter((x, i) => x.kind !== "finding" || found.findIndex(y => y.token === x.token) === i);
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
    View.mentionRows(mentionMenu, list, mentionIndex, {doc: d, onPick: applyMention});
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
    addAttachment({...item, label: item.token});
    closeMentionMenu();
    scheduleSaveThread();
    ui.input.focus();
  }

  // ------------------------------------------------------------------ Ask view, cached artifacts & inline proposals
  function contextLine() {
    const doc = host()?.doc?.(), selection = host()?.selection?.() || [], parts = [doc?.name || "the open document"];
    if (selection.length) parts.push(selection.length > MAX_SELECTION ? MAX_SELECTION + " of " + selection.length + " selected objects" : View.plural(selection.length, "selected object"));
    if (attachments.length) parts.push(View.plural(attachments.length, "attachment"));
    return "Shares " + View.listed(parts);
  }

  function syncActiveProposalPreview(focusedTurn = null, focusedIndex = null) {
    const active = focusedTurn || [...turns].reverse().find(t => t.proposal === "pending" && !t.ghostHidden && t.result?.proposal);
    if (!active || active.proposal !== "pending" || active.ghostHidden || !active.result?.proposal) {
      Overlay.clearProposalPreview();
      return;
    }
    Overlay.setProposalPreview(active.result.proposal, active.enabledOps, {
      focusedIndex, tone: "accent",
      bar: {
        summary: View.describe(active.result.proposal, host()?.project?.()).title,
        onApply: () => applyInlineProposal(active),
        onDismiss: () => { active.ghostHidden = true; render(); }
      }
    });
  }

  function invalidateStaleProposals() {
    const h = host();
    if (!h) return;
    const rev = h.authoredRevision?.() ?? h.revision?.();
    let changed = false;
    for (const turn of turns) {
      if (turn.proposal === "pending" && turn.proposalBaseRevision != null && turn.proposalBaseRevision !== rev) {
        turn.proposal = "stale";
        turn.proposalError = "The design changed after this suggestion.";
        changed = true;
      }
    }
    if (changed) { syncActiveProposalPreview(); render(); }
  }

  function firstPage() {
    const h = host(), doc = h?.doc?.(), problems = activeFindings(doc).length, selection = h?.selection?.() || [];
    return View.page({
      title: doc?.name || "This design", text: View.facts(doc, problems),
      prompts: blocker() ? [] : View.starters({doc, selection, problems}),
      onPrompt: q => { setDraft(q); ui.input.focus(); ui.input.setSelectionRange(q.length, q.length); }
    });
  }

  // The conversation, kept in place: a turn whose state is the same keeps its nodes, so a figure is never reloaded.
  function renderAsk() {
    const code = blocker()?.code, page = ui.ask;
    if (code === "loading") { View.reconcile(page, [{key: "loading", sig: "", build: () => K.statusLine("Checking providers…", {busy: true})}]); return; }
    if (needsAgent(code) && !turns.length) { View.reconcile(page, [{key: "connect", sig: code, build: () => connectPage(code)}]); return; }
    if (!turns.length) {
      const h = host(), sig = [h?.doc?.()?.id, h?.doc?.()?.name, (h?.selection?.() || []).join(), code, activeFindings().length].join("|");
      View.reconcile(page, [{key: "first", sig, build: firstPage}]);
      return;
    }
    View.reconcile(page, [{key: "log", sig: "", build: () => {
      const log = K.el("div", "ui-transcript intel-transcript");
      log.setAttribute("role", "log");
      log.setAttribute("aria-live", "polite");
      return log;
    }}]);
    const log = page.firstChild;
    View.reconcile(log, turns.map(turn => ({key: turn, sig: "", build: () => K.el("section", "ui-exchange")})));
    turns.forEach((turn, i) => View.reconcile(log.children[i], turnParts(turn)));
  }

  const sourceName = c => {
    const t = targetOf(c), doc = t?.documentId && host()?.project?.()?.documents.find(d => d.id === t.documentId);
    const item = doc?.items.find(row => row.id === (t.ownerId ?? t.id));
    return {name: item?.ref ?? item?.name ?? item?.text ?? c.evidence?.row?.ref ?? c.label ?? c.ticket, doc: doc?.name ?? toolName(c.evidence?.tool)};
  };

  function turnParts(turn) {
    const parts = [], project = host()?.project?.(), working = turn.status === "working", citations = turn.result?.citations ?? [];
    const add = (key, sig, build) => parts.push({key, sig: String(sig), build});
    add("question", "", () => {
      const q = K.turn("user", turn.prompt);
      if (turn.prompt.length > 180) q.dataset.long = "";
      return q;
    });
    if (turn.reads?.some(r => r.state !== "running")) add("activity", turn.reads.map(r => r.state).join() + turn.status, was => {
      const names = citations.filter(c => c.evidence?.tool === "inspect_component").map(c => sourceName(c).name);
      const box = View.activity({...turn, providerLabel: agentName(turn.providerLabel)}, {project, names});
      if (was?.querySelector("details")?.open) box.open = true;
      return K.turn("tool", box, {label: "What it looked at"});
    });
    const text = working ? turn.streamText : turn.status === "answered" ? turn.result?.text : "";
    if (text) add("answer", turn.status + text.length, () => answerTurn(turn, text, citations));
    for (const art of turn.artifacts || []) add("figure " + art.id, "", () => figure(art));
    if (turn.status === "answered") answerParts(turn, citations, add);
    else if (!working) add("failure", turn.code, () => failureNotice(turn));
    else {
      const now = View.running(turn.reads, project) || (turn.streamText ? "Writing…" : "Asking " + agentName(turn.providerLabel) + "…");
      add("progress", now + followAgent, () => progressLine(turn, now));
    }
    return parts;
  }

  function progressLine(turn, text) {
    const line = K.statusLine(text, {busy: true});
    line.classList.add("agent-progress");
    if (turn.kind === "local") line.append(K.iconButton("locate", "Follow on canvas", {size: "sm", pressed: followAgent, run: toggleFollow}));
    return line;
  }

  function answerTurn(turn, text, citations) {
    const at = new Map(citations.map((c, i) => [c.ticket, i])), body = K.el("div", "intel-answer ui-prose");
    let placed = false;
    body.append(...View.prose(text.slice(0, MAX_ANSWER), {live: turn.status === "working", cite: ticket => {
      const i = at.get(ticket);
      if (i == null) return null;
      placed = true;
      return citeMark(citations[i], i + 1);
    }}));
    if (!placed && citations.length) (body.lastElementChild || body).append(...citations.map((c, i) => citeMark(c, i + 1)));
    return K.turn("assistant", body, {label: agentName(turn.providerLabel)});
  }
  const citeMark = (c, n) => K.cite(n, {label: "Source " + n + ": " + sourceName(c).name, run: () => probeCitation(targetOf(c), c)});

  function figure(art) {
    const h = host(), d = surfaceCtx?.doc?.() || G.document;
    try {
      return Artifact.renderInline(art, {doc: d, guard: h ? G.WaffleProjectSession.capture(h, {document: false}) : null});
    } catch (err) {
      return K.notice({tone: "warning", title: "Visual skipped.", text: err.message, doc: d});
    }
  }

  function answerParts(turn, citations, add) {
    const r = turn.result, notes = [];
    if (citations.length) add("sources", citations.length, () => sourceLine(citations));
    if ((r.text || "").length >= MAX_ANSWER) notes.push("Answer shortened at 4,000 characters.");
    if (r.citationsOmitted) notes.push(r.citationsOmitted + " more " + (r.citationsOmitted === 1 ? "source" : "sources") + " not shown (16 at most).");
    if (turn.partial) notes.push(turn.partial);
    if (notes.length) add("notes", notes.length, () => K.statusLine(notes.join(" "), {tone: "warning"}));
    if (r.proposal) add("change", [turn.proposal, !!turn.applying, !!turn.ghostHidden, turn.proposalError], () => proposalBlock(turn));
    if (r.suggestionRefused) add("refused", "", () => K.section("Suggested change", {quiet: true}, K.notice({tone: "warning", title: "Left out.", text: r.suggestionRefused})));
  }

  // The sources as footnotes, on one line: each number with the name it stands for.
  function sourceLine(citations) {
    const list = K.el("ol", "ui-sources"), docs = new Set();
    list.setAttribute("aria-label", "Sources");
    citations.forEach((c, i) => {
      const t = targetOf(c), {name, doc} = sourceName(c), li = K.el("li"), b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-source"));
      docs.add(doc);
      b.type = "button";
      b.title = t ? name + ", " + doc : "This source has no location in the design.";
      b.disabled = !t;
      b.append(K.el("span", "ui-source-n", String(i + 1)), name);
      b.addEventListener("click", () => probeCitation(t, c));
      li.append(b);
      list.append(li);
    });
    if (docs.size === 1) list.append(K.el("li", null, [...docs][0]));
    return list;
  }

  function failureNotice(turn) {
    const info = FAILURES[turn.code] ?? FAILURES.provider_failed, actions = [];
    if (turn.code === "auth_required" && turn.loginCmd) {
      actions.push(K.button("Copy sign-in command", {size: "sm", run: () => AccessUI.copyText(host, turn.loginCmd, "Copied: " + turn.loginCmd)}));
    }
    if (info.action === "retry") actions.push(K.button("Ask again", {size: "sm", variant: actions.length ? "quiet" : "secondary", run: () => askAgain(turn)}));
    else if (info.action === "access") actions.push(K.button("Access", {size: "sm", run: () => setTab("access")}));
    const text = K.el("span", null, info.text), detail = turn.errorDetail && turn.errorDetail !== info.text ? K.el("span", "ui-notice-code", turn.errorDetail) : null;
    if (detail) text.append(detail);
    return K.notice({tone: info.tone, title: typeof info.title === "function" ? info.title(agentName(turn.providerLabel)) : info.title, text, actions});
  }
  function askAgain(turn) { setDraft(turn.prompt); void send(); }

  function probeCitation(t, citation) {
    if (!t) return;
    if (t.documentId && (t.ownerId || t.id)) {
      Overlay.setInspectionHalo({docId: t.documentId, itemIds: [t.ownerId ?? t.id], label: "Agent · " + (citation?.label || "source"), followAgent});
    }
    U.probe(t, {focus: !!t.url});
  }

  const targetOf = c => {
    const row = c.evidence?.row ?? {}, documentId = c.documentId ?? row.documentId ?? row.document_id;
    const id = row.id ?? row.object_id;
    if (documentId && id) return {documentId, id, ownerId: row.ownerId, pin: row.pin, padIndex: row.padIndex};
    return c.url ? {url: c.url} : null;
  };

  // What the answer suggests, told by what it does. Pending, it can be narrowed, reviewed and applied here; applied, it
  // folds into its receipt.
  function proposalBlock(turn) {
    const proposal = turn.result.proposal, ops = proposal.ops || [], pending = turn.proposal === "pending";
    const about = View.describe(proposal, host()?.project?.()), rows = changeRows(turn, about, pending, () => sync());
    if (!turn.enabledOps) turn.enabledOps = new Set(ops.map((_, i) => i));
    const slot = K.el("div", "intel-proposal-state"), title = K.section(about.title, {quiet: true});
    title.classList.add("agent-change");
    title.dataset.state = turn.proposal;
    let sync = () => {};
    if (!pending) {
      title.append(slot, View.fold("What " + (turn.proposal === "applied" ? "changed" : "it would change"), rows));
      if (turn.proposal === "stale") slot.append(K.notice({tone: "warning", title: "Out of date.",
        text: turn.proposalError ?? "The design or permission changed after this suggestion.", actions: [K.button("Ask again", {size: "sm", run: () => askAgain(turn)})]}));
      else if (turn.proposal === "applied") U.receipt(slot, {count: turn.applied, revision: turn.appliedRevision}, () => { turn.proposal = "undone"; scheduleSaveThread(); render(); });
      else slot.append(K.notice({text: "Undone."}));
      return title;
    }
    const count = K.el("span", "agent-change-count"), foot = K.el("div", "agent-change-foot");
    const apply = K.button("Apply", {variant: "primary", run: () => applyInlineProposal(turn)});
    const review = K.button("Review…", {variant: "quiet", run: () => reviewProposal(turn)});
    foot.append(apply, review);
    if (turn.ghostHidden) foot.append(K.button("Show on canvas", {variant: "quiet", run: () => { turn.ghostHidden = false; syncActiveProposalPreview(); render(); }}));
    sync = () => {
      const on = turn.enabledOps.size, all = ops.length;
      count.textContent = "Suggested change" + (all === 1 ? "" : "s") + ". " + (on === all ? "Nothing is applied yet." : on + " of " + all + " chosen.");
      apply.textContent = "Apply " + (on === 1 ? "change" : View.plural(on, "change"));
      apply.disabled = !on || !!turn.applying;
    };
    sync();
    title.append(count, rows, foot);
    return title;
  }

  function changeRows(turn, about, pending, onChange) {
    const ops = turn.result.proposal.ops || [], box = K.el("div", "agent-change-list");
    const whole = !!turn.result.proposal.editor_source || ops.some(op => op.op !== "set" || op.path?.[0] === "points");
    if (!turn.enabledOps) turn.enabledOps = new Set(ops.map((_, i) => i));
    for (const group of about.groups) {
      if (about.groups.length > 1) box.append(K.el("p", "agent-change-doc", group.name));
      for (const r of group.rows) {
        const row = pending && !whole ? K.checkbox(r.name, {checked: turn.enabledOps.has(r.index), onChange: on => {
          if (on) turn.enabledOps.add(r.index); else turn.enabledOps.delete(r.index);
          syncActiveProposalPreview(turn, r.index);
          onChange();
        }}) : K.el("div", null, null);
        if (!row.firstChild) row.append(K.el("span", null, r.name));
        row.classList.add("agent-change-row");
        row.append(K.el("span", "ui-row-detail", r.detail), View.values(r.op));
        if (pending) for (const [event, index] of [["pointerenter", r.index], ["pointerleave", null], ["focusin", r.index], ["focusout", null]]) {
          row.addEventListener(event, () => { if (turn.proposal === "pending") syncActiveProposalPreview(turn, index); });
        }
        box.append(row);
      }
    }
    if (pending && whole && ops.length > 1) box.append(K.el("p", "agent-change-doc", "These changes apply together."));
    return box;
  }

  async function prepareProposal(turn) {
    const h = host();
    h.putMoveBack?.();
    const owner = G.WaffleProjectSession.capture(h, {document: true, revision: true});
    const AI = G.WaffleAI ?? await G.WaffleLazy.need("WaffleAI");
    if (!owner()) return null;
    const project = h.project();
    let sealing = [];
    try { sealing = G.WaffleProposal.releasesAdded(project, turn.result.proposal) ?? []; } catch { /* silent: probe */ }
    const ctx = {project, folderProject: h.folderProject?.(), currentProject: h.project, defs: h.defs(), edit: h.edit};
    return {h, owner, AI, project, sealing, ctx};
  }

  async function runProposalApply(h, AI, ctx, proposal, selected) {
    let appliedRev = null, count;
    const offRev = h.on?.("change", () => { if (appliedRev == null) appliedRev = h.revision(); });
    try {
      const raw = AI.apply(ctx, proposal, selected);
      if (raw && typeof raw.then === "function") count = await raw;
      else { count = raw; appliedRev = h.revision(); }
    } finally { offRev?.(); }
    return {count, revision: appliedRev ?? h.revision()};
  }

  async function applyInlineProposal(turn) {
    const h = host();
    if (!h || turn.proposal !== "pending" || turn.applying) return;
    const lockMsg = writeLockMessage();
    if (lockMsg) { h.info?.(lockMsg); return; }
    turn.applying = true;
    render();
    try {
      const prep = await prepareProposal(turn);
      if (!prep) { turn.proposal = "stale"; syncActiveProposalPreview(); return; }
      if (prep.sealing.length) { turn.applying = false; await reviewProposal(turn); return; }
      if (prep.ctx.folderProject || turn.result.proposal.format2_base) {
        await prep.AI.prepareFolderProposal(prep.ctx, turn.result.proposal);
        if (!prep.owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); return; }
      }
      prep.AI.inspect(turn.result.proposal, prep.project);
      const selected = [...(turn.enabledOps || [])].sort((a, b) => a - b);
      const pick = selected.length === turn.result.proposal.ops.length ? undefined : selected;
      const {count, revision} = await runProposalApply(prep.h, prep.AI, prep.ctx, turn.result.proposal, pick);
      if (!count) throw Error("The edit was blocked. Check edit locks and released revisions.");
      turn.proposal = "applied";
      turn.applied = count;
      turn.appliedRevision = revision;
      syncActiveProposalPreview();
    } catch (error) {
      turn.proposal = "stale";
      turn.proposalError = error.message;
      syncActiveProposalPreview();
      h.info?.(error.message);
    } finally {
      turn.applying = false;
      scheduleSaveThread();
      render();
    }
  }

  async function reviewProposal(turn) {
    const h = host();
    if (!h || turn.applying) return;
    const lockMsg = writeLockMessage();
    if (lockMsg) { h.info?.(lockMsg); return; }
    const prep = await prepareProposal(turn);
    if (!prep) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const warning = prep.sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(prep.sealing) : undefined;
    if (!prep.owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const outcome = await U.review({title: "Review suggested change", warning,
      source: "From " + turn.providerLabel + " · revision " + turn.result.proposalRevision + " · " + h.doc().name,
      rows: () => prep.AI.inspect(turn.result.proposal, prep.project),
      note: turn.result.proposal.ops.length > 1 ? "Connected wires move with the component, so the changes apply together." : undefined,
      apply: async () => {
        if (!prep.owner() || writeLockMessage()) throw Object.assign(Error("The design changed during review."), {code: "stale_source"});
        const {count, revision} = await runProposalApply(prep.h, prep.AI, prep.ctx, turn.result.proposal);
        turn.appliedRevision = revision;
        return count;
      }});
    if (outcome.status === "applied") { turn.proposal = "applied"; turn.applied = outcome.count; syncActiveProposalPreview(); }
    else if (outcome.status === "cancelled") {
      try { prep.AI.inspect(turn.result.proposal, prep.project); } catch (error) { turn.proposal = "stale"; turn.proposalError = error.message; syncActiveProposalPreview(); }
    }
    scheduleSaveThread();
    render();
  }

  // ------------------------------------------------------------------ unified turn settlement & local CLI runtime
  function scheduleStreamRender() {
    if (streamTimer) return;
    streamTimer = setTimeout(() => { streamTimer = 0; render(); }, 60);
  }

  function abortLocalTurn(turnId) {
    if (!turnId) return;
    activeLocalTurns.delete(turnId);
    G.WaffleHost?.agentCancel?.(turnId);
    bridgeSession?.clearStaged?.();
  }

  function cancelAllLocalTurns() {
    for (const [turnId, entry] of [...activeLocalTurns.entries()]) {
      if (entry.turn.status === "working") { entry.turn.status = "failed"; entry.turn.code = "cancelled"; }
      abortLocalTurn(turnId);
    }
  }

  function stopLocalAgentRuntime() {
    cancelAllLocalTurns();
    offAgentEvents?.(); offAgentEvents = null;
    if (streamTimer) { clearTimeout(streamTimer); streamTimer = 0; }
  }

  function settleTurn(turn, outcome) {
    const h = host();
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
      turn.result = outcome.result;
      turn.status = "answered";
      if (outcome.result?.proposal) {
        turn.proposal = "pending";
        turn.proposalBaseRevision = h?.authoredRevision?.() ?? h?.revision?.();
      }
      if (outcome.partial) turn.partial = outcome.partial;
    } else {
      bridgeSession?.clearStaged?.();
      turn.status = "failed";
      turn.code = outcome.code || "provider_failed";
      if (outcome.detail) turn.errorDetail = outcome.detail;
      if (outcome.loginCmd) turn.loginCmd = outcome.loginCmd;
    }
    Overlay.clearInspectionHalo();
    syncActiveProposalPreview();
    scheduleSaveThread();
    render();
    reveal(turn);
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
      let stepRow = null;
      if (toolCallName) {
        stepRow = {tool: toolCallName, state: "running", summary: "live MCP", detail: JSON.stringify(ev.message?.params?.arguments || {}, null, 2)};
        entry.turn.reads.push(stepRow);
        scheduleStreamRender();
      }
      const reply = bridge ? await bridge.handleRequest(ev.message) : {
        jsonrpc: "2.0", id: ev.message?.id ?? null, error: {code: -32603, message: "Live editor bridge unavailable."}
      };
      if (!isLiveLocalTurn(ev.turnId, entry)) { replyStaleMcp(ev); return; }
      if (stepRow) {
        stepRow.state = reply?.error || reply?.result?.isError ? "failed" : "done";
        stepRow.summary = stepRow.state === "failed" ? "blocked" : "done";
        scheduleStreamRender();
      }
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

  function handleParsedCliEvent(entry, parsed) {
    if (!parsed || entry.turn.status !== "working") return;
    if (parsed.type === "delta" && parsed.text) {
      entry.turn.streamText += parsed.text;
      scheduleStreamRender();
    } else if (parsed.type === "message" && parsed.text) {
      entry.finalText = parsed.text;
      entry.turn.streamText = parsed.text;
      scheduleStreamRender();
    } else if (parsed.type === "tool_start") {
      entry.turn.reads.push({id: parsed.id, tool: parsed.name, state: "running", summary: "running", detail: JSON.stringify(parsed.input || {}, null, 2)});
      scheduleStreamRender();
    } else if (parsed.type === "tool_end") {
      const hit = entry.turn.reads.find(r => parsed.id && r.id === parsed.id) || entry.turn.reads.find(r => r.tool === parsed.name && r.state === "running");
      if (hit) {
        hit.state = parsed.isError ? "failed" : "done";
        hit.summary = parsed.isError ? "failed" : "done";
        if (parsed.result) hit.detail = String(parsed.result).slice(0, 1024);
      }
      scheduleStreamRender();
    } else if (parsed.type === "acp_permission") {
      const verdict = Adapters.evaluateAcpPermission(parsed.params, {trustMode: trust});
      sendAcpOrFail(entry, Adapters.buildAcpPermissionReply(parsed.id, verdict.allow, verdict.optionId));
    } else if (parsed.type === "acp_response") {
      if (parsed.error) { reportAcpFailure(entry, String(parsed.error.message || "ACP request failed.")); return; }
      if (parsed.id === 1 && entry.acpPhase === "init") {
        entry.acpPhase = "new";
        sendAcpOrFail(entry, Adapters.buildAcpNewSession({id: 2, cwd: entry.scratchDir || "", mcpCommand: entry.mcpCommand || "", mcpArgs: entry.mcpArgs || ["--mcp-stdio"]}));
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
    const hasStaged = !!bridgeSession?.stagedCount?.();
    const outcome = Adapters.resolveLocalTurnOutcome({
      exitEv, streamError: entry.streamError, stderrBuf: entry.stderrBuf,
      text: entry.finalText || turn.streamText, hasStaged, acpDone: entry.acpDone, loginCmd: entry.adapter.loginCmd
    });
    if (!outcome.ok) { settleTurn(turn, outcome); return; }
    const staged = hasStaged ? bridgeSession.finalizeProposal({tool: "agent." + entry.adapter.id, summary: "Agent workbench: " + entry.adapter.label}) : null;
    settleTurn(turn, {
      ok: true,
      result: {
        status: "answered", text: outcome.text.slice(0, MAX_ANSWER), citations: [],
        ...(staged ? {proposal: staged, proposalRevision: h?.authoredRevision?.() ?? h?.revision?.()} : {})
      },
      partial: outcome.truncated ? "CLI output exceeded size cap and was truncated." : null
    });
    if (turn.proposal === "pending" && trust === "write" && !writeLockMessage()) applyInlineProposal(turn);
  }

  async function sendLocal(turn, provider, promptToSend, owner) {
    const h = host(), doc = h?.doc?.(), project = h?.project?.();
    const context = {projectName: project?.name, docName: doc?.name, docKind: doc?.kind};
    const turnId = "turn-" + turn.token + "-" + Date.now();
    turn.turnId = turnId;
    turn.reads = [];
    turn.streamText = "";
    ensureBridge()?.clearStaged?.();
    ensureAgentEventListener();
    const spec = Adapters.buildTurnSpec({agentId: provider.agentId, turnId, prompt: promptToSend, context, trustMode: trust});
    const entry = {
      turnId, turn, adapter: provider.adapter, owner, finalText: "", stderrBuf: "", streamError: null,
      acpPhase: provider.adapter.protocol === "acp" ? "init" : null, acpDone: false,
      fullPrompt: Adapters.composePrompt(promptToSend, context, trust), parser: null
    };
    entry.parser = NDJSON.create({
      onLine: obj => { for (const ev of Adapters.parseLine(provider.agentId, obj)) handleParsedCliEvent(entry, ev); }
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
      if (provider.adapter.protocol === "acp") sendAcpOrFail(entry, Adapters.buildAcpInit(1));
    } catch (error) {
      abortLocalTurn(turnId);
      if (turn.status !== "working") return;
      const msg = String(error?.message || "Failed to launch local CLI.");
      host()?.info?.(msg);
      settleTurn(turn, {ok: false, code: Adapters.classifyMessage(msg) || "provider_failed", detail: msg, loginCmd: provider.adapter.loginCmd});
    }
  }

  function formatAttachmentContext() {
    if (!attachments.length) return "";
    const parts = attachments.map(a => {
      if (a.kind === "snip") {
        const meta = [];
        if (a.parts?.length) meta.push("parts=" + a.parts.slice(0, 12).join(","));
        if (a.nets?.length) meta.push("nets=" + a.nets.slice(0, 12).join(","));
        return a.token + (meta.length ? " (" + meta.join("; ") + ")" : "");
      }
      return a.summary ? a.token + " (" + a.summary + ")" : a.token;
    });
    return "[Context: " + parts.join(" | ") + "]\n";
  }

  // ------------------------------------------------------------------ request
  async function send() {
    if (!ui?.input) return;
    const raw = ui.input.value.trim(), provider = chosen();
    if (!raw || blocker() || !provider || isWorking()) return;
    const h = host();
    h.putMoveBack?.();
    snapshotActiveThread();
    const owner = G.WaffleProjectSession.capture(h, {document: true});
    const selection = h.selection();
    const promptToSend = (formatAttachmentContext() + raw).slice(0, 2000);
    const turn = {prompt: raw, provider: provider.id, providerLabel: provider.label, kind: provider.kind || "butter", status: "working", token: ++serial,
      context: contextLine().replace(/^Shares /, ""), artifacts: []};
    if (selection.length > MAX_SELECTION) turn.partial = "Only " + MAX_SELECTION + " of " + selection.length + " selected objects were shared.";
    turns.push(turn);
    setDraft("");
    closeMentionMenu();
    scheduleSaveThread();
    render();
    reveal(turn);
    if (provider.kind === "local") { await sendLocal(turn, provider, promptToSend, owner); return; }
    let outcome;
    try {
      const receipt = await applyCmd("butter.ai.ask", {provider: provider.id, prompt: promptToSend});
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
    turn.status = "failed"; turn.code = "cancelled";
    if (turn.kind === "local") abortLocalTurn(turn.turnId);
    Overlay.clearInspectionHalo();
    const p = state?.policy;
    if (turn.kind !== "local" && p?.allowed && hasButter()) applyCmd("butter.ai.set-policy", {allowed: true, tools: p.tools, proposeEdits: p.proposeEdits}).catch(() => { /* silent: cancelled */ });
    scheduleSaveThread();
    render();
    ui?.input?.focus();
  }

  // ------------------------------------------------------------------ WaffleToolSurface lifecycle
  // Reading starts at the question: a turn longer than the view shows its top, unless it ends in something to decide.
  function reveal(turn) {
    const body = ui?.body, node = body?.querySelector(".intel-transcript")?.lastElementChild;
    if (!node) return;
    const top = node.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop, room = body.clientHeight;
    body.scrollTop = node.offsetHeight > room && turn?.proposal !== "pending" ? top - 12 : body.scrollHeight;
    syncEdge();
  }
  // A hairline over the composer, only while the conversation runs on beneath it.
  // The header names the thread once its first question, which is that name, has gone under it.
  function syncEdge() {
    const b = ui?.body;
    if (!b) return;
    ui.composerWrap.toggleAttribute("data-over", b.scrollHeight - b.scrollTop - b.clientHeight > 2);
    const name = turns.length && b.scrollTop > 36 ? threadTitle(activeThread()) : "Threads";
    if (ui.threadName.textContent !== name) ui.threadName.textContent = name;
  }

  const GROWS = !!G.CSS?.supports?.("field-sizing", "content");
  function syncComposer() {
    if (!ui?.input) return;
    const b = blocker(), working = isWorking(), pick = chosen(), agent = agentName(pick?.label), name = host()?.doc?.()?.name || "this design";
    ui.input.disabled = !!b;
    ui.input.placeholder = b ? "" : turns.length ? "Ask a follow-up" : pick ? "Ask " + agent + " about " + name : "Ask about " + name;
    ui.askButton.hidden = working;
    ui.stopButton.hidden = !working;
    ui.askButton.disabled = !!b || !ui.input.value.trim();
    ui.askButton.dataset.variant = ui.askButton.disabled ? "secondary" : "primary"; // the accent marks what is ready
    if (!GROWS) { ui.input.style.blockSize = "auto"; ui.input.style.blockSize = ui.input.scrollHeight + "px"; }
    ui.trustPick.set(TRUST.find(([id]) => id === trust)[1], trust === "write" ? "warning" : null);
    ui.providerPick.b.hidden = (state?.providers?.length ?? 0) < 2;
    ui.providerPick.set(agent);
    ui.context.textContent = b ? "" : contextLine() + (trust === "write" && pick?.kind === "local" ? ". Changes apply by themselves." : "");
  }

  async function render() {
    if (!ui || !isOpen()) return;
    if (currentScopeKey() !== loadedScopeKey) { void loadThreadsForScope(); return; }
    const version = ++render.version, asking = tab === "ask", code = blocker()?.code;
    if (asking) {
      const notice = stateNotice(), {body} = ui, follow = isWorking() && body.scrollHeight - body.scrollTop - body.clientHeight < 32;
      ui.notice.replaceChildren(...(notice ? [notice] : []));
      renderAsk();
      if (follow) reveal(turns.at(-1));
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
    syncActiveProposalPreview();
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

  function setTab(id) {
    tab = id;
    if (ui) ui.body.scrollTop = 0;
    render();
    if (id === "ask" && ui) reveal(turns.at(-1));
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
        updateMentionMenu();
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); applyMention(mentionItems[mentionIndex]); return; }
      if (event.key === "Escape") { event.preventDefault(); closeMentionMenu(); return; }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
    else if (event.key === "Escape") {
      const working = turns.find(t => t.status === "working");
      if (working) { event.preventDefault(); stopTurn(working); }
    }
    event.stopPropagation();
  }

  function buildSurface(ctx) {
    surfaceCtx = ctx;
    const d = ctx.doc();
    const {head, sub: subHead, subTitle, threadName, modeBtn} = View.header(d, {threads: threadEntries, more: moreEntries,
      onMode: () => void toggleMode(), onNew: () => void newThread(), onBack: () => { setTab("ask"); ui?.input?.focus(); }});
    const composer = View.composer(d, {onAsk: () => { void send(); ui?.input?.focus(); }, onStop: () => { const t = turns.find(x => x.status === "working"); if (t) stopTurn(t); },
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
    const content = K.el("div", "agent-root", null, d);
    content.append(threadsRail, head, subHead, body);
    ctx.setFooterHidden(false);
    ui = {head, subHead, subTitle, threadName, modeBtn, threadList, body, ask, sub, ...composer};
    bindHostEvents();
    return {content, footer: composerWrap};
  }

  function bindHostEvents() {
    for (const off of offHost.splice(0)) off?.();
    const h = host();
    if (!h) return;
    for (const event of ["selection", "document", "change", "replace"]) {
      offHost.push(h.on?.(event, () => {
        if (event === "replace") {
          cancelSaveTimer();
          cancelAllLocalTurns(); Snip.cancel(); state = null; resetBridge(); Overlay.clearAll();
          writeConfirmed = false;
          if (trust === "write") trust = "review";
          turns.length = 0; threads = []; activeThreadId = null; attachments.length = 0;
          loadedScopeKey = null;
          if (isOpen()) { void loadThreadsForScope(true); void refresh(); }
          return;
        }
        if (event === "document") { cancelAllLocalTurns(); Snip.cancel(); Overlay.clearInspectionHalo(); }
        if (event === "change") { invalidateStaleProposals(); return; }
        if (isOpen()) render();
      }));
    }
    offHost.push(G.WafflePrefs?.on?.("butter.ai", () => refresh()));
  }

  async function open({prompt, finding, attachment, attachments: moreAttachments, focusMoved = host()?.watchFocus()} = {}) {
    const h = host();
    if (!h) return null;
    const owner = G.WaffleProjectSession.capture(h, {document: false});
    ensureBridge();
    const cmd = G.WaffleProjectSession.command(h, {live: true});
    const nextHandle = await G.WaffleShell.openTool({
      id: "agent", title: "Agent", className: "panel-ask intel-panel agent-workbench", scope: "any",
      defaultHost: workspaceMode === "agent" ? "left" : "right",
      preferredDockArea: workspaceMode === "agent" ? "left" : "right",
      tearable: true, defaultSize: {w: 380, h: 640}, minSize: {w: 300, h: 360},
      isCurrent: cmd.isCurrent, focusMoved, build: buildSurface, onReuse: () => true,
      onClose: () => {
        void persistActiveThread();
        stopLocalAgentRuntime();
        Snip.cancel();
        closeMentionMenu();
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
    if (finding) attachFinding(finding);
    if (attachment) addAttachment(attachment);
    if (Array.isArray(moreAttachments)) for (const a of moreAttachments) addAttachment(a);
    await refresh();
    if (!owner() || !isOpen()) return null;
    if (prompt != null) setDraft(prompt);
    if (!focusMoved?.()) ui?.input?.focus();
    return handle;
  }

  function close() { handle?.close?.(); }
  function toggle() { return isOpen() ? (close(), null) : open(); }
  function toggleMode() { return setWorkspaceMode(workspaceMode === "agent" ? "eda" : "agent"); }
  function sync(on) {
    if (!on) {
      cancelSaveTimer();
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
