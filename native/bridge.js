(() => {
  "use strict";
  // WKWebView (macOS) and WebKitGTK (Linux) expose a script message handler. WebView2
  // (Windows) exposes chrome.webview to the top-level document only; the host also checks
  // the sender's URL, so a subframe never reaches it.
  if (window.top !== window) return;
  const wk = window.webkit?.messageHandlers?.atriumHost;
  const webview = wk ? null : window.chrome?.webview;
  const channel = typeof __waffleTopFramePost === "function" ? {postMessage: __waffleTopFramePost} : wk ||
    (webview && window.top === window ? {postMessage: text => webview.postMessage(text)} : null);
  if (!channel) return;
  window.__waffleSystemAccent = color => {
    const accent = /^#[a-f0-9]{6}$/i.test(color || "") ? color : null;
    if (accent === window.__waffleHostAccent) return;
    window.__waffleHostAccent = accent;
    globalThis.WaffleTheme?.apply();
  };
  const send = channel.postMessage.bind(channel), stringify = JSON.stringify;
  let settleWorkspaceLaunch;
  if (window.__waffleLaunchSettle) {
    const d = window.document;
    let ready = false, posted = false, failed = false;
    function post() {
      if (posted) return;
      posted = true;
      send('{"action":"launchReady"}');
      if (window.__waffleUpdateReady) reportUpdateReady();
    }
    // A new version started by Install Update: the host keeps it only once the workbench itself has
    // started, whatever the launch shows, the start page included (src/Core/SelfUpdate.cs). A launch
    // whose preparation failed reports nothing, so the previous version is restored.
    function reportUpdateReady() {
      const workbench = globalThis.WaffleNavHost;
      if (typeof workbench?.prepareWorkbench !== "function") return;
      Promise.resolve().then(() => workbench.prepareWorkbench()).then(() => { if (!failed) send('{"action":"updateReady"}'); }, () => {});
    }
    function present(editor) {
      if (ready) return;
      ready = true;
      const paint = () => {
        // Let the settled frame paint. A transparent native window may not receive frame callbacks.
        requestAnimationFrame(() => requestAnimationFrame(post));
        setTimeout(post, 100);
      };
      try {
        const prepared = editor?.prepareLaunch?.();
        if (prepared?.then) prepared.then(paint, error => {failed = true; editor.info?.(error.message); paint();});
        else paint();
      } catch (error) {failed = true; editor?.info?.(error.message); paint();}
    }
    if (window.__waffleWorkspaceLaunch) {
      settleWorkspaceLaunch = () => {
        const host = globalThis.WaffleNavHost;
        if (host?.isStarter?.() === false) present(host);
        else send('{"action":"workspaceLaunchFailed"}');
      };
    } else {
      observeLaunch();
    }
    function observeLaunch() {
      let checks = 0, recovery, recovered = false;
      function check() {
        if (ready || d.readyState === "loading") return;
        const host = globalThis.WaffleNavHost;
        const projectOpen = host?.isStarter?.() === false;
        const dialog = d.querySelector("dialog[open]");
        if (!dialog && !projectOpen && !welcomeDisabled()) return;
        dialogs.disconnect();
        present(dialog?.matches?.(".sp-dialog.sp-launch") ? null : host);
      }
      function welcomeDisabled() {
        if (d.readyState !== "complete" || window.__waffleOpeningProject ||
            globalThis.WafflePref?.get("general.startPage") !== "never") return false;
        // Recovery may still reopen a project when Welcome is disabled.
        recovery ??= Promise.resolve(globalThis.WaffleAutosave?.boot?.()).catch(() => {}).then(() => { recovered = true; check(); });
        return recovered;
      }
      const dialogs = new MutationObserver(check);
      dialogs.observe(d, {subtree:true, attributeFilter:["open"]});
      // An updated version keeps looking, more slowly, for as long as the host waits (about two
      // minutes, src/Core/SelfUpdate.cs ReadyTimeout), so a slow healthy start still reports ready.
      const tick = () => {
        check();
        if (!ready && (++checks < 125 || window.__waffleUpdateReady && checks < 605)) { setTimeout(tick, checks < 125 ? 16 : 250); return; }
        dialogs.disconnect();
        if (ready || !window.__waffleUpdateReady) return;
        const editor = globalThis.WaffleNavHost, message = "Waffle didn't finish starting after the update.";
        if (typeof editor?.info === "function") editor.info(message); else console.warn(message);
      };
      tick();
    }
  }
  const pending = new Map();
  const verifiedReads = new WeakSet();
  const setPending = pending.set.bind(pending), getPending = pending.get.bind(pending), removePending = pending.delete.bind(pending);
  const markVerified = verifiedReads.add.bind(verifiedReads), isVerified = verifiedReads.has.bind(verifiedReads);
  const random = wk && channel === wk ? window.crypto?.getRandomValues?.bind(window.crypto) : undefined;
  const bytes = Uint8Array, hex = "0123456789abcdef";
  const untimedRequests = new Set(["supportDiagnostics", "inputDiagnostics", "crashHistory", "macShortcutGlyphs",
    "recentFiles", "folderStatus", "folderLocalState", "recalledImportExport", "notebookDropTarget", "notebookDropCancel",
    "agentList", "agentProbe", "agentSend"]);
  const dialogRequests = new Set(["open", "pick", "chooseProjectFolder", "chooseLibraryFolder", "externalToolChoose",
    "agentChoose", "folderPickAsset", "folderResolve", "nativeMemberExportCopy", "installProjectArchive", "folderConvertSibling",
    "reselectImportSave", "importSaveChoice", "writeImportExport", "export", "exportBinaryCopy", "printPDF"]);
  let next = window.__waffleBridgeRequestBase || 0;
  function request(action, payload = {}, verificationNonce, measure = true) {
    const id = ++next;
    // Elapsed round-trip time includes the host, IPC and any system picker.
    const timing = measure && !untimedRequests.has(action) ? globalThis.WaffleDiagnostics?.performance?.begin("native", "request") : null;
    return new Promise((resolve, reject) => {
      setPending(id,{resolve,reject,verificationNonce,verificationLease:verificationNonce && payload.lease,
        timing,dialog:!!timing && dialogRequests.has(action)});
      try {
        // The request id and action always win: a payload never names them (tool ids travel as toolId).
        send(stringify({...payload,id,action}));
      } catch (error) {
        removePending(id);
        timing?.end("failed");
        reject(error);
      }
    });
  }
  function receive(id,result,error,verified) {
    const job = getPending(id);
    if (!job || Boolean(job.verificationNonce) !== verified) return;
    removePending(id);
    let failure;
    if (verified && result?.verificationNonce !== job.verificationNonce)
      failure = Error("The native model verification reply could not be authenticated.");
    else if (verified && result?.lease !== job.verificationLease)
      failure = Error("The verified read did not match its native lease.");
    else if (error) {
      failure = Error(error);
      if (typeof result?.code === "string" && result.code) failure.code = result.code;
      if (/^The export destination (?:changed|grant expired)/.test(error))
        Object.assign(failure,{code:"stale_destination"});
    }
    if (failure) {
      job.timing?.end("failed");
      job.reject(failure);
    } else {
      job.timing?.end(result?.cancelled === true || job.dialog &&
        (result == null || result === false || result === "cancel" || Array.isArray(result) && !result.length) ? "cancelled" : "completed");
      job.resolve(result);
    }
  }
  function macShortcutGlyphs(labels) {return request("macShortcutGlyphs", {labels});}
  // Keep platform graphics out of startup and off hidden or disconnected controls.
  let macShortcuts;
  function macShortcutPresenter() {
    const observed = new Set(), visible = new Set(), hints = new WeakMap(), cache = new Map();
    let observer, frame = 0, fetching = false;
    function unobserve(node) {
      observer?.unobserve(node);
      observed.delete(node);
      visible.delete(node);
    }
    function validGlyph(value) {
      if (!value || typeof value.png !== "string" || value.png.length > 32768 || !/^[a-z0-9+/]+={0,2}$/i.test(value.png)) return null;
      const {width, height, descent} = value;
      return [width, height, descent].every(Number.isFinite) && width > 0 && width <= 22 && height > 0 && height <= 2 &&
        descent >= 0 && descent < height ? value : null;
    }
    function apply(node, hint, glyph) {
      if (!glyph) {
        if (hint.label.includes("⏎")) hint.visual.textContent = hint.spoken;
        return;
      }
      // This zero-sized inline element sits on the real text baseline. Its mask uses AppKit's descent.
      const baseline = document.createElement("span"), ink = document.createElement("span");
      baseline.className = "native-shortcut-baseline";
      baseline.setAttribute("aria-hidden", "true");
      ink.className = "native-shortcut-ink";
      ink.style.setProperty("--shortcut-width", glyph.width + "em");
      ink.style.setProperty("--shortcut-height", glyph.height + "em");
      ink.style.setProperty("--shortcut-descent", glyph.descent + "em");
      ink.style.setProperty("--shortcut-image", "url(data:image/png;base64," + glyph.png + ")");
      baseline.append(ink);
      hint.visual.after(baseline);
      node.setAttribute("data-native-rendered", "");
    }
    function schedule() {
      if (!visible.size || frame || fetching) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const labels = new Set();
        for (const node of visible) {
          if (!node.isConnected) {unobserve(node); continue;}
          const hint = hints.get(node);
          if (!hint?.visual.isConnected) {unobserve(node); continue;}
          if (cache.has(hint.label)) {apply(node, hint, cache.get(hint.label)); unobserve(node);}
          else if (labels.size < 32) labels.add(hint.label);
        }
        if (!labels.size) return;
        fetching = true;
        macShortcutGlyphs([...labels]).catch(() => null).then(reply => {
          for (const label of labels) {
            if (cache.size >= 256) cache.delete(cache.keys().next().value);
            cache.set(label, validGlyph(reply?.[label]));
          }
          fetching = false;
          schedule();
        });
      });
    }
    function intent(event) {
      if (observer || event && !event.isTrusted || typeof IntersectionObserver !== "function") return;
      window.removeEventListener("pointerdown", intent, true);
      window.removeEventListener("keydown", intent, true);
      observer = new IntersectionObserver(records => {
        for (const {target, isIntersecting} of records) {
          if (!observed.has(target)) continue;
          if (!target.isConnected) unobserve(target);
          else if (isIntersecting) visible.add(target);
          else visible.delete(target);
        }
        schedule();
      });
      for (const node of observed) {
        if (node.isConnected) observer.observe(node);
        else unobserve(node);
      }
    }
    window.addEventListener("pointerdown", intent, true);
    window.addEventListener("keydown", intent, true);
    function badge(node, visual, spoken) {
      const label = visual.textContent;
      if (!label || label.length > 64) return;
      node.toggleAttribute("data-native-rendered", false);
      node.dataset.nativeShortcut = label;
      hints.set(node, {label, visual, spoken});
      if (observed.size >= 512) {
        for (const item of observed) if (!item.isConnected) unobserve(item);
        if (observed.size >= 512) unobserve(observed.values().next().value);
      }
      observed.add(node);
      observer?.observe(node);
      schedule();
    }
    return {badge, intent};
  }
  const macPresenter = () => macShortcuts ??= macShortcutPresenter();
  window.__waffleReceive = (id,result,error)=>receive(id,result,error,false);
  if (random) Object.defineProperty(window,"__waffleReceiveVerifiedFolderRead",{
    value:(id,result,error)=>receive(id,result,error,true)
  });
  async function readVerifiedFolder(payload) {
    const nonce = random(new bytes(16));
    let challenge = "";
    for (let i = 0; i < nonce.length; i++) challenge += hex[nonce[i] >> 4] + hex[nonce[i] & 15];
    const result = await request("folderReadVerified",{...payload,verificationNonce:challenge},challenge);
    if (!Array.isArray(result?.files)) throw Error("The verified read returned an invalid file list.");
    const files = result.files.map(row => Object.freeze({...row,...(row?.model && {model:Object.freeze({...row.model})})}));
    const receipt = Object.freeze({lease:result.lease,files:Object.freeze(files)});
    markVerified(receipt);
    return receipt;
  }
  // Save on the native close prompt (closing or quitting with unsaved changes): the page's own Save,
  // in place or through the save panel. -> true only when it saved and nothing is left unsaved; a
  // cancelled panel or a failed save is false and the window stays open. With report, the outcome
  // also goes to the host as {action:"saveForClose", saved} (WebKitGTK and WebView2 cannot await a
  // script's promise); the page's "dirty" report always comes first.
  const editorWork = host => globalThis.WaffleLeaveProject?.unsaved(host, {reason:"close", settled:true});
  window.__waffleSaveForClose = async report => {
    let saved = false;
    try {
      const editor = globalThis.WaffleNavHost;
      if (typeof editor?.saveProject === "function") {
        if (editorWork(editor)) {
          // An editor changed while the native project question was up. Save-for-close
          // still requires a clean window, even if a discard would permit ordinary close.
          saved = await window.__waffleReviewClose("", false) && !editorWork(editor) && !editor.hasAnyDirty?.();
        } else if (typeof editor.sessions !== "function") {
          saved = await (editor.saveAll?.() ?? editor.saveProject()) !== false && !editor.isDirty?.();
        } else {
          const owner = editor.activeSession();
          saved = true;
          for (const session of [owner, ...editor.sessions().filter(s => s !== owner)]) {
            if (!session.disposed && session.isDirty() && !await globalThis.WaffleLeaveProject.saveForClose(editor, session)) {
              saved = false; break;
            }
          }
          if (saved && (editor.hasAnyDirty() || editor.isDirty() || editorWork(editor))) saved = false;
        }
      }
    } catch { saved = false; }
    if (report) channel.postMessage(JSON.stringify({action: "saveForClose", saved}));
    return saved;
  };
  const deferredForeignCloses = new Map();
  // A window with editor work or a foreign draft needs the page's ordered review before
  // any project question. The empty id means there is no foreign draft to review.
  window.__waffleReviewClose = async (id, report, deferDiscard = false) => {
    const host=globalThis.WaffleNavHost;
    let approved=false;
    const deferred=[];
    let leave;
    try {
      if (host && typeof id === "string") {
        const LP = globalThis.WaffleLeaveProject;
        leave = LP.begin(host, {reason:"close", settled:true, session:host.activeSession()});
        const reviewed = new Set();
        let nextId = id;
        approved = await leave.ask() && leave.current() && !leave.inactive;
        while (approved && nextId) {
          if (reviewed.has(nextId)) { approved = false; break; }
          reviewed.add(nextId);
          const session = host.sessions().find(s => s.imported?.id === nextId);
          if (!session) { approved = false; break; }
          const ok = await globalThis.WaffleForeignDrafts.review(host, true, session);
          deferred.push(nextId);
          if (ok !== true) { approved = false; break; }
          nextId = host.sessions().find(s => s.needsForeignReview() && !reviewed.has(s.imported.id))?.imported.id;
        }
        // Saving a tab can dirty a previously clean project. Check the editors and projects
        // after each answer, retaining a project discard only for the revision it covered.
        const discarded = new Map();
        while (approved) {
          if (!await leave.ready() || !leave.current() || leave.inactive) { approved = false; break; }
          const next = host.sessions().find(s => s.isDirty() && !s.imported && discarded.get(s) !== s.authoredRevision);
          if (!next) break;
          const revision = next.authoredRevision;
          const choice = await LP.confirmSave(next.name);
          if (!leave.current() || leave.inactive || next.disposed) { approved = false; break; }
          if (choice === "discard") discarded.set(next, revision);
          else if (choice !== "Save" || !await LP.saveForClose(host, next)) approved = false;
        }
        if (approved && id) {
          if (deferDiscard) {
            deferredForeignCloses.set(id, deferred);
          } else {
            for (let i = 0; i < deferred.length; i++) {
              if (await globalThis.WaffleForeignDrafts.finishReview(host, deferred[i], true) !== true) {
                approved = false;
                for (let j = i + 1; j < deferred.length; j++) await globalThis.WaffleForeignDrafts.finishReview(host, deferred[j], false);
                break;
              }
            }
          }
        }
        if (!approved) {
          for (const rid of deferred) await globalThis.WaffleForeignDrafts.finishReview(host, rid, false);
          host.syncHostDirty?.();
        } else if (!id) {
          host.syncHostDirty?.();
        } else {
          // Ensure the native host sees either the expected importId or a completely clean window so its close guard accepts approval.
          const editors = !!editorWork(host);
          const anyDirty = editors || !!(host.hasAnyDirty?.() ?? host.isDirty?.());
          const stillNeedsClose = anyDirty || !!(host.firstReviewImportId?.() || globalThis.WaffleForeignDrafts?.needsReview?.(host));
          const projectName = host.project?.()?.name;
          channel.postMessage(JSON.stringify({
            action:"dirty",
            dirty:anyDirty, editors,
            projectName:typeof projectName === "string" ? projectName : null,
            ...(stillNeedsClose ? {importId:id} : {})
          }));
        }
      }
    } catch (e) {
      approved = false;
      for (const rid of deferred) await globalThis.WaffleForeignDrafts?.finishReview?.(host, rid, false).catch?.(()=>{});
      host?.info?.(e.message);
    } finally {
      // No destructive commit: another window may still cancel the quit.
      leave?.cancel();
    }
    if (report) channel.postMessage(JSON.stringify({action:"foreignCloseReviewed",importId:id,approved:approved===true}));
    return approved===true;
  };
  window.__waffleFinishForeignClose = async (id, commit) => {
    const host = globalThis.WaffleNavHost;
    const ids = deferredForeignCloses.get(id) || [id];
    deferredForeignCloses.delete(id);
    let ok = true;
    for (const rid of ids) {
      if (await globalThis.WaffleForeignDrafts.finishReview(host, rid, commit) !== true) ok = false;
    }
    if (!commit) host?.syncHostDirty?.();
    return ok;
  };
  let dropInput, dropIntent = 0;
  function watchDropTarget(grant) {
    if (!webview) return;
    const intent = ++dropIntent;
    if (!grant) { dropInput?.watch(null); return; }
    if (dropInput) { dropInput.watch(grant); return; }
    globalThis.WaffleLazy?.need("WaffleNotebookNativeInput").then(module => {
      if (dropIntent !== intent) return;
      dropInput = module.create({
        target: options => request("notebookDropTarget",options),
        accept: options => request("notebookDropAccept",options),
        cancel: options => request("notebookDropCancel",options)
      });
      dropInput.watch(grant);
    }, () => {});
  }
  window.__waffleOpenLink = async url => {
    const lazy = globalThis.WaffleLazy;
    if (!lazy || typeof url !== "string" || url.length > 114 || !url.startsWith("waffle://")) return false;
    try {
      const prefs = await lazy.need("WafflePrefs");
      if (prefs.get("butter.links") !== true) return false;
      return (await lazy.need("WaffleLinksDesktop")).receive(url);
    } catch (error) {globalThis.WaffleNavHost?.info(error.message); return false;}
  };
  // WebView2 replies arrive as host messages: {id,result,error} or {command}.
  // Large folderRead payloads may arrive over WebView2 shared memory (sharedbufferreceived)
  // in either order relative to their JSON metadata reply.
  const sharedBuffers = new Map();
  function deliverSharedReply(id, entry) {
    if (!entry.reply || entry.buffers.size < entry.expected) return;
    sharedBuffers.delete(id);
    const {result, error} = entry.reply;
    if (!error && Array.isArray(result?.files)) {
      for (const file of result.files) {
        const index = file?.__sharedBuffer;
        if (typeof index === "number") {
          const buf = entry.buffers.get(index);
          if (!buf) { receive(id, null, "The shared project read buffer was missing.", false); return; }
          file.bytes = buf;
          delete file.__sharedBuffer;
        }
      }
    }
    receive(id, result, error, false);
  }
  webview?.addEventListener("sharedbufferreceived", event => {
    const meta = event.additionalData;
    let buffer = null;
    try {
      buffer = event.getBuffer();
      if (meta?.type !== "folderReadBuffer" || typeof meta.id !== "number" || typeof meta.index !== "number" || !getPending(meta.id)) return;
      if (!buffer) throw Error("it is empty");
      const copy = new Uint8Array(buffer.byteLength);
      copy.set(new Uint8Array(buffer));
      let entry = sharedBuffers.get(meta.id);
      if (!entry) sharedBuffers.set(meta.id, entry = {expected: 0, buffers: new Map(), reply: null});
      entry.buffers.set(meta.index, copy);
      deliverSharedReply(meta.id, entry);
    } catch (error) { // The read ends here: its reply would wait for this buffer for ever.
      sharedBuffers.delete(meta?.id);
      receive(meta?.id, null, "The shared project read buffer could not be read: " + error.message, false);
    } finally {
      if (buffer) webview.releaseBuffer?.(buffer);
    }
  });
  webview?.addEventListener("message", event => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "butterDropOffer") {
      void window.__waffleNativeDropOffer(message.token,message.x,message.y,message.file)
        .then(handled=>finishTypedDrop(message.token,handled));
      return;
    }
    if (message.type === "butterDropHover") {
      window.__waffleNativeDropHover?.(message.phase,message.x,message.y,message.files);
      return;
    }
    if (message.type === "butterDropUnsupported") {
      window.__waffleNativeDropUnsupported?.(message.files,message.accepted);
      return;
    }
    if (message.type === "notebookDropOffer") {
      if (dropInput) dropInput.offer(message);
      else request("notebookDropCancel",{grant:message.grant,dropToken:message.dropToken}).catch(()=>{});
      return;
    }
    if (message.type === "notebookDropCancelled") { dropInput?.cancelled(message.dropToken); return; }
    if (message.type === "folderChanged") return window.__waffleFolderChanged(message);
    if (message.type === "waffleLink") return window.__waffleOpenLink(message.url);
    if (message.type === "workspaceWindow") return window.__waffleWorkspaceEvent(message.event);
    if (message.type === "toolWindow") return window.__waffleToolWindowEvent(message.event);
    if (message.type === "agentEvent") return dispatchAgentEvent(message.event);
    if (message.type === "lanSocket") return lanSocketEvent(message);
    if (message.type === "sshSocket") return sshSocketEvent(message);
    if (message.type === "copyNativeDocuments") {
      if (typeof message.error === "string") return globalThis.WaffleNavHost?.info(message.error);
      if (Array.isArray(message.files)) return window.__waffleCopyNativeDocuments?.(message.files);
      return;
    }
    if (typeof message.id === "number") {
      const result = message.result ?? null, error = message.error ?? null;
      const sharedCount = !error && Array.isArray(result?.files)
        ? result.files.reduce((n, f) => n + (typeof f?.__sharedBuffer === "number" ? 1 : 0), 0) : 0;
      if (sharedCount > 0 && getPending(message.id)) {
        let entry = sharedBuffers.get(message.id);
        if (!entry) sharedBuffers.set(message.id, entry = {expected: sharedCount, buffers: new Map(), reply: null});
        else entry.expected = sharedCount;
        entry.reply = {result, error};
        deliverSharedReply(message.id, entry);
      } else {
        sharedBuffers.delete(message.id);
        window.__waffleReceive(message.id, result, error);
      }
    }
    else if (message.command === "pause-extensions") globalThis.WaffleExtensions?.pauseAll?.();
    else if (message.command === "review-foreign-close") window.__waffleReviewClose(message.importId,true);
    else if (message.command === "save-for-close") window.__waffleSaveForClose(true);
    else if (typeof message.command === "string") window.dispatchEvent(new CustomEvent("atrium-command",{detail:message.command}));
  });
  // Same-network WebSockets through the Windows host (LanSockets.cs) and managed SSH tunnels across
  // macOS, Linux, and Windows: lanOpen(url) and sshOpen(url) give the socket shape WaffleCollabPair
  // socketClass wraps as a WebSocket, supporting text and binary frames and propagating refusals.
  const lanSockets = new Map();
  const sshSockets = new Map();
  function decodeBytes(data) {
    if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(data);
    const text = atob(data), bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return bytes;
  }
  function encodeBytes(bytes) {
    if (typeof bytes.toBase64 === "function") return bytes.toBase64();
    // Full chunks are divisible by three so only the last chunk has padding.
    const chunks = [], size = 24 * 1024;
    for (let i = 0; i < bytes.length; i += size) chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + size))));
    return chunks.join("");
  }
  const toBytes = d => d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
  function parseSshUrl(raw) {
    let s = "";
    if (raw && typeof raw === "object") {
      if (typeof raw.url === "string") s = raw.url.trim();
      else if (typeof raw.target === "string") {
        const t = raw.target.trim(), at = t.indexOf("@");
        const user = at >= 0 ? t.slice(0, at) : "", rawHost = at >= 0 ? t.slice(at + 1) : t;
        const host = rawHost.includes(":") && !rawHost.startsWith("[") ? "[" + rawHost + "]" : rawHost;
        const portPart = (val, prefix, label) => {
          if (val === undefined || val === null || val === "") return "";
          const n = Number(val);
          if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error("Enter a valid " + label + " (1–65535).");
          return prefix + n;
        };
        s = "ssh://" + (user ? user + "@" : "") + host + portPart(raw.sshPort, ":", "SSH port") + (portPart(raw.remotePort, "/", "remote port") || "/48765");
      }
    } else {
      s = String(raw || "").trim();
    }
    const P = globalThis.WaffleCollabAccessPolicy;
    if (P?.parseSshTarget) {
      const parsed = P.parseSshTarget(s, false);
      if (!parsed) throw Error("Enter a valid SSH target such as ssh://host or ssh://user@host.");
      return {url: s, target: parsed.target, remotePort: parsed.remotePort || 48765, ...(parsed.sshPort ? {sshPort: parsed.sshPort} : {})};
    }
    if (!/^ssh:\/\//i.test(s) || s.length > 320 || /[\s"'`;&|$\\<>?#\x00-\x1f\x7f*]/.test(s))
      throw Error("Enter an SSH target such as ssh://host or ssh://user@host.");
    const m = /^ssh:\/\/(?:([A-Za-z0-9][A-Za-z0-9._-]{0,63})@)?(?:\[([0-9a-fA-F:.]{2,45})\]|([A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?))(?::([1-9]\d{0,4}))?(?:\/([1-9]\d{0,4}))?$/i.exec(s);
    const sshPort = m?.[4] ? Number(m[4]) : undefined, remotePort = m?.[5] ? Number(m[5]) : 48765;
    if (!m || (m[2] && m[2].includes(":::")) || (m[3] && m[3].includes("..")) || (sshPort && sshPort > 65535) || remotePort > 65535)
      throw Error("Enter a valid SSH target such as ssh://host or ssh://user@host.");
    return {url: s, target: (m[1] ? m[1] + "@" : "") + (m[2] || m[3]), remotePort, ...(sshPort ? {sshPort} : {})};
  }
  async function openHostSocket(sockets, open, sendText, sendBin, sendClose) {
    const opened = await open();
    if (typeof opened?.socket !== "number") throw Error(opened?.error || "The host did not open the socket.");
    const id = opened.socket;
    const s = {onmessage: null, onclose: null, onerror: null, bufferedAmount: 0, open: true,
      send(data) {
        if (!s.open) return;
        const u8 = toBytes(data);
        if (u8) {
          s.bufferedAmount += u8.byteLength;
          sendBin(id, encodeBytes(u8));
          return;
        }
        const text = String(data);
        s.bufferedAmount += text.length;   // the host reports each send as it leaves (drain)
        sendText(id, text);
      },
      close() {
        if (!s.open) return;
        s.open = false;
        sockets.delete(id);
        sendClose(id);
        Promise.resolve().then(() => s.onclose?.());
      }};
    sockets.set(id, s);
    return s;
  }
  async function lanOpen(url, options) {
    const payload = {url: String(url)};
    if (options && typeof options === "object") {
      if (typeof options.includeTailscale === "boolean") payload.includeTailscale = options.includeTailscale;
      if (Array.isArray(options.allowCidrs)) payload.allowCidrs = options.allowCidrs.map(String);
      if (Array.isArray(options.blockCidrs)) payload.blockCidrs = options.blockCidrs.map(String);
    }
    return openHostSocket(
      lanSockets,
      () => request("lanConnect", payload),
      (id, text) => send(stringify({action: "lanSend", socket: id, data: text})),
      (id, data) => send(stringify({action: "lanSend", socket: id, data, binary: true})),
      id => send(stringify({action: "lanClose", socket: id}))
    );
  }
  const sshOpen = url => openHostSocket(
    sshSockets,
    () => request("sshConnect", parseSshUrl(url)),
    (id, text) => send(stringify({action: "sshSend", socket: id, data: text})),
    (id, data) => send(stringify({action: "sshSend", socket: id, data, binary: true})),
    id => send(stringify({action: "sshClose", socket: id}))
  );
  function hostSocketEvent(sockets, m) {
    if (!m || typeof m !== "object") return;
    const s = sockets.get(m.socket);
    if (!s) return;
    if (m.event === "message" && typeof m.data === "string") {
      if (m.binary === true) {
        const bytes = decodeBytes(m.data);
        s.onmessage?.(bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes.buffer
          : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      } else {
        s.onmessage?.(m.data);
      }
    }
    else if (m.event === "drain" && typeof m.bytes === "number") s.bufferedAmount = Math.max(0, s.bufferedAmount - m.bytes);
    else if (m.event === "error") {
      const msg = (typeof m.message === "string" && m.message) || (typeof m.error === "string" && m.error) || "The connection failed.";
      s.onerror?.(Error(msg));
    } else if (m.event === "close") {
      sockets.delete(m.socket);
      s.open = false;
      const ev = {};
      if (typeof m.code === "number" && Number.isFinite(m.code)) ev.code = m.code;
      if (typeof m.reason === "string" && m.reason) ev.reason = m.reason;
      s.onclose?.(Object.keys(ev).length ? ev : undefined);
    }
  }
  function lanSocketEvent(m) { hostSocketEvent(lanSockets, m); }
  function sshSocketEvent(m) { hostSocketEvent(sshSockets, m); }
  window.__waffleLanSocketEvent = lanSocketEvent;
  window.__waffleSshSocketEvent = sshSocketEvent;
  window.__waffleFolderChanged = detail => window.dispatchEvent(new CustomEvent("folderChanged", {detail}));
  const probePaths = paths => Array.isArray(paths) ? paths.filter(p => typeof p === "string").slice(0, 16) : [];
  const choosePayload = (key, o) => ({[key]: String(o?.id ?? ""), name: String(o?.name ?? "").slice(0, 80), ...(typeof o?.path === "string" ? {path: o.path} : {})});
  const agentListeners = new Set();
  function dispatchAgentEvent(ev) {
    for (const fn of [...agentListeners]) {
      try { fn(ev); } catch (error) { queueMicrotask(() => { throw error; }); }
    }
  }
  window.__waffleAgentEvent = dispatchAgentEvent;
  const GIT_QUERIES = new Set(["createBranch","refs","status","log","fileLog","projectLog","projectBlobs","folderRevisions","read","mergeBase","blameLog","patches","installMergeDriver","mergeDriverPlan","lfsStatus","lfsLocks","lfsLock","lfsUnlock","commitPlan","commitStaged"]);
  const sourceOps = new Set(["projectLog", "projectBlobs", "sourceRevision", "sourceLog"]);
  const historyFiles = new WeakMap();
  let historyBinding = null, historyOwner = null;
  function activeHistoryBinding() {
    if (!historyBinding) return null;
    const ed = globalThis.WaffleNavHost;
    if (historyOwner && typeof ed?.project === "function" && ed.project() !== historyOwner) return null;
    return historyBinding;
  }
  const sources = new WeakMap(), retainedInputs = new WeakMap(), importKeys = new WeakMap();
  let importSession = null;
  function forgetImportSession() {
    importSession?.controller.abort();
    importSession = null;
  }
  function imported(file) {
    if (!file || !importSession?.token || importSession.file !== file) throw Error("The imported design changed. Open it again.");
    return importSession;
  }
  async function importRequest(action, payload, signal, session) {
    if (signal?.aborted || session?.controller.signal.aborted) throw new DOMException("Cancelled","AbortError");
    const operation = window.crypto.randomUUID();
    const abort = () => send(stringify({action:"cancelImportSave",operation}));
    signal?.addEventListener("abort",abort,{once:true});
    session?.controller.signal.addEventListener("abort",abort,{once:true});
    try {
      const result = await request(action,{...payload,operation,...(session ? {session:session.id,sourceToken:session.token} : {})});
      if (signal?.aborted || session?.controller.signal.aborted) throw new DOMException("Cancelled","AbortError");
      return result;
    } finally {
      signal?.removeEventListener("abort",abort);
      session?.controller.signal.removeEventListener("abort",abort);
    }
  }
  // A byte producer carries exactly the File object delivered during a trusted
  // gesture. An application command cannot turn an arbitrary Blob into a file grant.
  let mediaTransfers;
  const cancelTypedDrop = token => send(stringify({action:"butterDropCancel",token}));
  const finishTypedDrop = (token,handled) => send(stringify({action:"butterDropFinish",token,handled:handled===true}));
  window.__waffleNativeDropHover = (phase, x, y, files) => {
    if (globalThis.WafflePrefs?.get("butter.drop") !== true) return;
    const clientX = (Number(x) || 0) * window.innerWidth, clientY = (Number(y) || 0) * window.innerHeight;
    if (globalThis.WaffleDropUI?.nativeHover) {
      globalThis.WaffleDropUI.nativeHover(phase, clientX, clientY, files);
    } else if (phase !== "leave") {
      globalThis.WaffleLazy?.need("WaffleDropEditor")?.catch?.(()=>{});
    }
  };
  window.__waffleNativeDropUnsupported = (files, accepted) => {
    const list = Array.isArray(files) ? files : [];
    const names = list.map(f => typeof f === "string" ? f : f?.name).filter(Boolean);
    if (!names.length) return;
    const report = ui => {
      if (ui?.unsupported) ui.unsupported(names, Number(accepted) || 0);
      else globalThis.WaffleNavHost?.info?.("Waffle cannot open " + names[0] + ".");
    };
    if (globalThis.WaffleDropUI) report(globalThis.WaffleDropUI);
    else if (globalThis.WaffleLazy) {
      globalThis.WaffleLazy.need("WaffleDropEditor")
        .then(() => globalThis.WaffleLazy.need("WaffleDropUI"))
        .then(report, () => report(null));
    } else report(null);
  };
  window.__waffleNativeDropOffer = async (token, x, y, file) => {
    const host = globalThis.WaffleNavHost, prefs = globalThis.WafflePrefs;
    const canvas = host?.canvas(), doc = host?.doc(), project = host?.project(), revision = host?.revision();
    const clientX = x * window.innerWidth, clientY = y * window.innerHeight;
    const hitTarget = document.elementFromPoint(clientX, clientY);
    if (!file || prefs?.get("butter.drop") !== true) return false;
    const modal = document.querySelector("dialog:modal");
    const logoStage = hitTarget?.closest?.(".logo-stage");
    const gerberStage = hitTarget?.closest?.(".gv-stage");
    const isPdf = (file.mime || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name || "");
    const isImage = (file.mime || "").toLowerCase().startsWith("image/") || /\.(png|jpe?g|webp|heic|heif|svg|gif|bmp)$/i.test(file.name || "");
    const onCanvas = !!canvas && (hitTarget === canvas || hitTarget?.tagName === "CANVAS" && !!hitTarget.closest?.("#editor-panes"));
    const onReader = !!hitTarget?.closest?.(".panel-datasheet");
    const datasheets = prefs.get("butter.datasheets") === true;
    const allowLogo = !!logoStage?.__waffleReceiveFile && isImage && (!modal || modal.contains(logoStage));
    const allowGerber = !!gerberStage?.__waffleReceiveFiles && (!modal || modal.contains(gerberStage));
    const allowEditor = !modal && (onCanvas || isPdf && datasheets && (onReader || !!hitTarget));
    if (!allowLogo && !allowGerber && !allowEditor) return false;
    const operation = new AbortController(), signal = operation.signal;
    const abort = () => operation.abort(), escape = event=>{if (event.key==="Escape") abort();};
    const offProject=host?.on?.("replace",abort), offDoc=host?.on?.("document",abort);
    document.addEventListener("keydown",escape,true);
    window.addEventListener("pagehide",abort,{once:true});
    let cancelled=false;
    const cancel = ()=>{
      if (!cancelled) {
        cancelled=true;
        cancelTypedDrop(token);
      }
    };
    signal.addEventListener("abort",cancel,{once:true});
    async function loadRaw(readSignal) {
      readSignal?.addEventListener("abort",cancel,{once:true});
      let transfer;
      try {transfer = await request("butterDropTake",{token});}
      finally {readSignal?.removeEventListener("abort",cancel);}
      if (signal.aborted || readSignal?.aborted || !transfer || typeof transfer.data !== "string")
        throw new DOMException("Drop cancelled","AbortError");
      return {name:transfer.name || file.name, mime:transfer.mime || file.mime || "", bytes:decodeBytes(transfer.data)};
    }
    async function load(selected,readSignal) {
      readSignal?.addEventListener("abort",cancel,{once:true});
      let transfer;
      try {transfer = await request("butterDropTake",{token});}
      finally {readSignal?.removeEventListener("abort",cancel);}
      if (signal.aborted || readSignal?.aborted || !transfer) throw new DOMException("Drop cancelled","AbortError");
      const {data,name,mime} = transfer, D = globalThis.WaffleDrop;
      const metadata = D.fileMetadata(selected,true);
      const actual = D.fileMetadata({name,mime,size:null},true);
      if (actual.kind !== metadata.kind || actual.mime !== metadata.mime || !selected.virtual && metadata.name !== name ||
          typeof data !== "string" || data.length > Math.ceil(D.limits[actual.kind]/3)*4)
        throw Error("The dropped file changed while opening.");
      const bytes = decodeBytes(data);
      mediaTransfers?.set(selected,"drop");
      return bytes;
    }
    try {
      if (allowLogo) {
        const read = await loadRaw(signal);
        logoStage.__waffleReceiveFile(new File([read.bytes], read.name, {type: read.mime}));
        return true;
      }
      if (allowGerber) {
        const read = await loadRaw(signal);
        gerberStage.__waffleReceiveFiles([new File([read.bytes], read.name, {type: read.mime})]);
        return true;
      }
      const Drop = await globalThis.WaffleLazy.need("WaffleDropEditor");
      if (signal.aborted || host.doc() !== doc || host.project() !== project || host.revision() !== revision) return true;
      return await Drop.handle({isTrusted:true,target:hitTarget,clientX,clientY,files:[file]},host,
        () => true,{load,signal});
    } catch (error) {
      if (!signal.aborted) host?.info?.(error.message);
      return true;
    } finally {
      offProject?.();
      offDoc?.();
      document.removeEventListener("keydown",escape,true);
      window.removeEventListener("pagehide",abort);
      signal.removeEventListener("abort",cancel);
    }
  };
  function setupMediaTransfers() {
    mediaTransfers = new WeakMap();
    for (const event of ["paste","drop","change"]) window.addEventListener?.(event,e=>{
      if (!e.isTrusted) return;
      const camera=event==="change" && e.target?.matches?.("input[type=file][capture]");
      const files=camera?e.target.files:event==="paste"?e.clipboardData?.files:event==="drop"?e.dataTransfer?.files:null;
      for (const file of Array.from(files||[]).slice(0,16)) mediaTransfers.set(file,camera?"camera":event);
    },{capture:true});
  }
  if (globalThis.document?.readyState === "loading") document.addEventListener("DOMContentLoaded",setupMediaTransfers,{once:true});
  else if (globalThis.document) setupMediaTransfers();
  let folderGitGrant = null, pendingAdopt = null, projectGeneration = 0;
  function makeFile({name,data,mime,sourceToken,path,altiumPath,historyToken,retainedInputToken,importSaveKey,folderProject,memberPath,standaloneMember,nativeCopy}) {
    if (folderProject) return {name, folderProject, ...(typeof memberPath === "string" ? {memberPath} : {})};
    const file = new File([decodeBytes(data)],name,{type:mime || ""});
    if (typeof memberPath === "string") Object.defineProperty(file,"memberPath",{value:memberPath});
    if (nativeCopy && typeof nativeCopy.grant === "string")
      Object.defineProperty(file,"nativeCopy",{value:nativeCopy});
    if (standaloneMember && typeof standaloneMember.grant === "string")
      Object.defineProperty(file,"standaloneMember",{value:standaloneMember});
    if (typeof altiumPath === "string") Object.defineProperty(file,"altiumPath",{value:altiumPath});
    if (historyToken) historyFiles.set(file, {token:historyToken, name});
    if (sourceToken) sources.set(file,sourceToken);
    if (retainedInputToken) retainedInputs.set(file,retainedInputToken);
    if (retainedInputToken && /^[a-f0-9]{64}$/.test(importSaveKey || "")) importKeys.set(file,importSaveKey);
    // Library files picked for reloading carry their canonical path (see readFile).
    if (typeof path === "string") Object.defineProperty(file,"path",{value:path,enumerable:true});
    return file;
  }
  // Save As and clearing the binding also change which repository a history tab belongs to.
  function gitBindingChanged(fromSave = false) {
    if(typeof CustomEvent==="function")window.dispatchEvent?.(new CustomEvent("atrium-git-binding",{detail:{fromSave}}));
  }
  async function forFolder(action, grant, payload = {}) {
    const generation = projectGeneration;
    const current = () => grant && grant === folderGitGrant && generation === projectGeneration;
    if (!current()) throw new DOMException("The active Waffle project changed.", "AbortError");
    try { return await request(action, {...payload, grant}); }
    finally {
      if (!current()) throw new DOMException("The active Waffle project changed.", "AbortError");
    }
  }
  function activeFolderGrant() {
    if (!folderGitGrant) return null;
    const ed = globalThis.WaffleNavHost;
    if (typeof ed?.folderProject === "function") {
      const f = ed.folderProject();
      if (!f || f.grant !== folderGitGrant) return null;
    }
    return folderGitGrant;
  }
  // A Git request pins a shared snapshot of the folder while git runs beside other folder requests, and the
  // host refuses a folder write meanwhile ("A project reader or writer is busy"); a write in progress refuses
  // a Git request's snapshot in turn. So a write waits for this page's Git requests in flight, and a Git
  // request waits until every write of this page has been answered. With nothing in flight either is sent at once.
  const gitRequests = new Set(), addGitRequest = gitRequests.add.bind(gitRequests), dropGitRequest = gitRequests.delete.bind(gitRequests);
  const folderWrites = new Set(), addFolderWrite = folderWrites.add.bind(folderWrites), dropFolderWrite = folderWrites.delete.bind(folderWrites);
  const settled = requests => Promise.allSettled([...requests]);
  function afterGitRequests(write) {
    const writing = gitRequests.size ? (async () => { while (gitRequests.size) await settled(gitRequests); return write(); })() : write();
    addFolderWrite(writing);
    const drop = () => { dropFolderWrite(writing); };
    writing.then(drop, drop);
    return writing;
  }
  async function readGit(action, payload={}) {
    while(folderWrites.size)await settled(folderWrites);
    const token=activeFolderGrant(), generation=projectGeneration;
    if(!token)throw Error("Save or open a Waffle project to compare its Git revision.");
    const reading=request(action,{...payload,token});
    addGitRequest(reading);
    let result;
    try { result=await reading; } finally { dropGitRequest(reading); }
    if(generation!==projectGeneration || token!==activeFolderGrant())throw Error("The active project changed. Open revision review again.");
    return result;
  }
  window.__waffleWorkspaceEvent = async event => {
    try {
      const client = await globalThis.WaffleLazy?.need("WaffleProjectWindowClient");
      return await client?.receive(event);
    } finally {
      if (event.type === "arrival") {
        window.__waffleOpeningProject = false;
        settleWorkspaceLaunch?.();
      }
    }
  };
  window.__waffleToolWindowEvent = ev => {
    if (ev && typeof ev === "object") globalThis.WaffleToolWindow?.onNativeEvent?.(ev);
  };
  const host = Object.freeze({
    ...(typeof window.__waffleMcpServerPath === "string" ? {mcpServerPath: window.__waffleMcpServerPath} : {}),
    capabilities: Object.freeze({ toolWindows: true, ...(window.__waffleUpdateInstall ? {installUpdate: true} : {}) }),
    ...(window.__waffleUpdateInstall ? {
      // Help › Check for Updates… (update-check.js). The host checks the signed manifest and the bytes itself.
      async readUpdateFile(url, limit) {
        const {status, data} = await request("readUpdateFile", {url, limit}, undefined, false);
        return {status, ok: status === 200, bytes: data == null ? null : decodeBytes(data)};
      },
      updateCapability(version){return request("updateCapability", {version});},
      installUpdate({manifest, signature, data}){
        return request("installUpdate", {manifest:encodeBytes(manifest), signature, data:encodeBytes(data)}, undefined, false);
      },
    } : {}),
    toolWindow(payload){return request("toolWindow", payload);},
    workspaceWindow(payload){return request("workspaceWindow", payload);},
    chooseProjectFolder(payload){return request("chooseProjectFolder", payload);},
    folderOpenChild(payload){return request("folderOpenChild", payload);},
    folderOpenLocated(payload){return request("folderOpenLocated", payload);},
    async folderAdopt({fromSave = false,...payload}){
      const generation = projectGeneration;
      const attempt = pendingAdopt = {grant:payload.grant};
      try {
        const result = await request("folderAdopt", payload);
        if (projectGeneration !== generation) throw Error("The active project changed.");
        if (pendingAdopt !== attempt) return false;
        if (result !== false) {
          forgetImportSession();
          projectGeneration++; historyBinding = null; historyOwner = null;
          folderGitGrant = attempt.grant; watchDropTarget(folderGitGrant); recentAsked = false; gitBindingChanged(fromSave);
        }
        return result;
      } finally {
        if (pendingAdopt === attempt) pendingAdopt = null;
      }
    },
    folderReadLease(payload){return request("folderReadLease", payload);},
    folderRead(payload){return request("folderRead", payload);},
    ...(random ? {folderReadVerified:readVerifiedFolder,isVerifiedFolderRead:isVerified} : {}),
    folderRelease(payload){return request("folderRelease", payload);},
    folderCommit(payload){return afterGitRequests(() => request("folderCommit", payload));},
    folderStatus(payload){return request("folderStatus", payload);},
    folderLocalState(payload){return payload?.localState ? afterGitRequests(() => request("folderLocalState", payload)) : request("folderLocalState", payload);},
    async folderClose(payload){
      if (pendingAdopt?.grant === payload.grant) pendingAdopt = null;
      if(folderGitGrant===payload.grant){watchDropTarget(null);folderGitGrant=null;projectGeneration++;gitBindingChanged();}
      return request("folderClose",payload);
    },
    folderPickAsset(payload){return request("folderPickAsset",payload);},
    folderStageAsset(payload){return request("folderStageAsset",payload);},
    folderDraftAssetProof(payload){return request("folderDraftAssetProof",payload);},
    folderRestoreDraftAsset(payload){return request("folderRestoreDraftAsset",payload);},
    folderReadAsset(payload){return request("folderReadAsset",payload);},
    folderDropAsset(payload){return request("folderDropAsset",payload);},
    folderConflict(payload){return request("folderConflict",payload);},
    folderConflictRead(payload){return request("folderConflictRead",payload);},
    folderResolve(payload){return afterGitRequests(() => request("folderResolve",payload));},
    async open(extensions, {into = false} = {}){
      return (await request("open", {...(extensions ? {extensions} : {}), ...(into ? {into:true} : {})})).map(makeFile);
    },
    nativeMemberCommit(options){return request("nativeMemberCommit",options);},
    nativeMemberExportCopy(options){return request("nativeMemberExportCopy",options);},
    nativeMemberClose(options){return request("nativeMemberClose",typeof options === "string" ? {grant:options} : options);},
    // The editor's finishedOpening (editor.js) ends the page's opening state; this tells the host.
    finishedOpening(success){channel.postMessage(JSON.stringify({action:"finishedOpening",success:success===true}));},
    acceptHistorySource(files) {
      const selected = files.map(f => historyFiles.get(f)).filter(Boolean);
      this.clearProjectPath();
      if (selected.length === 1) {
        historyBinding = selected[0];
        historyOwner = globalThis.WaffleNavHost?.project?.() || null;
        channel.postMessage(JSON.stringify({action:"acceptHistorySource",token:historyBinding.token}));
        gitBindingChanged();
      }
    },
    get historyPath() { return activeHistoryBinding()?.name || null; },
    async historyQuery(op,args={}) {
      const binding = activeHistoryBinding(), generation = projectGeneration;
      if (!binding || !sourceOps.has(op)) throw Error("Open an Altium or KiCad design to see its history.");
      const value = await request("gitQuery",{token:binding.token,op,args});
      if (binding !== activeHistoryBinding() || generation !== projectGeneration) throw Error("The active project changed.");
      return value;
    },
    get folderGitGrant() { return activeFolderGrant(); },
    ownsFolderGrant(grant) { return !!(grant && grant === folderGitGrant); },
    isImportBound(file) { return !!(file && importSession?.token && importSession.file === file); },
    // WebKitGTK serializes folder Git work on the same queue as other folder reads.
    get parallelGitReads() { return !!(webview || wk && channel === wk); },
    get canRevealProject() { return !!(wk && channel === wk && folderGitGrant); },
    revealProject(){const grant = activeFolderGrant(); return this.canRevealProject && grant ? forFolder("revealProject", grant) : Promise.resolve(false);},
    collabLocks(grant = folderGitGrant){return forFolder("collabLocks", grant);},
    collabLockWrite(grant, key, data, mode){return forFolder("collabLockWrite", grant, {key,data:stringify(data),mode});},
    collabLockRemove(grant, key){return forFolder("collabLockRemove", grant, {key});},
    get projectGeneration() { return projectGeneration; },
    clearProjectPath() {
      forgetImportSession();
      watchDropTarget(null);
      projectGeneration++; folderGitGrant = pendingAdopt = historyBinding = historyOwner = null;
      channel.postMessage(JSON.stringify({action:"clearGitProject"}));
      gitBindingChanged();
    },
    writeSelection(packet){return request("writeSelection",packet);},
    readSelection(){return request("readSelection");},
    gitHead(){return readGit("gitHead");},
    gitHistory(){return readGit("gitHistory");},
    async gitRevision(revision){
      if(typeof revision!=="string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision))throw Error("Choose a full commit identifier from the project history.");
      return readGit("gitRevision",{revision});
    },
    // Git queries for the revision picker, file history, blame, merge and commit views
    // (native/git_head.py QUERY_OPS). The host checks the operation and arguments again;
    // nothing here names a Git command, and no query fetches, pushes or runs hooks.
    // Writes such as merge-driver setup and selected staged commits need explicit confirmation.
    async gitQuery(op,args={}, {advisory = false} = {}){
      if(!GIT_QUERIES.has(op))throw Error("Waffle does not run that Git query.");
      if(args==null||typeof args!=="object"||Array.isArray(args))throw Error("Git query arguments must be an object.");
      return readGit("gitQuery",{op,args:JSON.parse(JSON.stringify(args)),
        ...(op === "status" && advisory === true && wk && channel === wk ? {advisory:true} : {})});
    },
    // Branches and tags in the shape the visual diff's picker reads (diff-view.js).
    async gitRefs(){
      const r=await readGit("gitQuery",{op:"refs",args:{}});
      const list=Array.isArray(r?.refs)?r.refs:[];
      return {head:r?.head||null,
        branches:list.filter(x=>x.kind==="branch").map(x=>({name:x.short,revision:x.revision,current:x.name===r.ref})),
        tags:list.filter(x=>x.kind==="tag").map(x=>({name:x.short,revision:x.revision}))};
    },
    // multiple: more files than one can be chosen; the answer is a list.
    async pickFile(extensions,{multiple=false}={}){const files=(await request("pick",{extensions,...(multiple&&{multiple})})).map(makeFile);return multiple?files:files[0]??null;},
    // Text exports travel as UTF-8 text; binary ones (zip, xlsx) as base64 data.
    exportFile(name,data,options){return request("export",data instanceof Uint8Array?{name,data:encodeBytes(data)}:{name,text:data},
      undefined,options?.diagnostics!==true);},
    // Print a finished PDF natively (macOS: PDFKit; Linux: the WebKit view, with the pages mounted by print-ui.js).
    // Windows: WebView2 prints the mounted pages itself (window.print shows the system print preview).
    printPDF(name,bytes){
      if(webview)return new Promise(resolve=>{window.addEventListener("afterprint",()=>resolve(true),{once:true});window.print();});
      return request("printPDF",{name,data:encodeBytes(bytes)});
    },
    notebookMedia(options){return request("notebookMedia",options);},
    notebookClip(options){return request("notebookClip",options);},
    notebookDrop(options){return request("notebookDrop",options);},
    butterDropEnabled(value){send(stringify({action:"butterDropEnabled",enabled:value===true}));},
    cancelTypedDrop,finishTypedDrop,
    notebookPaste(options){return request("notebookPaste",options);},
    notebookDerivative(options){return request("notebookDerivative",options);},
    async notebookTransfer({grant,ownerId,file,mediaType,approved}){
      const origin=mediaTransfers?.get(file);
      const size=approved?.size ?? file.size;
      if(!origin || size<1 || size>128*1048576)throw Error("Choose, paste or drop an image first.");
      mediaTransfers.delete(file);
      const bytes=approved ? globalThis.WaffleDrop.consumeMedia(approved,file) : new Uint8Array(await file.arrayBuffer());
      return request("notebookTransfer",{grant,ownerId,origin,mediaType,name:file.name,data:encodeBytes(bytes)});
    },
    importSaveKey(file) {return importKeys.get(file) || null;},
    bindImportSave({file,files=[]}) {
      const key=importKeys.get(file), token=retainedInputs.get(file);
      if (importSession?.file===file && token) return key;
      forgetImportSession();
      if (!key || !token) return null;
      const id=window.crypto.randomUUID();
      importSession={id,file,token,controller:new AbortController()};
      send(stringify({action:"bindImportSave",session:id,sourceToken:token,
        tokens:[...new Set([file,...files].map(f=>retainedInputs.get(f)).filter(Boolean))]}));
      return key;
    },
    bindRestoredImportSave({id,sourceKey,format}) {
      if (typeof id!=="string" || !id || id.length>160 || !/^(?:[a-z0-9_-]+:)?[0-9a-f]{64}$/.test(sourceKey) ||
          !["altium","kicad","eagle","easyeda"].includes(format)) return false;
      if (importSession?.draftId===id && importSession.key===sourceKey && importSession.format===format) return true;
      forgetImportSession();
      const session=window.crypto.randomUUID();
      importSession={id:session,draftId:id,key:sourceKey,format,controller:new AbortController()};
      send(stringify({action:"bindRestoredImportSave",session,draftId:id,sourceKey,format}));
      return true;
    },
    async reselectImportSave({sourceKey,format,signal}) {
      if (!/^[a-f0-9]{64}$/.test(sourceKey)) return null;
      const rows=await importRequest("reselectImportSave",{sourceKey,format},signal,null);
      if (!Array.isArray(rows) || rows[0]?.importSaveKey!==sourceKey) return null;
      return rows.map(makeFile);
    },
    importSaveChoice({file,id,sourceKey,name,format,labels,canExport=true,signal}) {
      if (file) return importRequest("importSaveChoice",{name,format,labels,canExport},signal,imported(file));
      const session=importSession;
      if (!session?.draftId || session.draftId!==id || session.key!==sourceKey || session.format!==format)
        throw Error("The recovered design changed. Open its Save again.");
      return importRequest("importSaveChoice",{name,format,labels,canExport,draftId:id,sourceKey},signal,session);
    },
    writeImportExport({file,name,bytes,files,destination,signal}) {
      const session=imported(file), single=files===undefined;
      const rows=single?[{name,bytes}]:files;
      if (!Array.isArray(rows) || !rows.length || rows.length>4096) throw Error("Invalid export member set.");
      let total=0;
      const encoded=rows.map(row=>{
        if (!(row.bytes instanceof Uint8Array) || (total+=row.bytes.length)>256*1024*1024) throw Error("Invalid export size.");
        return {name:row.name,data:encodeBytes(row.bytes)};
      });
      return importRequest("writeImportExport",{name,files:encoded,single,destination},signal,session);
    },
    rememberImportExport({file,destination}) {
      return importRequest("rememberImportExport",{destination},null,imported(file));
    },
    recalledImportExport({file}) {return importRequest("recalledImportExport",{},null,imported(file));},
    forgetImportExport({file}) {return importRequest("forgetImportExport",{},null,imported(file));},
    canConvertSibling(file) {return retainedInputs.has(file);},
    // The host always asks where the project goes, starting outside the source project folder.
    folderConvertSibling({file,manifest,files,version,folderName,signal}) {
      const sourceToken=retainedInputs.get(file);
      if(!sourceToken)throw Error("Choose the original source in the system picker.");
      return importRequest("folderConvertSibling",{sourceToken,manifest,files,version,folderName},signal,imported(file));
    },
    folderReadImportSource({grant,lease,bindingPath,inputId}) {return request("folderReadImportSource",{grant,lease,bindingPath,inputId});},
    installProjectArchive({manifest,version,files}) {return request("installProjectArchive",{manifest,version,files});},
    async exportBinaryCopy(name,bytes,file) {
      const sourceToken=sources.get(file);
      if(!sourceToken)throw Error("Select the original Altium document again.");
      return request("exportBinaryCopy",{name,data:encodeBytes(bytes),sourceToken});
    },
    // Same-network sessions (native/macos/LanRelay.swift, native/linux/lan_relay.py,
    // native/windows/src/Core/LanRelay.cs): a listener and an mDNS advertisement only while the host
    // shares a session as "Visible on this network". The Windows host answers these calls, but stays
    // off (the editor shows a note) until docs/windows.md#same-network-sessions passes on Windows.
    lanAvailable: !webview,
    lanStart(room,salt,name,options){
      const payload = {room:String(room),salt:String(salt),name:String(name||"")};
      if (options && typeof options === "object") {
        if (typeof options.includeTailscale === "boolean") payload.includeTailscale = options.includeTailscale;
        if (Array.isArray(options.allowCidrs)) payload.allowCidrs = options.allowCidrs.map(String);
        if (Array.isArray(options.blockCidrs)) payload.blockCidrs = options.blockCidrs.map(String);
        if (typeof options.host === "string" && options.host) payload.host = options.host;
        if (options.proto !== undefined && options.proto !== null && options.proto !== 0) {
          if (!Number.isInteger(options.proto) || options.proto < 1 || options.proto > 99)
            return Promise.reject(Error("Invalid protocol version."));
          payload.proto = options.proto;
        }
      }
      return request("lanStart",payload);
    },
    lanHost(host){return request("lanHost",{host:String(host)});},
    lanStop(){return request("lanStop");},
    lanBrowse(options){
      const payload = {};
      if (options && typeof options === "object" && typeof options.includeTailscale === "boolean") payload.includeTailscale = options.includeTailscale;
      return request("lanBrowse", payload);
    },
    // The WebSocket class for ws:// on this network (Windows): the editor's own look-alike over the host's socket.
    ...(webview ? {async lanSocket(options){return (globalThis.WaffleCollabPair || await globalThis.WaffleLazy.need("WaffleCollabPair")).socketClass(url => lanOpen(url, options));}} : {}),
    // Managed SSH tunnels across macOS, Linux, and Windows (ssh://[user@]host[:sshPort][/remotePort]).
    sshAvailable: true,
    async sshSocket(){return (globalThis.WaffleCollabPair || await globalThis.WaffleLazy.need("WaffleCollabPair")).socketClass(sshOpen);},
    setDirty(dirty, projectName, editors) {
      const host = globalThis.WaffleNavHost;
      const activeId = globalThis.WaffleForeignDrafts?.needsReview(host) && host.importSession?.()?.id;
      const id = typeof activeId === "string" ? activeId : host?.firstReviewImportId?.();
      channel.postMessage(JSON.stringify({action:"dirty", dirty:!!dirty, projectName:typeof projectName === "string" ? projectName : null,
        ...(editors ? {editors:true} : {}), ...(typeof id === "string" ? {importId:id} : {})}));
    },
    crashHistory(){return request("crashHistory");},
    async supportDiagnostics(){
      const info = await request("supportDiagnostics").catch(() => null);
      const platform = info?.platform;
      if (!["macos", "windows", "linux"].includes(platform)) return null;
      const architecture = info.architecture === "arm64" || info.architecture === "x64" ? info.architecture : "unknown";
      const facts = {platform, architecture};
      if (platform === "macos" && ["one", "two", "three-or-more", "unknown"].includes(info.displayCount)) facts.displayCount = info.displayCount;
      const keys = platform === "macos" ? ["terminated", "unresponsive"] : platform === "windows"
        ? ["exited", "unresponsive", "browserExited"] : ["exited", "unresponsive", "memoryLimit", "terminated"];
      const counts = {};
      for (const key of keys) {
        const n = Object.getOwnPropertyDescriptor(info.rendererTerminations ?? {}, key)?.value;
        if (Number.isSafeInteger(n) && n >= 0 && n <= 32) counts[key] = n;
      }
      return Object.keys(counts).length ? {...facts, rendererTerminations:counts} : facts;
    },
    startRecoverySession(session){channel.postMessage(JSON.stringify({action:"recoverySession",session}));},
    ...(globalThis.document?.documentElement?.dataset?.waffleNativeTitlebar === "macos" ? {
      macShortcutGlyphs,
      // Help › Troubleshooting › Input Diagnostics: collection belongs to the open inspector.
      inputDiagnostics(operation = "read"){
        if (!["start", "read", "stop"].includes(operation)) throw Error("Invalid input diagnostics operation.");
        return request("inputDiagnostics", {operation});
      },
      macShortcutIntent(){macPresenter().intent();},
      macShortcutBadge(node, visual, spoken){macPresenter().badge(node, visual, spoken);}
    } : {}),
    // Recent projects for the command palette: a cached list, fetched on first use.
    recentFiles(){if(!recentAsked){recentAsked=true;window.WaffleHost.refreshRecentFiles();}return recent;},
    refreshRecentFiles({metadataOnly=false}={}){
      if(metadataOnly)return request("recentFiles",{metadataOnly:true}).then(list=>Array.isArray(list)?list:[],()=>recent);
      return request("recentFiles").then(list=>{recent=Array.isArray(list)?list:[];return recent;},()=>recent);
    },
    linkRecentProjects(projectId){return request("linkRecentProjects",{projectId});},
    async openRecent(entry,options){return (await request("openRecent",{path:entry?.path||String(entry),activate:options?.activate===true,...(options?.readOnly===true?{readOnly:true}:{})})).map(makeFile);},
    // run:external (app/external-tools.js) and local CLI agents (native/agent_tools.py, AgentTools.swift, AgentTools.cs):
    // isolated stores, native binary confirmation, no shell.
    externalToolList(){return request("externalToolList");},
    externalToolProbe(paths){return request("externalToolProbe",{paths:probePaths(paths)});},
    externalToolChoose(o){return request("externalToolChoose",choosePayload("toolId",o));},
    externalToolForget(id){return request("externalToolForget",{toolId:String(id??"")});},
    externalRun(run){return request("externalRun",{run:JSON.parse(JSON.stringify(run))});},
    externalCancel(runId){send(stringify({action:"externalCancel",runId:String(runId??"")}));return true;},
    agentAvailable: true,
    agentList(){return request("agentList");},
    agentProbe(paths){return request("agentProbe",{paths:probePaths(paths)});},
    agentChoose(o){return request("agentChoose",choosePayload("agentId",o));},
    agentForget(id){return request("agentForget",{agentId:String(id??"")});},
    agentStart(spec){return request("agentStart",{spec:spec??null});},
    agentSend(turnId,text){return request("agentSend",{turnId:String(turnId??""),text:String(text??"")});},
    agentCancel(turnId){send(stringify({action:"agentCancel",turnId:String(turnId??"")}));return true;},
    agentMcpReply(requestId,response){send(stringify({action:"agentMcpReply",requestId:String(requestId??""),response}));return true;},
    onAgentEvent(fn){
      if(typeof fn!=="function")return ()=>{};
      agentListeners.add(fn);
      return ()=>{agentListeners.delete(fn);};
    },
    aiCredential(operation, provider){return request("aiCredential",{operation,provider});},
    // The host issues opaque grants, from its folder picker and for the user's own library in Documents:
    // {grant, name, root}, or null when that folder does not exist and create is false. Every path below is relative.
    chooseLibraryFolder(purpose = "read"){return request("chooseLibraryFolder",{purpose});},
    personalLibraryFolder(create = false){return request("personalLibraryFolder",{create:create===true});},
    libraryFolderList(grant){return request("libraryFolderList",{grant});},
    libraryFolderRead(grant, paths){return request("libraryFolderRead",{grant,paths});},
    libraryFolderWrite(grant, path, text){return request("libraryFolderWrite",{grant,path,text});},
    forgetLibraryFolder(grant){return request("forgetLibraryFolder",{grant});},
    ...(!webview ? {
      openKiCadLicence(){return request("openKiCadLicence");},
      // An external http(s) link the user followed opens in the system browser (shell.js).
      openURL(url){
        let parsed; try { parsed = new URL(String(url)); } catch { return Promise.reject(Error("Enter an HTTP or HTTPS URL.")); }
        if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.href.length > 2048) return Promise.reject(Error("Enter an HTTP or HTTPS URL without credentials."));
        return request("openURL",{url:parsed.href});
      }
    } : {}),
    // Re-read a library file the user chose earlier with Open library file… (.atrlib/.json only).
    async readFile(path){
      // Absolute paths only: /… on macOS and Linux, C:\… or \\server\share\… on Windows.
      if(typeof path!=="string" || !/^(?:\/|[A-Za-z]:\\|\\\\[^\\?.])/.test(path) || path.length>4096)throw Error("Choose a library file path.");
      const result=await request("readFile",{path});
      const file=new File([result.text],result.name);
      Object.defineProperty(file,"path",{value:result.path,enumerable:true});
      return file;
    }
  });
  if (random) Object.defineProperty(window,"WaffleHost",{value:host});
  else window.WaffleHost = host;
  let recent=[],recentAsked=false;
})();
