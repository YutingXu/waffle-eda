"use strict";
// Desktop authority stays in the existing folder chooser and recent-project service.
if (!globalThis.WaffleProjectSession && typeof require === "function") require("../../kernel/runtime/project-session.js");
globalThis.WaffleLinksDesktop = (() => {
  const G = globalThis, L = G.WaffleLinks;
  let cached, hydration, following;
  const butterEnabled = feature => G.WaffleLabs?.butterEnabled?.(feature) ?? G.WafflePrefs?.get("butter." + feature) === true;
  const enabled = () => butterEnabled("links");
  const revision = G.WaffleProjectSession.authoredRevision;
  G.addEventListener?.("atrium-git-binding", () => cached?.index?.importCommits([], {replace:true}));
  G.WafflePrefs?.on?.("butter.links", ({value}) => {if (value !== true) clearIndex();});

  function clearIndex() {
    for (const off of cached?.subscriptions ?? []) off?.();
    cached = null;
  }

  function covered(editor = G.WaffleNavHost) {
    const folder = editor?.folderProject();
    if (!folder) return true;
    return folder.completeFor("links");
  }

  function currentIndex(id) {
    const editor = G.WaffleNavHost, project = editor?.project();
    if (!enabled() || project?.id !== id) return null;
    const folder = editor.folderProject(), undo = G.WaffleUndoStore, journal = G.WaffleJournal;
    if (cached?.editor !== editor || cached.project !== project || cached.folder !== folder || cached.undo !== undo) {
      clearIndex();
      const entry = cached = {editor, project, folder, undo, invalid:true, subscriptions:[]};
      entry.subscriptions.push(
        undo?.onAuthored((records, direction, live, action, restored) => {
          if (entry.invalid || live !== project) return;
          entry.invalid = true;
          entry.index = L.update(entry.index, project, records, direction);
          entry.revision = revision(editor);
          entry.restored = restored;
          entry.invalid = false;
        }),
        editor.on?.("change", detail => {
          // Undo publishes the restored records before the editor advances its revision.
          const stamp = revision(editor);
          if (entry.restored && detail?.source === "undo") entry.revision = stamp;
          else if (entry.revision !== stamp && !journal?.unrecorded()) entry.invalid = true;
          entry.restored = false;
        }),
        editor.on?.("replace", clearIndex),
        folder?.on((event, detail) => {
          if (event !== "loaded" || project !== editor.project() || entry.invalid) return;
          if (detail.kind === "project") entry.invalid = true;
          else if (detail.id) {
            const document = editor.docById(detail.id);
            if (document) {
              entry.index.clear(detail.id);
              L.addDocument(entry.index, document);
            } else if (detail.kind === "library" || detail.kind === "block" || detail.purpose === "disk") {
              L.addMetadata(entry.index, project, "library");
              L.addMetadata(entry.index, project, "layoutBlocks");
            }
          }
        }));
    }
    if (!cached.invalid && journal?.root() === project && journal.unrecorded()) journal.sync(project);
    const stamp = revision(editor);
    if (cached.invalid || cached.revision !== stamp) {
      cached.index = L.fromProject(project, cached.index);
      cached.invalid = false;
      cached.revision = stamp;
    }
    return cached.index;
  }
  // Backlinks of one target: from the index this window keeps for the project (it holds imported commits too),
  // else read from the project itself, so that showing an object's backlinks indexes nothing.
  function backlinkPage(project, target, options) {
    const held = cached?.project === project && cached.index && G.WaffleNavHost.project() === project ? currentIndex(project.id) : null;
    return held ? held.backlinkPage(target, options) : L.backlinkPage(project, target, options);
  }
  function resolveTargets(project, targets, {complete = true} = {}) {
    const entry = cached, editor = G.WaffleNavHost;
    if (complete && entry && entry.editor === editor && entry.project === project && !entry.invalid &&
        editor.project() === project && entry.folder === editor.folderProject() &&
        Number.isFinite(entry.revision) && entry.revision === revision(editor) && !editor.editInProgress?.() && covered(editor)) {
      const journal = G.WaffleJournal;
      if (entry.undo && !journal.unrecorded() && (journal.root() === project || journal.verifiedDocumentVersion(editor.doc?.()) != null) &&
          entry.index.matchesDocuments(project)) {
        const found = targets.map(target => L.resolveFromOwner(project, target, entry.index));
        if (found.every(Boolean)) return found;
      }
    }
    return L.resolveTargets(project, targets, {complete});
  }
  function complete() {
    const editor = G.WaffleNavHost, project = editor?.project();
    if (!enabled() || !project || covered(editor)) return null;
    const folder = editor.folderProject();
    if (hydration?.project !== project || hydration.folder !== folder) {
      const request = editor.requireProjectClosure({purpose:"links", assets:false}).catch(() => {
        // A failed closure may have installed some of its owners before encountering a missing file.
        if (cached?.project === project && cached.folder === folder) cached.invalid = true;
      }).finally(() => {if (hydration?.request === request) hydration = null;});
      hydration = {project, folder, request};
    }
    return hydration.request;
  }

  async function gitPage({offset, snapshot}, signal) {
    const native = G.WaffleHost;
    if (!native?.folderGitGrant || !native.gitQuery || signal?.aborted) return {status:"unavailable"};
    try {
      const result = await native.gitQuery("projectLog",
        {limit:100, skip:offset, recordLinks:true, ...(snapshot && {snapshot})}, {signal});
      return signal?.aborted ? {status:"unavailable"} : {...result, status:"ready"};
    } catch {
      return {status:"unavailable"};
    }
  }

  async function matchesFolder(native, folder, projectId) {
    if (!folder?.grant || !folder.manifest || folder.status?.state === "conflict") return false;
    const {lease} = await native.folderReadLease({grant:folder.grant});
    try {
      const {files} = await native.folderRead({grant:folder.grant, lease, paths:[folder.manifest]});
      const file = files?.find(row => row.path === folder.manifest);
      if (!file) return false;
      const bytes = file.bytes ?? Uint8Array.from(atob(file.data), character => character.charCodeAt(0));
      return G.WaffleFormat2Model.parse(bytes, {kind:"project"}).header.id === projectId;
    } finally {
      await native.folderRelease({grant:folder.grant, lease});
    }
  }
  const close = (native, folder) => folder?.grant ? native.folderClose({grant:folder.grant}).catch(() => {}) : null;
  /** Search recent projects by project ID without checking the links beta key and without opening a chooser.
   *  Calls visit(candidate, row) one at a time, closing each grant after visit finishes unless visit returns {keep: true}. */
  async function searchRecentById(native, projectId, visit, {readOnly = false, onError} = {}) {
    if (!native?.linkRecentProjects || !native.openRecent) return null;
    let matches;
    try { matches = await native.linkRecentProjects(projectId) || []; }
    catch (error) {
      if (error?.name === "AbortError" || error?.cancelled) throw error;
      onError?.(error, null);
      return null;
    }
    for (const row of matches) {
      let candidate, kept = false;
      try {
        [candidate] = await native.openRecent(row, readOnly ? {readOnly: true} : undefined) || [];
        const folder = candidate?.folderProject;
        if (folder && await matchesFolder(native, folder, projectId)) {
          const outcome = await visit(candidate, row);
          if (outcome) { kept = outcome.keep === true; return outcome; }
        }
      } catch (error) {
        if (error?.name === "AbortError" || error?.cancelled) throw error;
        onError?.(error, row);
        /* silent: probe. A changed recent entry cannot grant access. */
      } finally {
        if (!kept) await close(native, candidate?.folderProject);
      }
    }
    return null;
  }
  async function findProject(native, projectId) {
    const matches = await native.linkRecentProjects(projectId);
    if (matches.length > 1) return {status:"ambiguous-project", count:matches.length};
    if (matches.length === 1) {
      let candidate;
      try {
        [candidate] = await native.openRecent(matches[0]);
        if (await matchesFolder(native, candidate?.folderProject, projectId)) return {candidate};
      } catch { /* A changed recent entry cannot grant access. */ }
      await close(native, candidate?.folderProject);
    }
    const folder = await native.chooseProjectFolder({mode:"open"});
    if (!folder) return {status:"missing-project", projectId};
    try {
      if (await matchesFolder(native, folder, projectId)) return {candidate:{name:folder.manifest, folderProject:folder}};
    } catch (error) { await close(native, folder); throw error; }
    await close(native, folder);
    return {status:"project-mismatch", projectId};
  }
  async function reveal(target, editor, {focus = true} = {}) {
    const current = G.WaffleProjectSession.capture(editor, {revision:true, document:true});
    if (target.kind === "comment") {
      const comments = await G.WaffleLazy.need("WaffleReviewCommentsUI");
      if (!current()) return {status:"cancelled"};
      if (editor.project()?.id === target.projectId) {
        const threadId = editor.project().review?.records?.[target.objectId]?.thread ?? target.objectId;
        comments.focus(threadId, true);
      }
      return;
    }
    const feature = target.kind === "slide" ? "slides" : target.kind === "savedView" ? "savedViews" : null;
    if (feature && butterEnabled(feature)) {
      const editorCommands = G.WaffleButterEditor ?? await G.WaffleLazy.need("WaffleButterEditor");
      if (!current()) return {status:"cancelled"};
      const outcome = (await editorCommands.apply("butter." + feature + ".apply", {id:target.objectId}))?.result;
      if (outcome?.status !== "ready" && outcome?.status !== "partial") return outcome ?? {status:"unavailable-host"};
      return;
    }
    // A datasheet link opens the reader at its page fragment (page 1 without one).
    if (target.kind === "datasheet" && butterEnabled("datasheets")) {
      const reader = G.WaffleDatasheetReader ?? await G.WaffleLazy.need("WaffleDatasheetReader");
      if (!current()) return {status:"cancelled"};
      if (!await reader.openLink({id:target.datasheetId ?? target.objectId, page:target.page ?? 1})) return {status:"missing-fragment"};
      return;
    }
    // A saved query opens in Query. Other metadata with no place on the canvas says so.
    const query = target.kind === "savedQuery" && butterEnabled("query") && editor.project()?.savedQueries?.find(row => row.id === target.objectId);
    if (query) {
      if (!G.WaffleIntelUI) await G.WaffleLazy.need("WaffleButterEditor");
      const ui = G.WaffleIntelUI ?? await G.WaffleLazy.need("WaffleIntelUI");
      if (!current()) return {status:"cancelled"};
      await ui.open("query", {source:query.query.source});
      return;
    }
    if (!target.documentId) {
      if (!["comment", "slide", "savedView"].includes(target.kind)) editor.info(L.kindName(target.kind) + " " + (target.label || L.kindName(target.kind)) + " has no place on the canvas.");
      return;
    }
    const owner = G.WaffleProjectSession.capture(editor, {revision:true});
    await editor.selectDocument(target.documentId);
    if (!owner()) return {status:"cancelled"};
    if (editor.project()?.id !== target.projectId || editor.currentId() !== target.documentId)
      return {status:"missing-document", documentId:target.documentId};
    const itemId = target.presentedId ?? target.objectId;
    const doc = editor.doc(), item = doc?.items.find(row => row.id === itemId);
    if (item) {
      editor.select([item.id]);
      if (target.net) editor.setHighlight(target.net);
      const points = target.point && target.kind === "pin" ? [target.point] : G.Waffle.itemPoints(item, editor.defs().get(item.def), doc.kind);
      if (points?.length) editor.zoomTo(G.Waffle.bounds(points));
      if (focus) editor.canvas().focus();
    }
  }
  // focus:false leaves keyboard focus where the user is working (Properties) instead of the canvas.
  async function follow(target, {focus = true} = {}) {
    if (!enabled()) return {status:"disabled"};
    if (!L.address(target)) return {status:"invalid-link"};
    if (following) return {status:"busy"};
    const editor = G.WaffleNavHost;
    if (!editor) return {status:"unavailable-host"};
    following = target;
    try {
      if (editor.project()?.id !== target.projectId) {
        const native = G.WaffleHost;
        if (!native?.chooseProjectFolder) return {status:"missing-project", projectId:target.projectId};
        const origin = G.WaffleProjectSession.capture(editor);
        const location = await findProject(native, target.projectId);
        if (!location.candidate) return location;
        if (!enabled() || !origin()) {
          await close(native, location.candidate.folderProject);
          return {status:enabled() ? "cancelled" : "disabled"};
        }
        G.WaffleStartPage?.close();
        if (!await editor.openFiles([location.candidate], {expectedProjectId:target.projectId})) {
          await close(native, location.candidate.folderProject);
          return {status:"cancelled"};
        }
      }
      if (editor.project()?.id !== target.projectId) return {status:"project-mismatch", projectId:target.projectId};
      const lookup = () => resolveTargets(editor.project(), [target], {complete:covered(editor)})[0];
      let result = lookup();
      if (result.status === "partial") {
        const owner = G.WaffleProjectSession.capture(editor);
        await complete();
        if (!owner()) return {status:"cancelled"};
        result = lookup();
      }
      if (!enabled()) return {status:"disabled"};
      if (editor.project()?.id !== target.projectId) return {status:"project-mismatch", projectId:target.projectId};
      if (result.status === "found") {
        const problem = await reveal(result.target, editor, {focus});
        if (problem) return {...problem, target:result.target};
      }
      return result;
    } finally {following = null;}
  }
  async function copyLink(objectId) {
    const editor = G.WaffleNavHost, project = editor?.project();
    if (!enabled() || !project) return false;
    const selected = objectId ?? editor.selection()[0] ?? editor.currentId();
    const [result] = resolveTargets(project, [{projectId:project.id, objectId:selected}]);
    if (result.status !== "found") {editor.info(message("missing-identity")); return false;}
    return copyTarget(result.target);
  }
  async function copyTarget(target) {
    const editor = G.WaffleNavHost;
    if (!enabled() || !L.address(target) || editor?.project()?.id !== target.projectId) return false;
    const url = L.format(target);
    let copied = false;
    try {
      if (G.navigator?.clipboard?.writeText) {await G.navigator.clipboard.writeText(url); copied = true;}
    } catch { /* This WebView may only support the native copy event. */ }
    if (!copied) {
      const input = G.document.createElement("textarea"), previous = G.document.activeElement;
      input.className = "visually-hidden";
      input.value = url;
      G.document.body.append(input);
      input.select();
      try {copied = G.document.execCommand("copy");}
      finally {input.remove(); previous?.focus?.({preventScroll:true});}
    }
    if (!copied) {editor.info("The clipboard is unavailable."); return false;}
    editor.info("Copied link to " + target.label);
    return true;
  }
  function message(status) {
    return {
      disabled:"Waffle links are turned off in this profile's settings.",
      "invalid-link":"This is not a Waffle link.",
      "missing-project":"The project for this link could not be found.",
      "project-mismatch":"The chosen project does not match this link.",
      "ambiguous-project":"More than one recent project has this identity. Open the intended project first.",
      "missing-identity":"Choose an object with a saved identity.",
      "missing-object":"The object for this link is missing.",
      "missing-fragment":"This datasheet page is unavailable.",
      "missing-document":"The document for this link is unavailable.",
      "missing-frame":"The frame for this slide is unavailable.",
      partial:"Part of the project is still loading. Try again in a moment.",
      ambiguous:"More than one object has this identity.",
      cancelled:"Opening the link was cancelled.",
      busy:"Another Waffle link is opening."
    }[status] ?? "The Waffle link was not opened.";
  }
  // The one way to open a link. Every opener (the palette, Open Waffle Link…, Properties, notes and
  // the operating system) passes the link's whole address, as WaffleLinks.format writes it with its fragment.
  async function open(url, {focus = true} = {}) {
    const target = L.parse(url);
    let result;
    try {result = target ? await follow(target, {focus}) : {status:"invalid-link"};}
    catch (error) {G.WaffleNavHost?.info(error.message); return {status:"failed", message:error.message};}
    if (result.status !== "found") G.WaffleNavHost?.info(message(result.status));
    return result;
  }
  const receive = url => open(url).then(result => result.status === "found");
  return Object.freeze({index:currentIndex, backlinkPage, covered, complete, resolveTargets, gitPage, matchesFolder, searchRecentById, reveal, follow, open, message, copyLink, copyTarget, receive});
})();
