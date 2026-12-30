"use strict";
// Agent Workbench (WaffleAskUI): dockable, floatable, OS tear-off WaffleToolSurface with
// Cursor-style [EDA | Agent] mode toggle, @part/@net/@sheet/@finding mention completion,
// interactive context chips, live inspection halo, collapsible tool steps, auto-detected
// local CLI agents via native --mcp-stdio, and inline Tracing-Paper Ghost Proposal preview.
globalThis.WaffleAskUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const Overlay = G.WaffleAgentOverlay, Bridge = G.WaffleAgentBridge;
  const NDJSON = G.WaffleNDJSONStream, Adapters = G.WaffleCLIAdapters;
  const host = () => G.WaffleNavHost;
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
  const smBtn = (label, run, opts = {}) => K.button(label, {variant: "quiet", size: "sm", run, ...opts});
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
    auth_required: {title: "Sign-in required.", text: "Sign in with this CLI in your terminal, then try again.", tone: "warning", action: "retry"},
    rate_limited: {title: "Rate limit reached.", text: "Wait a moment and try again.", tone: "warning", action: "retry"},
    timeout: {title: "Timed out.", text: "The local CLI stopped after reaching its time limit.", tone: "danger", action: "retry"},
    binary_drift: {title: "Pinned binary changed.", text: "Re-confirm this CLI in Access before running it again.", tone: "warning", action: "access"},
    provider_failed: {title: "The provider did not answer.", text: "", tone: "danger", action: "retry"}
  };

  let handle = null, surfaceCtx = null, ui = null, tab = "ask", trust = "review", followAgent = false, workspaceMode = "eda";
  let savedEdaLayout = null, state = null, serial = 0, turnsProject = null;
  let bridgeSession = null, offBridge = null, offAgentEvents = null, offHost = [];
  let mentionMenu = null, mentionItems = [], mentionIndex = 0, mentionAnchor = null, streamTimer = 0;
  const turns = [], attachments = [], activeLocalTurns = new Map();
  const projectKey = () => host()?.project()?.id ?? null;
  const isOpen = () => !!(handle && handle.isOpen());

  function syncAppBarButton() {
    const btn = G.document?.getElementById("agent-open");
    if (btn) btn.setAttribute("aria-pressed", String(isOpen()));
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
      } else if (ev.type === "proposal_staged") {
        if (ev.proposal) Overlay.setProposalPreview(ev.proposal, null, {tone: "accent"});
        else Overlay.clearProposalPreview();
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

  const chosen = () => state?.providers.find(p => p.id === ui?.providerSelect?.value) ?? state?.providers[0];

  function blocker() {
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

  function copyText(text, label = "Copied to clipboard.") {
    const clip = G.navigator?.clipboard;
    if (clip && typeof clip.writeText === "function") {
      clip.writeText(String(text)).then(() => host()?.info?.(label), () => host()?.info?.("Unable to write to the clipboard."));
    } else {
      host()?.info?.("Clipboard is unavailable here.");
    }
  }

  async function runLocalCliAction(adapter, fn) {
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

  const pinLocalCli = (adapter, detectedPath) => runLocalCliAction(adapter, () =>
    G.WaffleHost.agentChoose({id: adapter.id, name: adapter.label, ...(detectedPath ? {path: detectedPath} : {})})
  );
  const forgetLocalCli = adapter => runLocalCliAction(adapter, () => G.WaffleHost.agentForget(adapter.id));

  function stateNotice() {
    const b = blocker();
    if (!b || b.code === "loading" || b.code === "none") return null;
    const manager = () => G.WaffleExtensions?.openManager?.();
    const firstDetected = () => {
      if (!state?.detected?.size || !Adapters) return null;
      for (const [id, p] of state.detected.entries()) {
        const a = Adapters.get(id);
        if (a) return {adapter: a, path: p};
      }
      return null;
    };
    return {
      "local-detected": () => {
        const hit = firstDetected(), actions = [];
        if (hit) actions.push(smBtn("Pin " + hit.adapter.label + "…", () => pinLocalCli(hit.adapter, hit.path), {variant: "primary"}));
        actions.push(smBtn("Access", () => setTab("access")));
        return K.notice({tone: "info", title: "Local CLI detected.",
          text: (hit ? hit.adapter.label + " was found at " + hit.path + ". " : "") + "Confirm and pin a local CLI binary to connect it directly to the live editor.",
          actions});
      },
      "butter-off": () => K.notice({tone: "info", title: "AI provider bridge inactive.",
        text: state?.desktopAgent
          ? "Pin a local CLI in Access, enable AI providers in Preferences, or connect via Project › AI integration…"
          : "Enable AI providers in Preferences or connect a local MCP client via Project › AI integration…",
        actions: state?.desktopAgent
          ? [smBtn("Access", () => setTab("access")), smBtn("AI integration…", () => host()?.act?.("mcp"))]
          : [smBtn("AI integration…", () => host()?.act?.("mcp"))]}),
      approval: () => K.notice({tone: "warning", title: "Approval required.",
        text: state.pending.map(e => e.name).join(", ") + " asks to act as an AI provider.",
        actions: [smBtn("Review…", manager)]}),
      "opted-out": () => K.notice({tone: "info", title: "Not shared with AI.",
        text: "This project has not allowed AI requests.",
        actions: [smBtn("Allow…", () => setTab("access"))]}),
      keychain: () => K.notice({tone: "warning", title: "Keychain unavailable.",
        text: "The system keychain did not answer for " + chosen().label + ".",
        actions: [smBtn("Try again", () => refresh(true))]}),
      key: () => K.notice({tone: "info", title: "Key needed.",
        text: chosen().label + " needs an API key in the system keychain.",
        actions: [smBtn("Add key…", () => configure(chosen().id))]})
    }[b.code]();
  }

  // ------------------------------------------------------------------ workspace [EDA | Agent] mode
  async function setWorkspaceMode(next) {
    if (next !== "eda" && next !== "agent") return;
    const h = host(), focusMoved = h.watchFocus(), dock = G.WaffleDock ?? await G.WaffleLazy.need("WaffleDock");
    h.afterWait(focusMoved, () => applyWorkspaceMode(next, dock));
  }
  function applyWorkspaceMode(next, dock) {
    if (next === workspaceMode) { ui?.modeSeg?.select?.(workspaceMode); return; }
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
    ui?.modeSeg?.select?.(workspaceMode);
  }

  // ------------------------------------------------------------------ context chips & @mentions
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

  function focusAttachment(att) {
    const h = host();
    if (!h || !att) return;
    if (att.itemId) {
      Overlay.setInspectionHalo({docId: att.docId, itemIds: [att.itemId], label: "Agent · " + att.label, followAgent: true});
      U.probe({documentId: att.docId, id: att.itemId}, {focus: false});
    } else if (att.net) {
      Overlay.setInspectionHalo({docId: att.docId, net: att.net, label: "Agent · net " + att.net, followAgent: true});
    } else if (att.finding?.at) {
      Overlay.setInspectionHalo({docId: att.docId, bounds: findingBounds(att.finding.at), label: "Agent · " + att.label, followAgent: true});
    }
  }

  function renderChips() {
    if (!ui?.chipsBar) return;
    const targetDoc = surfaceCtx?.doc?.();
    ui.chipsBar.replaceChildren(...attachments.map(att => K.chip(att.label, {
      icon: att.icon || "chip", title: att.finding?.text || att.token, doc: targetDoc,
      onOpen: () => focusAttachment(att), onRemove: () => removeAttachment(att)
    })));
    const selCount = host()?.selection?.()?.length ?? 0;
    if (ui.selBtn) {
      ui.selBtn.textContent = selCount ? "+ Sel (" + Math.min(selCount, MAX_SELECTION) + ")" : "+ Sel";
      ui.selBtn.disabled = !selCount;
    }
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
    const hit = /(?:^|[^\w@])@([a-zA-Z0-9_.:/-]*)$/.exec(val.slice(0, pos));
    if (!hit) { closeMentionMenu(); return; }
    const h = host();
    const list = Bridge.mentionCandidates(hit[1], {project: h?.project?.(), doc: h?.doc?.(), findings: activeFindings()});
    if (!list.length) { closeMentionMenu(); return; }
    mentionItems = list;
    mentionIndex = Math.min(mentionIndex, list.length - 1);
    mentionAnchor = {start: pos - hit[1].length - 1, end: pos};
    const d = surfaceCtx?.doc?.() || G.document;
    if (!mentionMenu) {
      mentionMenu = K.el("div", "ui-select-list agent-mention-popup", null, d);
      mentionMenu.id = "agent-mention-list";
      mentionMenu.dataset.completion = "";
      mentionMenu.setAttribute("role", "listbox");
      mentionMenu.setAttribute("aria-label", "Design mentions");
      G.WaffleLayer.attach(mentionMenu, ui.input, {leave: closeMentionMenu});
    }
    mentionMenu.replaceChildren(...list.map((item, idx) => {
      const opt = K.el("button", "ui-select-option", null, d);
      opt.type = "button";
      opt.id = "agent-mention-opt-" + idx;
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(idx === mentionIndex));
      opt.append(K.el("span", "ui-row-title", item.token, d), K.el("span", "ui-row-detail", item.detail || item.kind, d));
      opt.addEventListener("mousedown", e => { e.preventDefault(); applyMention(item); });
      return opt;
    }));
    const rect = ui.input.getBoundingClientRect();
    mentionMenu.style.minInlineSize = Math.max(180, Math.round(rect.width)) + "px";
    const menuH = Math.min(192, mentionMenu.offsetHeight || 160);
    G.WaffleLayer.at(mentionMenu, Math.round(rect.left), Math.max(8, Math.round(rect.top - menuH - 4)));
    ui.input.setAttribute("aria-expanded", "true");
    ui.input.setAttribute("aria-activedescendant", "agent-mention-opt-" + mentionIndex);
  }

  function applyMention(item) {
    if (!ui?.input || !mentionAnchor || !item) return;
    const val = ui.input.value;
    ui.input.value = val.slice(0, mentionAnchor.start) + item.token + " " + val.slice(mentionAnchor.end);
    const cursor = mentionAnchor.start + item.token.length + 1;
    ui.input.setSelectionRange(cursor, cursor);
    addAttachment({...item, label: item.token});
    closeMentionMenu();
    ui.input.focus();
  }

  // ------------------------------------------------------------------ Ask view & inline proposals
  function contextLine() {
    const h = host(), doc = h?.doc?.(), selection = h?.selection?.() || [], pick = chosen();
    const parts = ["Shares " + (doc?.name || "active document")];
    if (selection.length) parts.push(selection.length > MAX_SELECTION ? MAX_SELECTION + " of " + selection.length + " selected" : selection.length + " selected");
    if (attachments.length) parts.push(attachments.length + (attachments.length === 1 ? " chip" : " chips"));
    if (pick?.kind === "local") parts.push("live MCP · " + trust);
    else {
      const tools = state?.policy?.tools?.length ?? 0;
      parts.push(tools ? tools + (tools === 1 ? " read tool" : " read tools") : "no read tools");
    }
    return parts.join(" · ");
  }

  function syncActiveProposalPreview(focusedTurn = null, focusedIndex = null) {
    const active = focusedTurn || [...turns].reverse().find(t => t.proposal === "pending" && !t.ghostHidden && t.result?.proposal);
    if (!active || active.proposal !== "pending" || active.ghostHidden || !active.result?.proposal) {
      Overlay.clearProposalPreview();
      return;
    }
    Overlay.setProposalPreview(active.result.proposal, active.enabledOps, {focusedIndex, tone: "accent"});
  }

  function invalidateStaleProposals() {
    const h = host();
    if (!h) return;
    const rev = h.authoredRevision?.() ?? h.revision?.();
    let changed = false;
    for (const turn of turns) {
      if (turn.proposal === "pending" && turn.proposalBaseRevision != null && turn.proposalBaseRevision !== rev) {
        turn.proposal = "stale";
        turn.proposalError = "The design changed after this suggestion. Ask again for a fresh one.";
        changed = true;
      }
    }
    if (changed) { syncActiveProposalPreview(); render(); }
  }

  function renderAsk() {
    const b = blocker();
    if (b?.code === "loading") return [K.statusLine("Checking providers…", {busy: true})];
    if (b?.code === "none") return [K.empty({title: "No AI provider",
      text: "Providers come from extensions. Install one, then allow it for this project.",
      actions: [K.button("Extensions…", {size: "sm", run: () => G.WaffleExtensions?.openManager?.()})]})];
    if (!turns.length) return [K.empty({
      text: "Ask about " + (host()?.doc?.()?.name || "this design") + ". Type @ to mention parts, nets, sheets or findings; select a source to inspect it on the canvas."})];
    const transcript = K.el("div", "ui-transcript intel-transcript");
    transcript.setAttribute("role", "log");
    transcript.setAttribute("aria-live", "polite");
    for (const turn of turns) transcript.append(...renderTurn(turn));
    return [transcript];
  }

  function renderToolSteps(turn) {
    const reads = turn.reads ?? [];
    if (!reads.length) return [];
    const stepItems = reads.map(r => ({
      title: toolName(r.tool),
      state: r.state || "done",
      result: r.summary ?? (r.rows != null ? (r.rows + (r.rows === 1 ? " row" : " rows")) : ""),
      detail: r.detail ?? ("tool: " + r.tool + (r.rows != null ? "\nrows: " + r.rows : "") + (r.fields?.length ? "\nfields: " + r.fields.join(", ") : ""))
    }));
    return [K.turn("tool", K.steps(stepItems, {doc: surfaceCtx?.doc?.()}), {label: "Tool"})];
  }

  function renderTurn(turn) {
    const out = [];
    const question = K.turn("user", turn.prompt);
    question.append(K.el("span", "ui-turn-role intel-turn-context", "Shared: " + turn.context));
    out.push(question);
    out.push(...renderToolSteps(turn));
    if (turn.status === "working") {
      if (turn.streamText) {
        out.push(K.turn("assistant", K.el("p", "intel-answer", turn.streamText.slice(0, MAX_ANSWER)), {label: turn.providerLabel}));
      }
      const stop = smBtn("Stop", () => stopTurn(turn));
      stop.prepend(K.icon("stop"));
      const line = K.statusLine("Asking " + turn.providerLabel + "…", {busy: true});
      line.append(stop);
      out.push(line);
      return out;
    }
    if (turn.status !== "answered") {
      const info = FAILURES[turn.code] ?? FAILURES.provider_failed;
      const actions = [];
      if (turn.code === "auth_required" && turn.loginCmd) {
        actions.push(smBtn("Copy login command", () => copyText(turn.loginCmd, "Copied: " + turn.loginCmd)));
      }
      if (info.action === "retry") actions.push(smBtn("Ask again", () => { ui.input.value = turn.prompt; send(); }));
      else if (info.action === "access") actions.push(smBtn("Access", () => setTab("access")));
      out.push(K.notice({tone: info.tone, title: info.title, text: turn.errorDetail || info.text, actions}));
      return out;
    }
    const r = turn.result, citations = r.citations ?? [];
    const cite = (c, n) => K.cite(n, {label: "Source " + n + ": " + (c.label ?? c.evidence?.tool), run: () => probeCitation(targetOf(c), c)});
    const body = K.el("p", "intel-answer");
    const tickets = new Map(citations.map((c, i) => [c.ticket, i]));
    let placed = false;
    for (const piece of r.text.split(/(\[t\d+\.\d+\])/)) {
      const hit = /^\[(t\d+\.\d+)\]$/.exec(piece), at = hit && tickets.get(hit[1]);
      if (at != null) { body.append(cite(citations[at], at + 1)); placed = true; }
      else if (piece) body.append(piece.replace(/\[t\d+\.\d+\]/g, ""));
    }
    if (!placed) citations.forEach((c, i) => body.append(" ", cite(citations[i], i + 1)));
    const answer = K.turn("assistant", body, {label: turn.providerLabel});
    out.push(answer);
    const notes = [];
    if (r.text.length >= MAX_ANSWER) notes.push("Answer shortened at 4,000 characters.");
    if (r.citationsOmitted) notes.push(r.citationsOmitted + " more " + (r.citationsOmitted === 1 ? "source" : "sources") + " not shown (16 at most).");
    if (turn.partial) notes.push(turn.partial);
    if (notes.length) answer.append(K.statusLine(notes.join(" "), {tone: "warning"}));
    if (citations.length) {
      const rows = citations.map((c, i) => {
        const t = targetOf(c), doc = t?.documentId && host()?.project?.()?.documents.find(d => d.id === t.documentId);
        const item = doc?.items.find(row => row.id === (t.ownerId ?? t.id)), kind = item?.kind ?? c.evidence?.row?.kind;
        const row = K.row({title: item?.ref ?? item?.name ?? item?.text ?? c.evidence?.row?.ref ?? c.label ?? c.ticket,
          detail: [kind && kind[0].toUpperCase() + kind.slice(1), doc?.name ?? toolName(c.evidence?.tool)].filter(Boolean).join(" · "),
          meta: K.count(i + 1), run: t ? () => probeCitation(t, c) : undefined});
        if (!t) { row.dataset.state = "broken"; row.title = "This source has no location in the design."; }
        return row;
      });
      answer.append(K.section("Sources", {quiet: true}, K.list(rows, {role: "list", label: "Sources"})));
    }
    if (r.proposal) answer.append(proposalBlock(turn));
    if (r.suggestionRefused) answer.append(K.section("Suggested change", {quiet: true}, K.notice({tone: "warning", title: "Left out.", text: r.suggestionRefused})));
    return out;
  }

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

  function proposalBlock(turn) {
    const proposal = turn.result.proposal, slot = K.el("div", "intel-proposal-state");
    const ops = proposal.ops || [];
    if (!turn.enabledOps) turn.enabledOps = new Set(ops.map((_, i) => i));
    const isWholeOnly = Bridge.isWholeOnlyProposal(proposal);
    const opList = K.el("div", "agent-proposal-ops");
    opList.setAttribute("role", "list");
    const proj = host()?.project?.();
    ops.forEach((op, index) => {
      const docId = op.target === "document" ? (op.op === "add" ? op.value?.id : op.id) : op.document;
      const doc = proj?.documents?.find(d => d.id === docId);
      const item = op.target === "item" ? doc?.items?.find(i => i.id === op.id) : null;
      const label = (item?.ref || (op.target === "document" ? (doc?.name || op.value?.name) : null) || op.value?.ref || op.id || "Object") + " · " + (op.path?.join(".") || op.op);
      const row = K.el("div", "agent-proposal-op");
      row.setAttribute("role", "listitem");
      const cb = K.checkbox(label, {checked: turn.enabledOps.has(index), disabled: turn.proposal !== "pending" || isWholeOnly,
        onChange: on => {
          if (on) turn.enabledOps.add(index); else turn.enabledOps.delete(index);
          syncActiveProposalPreview(turn, index);
          updateApplyLabel();
        }});
      const diffNode = op.op === "add" ? K.badge("Added", "success")
        : op.op === "remove" ? K.badge("Removed", "danger")
        : U.opDiff(op);
      row.append(cb, diffNode);
      row.addEventListener("pointerenter", () => { if (turn.proposal === "pending") syncActiveProposalPreview(turn, index); });
      row.addEventListener("pointerleave", () => { if (turn.proposal === "pending") syncActiveProposalPreview(turn, null); });
      opList.append(row);
    });
    const ghostBtn = K.iconButton("locate", turn.ghostHidden ? "Show canvas preview" : "Hide canvas preview", {
      size: "sm", pressed: !turn.ghostHidden && turn.proposal === "pending",
      run: () => { turn.ghostHidden = !turn.ghostHidden; syncActiveProposalPreview(); render(); }
    });
    const reviewBtn = smBtn("Review…", () => reviewProposal(turn));
    const applyBtn = smBtn("Apply " + turn.enabledOps.size, () => applyInlineProposal(turn), {variant: "primary"});
    const updateApplyLabel = () => {
      applyBtn.textContent = turn.enabledOps.size === 1 ? "Apply 1" : "Apply " + turn.enabledOps.size;
      applyBtn.disabled = !turn.enabledOps.size || !!turn.applying;
    };
    updateApplyLabel();
    const headActions = turn.proposal === "pending" ? [ghostBtn, reviewBtn] : [];
    const footActions = K.el("div", "agent-proposal-actions");
    if (turn.proposal === "pending") {
      footActions.append(applyBtn);
      slot.append(K.statusLine("Not applied yet."), footActions);
    } else if (turn.proposal === "stale") {
      slot.append(K.notice({tone: "warning", title: "Out of date.",
        text: turn.proposalError ?? "The design or permission changed after this suggestion. Ask again for a fresh one."}));
    } else if (turn.proposal === "applied") {
      U.receipt(slot, {count: turn.applied, revision: turn.appliedRevision}, () => { turn.proposal = "undone"; render(); });
    } else if (turn.proposal === "undone") {
      slot.append(K.notice({text: "Undone."}));
    }
    return K.section("Suggested change", {quiet: true, actions: headActions}, opList, slot);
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
      render();
    }
  }

  async function reviewProposal(turn) {
    const h = host();
    if (!h || turn.applying) return;
    const prep = await prepareProposal(turn);
    if (!prep) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const warning = prep.sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(prep.sealing) : undefined;
    if (!prep.owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const outcome = await U.review({title: "Review suggested change", warning,
      source: "From " + turn.providerLabel + " · revision " + turn.result.proposalRevision + " · " + h.doc().name,
      rows: () => prep.AI.inspect(turn.result.proposal, prep.project),
      note: turn.result.proposal.ops.length > 1 ? "Connected wires move with the component, so the changes apply together." : undefined,
      apply: async () => {
        if (!prep.owner()) throw Object.assign(Error("The design changed during review."), {code: "stale_source"});
        const {count, revision} = await runProposalApply(prep.h, prep.AI, prep.ctx, turn.result.proposal);
        turn.appliedRevision = revision;
        return count;
      }});
    if (outcome.status === "applied") { turn.proposal = "applied"; turn.applied = outcome.count; syncActiveProposalPreview(); }
    else if (outcome.status === "cancelled") {
      try { prep.AI.inspect(turn.result.proposal, prep.project); } catch (error) { turn.proposal = "stale"; turn.proposalError = error.message; syncActiveProposalPreview(); }
    }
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
    render();
    ui?.body?.querySelector(".intel-transcript > :last-child")?.scrollIntoView({block: "nearest"});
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
    if (turn.proposal === "pending" && trust === "write") applyInlineProposal(turn);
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

  // ------------------------------------------------------------------ request
  async function send() {
    if (!ui?.input) return;
    const raw = ui.input.value.trim(), provider = chosen();
    if (!raw || blocker() || !provider || turns.some(t => t.status === "working")) return;
    const h = host();
    h.putMoveBack?.();
    const owner = G.WaffleProjectSession.capture(h, {document: true});
    const selection = h.selection();
    const attachedPrefix = attachments.length ? "[Context: " + attachments.map(a => a.token).join(" ") + "]\n" : "";
    const promptToSend = (attachedPrefix + raw).slice(0, 2000);
    const turn = {prompt: raw, provider: provider.id, providerLabel: provider.label, kind: provider.kind || "butter", status: "working", token: ++serial,
      context: contextLine().replace(/^Shares /, "")};
    if (selection.length > MAX_SELECTION) turn.partial = "Only " + MAX_SELECTION + " of " + selection.length + " selected objects were shared.";
    turns.push(turn);
    ui.input.value = "";
    closeMentionMenu();
    render();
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
        if (!owner()) { settleTurn(turn, {ok: false, code: "stale_source"}); return; }
        turn.reads = activity.requests.at(-1)?.readTools ?? [];
      } catch { turn.reads = []; } // silent: optional-cache
    }
    settleTurn(turn, owner() ? outcome : {ok: false, code: "stale_source"});
  }

  function stopTurn(turn) {
    turn.status = "failed"; turn.code = "cancelled";
    if (turn.kind === "local") abortLocalTurn(turn.turnId);
    Overlay.clearInspectionHalo();
    const p = state?.policy;
    if (turn.kind !== "local" && p?.allowed && hasButter()) applyCmd("butter.ai.set-policy", {allowed: true, tools: p.tools, proposeEdits: p.proposeEdits}).catch(() => {}); // silent: cancelled
    render();
    ui?.input?.focus();
  }

  // ------------------------------------------------------------------ Activity & Access views
  async function renderActivity() {
    if (!hasButter()) return [K.empty({text: "Enable AI providers to record request activity."})];
    const requests = (await readCmd("butter.ai.activity")).requests.slice().reverse();
    const names = new Map((state?.providers ?? []).map(p => [p.id, p.label]));
    const clear = smBtn("Clear…", confirmClear, {disabled: !requests.length});
    const head = K.section("Recent requests", {actions: [K.count(requests.length, {label: requests.length + " of " + MAX_LOG + " kept"}), clear],
      note: requests.length >= MAX_LOG ? "Full: the oldest request is dropped as each new one is added."
        : "The last " + MAX_LOG + " requests for this project, kept on this computer. Prompts and answers are shortened and redacted; keys and raw tool data are never kept."});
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

  async function confirmClear() {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const d = G.WaffleShell.dialog({title: "Clear AI activity?", body: [K.el("p", null, "This removes the request log for this project on this computer.")],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Clear", role: "primary", variant: "danger", run: async () => { if (owner && !owner()) return; await applyCmd("butter.ai.clear-activity", {}); }}]});
    if (await d.done === "Clear" && (!owner || owner())) render();
  }

  function renderLocalCliAccessSection() {
    const snippet = Adapters ? Adapters.mcpSnippet({platform: state?.localPlatform, mcpServerPath: G.WaffleHost?.mcpServerPath || ""}) : "";
    const copyBtn = smBtn("Copy MCP config", () => copyText(snippet, "Copied external MCP config."));
    if (!state?.desktopAgent) {
      return K.section("Local CLI agents", {actions: [copyBtn]},
        K.notice({tone: "info", title: "Desktop app only.",
          text: "Auto-detected local CLIs run inside the Waffle desktop app. Copy the MCP config to connect an external client."}));
    }
    const rows = (Adapters ? Adapters.list() : []).map(adapter => {
      const pinned = state.localTools?.[adapter.id], detectedPath = state.detected?.get(adapter.id);
      if (pinned) {
        return K.row({title: adapter.label, detail: pinned.resolvedPath || pinned.path, meta: K.badge("Pinned", "success"),
          actions: [smBtn("Change…", () => pinLocalCli(adapter)), smBtn("Forget", () => forgetLocalCli(adapter))], reveal: false, role: "listitem"});
      }
      if (detectedPath) {
        return K.row({title: adapter.label, detail: detectedPath, meta: K.badge("Detected", "accent"),
          actions: [smBtn("Pin…", () => pinLocalCli(adapter, detectedPath), {variant: "primary"}), smBtn("Choose…", () => pinLocalCli(adapter))], reveal: false, role: "listitem"});
      }
      return K.row({title: adapter.label, detail: 'Install and run "' + adapter.loginCmd + '"', meta: K.badge("Not found"),
        actions: [smBtn("Choose…", () => pinLocalCli(adapter))], reveal: false, role: "listitem"});
    });
    return K.section("Local CLI agents", {
      actions: [copyBtn],
      note: "Pinned binaries are verified by SHA-256 before every launch. Waffle never edits your CLI's global config files or reads its auth files."
    }, K.list(rows, {role: "list", label: "Local CLI agents"}));
  }

  async function renderAccess() {
    const out = [];
    if (!hasButter()) {
      out.push(renderLocalCliAccessSection(), K.empty({text: "Enable AI providers in Preferences to also manage extension providers."}));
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
          actions.push(K.button("Replace…", {variant: "quiet", size: "sm", run: () => configure(provider.id)}),
            K.button("Forget", {variant: "quiet", size: "sm", run: () => forget(provider.id)}));
        } else if (key.state === "unavailable") { words = null; fault = K.badge("Keychain unavailable", "warning"); }
        else { words = "No key"; actions.push(K.button("Add key…", {variant: "quiet", size: "sm", run: () => configure(provider.id)})); }
      }
      const detail = [words, provider.hosts.length ? provider.hosts.join(", ") : "Runs on this computer"].filter(Boolean).join(" · ");
      const row = K.row({title: provider.label, detail, meta: fault, actions, reveal: false, role: "listitem"});
      row.title = provider.label + "\n" + detail;
      return row;
    });
    for (const e of state.pending) providerRows.push(K.row({title: e.name, detail: "Waiting for approval in extensions",
      actions: [K.button("Review…", {variant: "quiet", size: "sm", run: () => G.WaffleExtensions?.openManager?.()})], reveal: false, role: "listitem"}));
    // Each row keeps its own columns, so a provider without buttons has the whole width of a narrow dock for its name.
    const providers = K.list(providerRows, {role: "list", label: "Providers"}); delete providers.dataset.columns; providers.dataset.wrap = "";
    out.push(K.section("Providers", {}, providerRows.length ? providers : K.empty({text: "No provider is installed. Providers come from extensions."})));
    out.push(renderLocalCliAccessSection());
    const setPolicy = next => applyCmd("butter.ai.set-policy", next).then(() => refresh(), error => host().info(error.message));
    const allow = K.switchRow("Allow AI requests for this project", {checked: p.allowed,
      onChange: on => setPolicy({allowed: on, tools: on ? p.tools : [], proposeEdits: false})});
    const queryOff = !U.enabled("query");
    const tools = TOOLS.map(([id, label]) => K.checkbox(label, {checked: p.tools.includes(id), disabled: !p.allowed || id === "query" && queryOff,
      onChange: on => setPolicy({allowed: true, tools: on ? [...p.tools, id] : p.tools.filter(t => t !== id), proposeEdits: p.proposeEdits})}));
    const canPropose = butterProviders.some(provider => provider.proposals);
    const propose = K.switchRow("Allow suggested edits", {checked: p.proposeEdits, disabled: !p.allowed || !canPropose,
      onChange: on => setPolicy({allowed: true, tools: p.tools, proposeEdits: on})});
    const toolGroup = K.el("div", "intel-checks");
    toolGroup.setAttribute("role", "group"); toolGroup.setAttribute("aria-label", "Read tools");
    toolGroup.append(...tools);
    out.push(K.section("This project", {note: "Applies to this project on this computer. A request shares only the active document, up to " +
      MAX_SELECTION + " selected objects and the tools allowed here. Nothing is sent until you choose Ask."},
      allow, K.section("Read tools", {quiet: true, level: 4}, toolGroup,
        ...(queryOff ? [K.el("p", "ui-section-note", "Design queries are turned off in this profile's settings.")] : [])),
      K.section("Suggested edits", {quiet: true, level: 4}, propose,
        ...(canPropose ? [] : [K.el("p", "ui-section-note", "Suggested edits need a provider with the propose edits permission.")]))));
    return out;
  }

  async function configure(provider) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const res = await credential(provider, "configure");
    if ((owner && !owner()) || !state) return;
    state.credentials.set(provider, res);
    render();
  }

  async function forget(provider) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    const d = G.WaffleShell.dialog({scope: "app", title: "Forget this key?", body: [K.el("p", null, "The key is removed from the system keychain. Requests to this provider stop until you add a key again.")],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Forget", role: "primary", variant: "danger"}]});
    if (await d.done !== "Forget") return;
    if (owner && !owner()) return;
    await credential(provider, "forget");
    if ((owner && !owner()) || !state) return;
    state.credentials.set(provider, {state: "missing"});
    render();
  }

  // ------------------------------------------------------------------ WaffleToolSurface lifecycle
  async function render() {
    if (!ui || !isOpen()) return;
    if (projectKey() !== turnsProject) { turns.length = 0; attachments.length = 0; turnsProject = projectKey(); Overlay.clearAll(); }
    const version = ++render.version;
    const notice = tab === "ask" ? stateNotice() : null;
    ui.notice.replaceChildren(...(notice ? [notice] : []));
    const nodes = tab === "ask" ? renderAsk() : !state ? [K.statusLine("Checking providers…", {busy: true})]
      : tab === "activity" ? await renderActivity() : await renderAccess();
    if (version !== render.version || !ui || !isOpen()) return;
    ui.body.replaceChildren(...nodes);
    const showFoot = tab === "ask" && (!state || state.providers.length > 0 || state.butterOff);
    surfaceCtx?.setFooterHidden?.(!showFoot);
    const b = blocker();
    ui.input.disabled = !!b;
    ui.askButton.disabled = !!b || turns.some(t => t.status === "working");
    ui.providerSelect.hidden = (state?.providers?.length ?? 0) < 2;
    ui.context.textContent = b ? "" : contextLine();
    renderChips();
    ui.modeSeg.select?.(workspaceMode);
    syncActiveProposalPreview();
  }
  render.version = 0;

  async function refresh(recheck = false) {
    const h = host(), owner = h && G.WaffleProjectSession.capture(h, {document: false});
    if (recheck && state) state.credentials.clear();
    let next = null;
    try { next = await readiness(); } catch (error) { host()?.info?.(error.message); return; }
    if (owner && !owner()) return;
    state = next;
    if (state && ui?.providerSelect) {
      const keep = ui.providerSelect.value;
      ui.providerSelect.replaceChildren(...state.providers.map(p => new Option(p.label, p.id)));
      if (state.providers.some(p => p.id === keep)) ui.providerSelect.value = keep;
    }
    render();
  }

  function setTab(id) {
    tab = id;
    ui?.tabs?.select?.(id);
    render();
  }

  function buildSurface(ctx) {
    surfaceCtx = ctx;
    const d = ctx.doc();
    const tabs = K.tabs([["ask", "Ask"], ["activity", "Activity"], ["access", "Access"]], {value: tab, strip: true, label: "Agent views", onChange: setTab});
    const modeSeg = K.segmented([["eda", "EDA"], ["agent", "Agent"]], {value: workspaceMode, size: "sm", label: "Workspace mode", onChange: setWorkspaceMode});
    const trustSeg = K.segmented([["read", "Read"], ["review", "Review"], ["write", "Write", {tone: "warning"}]], {value: trust, size: "sm", label: "Trust mode", onChange: v => { trust = v; }});
    const followBtn = K.iconButton("locate", "Follow agent on canvas", {size: "sm", pressed: followAgent, run: () => {
      followAgent = !followAgent;
      followBtn.setAttribute("aria-pressed", String(followAgent));
    }});
    const bar = K.el("div", "agent-bar", null, d);
    const leftGroup = K.el("div", "agent-bar-group", null, d), rightGroup = K.el("div", "agent-bar-group", null, d);
    leftGroup.append(modeSeg);
    rightGroup.append(trustSeg, followBtn);
    bar.append(leftGroup, rightGroup);
    const strip = K.el("div", "agent-strip", null, d);
    strip.append(tabs);
    const notice = K.el("div", "agent-notice", null, d);
    const body = K.el("div", "agent-body pane-scroll", null, d);
    const content = K.el("div", "agent-root", null, d);
    content.append(bar, strip, notice, body);

    const chipsBar = K.el("div", "ui-chips agent-chips", null, d);
    chipsBar.setAttribute("role", "group");
    chipsBar.setAttribute("aria-label", "Attached context");
    const composerWrap = K.el("div", "agent-composer-wrap", null, d);
    const input = /** @type {HTMLTextAreaElement} */ (K.el("textarea", "ui-field intel-composer-input", null, d));
    input.rows = 2;
    input.placeholder = "Ask about the active document (type @ for parts, nets, sheets, findings)";
    input.setAttribute("aria-label", "Question");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", "agent-mention-list");
    input.setAttribute("aria-expanded", "false");
    input.maxLength = 2000;
    input.addEventListener("input", updateMentionMenu);
    input.addEventListener("keydown", event => {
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
    });
    const selBtn = smBtn("+ Sel", attachSelection);
    const providerSelect = K.select([], {label: "Provider", onChange: () => render()});
    const askButton = smBtn("Ask", send, {variant: "primary"});
    const context = K.el("span", "intel-composer-context", null, d);
    const row = K.el("div", "intel-composer-row", null, d);
    const actions = K.el("div", "agent-composer-actions", null, d);
    actions.append(selBtn, providerSelect, askButton);
    row.append(context, actions);
    composerWrap.append(chipsBar, input, row);
    ctx.setFooterHidden(false);
    ui = {tabs, modeSeg, trustSeg, followBtn, notice, body, chipsBar, composerWrap, input, selBtn, providerSelect, askButton, context};
    bindHostEvents();
    return {content, footer: composerWrap};
  }

  function bindHostEvents() {
    for (const off of offHost.splice(0)) off?.();
    const h = host();
    if (!h) return;
    for (const event of ["selection", "document", "change", "replace"]) {
      offHost.push(h.on?.(event, () => {
        if (event === "replace") { cancelAllLocalTurns(); state = null; resetBridge(); Overlay.clearAll(); }
        if (event === "document") { cancelAllLocalTurns(); Overlay.clearInspectionHalo(); }
        if (event === "change") { invalidateStaleProposals(); return; }
        if (isOpen()) event === "replace" ? refresh() : render();
      }));
    }
    offHost.push(G.WafflePrefs?.on?.("butter.ai", () => refresh()));
  }

  async function open({prompt, finding, focusMoved = host()?.watchFocus()} = {}) {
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
        stopLocalAgentRuntime();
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
    if (finding) attachFinding(finding);
    await refresh();
    if (!owner() || !isOpen()) return null;
    if (prompt != null && ui?.input) ui.input.value = prompt;
    if (!focusMoved?.()) ui?.input?.focus();
    return handle;
  }

  function close() { handle?.close?.(); }
  function toggle() { return isOpen() ? (close(), null) : open(); }
  function toggleMode() { return setWorkspaceMode(workspaceMode === "agent" ? "eda" : "agent"); }
  function sync(on) {
    if (!on) {
      stopLocalAgentRuntime();
      close();
      resetBridge();
      turns.length = 0; attachments.length = 0; state = null;
      Overlay.clearAll();
      syncAppBarButton();
    }
  }

  G.WaffleNavCommon.ready(h => {
    h.registerAction("agent-toggle", () => toggle());
    h.registerAction("agent-mode-toggle", () => toggleMode());
  });

  return Object.freeze({
    open, close, toggle, toggleMode, setWorkspaceMode, sync, refresh, setTab,
    turns, attachFinding, attachSelection, bridge: () => ensureBridge(), overlay: Overlay
  });
})();
