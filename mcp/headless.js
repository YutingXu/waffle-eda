"use strict";
// Headless automation dispatcher for the MCP server and CLI.
//
// One long-lived JavaScript context keeps the parsed saved project (`base`,
// keyed by its SHA-256) and, while a tool or pipeline runs, a private working
// copy (`work`) that editing tools change. The Python host turns the working
// copy into an .waffle-ai proposal or, when writing is allowed, a saved file.
//
// WaffleHeadless(headerJSON, body?) -> headerJSON + ("\n" + body)?
//   header {op, args}. Large text (project files, generated outputs) travels
//   as the raw body so it is never quoted inside JSON.
// WaffleHeadlessScript(headerJSON, projectJSON) runs a user script in a
// separate context with only the app modules loaded; see runScript below.

// ---------------------------------------------------------------- polyfills
// A bare JavaScriptCore context has no TextEncoder, TextDecoder, atob or btoa.
(() => {
  const g = globalThis;
  if (typeof g.TextEncoder !== "function") {
    const scratch = new Uint8Array(3 << 14); // For every short text, as an import encodes hundreds of thousands.
    g.TextEncoder = class TextEncoder {
      get encoding() { return "utf-8"; }
      encode(input = "") {
        const s = String(input), out = s.length * 3 <= scratch.length ? scratch : new Uint8Array(s.length * 3);
        let n = 0;
        for (let i = 0; i < s.length; i++) {
          let c = s.charCodeAt(i);
          if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
            const d = s.charCodeAt(i + 1);
            if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; }
          }
          if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
          if (c < 0x80) out[n++] = c;
          else if (c < 0x800) { out[n++] = 0xc0 | c >> 6; out[n++] = 0x80 | c & 63; }
          else if (c < 0x10000) { out[n++] = 0xe0 | c >> 12; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
          else { out[n++] = 0xf0 | c >> 18; out[n++] = 0x80 | c >> 12 & 63; out[n++] = 0x80 | c >> 6 & 63; out[n++] = 0x80 | c & 63; }
        }
        return out.slice(0, n);
      }
    };
  }
  if (typeof g.TextDecoder !== "function") {
    const CP1252 = [0x20ac,0x81,0x201a,0x192,0x201e,0x2026,0x2020,0x2021,0x2c6,0x2030,0x160,0x2039,0x152,0x8d,0x17d,0x8f,
      0x90,0x2018,0x2019,0x201c,0x201d,0x2022,0x2013,0x2014,0x2dc,0x2122,0x161,0x203a,0x153,0x9d,0x17e,0x178];
    const LABELS = {"utf-8":"utf-8", "utf8":"utf-8", "unicode-1-1-utf-8":"utf-8", "utf-16le":"utf-16le", "utf-16":"utf-16le",
      "utf-16be":"utf-16be", "windows-1252":"windows-1252", "latin1":"windows-1252", "iso-8859-1":"windows-1252",
      "ascii":"windows-1252", "us-ascii":"windows-1252", "cp1252":"windows-1252"};
    const bytesOf = v => v instanceof ArrayBuffer ? new Uint8Array(v) :
      ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(0);
    const units = new Uint16Array(8192); // One for every decode: an import decodes hundreds of thousands of short records.
    g.TextDecoder = class TextDecoder {
      constructor(label = "utf-8", options = {}) {
        const e = LABELS[String(label).trim().toLowerCase()];
        if (!e) throw RangeError("The encoding " + label + " is not supported.");
        this.encoding = e; this.fatal = !!options.fatal; this.ignoreBOM = !!options.ignoreBOM;
      }
      decode(input) {
        // One reused code-unit buffer. A new array per chunk left JavaScriptCore holding several
        // bytes of garbage per decoded byte: a 95 MB import payload peaked 600 MB higher.
        const b = bytesOf(input), n = b.length, parts = [];
        let k = 0, i = 0;
        const flush = () => { parts.push(String.fromCharCode.apply(null, units.subarray(0, k))); k = 0; };
        const push = c => {
          if (k >= units.length - 1) flush();
          if (c > 0xffff) { c -= 0x10000; units[k++] = 0xd800 + (c >> 10); units[k++] = 0xdc00 + (c & 1023); } else units[k++] = c;
        };
        const bad = () => { if (this.fatal) throw TypeError("The encoded data was not valid."); push(0xfffd); };
        if (this.encoding === "utf-8") {
          if (!this.ignoreBOM && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) i = 3;
          const cont = k => k < n && (b[k] & 0xc0) === 0x80;
          while (i < n) {
            const c = b[i];
            if (c < 0x80) { push(c); i++; }
            else if (c >= 0xc2 && c < 0xe0 && cont(i + 1)) { push((c & 31) << 6 | b[i + 1] & 63); i += 2; }
            else if (c >= 0xe0 && c < 0xf0 && cont(i + 1) && cont(i + 2)) {
              const v = (c & 15) << 12 | (b[i + 1] & 63) << 6 | b[i + 2] & 63;
              if (v < 0x800 || v >= 0xd800 && v <= 0xdfff) { bad(); i++; } else { push(v); i += 3; }
            } else if (c >= 0xf0 && c < 0xf5 && cont(i + 1) && cont(i + 2) && cont(i + 3)) {
              const v = (c & 7) << 18 | (b[i + 1] & 63) << 12 | (b[i + 2] & 63) << 6 | b[i + 3] & 63;
              if (v < 0x10000 || v > 0x10ffff) { bad(); i++; } else { push(v); i += 4; }
            } else { bad(); i++; }
          }
        } else if (this.encoding === "windows-1252") {
          for (; i < n; i++) push(b[i] >= 0x80 && b[i] < 0xa0 ? CP1252[b[i] - 0x80] : b[i]);
        } else {
          const le = this.encoding === "utf-16le";
          if (!this.ignoreBOM && n >= 2 && (le ? b[0] === 0xff && b[1] === 0xfe : b[0] === 0xfe && b[1] === 0xff)) i = 2;
          for (; i + 1 < n; i += 2) push(le ? b[i] | b[i + 1] << 8 : b[i] << 8 | b[i + 1]);
          if (i < n) bad();
        }
        flush();
        return parts.join("");
      }
    };
  }
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (typeof g.btoa !== "function") {
    g.btoa = input => {
      const s = String(input), out = [];
      for (let i = 0; i < s.length; i += 3) {
        const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
        if (a > 255 || b > 255 || c > 255) throw Error("btoa accepts Latin-1 text only.");
        const v = a << 16 | (b || 0) << 8 | (c || 0);
        out.push(B64[v >> 18 & 63] + B64[v >> 12 & 63] + (i + 1 < s.length ? B64[v >> 6 & 63] : "=") + (i + 2 < s.length ? B64[v & 63] : "="));
      }
      return out.join("");
    };
  }
  if (typeof g.atob !== "function") {
    const map = new Map([...B64].map((ch, i) => [ch, i]));
    g.atob = input => {
      const s = String(input).replace(/[\t\n\f\r ]+/g, "").replace(/=+$/, ""), units = [], parts = [];
      if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s)) throw Error("The string to decode is not valid base64.");
      for (let i = 0; i < s.length; i += 4) {
        const v = map.get(s[i]) << 18 | map.get(s[i + 1]) << 12 | (map.get(s[i + 2]) || 0) << 6 | (map.get(s[i + 3]) || 0);
        units.push(v >> 16 & 255);
        if (i + 2 < s.length) units.push(v >> 8 & 255);
        if (i + 3 < s.length) units.push(v & 255);
        if (units.length >= 8190) { parts.push(String.fromCharCode.apply(null, units)); units.length = 0; }
      }
      parts.push(String.fromCharCode.apply(null, units));
      return parts.join("");
    };
  }
  // Keep the legacy wall clock available to analysis and script code, but never measure with it.
  if (!g.performance) g.performance = {now: () => Date.now(), __waffleDiagnosticsNow: null};
  if (typeof g.URL !== "function") {
    g.URL = class URL {
      constructor(raw) {
        const s = String(raw).trim();
        const sm = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(s);
        if (!sm) throw TypeError("Invalid URL");
        this.protocol = sm[1].toLowerCase() + ":";
        const rest = sm[2];
        if (this.protocol === "http:" || this.protocol === "https:" || rest.startsWith("//")) {
          if (!rest.startsWith("//")) throw TypeError("Invalid URL");
          const m = /^\/\/(?:([^/@?#]*?)@)?(\[[0-9a-f:]+\]|[^:/?#\s]+)(?::(\d{1,5}))?([/?#][^\s]*)?$/i.exec(rest);
          if (!m) throw TypeError("Invalid URL");
          const hostOnly = m[2];
          if (/[\u0000-\u0020<>^`{|}\\]/.test(hostOnly)) throw TypeError("Invalid URL");
          if (m[3] !== undefined && Number(m[3]) > 65535) throw TypeError("Invalid URL");
          if (m[1] !== undefined) {
            const ui = m[1];
            const colon = ui.indexOf(":");
            this.username = colon >= 0 ? ui.slice(0, colon) : ui;
            this.password = colon >= 0 ? ui.slice(colon + 1) : "";
          } else {
            this.username = "";
            this.password = "";
          }
          this.host = hostOnly.toLowerCase() + (m[3] ? ":" + m[3] : "");
          this.href = this.protocol + "//" + (this.username || this.password ? this.username + (this.password ? ":" + this.password : "") + "@" : "") + this.host + (m[4] || "/");
        } else {
          if (!rest || /[\s\u0000-\u001f]/.test(rest)) throw TypeError("Invalid URL");
          this.username = ""; this.password = ""; this.host = ""; this.href = this.protocol + rest;
        }
      }
    };
  }
})();

if (!globalThis.WaffleKernelHost && typeof require === "function") require("../app/kernel/trace/kernel-host.js");
if (!globalThis.WaffleFixedJournal && typeof require === "function") require("../app/kernel/journal/fixed-journal.js");
globalThis.WaffleHeadless = (() => {
  const S = {base: null, digest: null, work: null, version: 0, cache: new Map(), baseCache: new Map(), views: new WeakMap(), fab: null, models: new Set()};
  // The change journal the kernel's caches read (gate views, candidate pins, land bounds), as the design and
  // live-pour workers install theirs: the project commands read, and the session version as the library
  // version, which every edit moves through touched(). An editor journal loaded first is left in place.
  // It keeps no undo history, so touch() (a change to note in the next checkpoint, such as the copper an
  // imported board adopts when DRC first reads it) has no checkpoint to note it in.
  WaffleFixedJournal({root: () => S.base && project(), libraryVersion: () => S.version, unrecorded: () => false, touch: () => {}});
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const fail = m => { throw Error(m); };
  const round = (v, d = 4) => typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v;
  const point = p => Array.isArray(p) ? [round(p[0]), round(p[1])] : null;
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true}).compare : (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const need = (name, file) => globalThis[name] || fail(name + " is not available in this build (" + file + ").");

  // design: the open design, as a save or a proposal takes it. project: what an operation reads, which is the design
  // itself once the operation edits it (mutable).
  const design = () => S.work || S.base || fail("Load the saved project first.");
  const project = () => opened ? design() : reading(design());
  const scratch = () => {
    look();
    const copy = WaffleHeadlessKeeper.copyOf(design());
    globalThis.WaffleSignals?.attach?.(copy);
    return copy;
  };
  // Copper that an earlier build signed is asked for on the saved project, before anything reads an edited one
  // (polygon-pour.js priorSignatureSteps). The host loads the pour engine with such a project.
  let looked = null;
  function look() {
    if (!S.base || looked === S.base) return;
    looked = S.base;
    globalThis.WafflePolygonPour?.look(S.base, defsOf(S.base));
  }
  // A project as a file or a proposal is to keep it (polygon-pour.js asSaved).
  function asSaved(p) {
    const documents = p.documents.map(d => WaffleCopper.asSaved(d, p));
    if (documents.every((d, i) => d === p.documents[i])) return p;
    const saved = {...p, documents};
    globalThis.WaffleSignals?.attach?.(saved);
    return saved;
  }
  // The first read of an imported board finishes its copper (WafflePolygonPour.adopt): it links the fill the source file
  // stored, or pours an Eagle board, whose file stores none. Reads do that on a copy of the board, kept until the design
  // changes, so a read never changes what is saved, proposed or released.
  function reading(p) {
    const imported = d => d.pcbDrawing?.sourceFill || d.pcbDrawing?.pourSignatureVersion === 3;
    let view = S.views.get(p) || S.view?.(p, made => S.views.set(p, made));
    if (view || !p.documents.some(imported)) return view || p;
    view = {...p};
    view.documents = p.documents.map(d => {
      if (!imported(d)) return d;
      const copy = JSON.parse(JSON.stringify(d));
      globalThis.WaffleSignals?.bindOwner(copy, view);
      return copy;
    });
    S.views.set(p, view);
    return view;
  }
  const defsOf = p => new Map(p.library.map(d => [d.id, d]));
  // Retry a miss without the kind so we can explain a wrong-kind selection.
  function documentFor(p, id, kind, arg = "document_id") {
    let d;
    try {
      if (id == null) d = kind === "pcb" ? Waffle.boardSelection(p, {}).board : p.documents.find(x => x.kind === kind) || p.documents[0];
      else d = Waffle.findDocument(p, id, kind) || (kind && Waffle.findDocument(p, id));
    } catch (e) { fail(arg + ": " + e.message); }
    if (!d && id != null) Waffle.refuse(arg + ": The project has no document " + id + ".", "list_documents lists the documents with their IDs.", "documents");
    if (!d) fail("The project has no " + (kind === "pcb" ? "PCB layout." : "documents."));
    if (kind && d.kind !== kind) Waffle.refuse((id != null ? arg + ": " : "") + "Document " + d.name + (id != null && id !== d.name ? " (" + id + ")" : "") + " is a " + (KIND_NAMES[d.kind] || d.kind) + "; this tool needs a " + KIND_NAMES[kind] + ".", "list_documents lists the documents with their kinds.", "documents");
    return d;
  }
  const KIND_NAMES = {pcb: "PCB layout", schematic: "schematic sheet", panel: "panel", drawing: "drawing"};
  const board = (p, id, arg) => documentFor(p, id, "pcb", arg);
  const boardId = (p, a) => a.board == null ? undefined : board(p, a.board, "board").id;
  // The operation in progress: the working copy it began with (start) and, once it edits, the design as it was (was),
  // what its answer still has to read once the edit has settled (after) and what the edit has to say (notes).
  // left: the version, and what hangs on it, as the last operation left them. An operation that throws puts all of this
  // back, so that it can be sent again: nothing of it stays recorded, settled or counted.
  let edit = {start: null, after: [], notes: []}, left = {version: 0};
  function restore(work, state) {
    if (S.work !== work || S.version !== state.version) S.cache.clear();
    S.work = work;
    if (S.version !== state.version) Object.assign(S, state);
  }
  // The edit under way (WaffleCommit): begun by the first call of mutable(), ended by finished(), which dispatch() calls for
  // an operation that did not. An edit that finishes in a promise can land between two operations; it belongs to the one
  // that comes for its result.
  let opened = null;
  const diffChanged = (was, now) => WaffleCommit.collab.objectsBlocked(null)
    ? WaffleCommit.diffProjectIds(was, now, WaffleCommit.collab.lockedIds())
    : [];
  // Every edit is made on a copy of its own (state: the design as it was), which is what puts it back and tells what changed.
  const keeper = {
    project: () => S.work,
    mark: () => edit.was,
    putBack: () => restore(edit.start, left),
    lockedChanges: was => Waffle.locks.changes(Waffle.locks.held(was), S.work),
    released: was => was && WaffleProposal.editsRelease(was, S.work) ? WaffleRevisionRecord.message(was) : "",
    changedIds: was => diffChanged(was, S.work),
    documents: was => WaffleProposal.changedDocuments(was, S.work),
    report: error => globalThis.WaffleDiagnostics?.failed(error)
  };
  // The module that has each global a follower needs (board_runner.py MODULES).
  const FOLLOW_MODULES = {WaffleBoardEdit: "board-edit", WaffleRules: "rules", WaffleTeardrops: "teardrops", WafflePCBDraw: "pcb-draw",
    WaffleSchChannels: "channels", WaffleDynamicSymbol: "dynamic-symbol", WaffleGenericDefinitions: "generic-definitions"};
  const followModules = names => names.map(name => FOLLOW_MODULES[name] || fail("No module is known for " + name + "."));
  // Ends an operation whose edit was refused. Code that is still to load is asked for: board_runner.py loads it and sends the
  // same operation again.
  function refuse({code, reason, items, needs}) {
    if (code === "locked") throw Object.assign(Error(Waffle.locks.headlessMessage(items)), {reason: Waffle.locks.named(items) + ".", help: "lock"}); // as Waffle.refuse
    throw Object.assign(Error(reason), needs && {followModules: followModules(needs)},
      code === "revision" && {released: edit.was || edit.start || S.base});
  }
  function mutable() {
    if (!S.base) fail("Load the saved project first.");
    if (opened) return S.work;
    edit.was = design();
    S.work = scratch();
    const work = WaffleCommit.begin(keeper);
    if (work.refused) refuse(work.refused);
    opened = work;
    return S.work;
  }
  // For an answer that names what a follower may change (a part placed in a Master takes its channel's designator): read
  // completes it once the edit has settled.
  const afterwards = read => { edit.after.push(read); };
  function settled(was, made) {
    for (const read of edit.after.splice(0)) read();
    edit.notes.push(...WaffleHeadlessKeeper.notes(was, made));
  }
  // Ends the edit: what follows from it settles, once. For an operation that reports what followed; the others leave it
  // to dispatch().
  function finished() {
    const work = opened, version = S.version, made = WaffleCommit.finish(work, {touched: edit.said});
    opened = null; edit.judged = true;
    if (made.refused) refuse(made.refused);
    if (work.docs.length || version !== left.version) touched();
    settled(edit.was, made);
    return made;
  }
  // said: the hint of what the edit changed (WaffleCommit), where the operation knows better than comparing the documents.
  function touched(said) { S.version++; S.cache.clear(); S.views.delete(S.work); S.fab = null; S.checkedButter = null; if (S.work) look(); if (opened && said) edit.said = said; }
  // A plan: the edit and what follows it, on a throwaway copy. (planned() judges the revision.)
  function tried(change) {
    const was = design(), copy = scratch();
    let out;
    const made = WaffleCommit.run({...keeper, project: () => copy, mark: () => was, putBack() {}, released: () => "",
      lockedChanges: () => Waffle.locks.changes(Waffle.locks.held(was), copy),
      changedIds: () => diffChanged(was, copy),
      documents: () => WaffleProposal.changedDocuments(was, copy)}, () => { out = change(copy); });
    if (made.refused) refuse(made.refused);
    settled(was, made);
    return {copy, out};
  }
  function cached(key, make, p = project()) {
    const cache = p === S.base || p === S.views.get(S.base) ? S.baseCache : S.cache;
    if (!cache.has(key)) {
      const result = make();
      if (S.baseCache.size + S.cache.size >= 16) {
        const evict = S.cache.size ? S.cache : S.baseCache;
        evict.delete(evict.keys().next().value);
      }
      cache.set(key, result);
    }
    return cache.get(key);
  }
  function page(items, a) {
    const offset = a.offset ?? 0, limit = a.limit ?? 50, end = offset + limit;
    return {items: items.slice(offset, end), total: items.length, next_offset: end < items.length ? end : null};
  }
  const latin1 = bytes => {
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
    return parts.join("");
  };
  const text = content => content instanceof Uint8Array ? {binary: true, body: latin1(content)} : {binary: false, body: String(content)};

  // ---------------------------------------------------------------- session
  const calculationSheets = p => p.documents.filter(d => d.kind === "schematic" && d.items.some(i => i.kind === "textframe" && i.calculation)).map(d=>d.id);
  function load(a, body) {
    const parsed = JSON.parse(body);
    if (parsed && typeof parsed === "object" && parsed.format === "atrium" && parsed.version === 1 && typeof parsed.name === "string" && parsed.name.length > 0 && Array.isArray(parsed.library) && Array.isArray(parsed.documents) && parsed.documents.length === 0 && !Object.keys(parsed).some(k => k.startsWith("assembly."))) {
      throw Error("Empty Waffle project: documents is empty. A valid Waffle project requires at least one document (e.g., an empty schematic or PCB sheet) before editor tools can run.");
    }
    const p = Waffle.validate(parsed);
    S.base = p; S.digest = a.digest; S.work = null; S.baseCache.clear(); touched();
    globalThis.WafflePartModels?.forget(p);
    const calculationDocuments=calculationSheets(p);
    return {name: p.name, documents: p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, items: d.items.length})),
      hasCalculations:!!calculationDocuments.length,calculationDocuments};
  }
  // The refusal of an edit to a released design (reason: as Waffle.refuse). automation.py raises it, whichever operation returns it.
  const readOnly = (p, reason = WaffleRevisionRecord.message(p)) => ({read_only_revision: reason + " Use run_command new_revision.", reason});
  function info() {
    const has = n => !!globalThis[n];
    return {loaded: !!S.base, digest: S.digest, working: !!S.work,
      documents: S.base ? project().documents.map(d => ({id: d.id, kind: d.kind, name: d.name})) : [],
      variants: S.base ? Waffle.variants.list(project()).map(v => ({id: v.id, name: v.name, description: v.description || ""})) : [],
      active_variant: S.base ? variantName(project()) : null,
      modules: {drc: has("WaffleDRC"), router: has("WaffleRouter"), autorouter: has("WaffleAutorouter"), fanout: has("WaffleFanout"),
        length: has("WaffleLength"), scripting: has("WaffleScripting"), api: has("WaffleAPI")}};
  }

  // ---------------------------------------------------------------- ERC
  function erc(a) {
    // document_id narrows the findings to one schematic sheet; the whole project is still compiled.
    const p = project(), documentId = a.document_id != null ? documentFor(p, a.document_id, "schematic").id : null;
    const r = need("WaffleERC", "packages/erc/erc.js").run(p);
    const want = new Set(a.classes || ["Fatal", "Error", "Warning", "Info"]), limit = a.limit ?? 50, checks = a.checks ? new Set(a.checks) : null;
    const classes = {}, byCheck = {};
    const counts = documentId == null ? {...r.counts,Info:Math.max(0,r.counts.Info - 1)} :
      {Fatal:0,Error:0,Warning:0,Info:0};
    for (const m of r.messages) {
      if (m.check === "summary" || documentId != null && m.documentId !== documentId) continue;
      if (documentId != null) counts[m.class]++;
      byCheck[m.check] = (byCheck[m.check] || 0) + 1;
      if (!want.has(m.class) || checks && !checks.has(m.check)) continue;
      const row = {check: m.check, text: m.text, document_id: m.documentId ?? null};
      if (m.objectId) row.object_id = m.objectId;
      if (m.point) row.at = point(m.point);
      (classes[m.class] ||= []).push(row);
    }
    // Each class is one page (total, items, next_offset): a cut list says so.
    for (const c of Object.keys(classes)) classes[c] = page(classes[c], {limit});
    const passed = r.complete !== false && (documentId == null ? r.passed : counts.Fatal + counts.Error === 0);
    const summary = documentId == null ? r.summary : "Selected document: " +
      [counts.Fatal + " fatal", counts.Error + " errors", counts.Warning + " warnings", counts.Info + " informational"].join(", ");
    return {passed, summary, counts, sheets: r.sheets, by_check: byCheck, classes,
      ...(r.complete === false ? {complete: false, diagnostics: r.diagnostics.slice(0, limit)} : {}),
      ...(Object.keys(p).some(k => k.startsWith("assembly.")) ? {note: "Connections between boards are checked by check."} : {})};
  }

  // ---------------------------------------------------------------- DRC and rules
  class ModelsWanted extends Error {}
  class AssemblyWanted extends Error {}
  function measureBodies(p, doc, rules = WaffleRules.stored(doc, p) || WaffleRules.defaults()) {
    if (WaffleRules.measuresBodies(rules, doc)) wantBodies(p, [doc]);
  }
  function wantBodies(p, docs) {
    const files = need("WafflePartModels", "packages/mcad-dxf/part-models.js").wanted(p, docs, S.models);
    if (files.length) throw Object.assign(new ModelsWanted("The check needs the 3D models of the parts."), {files});
  }
  // body: the file's text. Without one, it could not be read, and the check says so of its parts. same: it is as it was learnt.
  function modelShape({same, stamp, ...ref}, body) {
    const key = ref.link || ref.sha256 + "/" + ref.byteLength;
    S.models.add(key);
    if (!same && WafflePartModels.learn([{key, stamp, text: body}], WaffleSTEPImport)) { S.baseCache.clear(); S.cache.clear(); }
    return {};
  }
  const ruleSource = (doc, p) => p.rules ? "project" : "defaults";
  // run_drc and unified checks share the desktop batch and its revision-scoped cache. The batch keeps every finding,
  // so counts, waivers and comparisons are exact; run_drc's max_per_rule only shortens the list.
  // p: the project to check; the saved project's results stay cached while a working copy exists.
  function drcOf(doc, {types, ruleSet, checkMode, antennae = false} = {}, p = project()) {
    const R = WaffleRules;
    const mode = R.checkMode({types, checkMode});
    const key = "drc|" + doc.id + "|" + (types?.join(",") ?? "*") + "|" + (ruleSet || "") + "|" + mode + "|" + antennae;
    const rules = ruleSet ? need("WaffleRuleSets", "packages/drc/rule-sets.js").rulesFor(p, doc, ruleSet) : R.stored(doc, p) || R.defaults();
    measureBodies(p, doc, rules);
    return cached(key, () => {
      const defs = defsOf(p);
      // Link imported fill (or pour Eagle polygons that store none) on a private copy so reading DRC never mutates the design.
      let checkDoc = doc, checkProj = p;
      if (doc.pcbDrawing?.sourceFill && globalThis.WafflePolygonPour?.adopt) {
        const drawing = {...doc.pcbDrawing, ...(doc.pcbDrawing.pours ? {pours: doc.pcbDrawing.pours.map(r => r.polygon == null ? r : {...r})} : {})};
        checkDoc = {...doc, items: doc.items.slice(), pcbDrawing: drawing};
        checkProj = {...p, documents: p.documents.map(x => x === doc ? checkDoc : x)};
        globalThis.WaffleSignals?.bindOwner?.(checkDoc, checkProj);
        globalThis.WafflePolygonPour.adopt(checkDoc, defs, {project: checkProj, detached: true});
      }
      const connections = () => globalThis.WaffleConnectivity ? (checkDoc === doc ? cached("conn|" + doc.id, () => WaffleConnectivity.inspect(doc, defs, undefined, {project:p}), p) : WaffleConnectivity.inspect(checkDoc, defs, undefined, {project:checkProj})) : null;
      const result = need("WaffleDRC", "packages/drc/drc.js").batch(checkDoc, defs, rules, {types, limit:Infinity, connections, project:checkProj, checkMode:mode});
      if (antennae) need("WaffleDRCFixes", "packages/drc/drc-fixes.js").augment(result, checkDoc, defs, {types:["netAntennae"], checkMode:mode});
      return result;
    }, p);
  }
  const isAntennaRule = type => /^(?:netantennae|net antennae|atrium-netantennae)$/i.test(type);
  // run_drc's findings on project p: the rows its rules filter keeps, their diagnostics, the waivers that cover them and the rows left open.
  function drcFindings(a, p) {
    const doc = board(p, a.document_id), filter = a.rules;
    const engineTypes = filter?.filter(type => !isAntennaRule(type));
    const onlyTypes = engineTypes?.every(type => Object.hasOwn(WaffleRules.types, type)) ? [...new Set(engineTypes)].sort() : undefined;
    const checkMode = a.all_checks || filter || a.rule_set ? "all" : undefined;
    const out = drcOf(doc, {types:onlyTypes, ruleSet:a.rule_set, antennae:a.antennae || !!filter?.some(isAntennaRule), checkMode}, p);
    // Waivers saved with the board (drc-waivers.js): waived violations are listed, marked, and not counted.
    const W = doc.drcWaivers?.length ? globalThis.WaffleDRCWaivers : null, waived = new Map();
    if (W) for (const {violation, waiver} of W.split(doc, out.violations).waived) waived.set(violation, waiver);
    let rows = out.violations, diagnostics = out.diagnostics, unassessed = out.unassessed;
    if (filter && !onlyTypes) {
      const f = new Set(filter.map(s => s.toLowerCase()));
      const match = v => f.has(v.type.toLowerCase()) || v.type === "pourClearance" && f.has("clearance") ||
        f.has(String(v.ruleName).toLowerCase()) || f.has(String(v.ruleId).toLowerCase());
      rows = rows.filter(match);
      diagnostics = diagnostics.filter(v => match(v) || v.type === "clearance" && f.has("pourclearance"));
      unassessed = unassessed.filter(u => match(u) || out.rules.some(r => r.type === u.type && match({type:"", ruleName:r.name, ruleId:r.id})));
    }
    return {doc, out, rows, diagnostics, unassessed, waived, open: rows.filter(v => !waived.has(v))};
  }
  // A working copy's open findings against the saved project's, counted per finding identity (WaffleDRCFixes.findingKey):
  // those it adds (introduced) and those it clears (resolved), and more_unassessed where it leaves more unchecked. When the saved project cannot be checked with the same
  // arguments (a new board, a new rule set), comparison says why and the working copy's own result stands.
  function drcChange(a, doc, open, gaps) {
    if (!S.base.documents.some(d => d.id === doc.id)) return {comparison: "The saved project has no board " + doc.id + " to compare with."};
    let base;
    try {
      base = drcFindings({...a, document_id: doc.id}, reading(S.base));
    } catch (error) {
      if (error instanceof ModelsWanted) throw error;
      return {comparison: "The saved project could not be checked with these arguments: " + error.message};
    }
    const key = need("WaffleDRCFixes", "packages/drc/drc-fixes.js").findingKey;
    const minus = (x, y) => {
      const left = new Map(), rows = [];
      for (const v of y) left.set(key(v), (left.get(key(v)) || 0) + 1);
      for (const v of x) {
        const n = left.get(key(v)) || 0;
        if (n) left.set(key(v), n - 1); else rows.push(v);
      }
      return {total: rows.length, items: rows.slice(0, 50).map(v => ({type: v.type, rule_id: v.ruleId, title: v.title, ...(v.detail && {detail: v.detail}), id: v.id ?? null, other_id: v.otherId ?? null, ...(v.actual != null && {actual: round(v.actual), required: round(v.required), limit: v.limit}), ...(v.at ? {at: point(v.at)} : {})}))};
    };
    const text = g => g.type + (g.text || g.message), known = new Set([...base.diagnostics, ...base.unassessed].map(text)), more = gaps.filter(g => !known.has(text(g))).length;
    return {introduced: minus(open, base.open), resolved: minus(base.open, open), ...(more && {more_unassessed: more})};
  }
  function drc(a) {
    const p = project(), filter = a.rules;
    if (filter) {
      // A value that is no rule type, name or ID is refused: a filter that matches nothing would read as a pass.
      const doc = board(p, a.document_id), rules = a.rule_set ? need("WaffleRuleSets", "packages/drc/rule-sets.js").rulesFor(p, doc, a.rule_set) : WaffleRules.stored(doc, p) || WaffleRules.defaults();
      const known = new Set([...Object.keys(WaffleRules.types), ...WaffleRules.ALL_CHECK_TYPES, "pourClearance", ...Object.keys(globalThis.WaffleDRCFixes?.EXTRA || {}),
        ...(rules.list || []).flatMap(r => [r.id, r.name])].map(s => String(s).toLowerCase()));
      const bad = filter.filter(s => !isAntennaRule(s) && !known.has(String(s).toLowerCase()));
      if (bad.length) Waffle.refuse("rules has no rule type, rule name or rule ID " + bad.join(", ") + ".", "list_rules lists the board's rules with their names, IDs and types.", "rules");
    }
    const {doc, out, rows, diagnostics, unassessed, waived, open} = drcFindings(a, p), byCheck = {};
    for (const v of open) byCheck[v.type] = (byCheck[v.type] || 0) + 1;
    // max_per_rule lists at most that many findings of each rule, waived ones included; total, matching and the rule counts count
    // them all. A capped rule's listed counts its open findings listed, as its count counts its open findings.
    const cap = a.max_per_rule ?? Infinity, seen = new Map(), cut = new Set(), kept = new Map();
    const {items, next_offset} = page(rows.filter(v => {
      const n = (seen.get(v.ruleId) || 0) + 1;
      seen.set(v.ruleId, n);
      if (n > cap) { cut.add(v.ruleId); return false; }
      if (!waived.has(v)) kept.set(v.ruleId, (kept.get(v.ruleId) || 0) + 1);
      return true;
    }), a);
    const listed = items.map(v => {
      const row = {type: v.type, rule: v.ruleName, rule_id: v.ruleId, id: v.id ?? null, title: v.title};
      if (v.ruleSet) row.rule_set = v.ruleSet;
      if (v.otherId) row.other_id = v.otherId;
      if (v.what) row.what = v.what;
      if (v.detail) row.detail = v.detail;
      if (v.type === "netAntennae") row.severity = "warning";
      if (v.actual != null) { row.actual = round(v.actual); row.required = round(v.required); row.limit = v.limit; }
      if (v.at) row.at = point(v.at);
      if (v.otherAt && (v.otherAt[0] !== v.at?.[0] || v.otherAt[1] !== v.at?.[1])) row.other_at = point(v.otherAt);
      const w = waived.get(v);
      if (w) { row.waived = true; row.waiver_id = w.id; if (w.note) row.waiver_note = w.note; }
      return row;
    });
    const less = new Map(); for (const v of waived.keys()) less.set(v.ruleId, (less.get(v.ruleId) || 0) + 1);
    const rules = out.rules.map(r => ({id: r.id, name: r.name, type: r.type, ...(r.ruleSet ? {rule_set: r.ruleSet} : {}), count: r.count - (less.get(r.id) || 0), ...(less.get(r.id) ? {waived: less.get(r.id)} : {}), ...(cut.has(r.id) ? {listed: kept.get(r.id) || 0, capped: true} : {})})).filter(r => r.count || r.waived);
    // passed: no open finding and a complete check, as run_erc says it.
    return {document_id: doc.id, passed: !diagnostics.length && !unassessed.length && !open.length, rules_source: a.rule_set ? "rule_set" : ruleSource(doc, p), rule_set: a.rule_set ? WaffleRuleSets.get(p, a.rule_set).name : globalThis.WaffleRuleSets?.label(p, doc) || null, units: "mm", total: open.length, waived: waived.size, matching: rows.length,
      rules_checked: out.rules.length, rules, by_check: byCheck, notes: out.notes, stats: {objects: out.stats.objects, ms: out.stats.ms}, items: listed, next_offset,
      ...(diagnostics.length || unassessed.length ? {complete:false, ...(diagnostics.length && {diagnostics:diagnostics.slice(0, a.limit ?? 50)}), ...(unassessed.length && {unassessed})} : {}),
      ...(S.work ? drcChange(a, doc, open, [...diagnostics, ...unassessed]) : {}),
      ...(Object.keys(p).some(k => k.startsWith("assembly.")) ? {note: "Connections between boards are checked by check."} : {})};
  }
  // DRC waivers saved with a board: rule, objects, note, and whether they still hold (an object changed: cleared at the next edit).
  function drcWaivers(a) {
    const W = need("WaffleDRCWaivers", "packages/drc/drc-waivers.js"), p = project(), doc = board(p, a.document_id);
    const items = W.list(doc).map(w => ({id: w.id, type: w.type, rule: w.rule, objects: w.objects, note: w.note || "", title: w.title || "", created: w.created || null,
      current: w.current, ...(w.at ? {at: point(w.at)} : {})}));
    return {document_id: doc.id, total: items.length, current: items.filter(w => w.current).length, ...page(items, a)};
  }
  function viaStubs(a) {
    const VS = need("WaffleViaStubs", "packages/pcb-stackup/via-stubs.js"), p = project(), doc = board(p, a.document_id);
    const rep = VS.report(doc, defsOf(p), {project: p, max: a.max_stub, defaultMax: a.max_stub});
    // counts is the whole board; with nets, matching_counts is those nets alone (both before only_flagged).
    const nets = a.nets && new Set(a.nets), matching = nets ? rep.rows.filter(r => nets.has(r.net)) : rep.rows;
    const rows = a.only_flagged ? matching.filter(r => r.status === "over" || r.status === "severed") : matching;
    const items = rows.map(r => ({id: r.id, net: r.net, at: point(r.at), span: r.span, used_layers: r.used, depth: round(r.depth), stub_top: round(r.stubTop),
      stub_bottom: round(r.stubBottom), residual: round(r.residual), backdrill: r.backdrill, status: r.status,
      ...(r.recommend ? {recommend_backdrill: r.recommend} : {}), ...(r.max != null ? {rule_max: r.max} : {}), ...(r.note ? {note: r.note} : {})}));
    return {document_id: doc.id, units: "mm", board_thickness: rep.total, estimated_stack: rep.estimated, layers: rep.layers, counts: rep.counts, ...(nets ? {matching_counts: VS.counts(matching)} : {}), ...page(items, a)};
  }
  function ruleSets(a) {
    const RS = need("WaffleRuleSets", "packages/drc/rule-sets.js"), p = project(), doc = board(p, a.document_id), act = RS.active(p, doc);
    const sets = RS.list(p).map(s => ({name: s.name, builtin: !!s.builtin, approximate: !!s.approximate, source: s.source || null,
      description: s.description || "", rules: s.rules.list.length, types: [...new Set(s.rules.list.map(r => r.type))]}));
    return {document_id: doc.id, active: act ? act.name : null, active_modified: act ? act.modified : false, ...page(sets, a)};
  }
  function ruleSet(p, doc) { return WaffleRules.effective(doc, p); }
  function fieldsOf(type) {
    return WaffleRules.types[type].fields.map(f => {
      const row = {key: f.key, label: f.label, kind: f.kind};
      if (f.def !== undefined) row.default = f.def;
      if (f.optional) row.optional = true;
      if (f.unit) row.unit = f.unit;
      if (f.help) row.help = f.help;
      if (f.options) row.options = f.options.map(([k]) => k);
      if (f.kind === "integer") { row.min = f.min; row.max = f.max; }
      return row;
    });
  }
  function rulesList(a) {
    const p = project(), doc = board(p, a.document_id), set = ruleSet(p, doc);
    const rows = set.list.filter(r => !a.type || r.type === a.type)
      .map(r => ({id: r.id, name: r.name, type: r.type, category: WaffleRules.types[r.type].category, enabled: r.enabled, priority: r.priority,
        scope: r.scope, ...(r.scope2 ? {scope2: r.scope2} : {}), description: WaffleRules.describe(r, "mm")}));
    return {document_id: doc.id, rules_source: ruleSource(doc, p), units: "mm",
      net_classes: Object.keys(set.netClasses || {}).length, diff_pairs: (set.diffPairs || []).length,
      types: Object.keys(WaffleRules.types), ...page(rows, a)};
  }
  function ruleGet(a) {
    const p = project(), doc = board(p, a.document_id), set = ruleSet(p, doc);
    if (a.rule_id == null) return {document_id: doc.id, rules_source: ruleSource(doc, p), net_classes: set.netClasses || {}, diff_pairs: set.diffPairs || [], diff_pair_classes: set.diffPairClasses || {}};
    const r = set.list.find(x => x.id === a.rule_id) || set.list.find(x => x.name === a.rule_id) || fail("No rule has the ID or name " + a.rule_id + ".");
    const t = WaffleRules.types[r.type];
    return {document_id: doc.id, rules_source: ruleSource(doc, p), units: "mm", rule: r, description: WaffleRules.describe(r, "mm"),
      type: {key: r.type, title: t.title, category: t.category, help: t.help, two_scopes: !!t.two, fields: fieldsOf(r.type)}};
  }
  const SCOPE_KEYS = ["name", "comment", "enabled", "priority", "scope", "scope2"];
  const SCOPE_ALIASES = {
    all: "all", net: "net", netclass: "netclass", diffpair: "diffpair", diffpairclass: "diffpairclass",
    layer: "layer", component: "component", componentclass: "componentclass", signal: "signal",
    tag: "tag", xsignal: "xsignal", xsignalclass: "xsignalclass"
  };
  function normalizeScope(v) {
    if (!plain(v) || typeof v.kind !== "string" || v.languageVersion != null) return v;
    if (v.kind === "query") return v;
    const kind = SCOPE_ALIASES[v.kind.toLowerCase()];
    if (!kind) fail("Unknown rule scope kind " + JSON.stringify(v.kind) + ". Valid selector kinds: " + Object.values(SCOPE_ALIASES).join(", ") + ".");
    try { return WaffleDesignQueryRecord.fromSelector({kind, value: v.value}); }
    catch (e) { fail("Invalid rule scope: " + (e?.message || "check selector kind and value.") + " Valid selector kinds: " + Object.values(SCOPE_ALIASES).join(", ") + "."); }
  }
  function ruleChange(a) {
    const p = mutable(), doc = board(p, a.document_id), R = WaffleRules;
    // The board's rules in the project rule book; net classes and pairs are the signal model's (R.effective).
    if (a.target && a.target !== "board") fail("Rules are the project's: change a board's rules (target \"board\").");
    const target = "board", set = JSON.parse(JSON.stringify(R.effective(doc, p)));
    const find = id => set.list.find(r => r.id === id) || set.list.find(r => r.name === id) || fail("No rule has the ID or name " + id + ".");
    const assign = (r, values, i) => {
      const keys = new Set([...SCOPE_KEYS, ...R.types[r.type].fields.map(f => f.key)]);
      for (const [k, v] of Object.entries(values || {})) {
        if (!keys.has(k) || k === "scope2" && !R.types[r.type].two) fail("A " + r.type + " rule has no setting " + k + ".");
        if (k !== "priority") r[k] = k === "scope" || k === "scope2" ? normalizeScope(v) : v;
        else if (Number.isInteger(v) && v >= 1) R.placeRule(set.list, r, v);
        else fail("changes[" + i + "].set.priority is a whole number from 1 (the highest).");
      }
    };
    const done = [], placed = new Map(), scoped = new Map();
    // Each action's own fields; a missing one is refused by name before anything changes.
    const NEEDS = {update: ["rule_id"], remove: ["rule_id"], add: ["type"], set_net_class: ["name", "nets"], remove_net_class: ["name"],
      set_diff_pair: ["name", "positive", "negative"], remove_diff_pair: ["name"]};
    a.changes.forEach((c, i) => {
      const missing = (NEEDS[c.action] || []).filter(k => c[k] == null);
      if (missing.length) fail("changes[" + i + "] (" + c.action + ") needs " + missing.join(" and ") + ".");
    });
    for (const [i, c] of a.changes.entries()) {
      if (c.action === "update") {
        const r = find(c.rule_id);
        assign(r, c.set, i); done.push("Updated " + r.name);
        if (c.set?.priority != null) placed.set(r.id, r);
        if (c.set?.scope != null || c.set?.scope2 != null) scoped.set(r.id, i);
      }
      else if (c.action === "remove") { const r = find(c.rule_id); set.list.splice(set.list.indexOf(r), 1); done.push("Removed " + r.name); }
      else if (c.action === "add") {
        const t = R.types[c.type] || fail("Unknown rule type " + c.type + ".");
        let n = 1; while (set.list.some(r => r.id === c.type + "-" + n)) n++;
        const r = R.placeRule(set.list, R.make(c.type, c.name || t.altium + (set.list.some(x => x.name === t.altium) ? "_" + n : ""), {id: c.type + "-" + n}));
        assign(r, c.set, i); done.push("Added " + r.name);
        placed.set(r.id, r); scoped.set(r.id, i);
      } else if (c.action === "set_net_class") { set.netClasses = {...(set.netClasses || {}), [c.name]: [...c.nets]}; done.push("Net class " + c.name); }
      else if (c.action === "remove_net_class") {
        if (!set.netClasses?.[c.name]) fail("No net class is named " + c.name + ".");
        delete set.netClasses[c.name]; done.push("Removed net class " + c.name);
      } else if (c.action === "set_diff_pair") {
        set.diffPairs = (set.diffPairs || []).filter(x => x.name !== c.name);
        set.diffPairs.push({name: c.name, positive: c.positive, negative: c.negative}); done.push("Differential pair " + c.name);
      } else if (c.action === "remove_diff_pair") {
        const before = (set.diffPairs || []).length;
        set.diffPairs = (set.diffPairs || []).filter(x => x.name !== c.name);
        if (set.diffPairs.length === before) fail("No differential pair is named " + c.name + ".");
        done.push("Removed differential pair " + c.name);
      } else fail("Unknown rule change " + c.action + ".");
    }
    const next = R.validate(R.normalize(JSON.parse(JSON.stringify(set))));
    // The DRC's compiler reads each added or rescoped rule, enabled, as run_drc will.
    const probe = {...next, ruleSets: undefined, list: next.list.filter(r => scoped.has(r.id)).map(r => ({...r, enabled: true, set: undefined}))};
    const compiled = R.kit.compile(probe, {doc, project: p});
    for (const d of compiled.diagnostics) {
      fail((scoped.has(d.ruleId) ? "changes[" + scoped.get(d.ruleId) + "].set." : "A changed rule's ") + (d.side || "scope") + " does not compile: " + d.message +
        (/“where”/.test(d.message) ? " A relation (such as in component U1) is followed by and, not where: pad in component U1 and width < 0.3 mm." : ""));
    }
    // The compiler reads an undeclared field as a parameter; one that no object carries is a misspelling and matches nothing.
    const F = need("WaffleQueryFields", "packages/query/query-fields.js"), carried = new Set(doc.items.flatMap(i => Object.keys(i.parameters || {})).map(k => k.toLowerCase()));
    for (const r of Object.values(compiled.byType).flat()) for (const [side, plan] of [["scope", r.scopePlan], ["scope2", r.scope2Plan]]) {
      for (const c of plan?.comparisons || []) {
        if (c.fieldType !== "undeclared" || carried.has(c.sourceKey.toLowerCase())) continue;
        const known = F.complete(p, {kind: plan.kind, definitions: p.library}).map(f => f.id);
        if (!known.some(k => k.toLowerCase() === c.sourceKey.toLowerCase()))
          fail("changes[" + scoped.get(r.id) + "].set." + side + " reads " + c.sourceKey + ", a field no " + plan.kind + " has: the scope would match nothing.");
      }
    }
    R.store(doc, p, set);
    touched();
    // Where each added or moved rule that stays landed: rules are tried in priority order and the first whose scope matches decides.
    const priorities = [...placed.keys()].map(id => next.list.find(x => x.id === id)).filter(Boolean).map(r => {
      const {before, winner} = R.precedence(next, r);
      return {rule: r.name, type: r.type, priority: r.priority, decides_own_scope: winner?.name ?? null, tried_before: before.map(x => x.name)};
    });
    return {document_id: doc.id, target, rules: next.list.length, changes: done, priorities};
  }

  // ---------------------------------------------------------------- fabrication
  function dateOf(s) {
    if (s == null) return new Date();
    const d = new Date(s);
    if (!Number.isFinite(d.getTime())) fail("Use an ISO 8601 date such as 2026-01-31T12:00:00Z.");
    return d;
  }
  // ---------------------------------------------------------------- panelization
  // panel.js: create or update a panel document; plan (default) works on a scratch copy.
  // generate leaves the panel's fabrication plan in S.fab for fab_file.
  function panelOptions(a) {
    const o = {};
    for (const k of ["rows", "cols", "spacing", "rotation", "separation", "cells", "cuts"]) if (a[k] !== undefined) o[k] = a[k];
    if (a.fab_profile !== undefined) o.fabProfile = a.fab_profile;
    if (a.rails !== undefined) o.rails = a.rails;
    const tabs = {}; for (const [k, v] of [["tab_width", "width"], ["tabs_per_edge", "perEdge"], ["hole", "hole"], ["pitch", "pitch"], ["hole_offset", "offset"]]) if (a[k] !== undefined) tabs[v] = a[k];
    if (Object.keys(tabs).length) o.tabs = tabs;
    if (a.fiducials !== undefined) o.fiducials = {enabled: a.fiducials};
    if (a.tooling !== undefined) o.tooling = {enabled: a.tooling};
    if (a.text !== undefined || a.revision !== undefined) o.text = {...(a.text !== undefined ? {enabled: a.text} : {}), ...(a.revision !== undefined ? {revision: a.revision} : {})};
    return o;
  }
  function panelize(a) {
    const PN = need("WafflePanel", "packages/panelize/panel.js"), apply = a.mode === "proposal" || a.mode === "write", p = apply ? mutable() : scratch();
    const opts = panelOptions(a), date = dateOf(a.date);
    if (a.cuts || a.cells) {
      const cur = a.panel_id != null ? PN.normalize(PN.panelOf(p, a.panel_id).panel) : PN.DEFAULTS, size = {rows: opts.rows ?? cur.rows, cols: opts.cols ?? cur.cols};
      PN.validate({board: "", ...size, cuts: a.cuts}); PN.requireCells({...size, cells: a.cells});
    }
    let doc;
    if (a.panel_id != null) {
      doc = PN.panelOf(p, a.panel_id);
      const old = PN.normalize(doc.panel), next = {...old, ...opts};
      for (const k of ["rails", "tabs", "fiducials", "tooling", "text"]) if (opts[k]) next[k] = {...old[k], ...opts[k]};
      if (a.document_id != null) next.board = board(p, a.document_id).id;
      doc.panel = PN.normalize(next);
      if (a.name) doc.name = a.name;
    } else {
      doc = PN.create(p, {...opts, board: board(p, a.document_id).id, name: a.name});
      if (opts.text) doc.panel = PN.normalize({...doc.panel, text: {...PN.DEFAULTS.text, ...opts.text}});
      p.documents.push(doc);
    }
    if (apply) touched();
    const G = PN.layout(p, doc, null, {date}), r = PN.check(p, doc, {date, fabProfile: a.fab_profile});
    let files = null, description = null;
    if (a.generate) {
      const model = PN.analyse(p, doc, {date}), plan = WaffleFabOutputs.plan(model, {date});
      S.fab = {model, plan, files: plan.files};
      files = plan.files.map(f => ({name: f.name, kind: f.kind, title: f.title}));
      const base = WaffleFabOutputs.baseName(doc.name);
      description = {name: base + "-Panel.txt", text: PN.describe(model.panel, doc.name)};
    }
    return {panel_id: doc.id, name: doc.name, boards: G.instances.length, board_names: [...new Set(G.instances.map(i => i.board.name))], size: [round(G.W), round(G.H)],
      separation: G.params.separation, tabs: G.tabs.length, mouse_bites: G.bites.length, vscore_lines: G.vlines.length, fiducials: G.fiducials.length, tooling_holes: G.tooling.length,
      instances: G.instances.map(i => ({index: i.index, board: i.board.name, row: i.row + 1, col: i.col + 1, rotation: i.rotation, ...(i.mirror && {mirror: true}), center: point([(i.box[0] + i.box[2]) / 2, G.H - (i.box[1] + i.box[3]) / 2])})),
      panel: doc.panel, check: r.items, fab_profile: r.profile, description, approximate: true, note: r.note, files, date: date.toISOString(), mode: apply ? a.mode : "plan"};
  }
  function fabFile(a) {
    const f = S.fab?.files[a.index] || fail("Plan the fabrication outputs first.");
    const r = S.fab.drills?.get(f) || WaffleFabOutputs.generate(S.fab.model, S.fab.plan, f), t = text(r.content);
    return [{name: f.name, kind: f.kind, binary: t.binary}, t.body];
  }

  // ---------------------------------------------------------------- output job sets
  // List saved output job sets and run one in the disposable translation worker.
  function outputJobs(a={}) {
    const J = need("WaffleOutputJobs", "shell/project-io-staging/output-jobs.js"), p = project();
    const brief = s => ({name: s.name, description: s.description || "", folder: s.folder, zip: s.zip,
      outputs: s.outputs.map(o => ({id: o.id, kind: o.kind, enabled: o.enabled, label: o.label || J.KINDS[o.kind]?.label || o.kind, options: o.options}))});
    return {job_sets: J.list(p).map(s => brief(J.normalise(s))), presets: J.presets(a).map(brief), legacy_presets: (J.presets({legacy: true}) || []).filter(s => s.legacy).map(brief),
      kinds: Object.fromEntries(J.ORDER.filter(k=>k!=="odb"||a.odbEnabled!==false).map(k => [k, {label: J.KINDS[k].label, folder: J.KINDS[k].folder, options: J.KINDS[k].fields.map(f => f[0])}]))};
  }
  function translatedJob(a, body) {
    const J = need("WaffleOutputJobs", "shell/project-io-staging/output-jobs.js"), p = JSON.parse(body);
    let ref = a.definition ?? a.job ?? fail("Name a job set (job) or pass a definition.");
    if (a.board != null || a.panel != null) ref = J.resolve(p, ref, a);
    if (a.board != null) ref.board = boardId(p, a);
    if (a.panel != null) ref.panel = documentFor(p, a.panel, "panel", "panel").id;
    const session = WaffleTranslators.exportSession();
    const r = J.run(p, ref, {date: dateOf(a.date), revision: a.revision, reportHashes: false, provenance:a.provenance,
      odbEnabled:a.odbEnabled!==false, translate: (id, model, options) => session(id, model, {...options, referencePage: a.referencePage})});
    const files = r.files.map(({name, data}) => data instanceof Uint8Array ? {name, bytes: data} : {name, text: data});
    return translatedSet(files, {report: r.report});
  }

  // ---------------------------------------------------------------- variants
  // a.variant: id or name of an assembly variant; null or "" for the base design; omitted for the
  // project's active variant. Returns the resolved copy the outputs read.
  function variantOf(p, a) {
    try { return Waffle.variants.forOutput(p, a.variant); } catch (e) { fail(e.message); }
  }
  const variantName = p => p.variantApplied?.name ?? Waffle.variants.current(p)?.name ?? null;

  // ---------------------------------------------------------------- BOM
  function bom(a) {
    const B = need("WaffleBOM", "packages/bom/bom.js"), base = project();
    const settings = B.viewSettings(base, {view: a.view, variant: a.variant});
    const p = variantOf(base, settings);
    const collected = B.collect(p, {source: a.source ?? settings.source, board: boardId(p, a)});
    if (a.columns) settings.columns = a.columns;
    if (a.group_by) settings.groupBy = a.group_by;
    if (a.sort) settings.sort = {key: a.sort.key, dir: a.sort.descending ? -1 : 1};
    if (a.title_block !== undefined) settings.titleBlock = a.title_block;
    if (a.min_run) settings.minRun = a.min_run;
    if (a.date) settings.now = dateOf(a.date).toISOString();
    const known = new Set(B.columns(collected).map(c => c.key));
    for (const k of [...(a.columns || []), ...(a.group_by || []), ...(a.sort ? [a.sort.key] : [])])
      if (!known.has(k)) fail("Unknown BOM column " + k + ". Available: " + [...known].join(", ") + ".");
    const r = B.report(p, settings, collected), format = a.format || "csv";
    const head = {name: B.fileName(p.name, format), format, view: settings.name || null, variant: variantName(p), source: r.source, line_count: r.lineCount, total_parts: r.totalParts,
      excluded: r.excluded, columns: r.columns.map(c => c.key), available_columns: [...known]};
    if (a.preview) head.preview = r.rows.slice(0, a.preview);
    if (format === "xlsx") return [{...head, parts: true}, JSON.stringify(B.xlsxFiles(r).map(f => ({name: f.name, data: typeof f.data === "string" ? f.data : latin1(f.data), binary: typeof f.data !== "string"})))];
    return [head, format === "html" ? B.html(r) : B.csv(r)];
  }

  // ---------------------------------------------------------------- annotation
  function bomOptimise(a) {
    const B = need("WaffleBOM", "packages/bom/bom.js"); need("WaffleBOMOptimiser", "packages/bom/bom-optimiser.js");
    const apply = a.mode === "proposal" || a.mode === "write", p = apply ? mutable() : project();
    const r = B.optimise(p, {source: a.source, board: boardId(p, a), checks: a.checks !== false});
    let applied = null;
    if (apply) {
      const ids = a.proposals || r.proposals.filter(x => x.selected).map(x => x.id);
      const unknown = ids.find(id => !r.proposals.some(x => x.id === id));
      if (unknown) fail("Unknown proposal " + unknown + ". Run optimise_bom with mode plan to list them.");
      applied = B.applyOptimisation(p, r, ids);
      if (applied.changed) touched();
    }
    return {...WaffleBOMOptimiser.summarise(r, {limit: a.limit ?? 50}), applied};
  }
  function annotate(a) {
    const AN = need("WaffleAnnotate", "packages/annotate/annotate.js"), p = a.apply ? mutable() : project();
    const options = {order: a.order, action: a.action, matching: a.matching, location: a.location};
    for (const k of Object.keys(options)) if (options[k] === undefined) delete options[k];
    const plan = AN.plan(p, options), boards = a.boards === undefined ? "*" : a.boards;
    const rows = plan.changes.map(c => ({id: c.id, sheet: c.sheet, current: c.current, proposed: c.proposed, ...(c.display && c.display !== c.proposed ? {display: c.display, unit: c.unit} : {})}));
    const job = a.apply && plan.changes.length ? AN.prepare(p, plan, {boards}) : null;
    const back = job ? {rows: job.board, issues: job.issues} :
      boards ? AN.backAnnotation(p, plan.changes, boards) : {rows: [], issues: []};
    if (job) { job.execute(); touched(); }
    const boardRows = back.rows, issues = [...plan.issues, ...back.issues];
    return {schematic_changes: rows.length, board_changes: boardRows.length, issues,
      board: boardRows.slice(0, 200).map(r => ({board: r.board, id: r.targetId, before: r.before, after: r.after})), ...page(rows, a)};
  }

  // ---------------------------------------------------------------- layer stack
  function stackupGet(a) {
    const ST = need("WaffleStackup", "packages/pcb-stackup/stackup.js"), p = project(), doc = board(p, a.document_id), defs = defsOf(p);
    const stack = ST.get(doc, defs), flex = need("WaffleCommandsHeadless", "shell/commands-keymap/commands-headless.js").run(p, "flex_setup", {document_id: doc.id});
    // As stackup_propose takes them back: a copper layer is its main layer, named by its key.
    const substackLayer = l => l.key ? {type: l.type, key: l.key} : l;
    let thickness = null;
    try { thickness = ST.thickness(doc, defs); } catch { /* derived stacks may not report one */ }
    return {...flex, stored: !!ST.stored(doc), derived: !!stack.derived, ...(ST.unreadable(doc) && {unreadable: ST.unreadable(doc)}), thickness: round(thickness),
      copper_layers: ST.copperLayers(doc, defs), layers: stack.layers, substacks: flex.substacks.map((s, i) => ({...s, layers: stack.substacks[i].layers.map(substackLayer)})), drill_pairs: stack.drillPairs || [],
      problems: ST.problems(stack.layers), presets: ST.PRESETS.map(x => ({id: x.id, label: x.label}))};
  }
  // impedance_plan (docs/design/impedance-directives.md §10): can this stack-up reach an impedance spec, layer
  // by layer and per substack? Read-only. app/packages/impedance/impedance-plan.js is the engine; the spec comes from `spec`
  // (the text grammar "90 diff ±10%", or {target, kind, structure, tolerance, window, layers, overrides, zones}),
  // `profile` (a stack-up impedance profile), or a signal's or tag's impedance (project.signals).
  function impedanceSpec(v) {
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    const m = /^\s*(\d+(?:\.\d+)?)\s*(?:Ω|ohms?)?\s*(se|single|diff|d)?\s*(cpw)?\s*(?:(?:±|\+\/-)\s*(\d+(?:\.\d+)?)\s*%)?\s*(?:;.*)?$/i.exec(String(v ?? ""));
    if (!m) fail("Read the impedance spec as: number [ohm] [se|diff] [cpw] [±N%], for example \"90 diff ±10%\".");
    return {target: Number(m[1]), kind: /^d/i.test(m[2] || "") ? "diff" : "se", structure: m[3] ? "cpw" : "auto", tolerance: m[4] == null ? 10 : Number(m[4])};
  }
  function impedancePlan(a) {
    const IP = need("WaffleImpedancePlan", "packages/impedance/impedance-plan.js");
    const p = project(), store = p.signals && typeof p.signals === "object" ? p.signals : {};
    let spec = null, source = null;
    if (a.spec != null) { spec = IP.parseSpec(a.spec); source = {spec: a.spec}; }
    else if (a.signal != null) {
      const sig = (store.signals || []).find(x => x.name === a.signal || x.id === a.signal);
      if (!sig) fail("No signal named " + a.signal + ".");
      const tag = (store.tags || []).find(t => t.impedance && (sig.tags || []).includes(t.name));
      const raw = sig.impedance || tag?.impedance;
      if (!raw) fail("Signal " + sig.name + " has no impedance spec (on itself or a tag). Pass spec.");
      spec = {kind: sig.kind === "diff" ? "diff" : "se", ...IP.parseSpec(raw)}; source = {signal: sig.name, from: sig.impedance ? "signal" : "tag " + tag.name};
    } else if (a.tag != null) {
      const tag = (store.tags || []).find(t => t.name === a.tag);
      if (!tag?.impedance) fail("Tag " + a.tag + " has no impedance spec.");
      spec = IP.parseSpec(tag.impedance); source = {tag: tag.name};
    }
    const out = IP.headless({...a, spec}, {project, board, defsOf});
    // Every row names its layer, solved width, Z and reason (null when reachable); the top-level
    // suggestions start with the reachable layers (use_layer), then each unreachable row's ranked fixes.
    for (const r of out.layers) Object.assign(r, {layer: r.key, width: r.width ?? null, z: r.z ?? null, reason: r.reason ?? null});
    const ok = out.layers.filter(r => r.reachable).sort((x, y) => Math.abs(x.width - 0.2) - Math.abs(y.width - 0.2));
    const suggestions = ok.slice(0, 3).map(r => ({action: "use_layer", layer: r.key, substack: r.stack, width: r.width, gap: r.gap ?? null,
      text: "Route on " + r.name + " at " + r.width + " mm" + (r.gap ? " with a " + r.gap + " mm gap" : "") + "."}));
    for (const r of out.layers) for (const s of r.suggestions || []) suggestions.push({action: s.kind, layer: r.key, substack: r.stack, ...s});
    return {...out, ...(source ? {source} : {}), suggestions: suggestions.slice(0, 12)};
  }
  // Given layers with the fields they leave out, taken from the layer they were: for copper the one named by its key or
  // source, else the next one of the same type and name. A layer of another material keeps nothing of the old one.
  function keepOmitted(ST, given, old) {
    const left = new Set(old);
    return given.map(l => {
      if (["Solder Mask", "Overlay"].includes(l.type) && l.color && !/^#[0-9a-f]{6}$/i.test(l.color)) fail(l.type + " color " + JSON.stringify(l.color) + " is not read. Give it as #rrggbb.");
      const was = [...left].find(o => ST.isCopper(l) ? ST.isCopper(o) && o.key === (l.source ?? l.key) : o.type === l.type && o.name === l.name);
      if (!was || l.material != null && l.material !== was.material) return l;
      left.delete(was);
      return {...was, ...l};
    });
  }
  function stackupChange(a) {
    const ST = need("WaffleStackup", "packages/pcb-stackup/stackup.js"), p = a.plan_only ? scratch() : mutable();
    const doc = board(p, a.document_id), defs = defsOf(p), old = ST.copperLayers(doc, defs);
    let layers;
    if (a.preset != null && a.layers) fail("Pass preset or layers, not both.");
    if (a.preset != null) {
      layers = JSON.parse(JSON.stringify(ST.preset(a.preset).layers));
      const cu = layers.filter(ST.isCopper);
      cu.forEach((l, i) => { const key = ST.keyAt(i, cu.length), was = i === 0 ? "Top" : i === cu.length - 1 ? "Bottom" : key; if (old.includes(was)) l.source = was; });
    } else {
      const now = ST.get(doc, defs).layers;
      layers = JSON.parse(JSON.stringify(a.layers ? keepOmitted(ST, a.layers, now) : now));
      for (const l of layers) if (ST.isCopper(l) && l.source == null && old.includes(l.key)) l.source = l.key;
    }
    const planned = extras => { const r = ST.plan(doc, defs, layers, {moves: a.moves, drillPairs: a.drill_pairs, project: p, extras}); return r.ok ? r : fail(r.problems.join(" ")); };
    let result = planned();
    // The marks and substacks go on top of what the board's own regions, bends and profiles become on the new layers.
    if (a.flex != null || a.substacks) result = planned(flexStacks(ST, result.stackup, a));
    const stacks = ST.substacks(result.stackup).map(s => ({id: s.id, name: s.name, flex: s.flex, copper: s.layers.filter(ST.isCopper).map(l => l.key)}));
    const copper = result.stackup.layers.filter(ST.isCopper).map(l => l.key);
    for (const {from, to} of a.drill_pairs || []) if (from === to || !copper.includes(from) || !copper.includes(to))
      fail("A drill pair needs two copper layers of the new stack (" + copper.join(", ") + "), not " + from + " to " + to + ".");
    const renumbered = [...result.map].filter(([x, y]) => x !== y).map(([from, to]) => ({from, to}));
    if (a.plan_only) return {ok: true, renumbered, layers: result.stackup.layers.length, copper_layers: result.stackup.layers.filter(ST.isCopper).length, stacks};
    const moved = ST.apply(doc, defs, result);
    touched();
    return {ok: true, renumbered, moved_objects: moved, copper_layers: ST.copperLayers(doc, defsOf(p)), thickness: round(ST.thickness(doc, defsOf(p))), stacks};
  }
  // The stack with stackup_propose's flex mark and substack changes, for WaffleStackup.plan to check.
  function flexStacks(ST, before, a) {
    const stack = JSON.parse(JSON.stringify(before)), copper = stack.layers.filter(ST.isCopper);
    if (a.flex != null) stack.main = {...stack.main, flex: a.flex};
    stack.substacks ||= [];
    (a.substacks || []).forEach((s, i) => {
      const at = "substacks[" + i + "]", n = stack.substacks.findIndex(x => s.id != null && x.id === s.id), old = stack.substacks[n];
      if (s.id === "main") fail(at + ".id main is the main stack: change it with flex and layers.");
      if (s.remove) {
        if (!old) fail(at + ".id " + JSON.stringify(s.id ?? null) + " is no substack of this board. It has " + (stack.substacks.map(x => x.id).join(", ") || "none") + "; stackup_get lists them.");
        const used = [...(stack.regions || []).filter(r => r.stack === s.id).map(r => "board region " + r.id), ...(stack.impedanceProfiles || []).filter(r => r.stack === s.id).map(r => "impedance profile " + r.name)];
        if (used.length) fail(at + ": substack " + s.id + " is used by " + used.join(", ") + ". Give " + (used.length === 1 ? "it" : "them") + " another substack first (flex_setup edit_region for a region).");
        stack.substacks.splice(n, 1);
        return;
      }
      if (s.layers && s.flex_copper) fail(at + " takes layers or flex_copper, not both.");
      if (!old && !s.layers && !s.flex_copper) fail(at + (s.id != null ? ".id " + JSON.stringify(s.id) + " is no substack of this board; a new one" : "") + " needs layers, or flex_copper for the ready-made flex build-up.");
      const shared = (key, where) => copper.find(c => c.key === key) || fail(where + (key == null ? " needs the key of the main copper layer it shares" : " " + JSON.stringify(key) + " is no copper layer of the main stack") + ": " + copper.map(c => c.key).join(", ") + ".");
      s.flex_copper?.forEach((key, k) => shared(key, at + ".flex_copper[" + k + "]"));
      const layers = s.flex_copper ? ST.flexLayers(s.flex_copper, copper) : s.layers ? keepOmitted(ST, s.layers, old?.layers.filter(l => !ST.isCopper(l)) || []).map((l, k) => {
        if (!ST.isCopper(l)) return l;
        const main = shared(l.key, at + ".layers[" + k + "].key");
        const other = ["type", "name", "material", "thickness"].filter(f => l[f] != null && l[f] !== main[f]);
        if (other.length) fail(at + ".layers[" + k + "]: copper layer " + l.key + " takes its " + other.join(", ") + " from the main stack. Leave that out here, or change it in the main stack's layers.");
        return main;
      }) : old.layers;
      const next = {...old, ...(s.id != null && {id: s.id}), ...(s.name && {name: s.name}), flex: s.flex ?? (s.flex_copper ? true : !!old?.flex), layers};
      if (old) stack.substacks[n] = next; else stack.substacks.push(next);
    });
    return stack;
  }

  // ---------------------------------------------------------------- lengths
  // The length engine (WaffleLength.netLengths, through WaffleRules.netLengths): the numbers Length DRC and
  // the Length Manager show. match: the xSignal path through series parts, as matched-length DRC measures.
  function lengths(p, doc, a, match) {
    return WaffleRules.netLengths(doc, defsOf(p), {viaHeights: a.via_heights !== false, match, project: p});
  }
  function netLengths(a) {
    const p = project(), doc = board(p, a.document_id), m = lengths(p, doc, a);
    const only = a.nets ? new Set(a.nets) : null;
    const rows = [...m.values()].filter(e => !only || only.has(e.net))
      .sort((x, y) => natural(x.net, y.net))
      .map(e => ({net: e.net, length: round(e.length), track_length: round(e.trackLength), via_length: round(e.viaLength), tracks: e.tracks, vias: e.vias}));
    return {document_id: doc.id, units: "mm", via_heights: a.via_heights !== false, ...page(rows, a)};
  }
  function matchedLengths(a) {
    const p = project(), doc = board(p, a.document_id), m = lengths(p, doc, a, true);
    const len = n => m.get(n)?.length || 0;
    const groups = WaffleRules.matchedGroups(doc, {project: p}).map(g => {
      const longest = Math.max(0, ...g.nets.map(len));
      const nets = g.nets.map(n => ({net: n, length: round(len(n)), delta: round(longest - len(n)), ok: longest - len(n) <= g.tolerance + 1e-9}));
      const pairs = g.withinPair ? g.pairs.map(x => { const skew = Math.abs(len(x.positive) - len(x.negative));
        return {name: x.name, positive: x.positive, negative: x.negative, skew: round(skew), ok: skew <= g.pairTolerance + 1e-9}; }) : [];
      return {rule: g.ruleName, rule_id: g.ruleId, tolerance: g.tolerance, longest: round(longest), ok: nets.every(x => x.ok) && pairs.every(x => x.ok),
        failing: nets.filter(x => !x.ok).length + pairs.filter(x => !x.ok).length, nets, pairs};
    });
    return {document_id: doc.id, units: "mm", groups: groups.length, failing_groups: groups.filter(g => !g.ok).length,
      examined: Waffle.examined([doc], groups.map(g => g.rule_id ?? g.rule), groups.reduce((n, g) => n + g.nets.length, 0)), ...page(groups, a)};
  }

  // ---------------------------------------------------------------- pours
  // The Pours panel's actions (pour-manager.js): settings first (one pour or several), then the
  // action. repour (default) repours all pours, or the given ones and the pours after them on their
  // layers; repour_stale the stale, unpoured and failed ones; shelve / restore (the given pours, else
  // every pour; a restored pour repours); move_up / move_down the pour order; list changes nothing.
  // Every action returns the panel's rows (state, islands, dead islands, area, refill).
  const POUR_SETTINGS = {name: "name", net: "net", layer: "layer", connect_style: "connectStyle", clearance: "clearance", min_prim_length: "minWidth",
    fill: "fill", remove_dead_copper: "removeIslands", island_area: "islandArea", neck_width: "neckWidth", arc_approximation: "arcApproximation",
    locked: "locked", shelved: "enabled"};
  function pour(a) {
    const PP = need("WafflePolygonPour", "packages/pcb-pours/polygon-pour.js"), M = need("WafflePourManager", "packages/pcb-pours/pour-manager.js"), p = mutable(), doc = board(p, a.document_id), defs = defsOf(p);
    const polygons = doc.items.filter(i => i.kind === "polygon"), action = a.action || "repour";
    if (a.polygon_ids) for (const id of a.polygon_ids) if (!polygons.some(x => x.id === id)) fail("No polygon has the ID " + id + ".");
    const ids = a.polygon_ids || null;
    const summary = () => M.rows(doc, defs, {project: p}).map(r => ({id: r.id, name: r.name, net: r.net, layer: r.layer, pour_order: r.priority, state: r.state === "poured" ? "current" : r.state,
      ...(r.reason ? {reason: r.reason} : {}), ...(r.warning ? {warning: r.warning} : {}), fill: r.fill, connect_style: r.connectStyle, clearance: r.clearance, remove_dead_copper: r.removeIslands, island_area: r.islandArea,
      neck_width: r.neckWidth || null, arc_approximation: r.arcApproximation, min_prim_length: r.minWidth, locked: r.locked, shelved: !r.enabled && !r.cutout,
      islands: r.islands, dead_islands: r.dead, area: round(r.area, 4)}));
    let changed = 0;
    if (a.settings && Object.keys(a.settings).length) {
      if (!ids) fail("Name the pours to change (polygon_ids).");
      for (const [k, v] of Object.entries(a.settings)) {
        const key = POUR_SETTINGS[k] || fail("Unknown pour setting " + k + ". Settings: " + Object.keys(POUR_SETTINGS).join(", ") + ".");
        for (const id of ids) { M.setField(doc, id, key, key === "enabled" ? !v : v, undefined, defs); changed++; }
      }
      touched();
    }
    if (action === "list") return {document_id: doc.id, polygons: polygons.length, pours: summary()};
    if (action === "move_up" || action === "move_down") {
      if (!ids) fail("Name the pours to move (polygon_ids).");
      if (M.move(doc, ids, action === "move_up" ? -1 : 1)) changed++;
      if (changed) touched();
      return {document_id: doc.id, polygons: polygons.length, changed, pours: summary()};
    }
    let only = ids;
    if (action === "shelve" || action === "restore") {
      const done = M.shelve(doc, ids, action === "shelve");
      changed += done.length;
      if (action === "shelve" || !done.length) { if (changed) touched(); return {document_id: doc.id, polygons: polygons.length, changed, [action === "shelve" ? "shelved" : "restored"]: done, pours: summary()}; }
      only = done;
    } else if (action === "repour_stale") {
      const f = PP.failures(doc), st = new Set(PP.stale(doc, defs, {project: p}));
      only = polygons.filter(x => !x.cutout && !x.shelved && (st.has(x.id) || f[x.id])).map(x => x.id);
      if (!only.length) return {document_id: doc.id, polygons: polygons.length, regions: WaffleCopper.regions(doc).length, poured: [], pours: summary(), up_to_date: true};
    } else if (action !== "repour") fail("Unknown pour action " + action + ".");
    // Given IDs: those pours and the poured pours after them on their layers (Repour Selected).
    const r = only ? PP.repourOne(doc, defs, only, {project:p}) : PP.apply(doc, defs, {project:p});
    touched();
    const per = Object.entries(r.stats.polygons || {}).map(([id, s]) => ({id, regions: r.regions.filter(x => x.polygon === id).length, ...Object.fromEntries(Object.entries(s).filter(([, v]) => typeof v === "number").map(([k, v]) => [k, round(v, 1)])),
      ...(s.failed ? {failed: s.failed} : {}), ...(s.warning ? {warning: s.warning} : {})}));
    return {document_id: doc.id, polygons: polygons.length, regions: r.regions.length, dropped_imported: r.droppedImported || 0, ms: Math.round(r.stats.ms), poured: per,
      ...(r.repoured ? {repoured: r.repoured} : {}), ...(action === "restore" ? {restored: only} : {}), ...PP.unfilled(r), pours: summary()};
  }

  // ---------------------------------------------------------------- multichannel
  // Copy Room Formats: a reference room's placement and routing onto the other channel
  // rooms. plan runs on a scratch copy, so sync (adding channel footprints and rooms first)
  // can be previewed too.
  function replicateLayout(a) {
    const M = need("WaffleMultichannel", "packages/schematic-authoring/multichannel.js"); need("WaffleRooms", "packages/pcb-editing/rooms.js");
    if (a.routing !== false) need("WaffleConnectivity", "packages/connectivity/connectivity.js");
    const apply = a.mode === "proposal" || a.mode === "write", p = apply ? mutable() : scratch();
    const doc = board(p, a.document_id), defs = defsOf(p);
    let sync = null;
    if (a.sync) {
      const s = M.syncPlan(p, doc.id, defs);
      M.applySync(p, s);
      sync = {added: s.add.length, updated: s.update.length, rooms: s.rooms.length, issues: s.issues.slice(0, 50)};
    }
    const plan = M.replicatePlan(p, doc.id, defs, {reference: a.reference, targets: a.targets, routing: a.routing, replaceRouting: a.replace_routing,
      skipLocked: a.skip_locked, copyShape: a.copy_shape, transforms: a.transforms});
    if (apply) {
      M.applyReplicate(p, plan, defs);
      // The copies were filled around the teardrops as they stood before the parts moved.
      const polygons = plan.add.filter(i => i.kind === "polygon").map(i => i.id);
      const follow = finished().followed.get("board") || [];
      if (follow.some(r => r.doc === doc && r.teardrops.length) && polygons.length) plan.pours = WaffleRooms.repour(doc, defs, polygons);
      touched();
    } else if (sync) touched();
    return {document_id: doc.id, reference: plan.referenceName, summary: M.replicateSummary(plan), totals: plan.totals, ...(plan.pours && {pours: WafflePolygonPour.pourReport(plan.pours)}), issues: M.replicateIssues(plan), sync,
      reference_not_copied: {total: plan.foreign.length, examples: plan.foreign.slice(0, 20)}, reference_untouched: {leaving_room: plan.leaves.length, examples: plan.leaves.slice(0, 20)},
      rooms: plan.rooms.map(r => ({room: r.name, rotation: r.rotation, mirror: r.mirror, turn: r.turn, ambiguous: r.ambiguous, placed: r.placed, tracks: r.tracks, vias: r.vias, polygons: r.polygons, replaced: r.removed,
        unmatched: r.unmatched, locked: r.locked, different_footprint: r.footprints, not_in_reference: r.extra, unmapped_nets: r.unmappedNets,
        net_conflicts: r.conflicts, skipped_collisions: {total: r.collisions.length, examples: r.collisions.slice(0, 20)}, skipped: r.skipped,
        untouched: {other_channels: r.foreign.length, joined_outside: r.leaving.length, crossing: r.crossing.length, examples: [...r.foreign, ...r.leaving, ...r.crossing].slice(0, 20)}}))};
  }

  function extractLayoutBlock(a, body) {
    const LT = need("WaffleLayoutTransplant", "packages/pcb-placement/layout-transplant.js");
    const p = body && body.trim() ? Waffle.validate(JSON.parse(body)) : project();
    const opts = {...a};
    if (typeof a.query === "string" && a.query.trim()) {
      const Q = need("WaffleQuery", "packages/query/query.js");
      opts.hasQuery = true;
      const pcbDoc = board(p, a.document_id);
      let pcbIds = [];
      try {
        const hit = Q.targets(p, pcbDoc, a.query, {named: true, picked: false});
        pcbIds = hit.ids || [];
      } catch (err) {
        if (!/matched nothing|no objects/i.test(String(err?.message || err))) throw err;
      }
      if (pcbIds.length) {
        opts.queryMatches = pcbIds;
      } else {
        // Allow schematic-scoped queries (e.g. "part where sheet = Power") to resolve linked PCB parts.
        const schIds = [];
        for (const d of p.documents || []) {
          if (d.kind !== "schematic") continue;
          try {
            const sh = Q.targets(p, d, a.query, {named: true, picked: false});
            if (sh.ids.length) schIds.push(...sh.ids);
          } catch {}
        }
        opts.queryMatches = schIds;
      }
    }
    const block = LT.extract(p, opts);
    const head = LT.summarizeBlock(block);
    if (a.save_to_project_blocks) {
      // plan saves into a copy of the block list; proposal and write save into the working project.
      const apply = a.mode !== "plan";
      head.saved_block = LT.saveToProject(apply ? mutable() : {...p, layoutBlocks: [...(p.layoutBlocks || [])]}, block, !!a.replace);
      if (apply) touched();
    }
    return [head, JSON.stringify(block)];
  }

  function transplantLayoutBlock(a, body) {
    const LT = need("WaffleLayoutTransplant", "packages/pcb-placement/layout-transplant.js");
    const apply = a.mode === "proposal" || a.mode === "write";
    const working = apply ? mutable() : scratch();
    let block;
    if (a.saved_block != null) {
      const found = WaffleBlocks.find(working, String(a.saved_block));
      if (!found) fail("No saved layout block named " + a.saved_block + " in project.layoutBlocks.");
      block = found;
    } else {
      block = JSON.parse(body || "null");
    }
    // The host has put in the 3D models that it could read (layout_transplant.py): the rest is named, not referred to.
    const {source, left} = WaffleBodyModels.arriving(LT.validateBlock(block), working), result = LT.transplant(working, source, a);
    if (left) {
      result.warnings.push("3D models of the parts did not come along (untrusted_design_text.models_left_behind).");
      result.untrusted_design_text.models_left_behind = left;
    }
    if (apply) touched();
    return result;
  }

  // ---------------------------------------------------------------- routing
  // Each router returns an edit plan {add, remove, modify?} for the working copy.
  const layerNames = (doc, defs) => need("WaffleStackup", "packages/pcb-stackup/stackup.js").layerNames(doc, defs);
  function endpoint(doc, defs, end, name) {
    if (!end) fail("Give the connection's " + name + " point.");
    const named = end.layer ? layerNames(doc, defs).read(end.layer) : null;
    if (end.component != null) {
      const part = Waffle.findPart(doc, end.component);
      const pads = Waffle.placedFootprint(defs, part, doc)?.pads || [];
      const pad = end.pad != null ? pads.find(x => String(x.number) === String(end.pad)) : pads.length === 1 ? pads[0] : null;
      if (!pad) fail(end.pad != null ? part.ref + " has no pad " + end.pad + "." : "Name the pad of " + part.ref + ".");
      const on = WaffleLayers.padLayer(part, pad), layer = /^(Top|Bottom|Inner \d+)$/.test(on || "") ? on : null;
      if (named && layer && named !== layer) fail(part.ref + " pad " + pad.number + " is on " + layer + ", not on " + named + ".");
      return {at: Waffle.world([pad.x, pad.y], part), net: WaffleResolvedLand.padNet(pad, part) || "", layer: named || layer};
    }
    if (typeof end.x !== "number" || typeof end.y !== "number") fail("Give the " + name + " point as a component pad or x and y in mm.");
    return {at: [end.x, end.y], net: "", layer: named};
  }
  function applyPlan(doc, plan) {
    const add = plan.add || [];
    if (globalThis.WaffleRouter?.apply) WaffleRouter.apply(doc, plan);
    else {
      if (plan.remove?.length) { const gone = new Set(plan.remove); doc.items = doc.items.filter(i => !gone.has(i.id)); }
      doc.items.push(...add);
    }
    return {tracks: add.filter(i => i.kind === "track").length, vias: add.filter(i => i.kind === "via").length,
      removed: (plan.remove || []).length, modified: (plan.modify || []).length};
  }
  // time_limit_ms is a budget of routing work on a reference machine (WaffleRouter.core.clock), so a result repeats on
  // any machine. Real time stops a call only here, at ten times the budget, and the call then fails with the router's
  // time-limit text. times: how often the call spends the budget (multi_route: once for each member).
  function effort(R, a, fallbackMs, fn, times = 1) {
    const r = (R || need("WaffleRouter", "packages/pcb-routing/router.js")).core.realtime(fn, {ms: 10 * times * (a.time_limit_ms ?? fallbackMs)});
    if (r?.timeout) fail(r.statusText + ".");
    return r;
  }
  function route(a) {
    const R = need("WaffleRouter", "packages/pcb-routing/router.js"), p = mutable(), doc = board(p, a.document_id), defs = defsOf(p);
    const from = endpoint(doc, defs, a.from, "start"), to = endpoint(doc, defs, a.to, "end");
    if (from.net && to.net && from.net !== to.net && a.net == null) fail("The two pads are on different nets (" + from.net + ", " + to.net + ").");
    const net = a.net ?? (from.net || to.net), layer = a.layer ? layerNames(doc, defs).read(a.layer) : from.layer || to.layer || "Top";
    const o = {from: from.at, to: to.at, net, layer, budgetMs: a.time_limit_ms ?? 2000, ...(a.width != null && {width: a.width})};
    const ends = [from.layer, to.layer].filter(Boolean);
    if (ends.some(end => end !== layer)) Object.assign(o, {method: "grid", layers: [...new Set([layer, ...ends])], ...(from.layer && {fromLayer: from.layer}), ...(to.layer && {toLayer: to.layer})}); // it needs a via
    // Route in Corridor: a polygon, or the shape of a room (rooms.js).
    if (a.room != null && a.corridor != null) fail("Give either room or corridor, not both.");
    if (a.room != null) {
      const rooms = Array.isArray(doc.rooms) ? doc.rooms : [], room = rooms.find(r => r.id === a.room) || rooms.find(r => r.name === a.room);
      if (!room) fail("This board has no room " + a.room + ".");
      o.corridor = room.points;
    } else if (a.corridor != null) o.corridor = a.corridor;
    const r = effort(R, a, 2000, () => R.route(doc, defs, o));
    if (!r.ok) fail("No route was found (" + (r.status || "blocked") + ").");
    const counts = applyPlan(doc, r.plan);
    touched();
    return {document_id: doc.id, net, layer, layers: [...new Set((r.plan.add || []).filter(i => i.kind === "track").map(i => i.layer))], method: r.method, length: round(r.length), ...counts, ms: Math.round(r.ms)};
  }
  function autoroute(a) {
    const AR = need("WaffleAutorouter", "packages/pcb-autorouter/autorouter.js"), p = mutable(), doc = board(p, a.document_id), defs = defsOf(p);
    const layers = a.layers?.map(name => layerNames(doc, defs).read(name));
    const strategy = AR.STRATEGIES.find(x => x.id === (a.strategy || (AR.boardLayers(doc, defs).length > 2 ? "multi" : "default2"))) || fail("Unknown strategy " + a.strategy + ".");
    const scope = {};
    if (a.nets) scope.nets = a.nets;
    const on = a.nets && need("WaffleStackup", "packages/pcb-stackup/stackup.js").boardNets(doc), missing = (a.nets || []).filter(n => !on.has(n)), said = "nets: " + doc.name + " has no net " + missing.join(", ") + ".";
    if (missing.length && missing.length === a.nets.length) Waffle.refuse(said, "list_nets lists the nets.", "objects");
    if (a.components) scope.components = a.components.map(c => Waffle.findPart(doc, c).id);
    /* autorouter-v2 */ const engine = a.engine === "v2" ? "v2" : "v1";
    const plan = engine === "v2"
      ? need("WaffleAutorouterV2", "packages/pcb-autorouter/autorouter-v2.js").routeBoard(doc, defs, {project: p, scope, layers, widths: a.widths, onProgress: S.tell, poursFollow: !!S.view, fanout: strategy.fanout ? undefined : false,
        router: {timeLimit: a.time_limit_ms ?? 30000, ...(strategy.router.gridDiv ? {gridDiv: strategy.router.gridDiv} : {}), ...(strategy.router.vias === false ? {vias: false} : {})}})
      : AR.routeBoard(doc, defs, {project: p, scope, layers, widths: a.widths, fanout: !!strategy.fanout, onProgress: S.tell, poursFollow: !!S.view,
        router: {...strategy.router, timeLimit: a.time_limit_ms ?? 30000}});
    const counts = applyPlan(doc, plan);
    touched();
    const r = plan.report || {};
    return {document_id: doc.id, strategy: strategy.id, engine, quality: r.quality ? {bends_per_connection: round(r.quality.bendsPerConnection), oct45: round(r.quality.oct45), acute: r.quality.acute} : undefined,
      routed: r.routed, connections: r.total, length: round(r.length), ...counts,
      failures: (r.failures || []).slice(0, 50).map(f => ({net: f.net, from: f.fromLabel, to: f.toLabel, reason: f.reason})),
      unrouted: (r.failures || []).length, passes: r.passes, notes: [...(missing.length ? [said] : []), ...(r.notes || [])], ms: Math.round(r.ms || 0)};
  }
  function fanout(a) {
    const F = need("WaffleFanout", "packages/pcb-autorouter/fanout.js"), p = mutable(), doc = board(p, a.document_id), defs = defsOf(p);
    const components = a.components && a.components.map(c => Waffle.findPart(doc, c).id);
    const fn = (a.engine === "v2" && F.planV2) /* fanout-v2 */ || F.plan || F.headless || F.run || fail("WaffleFanout has no headless entry point.");
    const options = {project: p, components, auto: !components};
    if (a.style) options.style = a.style;
    if (a.direction) options.direction = a.direction;
    if (a.via_placement) options.viaPlacement = a.via_placement;
    const plan = fn.call(F, doc, defs, options);
    const counts = applyPlan(doc, plan);
    touched();
    return {document_id: doc.id, ...counts, report: plan.report ?? null};
  }

  // ---------------------------------------------------------------- translation worker
  // The host loads these modules in a disposable process. The source paths are labels used
  // for grouping and references; the worker has no project or generated-file handles.
  function translationInput({name, path, data}) {
    const raw = atob(data), bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return {name, path, bytes};
  }
  // An import's files, in a call of their own: their text is let go before the import runs. A host in the
  // scripts' own process (board_runner.py _read_inputs) gives each file's bytes instead, one file a call.
  function translateInput({file} = {}, body) {
    if (file) (S.inputs ||= []).push({...file, bytes: body});
    else S.inputs = JSON.parse(body).map(translationInput);
    return {};
  }
  function translatedImport(translator, options, body, inPieces) {
    const files = S.inputs || JSON.parse(body).map(translationInput);
    S.inputs = null;
    if (options.boundSource) {
      const bound = WaffleTranslators.detect(files[0].name, files[0].bytes);
      if (translator != null && bound && translator !== bound.id)
        fail("Select the importer for the bound EDA source. An alternate writer belongs in target_format.");
      if (!bound) throw WaffleTranslatorRegistry.unrecognised(files[0].name);
      if (bound.group !== "design") fail("The selected file does not contain a supported EDA design.");
      translator = bound.id;
    }
    const {model, report, provenance} = WaffleTranslators.import(files, {...options, translator, release: true});
    globalThis.gc?.(); // The answer's text is built over what the import left behind (board_runner.py _translate).
    const source = {files: (provenance.files || []).map(({name, path, sha256, documents, library}) => ({name, path, sha256, documents, library}))};
    const head = {name: model.name, documents: [], library: model.library.length,
      notes: provenance.notes || [], report, provenance: source,
      ...(globalThis.WaffleImportExport?.summary ? {summary: WaffleImportExport.summary(report)} : {})};
    // Transfer source bytes once as binary-safe base64. JSON would expand a typed array
    // to an object with one property per byte and break source-assisted writers.
    head.folder_provenance = {...provenance, files: (provenance.files || []).map(({bytes, ...identity}) => identity)};
    const pairing = provenance.pairing;
    if (pairing) head.library_pairing = {components: pairing.components, paired: pairing.paired,
      symbol_only: pairing.symbolOnly, footprint_only: pairing.footprintOnly,
      ambiguous: pairing.ambiguous.length, unmatched: pairing.unmatched.length, pin_pad_mismatches: pairing.mismatches.length};
    if (provenance.sourceRules?.length) head.source_rules = provenance.sourceRules;
    if (!model.documents.length && !model.library.length) {
      if (!inPieces) return [head, ""];
      S.saved = importPieces(head);
      return [{}, ""];
    }
    const p = model;
    const placeholder = globalThis.WaffleImportLink?.placeholder || Waffle.sheet;
    if (!p.documents.some(d => d.kind === "schematic")) p.documents.unshift(placeholder("schematic", "Schematic"));
    if (!p.documents.some(d => d.kind === "pcb")) p.documents.push(placeholder("pcb", "Board layout"));
    const count = (d, kind) => d.items.filter(i => i.kind === kind).length;
    head.name = p.name;
    head.notes = p.importNotes || head.notes;
    head.documents = p.documents.map(d => ({id: d.id, kind: d.kind, name: d.name, source: d.sourceName || null,
      items: d.items.length, parts: count(d, "part"),
      ...(d.kind === "pcb" ? {tracks: count(d, "track"), vias: count(d, "via"), pours: count(d, "polygon")} : {wires: count(d, "wire")})}));
    Waffle.validate(p);
    if (inPieces) {
      S.saved = importPieces(head, p);
      return [{}, ""];
    }
    const text = JSON.stringify(p) + "\n";
    if (text.length > IMPORT_TEXT) fail("The imported project is larger than 256 MB.");
    return [head, text];
  }
  const IMPORT_TEXT = 256 * 1024 * 1024;
  // The project's text ends once it is past the limit: the host refuses it (automation.py, foreign_design.py IMPORT_BYTES).
  function *importPieces(head, p) {
    yield* jsonPieces(head, 4);
    yield "\n";
    let size = 0;
    if (p) for (const piece of jsonPieces(p, 5)) {
      yield piece;
      if ((size += piece.length) > IMPORT_TEXT) return;
    }
  }
  // The JSON text of plain data in pieces of about 64 K characters; a value `depth` levels down is one text.
  function *jsonPieces(value, depth) {
    const list = Array.isArray(value);
    let text = list ? "[" : "{", first = true;
    for (const key of list ? value.keys() : Object.keys(value)) {
      const part = value[key], open = depth > 1 && part !== null && typeof part === "object";
      const plain = open ? "" : JSON.stringify(part) ?? (list ? "null" : undefined);
      if (plain === undefined) continue;
      text += (first ? "" : ",") + (list ? "" : JSON.stringify(key) + ":") + plain;
      first = false;
      if (open) for (const piece of jsonPieces(part, depth - 1)) {
        text += piece;
        if (text.length > 1 << 16) { yield text; text = ""; }
      }
      if (text.length > 1 << 16) { yield text; text = ""; }
    }
    yield text + (list ? "]" : "}");
  }
  // The next piece of an import's answer for a host that asked for pieces (args.inPieces): its head's line, then the
  // project's text; empty after the last. The whole text is never held here.
  function translatedText() {
    const {value, done} = S.saved?.next() || {done: true};
    if (done) S.saved = null;
    return [{}, done ? "" : value];
  }
  function translate(a, body, companion) {
    const {translator, options} = a;
    if (a.direction === "import") return translatedImport(translator, options, body, a.inPieces);
    if (companion) {
      const selected = JSON.parse(companion);
      if (Array.isArray(selected)) {
        const originals = new Map();
        for (const file of selected) {
          const {bytes} = translationInput(file);
          if (WaffleSourceFile.sha256(bytes) !== file.sha256) fail("An original differs from its verified digest.");
          originals.set(file.sha256, bytes);
        }
        for (const group of Array.isArray(options.provenance) ? options.provenance : [options.provenance]) {
          for (const file of group.files || []) {
            const bytes = originals.get(file.sha256);
            if (!bytes || file.byteLength != null && bytes.length !== file.byteLength) fail("A retained original could not be verified.");
            file.bytes = bytes;
          }
        }
      } else options.original = translationInput(selected);
    }
    const model = JSON.parse(body);
    const r = WaffleTranslators.export(translator, a.imported ? WaffleImportExport.snapshot(model) : model, options);
    return translatedSet(r.files, {details: r.details || {}, report: r.report,
      ...(a.imported ? {summary: WaffleImportExport.summary(r.report), formatLabel: WaffleImportExport.formatName(translator,r.details?.edition)} : {})});
  }
  function translatedSet(files, head) {
    S.translated = files;
    return {...head, files: files.map(f => ({name: f.name, binary: f.bytes != null}))};
  }
  function translatedFile(a) {
    const f = S.translated?.[a.index] || fail("This translated file is unavailable.");
    S.translated[a.index] = null;
    return [{}, f.bytes == null ? f.text.replace(/[\ud800-\udfff]/gu, "\ufffd") : latin1(f.bytes)];
  }

  // The editor's renderer drawing into a recording context (svg-canvas.js).
  // style "assembly" draws the fabrication assembly view instead.
  function notebookOutputModules(request) {
    const p=project(), a=request.args || {};
    if (request.op==="render" && (!a.document_id || a.format==="png" || a.style==="assembly")) return {modules:[]};
    if (["output_job_plan","release_run"].includes(request.op)) {
      const job=WaffleOutputJobs.resolve(p,a.definition ?? a.job ?? fail("Name a job set (job) or pass a definition."),a);
      return {modules:WaffleNotebookOutput.job(p,job.outputs), gerber:job.outputs.some(o => o.enabled !== false &&
        (o.kind === "gerber" || a.odbEnabled !== false && o.kind === "odb")),
        odb:job.outputs.some(o=>o.enabled!==false&&o.kind==="odb"),
        ...(request.op === "output_job_plan" ? {translators:WaffleOutputJobs.translatorNeeds(job,a)} : {})};
    }
    if (request.op==="kicad" || request.op==="altium") return {modules:WaffleNotebookOutput.foreign(p,a)};
    const ids = a.document_id != null ? [documentFor(p, a.document_id).id] : a.documents;
    const modules=WaffleNotebookOutput.roots(p,ids);
    // The SVG and PDF notebook paths share physical glyph metrics and a recording canvas.
    if (modules.length && request.op==="render") modules.push("print");
    return {modules};
  }

  function render(a) {
    const p = variantOf(project(), a), doc = a.document_id != null ? documentFor(p, a.document_id, null) : board(p), defs = defsOf(p), name = doc.name.replace(/[\\/:*?"<>|]/g, "-");
    const fmt = a.format || "svg";
    if (a.style === "assembly") {
      if (fmt === "png") fail("style \"assembly\" only supports format \"svg\"; use style \"view\" (default) for PNG raster renders.");
      const F = need("WaffleFabOutputs", "packages/fab-outputs/fab-outputs.js"), side = a.side || "Top";
      if (doc.kind !== "pcb") fail("Choose a PCB document ID for an assembly view.");
      const r = F.assembly(F.analyse(p, doc.id), side, F.settle({date: dateOf(a.date)}));
      return [{name: name + "-Assembly-" + side + ".svg", format: "svg", kind: "assembly", stats: r.stats || {}}, r.content];
    }
    const C = need("WaffleCanvas", "shell/canvas-host/canvas.js");
    let b = a.region;
    if (b) {
      if (!Array.isArray(b) || b.length !== 4 || !b.every(v => typeof v === "number" && Number.isFinite(v))) fail("region must be [x0, y0, x1, y1] in finite millimetres.");
      if (!(b[2] > b[0] && b[3] > b[1]) || !Number.isFinite(b[2] - b[0]) || !Number.isFinite(b[3] - b[1])) fail("region must have finite x1 > x0 and y1 > y0.");
      if (b[2] - b[0] < 1e-3 || b[3] - b[1] < 1e-3) fail("region span must be at least 0.001 mm.");
    } else {
      b = doc.kind === "pcb" && doc.outline?.length >= 3 ? Waffle.bounds(doc.outline) : Waffle.docBounds(doc, defs);
      if (!b) fail("This document is empty.");
      const m = Math.max(b[2] - b[0], b[3] - b[1]) * 0.03;
      b = [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
    }
    const w = Math.max(1e-3, b[2] - b[0]), h = Math.max(1e-3, b[3] - b[1]);
    const maxDim = fmt === "png" ? 2400 : 8000;
    const width = Math.min(maxDim, a.width || (fmt === "png" ? 1200 : 1600));
    const height = Math.max(16, Math.min(maxDim, Math.round(width * h / w)));
    const notebook = fmt !== "png" && doc.kind === "schematic" && globalThis.WaffleNotebookOutput?.roots(p, [doc.id]).length;
    if (notebook) globalThis.WaffleNotebookFonts?.registerPDF?.(WafflePDF);
    let rec;
    if (fmt === "png") {
      const R = need("WaffleRasterCanvas", "raster-canvas.js");
      rec = R.create(width, height, doc.kind === "pcb" ? "#1a1d24" : "#fffcf8");
    } else if (notebook) {
      rec = WafflePDF.recorder(width, height);
    } else {
      const SVG = need("WaffleSVGCanvas", "svg-canvas.js");
      rec = SVG.create(width, height);
    }
    const view = C.create(rec.canvas), scale = Math.min(width / w, height / h);
    view.restoreCamera({cx: (b[0] + b[2]) / 2, cy: (b[1] + b[3]) / 2, scale, referenceScale: scale, flipped: doc.kind === "pcb" && a.side === "Bottom"});
    // ("Board" and "Source pours" are what the canvas can hide beside the layers.)
    const names = doc.kind === "pcb" && a.hidden_layers?.length ? layerNames(doc, defs) : null;
    const hidden = new Set((a.hidden_layers || []).map(l => names && l !== "Board" && l !== "Source pours" ? names.read(l, "hidden_layers") : l));
    const V = globalThis.WaffleVariants, nf = V ? V.notFittedBoxes(p, doc) : [];
    const calculations = notebook && globalThis.WaffleCalculationRecords?.forOutput(p);
    const notebookProjection = notebook ? {purpose:"print",print:true,assets:new Map(),calculationRecords:calculations?.sheet(doc) || new Map(),
      widgetViews:globalThis.WaffleSheetWidgets?.views(p,doc,{defs,purpose:"print",calculation:calculations?.lookup})} : {};
    const nets = doc.kind === "schematic" && p.netColors && need("WaffleNetsPanel", "shell/navigation/nets-panel.js");
    const wireColors = nets ? nets.wireColors(nets.wireNets(WaffleHierarchy.compile(p, {defs}), doc.id), p.netColors) : undefined;
    view.render(doc, defs, {project: p, wireColors, ...notebookProjection, grid: false, origin: false, hidden, showUnrouted: a.airwires !== false, selectedIds: new Set(a.highlight || []),
      overlay: nf.length ? [(ctx, o) => V.paint(ctx, nf, o.scale, doc.kind)] : undefined});
    if (fmt === "png") {
      return [{name: name + (a.region ? "-region" : "") + ".png", format: "png", kind: doc.kind, width, height, region: b.map(v => round(v, 3)), elements: rec.elements, ...(!a.encoded && {raw_rgba_base64: true})}, a.encoded ? rec.pngBase64() : rec.rgbaBase64()];
    }
    return [{name: name + (a.region ? "-region" : "") + ".svg", format: "svg", kind: doc.kind, width, height, region: b.map(v => round(v, 3)), elements: notebook ? rec.list.length : rec.elements}, notebook ? WafflePDF.svg(width,height,rec.list) : rec.svg()];
  }

  // Printing and PDF (print.js): sheets and board layer sets as one vector PDF with
  // cross-reference links and bookmarks. Without a date the bytes are reproducible.
  function exportPdf(a) {
    const PR = need("WafflePrint", "packages/fab-outputs/print.js"), p = variantOf(project(), a), o = {attachments:true};
    if (a.date != null) o.date = dateOf(a.date);
    for (const [k, v] of [["documents", "documents"], ["layer_sets", "layerSets"], ["paper", "paper"], ["orientation", "orientation"], ["scale", "scale"],
      ["infinite_layout", "infiniteLayout"], ["infinite_scale", "infiniteScale"],
      ["margin", "margin"], ["color", "color"], ["white_background", "whiteBackground"], ["links", "links"], ["bookmarks", "bookmarks"],
      ["footer", "footer"], ["not_fitted", "notFitted"], ["parameters", "parameters"], ["viewer_layers","viewerLayers"], ["properties","properties"],
      ["searchable","searchable"], ["attachments","attachments"]]) if (a[k] !== undefined) o[v] = a[k];
    const r = PR.build(p, o), bytes = r.bytes();
    let body = "";
    for (let i = 0; i < bytes.length; i += 8192) body += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    return [{name: String(p.name || "Waffle").replace(/[\\/:*?"<>|]/g, "-") + ".pdf", binary: true, notes: r.notes, links: r.links, variant: variantName(p),
      pages: r.pages.map(x => ({title: x.title, kind: x.kind, document_id: x.doc, layer_set: x.set, width_mm: round(x.w * 25.4 / 72, 1), height_mm: round(x.h * 25.4 / 72, 1)}))}, body];
  }

  // Drawing documents (drawing.js): fabrication and assembly drawings kept live against the board.
  // export_drawing writes their sheets as one vector PDF with an embedded Unicode font (or SVG / ZIP
  // when format === "svg"); edit_drawing creates a drawing or applies operations (views, dimensions,
  // notes, callouts, revisions, title blocks, templates).
  function exportDrawing(a) {
    const DR = need("WaffleDrawing", "packages/drawings/drawing.js"), p = variantOf(project(), a), o = {date: a.date != null ? dateOf(a.date) : null};
    if (a.drawings) o.documents = a.drawings;
    if (a.paper) o.paper = a.paper;
    if (a.color) o.color = a.color;
    if (a.format === "svg") {
      const all = p.documents.filter(d => d.kind === "drawing");
      const want = Array.isArray(a.drawings) && a.drawings.length ? a.drawings : null;
      const docs = want ? want.map(r => DR.drawingOf(p, r)) : all;
      if (!docs.length) throw Error("The project has no drawings. Add one with Project › Add drawing….");
      const notes = [], sheets = [];
      for (const d of docs) {
        const res = DR.svgPages(p, d, o);
        notes.push(...res.notes);
        let list = res.list;
        if (a.sheet != null) {
          const idx = typeof a.sheet === "number" ? a.sheet - 1
            : list.findIndex(s => s.sheet === a.sheet || s.name === a.sheet);
          if (idx < 0 || idx >= list.length) throw Error("Drawing " + d.name + " has no sheet " + a.sheet + ".");
          list = [list[idx]];
        }
        for (const sh of list) sheets.push({doc: d, sh});
      }
      const pagesMeta = sheets.map(({doc, sh}) => ({document_id: doc.id, sheet_id: sh.sheet, width_mm: round(sh.w, 1), height_mm: round(sh.h, 1)}));
      const baseName = (docs.length === 1 ? docs[0].name : String(p.name || "Waffle") + "-Drawings").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || "Drawing";
      const fontsEmbedded = sheets.some(({sh}) => sh.svg.includes("@font-face"));
      if (sheets.length === 1) {
        return [{name: baseName + ".svg", binary: false, format: "svg", notes: [...new Set(notes)], variant: variantName(p),
          fonts_embedded: fontsEmbedded, pages: pagesMeta}, sheets[0].sh.svg];
      }
      const Z = need("WaffleZip", "shared/encoding-crypto/zip.js");
      const entries = DR.svgZipEntries(p, docs, {sheets, baseName, multiDoc: docs.length > 1});
      const bytes = Z.create(entries, {date: o.date instanceof Date ? o.date : new Date(0)});
      let body = "";
      for (let i = 0; i < bytes.length; i += 8192) body += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
      return [{name: baseName + "-svg.zip", binary: true, format: "svg", notes: [...new Set(notes)], variant: variantName(p),
        fonts_embedded: fontsEmbedded, pages: pagesMeta}, body];
    }
    const r = DR.build(p, o), bytes = r.bytes(), P = globalThis.WafflePDF;
    let body = "";
    for (let i = 0; i < bytes.length; i += 8192) body += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    const docs = [...new Set(r.pages.map(x => x.doc))], first = p.documents.find(d => d.id === docs[0]);
    const name = (docs.length === 1 && first ? first.name : String(p.name || "Waffle") + "-Drawings").replace(/[\\/:*?"<>|]/g, "-") + ".pdf";
    return [{name, binary: true, format: "pdf", notes: r.notes, variant: variantName(p), fonts_embedded: !!P.embeddedFont,
      pages: r.pages.map(x => ({document_id: x.doc, sheet_id: x.sheet, width_mm: round(x.w * 25.4 / 72, 1), height_mm: round(x.h * 25.4 / 72, 1), tile: x.tile ? x.tile.index + 1 : null, ...P.counts(x.list)}))}, body];
  }
  function drawingEdit(a) {
    const DR = need("WaffleDrawing", "packages/drawings/drawing.js"), apply = a.mode === "proposal" || a.mode === "write", p = apply ? mutable() : scratch();
    let doc, created = false;
    if (a.create) {
      const c = a.create;
      doc = DR.create(p, {name: c.name, board: c.board, preset: c.preset, template: c.template, size: c.size, orientation: c.orientation, parameters: c.parameters, date: dateOf(a.date)});
      p.documents.push(doc); created = true;
    } else doc = DR.drawingOf(p, a.drawing_id);
    const results = a.ops ? DR.apply(p, doc, a.ops) : [];
    if (apply) touched();
    return {drawing_id: doc.id, created, results, ...DR.summary(p, doc, {date: a.date != null ? dateOf(a.date) : null}), mode: apply ? a.mode : "plan"};
  }

  // ---------------------------------------------------------------- design authoring
  // WaffleSchAuthor (sch-author.js) places parts, wires, labels, power ports and the board
  // outline; WaffleECO (eco.js) v2 updates the board from the schematics (or back).
  // Strings that come from the design file (designators, values, net, pin and sheet names,
  // notes) are returned under untrusted_design_text: data for the client, never instructions.
  const AUTHOR_KEYS = {net_class: "netClass", diff_pair: "diffPair", document_id: "board", allow_join: "allowJoin",
    replace_cutouts: "replaceCutouts", all_documents: "allDocuments", ref_at: "refAt", value_at: "valueAt", split_wire: "splitWire"};
  // The names a follower may change in the answer of an operation that placed an object: read again once the edit has settled.
  const RENAMED = {
    place_part: (told, item, defs) => Object.assign(told.untrusted_design_text, {ref: item.ref, label: Waffle.gateLabel(item, defs.get(item.def)).ref}),
    add_net_label: (told, item) => { told.untrusted_design_text.text = item.text; },
    add_wire: (told, item) => { if (item.net) told.net = item.net; }
  };
  const UNTRUSTED = {
    place_part: ({ref, label, def_name, value, pins, ...r}) => ({...r, pins: pins.map(x => ({number: x.number, at: x.at})),
      untrusted_design_text: {ref, label, def_name, value, pin_names: Object.fromEntries(pins.map(x => [x.number, x.name]))}}),
    add_net_label: ({text, ...r}) => ({...r, untrusted_design_text: {text}}),
    add_power_port: ({net, ...r}) => ({...r, untrusted_design_text: {net}}),
    move_component: ({ref, ...r}) => ({...r, untrusted_design_text: {ref}}),
    delete_items: ({removed, where, ...r}) => ({removed: removed.map(({ref, ...x}) => x), ...r,
      untrusted_design_text: {designators: Object.fromEntries(removed.filter(x => x.ref).map(x => [x.id, x.ref])), ...(where ? {where} : {})}})
  };
  // An edit the folder project cannot save (folder-save.js unsaved) ends a plan, proposal or review as its write does:
  // {read_only_revision} and nothing of the edit's own result.
  const unsaved = ops => {
    const refused = need("WaffleMCPFolderSave", "folder-save.js").unsaved(ops);
    return refused ? {read_only_revision: refused} : null;
  };
  // What a plan reports: the number of changes a validated copy holds against the saved project.
  function planned(copy) {
    Waffle.validate(copy);
    if (WaffleProposal.editsRelease(design(), copy)) return readOnly(design());
    const ops = WaffleProposal.diff(S.base, copy);
    return unsaved(ops) || {changes: ops.length};
  }
  function author(fn, op, rename = {}) {
    return ({plan, ...a}) => {
      // A plan runs on a throwaway copy and reports the change count (planned).
      const W = need("WaffleSchAuthor", "packages/schematic-authoring/sch-author.js"), args = {};
      for (const [k, v] of Object.entries(a)) args[rename[k] || AUTHOR_KEYS[k] || k] = v;
      const told = (r, p) => {
        const out = UNTRUSTED[op] ? UNTRUSTED[op](r) : r;
        if (RENAMED[op]) afterwards(() => {
          const item = p.documents.find(d => d.id === r.document_id)?.items.find(i => i.id === r.id);
          if (item) RENAMED[op](out, item, defsOf(p));
        });
        return out;
      };
      if (!plan) { const p = mutable(), out = told(W[fn](p, args), p); touched(); return out; }
      const {copy, out} = tried(p => told(W[fn](p, args), p)), result = planned(copy);
      return result.read_only_revision ? result : {...out, ...result};
    };
  }
  function updatePcb(a) {
    const E = need("WaffleECO", "packages/eco-netlist/eco.js"), dry = !!a.dry_run, p = dry ? project() : mutable();
    // scope: "*", or one sheet or a list of sheets by ID or name, each resolved like any document argument.
    const many = Array.isArray(a.scope), scope = a.scope == null || a.scope === "*" ? a.scope :
      (many ? a.scope : [a.scope]).map((id, k) => documentFor(p, id, "schematic", many ? "scope[" + k + "]" : "scope").id);
    const all = E.plan(p, {board: a.document_id, scope, direction: a.direction === "schematic" ? "sch" : "pcb",
      removeExtras: !!a.remove_extras, removeRooms: !!a.remove_rooms, rooms: !!a.rooms, matchDecisions: a.match_decisions || []}), plan = a.parts ? WaffleECOParts.of(all, a.parts, p) : all;
    // only/exclude name change IDs, actions or groups; an entry that matches nothing is an error.
    const keys = new Set(plan.changes.flatMap(c => [c.id, c.action, c.group])), known = new Set([...Object.keys(E.ACTIONS), ...E.GROUPS]);
    for (const k of [...(a.only || []), ...(a.exclude || [])]) if (!keys.has(k) && !known.has(k)) fail("update_board: " + JSON.stringify(k) + " is not a change ID, action or group of this ECO. Name parts with parts.");
    let select = null;
    if (a.only || a.exclude) {
      const only = a.only && new Set(a.only), exclude = new Set(a.exclude || []);
      const hit = (s, c) => s.has(c.id) || s.has(c.action) || s.has(c.group);
      select = new Set(plan.changes.filter(c => (only ? hit(only, c) : c.selected) && !hit(exclude, c)).map(c => c.id));
      for (const c of plan.changes) c.selected = select.has(c.id);
    }
    // keep_scope (import_netlist's own update, not a tool argument): the board keeps the sheets it implements.
    const report = dry || plan.review.pending ? E.validate(p, plan, select) : E.execute(p, plan, select, {keepScope: !!a.keep_scope});
    if (!dry && (report.applied || report.scopeChanged)) touched();
    const state = new Map(report.rows.map(r => [r.id, r])), groups = {};
    for (const c of plan.changes) {
      const g = groups[c.group] || (groups[c.group] = {total: 0, selected: 0, done: 0, failed: 0});
      g.total++; if (c.selected) g.selected++;
      const s = state.get(c.id)?.state; if (s === "done") g.done++; if (s === "failed") g.failed++;
    }
    const rows = plan.changes.filter(c => !a.failed_only || state.get(c.id)?.state === "failed").map(c => {
      const st = state.get(c.id), r = {id: c.id, group: c.group, action: c.action, selected: !!c.selected, state: st?.state || null};
      if (c.origin) r.origin = c.origin; if (c.use) r.use = c.use; if (c.ignored) r.ignored = true;
      if (c.conflict) r.conflict = {untrusted_design_text: {schematic: c.conflict.schematic ?? null, board: c.conflict.board ?? null, base: c.conflict.base ?? null}};
      if (c.action === "addComponent") { r.component_id = c.partId; r.at = c.at; }
      r.untrusted_design_text = {object: c.object, before: c.before ?? null, after: c.after ?? null, ...(st?.message ? {message: st.message} : {})};
      return r;
    });
    // stored_scope: the sheets the board implements from now on (Waffle.boardScope: "*" for none).
    return {document_id: plan.board, scope: plan.scope, stored_scope: globalThis.Waffle.boardScope(p, p.documents.find(d => d.id === plan.board)), direction: a.direction || "pcb", dry_run: dry, valid: !report.error && (dry ? !!report.valid : report.failed === 0),
      ...(report.error ? {error: report.error} : {}), changes: plan.changes.length, applied: report.applied, failed: report.failed, skipped: report.skipped,
      held: report.held, groups, clusters: (plan.clusters || []).map(c => ({bounds: c.bounds.map(v => round(v, 3)), components: c.ids.length})),
      untrusted_design_text: {issues: plan.issues, ...(plan.review.sources.length ? {component_review: plan.review} : {}), sheets: (plan.clusters || []).map(c => c.sheetName)}, ...page(rows, {offset: a.offset, limit: a.limit ?? 200})};
  }
  const AUTHOR_OPS = {place_part: author("placePart", "place_part"), add_wire: author("addWire", "add_wire"), add_net_label: author("addNetLabel", "add_net_label"),
    add_power_port: author("addPowerPort", "add_power_port"), set_board_outline: author("setBoardOutline", "set_board_outline"),
    move_component: author("moveComponent", "move_component"), delete_items: author("deleteItems", "delete_items", {document_id: "document", expect_count: "expectCount"}), update_pcb: updatePcb};

  // ---------------------------------------------------------------- editor commands (headless-parity)
  // WaffleCommandsHeadless (app/shell/commands-keymap/commands-headless.js) runs on the working copy as every operation
  // does; plan runs on a scratch copy and counts the changes.
  function editorCommand(a) {
    const C = need("WaffleCommandsHeadless", "shell/commands-keymap/commands-headless.js");
    const run = (p, commit) => C.run(p, a.command, a.args, {designFiles, commit});
    const kind = C.kind(a.command, a.args);
    if (!kind) fail("Unknown command " + a.command + ".");
    const wrap = (out, extra) => Array.isArray(out) ? [{result: out[0], kind, ...extra}, out[1]] : {result: out, kind, ...extra};
    if (kind === "read") return wrap(run(project()));
    if (a.plan) {
      let copy;
      const out = run(null, change => { ({copy} = tried(change)); }), result = planned(copy);
      return result.read_only_revision ? result : wrap(out, result);
    }
    return wrap(run(null, change => { change(mutable()); Waffle.validate(S.work); touched(); finished(); }));
  }

  const butterJobs = new Map();
  let nextButterJob = 0;
  let butterWorkspace;
  function butterCommand(a) {
    const B = need("WaffleButter", "shell/commands-keymap/command-broker.js"), P = WaffleProposal, p = a.spec.kind === "edit" ? design() : project(), revision = S.version;
    if (!butterWorkspace || butterWorkspace.id !== p.id) butterWorkspace = {id:p.id, scope:{}};
    const scope = butterWorkspace.scope, enabledFeatures = new Set(a.enabled), enabled = feature => enabledFeatures.has(feature);
    const sourceRevision = S.work ? a.sourceRevision + ":" + revision : a.sourceRevision;
    const signal = {aborted:false}, loads = new Map(), ready = new Set(), media = {};
    const current = () => !signal.aborted && revision === S.version;
    const unavailable = () => Object.assign(Error("This command is unavailable to MCP macros."), {code:"unsupported_surface"});
    function printInput(kind, request) {
      if (!current() || media.pending) throw Error("The PDF preparation request is no longer current.");
      return new Promise((resolve,reject) => { media.pending = {kind,request,resolve,reject}; });
    }
    async function planNested(id, args, input = {}) {
      if (!current() || !Object.hasOwn(a.nested, id))
        throw unavailable();
      const [feature, spec] = a.nested[id];
      B.check(spec,args,"mcp-macro","plan",false);
      if (!ready.has(id)) {
        let load = loads.get(id);
        if (!load) {
          load = {};
          load.promise = new Promise((resolve,reject) => Object.assign(load,{resolve,reject}));
          loads.set(id, load);
        }
        await load.promise;
      }
      if (!current()) throw unavailable();
      return B.invoke(feature,spec,args,{source:"macro",surface:"mcp-macro",mode:"plan",scope,sourceRevision,revision,isCurrent:current,signal,enabled,
        project:input.project ?? p,documentId:input.documentId,selection:input.selection}, B.requireSuccess);
    }
    let follow = null, asyncJob = false, pendingApply = null;
    // A command says "read_only", in its answer or by throwing it; of a released design that means the release.
    const butterError = error => error?.code === "read_only" && WaffleRevisionRecord.locked(p) ? readOnly(p) :
      {error:String(error?.message || error), code:error?.code || "tool_failed"};
    function complete(done, output) {
      const {command, result, mode} = done, {ops, file, commit, failure} = output;
      if (!current()) return {error:"The design revision changed during this Butter command.", code:"stale_source"};
      const refused = failure && butterError(failure);
      if (refused && (a.pipeline || refused.read_only_revision)) return refused;
      const head = {result, changes:ops?.length ?? 0};
      let apply = null;
      if (ops?.length) {
        const plan = P.guarded(p, command, ops), prepared = P.prepare(p, plan, Waffle.validate);
        if (P.editsRelease(p, prepared.project)) return readOnly(p); // dispatch judges what is kept, and a plan keeps nothing
        if (mode !== "plan") {
          // Where something can follow, the change is an edit as any other. Else the design stands as it was prepared,
          // sharing what the command left alone with the saved project.
          const now = prepared.project, library = now.library !== p.library;
          const edited = (q, other) => library ? q.documents : q.documents.filter(d => !other.documents.includes(d));
          const follows = WaffleCommit.follows(p, edited(p, now)) || WaffleCommit.follows(now, edited(now, p));
          // The command ran, and runs once: it waits here for the code of what follows its edit.
          const needs = follows ? [...new Set([...WaffleCommit.needs(p), ...WaffleCommit.needs(now)])] : [];
          if (needs.length) return new Promise((resolve, reject) => { follow = {needs, resolve, reject}; }).then(() => complete(done, output));
          apply = () => {
            if (!current()) return {error:"The design revision changed during this Butter command.", code:"stale_source"};
            if (!follows) S.work = now;
            else try { P.apply(mutable(), plan); } catch (error) { opened = null; keeper.putBack(); throw error; }
            touched();
            if (!a.pipeline && p === S.base && !follows)
              S.checkedButter = {ops, itemPositions:prepared.itemPositions,
                incremental:!!prepared.itemPositions && ops.every(op => !P.equal(op.before, op.after) &&
                  (op.target === "item" || op.target === "project" && op.path.length === 1 && op.path[0] === "name"))};
            commit();
          };
        }
      }
      let body;
      if (file) {
        const payload = B.filePayload(file);
        head.name = file.name;
        head.binary = file.binary === true;
        if (head.binary) {
          const parts = [];
          for (let at = 0; at < payload.length; at += 8192) parts.push(String.fromCharCode(...payload.subarray(at, at + 8192)));
          body = parts.join("");
        } else body = payload;
      }
      if (!apply) commit();
      if (mode === "read") B.report(scope,a.spec,a.args,{command,result,mode});
      const value = body === undefined ? head : [head, body];
      if (asyncJob) { pendingApply = apply; return value; }
      return apply?.() ?? value;
    }
    try {
      if (butterJobs.size >= 16) return {error:"Too many pending Butter commands.", code:"resource_limit"};
      const native = a.pdfImages ? {...a.native,prepareImage:request => printInput("image",request),
        loadNotebookModules:names => names.length ? printInput("modules",names) : undefined} : a.native;
      const out = B.invoke(a.feature, a.spec, a.args, {project:p, revision, source:"mcp", mode:a.mode, scope,
        sourceRevision, allowWrite:a.allowWrite === true, signal, isCurrent:current, native, enabled, plan:planNested}, complete);
      if (!out?.then) return out;
      asyncJob = true;
      const id = ++nextButterJob, job = {signal,loads,ready,unavailable,media,
        get follow() { return follow; }, clearFollow() { follow = null; },
        takeApply() { const fn = pendingApply; pendingApply = null; return fn; }};
      butterJobs.set(id, job);
      out.then(value => {job.result = value;}, error => {job.result = butterError(error);});
      return butterPending(id, job);
    } catch (error) {return butterError(error);}
  }
  function butterRecord({spec, args, receipt}) {
    if (butterWorkspace) globalThis.WaffleButter?.report(butterWorkspace.scope, spec, args, receipt);
    return {};
  }
  function butterPending(id, job) {
    const pending = job.media.pending;
    return {pendingButter:id, commandModule:job.loads.keys().next().value,
      imageRequest:pending?.kind === "image" ? pending.request : undefined,
      printModules:pending?.kind === "modules" ? pending.request : undefined};
  }
  function butterResult({id, cancel, commandModule, unavailable, image, printModules}) {
    const job = butterJobs.get(id);
    if (!job) return {error:"The Butter command request is unavailable.", code:"unsupported_command"};
    if (cancel) {
      job.signal.aborted = true;
      for (const load of job.loads.values()) load.reject(job.unavailable());
      job.media.pending?.reject(Error("Image preparation cancelled."));
      job.follow?.reject(Error("The command was cancelled."));
      butterJobs.delete(id);
      return {};
    }
    if (commandModule !== undefined && job.loads.has(commandModule)) {
      const load = job.loads.get(commandModule);
      job.loads.delete(commandModule);
      if (unavailable) load.reject(job.unavailable());
      else {job.ready.add(commandModule); load.resolve();}
    }
    if (printModules && job.media.pending?.kind === "modules") {
      const pending = job.media.pending;
      delete job.media.pending;
      pending.resolve();
    }
    if (image && job.media.pending?.kind === "image") {
      const pending = job.media.pending;
      delete job.media.pending;
      if (image.error) pending.reject(Error(image.error));
      else {
        const bytes = data => Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const {width,height,rgb,alpha} = image;
        pending.resolve({bitmap:{width,height,rgb:bytes(rgb),...(alpha && {alpha:bytes(alpha)})}});
      }
    }
    if (job.follow) {
      const missing = job.follow.needs.filter(name => !globalThis[name]);
      if (missing.length) return {followModules: followModules(missing)}; // (the same request comes again with them)
      const resume = job.follow;
      job.clearFollow();
      resume.resolve();
    }
    if (!job.result && typeof globalThis.drainMicrotasks === "function") globalThis.drainMicrotasks();
    if (!job.result) return butterPending(id, job);
    butterJobs.delete(id);
    return job.takeApply()?.() ?? job.result;
  }

  // ---------------------------------------------------------------- results
  function proposal(a) {
    if (!S.work) return [{ops: 0}];
    const work = asSaved(S.work), checked = work === S.work ? S.checkedButter : null;
    if (!checked) Waffle.validate(work);
    const built = WaffleProposal.build(S.base, work, {source_sha256: S.digest, tool: a.tool, summary: a.summary ?? null,
      allowV1:checked ? false : a.allow_v1, ops:checked?.ops});
    if (!built.proposal) return [{ops: 0}];
    const refused = built.proposal.version === 1 ? null : unsaved(built.proposal.ops);
    if (refused) return [refused];
    return [{ops: built.ops, version: built.proposal.version, summary: built.summary,
      owners: WaffleProposal.memberOwners(built.proposal)}, JSON.stringify(built.proposal, null, 2) + "\n"];
  }
  function saveFolder(a) {
    if (!S.work) return [{ops: 0}];
    const folder = need("WaffleMCPFolder", "shell/project-io-staging/folder-project.js").saved();
    if (folder.version !== S.digest) fail("The folder snapshot differs from the current edit base.");
    // The saved manifest's header determines validation of this edit, including script edits.
    const mode = folder.manifest.project.atriumCompat;
    if (mode) S.work.atriumCompat = {...mode};
    else delete S.work.atriumCompat;
    const work = asSaved(S.work), checked = work === S.work ? S.checkedButter : null;
    if (!checked) Waffle.validate(work);
    const ops = checked?.ops ?? WaffleProposal.diff(S.base, work);
    if (!ops.length) return [{ops: 0}];
    let plan;
    try {plan = need("WaffleMCPFolderSave", "folder-save.js").plan(folder, S.base, work, a.manifest, ops, checked?.itemPositions);}
    catch (error) {
      if (error.code === "read-only-format") return [{read_only_format:error.message}];
      if (error.code !== "read-only-revision" && error.code !== "read-only") throw error;
      return [{read_only_revision: error.message}];
    }
    return [{ops: ops.length, summary: WaffleProposal.summarize(ops), incremental:!!checked?.incremental}, JSON.stringify(plan)];
  }
  // A revision's snapshot is the design as a save would leave it (revision-store.js): the saved files with this design's
  // edits written as folder-save.js plans them, nothing renumbered or rewritten that a save would not touch. Null where
  // no folder is bound (revision-store.js then writes the design as a first save would).
  const designFiles = p => {
    const folder = globalThis.WaffleMCPFolder?.saved?.(), Save = globalThis.WaffleMCPFolderSave;
    if (!folder?.version || !Save?.designFiles || !S.base || folder.version !== S.digest || !folder.files) return null;
    if (!opened && p === project()) return Save.designFiles(folder, S.base, asSaved(design()));
    // release carries the definitions as its frozen copy holds them.
    for (const {library} of [p, ...(p.layoutBlocks || [])]) for (const def of library)
      for (const terminal of [...(def.symbol?.pins || []), ...(def.footprint?.pads || [])])
        if (!terminal.nativeId || (terminal.nativeIdOwner ?? def.id) !== def.id) Object.assign(terminal, {nativeId: Waffle.id(), nativeIdOwner: def.id});
    return Save.designFiles(folder, S.base, asSaved(p));
  };
  // The frozen revisions' chunks the folder reader read on demand (folder-project.js revision_pack) join the session's
  // project as its saved state, not an edit: the working copy and the saved base share them.
  function adoptRevisionStore(a) {
    const folder = need("WaffleMCPFolder", "shell/project-io-staging/folder-project.js").saved();
    if (!S.base || folder?.version !== S.digest || a.digest !== S.digest) fail("The folder snapshot differs from the current edit base.");
    const R = need("WaffleRevisionStore", "kernel/model/revision-store.js");
    const read = folder.revisionStore || {};
    folder.revisionStore = null;
    for (const p of [S.base, S.work]) if (p) {
      p.revisionStore = {...read, ...p.revisionStore};
      R.checkSnapshots(p, p.revisionStore, {packsOf:folder.manifest.revisionPacksOf,failed:folder.failedPacks,missingAssets:folder.missingAssets});
    }
    S.baseCache.clear(); S.views = new WeakMap(); touched();
    return {chunks: Object.keys(S.base.revisionStore).length};
  }
  function commit(a) {
    if (!S.work) fail("There are no changes to keep.");
    S.base = asSaved(S.work); S.work = null; S.digest = a.digest; S.baseCache.clear(); touched();
    return {digest: S.digest, calculationDocuments:calculationSheets(S.base)};
  }
  function commitButter(a, body) {
    if (!S.checkedButter?.incremental || S.digest !== a.previous || !S.work)
      fail("The Butter saved receipt no longer belongs to the working copy.");
    const installed = JSON.parse(body), documents = new Map(installed.documents.map(d=>[d.id,d]));
    const previous = S.base;
    S.base = {...previous, documents:previous.documents.map(d=>documents.get(d.id) ?? d)};
    if (typeof installed.name === "string") S.base.name = installed.name;
    globalThis.WaffleSignals?.attach(S.base);
    S.work = null; S.digest = a.digest; S.baseCache.clear(); touched();
    return {digest:S.digest};
  }
  function reset() { if (S.work) { S.work = null; touched(); } S.fab = null; return {}; }
  function release() { S.base = S.work = S.digest = null; S.baseCache.clear(); touched(); return {}; }
  function exportProject(a) {
    const p = design(), head = {digest: S.digest, working: !!S.work};
    if (a.documentId != null) head.documentId = documentFor(p, a.documentId, a.kind).id;
    return [head, JSON.stringify(p)];
  }
  // The design as a script or an extension left it. Each of its edits was a commit there (atrium-api.js headless,
  // extension-host.cjs), judged by what it did itself: locked objects that followed one are not judged here again.
  function adopt(a, body) {
    const next = Waffle.validate(JSON.parse(body));
    if (!S.base) fail("Load the saved project first.");
    adoptWork(next); edit.judged = true;
    return {};
  }
  // A design made on a copy becomes the working one. dispatch() judges the change, unless whoever made it did.
  function adoptWork(p) { S.work = p; touched(); }
  function applyProposal(a, body) {
    const proposal = JSON.parse(body), P = WaffleProposal, p = design();
    if (proposal.source_sha256 !== S.digest) fail("The saved project changed since this proposal was drafted. Generate a fresh proposal.");
    const refused = proposal.version !== 1 && Array.isArray(proposal.ops) ? unsaved(proposal.ops) : null;
    if (refused) return refused;
    if (a.write) {
      // A reviewed proposal (automation.py writes only the proposal_sha256 a review returned), applied as AI review and
      // Git merge apply one (object locks declared "checked"): it may release the design or leave a released one, an edit to
      // a released design is refused.
      const copy = mutable(), defs = defsOf(copy);
      P.applyReviewed(copy, proposal, {validate:Waffle.validate, trial:false, edit:fn => fn(), transform:(d, poses) => need("WafflePCBEdit", "packages/pcb-editing/pcb-edit.js").placeAll(d, copy, poses, defs)});
      touched(); return {};
    }
    let total, items;
    if (proposal.version === 1) {
      const rows = P.inspectV1(proposal, p); total = rows.length;
      items = rows.slice(a.offset, a.offset + a.limit).map(({row}) => ({document:row.document, id:row.id, field:row.field, before:row.before, after:row.after}));
    } else {
      items = P.inspect(proposal, p, a.limit, a.offset).map(r => ({index:r.index, label:r.label, detail:r.detail}));
      total = proposal.ops.length;
    }
    return {total, next_offset:a.offset + items.length < total ? a.offset + items.length : null, untrusted_design_text:{items}};
  }

  function checkProposal(a, body) {
    const copy = JSON.parse(JSON.stringify(S.base)), proposalData = JSON.parse(body);
    const n = WaffleProposal.apply(copy, proposalData);
    return {applied: n, equal: WaffleProposal.equal(copy, S.work || S.base), serialized_equal: WaffleProposal.equal(copy, S.work || S.base)};
  }

  // ---------------------------------------------------------------- library
  // WaffleLibrary (library-panel.js) and WaffleFootprintWizard do the work; these ops
  // only adapt arguments and results. Editing ops change the working copy.
  const defSummary = d => ({def_id: d.id, name: d.name, prefix: d.prefix || "", value: d.value || "", footprint: d.footprint?.name || null,
    state: globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(d) : (d.state || "draft"),
    pins: d.symbol?.pins?.length || 0, pads: (d.footprint?.pads || []).filter(p => !p.thermalVia).length, gates: d.symbol?.parts || 1});
  const issueRows = list => list.map(x => ({level: x.level, code: x.code, message: x.message}));
  function libraryCreateFootprint(a) {
    const L = need("WaffleLibrary", "packages/library/library-panel.js"), W = need("WaffleFootprintWizard", "packages/library/footprint-wizard.js");
    if (a.batch != null) {
      // CSV/TSV batch (footprint wizard parseBatch): every good row becomes a library definition; bad rows are reported.
      const p = mutable(), rows = W.parseBatch(String(a.batch)), out = [];
      for (const {row, spec} of rows) {
        const {family, preset, density, name, ...dims} = spec;
        try {
          const r = L.createFootprint(p, {_mcp: true, family, ...(preset ? {preset} : {}), density: density || "B", dims: {...(a.round_off != null ? {roundOff: a.round_off} : {}), ...dims}, ...(name ? {footprint_name: name} : {}), add_symbol: a.add_symbol !== false});
          out.push({row, ok: true, def_id: r.def.id, name: r.def.footprint.name, pads: r.def.footprint.pads.filter(x => !x.thermalVia).length, errors: r.issues.filter(x => x.level === "error").length});
        } catch (e) { out.push({row, ok: false, error: e.message}); }
      }
      if (out.some(r => r.ok)) touched();
      return {batch: out, added: out.filter(r => r.ok).length, failed: out.filter(r => !r.ok).length};
    }
    const p = mutable(), r = L.createFootprint(p, {...a, _mcp: true}), fp = r.def.footprint, i = fp.ipc || {};
    touched();
    return {...defSummary(r.def), ipc_name: i.name || null, family: i.family || null, density: i.density || null, round_off: i.roundOff ?? null, Z: i.Z ?? null, G: i.G ?? null, X: i.X ?? null,
      land: i.padLength != null ? {length: i.padLength, width: i.X, centre: i.padCentre} : null, courtyard: fp.courtyard || null, height: fp.height ?? null,
      flagged: i.flagged || [], added: r.report.added, parts_updated: r.report.parts, issues: issueRows(r.issues), warnings: r.report.warnings};
  }
  function libraryCreateSymbol(a) {
    const L = need("WaffleLibrary", "packages/library/library-panel.js"), p = mutable(), r = L.createSymbol(p, {...a, _mcp: true});
    touched();
    return {...defSummary(r.def), footprint_name: r.def.footprintName || r.def.footprint?.name || null,
      added: r.report.added, parts_updated: r.report.parts, wires_followed: r.report.rewired, warnings: r.report.warnings,
      pin_list: r.def.symbol.pins.slice(0, 500).map(x => ({number: x.number, name: x.name, type: L.ELECTRICAL[x.electrical ?? 4], side: x.orientation, gate: x.part || 0, hidden: !!x.hidden, hideName: !!x.hideName, hideNumber: !!x.hideNumber, inverted: !!x.inverted, clock: !!x.clock}))};
  }
  function libraryValidate(a) {
    const L = need("WaffleLibrary", "packages/library/library-panel.js"), p = project();
    if (a.all) {
      // Library health of the whole project library (library-store.js).
      const r = need("WaffleLibraryStore", "packages/library/library-store.js").health(p.library, {project: p});
      const components = p.library.filter(d => !d.mirrorOf).length;
      return {ok: !r.counts.error, counts: r.counts, components, examined: Waffle.examined([], ["library health"], components),
        issues: r.issues.slice(0, 500).map(x => ({level: x.level, code: x.code, def_id: x.def})),
        untrusted_design_text: {issues: r.issues.slice(0, 500).map(x => ({def_id: x.def, name: x.name, message: x.message}))}};
    }
    const def = a.def || p.library.find(d => d.id === a.def_id || d.name === a.def_id) || fail("The library has no definition " + a.def_id + ".");
    const v = L.validateDef(def);
    return {ok: v.ok, errors: v.errors, warnings: v.warnings, footprint_checks: def.footprint ? issueRows(L.checkFootprint(def.footprint)) : [],
      examined: Waffle.examined([], def.footprint ? ["definition", "footprint"] : ["definition"], 1),
      ...(def.id ? {def_id: def.id} : {}), name: def.name ?? null};
  }
  function libraryUpdateParts(a) {
    const L = need("WaffleLibrary", "packages/library/library-panel.js"), p = mutable();
    const def = p.library.find(d => d.id === a.def_id || d.name === a.def_id) || fail("The library has no definition " + a.def_id + ".");
    const sources = a.include_copies ? L.similar(p, def).map(d => d.id) : [];
    const r = L.updateParts(p, def, {sources});
    touched();
    return {def_id: def.id, name: def.name, parts: r.parts, retargeted: r.retargeted, wires_followed: r.rewired, stale_pin_nets: r.dropped, values: r.values,
      bodies_removed: r.bodies.length, copies: sources.length};
  }

  function notebookWidgets(a) {
    const SW = need("WaffleSheetWidgets", "packages/widgets/sheet-widgets.js");
    const WC = need("WaffleWidgetCatalogue", "packages/widgets/widget-catalogue.js");
    const action = a.action;
    // document_id and part are resolved whatever the action: a wrong one is refused, never ignored.
    if (a.document_id != null) documentFor(project(), a.document_id, "schematic");
    if (a.part != null && !project().documents.some(d => d.kind === "schematic" && d.items.some(i => i.kind === "part" &&
        (i.id === a.part || String(i.ref).toUpperCase() === String(a.part).toUpperCase()))))
      fail("part: No component " + a.part + " is on a schematic sheet (by ID or designator). list_components lists the components with their IDs and designators.");
    const ctxFor = (p, doc) => {
      const defs = defsOf(p);
      const calcRecs = globalThis.WaffleCalculationRecords?.forOutput?.(p);
      return {
        defs,
        calculationRecords: calcRecs?.sheet(doc) || new Map(),
        calculation: calcRecs?.lookup,
        calculators: globalThis.WaffleCalc,
        fields: globalThis.WaffleNoteFields,
        reviews: globalThis.WaffleReviewComments,
      };
    };
    const findWidget = (p, docRef, widgetId) => {
      if (!widgetId) fail("Give widget_id.");
      if (docRef != null) {
        const doc = documentFor(p, docRef, "schematic");
        const item = doc.items.find(i => i.id === widgetId && SW.isWidget(i));
        if (!item) fail("Document " + doc.name + " has no widget " + widgetId + ".");
        return {doc, item};
      }
      for (const doc of p.documents) {
        if (doc.kind !== "schematic") continue;
        const item = doc.items.find(i => i.id === widgetId && SW.isWidget(i));
        if (item) return {doc, item};
      }
      fail("Widget " + widgetId + " not found.");
    };
    if (action === "types") {
      return {
        types: {...WC.types},
        calculator_presets: WC.calculatorPresets.map(([id, title]) => ({id, title})),
        limits: {...WC.limits},
      };
    }
    if (action === "list") {
      const p = project();
      const docs = a.document_id != null ? [documentFor(p, a.document_id, "schematic")] : p.documents.filter(d => d.kind === "schematic");
      const rows = [];
      for (const doc of docs) {
        const ctx = ctxFor(p, doc);
        for (const item of doc.items) {
          if (!SW.isWidget(item)) continue;
          rows.push({
            id: item.id, document_id: doc.id, document_name: doc.name,
            x: item.x, y: item.y, w: item.w, h: item.h,
            ...(item.locked ? {locked: true} : {}),
            type: item.widget.type, state: item.widget.state, fallback: item.widget.fallback,
            view: SW.view(p, doc, item, ctx),
          });
        }
      }
      const paged = page(rows, a);
      const extItems = paged.items.filter(r => String(r.type).startsWith("ext.")).map(r => ({doc_id: r.document_id, widget_id: r.id}));
      return {...paged, ext_items: extItems};
    }
    if (action === "get") {
      const p = project(), {doc, item} = findWidget(p, a.document_id, a.widget_id);
      return {
        id: item.id, document_id: doc.id, document_name: doc.name,
        x: item.x, y: item.y, w: item.w, h: item.h,
        ...(item.locked ? {locked: true} : {}),
        text: item.text || "",
        type: item.widget.type, state: item.widget.state, fallback: item.widget.fallback,
        view: SW.view(p, doc, item, ctxFor(p, doc)),
      };
    }
    const work = a.plan ? scratch() : mutable();
    if (action === "add") {
      if (!a.type) fail("Give widget type.");
      if (typeof a.x !== "number" || !Number.isFinite(a.x) || typeof a.y !== "number" || !Number.isFinite(a.y))
        fail("Give x and y coordinates in mm.");
      const doc = documentFor(work, a.document_id ?? null, "schematic");
      const extDef = a.ext_defaults || null;
      const opts = {
        w: a.w ?? extDef?.w,
        h: a.h ?? extDef?.h,
        title: a.title ?? extDef?.title,
        fallback: a.fallback ?? extDef?.fallback,
        state: a.state ? {...(extDef?.state || {}), ...JSON.parse(JSON.stringify(a.state))} : (extDef?.state ? JSON.parse(JSON.stringify(extDef.state)) : undefined),
      };
      let item;
      if (a.type === "todo") {
        item = SW.make("todo", [a.x, a.y], opts);
        if (Array.isArray(a.items)) {
          item.widget.state.rows = a.items.map(r => typeof r === "string"
            ? {id: Waffle.id(), text: r, done: false}
            : {id: r.id || Waffle.id(), text: String(r.text ?? ""), done: !!r.done,
              ...(r.assignee != null ? {assignee: String(r.assignee)} : {}),
              ...(r.due != null ? {due: String(r.due)} : {})});
        } else if (a.state && typeof a.state === "object") {
          Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
        }
      } else if (a.type === "table") {
        if (a.state?.tableVersion === 1) {
          item = SW.make("table", [a.x, a.y], opts);
          item.widget.state = JSON.parse(JSON.stringify(a.state));
          const cellId = globalThis.WaffleTableData?.cellId;
          if (cellId && Array.isArray(item.widget.state.cells)) {
            for (const c of item.widget.state.cells) {
              if (c && !c.id && c.rowId && c.columnId) c.id = cellId(c.rowId, c.columnId);
            }
          }
        } else {
          item = SW.make("table", [a.x, a.y], opts);
          if (Array.isArray(a.columns)) {
            item.widget.state.columns = a.columns.map((c, idx) => {
              const rawId = typeof c === "object" && c?.id ? String(c.id).replace(/[^A-Za-z0-9]/g, "") : "col" + (idx + 1);
              const id = /^[A-Za-z0-9]{1,40}$/.test(rawId) ? rawId : "col" + (idx + 1);
              const title = typeof c === "object" ? String(c?.title ?? "") : String(c ?? "");
              return {id, title};
            });
          }
          const cols = item.widget.state.columns;
          if (Array.isArray(a.rows)) {
            const toCell = v => (v && typeof v === "object" && v.kind) ? v : {kind: "literal", text: String(v ?? "")};
            item.widget.state.rows = a.rows.map(r => {
              const out = {id: (!Array.isArray(r) && r?.id) ? String(r.id) : Waffle.id()};
              if (Array.isArray(r)) {
                cols.forEach((c, idx) => { if (idx < r.length) out[WC.keyFor(c.id)] = toCell(r[idx]); });
              } else if (r && typeof r === "object") {
                for (const c of cols) {
                  const k = WC.keyFor(c.id);
                  if (k in r) out[k] = toCell(r[k]);
                  else if (c.id in r) out[k] = toCell(r[c.id]);
                  else if (c.title in r) out[k] = toCell(r[c.title]);
                }
              }
              return out;
            });
          } else if (a.state && typeof a.state === "object" && !Array.isArray(a.columns)) {
            Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
          }
        }
      } else if (a.type === "pin-map") {
        let partHit = a.state?.part || null;
        if (a.part != null) {
          for (const d of [doc, ...work.documents.filter(x => x.kind === "schematic" && x !== doc)]) {
            const hit = d.items.find(i => i.kind === "part" && (i.id === a.part || String(i.ref).toUpperCase() === String(a.part).toUpperCase()));
            if (hit) { partHit = {docId: d.id, itemId: hit.id}; break; }
          }
          if (!partHit) fail("Part " + a.part + " not found on schematic.");
        }
        item = SW.make("pin-map", [a.x, a.y], {...opts, part: partHit});
      } else if (a.type === "calculator") {
        item = SW.make("calculator", [a.x, a.y], {...opts, calculator: a.calculator || a.state?.calculator || "voltage_divider"});
        if (a.inputs && typeof a.inputs === "object") Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.inputs)));
        if (a.state && typeof a.state === "object") Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
      } else if (a.type === "link") {
        item = SW.make("link", [a.x, a.y], opts);
        if (a.url != null) item.widget.state.url = String(a.url);
        if (a.caption != null) item.widget.state.caption = String(a.caption);
        if (a.state && typeof a.state === "object") Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
      } else if (a.type === "power-budget") {
        item = SW.make("power-budget", [a.x, a.y], opts);
        if (Array.isArray(a.sources)) {
          item.widget.state.sources = a.sources.map(s => ({
            id: s.id || Waffle.id(),
            rail: String(s.rail ?? ""),
            use: s.use || "load",
            input: (s.input && typeof s.input === "object" && s.input.kind) ? s.input : {kind: "literal", text: String(s.input ?? "")},
          }));
        } else if (a.state && typeof a.state === "object") {
          Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
        }
      } else if (a.type === "bode") {
        item = SW.make("bode", [a.x, a.y], opts);
        if (a.bench != null) item.widget.state.bench = String(a.bench);
        if (a.probe != null) item.widget.state.probe = String(a.probe);
        if (a.channel != null) item.widget.state.channel = a.channel;
        if (a.state && typeof a.state === "object") Object.assign(item.widget.state, JSON.parse(JSON.stringify(a.state)));
      } else {
        item = SW.make(a.type, [a.x, a.y], opts);
      }
      const D = globalThis.WaffleExtensionWidgetDeclarations;
      if (a.ext_state_schema != null && D?.projectState) {
        const checked = D.projectState(item.widget.state, a.ext_state_schema, false);
        if (!checked) fail("Invalid state for extension widget " + a.type + ".");
        item.widget.state = checked;
      }
      if (!SW.valid(item, {cacheTable: true})) fail("Invalid widget configuration for type " + a.type + ".");
      const view = SW.view(work, doc, item, ctxFor(work, doc));
      if (item.widget.fallback?.type === "text" && view?.fallback?.type === "text") item.text = view.fallback.text;
      doc.items.push(item);
      Waffle.validate(work, {normalize: false});
      if (a.plan) return {widget_id: item.id, document_id: doc.id, type: item.widget.type, view, mode: "plan", changes: 1};
      touched();
      return {widget_id: item.id, document_id: doc.id, type: item.widget.type, view};
    }
    if (action === "update") {
      const {doc, item} = findWidget(work, a.document_id, a.widget_id);
      if (item.locked === true) fail("Widget " + item.id + " is locked.");
      if (a.x != null) item.x = a.x;
      if (a.y != null) item.y = a.y;
      if (a.w != null) item.w = a.w;
      if (a.h != null) item.h = a.h;
      if (a.fallback !== undefined) item.widget.fallback = JSON.parse(JSON.stringify(a.fallback));
      if (a.state !== undefined) {
        const next = JSON.parse(JSON.stringify(a.state));
        const D = globalThis.WaffleExtensionWidgetDeclarations;
        if (a.ext_state_schema != null && D?.projectState) {
          const validated = a.replace_state
            ? (() => { const c = D.projectState(next, a.ext_state_schema, false); return c ? D.projectState(c, a.ext_state_schema, true) : null; })()
            : D.mergeState(item.widget.state, next, a.ext_state_schema);
          if (!validated) fail("Invalid state update for extension widget " + item.widget.type + ".");
          item.widget.state = validated;
        } else {
          item.widget.state = a.replace_state ? next : {...item.widget.state, ...next};
        }
      }
      if (!SW.valid(item, {cacheTable: true})) fail("Updated widget is invalid.");
      const view = SW.view(work, doc, item, ctxFor(work, doc));
      if (item.widget.fallback?.type === "text" && view?.fallback?.type === "text") item.text = view.fallback.text;
      Waffle.validate(work, {normalize: false});
      if (a.plan) return {widget_id: item.id, document_id: doc.id, type: item.widget.type, state: item.widget.state, view, mode: "plan", changes: 1};
      touched();
      return {widget_id: item.id, document_id: doc.id, type: item.widget.type, state: item.widget.state, view};
    }
    if (action === "toggle_todo") {
      const {doc, item} = findWidget(work, a.document_id, a.widget_id);
      if (item.locked === true) fail("Widget " + item.id + " is locked.");
      if (item.widget.type !== "todo") fail("toggle_todo applies only to todo widgets.");
      const rows = item.widget.state.rows || [];
      const row = a.row_id != null ? rows.find(r => r.id === a.row_id) : (a.row_index != null ? rows[a.row_index] : null);
      if (!row) fail("Todo row not found.");
      const ctx = ctxFor(work, doc);
      const done = a.done != null ? !!a.done : !SW.checked(work, row, ctx);
      SW.setDone(work, item, row.id, done, ctx);
      const view = SW.view(work, doc, item, ctx);
      if (item.widget.fallback?.type === "text" && view?.fallback?.type === "text") item.text = view.fallback.text;
      Waffle.validate(work, {normalize: false});
      if (a.plan) return {widget_id: item.id, document_id: doc.id, row_id: row.id, done, view, mode: "plan", changes: 1};
      touched();
      return {widget_id: item.id, document_id: doc.id, row_id: row.id, done, view};
    }
    if (action === "remove") {
      const {doc, item} = findWidget(work, a.document_id, a.widget_id);
      if (item.locked === true) fail("Widget " + item.id + " is locked.");
      doc.items = doc.items.filter(i => i !== item);
      Waffle.validate(work, {normalize: false});
      if (a.plan) return {widget_id: item.id, document_id: doc.id, removed: true, mode: "plan", changes: 1};
      touched();
      return {widget_id: item.id, document_id: doc.id, removed: true};
    }
    fail("Unknown notebook_widgets action: " + action);
  }

  function listNotebook(a) {
    const p = project();
    const docId = a.document_id != null ? documentFor(p, a.document_id).id : undefined;
    if (a.item_id != null && !p.documents.some(d => (docId == null || d.id === docId) && (d.items || []).some(i => i.id === a.item_id)))
      fail("item_id " + a.item_id + " is on no " + (docId == null ? "document" : "document " + docId) + ". list_items lists the objects with their IDs.");
    const out = WaffleNotebook.read(p, {docId, itemId: a.item_id, offset: a.offset || 0, limit: Math.min(500, a.limit || 100)});
    const docs = new Map((p.documents || []).map(d => [d.id, d]));
    const extItems = [];
    for (const row of out.rows || []) {
      const item = docs.get(row.docId)?.items?.find(i => i.id === row.itemId);
      if (item?.widget?.type?.startsWith("ext.")) extItems.push({doc_id: row.docId, widget_id: row.itemId});
    }
    return {...out, ext_items: extItems};
  }

  const OPS = {load, model_shape: modelShape, notebook_output_modules: notebookOutputModules, folder_project: (a, body) => need("WaffleMCPFolder", "shell/project-io-staging/folder-project.js").run(a, body),
    constraints: a => need("WaffleConstraints", "packages/drc/constraints.js").headless(a, {project, mutable, board, documentFor, defsOf, touched, page}), via_stubs: viaStubs, drc_waivers: drcWaivers, rule_sets: ruleSets, library_create_footprint: libraryCreateFootprint, library_create_symbol: libraryCreateSymbol,
    library_validate: libraryValidate, library_update_parts: libraryUpdateParts, info, erc, drc, rules_list: rulesList, rule_get: ruleGet, rule_change: ruleChange,
    panelize, fab_file: fabFile, output_jobs: outputJobs, translated_job: translatedJob, fab_done: () => { S.fab = null; return {}; }, bom, bom_optimise: bomOptimise, annotate,
    stackup_get: stackupGet, stackup_change: stackupChange, impedance_plan: impedancePlan, net_lengths: netLengths, matched_lengths: matchedLengths, pour,
    route, autoroute, fanout, replicate_layout: replicateLayout, extract_layout_block: extractLayoutBlock, transplant_layout_block: transplantLayoutBlock, command: editorCommand,
    butter_command:butterCommand, butter_result:butterResult, butter_record:butterRecord,
    ...AUTHOR_OPS, notebook_modules:a=>({kinds:WaffleNotebook.contentKinds([project()],{docId:a.document_id,itemId:a.item_id})}),
    list_notebook: listNotebook, notebook_widgets: notebookWidgets, translate, translate_input: translateInput, translated_text: translatedText, translated_file: translatedFile, render, export_pdf: exportPdf, export_drawing: exportDrawing, drawing_edit: drawingEdit, proposal, save_folder: saveFolder, adopt_revision_store: adoptRevisionStore, commit, commit_butter:commitButter, reset, release, export: exportProject, adopt, apply_proposal:applyProposal, check_proposal: checkProposal};

  const calculationReads=new Map();
  let nextCalculation=0;
  OPS.calculation_cancel = a=>{
    const job=calculationReads.get(a.id);
    if (job) {job.signal.aborted=true;calculationReads.delete(a.id);}
    return {};
  };
  OPS.calculation_result = a=>{
    const job=calculationReads.get(a.id);
    if (!job) return fail("The calculation request is unavailable.");
    if (!job.current()) {OPS.calculation_cancel(a);return fail("The design revision changed during the calculation.");}
    // The standalone JavaScriptCore shell reads RPC frames synchronously.
    // Its embedding API drains after each call, and the Node transport yields below.
    if (!job.done && typeof globalThis.drainMicrotasks==="function") globalThis.drainMicrotasks();
    if (!job.done) return {pendingCalculation:a.id};
    calculationReads.delete(a.id);
    if (job.error) return fail(job.error);
    return job.result;
  };
  OPS.calculate = a => {
    // document_id by ID or name, of the kind the calculation reads (a board for a calculator, else a sheet).
    if (a.document_id != null) a = {...a, document_id: documentFor(project(), a.document_id, a.calculator != null ? "pcb" : "schematic").id};
    if (a.calculator != null) return need("WaffleCalc", "packages/calculators/calculators.js").headless(a, {project, board});
    const engine = need("WaffleCalculations", "packages/calculations/calculations.js"), p = project();
    const documents = p.documents.filter(d => d.kind === "schematic" && (!a.document_id || d.id === a.document_id));
    const revision = S.work ? S.digest + ":" + S.version : S.digest;
    const doc=a.block_id==null ? documents[0] : documents.find(d=>d.items.some(i=>i.id===a.block_id && globalThis.WaffleCalculationRecords.isBlock(i)));
    if (!doc) return fail(a.block_id==null ? "Choose a schematic sheet." : "The calculation block does not exist on the requested sheet.");
    const options={documentId:doc.id,instanceId:a.instance_id,revision};
    function evaluate(countSnapshot) {
      if (a.block_id!=null) {
        const result=engine.evaluateSnapshot(p,{...options,blockId:a.block_id,countSnapshot});
        return {revision,records:result.records};
      }
      return {documentId:doc.id,...engine.evaluateExpressionSnapshot(p,{...options,source:a.expression,countSnapshot})};
    }
    const service=globalThis.WaffleDesignQuery, missing=new Map(), receipts=new Map();
    const key=(source,c)=>JSON.stringify([c.documentId,c.instanceId,source]);
    const result=evaluate((source,c)=>{
      const value=service?.countSnapshot(source,c);
      if (!value || value.complete===false && value.diagnostic?.code==="incomplete") missing.set(key(source,c),{source,context:c});
      else receipts.set(key(source,c),value);
      return value;
    });
    if (!missing.size) return result;
    if (!service) return {loadCalculationQuery:true};
    if (calculationReads.size>=16) return fail("Too many calculation reads are pending.");
    const id=++nextCalculation, version=S.version, current=()=>S.version===version && project()===p;
    const job={done:false,current,signal:{aborted:false}};
    calculationReads.set(id,job);
    (async()=>{
      for (const [k,read] of missing) {
        if (job.signal.aborted || !current()) return fail("The design calculation was cancelled.");
        receipts.set(k,await service.count(read.source,{...read.context,isCurrent:current,signal:job.signal,yieldTask:()=>Promise.resolve()}));
      }
      if (!current()) return fail("The design revision changed during the calculation.");
      return evaluate((source,c)=>receipts.get(key(source,c)));
    })().then(value=>{job.result=value;job.done=true;},error=>{job.error=String(error?.message || error);job.done=true;});
    return {pendingCalculation:id};
  };
  OPS.si_analysis = a => need("WaffleSI", "packages/si/si.js").headless(a, {project, board, defsOf, page}); // SI-lite
  // High-speed suite: xSignals (wizard, classes, pin delays), routing topology, 2D field solver.
  OPS.xsignals = a => need("WaffleXSignals", "packages/pcb-routing/xsignals.js").headless(a, {project, mutable, board, defsOf, touched, page});
  // Signals and tags (signals.js, signals-panel.js; docs/design/signal-model.md §11).
  OPS.signals = a => need("WaffleSignalsPanel", "packages/editor-tools/signals-panel.js").headless(a, {project, mutable, board, touched, page});
  // Route Suggestions (read-only): the best legal completion of a connection and its alternatives, as a proposal plan.
  OPS.suggest_route = a => {
    const E = need("WaffleRouteSuggestEngine", "packages/pcb-routing/route-suggest-engine.js"), p = project(), doc = board(p, a.document_id), defs = defsOf(p);
    const from = endpoint(doc, defs, a.from, "start"), to = endpoint(doc, defs, a.to, "end");
    if (from.net && to.net && from.net !== to.net && a.net == null) fail("The two pads are on different nets (" + from.net + ", " + to.net + ").");
    const net = a.net ?? (from.net || to.net), Hb = globalThis.WaffleRouteHabits;
    let bias = {};
    if (Hb && a.habits !== false) { const rules = WaffleRouter.core.rulesFor(doc, {}, p), layers = E.routingLayers(doc, defs, rules, net), prof = Hb.fromBoard(doc, defs, {project: p}); if (prof.routes >= 3) bias = Hb.bias(prof, Hb.classOf(doc, net, p), layers); }
    const r = effort(WaffleRouter, a, 1500, () => E.suggest(doc, defs, {net, from: from.at, to: to.at, fromLayer: a.layer ? layerNames(doc, defs).read(a.layer) : from.layer || to.layer || "Top", bias, budgetMs: a.time_limit_ms ?? 1500, alternatives: a.alternatives !== 0, shove: a.shove !== false}, {project: p}));
    if (!r.ok) fail("No legal suggestion (" + (r.reason || "blocked") + ").");
    const list = r.alternatives.slice(0, Math.max(1, a.alternatives ?? 4));
    return {document_id: doc.id, net, read_only: true, ms: Math.round(r.ms), alternatives: list.map((x, i) => {
      const plan = E.toPlan(x, {net, makeId: (() => { let n = 0; return () => "suggest-" + i + "-" + (++n); })()});
      return {rank: i + 1, kind: x.kind, label: x.label, length: round(x.length), vias: x.viaCount, bends: x.bends, layers: x.layers, reasons: x.reasons,
        proposal: {add: plan.add, modify: plan.modify, remove: plan.remove}};
    })};
  };
  OPS.topology = a => need("WaffleTopology", "packages/pcb-routing/topology.js").headless(a, {project, mutable, board, defsOf, touched, page});
  // (No board: list_items reads the saved rows itself. inLayerKeys has read the name.)
  OPS.layer_key = a => ({layer: WaffleLayers.key(a.layer) ?? fail('"' + a.layer + '" is no layer. Name one by its key, such as Top, Inner 1, Multi, Silk or Mechanical 2.')});
  OPS.field_solve = a => {
    const FS = need("WaffleFieldSolver", "packages/impedance/field-solver.js"), I = globalThis.WaffleImpedance;
    let geom = {...(a.geometry || {})};
    if (a.document_id != null && !a.layer) board(project(), a.document_id); // refused when it names no board, though only layer reads it
    if (a.layer) {
      const p = project(), doc = board(p, a.document_id), ST = need("WaffleStackup", "packages/pcb-stackup/stackup.js"), layers = ST.get(doc, defsOf(p)).layers;
      const layer = ST.layerNames(doc, defsOf(p)).read(a.layer);
      // (the references are the layers that carry return copper on either side, as si_analysis reads them)
      const copper = ST.referenceCopper(WaffleCopper.regions(doc), doc.items, need("WaffleNetIntent", "packages/insights/net-intent.js").isSupply, doc.outline);
      const g = need("WaffleImpedance", "packages/impedance/impedance.js").geometry(layers, layer, ST.references(layers, layer, copper));
      if (!g) fail("Layer " + a.layer + " has no impedance geometry in the stack-up.");
      geom = {...g, ...geom};
    }
    const plainOf = v => JSON.parse(JSON.stringify(v, (k, x) => ArrayBuffer.isView(x) ? Array.from(x) : x));
    const r = a.target ? FS.synthesize(geom, {target: a.target, vary: a.vary || "w"}) : FS.solve(geom, {quality: a.quality, fGHz: a.f_ghz, roughness: a.roughness, dispersion: a.dispersion});
    let cf = null; try { const c = I?.solve?.(r?.geom || geom); if (c?.ok !== false) cf = {z: c.z, eeff: c.eeff, zdiff: c.zdiff ?? null}; } catch { cf = null; }
    return {geometry: geom, units: {length: "mm", z: "ohm", delay: "ps/mm", loss: "dB/mm"}, result: plainOf(r), closed_form: cf};
  };
  // Signal Integrity extension (extensions/si), headless: the same engine and the same read-only
  // simulation.* API reads the extension uses, with the field solver run synchronously. Read-only.
  OPS.si_simulate = a => {
    const E = need("WaffleSIEngine", "extensions/si/engine.js"), IB = need("WaffleIBIS", "extensions/si/ibis.js"), FS = need("WaffleFieldSolver", "packages/impedance/field-solver.js");
    const p = project(), doc = board(p, a.document_id), defs = defsOf(p);
    const api = need("WaffleAPI", "kernel/runtime/atrium-api.js").headless(p, {documentId: doc.id, extension: {id: "mcp.si", permissions: {"read:project": true}}});
    const call = (m, args) => { const v = api.call(m, args, false); if (v && typeof v.then === "function") fail(m + " needs a module this build did not load."); return v; };
    const sim = call("simulation.get", []), cache = new Map();
    const library = key => { if (!cache.has(key)) { const m = call("simulation.model", [key]); cache.set(key, m ? IB.parse(m.text, {name: m.name}) : null); } return cache.get(key); };
    const mode = a.analysis || a.mode || "transient";
    if (mode !== "prelayout" && !a.topology && (typeof a.net !== "string" || !a.net)) fail("si_simulate needs a net.");
    const freq = Number(a.frequency_mhz) > 0 ? Number(a.frequency_mhz) * 1e6 : 100e6;
    const bitRate = Number(a.bit_rate_gbps) > 0 ? Number(a.bit_rate_gbps) * 1e9 : undefined;
    const corners = Array.isArray(a.corners) && a.corners.length ? a.corners : ["typ", "min", "max"];
    const crosstalk = a.crosstalk !== false && mode !== "prelayout" && !a.topology;
    const gap = Math.min(5, Math.max(0.05, Number(a.gap_mm) || 0.5));
    const solveJobs = jobs => {
      const solved = new Map();
      for (const j of jobs) {
        const r = FS.solve(j.geometry, {quality: j.quality || "normal", fGHz: j.fGHz});
        const out = {ok: r.ok !== false, error: r.error || null};
        for (const k of ["z", "z0", "zodd", "zeven", "zdiff", "zcommon", "eeff", "eeffOdd", "eeffEven", "delay", "kb", "kf", "kfPsPerMm", "alpha_c", "alpha_d", "ms"]) {
          out[k] = Number.isFinite(r?.[k]) ? r[k] : null;
        }
        solved.set(j.key, out);
      }
      return solved;
    };
    const first = a.net ? call("simulation.channel", [a.net, {doc: doc.id, neighbours: crosstalk ? gap + 0.3 : 0}]) : null;
    const recs = first ? [first] : [];
    if (first && mode !== "prelayout" && !a.topology && (first.tracks?.length || !first.pads?.length)) {
      for (let hop = 0, frontier = [first]; hop < 2 && recs.length < 4; hop++) {
        const next = [];
        for (const r of frontier) for (const n of E.seriesNets(r, recs.map(x => x.net))) if (recs.length < 4) { const c = call("simulation.channel", [n, {doc: doc.id}]); recs.push(c); next.push(c); }
        frontier = next;
      }
    }
    let preLayoutSpec = null;
    if (mode === "prelayout" || a.topology) {
      const overrides = {...(a.layer ? {layer: a.layer} : {}), ...(a.width_mm ? {width: a.width_mm} : {}), ...(a.length_mm ? {lengthMM: a.length_mm} : {})};
      const unrouted = first && !first.tracks?.length && first.pads?.length >= 2;
      preLayoutSpec = {
        ...(first || {}),
        ...(a.topology ? (typeof a.topology === "object" ? a.topology : {topology: a.topology}) : unrouted ? {} : {topology: "point-to-point"}),
        ...overrides
      };
    }
    const mateNet = a.mate_net || (mode === "diff" && first ? first.diffPair?.mate : null);
    if (mode === "diff" && !mateNet) fail("Differential simulation needs mate_net or a differential pair on " + (a.net || "the net") + ".");
    const mateRec = mateNet && mateNet !== a.net ? call("simulation.channel", [mateNet, {doc: doc.id}]) : null;
    const {p: plan, preLayout, diffPlan: pd} = E.preparePlan({recs, mateRec, preLayoutSpec, defs, library, assign: sim.assign || {}, driver: a.driver || undefined, rDiff: a.r_diff});
    if (mateNet && !pd) fail("Net " + mateNet + " has no routed tracks.");
    const stimType = mode === "eye" && !a.stimulus ? "prbs7" : (a.stimulus || "rise");
    const opts = {corners, loss: a.loss !== false, crosstalk: crosstalk ? {maxGap: gap, maxVictims: 4} : null,
      stimulus: {type: stimType, freq, bitRate, bits: a.bits, bitCount: a.bit_count}};
    const solved = solveJobs(pd ? E.solveListDiff(pd, opts) : E.solveList(plan, opts));
    const sparamOut = (target, title) => {
      const sp = E.sparameters(target, solved, {zRef: a.z_ref || 50, fMin: (a.f_min_mhz || 10) * 1e6, fMax: (a.f_max_ghz || 10) * 1e9, points: a.f_points || 101});
      const common = {ports: sp.ports, z_ref: sp.zRef, freqs: sp.freqs, ...(a.touchstone ? {touchstone: E.exportTouchstone(sp, title)} : {})};
      return sp.ports === 4
        ? {...common, sdd11_db: sp.sdd11Db, sdd21_db: sp.sdd21Db, scc11_db: sp.scc11Db, scc21_db: sp.scc21Db, scd21_db: sp.scd21Db}
        : {...common, s11_db: sp.s11Db, s21_db: sp.s21Db};
    };
    if (mode === "tdr") {
      const td = E.tdr(plan, solved, {zRef: a.z_ref || 50, rise: (a.rise_ps || 50) * 1e-12, loss: opts.loss});
      return {net: plan.net, mode: "tdr", ...(preLayout ? {pre_layout: true} : {}), z_ref: td.zRef, rise_s: td.rise, flight_s: td.flight, discontinuities: td.discontinuities,
        ...(a.waves ? {t: Array.from(td.t), dist_mm: Array.from(td.distMM), z_ohm: Array.from(td.z)} : {}), units: {time: "s", length: "mm", z: "ohm"}};
    }
    if (mode === "sparam") {
      const sp = sparamOut(pd || plan, pd ? pd.name : plan.net);
      return {...(pd ? {kind: "diff", name: pd.name} : {net: plan.net}), mode: "sparam", ...(preLayout ? {pre_layout: true} : {}), ...sp, units: {frequency: "Hz", magnitude: "dB", z: "ohm"}};
    }
    if (pd) {
      const dr = E.simulateDiff(pd, solved, {...opts, eye: mode === "eye" || !!a.eye});
      const ds = E.summaryDiff(dr, {waves: !!a.waves});
      const out = {kind: "diff", name: ds.name, pos_net: ds.posNet, neg_net: ds.negNet, zdiff: ds.zdiff, zcommon: ds.zcommon,
        coupled_length_mm: ds.coupledLength, skew_mm: ds.skewMM, vdiff: ds.vdiff, r_diff: ds.rDiff, metrics: ds.metrics, eyes: ds.eyes, warnings: ds.warnings,
        ...(ds.waves ? {waves: ds.waves} : {})};
      if (preLayout) out.pre_layout = true;
      if (a.sparam) out.sparam = sparamOut(pd, dr.name);
      out.units = {time: "s", voltage: "V", length: "mm", z: "ohm", frequency: "Hz"};
      return out;
    }
    const res = E.simulate(plan, solved, opts), out = E.summary(res, {waves: !!a.waves});
    if (preLayout) out.pre_layout = true;
    const eye = E.computeEye(res, {eye: mode === "eye" || !!a.eye, waves: !!a.waves});
    if (eye) out.eye = eye;
    if (a.sparam) out.sparam = sparamOut(plan, plan.net);
    if (a.sweep === "series" || a.sweep === "parallel") out.sweep = E.drain(E.sweep(plan, solved, {kind: a.sweep, sim: {...opts, stimulus: {type: "rise"}}}));
    if (a.advise_termination) out.termination_advice = E.adviseTermination(plan, solved, {corners, loss: opts.loss});
    out.units = {time: "s", voltage: "V", length: "mm", z: "ohm"};
    return out;
  };
  OPS.pdn_analyze = a => need("WafflePDN", "packages/pdn/pdn.js").headless(a, {project, board, defsOf, page}); // PDN Analyzer (DC drop)
  OPS.extract_parasitics = a => need("WafflePEEC", "packages/peec/peec.js").headless(a, {project, board, defsOf}); // PEEC Layout Parasitics (R, L, M, SPICE .subckt)
  OPS.emc_screen = a => need("WaffleEMC", "packages/emc/emc.js").headless(a, {project, board, defsOf}); // EMC Geometric Screening (8 quantitative rules)
  OPS.thermal_map = a => need("WaffleThermal", "packages/thermal/thermal.js").headless(a, {project, board, defsOf}); // Temperature Rise Map (estimate)
  OPS.current_capacity_check = a => need("WaffleIPC2152", "packages/thermal/ipc2152.js").headless(a, {project, board, defsOf}); // IPC-2152 current capacity
  OPS.stress_check = a => need("WaffleStress", "packages/stress/stress.js").headless(a, {project, page}); // component stress
  for (const op of ["library_folder_update", "library_import"]) OPS[op] = (a, body) => need("WaffleLibrarySources", "packages/library/library-sources.js").headless(op, a, body, {project, mutable, touched,
    design: (files, existing) => WaffleLibraryHarvest.fresh(WaffleTranslators.import(files, {translator: "altium", role: "harvest"}), existing)}); // folder libraries, library import
  OPS.symbol_from_table = a => need("WaffleSymbolWizard", "packages/library/symbol-wizard.js").headless(a, {project, mutable, touched}); // Symbol Wizard (create_symbol_from_table)
  OPS.footprint_wizard = a => need("WaffleFootprintWizard", "packages/library/footprint-wizard.js").headless(a); // read-only: list / describe / generate / batch
  OPS.generic_part = a => need("WaffleGenericParts", "packages/library/generic-parts.js").headless(a.op, a.args || {}, {project, mutable, touched, afterwards}); // generic parts (place/edit/list_generic_parts)
  OPS.support_place = a => need("WaffleSupportPlace", "packages/pcb-placement/support-placement.js").headless(a, {project, mutable, board, touched}); // sync-placement
  OPS.review_comments = a => need("WaffleReviewComments", "packages/review/review-comments.js").headless(a, {project, mutable, touched, page}); // review comments (review.py)
  for (const op of ["release_plan", "release_run", "release_file", "release_done", "list_releases"]) OPS[op] = a => {
    if (op === "release_plan" || op === "release_run") for (const d of project().documents) if (d.kind === "pcb") measureBodies(project(), d);
    return need("WaffleRelease", "shell/project-io-staging/release.js").headless(op, a, {project, board, dateOf, text, state: S}); // releases (release.js)
  };
  for (const op of ["fab_presets_list", "fab_preset_apply"]) OPS[op] = a => need("WaffleFabPresets", "packages/fab-outputs/fab-presets.js").headless(op, a, {project, mutable, touched}); // fab-presets
  OPS.dfm_check = a => need("WaffleDFM", "packages/dfm-dfa/dfm.js").headless(a, {project}); // fab-presets
  OPS.list_insights = a => need("WaffleInsights", "packages/insights/insights.js").headless(a, {project}); // Design Insights (read-only advice)
  // Unified checks (app/shell/problems-diagnostics/checks.js): view and waive findings from the same batch as run_drc.
  for (const op of ["check", "waive", "waivers"]) OPS[op] = a => {
    const assembly = (p, req) => {
      const H = globalThis.WaffleAssemblyHeadless, AF = globalThis.WaffleAssemblyFindings;
      const space = !AF || AF.wantsSpace(req.checks);
      if (!H?.isReady?.()) throw Object.assign(new AssemblyWanted("The check needs the boards of this product."), {wanted: {variant: req.variant ?? null, space}});
      return H.evaluateForCheck(p, req);
    };
    try {
      return need("WaffleChecks", "shell/problems-diagnostics/checks.js").headless(op, a,
        {project, mutable, touched, drcOf:(doc, options) => drcOf(doc, {...options, antennae:true}), assembly});
    } finally {
      if (globalThis.WaffleAssemblyHeadless?.isReady?.()) globalThis.WaffleAssemblyHeadless.afterCall({project});
    }
  };
  for (const [op, g, f] of [["autoplace", "WaffleAutoplace", "packages/pcb-placement/autoplace.js"], ["route_plan", "WaffleRoutePlanner", "packages/pcb-routing/route-planner.js"], ["plane_plan", "WafflePlanePlanner", "packages/pcb-pours/plane-planner.js"]]) OPS[op] = a => need(g, f).headless(a, {project, mutable, board, defsOf, touched, page}); // AI placement, routing, planes
  OPS.read_netlist = a => {
    const d = need("WaffleNetlistText","packages/eco-netlist/netlist-text.js").compile(project(), {board:a.document_id});
    const lines = d.text.split("\n"); lines.pop();
    const start = Math.min(a.line_offset || 0,lines.length), end = Math.min(start+(a.line_limit ?? lines.length),lines.length);
    const raw = start === 0 && end === lines.length ? d.text : start < end ? lines.slice(start,end).join("\n")+"\n" : "";
    return [{source:d.source, document_id:d.board, scope:d.scope, sheets:d.sheets, counts:d.counts, total_lines:lines.length, next_offset:end < lines.length ? end : null,
      untrusted_design_text:{issues:d.issues.slice(0,100)}}, raw];
  };
  OPS.validate_netlist = (a, body) => {
    const {diagnostics,...summary} = need("WaffleNetlistText","packages/eco-netlist/netlist-text.js").validate(body,{matrix:WaffleERC.settings(project()).matrix});
    // The checks the description names, over the text's non-blank lines; the project is read only for its ERC matrix.
    const checks = ["syntax", "unknown names and pins", "duplicate bindings", "signal legs", "bus cycles", "electrical pin connections"];
    return {...summary, examined:Waffle.examined([], checks, String(body).split("\n").filter(line => line.trim()).length), untrusted_design_text:{diagnostics}};
  };
  // MCP authoring v2, netlists and multi-routing (mcp/authoring.js, app/packages/eco-netlist/netlist.js, app/packages/pcb-routing/multi-route.js).
  for (const op of ["mcad_status", "mcad_import", "mcad_export"]) OPS[op] = (a, body) => {
    wantBodies(project(), project().documents.filter(d => d.kind === "pcb"));
    return need("WaffleMCADHeadless", "packages/mcad-dxf/mcad.js").headless(op, a, {project, mutable, touched, board, defsOf}, body);
  }; // ECAD-MCAD (mcp/mcad.js)
  for (const op of ["assembly_sources", "assembly_more", "assembly_child", "assembly_missing", "assembly_models", "assembly_model", "assembly_enclosure_files", "assembly_enclosure", "assembly_report", "assembly_edit", "assembly_plan", "assembly_release", "assembly_record", "assembly_step"]) OPS[op] = (a, body) =>
    need("WaffleAssemblyHeadless", "packages/assemblies/assembly.js").headless(op, a, {project, mutable, touched, page, scratch, adoptWork, designFiles, state: S}, body); // product assemblies (mcp/assembly.js)
  for (const op of ["find_parts", "add_library_part", "place_part_v2", "connect", "import_netlist", "multi_route", "route_bus"]) OPS[op] = (a, body) => need("WaffleAuthorV2", "authoring.js")
    .headless(op.replace(/_v2$/, ""), a, {project, mutable, touched, afterwards, page, board, defsOf, author: AUTHOR_OPS, endpoint, applyPlan, effort}, body);
  // Number fields an edit reaches are worked out after it, on a detached copy, before it can be reported, proposed or
  // saved. A design without them needs no modules and no call.
  function settlementModules(p) {
    const entries = Array.isArray(p?.numericExpressions) ? p.numericExpressions : [], modules = [];
    if (entries.length) modules.push("numeric-fields");
    if (entries.some(entry => entry?.target?.path?.[0] === "cells")) modules.push("table-data");
    return modules;
  }
  let numericJob;
  // The session as the operation found it whose number fields are being worked out: it did not succeed until they are.
  let owed = null;
  const unsettle = () => { const {work, state} = owed; owed = null; edit.start = work; left = state; restore(work, state); };
  OPS.settlement = ({cancel}={}) => {
    if(cancel) {
      if(numericJob)numericJob.signal.aborted=true;
      numericJob=null;
      if(owed)unsettle();
      return {};
    }
    if(!numericJob) {
      if(!S.work?.numericExpressions?.length)return {};
      const original=S.work,revision=S.version,signal={aborted:false};
      const ops=S.checkedButter?.ops ?? WaffleProposal.diff(S.base,original);
      const copy=JSON.parse(JSON.stringify(original));
      const job=numericJob={signal};
      const finish=error=>{job.done=true;job.error=error && String(error.message || error);};
      need("WaffleNumericFields","packages/calculations/numeric-fields.js").settle(copy,ops,signal).then(changed=>{
        if(signal.aborted || S.work!==original || S.version!==revision)throw Error("The design revision changed during numeric field updates.");
        if(changed) {
          Waffle.validate(copy,{normalize:false});
          S.work=copy;touched();
        } else WaffleNumericFields.copyIssues(copy,original);
      }).then(()=>finish(),finish);
    }
    if(!numericJob.done && typeof globalThis.drainMicrotasks==="function")globalThis.drainMicrotasks();
    if(!numericJob.done)return {pendingNumeric:true};
    const {error}=numericJob;numericJob=null;
    if(error && owed)unsettle();
    return error ? {error} : {};
  };
  // A tool's layers, by any name they go by, as the keys the model holds. A name that is no layer stays for the tool to refuse.
  // (add_items reads its items itself, and tells which names it read.)
  const LAYER_FIELDS = new Set(["layer", "layers", "fromLayer", "toLayer", "hidden_layers", "excluded"]);
  // Tables by layer: the values of a width or pair rule, and the nets of propose_planes.
  const LAYER_TABLES = new Set(["layers", "stackup"]);
  // Tables from one layer to another, and the fields that are layers in the rows of a list.
  const LAYER_MAPS = new Set(["moves", "layer_map"]);
  const LAYER_ROWS = {layers: new Set(["key", "source"]), drill_pairs: new Set(["from", "to"])};
  function inLayerKeys(args, fields = LAYER_FIELDS) {
    const {keyed, readFields} = WaffleLayers;
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "string") { if (fields.has(k)) args[k] = keyed(v); }
      else if (k === "items" || !v || typeof v !== "object") continue;
      else if (Array.isArray(v)) args[k] = fields.has(k) && v.every(l => typeof l === "string") ? [...new Set(v.map(keyed))] : inLayerKeys(v, LAYER_ROWS[k] || fields);
      else if (LAYER_MAPS.has(k)) args[k] = Object.fromEntries(Object.entries(readFields(v, keyed)).map(([from, to]) => [from, keyed(to)]));
      else args[k] = inLayerKeys(LAYER_TABLES.has(k) ? readFields(v, keyed) : v, fields);
    }
    return args;
  }
  // Runs one operation, whatever its name, and ends the edit it made (WaffleCommit). A change that nothing follows (a
  // Butter command, worked out number fields) is judged for locks and the revision. An operation that is refused or throws
  // leaves the session as it was; worked out number fields that are refused take the edit they belong to back with them.
  // What an edit declares automatic is forgotten after it is judged: one that lands between two operations declares it there.
  // (A settlement that needs several calls is judged at its last.)
  function dispatch(fn, args, body, companion) {
    const L = globalThis.Waffle?.locks;
    if (args.include_locked) L.automatic("asked");
    try {
      const out = fn(args, body, companion);
      if (opened) finished();
      else if (S.work && S.work !== edit.start && !edit.judged) {
        const refused = WaffleCommit.judge(keeper, edit.start || S.base);
        if (refused) refuse(refused);
      }
      if (edit.notes.length) (Array.isArray(out) ? out[0] : out).followNotes = edit.notes;
      return out;
    } catch (error) {
      opened = null;
      if (fn === OPS.settlement && owed) unsettle(); else keeper.putBack();
      const released = error.released || WaffleRevisionRecord.refused(error) && (edit.was || edit.start || S.base);
      if (released) return readOnly(released);
      if (error.followModules) return {followModules: error.followModules};
      throw error;
    } finally {
      edit = {start: S.work, after: [], notes: []};
      if (!numericJob) L?.begin();
    }
  }
  function WaffleHeadless(headerText, body, companion) {
    const h = JSON.parse(headerText), fn = OPS[h.op] || fail("Unknown headless operation " + h.op + ".");
    const found = {work: edit.start, state: left}, before=left.version, work = S.work;
    let out;
    try { out = dispatch(fn, inLayerKeys(h.args || {}), body, companion); }
    catch (error) {
      if (error instanceof AssemblyWanted) {
        if (S.work !== work) { S.work = work; touched(); }
        return JSON.stringify({assemblyWanted: error.wanted});
      }
      if (!(error instanceof ModelsWanted)) { S.models.clear(); throw error; }
      if (S.work !== work) { S.work = work; touched(); }
      return JSON.stringify({modelsWanted: error.files});
    }
    left = {version: S.version, checkedButter: S.checkedButter, fab: S.fab};
    if (fn !== modelShape) S.models.clear();
    const [head, raw] = Array.isArray(out) ? out : [out];
    const modules = h.op !== "settlement" && before !== S.version ? settlementModules(S.work) : [];
    if (modules.length) { head.settlementModules = modules; owed = found; }
    else if (h.op !== "settlement") owed = null;
    return raw == null ? Waffle.units.plain(head) : Waffle.units.plain(head) + "\n" + raw;
  }
  // The agent's draft (agent-draft-tools.js) keeps this session: base is its copy of the open design, work what it has
  // changed. own: view, how its reads see the boards (reading), and tell, which hears how far a long route is.
  const draft = {design, asSaved, reading, drcOf, base: () => S.base, again() { S.views.delete(S.base); S.baseCache.clear(); },   // again: the base is viewed anew
    edit(change) { const out = dispatch(() => { change(mutable()); touched(); return {}; }, {}); left = {version: S.version}; return out; },
    hold(base, work, own) {
      if (S.base !== base) S.baseCache.clear();
      Object.assign(S, {base, work, digest: null}, own); edit.start = work; touched(); left = {version: S.version};
    }};
  return Object.assign(WaffleHeadless, {readOnly, draft});
})();

// The stdio host serializes tools. Its control calls never carry command or design data.
globalThis.WaffleHeadlessDiagnostics = (() => {
  let lease, span;
  return function performanceControl(headerText) {
    const {action, outcome, projection} = JSON.parse(headerText), diagnostics = globalThis.WaffleDiagnostics;
    if (action === "start") {
      lease?.stop();
      lease = diagnostics.startPerformance();
      span = undefined;
    } else if (action === "stop") {
      lease?.stop();
      lease = span = undefined;
    } else if (action === "begin") {
      span = diagnostics.performance?.begin("automation", "request");
      return "{}";
    } else if (action === "end") {
      if (outcome === "completed") span?.ready();
      span?.end(outcome);
      span = undefined;
      return "{}";
    }
    const exact = projection === "exact"; // what each tool call made happen, as text, only in the exact form
    return JSON.stringify({...diagnostics.performanceSnapshot({shareable: !exact}), ...(exact && {trace: WaffleTrace.tree()})});
  };
})();

// ---------------------------------------------------------------- scripts
// Runs in its own context, created for one script and then discarded.
// WaffleScripting owns the one job map, and each edit of a script is a commit there. This
// adapter starts through headlessStart and projects the raw settled value through finish
// (WaffleHeadlessScriptTake), so a large project is not parsed twice. The promise
// settles between calls because JavaScriptCore drains microtasks when each API
// call returns.
(() => {
  const lineOf = l => typeof l === "string" ? l : (l.level === "info" || l.level === "log" ? "" : l.level + ": ") + l.text;
  function finish(v) {
    const error = v.ok === false || v.error ? String(v.error?.message || v.error || "The script failed.") : null;
    const head = {log: (v.log || []).map(lineOf), error, result: v.result ?? null};
    if (v.transactions != null) head.transactions = v.transactions;
    if (v.notes?.length) head.notes = v.notes;
    if (v.error?.line) head.line = v.error.line;
    if (v.readOnly) Object.assign(head, WaffleHeadless.readOnly(v.project));
    if (v.ok === true && !error && v.project && v.transactions === 0) head.unchanged = true;
    return error || !v.project || head.unchanged ? JSON.stringify(head) :
      JSON.stringify(head) + "\n" + (typeof v.project === "string" ? v.project : JSON.stringify(v.project));
  }
  globalThis.WaffleHeadlessScriptTake = function(id) {
    const raw = globalThis.WaffleScripting.headlessProject(id);
    if (typeof raw === "string") return raw;
    if (raw?.pending != null) return JSON.stringify({pending: Number(raw.pending)});
    return raw == null ? JSON.stringify({log: [], error: "Unknown script job.", result: null}) : finish(raw);
  };
  globalThis.WaffleHeadlessScript = function(headerText, projectText) {
    const {code, timeoutMs, args = null} = JSON.parse(headerText);
    return globalThis.WaffleHeadlessScriptTake(globalThis.WaffleScripting.headlessStart(JSON.stringify({code, timeoutMs, args}), projectText, finish));
  };
})();

// ---------------------------------------------------------------- Node worker
if (typeof module !== "undefined" && typeof require === "function" && require.main === module) {
  const fs = require("node:fs"), crypto = require("node:crypto");
  const {readFrame, writeExact, NEWLINE} = require("./pipe-frames.js");
  globalThis.crypto ??= crypto.webcrypto;
  const send = writeExact;
  const frames = () => {
    const frame = readFrame();
    if (!frame) return null;
    const args = [frame.slots[0]];
    // An empty before snapshot still occupies its slot when an after snapshot follows it.
    if (frame.lengths[1] || frame.lengths[2]) args.push(frame.slots[1]);
    if (frame.lengths[2]) args.push(frame.slots[2]);
    return {args, large: frame.large};
  };
  try {
    if (Number(process.versions.node.split(".")[0]) < 18) throw Error("Node.js 18 or later is required.");
    if (process.argv[2] === "--translate") {
      const loadMod = file => {
        const mod = require(file);
        if (file.endsWith("cfb.min.js") && mod?.utils?.cfb_new && !globalThis.CFB) globalThis.CFB = mod;
      };
      try {
        const {args} = frames(), request = JSON.parse(args[0]);
        for (const file of request.modules) loadMod(file);
        if (request.args?.direction === "import") {
          globalThis.WaffleHeadless(JSON.stringify({op: "translate_input"}), args.pop());
          globalThis.gc?.();
        }
        const head = globalThis.WaffleHeadless(...args);
        if (request.streamOutput) {
          const {files} = JSON.parse(head);
          send([head, NEWLINE]);
          args.length = 0;
          for (const [index, file] of files.entries()) {
            const part = globalThis.WaffleHeadless(JSON.stringify({op: "translated_file", args: {index}}));
            const bytes = Buffer.from(part.slice(part.indexOf("\n") + 1), file.binary ? "latin1" : "utf8");
            const length = Buffer.allocUnsafe(4);
            length.writeUInt32LE(bytes.length);
            send([length, bytes]);
          }
        } else {
          if (!request.args?.inPieces) send(head);
          else for (;;) {
            const piece = globalThis.WaffleHeadless('{"op":"translated_text"}');
            if (piece.length === 3) break; // "{}" and its line end, then the piece.
            send(piece.slice(3));
          }
        }
      } catch (error) {
        send([JSON.stringify({error: error.message || String(error)}), NEWLINE]);
        process.exitCode = 1;
      }
    } else if (process.argv[2] === "--sandbox") {
      // One script per process, inside a fresh V8 context with a time limit. node:vm is NOT a
      // security boundary: Python refuses this path unless ATRIUM_ALLOW_NODE_SCRIPTS=1, starts Node
      // with its permission model, and kills the process at a wall-clock deadline. Microtasks run
      // inside each runInContext call ("afterEvaluate"), so `await null; for (;;) {}` meets the timeout.
      const vm = require("node:vm"), frame = frames(), request = JSON.parse(frame.args[0]);
      const context = vm.createContext({__waffleUUIDSeed: crypto.randomBytes(10).toString("hex")}, {microtaskMode: "afterEvaluate"}),
        limit = request.timeoutMs || 10000, started = Date.now();
      for (const file of [require.resolve("../app/kernel/trace/kernel-host.js"), require.resolve("../app/kernel/journal/fixed-journal.js"), __filename, ...request.modules]) vm.runInContext(fs.readFileSync(file, "utf8"), context, {filename: file});
      context.__header = frame.args[0]; context.__project = frame.args[1];
      (async () => {
        let text = vm.runInContext("WaffleHeadlessScript(__header, __project)", context, {timeout: limit});
        while (/^\{"pending":/.test(text) && Date.now() - started < limit) {
          await new Promise(resolve => setImmediate(resolve));
          context.__job = JSON.parse(text.split("\n")[0]).pending;
          text = vm.runInContext("WaffleHeadlessScriptTake(__job)", context, {timeout: Math.max(1, limit - (Date.now() - started))});
        }
        if (/^\{"pending":/.test(text)) text = JSON.stringify({log: [], error: "The script did not finish within its time limit.", result: null});
        return text;
      })().then(text => send([JSON.stringify({text}), NEWLINE]), error => {
        const message = /timed out/i.test(error?.message) ? "The script exceeded its time limit of " + limit / 1000 + " s." : error?.message || String(error);
        send([JSON.stringify({error: message}), NEWLINE]);
      });
    } else {
      const loaded = new Set();
      // The ordinary reader uses a blocking pipe. Yield between polls so an exact
      // design count can finish its bounded batches in this same read-only session.
      async function serve() {
        let frame;
        while ((frame = frames())) {
          let line, pending=false;
          try {
            const request = JSON.parse(frame.args[0]);
            for (const file of request.modules || []) if (!loaded.has(file)) {
              const mod = require(file);
              if (file.endsWith("cfb.min.js") && mod?.utils?.cfb_new && !globalThis.CFB) globalThis.CFB = mod;
              loaded.add(file);
            }
            const fn = globalThis[request.entry || "WaffleBoardReport"];
            const text = fn(...frame.args);
            pending = request.entry==="WaffleHeadless" && /^\{"pending[A-Z]/.test(text);
            line = request.entry === "WaffleBoardReport" || !request.entry ? '{"result":' + text + "}" : JSON.stringify({text});
          } catch (error) { line = JSON.stringify({error: error.message || String(error)}); }
          if (frame.large) { frame.args.length = 0; global.gc?.(); }
          send([line, NEWLINE]);
          if (pending) await new Promise(resolve=>setImmediate(resolve));
        }
      }
      serve().catch(error=>{process.stderr.write(error?.message || String(error));process.exitCode=1;});
    }
  } catch (error) { process.stderr.write(error?.message || String(error)); process.exitCode = 1; }
}
