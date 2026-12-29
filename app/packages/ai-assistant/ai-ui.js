"use strict";
// Agent Workbench (WaffleAskUI): dockable, floatable, OS tear-off WaffleToolSurface with
// Cursor-style [EDA | Agent] mode toggle, @part/@net/@sheet/@finding mention completion,
// interactive context chips, live inspection halo, collapsible tool steps, and inline
// Tracing-Paper Ghost Proposal preview with atomic 1-step Undo Apply + Undo receipt.
globalThis.WaffleAskUI = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const Overlay = G.WaffleAgentOverlay, Bridge = G.WaffleAgentBridge;
  const host = () => G.WaffleNavHost;
  const hasButter = () => !!G.WaffleButter && !!G.WaffleButterEditor && G.WaffleButter.state?.("ai")?.enabled === true;
  const applyCmd = (id, args) => {
    if (!G.WaffleButterEditor) throw Object.assign(Error("AI provider bridge is not active."), {code: "unsupported_command"});
    return G.WaffleButterEditor.apply(id, args);
  };
  const readCmd = async (id, args = {}) => {
    if (!G.WaffleButter) throw Object.assign(Error("AI provider bridge is not active."), {code: "unsupported_command"});
    return (await G.WaffleButter.run(id, args, {mode: "read"})).result;
  };
  const TOOLS = [["query", "Design queries"], ["inspect_component", "Selected components"], ["run_erc", "ERC findings"],
    ["run_drc", "DRC findings"], ["evaluate_calculation", "Selected calculations"], ["compare_revisions", "Revision comparison"],
    ["list_library", "Library search"], ["project_history", "Project history"]];
  const toolName = id => TOOLS.find(([key]) => key === id)?.[1] ?? id;
  const MAX_SELECTION = 8, MAX_ANSWER = 4000, MAX_LOG = 40;
  const FAILURES = {
    permission_denied: ["This project or tool is not allowed.", "Check Access."],
    stale_source: ["The selection, project or permission changed while asking.", "Nothing from this request was kept."],
    cancelled: ["Stopped.", "The provider's answer, if it arrives, is discarded."],
    credential_missing: ["No key is saved for this provider.", "Add one in Access."],
    credential_unavailable: ["The system keychain is unavailable.", "Add the key again or check the keychain."],
    invalid_provider_result: ["The provider's reply could not be used.", ""],
    invalid_arguments: ["The question could not be sent.", ""],
    unsupported_command: ["This provider is unavailable here.", ""],
    provider_failed: ["The provider did not answer.", ""]
  };

  let handle = null, surfaceCtx = null, ui = null, tab = "ask", trust = "review", followAgent = false, workspaceMode = "eda";
  let savedEdaLayout = null, state = null, serial = 0, turnsProject = null;
  let bridgeSession = null, offBridge = null, offHost = [];
  let mentionMenu = null, mentionItems = [], mentionIndex = 0, mentionAnchor = null;
  const turns = [], attachments = [];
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
    bridgeSession = Bridge.createSession(h, {
      trustMode: () => trust,
      findings: doc => activeFindings(doc)
    });
    offBridge = bridgeSession.on(ev => {
      if (ev.type === "canvas_highlight") {
        Overlay.setInspectionHalo({docId: ev.docId, itemIds: ev.itemIds, net: ev.net, bounds: ev.bounds, label: ev.label, followAgent});
      } else if (ev.type === "proposal_staged" && ev.proposal) {
        Overlay.setProposalPreview(ev.proposal, null, {tone: "accent"});
      }
    });
    return bridgeSession;
  }

  function activeFindings(doc) {
    const h = host(), targetDoc = doc || h?.doc?.();
    if (!targetDoc) return [];
    const out = [];
    const drc = G.WaffleDRCView?.violations?.(targetDoc.id) || [];
    for (const v of drc.slice(0, 24)) {
      out.push({key: v.key || v.id || v.ruleName || v.type, kind: "drc", severity: v.severity || "error",
        title: v.typeTitle || v.ruleName || v.type || "DRC", text: v.detail || "", documentId: targetDoc.id});
    }
    const checks = G.WaffleChecks?.violations?.({docs: [targetDoc.id]}) || [];
    for (const c of checks.slice(0, 24)) {
      out.push({key: c.key || c.id || c.check, kind: "check", severity: c.severity || "warning",
        title: c.ruleName || c.check || "Check", text: c.message || "", documentId: targetDoc.id});
    }
    return out;
  }

  // ------------------------------------------------------------------ readiness
  async function readiness() {
    if (!hasButter()) return {providers: [], policy: {allowed: false, tools: [], proposeEdits: false}, pending: [], credentials: new Map(), butterOff: true};
    const X = G.WaffleExtensions;
    const [{providers}, policy] = await Promise.all([readCmd("butter.ai.providers"), readCmd("butter.ai.policy")]);
    const pending = (X?.list?.() ?? []).filter(e => {
      const perms = X.permissions?.(e.id);
      return perms?.declared.includes("ai:provider") && (!perms.live["ai:provider"] || !e.enabled) &&
        !providers.some(p => p.id.startsWith(e.id + ":"));
    });
    const credentials = new Map();
    for (const p of providers) {
      if (!p.credential) { credentials.set(p.id, {state: "none"}); continue; }
      const known = state?.credentials.get(p.id);
      credentials.set(p.id, known ?? await credential(p.id, "status"));
    }
    return {providers, policy, pending, credentials, butterOff: false};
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
    if (state.butterOff) return {code: "butter-off"};
    if (!state.providers.length) return {code: state.pending.length ? "approval" : "none"};
    if (!state.policy.allowed) return {code: "opted-out"};
    const key = state.credentials.get(chosen().id);
    if (key?.state === "unavailable") return {code: "keychain"};
    if (key?.state === "missing") return {code: "key"};
    return null;
  }

  function stateNotice() {
    const b = blocker();
    if (!b || b.code === "loading" || b.code === "none") return null;
    const go = (label, run, variant = "quiet") => K.button(label, {variant, size: "sm", run});
    const manager = () => G.WaffleExtensions?.openManager?.();
    return {
      "butter-off": () => K.notice({tone: "info", title: "AI provider bridge inactive.",
        text: "Enable AI providers in Preferences or connect a local MCP client via Project › AI integration…",
        actions: [go("AI integration…", () => host()?.act?.("mcp"))]}),
      approval: () => K.notice({tone: "warning", title: "Approval required.",
        text: state.pending.map(e => e.name).join(", ") + " asks to act as an AI provider.",
        actions: [go("Review…", manager)]}),
      "opted-out": () => K.notice({tone: "info", title: "Not shared with AI.",
        text: "This project has not allowed AI requests.",
        actions: [go("Allow…", () => setTab("access"))]}),
      keychain: () => K.notice({tone: "warning", title: "Keychain unavailable.",
        text: "The system keychain did not answer for " + chosen().label + ".",
        actions: [go("Try again", () => refresh(true))]}),
      key: () => K.notice({tone: "info", title: "Key needed.",
        text: chosen().label + " needs an API key in the system keychain.",
        actions: [go("Add key…", () => configure(chosen().id))]})
    }[b.code]();
  }

  // ------------------------------------------------------------------ workspace [EDA | Agent] mode
  async function setWorkspaceMode(next) {
    if (next !== "eda" && next !== "agent") return;
    const dock = G.WaffleDock ?? await G.WaffleLazy.need("WaffleDock");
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
    const code = finding.key || finding.title || "finding";
    const slug = "finding:" + String(code).replace(/\s+/g, "_").slice(0, 48);
    addAttachment({
      kind: "finding", token: "@" + slug, label: finding.title || code,
      icon: "bolt", docId: finding.documentId ?? host()?.doc?.()?.id ?? null, finding
    });
    if (finding.at) {
      Overlay.setInspectionHalo({
        docId: finding.documentId ?? host()?.doc?.()?.id,
        bounds: [finding.at[0] - 1, finding.at[1] - 1, finding.at[0] + 1, finding.at[1] + 1],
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
      Overlay.setInspectionHalo({docId: att.docId, bounds: [att.finding.at[0] - 1, att.finding.at[1] - 1, att.finding.at[0] + 1, att.finding.at[1] + 1], label: "Agent · " + att.label, followAgent: true});
    }
  }

  function renderChips() {
    if (!ui?.chipsBar) return;
    const targetDoc = surfaceCtx?.doc?.();
    const nodes = attachments.map(att => K.chip(att.label, {
      icon: att.icon || "chip",
      title: att.finding?.text || att.token,
      doc: targetDoc,
      onOpen: () => focusAttachment(att),
      onRemove: () => removeAttachment(att)
    }));
    ui.chipsBar.replaceChildren(...nodes);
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
    const before = val.slice(0, pos);
    const hit = /(?:^|[^\w@])@([a-zA-Z0-9_.:/-]*)$/.exec(before);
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
    const rows = list.map((item, idx) => {
      const opt = K.el("button", "ui-select-option", null, d);
      opt.type = "button";
      opt.id = "agent-mention-opt-" + idx;
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(idx === mentionIndex));
      opt.append(K.el("span", "ui-row-title", item.token, d), K.el("span", "ui-row-detail", item.detail || item.kind, d));
      opt.addEventListener("mousedown", e => { e.preventDefault(); applyMention(item); });
      return opt;
    });
    mentionMenu.replaceChildren(...rows);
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
    const next = val.slice(0, mentionAnchor.start) + item.token + " " + val.slice(mentionAnchor.end);
    ui.input.value = next;
    const cursor = mentionAnchor.start + item.token.length + 1;
    ui.input.setSelectionRange(cursor, cursor);
    addAttachment({...item, label: item.token});
    closeMentionMenu();
    ui.input.focus();
  }

  // ------------------------------------------------------------------ Ask view & inline proposals
  function contextLine() {
    const h = host(), doc = h?.doc?.(), selection = h?.selection?.() || [];
    const parts = ["Shares " + (doc?.name || "active document")];
    if (selection.length) parts.push(selection.length > MAX_SELECTION ? MAX_SELECTION + " of " + selection.length + " selected" : selection.length + " selected");
    if (attachments.length) parts.push(attachments.length + (attachments.length === 1 ? " chip" : " chips"));
    const tools = state?.policy?.tools?.length ?? 0;
    parts.push(tools ? tools + (tools === 1 ? " read tool" : " read tools") : "no read tools");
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
      if (turn.proposal !== "pending") continue;
      if (turn.proposalBaseRevision != null && turn.proposalBaseRevision !== rev) {
        turn.proposal = "stale";
        turn.proposalError = "The design changed after this suggestion. Ask again for a fresh one.";
        changed = true;
      }
    }
    if (changed) {
      syncActiveProposalPreview();
      render();
    }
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
      state: "done",
      result: r.rows + (r.rows === 1 ? " row" : " rows"),
      detail: "tool: " + r.tool + "\nrows: " + r.rows + (r.fields?.length ? "\nfields: " + r.fields.join(", ") : "")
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
      const stop = K.button("Stop", {variant: "quiet", size: "sm", run: () => stopTurn(turn)});
      stop.prepend(K.icon("stop"));
      const line = K.statusLine("Asking " + turn.providerLabel + "…", {busy: true});
      line.append(stop);
      out.push(line);
      return out;
    }
    if (turn.status !== "answered") {
      const [title, text] = FAILURES[turn.code] ?? FAILURES.provider_failed;
      const actions = turn.code === "stale_source" || turn.code === "provider_failed" || turn.code === "cancelled"
        ? [K.button("Ask again", {variant: "quiet", size: "sm", run: () => { ui.input.value = turn.prompt; send(); }})]
        : turn.code === "permission_denied" ? [K.button("Access", {variant: "quiet", size: "sm", run: () => setTab("access")})] : [];
      out.push(K.notice({tone: turn.code === "cancelled" ? undefined : turn.code === "stale_source" ? "warning" : "danger", title, text, actions}));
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
    if (!placed) citations.forEach((c, i) => body.append(" ", cite(c, i + 1)));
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
    const r = turn.result, proposal = r.proposal, slot = K.el("div", "intel-proposal-state");
    const ops = proposal.ops || [];
    if (!turn.enabledOps) turn.enabledOps = new Set(ops.map((_, i) => i));
    const isWholeOnly = !!proposal.editor_source || ops.some(op => op.op !== "set" || op.path?.[0] === "points");
    const opList = K.el("div", "agent-proposal-ops");
    opList.setAttribute("role", "list");
    const h = host(), proj = h?.project?.();
    ops.forEach((op, index) => {
      const doc = proj?.documents?.find(d => d.id === op.document);
      const item = doc?.items?.find(i => i.id === op.id);
      const label = (item?.ref || op.value?.ref || op.id || "Object") + " · " + (op.path?.join(".") || op.op);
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
    const reviewBtn = K.button("Review…", {size: "sm", variant: "quiet", run: () => reviewProposal(turn)});
    const applyBtn = K.button("Apply " + turn.enabledOps.size, {size: "sm", variant: "primary", run: () => applyInlineProposal(turn)});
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

  async function applyInlineProposal(turn) {
    const h = host();
    if (!h || turn.proposal !== "pending" || turn.applying) return;
    turn.applying = true;
    render();
    try {
      h.putMoveBack?.();
      const owner = G.WaffleProjectSession.capture(h, {document: true, revision: true});
      const AI = G.WaffleAI ?? await G.WaffleLazy.need("WaffleAI");
      if (!owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); return; }
      const project = h.project();
      let sealing = [];
      try { sealing = G.WaffleProposal.releasesAdded(project, turn.result.proposal) ?? []; } catch { /* silent: probe */ }
      if (sealing.length) { turn.applying = false; await reviewProposal(turn); return; }
      const ctx = {project, folderProject: h.folderProject?.(), currentProject: h.project, defs: h.defs(), edit: h.edit};
      if (ctx.folderProject || turn.result.proposal.format2_base) {
        await AI.prepareFolderProposal(ctx, turn.result.proposal);
        if (!owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); return; }
      }
      AI.inspect(turn.result.proposal, project);
      const selected = [...(turn.enabledOps || [])].sort((a, b) => a - b);
      let appliedRev = null, count;
      const offRev = h.on?.("change", () => { if (appliedRev == null) appliedRev = h.revision(); });
      try {
        const raw = AI.apply(ctx, turn.result.proposal, selected.length === turn.result.proposal.ops.length ? undefined : selected);
        if (raw && typeof raw.then === "function") count = await raw;
        else { count = raw; appliedRev = h.revision(); }
      } finally { offRev?.(); }
      if (!count) throw Error("The edit was blocked. Check edit locks and released revisions.");
      turn.proposal = "applied";
      turn.applied = count;
      turn.appliedRevision = appliedRev ?? h.revision();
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
    const owner = G.WaffleProjectSession.capture(h, {document: true, revision: true});
    const AI = G.WaffleAI ?? await G.WaffleLazy.need("WaffleAI");
    if (!owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const project = h.project();
    const context = {project, folderProject: h.folderProject?.(), currentProject: h.project, defs: h.defs(), edit: h.edit};
    let sealing = [];
    try { sealing = G.WaffleProposal.releasesAdded(project, turn.result.proposal) ?? []; } catch { /* silent: probe */ }
    const warning = sealing.length ? (await G.WaffleLazy.need("WaffleRevisionsUI")).sealWarning(sealing) : undefined;
    if (!owner()) { turn.proposal = "stale"; syncActiveProposalPreview(); render(); return; }
    const outcome = await U.review({title: "Review suggested change", warning,
      source: "From " + turn.providerLabel + " · revision " + turn.result.proposalRevision + " · " + h.doc().name,
      rows: () => AI.inspect(turn.result.proposal, project),
      note: turn.result.proposal.ops.length > 1 ? "Connected wires move with the component, so the changes apply together." : undefined,
      apply: () => {
        if (!owner()) throw Object.assign(Error("The design changed during review."), {code: "stale_source"});
        let appliedRev = null;
        const offRev = h.on?.("change", () => { if (appliedRev == null) appliedRev = h.revision(); });
        const raw = AI.apply(context, turn.result.proposal);
        if (raw && typeof raw.then === "function") {
          return raw.then(count => { offRev?.(); turn.appliedRevision = appliedRev ?? h.revision(); return count; },
            err => { offRev?.(); throw err; });
        }
        offRev?.();
        turn.appliedRevision = h.revision();
        return raw;
      }});
    if (outcome.status === "applied") { turn.proposal = "applied"; turn.applied = outcome.count; syncActiveProposalPreview(); }
    else if (outcome.status === "cancelled") {
      try { AI.inspect(turn.result.proposal, project); } catch (error) { turn.proposal = "stale"; turn.proposalError = error.message; syncActiveProposalPreview(); }
    }
    render();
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
    const turn = {prompt: raw, provider: provider.id, providerLabel: provider.label, status: "working", token: ++serial,
      context: contextLine().replace(/^Shares /, "")};
    if (selection.length > MAX_SELECTION) turn.partial = "Only " + MAX_SELECTION + " of " + selection.length + " selected objects were shared.";
    turns.push(turn);
    ui.input.value = "";
    closeMentionMenu();
    render();
    try {
      const receipt = await applyCmd("butter.ai.ask", {provider: provider.id, prompt: promptToSend});
      if (turn.status !== "working") return;
      if (!owner()) {
        turn.status = "failed"; turn.code = "stale_source";
        Overlay.clearInspectionHalo();
        render();
        return;
      }
      turn.result = receipt.result;
      turn.status = receipt.result.status === "answered" ? "answered" : "failed";
      turn.code = receipt.result.code;
      if (receipt.result.proposal) {
        turn.proposal = "pending";
        turn.proposalBaseRevision = h.authoredRevision?.() ?? h.revision?.();
      }
    } catch (error) {
      if (turn.status !== "working") return;
      turn.status = "failed";
      turn.code = !owner() ? "stale_source" : (error.code ?? "provider_failed");
    }
    try {
      const activity = await readCmd("butter.ai.activity");
      if (!owner()) { Overlay.clearInspectionHalo(); render(); return; }
      turn.reads = activity.requests.at(-1)?.readTools ?? [];
    } catch { turn.reads = []; } // silent: optional-cache
    if (!owner()) { Overlay.clearInspectionHalo(); render(); return; }
    Overlay.clearInspectionHalo();
    syncActiveProposalPreview();
    render();
    ui?.body?.querySelector(".intel-transcript > :last-child")?.scrollIntoView({block: "nearest"});
  }

  function stopTurn(turn) {
    turn.status = "failed"; turn.code = "cancelled";
    Overlay.clearInspectionHalo();
    const p = state?.policy;
    if (p?.allowed && hasButter()) applyCmd("butter.ai.set-policy", {allowed: true, tools: p.tools, proposeEdits: p.proposeEdits}).catch(() => {}); // silent: cancelled
    render();
    ui?.input?.focus();
  }

  // ------------------------------------------------------------------ Activity & Access views
  async function renderActivity() {
    if (!hasButter()) return [K.empty({text: "Enable AI providers to record request activity."})];
    const requests = (await readCmd("butter.ai.activity")).requests.slice().reverse();
    const names = new Map((state?.providers ?? []).map(p => [p.id, p.label]));
    const clear = K.button("Clear…", {variant: "quiet", size: "sm", disabled: !requests.length, run: confirmClear});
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

  async function renderAccess() {
    if (!hasButter()) return [K.empty({text: "Enable AI providers in Preferences to manage provider access."})];
    const out = [], p = state.policy;
    const providerRows = state.providers.map(provider => {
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
    const setPolicy = next => applyCmd("butter.ai.set-policy", next).then(() => refresh(), error => host().info(error.message));
    const allow = K.switchRow("Allow AI requests for this project", {checked: p.allowed,
      onChange: on => setPolicy({allowed: on, tools: on ? p.tools : [], proposeEdits: false})});
    const queryOff = !U.enabled("query");
    const tools = TOOLS.map(([id, label]) => K.checkbox(label, {checked: p.tools.includes(id), disabled: !p.allowed || id === "query" && queryOff,
      onChange: on => setPolicy({allowed: true, tools: on ? [...p.tools, id] : p.tools.filter(t => t !== id), proposeEdits: p.proposeEdits})}));
    const canPropose = state.providers.some(provider => provider.proposals);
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
    const selBtn = K.button("+ Sel", {variant: "quiet", size: "sm", run: attachSelection});
    const providerSelect = K.select([], {label: "Provider", onChange: () => render()});
    const askButton = K.button("Ask", {variant: "primary", size: "sm", run: send});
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
        if (event === "replace") { state = null; resetBridge(); Overlay.clearAll(); }
        if (event === "change") { invalidateStaleProposals(); return; }
        if (isOpen()) event === "replace" ? refresh() : render();
      }));
    }
    offHost.push(G.WafflePrefs?.on?.("butter.ai", () => refresh()));
  }

  async function open({prompt, finding, focusMoved} = {}) {
    const h = host();
    if (!h) return null;
    const owner = G.WaffleProjectSession.capture(h, {document: false});
    ensureBridge();
    const cmd = G.WaffleProjectSession.command(h, {live: true});
    const spec = {
      id: "agent",
      title: "Agent",
      className: "panel-ask intel-panel agent-workbench",
      scope: "any",
      defaultHost: workspaceMode === "agent" ? "left" : "right",
      preferredDockArea: workspaceMode === "agent" ? "left" : "right",
      tearable: true,
      defaultSize: {w: 380, h: 640},
      minSize: {w: 300, h: 360},
      isCurrent: cmd.isCurrent,
      focusMoved,
      build: buildSurface,
      onReuse: () => true,
      onClose: () => {
        closeMentionMenu();
        Overlay.clearAll();
        for (const off of offHost.splice(0)) off?.();
        ui = null;
        surfaceCtx = null;
        handle = null;
        syncAppBarButton();
      }
    };
    const nextHandle = await G.WaffleShell.openTool(spec);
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

  function toggle() {
    if (isOpen()) { close(); return null; }
    return open();
  }

  function toggleMode() {
    return setWorkspaceMode(workspaceMode === "agent" ? "eda" : "agent");
  }

  function sync(on) {
    if (!on) {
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
    turns, attachFinding, attachSelection,
    bridge: () => ensureBridge(),
    overlay: Overlay
  });
})();
