"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");

// A detached native WebView is a project view. Only the adopted folder's
// authoritative editor has the capability that can write project members.
globalThis.WaffleProjectWindowClient = (() => {
  const G = globalThis, localKey = "projectWindows", W = G.WaffleWindowWorkspace;
  let identity, ownerSession, offSession = null, record, viewed, applying = false, snapshotQueue = Promise.resolve(), isWatching = false;
  let writerEpoch, draftErrorSeq = 0, publishedDraftError = null, requestedView, refreshing = null, refreshRequests = 0, submits = 0, installed = false;
  const warningOwner = Symbol("project-window-draft-warning");
  let draftError = null, draftErrorState = null;
  const auxiliaries = new Map();
  const pendingEdits = new Set();
  let proposals; // WaffleProposal, once a view shows: submit answers at once.
  // What this window has asked the writer and has no answer to yet (ask).
  const unanswered = new Set();
  let auxiliarySnapshot;
  let operations = Promise.resolve();
  // What the Windows list shows (butter-windows-ui.js): the writer, recovery, the local store and
  // detached views that have not yet received their first snapshot.
  const status = {writer:"ready", recovery:null, store:null, loading:new Set()};
  function setStatus(change) {
    Object.assign(status, change);
    G.dispatchEvent?.(new G.CustomEvent("atrium-window-workspace-status"));
  }
  G.WaffleLazy?.register?.("WaffleWindowsUI", {scripts:["shell/project-io-staging/window-commands-ui.js"]});
  const host = () => G.WaffleNavHost;
  const enabled = () => G.WafflePrefs?.get("butter.windows") === true;
  const native = payload => G.WaffleHost?.workspaceWindow?.(payload) ?? Promise.reject(Error("Project windows need a native editor host."));
  // A host need not answer for a writer that has gone: its going (writer-unavailable) ends the wait.
  function ask(request) {
    let end;
    const gone = new Promise((_, reject) => { end = reject; });
    unanswered.add(end);
    return Promise.race([native(request), gone]).finally(() => unanswered.delete(end));
  }
  const isMirror = () => identity?.writer === false;
  const diagnostic = error => host()?.info(error?.message || String(error));
  const copy = data => JSON.parse(JSON.stringify(data));

  function serial(action) {
    const result = operations.then(action);
    operations = result.catch(() => {});
    return result;
  }

  const UNAVAILABLE = "The project writer is unavailable.";
  // Refuses an edit, with nothing made, because the design is no longer the one it was made on.
  const designChanged = () => Object.assign(Error("The project changed. Review the current tab before editing again."), {changed:true});
  // What a detached window may edit: its own document, the library, and the project's records of the work on them. A
  // sheet symbol may bring its new sheet.
  const NOT_OWN = "This changes more than the document in this window. Do it in the main window.";
  const OWN_RECORDS = new Set(["rules", "ruleSets", "review", "signals", "insights", "numericExpressions", "simulation", "blobs", "componentFamilies",
    "savedViews", "slides", "savedQueries", "links", "linkAnchors", "datasheets", "datasheetAnnotations"]);
  function ownChanges(ops, document) {
    const own = op => op.target === "item" && op.document === document;
    const sheets = new Set(ops.filter(own).map(op => op.op === "add" ? op.value?.sheet : op.path?.[0] === "sheet" && op.after));
    return ops.every(op => own(op) || op.target === "library" || op.target === "project" && OWN_RECORDS.has(op.path?.[0]) ||
      op.target === "document" && (op.op === "set" ? op.id === document : op.op === "add" && op.value?.kind === "schematic" && sheets.has(op.value.id)));
  }

  async function describe() {
    if (identity && isMirror()) return identity;
    const editor = host(), session = editor?.folderProject();
    if (!enabled() || !session || session.temporary || session.standalone || session.readOnly)
      throw Error("Open an editable native Waffle project to manage its windows.");
    if (session === ownerSession && identity) return identity;
    const delegate = await native({operation:"describe", grant:session.grant, project:editor.project().id});
    if (session !== editor.folderProject()) throw Error("The project has changed.");
    offSession?.();
    identity = delegate;
    ownerSession = session;
    writerEpoch = G.crypto.randomUUID();
    draftErrorSeq = 0;
    publishedDraftError = session.draftMetrics?.()?.error || null;
    offSession = session.on?.((event, detail) => {
      if (event === "draft-error" && !detail?.parked && ownerSession === session)
        publishDraftError(detail?.message ?? null);
    }) ?? null;
    record = session.localState?.[localKey] ?? null;
    if (record?.owner && record.owner !== identity.window) {
      const rebind = layout => {
        const rename = id => id === record.owner ? identity.window : id;
        return {...layout, focused:rename(layout.focused), windows:layout.windows.map(row => ({...row, id:rename(row.id)}))};
      };
      record = {...record, owner:identity.window, current:rebind(record.current),
        saved:record.saved.map(entry => ({...entry, layout:rebind(entry.layout)}))};
    }
    if (!isWatching) {
      isWatching = true;
      // (A project shown edits nothing its other windows show: they see this window's edits only.)
      editor.onEdit(() => publish("change"));
      // What another window or a Git checkout changed in the folder is read here and shown in every window.
      editor.on("folder-owner", detail => { if (detail?.purpose === "disk") publish("change"); });
      for (const type of ["selection", "highlight"]) editor.on(type, () => publish(type));
    }
    return identity;
  }

  function publishDraftError(message) {
    const next = message || null, editor = host();
    if (!identity?.writer || !enabled() || editor?.folderProject() !== ownerSession) return;
    if (next === publishedDraftError) return;
    publishedDraftError = next;
    const seq = ++draftErrorSeq;
    if (!record?.current?.windows.some(row => row.id !== identity.window)) return;
    native({operation:"broadcast", value:{type:"draft-error", epoch:writerEpoch, seq, message:next}}).catch(diagnostic);
  }

  function syncDraftWarning(message, epoch, seq) {
    if (epoch == null) draftErrorState = null;
    else {
      if (draftErrorState && draftErrorState.epoch === epoch && seq < draftErrorState.seq) return;
      draftErrorState = {epoch, seq};
    }
    const next = message || null;
    if (draftError === next) return;
    draftError = next;
    if (!next) { if (G.WaffleRecover) G.WaffleRecover.hideWarning(warningOwner); return; }
    if (!G.document?.body) return;
    const show = U => {
      if (isMirror() && draftError === next) U.warning(G.WaffleAutosave, host(), next, warningOwner);
    };
    if (G.WaffleRecover) show(G.WaffleRecover);
    else G.WaffleLazy.need("WaffleRecover").then(show, diagnostic);
  }

  function publish(type) {
    const editor = host();
    if (!identity || applying || !enabled()) return;
    const presence = type !== "change" ? {document:editor.currentId(), selection:editor.selection(), net:editor.highlight()} : null;
    if (isMirror()) {
      if (presence) forward("selection", presence).catch(diagnostic);
      return;
    }
    if (editor.folderProject() !== ownerSession || !record?.current?.windows.some(row => row.id !== identity.window)) return;
    native({operation:"broadcast", value:{type:presence ? "selection" : type, revision:editor.authoredRevision(), presence}}).catch(diagnostic);
  }

  function applyNative(layout, focused = layout.focused) {
    const additional = [...auxiliaries].map(([id,row])=>({id, active:row.documentId, tabs:[row.documentId]}));
    return native({operation:"apply-layout", windows:[...layout.windows,...additional], focused});
  }

  async function apply(next, restoreSplit = false) {
    const session = ownerSession;
    checkWriter(session);
    const layout = next.current;
    const editor = host(), authority = layout.windows.find(row => row.id === identity.window);
    if (!authority) throw Error("The project’s main window must retain a tab.");
    const before = new Set(record?.current?.windows.map(row => row.id) ?? [identity.window]);
    await applyNative(layout);
    checkWriter(session);
    record = {...next, owner:identity.window};
    for (const row of layout.windows) if (!before.has(row.id)) status.loading.add(row.id);
    for (const id of status.loading) if (!layout.windows.some(row => row.id === id)) status.loading.delete(id);
    try { await session.setView({[localKey]:record}, {strict:true}); }
    catch (error) { setStatus({store:{message:error?.message || String(error)}}); throw error; }
    setStatus({store:null});
    checkWriter(session);
    const split = editor.captureWorkspaceSplit();
    if (restoreSplit || split && !authority.tabs.includes(split.secondary))
      await editor.applyWorkspaceSplit(authority.active, restoreSplit ? authority.split : null);
    else if (editor.currentId() !== authority.active) await editor.selectDocument(authority.active);
    else editor.moduleLoaded();
    return layout;
  }

  // The queue can outlive the workspace that submitted a local command.
  function inWorkspace(action, current) {
    const session = host().folderProject();
    return serial(async () => {
      checkWriter(session);
      await describe();
      checkWriter(session);
      if (current?.() === false) throw Error("The project or selection changed.");
      return action();
    });
  }

  async function layoutCommand(command, args, mode, from) {
    if (isMirror()) return forward("layout", {command, args, mode});
    const editor = host(), model = G.WaffleWorkspaceCommands;
    if (!model) throw Error("The window command catalogue is unavailable.");
    const preferred = command === "merge-all-windows" ? identity.window : from || identity.window;
    let current = record && {...record, current:{...record.current, focused:preferred,
      windows:record.current.windows.map(row => row.id === identity.window && row.tabs.includes(editor.currentId()) ?
        {...row, active:editor.currentId()} : row)}};
    if (command === "save-workspace-layout") {
      const members = editor.documentRefs().map(row=>row.id);
      let {layout} = W.restore(current?.current, identity.project, members, identity.window, editor.currentId(), {preserveWriter:true});
      const description = await native({operation:"describe"});
      checkWriter(ownerSession);
      const frames = new Map((description.frames || []).map(({id,bounds})=>[id,bounds]));
      for (const row of layout.windows) layout = W.plan(layout, "window-view", {window:row.id, tab:row.active,
        bounds:frames.get(row.id), split:row.id === identity.window ? editor.captureWorkspaceSplit() : undefined});
      current = {...current, version:W.version, project:identity.project, current:layout, saved:current?.saved || []};
    }
    const result = model.run(command, args, {project:identity.project, members:editor.documentRefs().map(row => row.id),
      active:editor.currentId(), initialWindow:identity.window, newWindow:G.crypto.randomUUID(), record:current, preserveWriter:true});
    if (result.next && mode === "write") {
      await apply(result.next, command === "restore-workspace-layout");
    }
    const {next, ...readable} = result;
    return readable;
  }

  function show(tab) {
    // While the editor checks whether it can replace the view, edits still belong to the last accepted snapshot.
    const request = requestedView = {tab};
    const current = () => requestedView === request;
    const result = snapshotQueue.catch(() => {}).then(async () => {
      if (!current()) return false;
      const packet = await ask({operation:"snapshot", value:{document:tab}});
      proposals ??= await G.WaffleLazy.need("WaffleProposal");
      if (!current() || packet.project.id !== identity?.project || packet.document !== tab) return false;
      const editor = host(), view = editor.currentId() === tab ? editor.captureViewState?.() : null;
      const presence = view && {selection:editor.selection(), netHighlight:editor.highlight()};
      applying = true;
      try {
        const sameRevision = viewed?.tab === tab && viewed.epoch === packet.epoch && viewed.revision === packet.revision;
        G.WaffleRevisionRecord.resume(packet.project, packet.draft);
        G.Waffle.setElsewhere(packet.project.id, packet.elsewhere);
        const accepted = await editor.replaceProject(packet.project, {force:true, dirty:false, workspaceMirror:true, sameRevision, document:tab, current});
        if (accepted === false || !current()) return false;
        viewed = Object.assign(request, {revision:packet.revision, epoch:packet.epoch});
        if ("draftError" in packet) syncDraftWarning(packet.draftError, packet.epoch, packet.draftErrorSeq ?? 0);
        if (packet.auxiliary) auxiliarySnapshot = packet.auxiliary;
        if (view) editor.applyViewState?.({...view, ...presence});
        if (status.recovery?.state === "reattaching") setStatus({writer:"ready", recovery:{state:"reattached"}});
        G.WaffleStartPage?.close?.();
        return true;
      } finally { applying = false; }
    }).finally(() => {
      // A failed switch leaves subsequent change events targeting the displayed tab.
      if (current()) requestedView = viewed;
    });
    snapshotQueue = result;
    return result;
  }

  async function refreshView() {
    refreshRequests++;
    if (refreshing || !requestedView) return;
    try {
      let requested;
      do {
        requested = refreshRequests;
        refreshing = show(requestedView.tab).catch(error => { if (requested === refreshRequests && requestedView) diagnostic(error); });
        await refreshing;
      } while (requested !== refreshRequests && requestedView);
    } finally { refreshing = null; }
  }

  async function shareSelection(value, rebroadcast = true) {
    if (!value || typeof value.document !== "string" || !Array.isArray(value.selection)) return false;
    if (host().currentId() === value.document) {
      applying = true;
      try { host().select(value.selection); host().setHighlight(value.net || ""); }
      finally { applying = false; }
    }
    if (rebroadcast) await native({operation:"broadcast", value:{type:"selection", presence:value}});
    return true;
  }

  async function receive(event) {
    try {
      if (event.type === "rpc") {
        try {
          const value = await serve(event.packet);
          await native({operation:"deliver", token:event.token, value});
        } catch (error) {
          await native({operation:"deliver", token:event.token, error:error.message});
        }
      } else if (event.type === "arrival") {
        const delegate = await native({operation:"describe"});
        if (delegate.writer) return;
        identity = delegate;
        G.WaffleKernelHost.get("collab")?.leave?.(true);
        if (!isWatching) {
          isWatching = true;
          for (const type of ["selection", "highlight"]) host().on(type, () => publish(type));
        }
        await show(event.tab ?? delegate.tab);
      } else if (event.type === "view") {
        if (isMirror()) await show(event.tab);
      } else if (event.type === "change") {
        if (isMirror() && requestedView) await refreshView();
      } else if (event.type === "selection" && isMirror()) await shareSelection(event.presence, false);
      else if (event.type === "draft-error" && isMirror() && (!event.epoch || !viewed?.epoch || event.epoch === viewed.epoch))
        syncDraftWarning(event.message, event.epoch, event.seq ?? 0);
      else if (event.type === "auxiliary" && isMirror() && event.window === identity.window) auxiliarySnapshot = event.value;
      else if (event.type === "probe" && isMirror() && viewed && viewed.tab === event.value?.docId) {
        const source = viewed, probe = await G.WaffleLazy.need("WaffleCrossProbe");
        if (!isMirror() || viewed !== source || applying || host().currentId() !== source.tab) return;
        applying = true;
        try { probe.go(event.value, event.keyboard); }
        finally { applying = false; }
      }
      else if (event.type === "closed" && identity?.writer && auxiliaries.has(event.window)) auxiliaries.delete(event.window);
      else if (event.type === "closed" && identity?.writer && record?.current?.windows.some(row => row.id === event.window)) {
        await serial(async () => {
          const next = {...record, current:W.plan(record.current, "close-window", {window:event.window})};
          if (ownerSession && host().folderProject() === ownerSession) {
            await apply(next);
          } else if (ownerSession && !ownerSession.closed) {
            record = {...next, owner:identity.window};
            status.loading.delete(event.window);
            await ownerSession.setView({[localKey]:record}, {strict:true}).catch(error => setStatus({store:{message:error?.message || String(error)}}));
          }
        });
      } else if (event.type === "writer-unavailable") {
        requestedView = undefined;
        if (viewed) viewed = {tab:viewed.tab};
        syncDraftWarning(null);
        for (const end of unanswered) end(Error(UNAVAILABLE));
        setStatus({writer:"unavailable", recovery:{state:"reattaching"}});
        host()?.info("Reopen the project to recover its shared writer.");
      }
    } catch (error) { diagnostic(error); }
  }

  function send(kind, data) {
    return ask({operation:"command", value:{kind, data}});
  }

  // The writer's receipt. A rejection has {changed} when the design changed, and {unknown} when it is not the writer's
  // answer: the edit may have been made.
  async function sendEdit(request) {
    let answer;
    try { answer = await send("edit", request); }
    catch (error) { throw Object.assign(Error(error?.message || String(error)), {unknown:true}); }
    if (answer?.refused) throw Object.assign(Error(answer.refused), {changed:answer.changed});
    return answer;
  }

  // What reads or changes the design goes after the edits made before it. A save or a command (READS) needs every one of
  // them made; the others answer with the revision that shows what they did.
  const READS = new Set(["save", "tool-action"]), CHANGES = new Set(["undo", "redo", "units"]);
  function forward(kind, data = {}) {
    if (!READS.has(kind) && !CHANGES.has(kind)) return send(kind, data);
    const request = {...data, document:viewed?.tab}, edits = READS.has(kind) ? [...pendingEdits] : [];
    return serial(async () => {
      await Promise.all(edits);
      const epoch = viewed?.epoch, answer = await send(kind, request);
      if (CHANGES.has(kind)) await shows(epoch, answer.revision);
      return answer;
    });
  }

  // Whether the view holds that revision of the writer's project, once the refresh that should bring it is over.
  async function shows(epoch, revision) {
    const holds = () => viewed?.epoch === epoch && viewed.revision >= revision;
    // The refresh under way may be from before it; the next one is not.
    if (!holds()) await refreshing;
    if (!holds()) {
      if (!refreshing) refreshView();
      await refreshing;
    }
    return holds();
  }

  function openAuxiliary({kind, documentId, deckId}) {
    return inWorkspace(async () => {
      const editor = host(), members = editor.documentRefs().map(row=>row.id);
      if (!identity.writer || kind !== "presenter" || !members.includes(documentId) || typeof deckId !== "string" || !deckId)
        throw Error("The presenter needs a deck from the active project.");
      if (!record) record = {version:W.version, project:identity.project, owner:identity.window,
        current:W.initial(identity.project,members,identity.window,editor.currentId()), saved:[]};
      const windowId = G.crypto.randomUUID(), row = {kind, documentId, deckId, snapshot:null};
      auxiliaries.set(windowId,row);
      try { await applyNative(record.current,windowId); }
      catch (error) { auxiliaries.delete(windowId); throw error; }
      return Object.freeze({windowId,
        update(snapshot) {
          return serial(async ()=>{
            if (!auxiliaries.has(windowId)) return false;
            const value = copy(snapshot);
            if (JSON.stringify(value).length > (1<<16)) throw Error("The presenter update is too large.");
            row.snapshot = value;
            return native({operation:"broadcast", value:{type:"auxiliary", window:windowId, value}});
          });
        },
        close() { return serial(()=>auxiliaries.delete(windowId) ? applyNative(record.current) : false); }
      });
    });
  }

  // Edits, Undo and Redo go to the writer in the order they were made. An edit made before the last one shows here was
  // made on the design before it: it waits, and is sent for the design shown then ({waited}). Its operations carry what
  // they replace, so the writer refuses it when something else changed that.
  // The writer's receipt, once the view holds the edit ({held}) or the refresh that should bring it is over: {alone} when
  // nothing else changed there since the edit was sent and this window submitted nothing after it. False when there was
  // nothing to send. Throws at once for an edit this window may not make.
  // planned: the edit holds only for the design it was made on, so it is refused instead of sent for a later one.
  // sending() runs just before the edit goes out, on the design it goes out for.
  function submit(before, after, label, {planned, sending} = {}) {
    const {revision:madeOn, tab:document, epoch} = viewed ?? {};
    if (!epoch) throw Error(UNAVAILABLE);
    const ops = proposals.diff(before, after);
    if (!ownChanges(ops, document)) throw Error(NOT_OWN);
    const turn = ++submits, sameDraft = G.WaffleProjectSession.capture(host(), {object:false});
    const result = serial(async () => {
      if (!ops.length) return false;
      if (!viewed?.epoch) throw Error(UNAVAILABLE);
      if (viewed.epoch !== epoch || !sameDraft()) throw designChanged();
      const {revision} = viewed, waited = revision !== madeOn;
      if (waited && planned) throw designChanged();
      sending?.();
      const receipt = await sendEdit({document, revision, epoch, waited, id:G.crypto.randomUUID(), label, ops});
      const held = await shows(epoch, receipt.revision);
      return {...receipt, held, alone:held && viewed.revision === receipt.revision && turn === submits};
    });
    pendingEdits.add(result);
    const settled = () => pendingEdits.delete(result);
    result.then(settled, settled);
    return result;
  }

  function probeHere(target, keyboard) {
    if (!isMirror()) return false;
    forward("probe", {target, keyboard, document:viewed?.tab}).catch(diagnostic);
    return true;
  }

  function routeProbe(value, keyboard) {
    if (!identity?.writer || ownerSession !== host().folderProject() || applying || !record?.current?.windows.some(row => row.id !== identity.window && row.active === value.docId)) return false;
    native({operation:"broadcast", value:{type:"probe", value, keyboard}}).catch(diagnostic);
    return true;
  }

  function inverse(ops) {
    return ops.filter(op => op.op === "set").map(({before, after, ...op}) => ({...op,
      ...(after !== undefined ? {before:after} : {}), ...(before !== undefined ? {after:before} : {})}));
  }

  function recoveredStructure(P, project, ops) {
    return ops.filter(op=>op.op !== "set").every(op=>{
      const records = op.target === "item" ? project.documents.find(doc=>doc.id === op.document)?.items : op.target === "document" ? project.documents : project.library;
      if (!records) return false;
      if (op.op === "remove") return !records.some(row=>row.id === op.id);
      return op.op === "add" && records.some(row=>row.id === op.value.id && P.equal(row,op.value));
    });
  }

  function checkWriter(session) {
    if (session !== host().folderProject()) throw Error(UNAVAILABLE);
  }

  // The authored revision that holds the edit, read before anything else can edit.
  async function applyGuarded(session, data, replay) {
    const editor = host(), P = await G.WaffleLazy.need("WaffleProposal");
    await session.requireClosure({purpose:"project"});
    await P.ready({version:2, ops:data.ops}, editor.project());
    return editor.afterWorkspaceGesture(() => {
      checkWriter(session);
      if (!replay && editor.authoredRevision() !== data.revision) throw designChanged();
      const project = editor.project();
      if (!Array.isArray(data.ops) || data.ops.length === 0 || !ownChanges(data.ops, data.document)) throw Error(NOT_OWN);
      const collab = G.WaffleKernelHost.get("collab");
      if (collab) {
        const touchesDoc = data.ops.some(op => op.target === "item" || op.target === "document");
        if (touchesDoc) {
          const docReason = typeof collab.guardDocument === "function" ? collab.guardDocument(data.document, {silent: true})
            : collab.isDocumentBlocked?.(data.document) ? "This document is locked by another editing session." : "";
          if (docReason) throw Error(docReason);
        }
        const ids = [...new Set(data.ops.flatMap(op => op.target === "item" || op.target === "library" || op.target === "document"
          ? [op.id ?? op.value?.id] : []).filter(Boolean))];
        if (ids.length) {
          const held = collab.guardObjects?.(ids, {silent: true}) || collab.held?.(ids) || "";
          if (held) throw Error(held);
        }
      }
      const proposal = {format:"atrium-ai", version:2, tool:"workspace-edit", project:project.name,
        document_ids:project.documents.map(row => row.id).sort(), source_sha256:null, ops:data.ops};
      // The tab's own editor already applied these edits, so the designator rules for automation
      // proposals do not apply; every guard and the validator still do. It judged designators and locks on the document it
      // showed: a designator another sheet has is refused here, and an edit that waited is judged again on this design.
      const {waited} = data, replayed = {designators:waited ? false : "elsewhere"};
      try { P.inspect(proposal, project, undefined, 0, replayed); }
      catch (error) {
        if (!replay) throw waited ? designChanged() : error;
        const original = inverse(data.ops);
        if (!recoveredStructure(P,project,data.ops)) throw error;
        if (original.length) P.inspect({...proposal, ops:original}, project, undefined, 0, replayed);
        return editor.authoredRevision();
      }
      const accepted = P.applyChecked(project, proposal, {designators:waited ? true : "elsewhere", validate:p => G.Waffle.validate(p, {normalize:false}),
        edit:(change, _, touched, scope) => editor.edit(waited ? change : G.Waffle.locks.declared("checked", change), typeof data.label === "string" ? data.label.slice(0,120) : "Edit in another window", touched, scope)});
      if (!accepted) throw Error(editor.lastInfo?.() || "The project writer declined this edit.");
      return editor.authoredRevision();
    });
  }

  // An error with {made} came after the edit: the project holds it, but it could not be kept for recovery.
  async function finishEdit(session, data, replay = false) {
    const made = {id:data.id, revision:await applyGuarded(session, data, replay)};
    try {
      await session.flushDrafts({required:true});
      checkWriter(session);
      const receipt = {...made, dirty:host().isDirty()};
      await session.setView({workspacePending:null, workspaceEditReceipt:receipt}, {strict:true});
      return receipt;
    } catch (error) { throw Object.assign(error, {made}); }
  }

  const assigned = from => record?.current?.windows.find(row => row.id === from)?.tabs;

  async function guardedEdit(session, data, from) {
    if (!data || typeof data.id !== "string" || !/^[a-f0-9-]{36}$/i.test(data.id))
      throw Error("The detached edit has no valid request identity.");
    const editor = host(), local = session.localState;
    if (data.epoch !== writerEpoch || !assigned(from)?.includes(data.document))
      throw designChanged();
    if (local.workspaceEditReceipt?.id === data.id) return local.workspaceEditReceipt;
    if (local.workspacePending) {
      if (local.workspacePending.id === data.id && local.workspacePending.document === data.document)
        return finishEdit(session, local.workspacePending, true);
      throw Error("The project writer needs to finish recovering its previous edit.");
    }
    if (data.revision !== editor.authoredRevision())
      throw designChanged();
    await session.setView({workspacePending:data}, {strict:true});
    try { return await finishEdit(session, data); }
    catch (error) {
      if (error.changed || editor.authoredRevision() === data.revision)
        await session.setView({workspacePending:null}, {strict:true});
      else error.unknown = !error.made;
      throw error;
    }
  }

  // What a detached window names parts beside (Waffle.everyDocument) is complete once every member has been read.
  let reading = null;
  function readMembers(session) {
    if (reading === session || session.completeFor("project")) return;
    reading = session;
    session.requireClosure({purpose:"project"}).then(() => publish("change"), diagnostic).finally(() => { if (reading === session) reading = null; });
  }

  async function snapshot(session, id, from) {
    const editor = host(), auxiliary = auxiliaries.get(from);
    if (typeof id !== "string" || !assigned(from)?.includes(id) && auxiliary?.documentId !== id)
      throw Error("The selected project tab is unavailable.");
    for (;;) {
      const revision = editor.authoredRevision();
      const documents = await session.workspaceDocuments(id);
      const packet = await editor.afterWorkspaceGesture(() => {
        checkWriter(session);
        if (revision !== editor.authoredRevision()) return null;
        if (documents[0]?.id !== id) throw Error("The selected project tab is unavailable.");
        const others = editor.project().documents.filter(row => !documents.includes(row));
        const currentDraftError = session.draftMetrics?.()?.error || null;
        publishedDraftError = currentDraftError;
        return {document:id, revision, epoch:writerEpoch, project:copy({...editor.project(), documents}), elsewhere:copy(others.map(row => G.Waffle.named(row))),
          draft:G.WaffleRevisionRecord.lineage(editor.project()),
          draftError:currentDraftError, draftErrorSeq,
          auxiliary:auxiliary?.snapshot ?? null};
      });
      if (packet) {
        readMembers(session);
        if (status.loading.delete(from)) setStatus({});
        return packet;
      }
    }
  }

  // An edit is always answered: with its receipt, {error} beside it when it was made but not kept, or why it was {refused},
  // {changed} beside it when the design changed.
  async function serve(packet) {
    try { return await perform(packet); }
    catch (error) {
      if (packet.value?.kind !== "edit" || error.unknown) throw error;
      return error.made ? {...error.made, error:error.message} : {refused:error.message, changed:error.changed};
    }
  }

  // A command about the whole project, started in a detached window: this window comes to the front and runs it, with the
  // document and the selection it was started on.
  async function runHere(session, {action, param, document, selection}) {
    const K = G.WaffleKeymap, editor = host();
    if (!K.handsOver(action, host().docById(document)?.kind)) throw Error("This command runs in its own window.");
    await applyNative(record.current, identity.window);
    checkWriter(session);
    G.focus?.();
    // What is in the way here is named in both windows: this one is in front now. (The Start page makes way.)
    G.WaffleStartPage?.close?.();
    const modal = G.document.querySelector("dialog:modal"), title = modal && (modal.getAttribute("aria-label") || modal.querySelector("h1,h2")?.textContent.trim());
    const why = modal ? "Close " + (title ? "“" + title + "”" : "the open dialog") + " in the main window first." : editor.showing() && editor.refusal(action);
    if (why) { editor.info(why); throw Error(why); }
    return editor.afterWorkspaceGesture(async () => {
      checkWriter(session);
      if (K.wholeProject(action, "here")) {
        await editor.selectDocument(document);
        checkWriter(session);
        if (editor.currentId() !== document) throw Error("The selected project tab is unavailable.");
        editor.select(selection);
        G.document.activeElement?.blur?.(); // (Print is of the document then, not of the panel used last here.)
      }
      // (Its own dialogs and messages are here: what it returns can wait for them. A panel already open comes to the
      // front: its command, a switch, would close it.)
      const command = K.command(action);
      if (param?.row) (await G.WaffleLazy.need("WaffleContextMenu")).runRow(editor, action);
      else if (command?.run && !command.keysFrom) editor.executeKey(K.target(command), param);
      else if (action !== "history-panel" || !G.WaffleWorkbench.revealPanel("history")) editor.act(action);
      return true;
    });
  }

  function perform(packet) {
    if (!identity?.writer || !enabled() || ownerSession !== host().folderProject()) throw Error(UNAVAILABLE);
    const session = ownerSession, editor = host();
    return serial(async () => {
      checkWriter(session);
      if (packet.operation === "snapshot") return snapshot(session, packet.value?.document, packet.from);
      const {kind, data} = packet.value;
      if (kind === "layout" && data.command === "return-tabs" && record?.current?.windows.some(row => row.id === packet.from))
        return returnNow(data.args ?? {}).then(layout => ({layout}));
      if (kind === "layout" && record?.current?.windows.some(row => row.id === packet.from)) {
        return layoutCommand(data.command, data.args, data.mode, packet.from);
      }
      if (kind === "selection") return shareSelection(data);
      if (kind === "edit") return guardedEdit(session, data, packet.from);
      if (kind === "probe") {
        const C = await G.WaffleLazy.need("WaffleCrossProbe");
        checkWriter(session);
        await session.requireClosure({purpose:"project"});
        checkWriter(session);
        // A pin or net reads the design worker's compiled project, never a compile on this thread.
        return C.withHierarchy("probe", data.document, hierarchy => {
          const result = C.resolve(editor.project(), editor.defs(), data.document, data.target, hierarchy);
          return !!result && C.go(result, !!data.keyboard, C.compiledHighlightScope(editor.project(), editor.defs(), result.net, hierarchy));
        }, data.target?.kind !== "part", editor);
      }
      if (kind === "save" && assigned(packet.from)?.includes(data.document))
        return editor.saveProject(data.all === true ? {all:true} : {only:[data.document]});
      if (CHANGES.has(kind) && assigned(packet.from)?.includes(data.document)) {
        const [before, revision] = await editor.afterWorkspaceGesture(() => {
          checkWriter(session);
          if (kind !== "units") {
            const collab = G.WaffleKernelHost.get("collab");
            const docReason = collab && (typeof collab.guardDocument === "function" ? collab.guardDocument(data.document, {silent: true})
              : collab.isDocumentBlocked?.(data.document) ? "This document is locked by another editing session." : "");
            if (docReason) throw Error(docReason);
          }
          const before = editor.authoredRevision();
          if (kind !== "units") editor.historyGo(kind === "undo" ? -1 : 1, null, data.document);
          else if (editor.units() !== data.units) editor.act("toggle-units");
          return [before, editor.authoredRevision()];
        });
        if (revision !== before) await session.flushDrafts({required:true});
        return {revision};
      }
      if (kind === "tool-action" && assigned(packet.from)?.includes(data.document)) return runHere(session, data);
      throw Error("This operation is unavailable in a detached project window.");
    });
  }

  // In the main window: the documents that other windows hold.
  const detachedTabs = () => new Set(enabled() && identity?.writer === true && host().folderProject() === ownerSession ?
    record?.current?.windows.filter(row => row.id !== identity.window).flatMap(row => row.tabs) : []);

  function visibleTabs(tabs) {
    if (isMirror()) {
      // replaceProject renders the tab strip before its promise settles.
      const tab = applying ? host().currentId() : viewed?.tab;
      return tabs.filter(row => row.id === tab);
    }
    const detached = detachedTabs();
    // (A command can show a detached window's document here: it has its tab while it is in front.)
    return tabs.filter(row => !detached.has(row.id) || row.id === host().currentId());
  }

  async function restore() {
    const owner = host()?.folderProject();
    if (!enabled() || !owner?.workspaceRecoveryReady || !owner.localState?.[localKey]) return;
    await G.WaffleLazy.need("WaffleButterEditor");
    if (host().folderProject() !== owner) return;
    await describe();
    if (ownerSession !== owner || host().folderProject() !== owner) return;
    const pending = owner.localState.workspacePending;
    if (pending) {
      setStatus({recovery:{state:"replaying", label:pending.label}});
      try { await finishEdit(owner, pending, true); }
      catch (error) {
        if (host().folderProject() !== owner) return setStatus({recovery:null});
        setStatus({recovery:{state:"conflict", label:pending.label, message:error.message}});
        throw error;
      }
      if (host().folderProject() !== owner) return setStatus({recovery:null});
      setStatus({recovery:{state:"reattached", label:pending.label}});
    }
    const current = W.restore(record.current, identity.project, host().documentRefs().map(row=>row.id), identity.window, host().currentId(), {preserveWriter:true}).layout;
    await apply({...record, current}, true);
  }

  // Saved layouts with what the list shows: window count, displays and documents that have gone.
  function layouts() {
    const members = new Set(host()?.documentRefs?.().map(row => row.id) ?? []);
    const key = layout => JSON.stringify(layout.windows.map(row => row.tabs));
    const now = record?.current && key(record.current);
    return (record?.saved ?? []).map(({name, layout}) => ({name, windows:layout.windows.length,
      displays:[...new Set(layout.windows.map(row => row.bounds?.display).filter(Boolean))],
      missing:layout.windows.flatMap(row => row.tabs).filter(tab => !members.has(tab)), active:key(layout) === now}));
  }

  // Dropping a detached tab back on the main window's strip, or Return in the Windows list.
  function returnTabs(args) {
    return inWorkspace(async () => {
      return isMirror() ? forward("layout", {command:"return-tabs", args, mode:"write"}) : returnNow(args);
    });
  }
  function returnNow({tab, window:windowId}) {
    {
      const current = record?.current;
      const source = current?.windows.find(row => row.id !== identity.window && (tab ? row.tabs.includes(tab) : row.id === windowId));
      if (!source) throw Error("This tab is already in the main window.");
      const moving = tab ? [tab] : source.tabs;
      const windows = current.windows.map(row => row.id === identity.window ? {...row, tabs:[...row.tabs, ...moving], active:moving[0]}
        : row === source ? {...row, tabs:row.tabs.filter(id => !moving.includes(id))} : row).filter(row => row.tabs.length);
      for (const row of windows) if (!row.tabs.includes(row.active)) row.active = row.tabs[0];
      return apply({...record, current:{...current, windows, focused:identity.window}});
    }
  }

  // Pending edit review (Windows list): the writer keeps a conflicting edit until someone discards it.
  function discardPending(recovery = status.recovery) {
    return inWorkspace(async () => {
      if (isMirror()) throw Error("Review the pending edit in the main window.");
      if (recovery !== status.recovery) throw Error("The pending edit changed. Review it again.");
      await ownerSession.setView({workspacePending:null}, {strict:true});
      setStatus({recovery:null});
    });
  }

  // A detached window closes once the main window has every edit made in it: one that is refused keeps it open.
  G.WaffleLeaveProject.register("window-edits", {order:"project", ask:t => t.sameProject || !pendingEdits.size ||
    Promise.all(pendingEdits).then(() => true)});
  // A mirror window never hosts or joins a standalone live session of its own.
  G.WaffleKernelHost.when("collab", collab => { if (isMirror()) collab?.leave?.(true); }, "project-window-client-mirror");

  function install() {
    if (installed || !G.WaffleHost?.workspaceWindow) return;
    installed = true;
    const actions = [["list-windows","List windows"], ["move-tab-to-new-window","Move tab to new window"], ["merge-all-windows","Merge all windows"]];
    const buttons = [];
    for (const [command,label] of actions) {
      const action = "butter.windows." + command;
      const button = G.WaffleNavCommon.menuItem("window",action,label);
      if (button) buttons.push(button);
      host().registerAction(action, async () => {
        if (!enabled()) return;
        const current = G.WaffleProjectSession.capture(host(), {document:command === "move-tab-to-new-window"});
        try {
          const B = await G.WaffleLazy.need("WaffleButterEditor");
          if (!current()) return;
          if (command === "list-windows") {
            const ui = await G.WaffleLazy.need("WaffleWindowsUI");
            if (current()) await ui.open();
          } else await B.apply(action, {});
        } catch (error) { if (current()) diagnostic(error); }
      });
    }
    G.WafflePrefs.on("butter.windows", () => {
      for (const button of buttons) button.hidden = !enabled();
    });
    G.addEventListener("atrium-window-workspace-ready", () => serial(restore).catch(diagnostic));
    serial(restore).catch(diagnostic);
    G.WaffleLazy.need("WaffleWindowsUI").then(ui => ui.installTabs(), diagnostic);
  }

  return Object.freeze({receive, serve, isMirror, visibleTabs, detachedTabs, forward, submit, copyProject:copy, probeHere, routeProbe, install,
    openAuxiliary, presenter:()=>auxiliarySnapshot && copy(auxiliarySnapshot), layouts, returnTabs, discardPending,
    status:() => ({...status, loading:[...status.loading], window:identity?.window ?? null, writerWindow:identity?.writer === true}),
    run:(command, args, context) => inWorkspace(() => layoutCommand(command, args, context.mode), context.isCurrent)});
})();
