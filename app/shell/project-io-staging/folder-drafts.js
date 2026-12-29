"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WafflePref && typeof require === "function") require("../prefs-theme-i18n/theme.js");
if (!globalThis.WaffleRevisionRecord && typeof require === "function") require("../../kernel/records/revision-record.js");
if (!globalThis.WaffleDiagnostics && typeof require === "function") require("../problems-diagnostics/diagnostics.js");
// Private to this WebView profile. A native grant's stable directory identity scopes independent
// copies of a design. Each editor has its own key and can retire only the version it reviewed.
globalThis.WaffleFolderDrafts = (() => {
  // A draft of version 2 keeps a large edited file as its saved bytes, once, and the edits since (folder-project.js draftSnapshot).
  const VERSION = 1, SPLICED = 2, reads = version => version === VERSION || version === SPLICED;
  const FOREIGN = "foreign-import-v1", uuid = () => crypto.randomUUID();
  const message = error => error?.message || String(error);
  let dbPromise;
  function database() {
    if (!dbPromise) dbPromise = new Promise((resolve,reject) => {
      if (!globalThis.indexedDB) return reject(Error("Private draft storage is unavailable in this window."));
      const req = indexedDB.open("waffle-folder-drafts",VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore("headers",{keyPath:["scope","writer"]}).createIndex("scope","scope");
        db.createObjectStore("owners",{keyPath:["scope","writer","id"]}).createIndex("writer",["scope","writer"]);
        db.createObjectStore("originals",{keyPath:["scope","writer","key"]}).createIndex("writer",["scope","writer"]);
      };
      req.onsuccess = () => { const db = req.result; db.onversionchange = () => { db.close(); dbPromise = null; }; resolve(db); };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(Error("Close the older Waffle window to access private drafts."));
    }).catch(e => { dbPromise = null; throw e; });
    return dbPromise;
  }
  async function transaction(names,mode,work) {
    const db = await database();
    return new Promise((resolve,reject) => {
      let tx, value, failure;
      try { tx = db.transaction(names,mode,{durability:"strict"}); } catch { tx = db.transaction(names,mode); }
      tx.oncomplete = () => resolve(value);
      tx.onerror = tx.onabort = () => reject(failure || tx.error || Error("The private draft could not be stored."));
      work(tx, v => { value = v; }, e => { failure = e; tx.abort(); });
    });
  }
  function removeOutside(store,key,wanted) {
    const cursor = store.index("writer").openKeyCursor(IDBKeyRange.only(key));
    cursor.onsuccess = () => { const c = cursor.result; if (c) { if (!wanted.has(c.primaryKey[2])) store.delete(c.primaryKey); c.continue(); } };
  }
  const storage = {
    // The drafts of one project, or of every project.
    list(scope) { return transaction(["headers"],"readonly",(tx,done) => {
      const r = tx.objectStore("headers").index("scope").getAll(scope); r.onsuccess = () => done(r.result);
    }); },
    read(head) { return transaction(["headers","owners","originals"],"readonly",(tx,done,fail) => {
      const key = [head.scope,head.writer], h = tx.objectStore("headers").get(key);
      h.onsuccess = () => {
        if (h.result?.stamp !== head.stamp || !reads(h.result.version)) return fail(Error("This draft changed. Review its current version."));
        const rows = tx.objectStore("owners").index("writer").getAll(key), originals = tx.objectStore("originals").index("writer").getAll(key);
        const out = {header:h.result}; rows.onsuccess = () => { out.rows = rows.result.map(r => r.value); };
        originals.onsuccess = () => { out.originals = originals.result.map(r => r.value); };
        done(out);
      };
    }); },
    write(scope,writer,prior,head,rows=[],assets=[]) {
      return transaction(["headers","owners","originals"],"readwrite",(tx,done,fail) => {
        const key = [scope,writer], headers = tx.objectStore("headers"), owners = tx.objectStore("owners"), originals = tx.objectStore("originals");
        const h = headers.get(key);
        h.onsuccess = () => {
          if (h.result?.stamp !== prior) {
            const e = Error("Another window changed this draft. Review it again.");
            if (!h.result && prior) e.code = "draft-removed";
            return fail(e);
          }
          if (head) headers.put(head); else headers.delete(key);
          // (One by one: each is copied on this thread. A part of a file is copied without the rest of it.)
          const next = i => {
            const row = rows[i], a = assets[i - rows.length];
            const put = row ? owners.put({scope,writer,id:row.id,value:row}) :
              a && originals.put({scope,writer,key:a.key,value:a.key.startsWith("base/") ? {...a,bytes:a.bytes.slice()} : a});
            if (put) { put.onsuccess = () => next(i + 1); return; }
            // (Last: a document given up while the draft was made has its row or parts here, and none in the header.)
            removeOutside(owners,key,new Set(head?.rows.map(r => r.id)));
            removeOutside(originals,key,new Set(head?.assets));
          };
          next(0);
          done(true);
        };
      });
    }
  };
  // The time from one draft to the next: the Autosave interval the user chose. By default half a minute, or REST times
  // what the last draft took if that is longer (five minutes at most): a very large project spends no more than one part
  // in REST of its time on drafts.
  const REST = 50, LONGEST = 300000, AUTOSAVE_MINUTES = .5;
  function pause(took = 0) {
    const minutes = Number(globalThis.WafflePref.get("general.autosaveMinutes",AUTOSAVE_MINUTES));
    if (Number.isFinite(minutes) && minutes !== AUTOSAVE_MINUTES) return 60000 * Math.min(120,Math.max(AUTOSAVE_MINUTES,minutes));
    return Math.max(60000 * AUTOSAVE_MINUTES,Math.min(LONGEST,REST * took));
  }
  // An open project holds a Web Lock that names its draft until it closes or its window is gone. A draft nobody holds
  // was left behind by a crash, a quit or a close. Without Web Locks only this window's own projects are known.
  const LOCK = "waffle-folder-draft:", held = new Map();
  function hold(writer,key) {
    let release;
    held.set(writer,key);
    const closed = new Promise(resolve => { release = resolve; });
    globalThis.navigator?.locks?.request?.(LOCK + JSON.stringify([writer,key]),() => closed)?.catch?.(() => {}); // silent: probe
    return () => { held.delete(writer); release(); };
  }
  // The drafts that open projects write, in every window: writer -> project. A failure is the caller's to report: taken
  // for "none", it would call a draft that another window is writing left behind.
  async function writers() {
    const open = new Map(held), locks = await globalThis.navigator?.locks?.query();
    for (const {name} of locks?.held || []) if (name.startsWith(LOCK)) open.set(...JSON.parse(name.slice(LOCK.length)));
    return open;
  }
  // The drafts to offer, newest first. A draft that was restored and then lost unsaved is in the later draft, which names
  // it (restored): it is offered only once that later draft is gone, or cannot be read here (refused: its stamp).
  const same = (a,b) => a.writer === b.writer && a.stamp === b.stamp;
  const offered = (heads,refused) => heads.filter(h => !heads.some(later => reads(later.version) && !refused?.has(later.stamp) &&
    later.restored?.some(r => same(r,h)))).sort((a,b) => b.written - a.written);
  // For File › Recover: every folder project's draft that no open project is writing, newest first, and the projects open now.
  async function left() {
    const heads = (await storage.list()).filter(h => h.scope !== FOREIGN), open = await writers();
    return {open:new Set(open.values()), drafts:offered(heads).filter(h => !open.has(h.writer)),
      discard:h => storage.write(h.scope,h.writer,h.stamp,null)};
  }
  function draftDelay(now, first, lastWrite, took) {
    const constants = globalThis.WaffleAutosave?.constants || {};
    const debounce = constants.DEBOUNCE || 1500, quiet = globalThis.WafflePower?.delay?.(debounce) ?? debounce;
    const firstDue = Math.min(now + quiet, first + (constants.MAX_WAIT || 20000));
    return Math.max(0, (lastWrite === undefined ? firstDue : Math.max(lastWrite + pause(took), firstDue)) - now);
  }
  // A draft that cannot be compared is offered as one that changed, with the reason (fault): it hides no other, and its
  // work can still be opened as a separate copy.
  async function review(head,classify) {
    if (!reads(head.version)) return {state:"unsupported"};
    try { return {state:await classify(head)}; }
    catch (e) { if (e?.name === "AbortError") throw e; return {state:"changed",fault:message(e)}; }
  }
  function bind(options) {
    const {scope,projectId,snapshot,cursor,classify,restore,diagnose,onFailure} = options;
    const store = options.store || storage, writer = uuid();
    const key = JSON.stringify([scope,projectId]), pins = new Map(), refused = new Set(), release = hold(writer,key);
    let timer, first = null, queue = Promise.resolve(), own, requested = 0, completed = 0, disposed = false;
    let failure, writes = 0, enabled, lastWrite, took;
    const stop = () => { clearTimeout(timer); timer = undefined; first = null; };
    function schedule(immediate = false) {
      if (!enabled || disposed) return;
      const now = Date.now();
      first ??= now; clearTimeout(timer);
      timer = setTimeout(() => flush(false,!immediate).catch(() => {}), immediate ? 0 : draftDelay(now, first, lastWrite, took));
    }
    function configure() {
      const prior = enabled, prefs = globalThis.WafflePref;
      enabled = prefs?.get("general.autosave",true) !== false;
      if (!enabled) { stop(); return; }
      if (prior === false) lastWrite = undefined;
      if (requested > completed) schedule();
    }
    function changed(immediate = false) {
      if (disposed) return;
      requested++;
      // An explicit project Save can retire this window’s covered rows while
      // automatic capture is off. Other dirty owners keep their previous bytes.
      if (immediate && !enabled && (own || pins.size)) flush(true).catch(() => {});
      else schedule(immediate);
    }
    configure();
    // The drafts whose work is in this window's own now: restored here and not undone, with those they had restored.
    const inHand = () => [...pins].filter(([,accepted]) => accepted.applied?.() !== false)
      .flatMap(([source]) => [{writer:source.writer,stamp:source.stamp},...source.restored || []]);
    async function saveVersion(capturing, required, timing) {
      if (capturing && options.atRest) await options.atRest();
      if (disposed || capturing && !enabled && !required) return false;
      const restored = capturing ? inHand() : own?.restored, capture = cursor(), {workingId,workingStatus,workingLetter} = (capturing ? capture : own) || {};
      const state = {projectId,workingId,workingStatus,workingLetter};
      const before = new Map(own && WaffleRevisionRecord.sameState(state,own) ? own.rows.map(r => [r.id,r]) : []);
      const active = new Set(capture.rows.map(r => r.id));
      const changed = capturing ? capture.rows.filter(row => {
        const prior = before.get(row.id);
        return prior?.seq !== row.seq || prior?.baseHash !== row.baseHash;
      }) : [];
      const fresh = changed.length || capturing && capture.settings ? await snapshot(changed,capture,own?.assets || []) : {rows:[],assets:[]};
      if (capturing && !enabled && !required) return false;
      if (!capture.current()) { if (!required && !disposed && !timer) changedLater(); return false; }
      for (const row of fresh.rows) {
        const {owner,edits,deps,binaries,nativeCopy,...meta} = row;
        before.set(row.id, edits ? {...meta,spliced:true} : meta);
      }
      const rows = [...before.values()].filter(r => active.has(r.id) && !capture.covered?.(r.id,r.seq));
      let settings = capturing ? capture.settings && {...capture.settings,originals:fresh.originals,own:fresh.own} : own?.settings;
      if (!capture.settings || settings && capture.covered?.(projectId,settings.seq)) settings = undefined;
      const assets = [...new Set([...rows,settings].flatMap(r => r?.originals || []))], lists = (capturing ? capture : own)?.lists;
      const head = rows.length || settings ? {version:rows.some(r => r.spliced) ? SPLICED : VERSION,scope:key,writer,stamp:uuid(),name:options.name?.(),...state,
        rows,settings,assets,...(lists?.length && {lists}),...(restored?.length && {restored}),written:capturing ? Date.now() : own.written} : null;
      if ((own || head) && (capturing || rows.length !== before.size || (settings ?? undefined) !== (own?.settings ?? undefined))) {
        timing?.ready();
        try { await store.write(key,writer,own?.stamp,head,fresh.rows,fresh.assets); }
        catch (e) {
          if (e.code !== "draft-removed") throw e;
          // A different window explicitly retired our reviewed version. Its next edit needs all
          // private rows and originals again; do not build a partial version from the old index.
          own = undefined;
          if (head) return saveVersion(capturing, required, timing);
        }
        own = head; writes++;
        if (!head) lastWrite = undefined;
        else if (capturing) lastWrite = Date.now();
      }
      // A recovered source stays available until a durable Save acknowledged its entire edit, and stays when that was undone.
      for (const [source,accepted] of pins) if (accepted() && accepted.applied?.() !== false) {
        for (const {writer,stamp} of [...source.restored || [],source]) await store.write(key,writer,stamp,null).catch(() => {});
        pins.delete(source);
      }
      return true;
    }
    const changedLater = () => changed(true);
    function flush(afterSave = false, periodic = false, required = false) {
      stop();
      const target = requested;
      queue = queue.catch(() => {}).then(async () => {
        const capturing = enabled || required;
        if ((!capturing && !afterSave) || target <= completed) return;
        // Another pending checkpoint may have finished while this timer waited for storage.
        if (periodic && lastWrite !== undefined && Date.now() < lastWrite + pause(took)) {
          schedule();
          return;
        }
        const timing = globalThis.WaffleDiagnostics?.performance?.begin("autosave","save");
        const began = Date.now();
        let outcome = "failed";
        try {
          const stored = await saveVersion(capturing, required, timing) || required && await saveVersion(true, true, timing);
          if (required && !stored) throw Error("The saved project changed before the detached edit could be kept in recovery.");
          if (stored) {
            if (capturing) { completed = target; took = Date.now() - began; }
            const had = failure; failure = null;
            if (had) onFailure?.(null);
          }
          outcome = stored ? "completed" : "cancelled";
        }
        catch (e) {
          if (e?.name === "AbortError") outcome = "cancelled";
          const detail = "Private draft could not be saved. Your changes are still open. " + message(e), fresh = failure !== detail;
          failure = detail;
          if (fresh) {
            if (e?.name !== "AbortError") WaffleDiagnostics.autosaveFailure("error");
            diagnose(detail); onFailure?.(detail);
          }
          throw e;
        } finally { timing?.end(outcome); }
      });
      return queue;
    }
    async function list() {
      const here = inHand(), heads = offered(await store.list(key),refused).filter(h => h.writer !== writer && !here.some(r => same(r,h))), open = heads.length && await writers();
      const result = [];
      for (const h of heads) {
        const reviewed = await review(h,classify);
        if (reviewed.state !== "saved") result.push({head:h,...reviewed,open:open.has(h.writer)});
      }
      return result;
    }
    async function decide(offer,choice) {
      if (disposed || offer?.head?.scope !== key || offer.head.writer === writer) throw Error("This draft belongs to another project.");
      if (choice === "keep") return;
      if (choice === "discard") return store.write(key,offer.head.writer,offer.head.stamp,null);
      if (!reads(offer.head.version)) throw Error("This draft requires a newer Waffle version.");
      const timing = globalThis.WaffleDiagnostics?.performance?.begin("project","load");
      let outcome = "failed";
      try {
        const bundle = await store.read(offer.head), {state} = await review(bundle.header,classify);
        if (disposed || state === "saved" || choice !== "separate" && state !== "matches") {
          outcome = "cancelled";
          throw Error("The saved or working document changed. Review the draft separately.");
        }
        const acknowledged = await restore(bundle,choice === "separate");
        if (acknowledged) pins.set(bundle.header,acknowledged);
        timing?.ready();
        outcome = "completed";
      } catch (e) {
        if (e?.name === "AbortError") outcome = "cancelled";
        else if (outcome === "failed") refused.add(offer.head.stamp);
        throw e;
      } finally { timing?.end(outcome); }
    }
    return {scope:key,changed,configure,flush,checkpoint:() => flush(false,false,true),list,decide, async close() { stop(); try { await flush(); } finally { disposed=true; stop(); release(); } },
      metrics:() => ({writes,pending:!!timer,error:failure})};
  }
  const base64 = globalThis.WaffleBase64.encode;
  return Object.freeze({bind,storage,base64,version:VERSION,foreignScope:FOREIGN,left,pause});
})();
