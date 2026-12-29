"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// Project members project to the editor's existing typed model. Filesystem grants belong to callers.
globalThis.WaffleFormat2Model = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, F = G.WaffleFormat2, V = G.WaffleFormat2Values, U = G.WaffleFormat2Units;
  if (!G.WaffleOrderKeys && typeof require === "function") require("../../shared/encoding-crypto/order-keys.js");
  if (!G.WaffleOrderKeys && typeof importScripts === "function") importScripts("../../shared/encoding-crypto/order-keys.js");
  if (!G.WaffleCopper && typeof require === "function") require("../geometry/copper.js");
  if (!G.WaffleCopper && typeof importScripts === "function") importScripts("../../kernel/geometry/copper.js");
  if (!G.WaffleRevisionRecord && typeof require === "function") require("../records/revision-record.js");
  if (!G.WaffleRevisionRecord && typeof importScripts === "function") importScripts("../../kernel/records/revision-record.js");
  if (!G.WaffleLayers && typeof require === "function") require("../model/layers.js");
  if (!G.WaffleLayers && typeof importScripts === "function") importScripts("../../kernel/model/layers.js");
  const Layers = G.WaffleLayers;
  const FORMAT = F.FORMAT, EDITOR_FORMAT = "1.5";
  const ITEM_KINDS = new Set(["part", "wire", "track", "graphic", "label", "netlabel", "junction", "via", "pad",
    "polygon", "power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image",
    "compilemask", "blanket",
    "frame", "richtext", "math", "calculation", "widget", "imageMarkup", "notesLayer", "sticky", "callout", "reviewItem", "inkStroke"]);
  const TABLE_ROWS = ["notebookTable","tableRow","tableColumn","tableCell","tableMerge"];
  const tableItem = item => item?.kind === "textframe" && item.widget?.type === "table" && item.widget.state?.tableVersion === 1;
  function tableFormat() {
    if (!G.WaffleTableFormat && typeof importScripts === "function") importScripts("../../kernel/records/table-data.js","../../kernel/records/table-format.js");
    if (!G.WaffleTableFormat && typeof require === "function") { require("../records/table-data.js"); require("../records/table-format.js"); }
    if (!G.WaffleTableFormat) fail("Load the notebook.table.v1 table reader.");
    return G.WaffleTableFormat;
  }
  const PROJECT_RECORDS = new Set(["document", "library", "layoutBlock", "importIndex", "release", "projectSetting",
    "rule", "signal", "tag", "variant", "bomView", "outputJob", "reviewThread", "reviewReply",
    "link", "linkAnchor", "savedQuery", "savedView", "slide", "datasheetRef", "datasheetAnnotation"]);
  const DOCUMENT_RECORDS = new Set([...ITEM_KINDS, "documentSettings", "panelCell", "drawingView", "drawingDimension",
    "boardBody", "modelAlias", "layer", "copperRegion"]);
  const LIBRARY_RECORDS = new Set(["librarySettings", "pin", "pad", "shape", "boardBody", "modelAlias"]);
  const BLOCK_RECORDS = new Set([...ITEM_KINDS, "blockSettings", "blockLibrary"]);
  const SNAPSHOT_RECORDS = new Set(["snapshotMember", "snapshotModel"]);
  const known = {project: PROJECT_RECORDS, schematic: new Set([...DOCUMENT_RECORDS,...TABLE_ROWS]), pcb: DOCUMENT_RECORDS, drawing: DOCUMENT_RECORDS,
    panel: DOCUMENT_RECORDS, library: LIBRARY_RECORDS, block: BLOCK_RECORDS, snapshot: SNAPSHOT_RECORDS};
  const SOURCE_DOCUMENT = new Set(["sourceName", "sourceEncoding", "sourceSha256", "sourceProject", "sourceRules",
    "sourceRuleChecks", "sourceRuleLayers", "sourceClasses", "kicadUuid", "kicadInstances", "kicadInstanceList", "importPlaceholder"]);
  const SOURCE_ITEM = new Set(["sourceRecord", "sourcePourOver", "schSource", "altiumSourceId", "altiumSourcePath", "kicadSourceId", "kicadPath",
    "kicadPaths", "kicadUuid", "sourceDrillTool"]);
  const LOCAL = new Set(["ui", "view", "history", "activeVariant", "variantApplied", "atriumCompat", "layerSpellings"]);
  const MEDIA = Object.freeze({snapshot: "application/vnd.waffle.snapshot+jsonl", text: "application/vnd.waffle.records+jsonl",
    step: "model/step", revisionChunks: "application/vnd.waffle.revision-chunks+gzip"});
  const IMAGE_MEDIA = new Set(["image/heic", "image/jpeg", "image/png", "image/webp", "image/svg+xml", "image/gif"]);
  const IMAGE_EXT = Object.freeze({"image/heic": "heic", "image/jpeg": "jpg", "image/png": "png",
    "image/webp": "webp", "image/svg+xml": "svg", "image/gif": "gif"});
  const object = value => !!value && typeof value === "object" && !Array.isArray(value);
  function clone(value, key = "", unwrapped = false) {
    if (!unwrapped && value !== null && typeof value === "object" && typeof value.toJSON === "function") value = value.toJSON(key);
    if (value instanceof Number || value instanceof String || value instanceof Boolean) value = value.valueOf();
    if (value === null || typeof value !== "object") return typeof value === "number" ? (!Number.isFinite(value) ? null : value === 0 ? 0 : value) : value;
    if (Array.isArray(value)) {
      const n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) {
        let v = value[i];
        if (typeof v === "number") { out[i] = !Number.isFinite(v) ? null : v === 0 ? 0 : v; continue; }
        if (typeof v === "string" || typeof v === "boolean" || v === null) { out[i] = v; continue; }
        if (v === undefined || typeof v === "function" || typeof v === "symbol") { out[i] = null; continue; }
        if (typeof v.toJSON === "function") v = v.toJSON(String(i));
        out[i] = v === undefined || typeof v === "function" || typeof v === "symbol" ? null : clone(v, "", true);
      }
      return out;
    }
    const out = {}, keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      let v = value[k];
      if (v !== null && typeof v === "object" && typeof v.toJSON === "function") v = v.toJSON(k);
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      if (k === "__proto__") Object.defineProperty(out, k, {value: clone(v, "", true), writable: true, enumerable: true, configurable: true});
      else out[k] = clone(v, "", true);
    }
    return out;
  }
  const encodeText = text => new TextEncoder().encode(text);
  const typed = (kind, id, extra = {}) => ({...extra, kind, formatVersion: FORMAT, id});
  function fail(message) { throw new F.FormatError("invalid-model", message); }
  function missing(path) { throw new F.FormatError("missing-member", "Missing project member " + path + "."); }
  function fields(value, excluded) {
    if (Object.hasOwn(value, "__proto__")) return Object.fromEntries(Object.entries(value).filter(([key]) => !excluded.has(key)));
    const out = {}, keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) { const key = keys[i]; if (!excluded.has(key)) out[key] = value[key]; }
    return out;
  }
  function readOptions(kind, id, features) { return {kind, id, features, knownKinds: known[kind], nativeField: V.nativeField}; }
  function parse(bytes, options = {}) {
    return F.parse(bytes, {...options, kindsByFile: known, nativeField: V.nativeField});
  }

  const LINK_MAPS = [["links", "link"], ["linkAnchors", "linkAnchor"]];
  function linkValue(kind, value, id, reading = false) {
    if (!G.WaffleLinkRecord && typeof importScripts === "function") importScripts("../../kernel/records/link-record.js");
    // @ts-ignore CommonJS readers use the same record contract as the worker.
    if (!G.WaffleLinkRecord && typeof require === "function") require("../records/link-record.js");
    const L = G.WaffleLinkRecord;
    if (!object(value) || value.id !== id) fail("Invalid native " + kind + " identity.");
    let record = value;
    if (reading) {
      const {id, source, target, label, documentId, ownerId, terminal, terminalId} = value;
      if (kind === "link" && object(source) && object(target)) {
        const select = (value, names) => Object.fromEntries(names.filter(name => Object.hasOwn(value, name)).map(name => [name, value[name]]));
        record = {id, source:select(source, ["objectId", "documentId", "kind"]),
          target:select(target, ["projectId", "objectId", "fragment"]), ...(label !== undefined && {label})};
      } else if (kind === "linkAnchor") {
        record = {id, kind:value.kind, documentId, ownerId, ...(terminal !== undefined && {terminal}),
          ...(terminalId !== undefined && {terminalId})};
      }
    }
    if (!(kind === "link" ? L.validRecord(record) : L.validAnchor(record))) fail("Invalid native " + kind + " record.");
    return record;
  }

  const absent = Symbol();
  const has = (value, key) => value != null && Object.hasOwn(value, key);
  const get = (value, key) => has(value, key) ? value[key] : absent;
  const projectedRecord = (file, id, raw = file.get(id)) => file.hasRetainedSyntax?.(id) ? file.projectRecord(id) : raw;
  function compatibility(file) {
    return {readOnly:file.header.formatVersion,
      ...(file.unsupportedFeatures?.length ? {unsupportedFeatures:file.unsupportedFeatures} : {})};
  }
  function sameNativeValue(a, b) {
    if (a === b) return true;
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!sameNativeValue(a[i], b[i])) return false;
      return true;
    }
    if (!object(a) || !object(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!has(b, key) || !sameNativeValue(a[key], b[key])) return false;
    }
    return true;
  }
  // Apply only semantic changes to the prior native value. Typed projections can
  // supply a display default or omit fields such as annotations on an asset reference.
  function retainedValue(raw, before, after) {
    if (before === after) return raw;
    if (object(raw) && object(before) && object(after)) {
      const rawKeys = Object.keys(raw);
      if (rawKeys.length === 1 && rawKeys[0] === "$number" && has(before, "$number") && has(after, "$number") &&
          typeof raw.$number === "string" && typeof before.$number === "string" && typeof after.$number === "string" &&
          Object.keys(before).length === 1 && Object.keys(after).length === 1) {
        return before.$number === after.$number ? raw : after;
      }
      const keys = new Set([...rawKeys, ...Object.keys(before), ...Object.keys(after)]);
      const out = {};
      let same = true, kept = 0;
      for (const key of keys) {
        const previous = get(raw, key), requested = get(after, key);
        if (previous !== absent && key.startsWith("x-")) {
          if (requested !== absent && !sameNativeValue(get(before, key), requested)) {
            throw new F.FormatError("read-only-format", "This extension value requires its own reader.");
          }
          out[key] = previous; kept++;
        } else {
          const value = retainedValue(previous, get(before, key), requested);
          if (value !== absent) {
            if (key === "__proto__") Object.defineProperty(out, key, {value, writable: true, enumerable: true, configurable: true});
            else out[key] = value;
            kept++;
            if (previous === absent || !Object.is(value, previous)) same = false;
          } else if (previous !== absent) same = false;
        }
      }
      return same && kept === rawKeys.length ? raw : out;
    }
    if (Array.isArray(raw) && Array.isArray(before) && Array.isArray(after) && raw.length === before.length) {
      const len = before.length;
      let hasObjects = false, allHaveId = len > 0;
      for (let i = 0; i < len; i++) {
        const item = before[i];
        if (item !== null && typeof item === "object") {
          hasObjects = true;
          if (typeof item.id !== "string") allHaveId = false;
        } else allHaveId = false;
      }
      if (!hasObjects) {
        if (after.length !== len) return after;
        let first = -1;
        for (let i = 0; i < len; i++) if (before[i] !== after[i]) { first = i; break; }
        if (first < 0) return raw;
        const out = new Array(len);
        for (let i = 0; i < first; i++) out[i] = raw[i];
        for (let i = first; i < len; i++) out[i] = before[i] === after[i] ? raw[i] : after[i];
        return out;
      }
      if (allHaveId && after.every(item => typeof item?.id === "string")) {
        const indexes = new Map();
        for (let i = 0; i < len; i++) indexes.set(before[i].id, i);
        if (indexes.size === len) {
          return after.map(item => {
            const index = indexes.get(item.id);
            return index === undefined ? item : retainedValue(raw[index], before[index], item);
          });
        }
      }
      if (after.length === len) {
        let same = true;
        const out = new Array(len);
        for (let i = 0; i < len; i++) {
          const v = retainedValue(raw[i], before[i], after[i]);
          out[i] = v;
          if (!Object.is(v, raw[i])) same = false;
        }
        return same ? raw : out;
      }
    }
    return sameNativeValue(before, after) ? raw : after;
  }
  function retainedRows(file, before, after) {
    const baseline = new Map(before.map(row => [row.id, row]));
    const ids = new Set(), put = [];
    for (const row of after) {
      ids.add(row.id);
      const raw = file.get(row.id), old = baseline.get(row.id);
      const retained = old && raw ? retainedValue(raw, old, row) : row;
      if (!sameNativeValue(raw, retained)) put.push(retained);
    }
    return {put, remove:before.filter(row => !ids.has(row.id) && !file.isOpaque(row.id)).map(row => row.id)};
  }

  const between = (before, after = null) => G.WaffleOrderKeys.between(before, after);
  const initialOrder = n => G.WaffleOrderKeys.spread(n);
  const validOrder = value => typeof value === "string" && /^[0-9A-Za-z]*[1-9A-Za-z]$/.test(value);
  const ordered = (a, b) => F.compare(a.order ?? "", b.order ?? "") || F.compare(a.id, b.id);
  function uuidAllocator() {
    if (!G.WaffleUUID && typeof importScripts === "function") importScripts("../../shared/encoding-crypto/uuid-v7.js");
    // @ts-ignore CommonJS callers load the same allocator as the editor and worker.
    if (!G.WaffleUUID && typeof require === "function") require("../../shared/encoding-crypto/uuid-v7.js");
    return G.WaffleUUID;
  }
  // While a revision's snapshot is written (revisionFiles), an ID the writer allocates is derived from its owner and how
  // many that owner allocated before, in the UUIDv7 form: the same design writes the same bytes, so an unchanged member
  // stores no new chunk, in any window or process.
  let seededIds = null;
  const derivedId = text => {
    const h = F.sha256(new TextEncoder().encode(text));
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-7" + h.slice(13, 16) + "-" + (8 | parseInt(h[16], 16) & 3).toString(16) + h.slice(17, 20) + "-" + h.slice(20, 32);
  };
  function seededId() {
    const owner = seededIds.owner ?? "", n = (seededIds.counts.get(owner) || 0) + 1;
    seededIds.counts.set(owner, n);
    return derivedId("waffle-revision-id\0" + owner + "\0" + n);
  }
  // The working revision's setting row: one per project, so its ID is derived from the manifest's, and a snapshot
  // (withRevisionRecord), the save that follows, the app and MCP all give it the same one.
  const revisionSettingId = manifestId => derivedId("waffle-revision-setting\0" + manifestId);
  // Newly created project settings derive a deterministic ID from the manifest and key so two branches adding the
  // same setting share one record ID (existing saved IDs and revisionSettingId are preserved).
  const projectSettingId = (manifestId, key) => derivedId("waffle-project-setting\0" + manifestId + "\0" + key);
  // IDs a planned save allocates for new records, by scope (an owner, a project setting) and the order drawn there,
  // kept by the planner's caller from one plan to the next until a save writes them (withIdMemo): a revision's
  // snapshot, planned and not written, and the save that follows give a new record the same ID.
  let idMemo = null;
  function withIdMemo(memo, fn, drawn = new Map()) {
    const was = idMemo;
    idMemo = memo ? {memo, drawn} : null;
    try { return fn(); } finally { idMemo = was; }
  }
  function newRecordId(scope) {
    if (seededIds) return seededId();
    if (!idMemo || scope == null) return uuidAllocator().next();
    const n = idMemo.drawn.get(scope) || 0, list = idMemo.memo.get(scope) || [];
    idMemo.drawn.set(scope, n + 1); idMemo.memo.set(scope, list);
    return list[n] ??= uuidAllocator().next();
  }
  function idPool(taken = [], scope) {
    const ids = new Set(taken);
    return (preferred, at = scope) => {
      let id = preferred;
      while (!id || ids.has(id)) id = newRecordId(at);
      ids.add(id);
      return id;
    };
  }
  function legacyIds(document, id) {
    return [id, ...document.items.map(item => item.id).filter(Boolean)];
  }
  // A path component the portable path check accepts: unsafe characters become "-" and the
  // 64-character cut can end in a dot or space, which Windows drops, so trim after cutting too.
  // The cut never separates a mark, joiner, variation selector or skin tone from its character, nor the two
  // letters of a flag, so the shortened name does not read as a different one.
  const joins = /^[\p{M}‌‍︀-️\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]$/u, flagLetter = /^[\u{1f1e6}-\u{1f1ff}]$/u;
  function cut(text, limit) {
    const points = Array.from(text);
    if (points.length <= limit) return text;
    let end = limit;
    while (end > 0 && (joins.test(points[end]) || points[end - 1] === "‍")) end--;
    let flags = 0;
    while (flags < end && flagLetter.test(points[end - 1 - flags])) flags++;
    if (flags % 2 && flagLetter.test(points[end] || "")) end--;
    return points.slice(0, end).join("");
  }
  function namePart(name, fallback) {
    const trim = text => text.trim().replace(/[. ]+$/, "");
    const safe = trim(String(name || "").normalize("NFC").replace(/[\\/<>:"|?*\u0000-\u001f\u007f-\u009f\ud800-\udfff]/gu, "-"));
    const candidate = trim(cut(safe, 64)) || fallback;
    try { return F.portablePath(candidate); }
    catch { return F.portablePath("_" + candidate); }
  }
  function pathPool(reserved = []) {
    const seen = new Set(reserved.map(F.pathKey));
    return (directory, name, suffix) => {
      const stem = namePart(name, "Untitled");
      let path = directory + stem + suffix;
      for (let n = 2; seen.has(F.pathKey(path)); n++) path = directory + stem + " (" + n + ")" + suffix;
      seen.add(F.pathKey(path));
      return F.portablePath(path);
    };
  }
  const pathStem = (path, suffix) => path.split("/").at(-1).slice(0, -suffix.length);
  function byteView(bytes) {
    if (!ArrayBuffer.isView(bytes) && !(bytes instanceof ArrayBuffer)) fail("Expected binary asset bytes.");
    return bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  function assetRef(value) {
    if (!object(value) || typeof value.mediaType !== "string" || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(value.mediaType) ||
        !Number.isSafeInteger(value.byteLength) || value.byteLength < 0) fail("Invalid native asset reference.");
    return Object.freeze({sha256: F.checkDigest(value.sha256), mediaType: value.mediaType, byteLength: value.byteLength});
  }
  function imageRef(value) {
    const ref = assetRef(value);
    if (!IMAGE_MEDIA.has(ref.mediaType)) fail("The image reference requires an image payload.");
    return ref;
  }
  const assetPath = ref => "assets/" + assetRef(ref).sha256;
  function modelRef(value) {
    if (!object(value) || value.mediaType !== MEDIA.step || !Number.isSafeInteger(value.byteLength) || value.byteLength < 1) fail("Invalid native model reference.");
    return Object.freeze({sha256: F.checkDigest(value.sha256), mediaType: value.mediaType, byteLength: value.byteLength});
  }
  const modelPath = ref => "models/" + modelRef(ref).sha256 + ".step.gz";

  function base64(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) fail("Invalid base64 asset bytes.");
    try { return G.WaffleBase64.decode(text); } catch { fail("Invalid base64 asset bytes."); }
  }
  function attach(state, input, mediaType) {
    if (!state) fail("Import or stage the attachment before saving its reference.");
    const bytes = byteView(input), ref = assetRef({sha256: F.sha256(bytes), mediaType, byteLength: bytes.length});
    const path = assetPath(ref);
    if (!state.payloads.has(path)) state.payloads.set(path, {path, ref, bytes, sha256: ref.sha256});
    return ref;
  }
  function attachedModel(state, input) {
    if (!state) fail("Stage the model before saving a new model reference.");
    const bytes = byteView(input);
    const ref = modelRef({sha256: F.sha256(bytes), mediaType: MEDIA.step, byteLength: bytes.length});
    const path = modelPath(ref);
    if (!state.models.has(path)) state.models.set(path, {path, ref, raw: bytes});
    return ref;
  }
  // Bytes a design holds only in memory, each as its reference names it: a model as its STEP text, which its writer
  // compresses. heldBytes lists what a write staged; stageHeld stages what a revision kept (revision-store.js revisionAssets).
  const heldBytes = ({payloads, models}) => [...payloads.values(), ...models.values()].map(({path, ref, bytes, raw}) =>
    ({path, mediaType: ref.mediaType, bytes: raw ?? bytes}));
  function stageHeld(state, held) {
    for (const {mediaType, data} of Object.values(object(held) ? held : {}))
      if (mediaType === MEDIA.step) attachedModel(state, base64(data)); else attach(state, base64(data), mediaType);
  }
  function legacyZlib(text) {
    const bytes = base64(text);
    if (G.WaffleFormat2Models?.inflateLegacy) return G.WaffleFormat2Models.inflateLegacy(bytes);
    if (!G.WaffleZip && typeof importScripts === "function") importScripts("../../shared/encoding-crypto/zip.js");
    if (!G.WaffleZip?.inflate || bytes.length < 6 || (bytes[0] & 15) !== 8 ||
        (bytes[0] * 256 + bytes[1]) % 31 !== 0 || (bytes[1] & 32) !== 0) fail("Invalid legacy compressed STEP payload.");
    const raw = G.WaffleZip.inflate(bytes.subarray(2, -4), 0, 32 * 1024 * 1024);
    let a = 1, b = 0;
    for (const v of raw) { a = (a + v) % 65521; b = (b + a) % 65521; }
    if (((b << 16 | a) >>> 0) !== new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(bytes.length - 4)) {
      fail("The legacy model checksum is invalid.");
    }
    return raw;
  }
  function imageAsset(item, state) {
    if (typeof item.src !== "string") fail("The image has no retained bytes.");
    const data = /^data:(image\/(?:png|jpe?g|gif|webp|svg\+xml|heic));base64,(.*)$/i.exec(item.src);
    if (!data) fail("Unsupported legacy inline image.");
    const raw = base64(data[2]);
    const declared = data[1].toLowerCase().replace("image/jpg", "image/jpeg");
    let info;
    if (!G.WaffleNotebookImageFormat && typeof importScripts === "function") {
      try { importScripts("../../shared/parsers/notebook-image-format.js"); } catch { /* This runtime can preserve an uninspected original. */ }
    }
    try { info = G.WaffleNotebookImageFormat?.info(raw); } catch { /* Keep the raw legacy payload with unavailable extent. */ }
    const mediaType = IMAGE_MEDIA.has(info?.mediaType) ? info.mediaType : declared;
    const name = [item.name, item.sourceName, item.file].find(value => typeof value === "string" && value.trim());
    const basename = name?.split(/[\\/]/).at(-1).replace(/[\u0000-\u001f]/g, "").trim();
    return {asset: attach(state, raw, mediaType), name: basename || "Image." + IMAGE_EXT[mediaType],
      ...(info?.extent ? {extent: info.extent} : {})};
  }
  function modelFor(value, state, blobs, local) {
    if (value.model) return modelRef(value.model);
    if (state?.valuesOnly) return undefined; // quantize reads numbers: it stages no model payload.
    if (typeof value.stepText === "string" && value.stepText.length) return attachedModel(state, encodeText(value.stepText));
    if (typeof value.zlib === "string" && value.zlib.length) return attachedModel(state, legacyZlib(value.zlib));
    if (value.sha256 && typeof blobs?.[value.sha256]?.stepText === "string") {
      return attachedModel(state, encodeText(blobs[value.sha256].stepText));
    }
    if (typeof value.assetId === "string") return local?.(value.assetId);
    return undefined;
  }
  // A model's file is stored by name: a path names a disk the next reader does not have. A reference through
  // KiCad's model folder variable (${KICAD8_3DMODEL_DIR}/Lib.3dshapes/R.step) names no disk and is the only
  // way to find the model again, so it is kept whole, with forward slashes.
  const VARIABLE_FILE = /^\$\{KICAD[0-9]*_3DMODEL_DIR\}(?:\/(?!\.)[^/<>:"|?*$\u0000-\u001f\u007f]+)+$/i;
  const modelFile = file => {
    const whole = file.length <= 2100 ? file.replace(/\\/g, "/") : "";
    return VARIABLE_FILE.test(whole) ? whole : file.split(/[\\/]/).at(-1);
  };
  function modelLink(value, state, blobs) {
    const data = fields(value, new Set(["sha256", "stepText", "zlib", "assetId", "model", "checksum"]));
    const model = modelFor(value, state, blobs);
    if (model) data.model = model;
    else if (state && typeof data.file === "string" && data.file) {
      state.modelDiagnostics.push({name: data.file.split(/[\\/]/).at(-1), reason: "Missing model payload."});
    }
    if (typeof data.file === "string") data.file = modelFile(data.file);
    return data;
  }
  function resolveAliases(models, state, blobs) {
    const items = new Map(models.map(entry => [entry.id, entry])), resolved = new Map(), active = new Set();
    function resolve(id) {
      if (resolved.has(id)) return resolved.get(id);
      const entry = items.get(id);
      if (!entry || active.has(id)) return undefined;
      active.add(id);
      const ref = modelFor(entry, state, blobs, resolve);
      active.delete(id);
      resolved.set(id, ref);
      return ref;
    }
    return models.map(entry => {
      const alias = fields(entry, new Set(["sha256", "stepText", "zlib", "assetId", "model", "checksum"]));
      const model = resolve(entry.id);
      if (typeof alias.file === "string") alias.file = modelFile(alias.file);
      if (!model && state && alias.file) state.modelDiagnostics.push({id: alias.id, name: alias.file.split("/").at(-1), reason: "Missing model payload."});
      return model ? {...alias, model} : alias;
    });
  }
  function residualFingerprint(owner, id, property, value) {
    return F.sha256(encodeText(F.canonical({owner, id, property, value})));
  }
  function residual(state, owner, id, recordKind) {
    if (!state?.trackResiduals) return undefined;
    const report = (path, quantity, unit, value, number, physicalKind) => {
      // An import keeps the numbers themselves, in one block (quantize).
      if (state.exact) return state.exact.add(owner, id, recordKind, path, number, physicalKind);
      if (U.sweepRounding(path.at(-1), quantity)) return;
      const property = U.pointer(path);
      state.residuals.push({owner, id, recordKind, property, unit, nativeValue: value, ...quantity,
        fingerprint: residualFingerprint(owner, id, property, value)});
    };
    report.numberOnly = !!state.exact; // format-2-values.js physical
    return report;
  }
  // The exporter supplies the actual native scalar and the unit of its typed field.
  // The exact fraction is in translated units, before the writer's target transform.
  // Legacy proofs without a kind require independent source-kind evidence from the writer.
  function restoreResidual(current, proof) {
    if (!object(current) || !object(proof)) return null;
    const {owner, id, recordKind, property, value, unit} = current;
    if (typeof owner !== "string" || !owner || typeof id !== "string" || !id ||
        typeof property !== "string" || !property.startsWith("/") || /~(?![01])/.test(property) ||
        (unit !== "nm" && unit !== "nanodeg") || !Number.isSafeInteger(value) ||
        proof.owner !== owner || proof.id !== id || proof.property !== property || proof.unit !== unit ||
        proof.nativeValue !== undefined && proof.nativeValue !== value) return null;
    if (proof.recordKind !== undefined &&
        (typeof proof.recordKind !== "string" || !proof.recordKind || proof.recordKind !== recordKind)) return null;
    if (typeof proof.numerator !== "string" || !/^-?[1-9]\d{0,2047}$/.test(proof.numerator) ||
        typeof proof.denominator !== "string" || !/^[1-9]\d{0,2047}$/.test(proof.denominator)) return null;
    if (proof.fingerprint !== residualFingerprint(owner, id, property, value)) return null;
    const whole = BigInt(value), offset = BigInt(proof.numerator), denominator = BigInt(proof.denominator);
    const twice = offset < 0n ? -2n * offset : 2n * offset;
    if (twice > denominator || twice === denominator && whole % 2n !== 0n) return null;
    return {unit, numerator: String(whole * denominator + offset), denominator: proof.denominator};
  }
  const itemEnvelope = new Set([...SOURCE_ITEM, "id", "kind", "order"]); // What an item record keeps outside its value, or not at all.
  const placedEnvelope = new Set([...itemEnvelope, "x", "y"]); // One with a point keeps it as at.
  const hasModelPayload = m => object(m) && (typeof m.stepText === "string" || typeof m.zlib === "string" || typeof m.sha256 === "string" || object(m.model));
  function itemRecord(item, owner, order, state, prior, blobs) {
    if (tableItem(item) && Array.isArray(item.widget.state.rows)) fail("A full table needs its guarded native schematic records.");
    if (!item || typeof item.id !== "string" || !item.id || !ITEM_KINDS.has(item.kind)) fail("Invalid editor item identity.");
    const hasPoint = !["image", "imageMarkup"].includes(item.kind) && Number.isFinite(item.x) && Number.isFinite(item.y);
    const out = fields(item, hasPoint ? placedEnvelope : itemEnvelope);
    let kind = item.kind;
    if (kind === "part" && state && hasModelPayload(out.model3d)) out.model3d = modelLink(out.model3d, state, blobs);
    if (kind === "offsheet" && out.io === "unspecified") delete out.io;
    if (kind === "imageMarkup") {
      // The markup editor already supplies oriented UV integer coordinates and widths.
      return {...out, kind, id: item.id, ...(order ? {order} : {})};
    }
    if (kind === "textframe") {
      const modes = [item.math === true, object(item.richText), object(item.widget), object(item.calculation), item.role === "frame"];
      if (modes.filter(Boolean).length > 1) fail("A text frame has incompatible notebook content.");
      if (modes[0]) {
        kind = "math";
        out.tex = item.text;
        if (out.size !== undefined) out.em = U.length(out.size).value;
        delete out.size;
        delete out.text;
        delete out.math;
      } else if (modes[1]) kind = "richtext";
      else if (modes[2]) kind = "widget";
      else if (modes[3]) kind = "calculation";
      else if (modes[4]) {
        kind = "frame";
        out.name = item.text;
        delete out.text;
        delete out.role;
      }
    }
    if (kind === "image") {
      if (item.asset) out.asset = imageRef(item.asset);
      else if (state) Object.assign(out, imageAsset(item, state));
      else out.asset = prior?.asset;
      if (!out.asset) fail("The image needs a staged asset.");
      delete out.src;
      delete out.sourceName;
      delete out.file;
    }
    const onResidual = residual(state, owner, item.id, kind);
    let ink;
    if (kind === "inkStroke" && Array.isArray(out.points)) {
      ink = out.points.map(([x, y, pressure]) => {
        if (!Number.isInteger(pressure) || pressure < 0 || pressure > 255) fail("Invalid ink pressure.");
        return [...V.point(x, y, onResidual), pressure];
      });
      delete out.points;
    }
    const widget = kind === "widget" ? out.widget : undefined;
    if (widget !== undefined) delete out.widget;
    const value = V.encode(out, "", [], onResidual);
    if (kind === "frame") validateFrame(value.name, value.w, value.h);
    if (widget !== undefined) value.widget = V.encodeOpaque(widget);
    if (hasPoint) value.at = V.point(item.x, item.y, onResidual);
    if (ink) value.points = ink;
    return {...value, kind, id: item.id, ...(order ? {order} : {})};
  }
  function validateFrame(name, w, h) {
    if (typeof name !== "string" || !name.trim() || name.length > 300 ||
        !Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) fail("Invalid named frame.");
  }
  const omitOrder = new Set(["order"]), omitInk = new Set(["order", "points"]), omitWidget = new Set(["order", "widget"]);
  const omitPoint = new Set(["order", "at"]);
  function itemProjection(record, options) {
    if (record.kind === "imageMarkup") return clone(fields(record, omitOrder));
    const rawInk = record.kind === "inkStroke" && Array.isArray(record.points) ? record.points : null;
    const widget = record.kind === "widget" ? record.widget : undefined;
    const point = !rawInk && widget === undefined && !Object.hasOwn(record, "x") && Array.isArray(record.at) &&
      record.at.length === 2 && record.at.every(Number.isSafeInteger) ? record.at : null;
    const value = V.decodeFields(record, rawInk ? omitInk : widget !== undefined ? omitWidget : point ? omitPoint : omitOrder);
    if (rawInk) value.points = rawInk.map(([x, y, pressure]) => [U.mm(x), U.mm(y), pressure]);
    if (widget !== undefined) value.widget = V.decodeOpaque(widget);
    if (point) {
      value.x = U.mm(point[0]);
      value.y = U.mm(point[1]);
    } else if (Array.isArray(value.at) && value.at.length === 2 && !Object.hasOwn(value, "x")) {
      [value.x, value.y] = value.at;
      delete value.at;
    }
    if (record.kind === "frame") {
      const {name, ...body} = value;
      validateFrame(name, body.w, body.h);
      return {...body, kind:"textframe", role:"frame", text:name};
    }
    if (record.kind === "math") {
      const {tex, em, ...body} = value;
      return {...body, kind: "textframe", text: tex, math: true, ...(em === undefined ? {} : {size: U.mm(em)})};
    }
    if (["richtext", "widget", "calculation"].includes(record.kind)) return {...value, kind: "textframe", text: value.text ?? ""};
    if (record.kind === "part" && object(value.model3d)) restoreModel(value.model3d, options);
    if (record.kind === "image") {
      value.asset = imageRef(record.asset);
      const src = options.renderAsset?.(value.asset, value.id);
      if (src) value.src = src;
      else if (!options.nativeAssets) value.src = "data:image/png;base64,";
    }
    return value;
  }
  // These arrays contain independently addressable authored or retained geometry.
  const subdocuments = [
    {keys: ["panel", "cells"], kind: "panelCell"},
    {keys: ["drawing", "views"], kind: "drawingView"},
    {keys: ["drawing", "dimensions"], kind: "drawingDimension"},
    {keys: ["bodies3d"], kind: "boardBody"},
    {keys: ["bodyModels"], kind: "modelAlias"},
    {keys: ["stackup", "layers"], kind: "layer"},
    {keys: ["pcbDrawing", "pours"], kind: "copperRegion"},
  ];
  function parentAt(data, keys, create = false) {
    let owner = data;
    for (const key of keys.slice(0, -1)) {
      if (!object(owner[key])) {
        if (!create) return null;
        owner[key] = {};
      }
      owner = owner[key];
    }
    return owner;
  }
  const terminalProjection = new Set(["nativeId","nativeIdOwner"]);
  // The digest of F.canonical({fractions, geometry}), fractions being {[path's JSON]: [quantity, unit, native value]}. Its
  // text is written here: a library has hundreds of thousands of these values.
  function exactAddress(geometry, exact) {
    const keys = exact.map(({path}) => JSON.stringify(path)), order = keys.map((_, index) => index).sort((a, b) => F.compare(keys[a], keys[b]));
    const parts = [];
    for (const index of order) {
      const {quantity: {numerator, denominator}, unit, native} = exact[index];
      parts.push(parts.length ? "," : '{"fractions":{', F.canonical(keys[index]), ':[{"denominator":"', denominator, '","numerator":"', numerator, '"},"', unit, '",', native, "]");
    }
    parts.push('},"geometry":', F.canonical(geometry), "}");
    return F.sha256(encodeText(parts.join("")));
  }
  function memberRecords(data, definitions, owner, allocate, state, blobs, previous, unchanged) {
    const records = [];
    for (const {keys, kind, side, terminalIdentity} of definitions) {
      const parent = parentAt(data, keys), field = keys.at(-1);
      if (!Array.isArray(parent?.[field]) || !parent[field].length) continue;
      let list = parent[field];
      parent[field] = [];
      if (kind === "modelAlias") list = resolveAliases(list, state, blobs);
      const order = initialOrder(list.length), duplicates = new Map();
      for (const [index, item] of list.entries()) {
        // The row ID is independent of a vendor's terminal, layer or model alias.
        const ownedTerminal = terminalIdentity && (!item.nativeIdOwner || item.nativeIdOwner === owner);
        const nativeId = ownedTerminal && typeof item.nativeId === "string" && item.nativeId ? item.nativeId : undefined;
        const id = allocate(nativeId ?? previous?.(kind, side, item, index));
        if (unchanged && kind !== "modelAlias") {
          const hit = unchanged(kind, id, item);
          if (hit) {
            const kept = {kind, id, order: order[index], value: hit.raw.value};
            unchanged.kept.set(kept, hit);
            records.push(kept);
            continue;
          }
        }
        const authored = typeof item.id === "string" && item.id ? item.id : null;
        const exact = state?.trackResiduals && !authored ? [] : null;
        const report = authored ? residual(state, owner, authored, kind) : exact ? (path, quantity, unit, native, number, physical) => exact.push({path, quantity, unit, native, number, physical}) : undefined;
        const value = V.encode(terminalIdentity ? fields(item, terminalProjection) : item, "", [], report);
        if (exact?.length) {
          // The same source leaf has the same address after an independent
          // conversion or a reorder. Only fully identical leaves share a digest.
          let geometry = value;
          if (kind === "copperRegion" && item.source === "altium" && item.polygon != null) {
            // The editor indexes copper contacts after importing the original rings.
            const {links, ...sourceRegion} = value;
            geometry = sourceRegion;
          }
          // The addresses in saved imports are made over the name that earlier builds gave Mechanical 1.
          geometry = Layers.withLayers(geometry, key => key === "Mechanical" ? Layers.name(key) : key);
          const digest = exactAddress(geometry, exact);
          const occurrence = duplicates.get(digest) ?? 0;
          duplicates.set(digest, occurrence + 1);
          const emit = residual(state, owner, owner, kind);
          const at = U.pointer([...keys, digest, occurrence]);
          for (const {path, quantity, unit, native, number, physical} of exact)
            emit(state.exact ? at + U.pointer(path) : [...keys, digest, occurrence, ...path], quantity, unit, native, number, physical);
        }
        records.push({kind, id, order: order[index], value});
      }
    }
    return records;
  }
  function priorMembers(file, records = file.records()) {
    const groups = new Map();
    for (const row of records) {
      if (file.isOpaque(row.id)) continue;
      const key = row.kind + "/" + (row.side ?? "");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const rows = new Map();
    for (const [key, group] of groups) {
      const orderedRows = group.sort(ordered);
      rows.set(key, {
        byId:new Map(orderedRows.filter(row => typeof row.value?.id === "string").map(row => [row.value.id, row.id])),
        orderedRows,
      });
    }
    return (kind, side, item, index) => {
      const group = rows.get(kind + "/" + (side ?? ""));
      if (typeof item.id === "string") return group?.byId.get(item.id);
      const row = group?.orderedRows[index];
      return row && typeof row.value?.id !== "string" && kind !== "pin" && kind !== "pad" ? row.id : undefined;
    };
  }
  function restoreModel(value, options) {
    if (!value?.model) return;
    const payload = options.modelPayload?.(value.model);
    if (typeof payload?.zlib === "string") value.zlib = payload.zlib;
    else {
      const text = payload?.stepText ?? options.modelText?.(value.model);
      if (typeof text === "string") value.stepText = text;
    }
  }
  function restoreMembers(data, definitions, records, options, ownerId, decodedOut) {
    for (const {keys, kind, terminalIdentity} of definitions) {
      const selected = records.filter(item => item.kind === kind).sort(ordered);
      if (!selected.length) continue;
      const owner = parentAt(data, keys, true);
      owner[keys.at(-1)] = selected.map(record => {
        const value = V.decode(record.value);
        if (kind === "modelAlias") restoreModel(value, options);
        if (terminalIdentity) Object.assign(value,{nativeId:record.id, nativeIdOwner:ownerId});
        if (decodedOut) decodedOut.set(record.id, value);
        return value;
      });
    }
  }
  function sheetSettings(doc) {
    if (doc.kind !== "schematic" || !object(doc.sheet)) return;
    const sheet = {...doc.sheet};
    if (sheet.infinite === false) delete sheet.infinite;
    if (Object.keys(sheet).length) return V.encode(sheet);
  }
  function documentSettings(doc) {
    if (doc.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
    const omit = new Set([...SOURCE_DOCUMENT, ...LOCAL, "id", "kind", "name", "items", "order"]);
    const data = clone(fields(Layers.settingsAsWritten(doc), omit));
    if (doc.kind === "schematic") delete data.sheet;
    if (data.pcbDrawing) {
      delete data.pcbDrawing.pourSignatureVersion;
      delete data.pcbDrawing.pourSignatures;
      delete data.pcbDrawing.pourBoardSignatures;
    }
    return data;
  }
  const documentDefaults = kind => ({grid: kind === "pcb" ? 0.25 : 1.27, outline: [], notes: []});
  function createDocument(doc, options = {}) {
    if (!Object.hasOwn(F.documentSuffix, doc.kind) || typeof doc.id !== "string" || !doc.id || !Array.isArray(doc.items)) fail("Invalid editor document.");
    const {state, blobs} = options, order = initialOrder(doc.items.length);
    const recordId = options.allocate ?? idPool(legacyIds(doc, doc.id), "owner/" + doc.id);
    const values = documentSettings(doc);
    const outside = memberRecords(values, subdocuments, doc.id, recordId, state, blobs);
    const settingsId = recordId();
    const settingsKind = "documentSettings";
    const settings = {kind: settingsKind, id: settingsId,
      value: V.encode(values, "", [], residual(state, doc.id, doc.id, settingsKind))};
    const sheet = sheetSettings(doc), unverified = new Set(G.WaffleCopper.unverified(doc.pcbDrawing));
    let header = typed(doc.kind, doc.id, sheet ? {sheet} : {});
    if (doc.items.some(tableItem)) header = F.withTable(header,true);
    // An item's record is made as the file takes it, so the document's records are never all held twice. A model the
    // caller gave up (fromEditor options.owned) lets each item go as well.
    function *records() {
      yield settings;
      yield* outside;
      for (const [i,value] of doc.items.entries()) {
        if (options.state?.owned) doc.items[i] = null;
        const item = value.id ? Layers.itemAsWritten(doc,value) : {...value,id:recordId()};
        const rank = validOrder(item.order) ? item.order : order[i];
        if (tableItem(item)) {
          const packed = tableFormat().pack(item,null,retainOrders);
          yield {...itemRecord(packed.item,doc.id,rank,state),kind:"notebookTable"};
          yield* packed.parts;
        } else {
          const row = itemRecord(item,doc.id,rank,state,undefined,blobs);
          if (row.kind === "polygon" && unverified.has(row.id)) delete row.copperBasis;
          yield row;
        }
      }
    }
    // For quantize, each record goes to the reader as soon as it is made, and none is held.
    if (state?.valuesOnly && !doc.items.some(tableItem)) return valueFile(header, records);
    return F.create(header,records(),readOptions(doc.kind,doc.id));
  }
  // A file that is read back once and never written (quantize): each record as its reader has it, when it is asked for.
  const valueFile = (header, records) => ({header: F.written(header), isOpaque: () => false,
    *records() { for (const record of records()) yield F.written(record); }});
  function document(file, options = {}, display) {
    const {id, kind} = file.header;
    if (!Object.hasOwn(F.documentSuffix, kind)) fail("Expected a document member.");
    let settings;
    const tableOwners=file.header.requires?.includes(F.tableFeature) ? tableFormat().children(file) : null;
    const members = [], items = [], spellings = {}, board = kind === "pcb";
    let itemsSorted = true, prevItem = null;
    for (const record of file.projectedRecords?.() ?? file.records()) {
      if (file.isOpaque(record.id)) continue;
      if (display) display.add(record);
      if (ITEM_KINDS.has(record.kind) || record.kind === "notebookTable") {
        options.onItem?.(record);
        const entry = {id:record.id, order:record.order, value:record.kind === "notebookTable"
          ? tableFormat().project(itemProjection({...record,kind:"widget"},options),tableOwners.get(record.id),ordered)
          : board ? Layers.read(itemProjection(record,options),record.id,spellings) : itemProjection(record,options)};
        if (itemsSorted && prevItem && ordered(prevItem, entry) > 0) itemsSorted = false;
        prevItem = entry;
        items.push(entry);
      }
      else if (TABLE_ROWS.includes(record.kind)) continue;
      else if (record.kind === "documentSettings") {
        if (settings) fail("Duplicate document settings.");
        settings = record;
      } else members.push(record);
    }
    const result = settings ? V.decode(settings.value) : {};
    if (result.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
    const header = file.projectedHeader ?? file.header;
    if (kind === "schematic" && header.sheet) result.sheet = V.decode(header.sheet);
    if (members.length) restoreMembers(result, subdocuments, members, options);
    delete result.layerSpellings;
    if (board) {
      Layers.readSettings(result);
      Layers.keep(result, spellings);
    }
    if (!itemsSorted) items.sort(ordered);
    if (file.readOnly) result.atriumCompat = compatibility(file);
    const outItems = new Array(items.length);
    for (let i = 0; i < items.length; i++) outItems[i] = items[i].value;
    return {...documentDefaults(kind), ...result, id, kind,
      name: options.name ?? kind, items: outItems};
  }
  function retainOrders(rows, earlier) {
    const byKind = new Map();
    for (const row of rows) {
      const key = row.kind + "/" + (row.side ?? "");
      if (!byKind.has(key)) byKind.set(key, []);
      byKind.get(key).push(row);
    }
    for (const group of byKind.values()) {
      const anchors = new Array(group.length);
      let right = null, reordered = false;
      for (let index = group.length - 1; index >= 0; index--) {
        anchors[index] = right?.order ?? null;
        const old = earlier.get(group[index].id);
        if (!old?.order) continue;
        if (right !== null && ordered(old, right) >= 0) { reordered = true; break; }
        right = old;
      }
      if (reordered) continue; // An explicit reorder receives fresh evenly spaced order keys.
      let left = "";
      for (const [index, row] of group.entries()) {
        row.order = earlier.get(row.id)?.order ?? (left === anchors[index] ? left : between(left, anchors[index]));
        left = row.order;
      }
    }
  }
  const emptyShell = value => Array.isArray(value) ? !value.length : object(value) && Object.values(value).every(emptyShell);
  function metadataEdits(base, doc, before, state, blobs) {
    const nextSettings = documentSettings(doc), beforeSettings = before && documentSettings(before);
    if (beforeSettings && sameNativeValue(beforeSettings,nextSettings)) return {rows:[],removed:[]};
    const earlier = new Map();
    const kinds = new Set(["documentSettings", ...subdocuments.map(member => member.kind)]);
    let current;
    for (const record of base.records(kinds)) {
      if (record.kind === "documentSettings") current = record;
      else earlier.set(record.id, record);
    }
    const claimed = new Set();
    function allocate(preferred) {
      let id = preferred;
      while (!id || claimed.has(id) || id === base.header.id || !earlier.has(id) && base.get(id)) id = newRecordId("owner/" + base.header.id);
      claimed.add(id);
      return id;
    }
    const projected = current && projectedRecord(base,current.id,current);
    const saved = projected ? V.decode(projected.value) : {};
    const projectedEarlier = new Map(), decodedEarlier = new Map();
    const projectedRows = [];
    for (const row of earlier.values()) {
      const old = projectedRecord(base, row.id, row);
      projectedEarlier.set(row.id, old);
      projectedRows.push(old);
    }
    restoreMembers(saved, subdocuments, projectedRows, {}, undefined, decodedEarlier);
    const visible = beforeSettings ?? {...documentDefaults(doc.kind),...saved};
    const values = retainedValue(saved,visible,nextSettings);
    const prior = priorMembers(base, earlier.values());
    function sameEncodedMember(kind, decoded, item) {
      if (decoded === item || sameNativeValue(decoded, item)) return true;
      if (kind === "layer" || !object(decoded) || !object(item)) return false;
      if (decoded.thickness !== undefined || item.thickness !== undefined ||
          decoded.kind === "arc" || item.kind === "arc" ||
          has(decoded, "$number") || has(decoded, "$literal") ||
          has(item, "$number") || has(item, "$literal")) return false;
      const keys = Object.keys(decoded);
      if (keys.length !== Object.keys(item).length) return false;
      const step = [""];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!has(item, k)) return false;
        const a = decoded[k], b = item[k];
        if (sameNativeValue(a, b)) continue;
        step[0] = k;
        if (k.startsWith("x-") || !sameNativeValue(V.encode(a, k, step), V.encode(b, k, step))) return false;
      }
      return true;
    }
    const unchanged = (kind, id, item) => {
      const raw = earlier.get(id), old = projectedEarlier.get(id);
      if (!raw || !old || old.kind !== kind) return null;
      return sameEncodedMember(kind, decodedEarlier.get(id), item) ? {raw, old} : null;
    };
    unchanged.kept = new WeakMap();
    const rows = memberRecords(values, subdocuments, doc.id, allocate, state, blobs, prior, unchanged);
    retainOrders(rows, earlier);
    for (const [index, row] of rows.entries()) {
      const hit = unchanged.kept.get(row);
      if (hit) {
        rows[index] = row.order === hit.old.order ? hit.raw : {...hit.raw, order: row.order};
        continue;
      }
      const raw = earlier.get(row.id);
      if (!raw) continue;
      const old = projectedEarlier.get(row.id) ?? projectedRecord(base, row.id, raw);
      const oldDecoded = decodedEarlier.has(row.id) ? decodedEarlier.get(row.id) : V.decode(old.value);
      rows[index] = retainedValue(raw, {kind:old.kind,id:old.id,order:old.order,value:V.encode(oldDecoded)}, row);
    }
    const value = V.encode(values);
    if (current) {
      const id = current.id;
      rows.push(retainedValue(current, {kind:"documentSettings",id,value:V.encode(V.decode(projected.value))},
        {kind:"documentSettings",id,value}));
    } else if (!emptyShell(value)) {
      // An owner without a settings row stays without one while its settings hold only member lists.
      rows.push({kind:"documentSettings",id:allocate(),value});
    }
    return {rows:rows.filter(row => {
      const previous = row.kind === "documentSettings" && current?.id === row.id ? current : earlier.get(row.id);
      return row !== previous && !sameNativeValue(previous,row);
    }),
      removed: [...earlier.keys()].filter(key => !claimed.has(key))};
  }
  // A cell edit made against a table that is no longer the saved one. The code says so to a reader that
  // does not load this model (the folder session retries with whole records).
  const staleTable=()=>new F.FormatError("table-edit-stale","The saved table changed before the cell edit could be applied.");
  function documentEdits(base, doc, {put = [], remove = [], tableCells = [], settings = false, settingsBefore, copperBases, state, blobs} = {}) {
    if (doc && doc.id !== base.header.id || settingsBefore && settingsBefore.id !== base.header.id)
      fail("The edit belongs to a different document.");
    let tail = base.tailOrder;
    const rows = [];
    // A retained basis must not certify known unverified contours in an older reader either.
    // For an item-only save that could restore a removed basis, consult the saved settings.
    let unverified = settings ? new Set(G.WaffleCopper.unverified(doc?.pcbDrawing)) : null;
    const acceptedBases = copperBases?.length ? new Map(copperBases) : null;
    function savedUnverified() {
      for (const row of base.records(new Set(["documentSettings"]))) {
        const drawing = projectedRecord(base,row.id,row).value?.pcbDrawing;
        return new Set(G.WaffleCopper.unverified(V.decode(drawing)));
      }
      return new Set();
    }
    let count, header;
    const previousTables = () => tableFormat().children(base);
    function updateCount(amount) {
      if (count === undefined) count = base.header.requires?.includes(F.tableFeature) ? previousTables().size : 0;
      count += amount;
    }
    const removed = new Set(remove);
    const editedTables=new Set();
    for(const edit of tableCells){
      const change=!removed.has(edit.id) && !editedTables.has(edit.id) && tableFormat().editCell(base,edit);
      if(!change)throw staleTable();
      editedTables.add(edit.id);
      if(change.put)rows.push(change.put);else removed.add(change.remove);
    }
    for (const id of remove) if (base.get(id)?.kind === "notebookTable") {
      for (const child of previousTables().get(id)?.keys() ?? []) removed.add(child);
      updateCount(-1);
    }
    for (let item of put) {
      item = Layers.itemAsWritten(doc, item);
      if(editedTables.has(item.id))throw staleTable();
      const prior = base.get(item.id), table = tableItem(item), previousTable = prior?.kind === "notebookTable";
      const order = validOrder(item.order) ? item.order : prior ? prior.order : (tail = between(tail));
      if (table || previousTable) {
        const previous = previousTable ? previousTables().get(item.id) : null;
        if (table !== previousTable) updateCount(table ? 1 : -1);
        if (table) {
          const packed = tableFormat().pack(item,previous,retainOrders,true);
          for (const part of packed.parts) rows.push(part);
          for (const id of packed.remove) removed.add(id);
          const owner = {...itemRecord(packed.item,base.header.id,order,null,prior),kind:"notebookTable"};
          if (!prior || F.canonical(owner) !== F.canonical(prior)) rows.push(owner);
          continue;
        }
        for (const id of previous?.keys() ?? []) removed.add(id);
      }
      const inline = !item.asset && item.kind === "image" && /^data:image\/[^,]+,.+/.test(item.src || "") || item.kind === "part" && hasModelPayload(item.model3d);
      const edited = itemRecord(item, base.header.id, order, inline ? state : null, prior, blobs);
      let row = edited;
      if (prior && !previousTable && !base.isOpaque(item.id)) {
        const source = projectedRecord(base, item.id, prior);
        const baseline = itemRecord(itemProjection(source, {nativeAssets:true}), base.header.id, prior.order, null, source);
        row = retainedValue(prior, baseline, edited);
      }
      if (row.kind === "polygon" && row.copperBasis) {
        unverified ??= savedUnverified();
        if (unverified?.has(row.id)) {
          row = {...row};
          delete row.copperBasis;
        }
      }
      if (row.kind === "polygon" && acceptedBases?.has(row.id) && !unverified?.has(row.id))
        row = {...row,copperBasis:acceptedBases.get(row.id)};
      rows.push(row);
    }
    remove = [...removed];
    if (settings) {
      // Settings changes are explicit. Ordinary item moves never enter this branch.
      if (!doc) fail("Capture the document settings before saving them.");
      const sheet = sheetSettings(doc);
      const prior = base.header.sheet;
      const exposed = projectedRecord(base, base.header.id, base.header).sheet;
      const baseline = settingsBefore ? sheetSettings(settingsBefore) :
        exposed && sheetSettings({kind:base.header.kind,sheet:V.decode(exposed)});
      if (!sameNativeValue(sheet, baseline)) {
        header = {...base.header};
        const changed = retainedValue(prior ?? absent, baseline ?? absent, sheet ?? absent);
        if (changed !== absent) header.sheet = changed; else delete header.sheet;
      }
      const metadata = metadataEdits(base, doc, settingsBefore, state, blobs);
      if (unverified.size) {
        const written = new Set(rows.map(row => row.id));
        for (const id of unverified) {
          if (written.has(id) || removed.has(id)) continue;
          const old = base.get(id);
          if (old?.kind !== "polygon" || !old.copperBasis || base.isOpaque(id)) continue;
          const row = {...old};
          delete row.copperBasis;
          rows.push(row);
        }
      }
      rows.push(...metadata.rows);
      remove = [...remove, ...metadata.removed];
    }
    if (acceptedBases) {
      const written = new Set(rows.map(row => row.id));
      unverified ??= savedUnverified();
      for (const [id,basis] of acceptedBases) {
        if (written.has(id) || removed.has(id) || unverified.has(id)) continue;
        const old = base.get(id);
        if (old?.kind !== "polygon" || base.isOpaque(id) || sameNativeValue(old.copperBasis,basis)) continue;
        rows.push({...old,copperBasis:basis});
      }
    }
    if (count !== undefined && !!base.header.requires?.includes(F.tableFeature) !== (count > 0))
      return {put:rows,remove,header:F.withTable(header || base.header,count > 0),featureChange:F.tableFeature};
    return {put:rows, remove, ...(header ? {header} : {})};
  }
  function displayDependencies() {
    const libraries = new Set(), images = new Map();
    return {
      add(row) {
        if (row.kind === "part" && typeof row.def === "string") libraries.add(row.def);
        for (const ref of ownerDependencies(row, {purpose: "display"})) images.set(row.id + "/" + ref.path, ref);
      },
      result() {
        return {libraries: [...libraries].sort(F.compare), assets: [...images.values()].sort((a, b) =>
          F.compare(a.path, b.path) || F.compare(a.ownerId, b.ownerId))};
      },
    };
  }
  function documentDependencies(file, {itemIds} = {}) {
    const display = displayDependencies();
    const rows = itemIds === undefined ? file.records() : Array.from(itemIds, id => file.get(id));
    for (const row of rows) if (row && !file.isOpaque(row.id)) display.add(row);
    return display.result();
  }
  function documentWithDependencies(file, options) {
    const display = displayDependencies();
    const owner = document(file, options, display);
    return {owner, dependencies: display.result()};
  }
  function ownerDependencies(item, {purpose = "save"} = {}) {
    let refs;
    function refer(ref, media) {
      if (!ref) return;
      const asset = assetRef(ref);
      if (media && asset.mediaType !== media) fail("Invalid asset type for its owner.");
      refs ??= new Map();
      const path = assetPath(asset), old = refs.get(path);
      if (old && (old.byteLength !== asset.byteLength || old.mediaType !== asset.mediaType)) fail("Conflicting asset references.");
      refs.set(path, {path, ownerId: item.id, ...asset});
    }
    if (item.kind === "image" && item.asset) {
      refer(imageRef(item.asset));
      if (purpose === "save") refer(item.clip?.source, "application/pdf");
    }
    function cellAssets(content) {
      if(content?.kind==="image")refer(imageRef(content.assetRef));
      if(content?.kind==="rich")refer(content.richText?.font?.assetRef);
    }
    if(item.kind==="tableCell")cellAssets(item.content);
    if(tableItem(item))for(const cell of item.widget.state.cells)cellAssets(cell.content);
    refer(item.font?.assetRef ?? item.font?.asset ?? item.richText?.font?.assetRef ?? item.richText?.font?.asset);
    refer(item.widget?.fallback?.assetRef ?? item.fallback?.assetRef);
    return refs ? [...refs.values()].sort((a, b) => F.compare(a.path, b.path)) : [];
  }
  function binaryMember(value) {
    if (value.mediaType === MEDIA.step) {
      const ref = modelRef(value);
      return {path: modelPath(ref), kind: "model", ...ref};
    }
    const ref = assetRef(value);
    return {path: assetPath(ref), kind: ref.mediaType === MEDIA.snapshot ? "snapshot" : "asset", ...ref};
  }
  function revisionAssetPaths(revisions) {
    const paths = new Set();
    for (const r of revisions || []) for (const ref of r.assets || []) paths.add(binaryMember(ref).path);
    return [...paths];
  }
  function snapshot(file) {
    if (file.header.kind !== "snapshot") fail("Expected a frozen revision root.");
    const members = [], paths = new Set();
    let root;
    for (const row of file.projectedRecords?.() ?? file.records()) {
      if (file.isOpaque(row.id)) continue;
      if (row.kind !== "snapshotMember") {
        if (row.kind !== "snapshotModel") fail("This frozen revision has an unsupported member.");
        continue;
      }
      const {path, fileKind, ownerId} = row;
      F.memberPath(path);
      if (paths.has(F.pathKey(path)) || typeof ownerId !== "string" || !ownerId ||
          !["project", "library", "block", "schematic", "pcb", "drawing", "panel"].includes(fileKind)) {
        fail("Invalid frozen revision member.");
      }
      paths.add(F.pathKey(path));
      const ref = binaryMember(row.asset);
      if (ref.mediaType !== MEDIA.text) fail("Invalid frozen native record payload.");
      const member = {...ref, kind: "archived", logicalPath: path, fileKind, id: ownerId};
      if (fileKind === "project") {
        if (root) fail("A frozen revision has more than one manifest.");
        root = member;
      }
      members.push(member);
    }
    if (!root) fail("A frozen revision needs its manifest.");
    return {root, members};
  }
  function dependencies(file, {archived = false} = {}) {
    const members = file.header.kind === "project" && !archived ? F.manifestMembers(file) : [];
    const seen = new Map(members.map(ref => [ref.path, ref]));
    const register = ref => {
      const previous = seen.get(ref.path);
      // A member the design needs that a revision names too is required, as the design gives it.
      if (previous?.optional && !ref.optional && previous.kind === ref.kind && previous.sha256 === ref.sha256) {
        members[members.indexOf(previous)] = ref; seen.set(ref.path, ref); return;
      }
      if (previous && (previous.kind !== ref.kind || previous.sha256 !== ref.sha256 ||
          previous.byteLength !== ref.byteLength || previous.mediaType !== ref.mediaType)) fail("Conflicting member data " + ref.path + ".");
      if (!previous) { members.push(ref); seen.set(ref.path, ref); }
    };
    function visit(value, optional = false) {
      if (Array.isArray(value)) for (const item of value) visit(item, optional);
      else if (object(value)) {
        if (Object.hasOwn(value, "mediaType") && Object.hasOwn(value, "sha256") && Object.hasOwn(value, "byteLength")) {
          // A revision's reference stands alone: one this build cannot read, or that disagrees with another's length,
          // harms only the revision that made it (its read checks the length; the closure checks the digest).
          if (!optional) { register(binaryMember(value)); return; }
          let ref;
          try { ref = binaryMember(value); } catch { /* silent: probe (that revision is unavailable) */ return; }
          const previous = seen.get(ref.path);
          if (previous && (previous.kind !== ref.kind || previous.sha256 !== ref.sha256)) return;
          if (previous?.optional && previous.byteLength !== ref.byteLength) { const {byteLength, ...rest} = previous; void byteLength; members[members.indexOf(previous)] = rest; seen.set(ref.path, rest); return; }
          if (!previous) register({...ref, optional: true});
        } else for (const [key, item] of Object.entries(value)) if (!key.startsWith("x-")) visit(item, optional);
      }
    }
    if (file.header.kind === "snapshot") {
      for (const ref of snapshot(file).members) register(ref);
      for (const row of file.records()) if (row.kind === "snapshotModel") visit(row);
    } else {
      visit(file.projectedHeader ?? file.header);
      for (const row of file.projectedRecords?.() ?? file.records()) {
        if (file.isOpaque(row.id)) continue;
        if (row.kind === "release" && (!row.snapshot || assetRef(row.snapshot).mediaType !== MEDIA.snapshot)) {
          fail("A released revision needs its frozen snapshot.");
        }
        // A board revision's packs, whatever Waffle wrote them, are optional: one missing, damaged or unreadable leaves
        // that revision unavailable, never the project (format-2-closure.js).
        if (row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)) {
          visit(row.value, true);
          continue;
        }
        visit(row);
      }
    }
    return members.sort((a, b) => F.compare(a.path, b.path));
  }

  const libraryMembers = [
    {keys: ["symbol", "pins"], kind: "pin", terminalIdentity:true},
    {keys: ["symbol", "shapes"], kind: "shape", side: "symbol"},
    {keys: ["footprint", "pads"], kind: "pad", terminalIdentity:true},
    {keys: ["footprint", "shapes"], kind: "shape", side: "footprint"},
    {keys: ["footprint", "bodies3d"], kind: "boardBody"},
    {keys: ["footprint", "bodyModels"], kind: "modelAlias"},
  ];
  const ATTRIBUTION_URL = /^https?:\/\/[^/\s?#@]+(?:[/?#]|$)/i;
  function attribution(value) {
    if (!object(value)) return undefined;
    const output = {};
    for (const key of ["credit", "licence", "licenceText"]) if (typeof value[key] === "string") output[key] = value[key];
    for (const key of ["sourceUrl", "licenceUrl"]) {
      if (typeof value[key] === "string" && ATTRIBUTION_URL.test(value[key])) output[key] = value[key];
    }
    if (typeof value.modified === "boolean") output.modified = value.modified;
    return Object.keys(output).length ? output : undefined;
  }
  function librarySource(source) {
    const credit = attribution(source);
    const nested = attribution(source?.attribution);
    return nested ? {...credit, attribution: nested} : credit;
  }
  function libraryRows(definition, {state, blobs, allocate = idPool([definition.id], "owner/" + definition.id), previous} = {}) {
    const id = definition.id;
    if (typeof id !== "string" || !id) fail("The component definition needs an ID.");
    const data = clone(fields(Layers.definitionAsWritten(definition), new Set(["id", "name", "sourceName", "source", "attribution", "layerSpellings"])));
    for (const key of ["source", "attribution"]) {
      const credit = key === "source" ? librarySource(definition[key]) : attribution(definition[key]);
      if (credit) data[key] = credit;
    }
    if (data.model3d) data.model3d = modelLink(data.model3d, state, blobs);
    if (data.footprint?.model3d) data.footprint.model3d = modelLink(data.footprint.model3d, state, blobs);
    if (Array.isArray(data.footprints)) for (const fp of data.footprints) {
      if (fp?.model3d) fp.model3d = modelLink(fp.model3d, state, blobs);
      if (Array.isArray(fp?.bodyModels)) fp.bodyModels = resolveAliases(fp.bodyModels, state, blobs);
    }
    const leaves = [], prior = previous && priorMembers(previous);
    for (const member of libraryMembers) {
      const rows = memberRecords(data, [member], id, allocate, state, blobs, prior);
      leaves.push(...rows.map(row => member.side ? {...row, side: member.side} : row));
    }
    const settingsId = prior?.("librarySettings", undefined, {}, 0);
    const metadata = {kind: "librarySettings", id: allocate(settingsId), value: V.encode(data)};
    return [metadata, ...leaves];
  }
  function createLibrary(definition, options) {
    const {id, name} = definition;
    const header = typed("library", id, {name});
    if (options?.state?.valuesOnly) return valueFile(header, () => libraryRows(definition, options));
    return F.create(header, libraryRows(definition, options), readOptions("library", id));
  }
  function libraryEdits(base, definition, options) {
    if (definition.id !== base.header.id) fail("The edit belongs to a different library member.");
    const before = libraryRows(library(base), {previous:base});
    const after = libraryRows(definition, {...options, previous:base});
    retainOrders(after.filter(row => row.order !== undefined), base);
    return {...retainedRows(base, before, after),
      ...(definition.name !== base.header.name ? {header:{...base.header,name:definition.name}} : {})};
  }
  function library(file, options = {}) {
    if (file.header.kind !== "library") fail("Expected a library member.");
    const entries = Array.from(file.projectedRecords?.() ?? file.records()).filter(row => !file.isOpaque(row.id));
    const metadata = entries.find(row => row.kind === "librarySettings");
    const result = metadata ? V.decode(metadata.value) : {};
    for (const member of libraryMembers) {
      restoreMembers(result, [member], entries.filter(row => !member.side || row.side === member.side), options, file.header.id);
    }
    for (const target of [result, result.footprint, ...(Array.isArray(result.footprints) ? result.footprints : [])]) {
      restoreModel(target?.model3d, options);
      if (Array.isArray(target?.bodyModels)) for (const m of target.bodyModels) restoreModel(m, options);
    }
    delete result.layerSpellings;
    return Layers.readDefinition({...result, id: file.header.id, name: file.header.name});
  }
  function createBlock(block, id, {state, blobs} = {}) {
    const allocate = idPool([id, ...block.items.map(item => item.id)], "owner/" + id), order = initialOrder(block.items.length);
    const extra = fields(block, new Set(["format", "version", "id", "name", "size", "items", "library"]));
    if (block.format === "waffle-block" || block.version >= 2) {
      extra.blockFormat = "waffle-block";
      extra.blockVersion = block.version || 2;
    }
    const metadata = V.encode(extra);
    const settings = {kind: "blockSettings", id: allocate(), value: metadata, size: V.encode(block.size, "points")};
    const items = block.items.map((item, index) => itemRecord(item.id ? item : {...item, id: allocate()},
      id, order[index], state, undefined, blobs));
    const libraryRows = block.library.map(definition => {
      const file = createLibrary(definition, {state, blobs});
      return {kind: "blockLibrary", id: allocate(),
        header: file.header, records: Array.from(file.records())};
    });
    return F.create(typed("block", id, {name: block.name}), [settings, ...items, ...libraryRows], readOptions("block", id));
  }
  function block(file, options = {}) {
    if (file.header.kind !== "block") fail("Expected a layout block.");
    const entries = Array.from(file.projectedRecords?.() ?? file.records()).filter(row => !file.isOpaque(row.id));
    const settings = entries.find(row => row.kind === "blockSettings");
    if (!settings) fail("Missing layout block settings.");
    const decoded = V.decode(settings.value) || {};
    const isV2 = decoded.blockFormat === "waffle-block" || decoded.blockVersion === 2;
    const {blockFormat, blockVersion, ...rest} = decoded;
    void blockFormat;
    return {
      ...rest,
      ...(isV2 ? {format: "waffle-block", version: blockVersion || 2, id: file.header.id} : {format: "atrium-block", version: 1}),
      name: file.header.name,
      size: V.decode(settings.size, "points"),
      items: entries.filter(row => ITEM_KINDS.has(row.kind)).sort(ordered).map(row => Layers.withLayers(itemProjection(row, options), Layers.keyed)),
      library: entries.filter(row => row.kind === "blockLibrary").map(row => library(F.create(row.header, row.records), options)),
    };
  }

  const PROJECT_LISTS = [["variants", "variant"], ["outputJobs", "outputJob"], ["bomViews", "bomView"],
    ["savedQueries", "savedQuery"], ["savedViews", "savedView"], ["slides", "slide"],
    ["datasheets", "datasheetRef"], ["datasheetAnnotations", "datasheetAnnotation"]];
  const optionalProjectField = name => [...PROJECT_LISTS,...LINK_MAPS].some(([key,kind]) => key === name && F.isOptionalManifestKind(kind));
  // Project fields the manifest does not store: the window's own state, the members (documents, library and layout
  // blocks), and what other files keep. Every other field of a project is the manifest's, known to this version or not.
  // The board revisions (project.revisions) are stored as one setting per revision (boardRevision.<id>, below) and their
  // chunks (revisionStore) in chunk packs those settings reference; revisionsUnavailable lists what this build cannot read.
  const UNSTORED = new Set([...LOCAL, "documents", "library", "layoutBlocks", "revisions", "revisionStore", "revisionsUnavailable", "revisionAssets", "blobs", "sourceDrillPlots", "source"]);
  const manifestField = key => !UNSTORED.has(key);
  // Compare the editor's full settings record with the actual saved cursor.
  // Lists are a unit. A change to a variant must not overwrite a concurrent
  // edit to another variant in the same list. Revision history merges by ID.
  function manifestChanges(base, local, disk) {
    const saved = manifest(base).project, keep = [], conflicts = [];
    for (const key of new Set([...Object.keys(saved), ...Object.keys(local)])) {
      if (!manifestField(key) || key === "revision" || key === "releaseDescriptors") continue;
      if (sameNativeValue(local[key], saved[key]) || sameNativeValue(local[key], disk[key])) continue;
      (sameNativeValue(disk[key], saved[key]) ? keep : conflicts).push(key);
    }
    return {keep, conflicts};
  }
  function queryRecords() {
    if (!G.WaffleDesignQueryRecord && typeof importScripts === "function") importScripts("../../kernel/records/design-query-record.js");
    // @ts-ignore Standalone CommonJS format tests use the same light validator.
    if (!G.WaffleDesignQueryRecord && typeof require === "function") require("../records/design-query-record.js");
    return G.WaffleDesignQueryRecord;
  }
  function savedQuery(value, id, {reading = false, previous} = {}) {
    const scope = queryRecords();
    const retained = reading || previous && sameNativeValue(previous, value);
    if (id !== value?.id || !scope?.validSaved(value, {allowUnknown:!!retained})) fail("Invalid saved query record.");
    return value;
  }
  const datasheetKind = kind => kind === "datasheetRef" || kind === "datasheetAnnotation";
  function datasheetValue(kind, row, id, reading = false) {
    if (!G.WaffleDatasheetRecord && typeof importScripts === "function") importScripts("../../kernel/records/datasheet-record.js");
    // @ts-ignore Standalone CommonJS format tests use the same light validator.
    if (!G.WaffleDatasheetRecord && typeof require === "function") require("../records/datasheet-record.js");
    if (!object(row) || !queryRecords().savedId(id) || !reading && row.id !== id)
      fail("Invalid native " + kind + " identity.");
    const payload = reading ? row : fields(row, new Set(["id"])), data = G.WaffleDatasheetRecord;
    const known = kind === "datasheetRef" ? ["sha256","byteLength","title","version","sourceURL","pageCount","asset"] :
      ["datasheetId","page","region","type","text","points"];
    const value = reading ? Object.fromEntries(Object.entries(payload).filter(([key]) => known.includes(key))) : payload;
    if (!(kind === "datasheetRef" ? data?.validateReference(value) : data?.validateAnnotation(value)))
      fail("Invalid native " + kind + " record.");
    return reading ? {id, ...value} : value;
  }
  const savedViewLimit = 128;
  const LAYER_MODES = new Set(["all", "dim", "single"]);
  const savedViewId = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const viewControls = /[\u0000-\u001f\u007f\ud800-\udfff]/u;
  const viewText = (v, size) => typeof v === "string" && v.length > 0 && v.length <= size && !viewControls.test(v);
  const viewFinite = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
  const viewPixels = v => Number.isSafeInteger(v) && v >= 1 && v <= 32768;
  const viewIds = (v, max) => Array.isArray(v) && v.length <= max && new Set(v).size === v.length && v.every(s => viewText(s, 512));
  const invalidSavedView = name => { fail("Invalid saved view " + name + "."); };

  function checkSavedView(record, id = record?.id, {reading = false} = {}) {
    if (!object(record) || typeof record.id !== "string" || !savedViewId.test(record.id) || record.id !== id) invalidSavedView("identity");
    if (!viewText(record.name, 200) || !record.name.trim()) invalidSavedView("name");
    if (!viewText(record.documentId, 512)) invalidSavedView("document");
    const {camera, viewport, layers, selection, filter, netHighlight} = record;
    if (!object(camera) || !Array.isArray(camera.center) || camera.center.length !== 2 ||
        !camera.center.every(v => viewFinite(v, -1e9, 1e9)) || !viewFinite(camera.scale, 1e-9, 1000000) ||
        !viewFinite(camera.referenceScale, 1e-9, 1000000) || !viewFinite(camera.rotationRadians, -Math.PI, Math.PI) ||
        typeof camera.flipped !== "boolean") invalidSavedView("camera");
    if (!object(viewport) || !viewPixels(viewport.pixelWidth) || !viewPixels(viewport.pixelHeight)) invalidSavedView("viewport");
    if (layers !== undefined && (!object(layers) || !viewIds(layers.hidden, 4096) ||
        !viewText(layers.active, 512) || !LAYER_MODES.has(layers.mode))) invalidSavedView("layers");
    if (!viewIds(selection, 10000)) invalidSavedView("selection");
    if (netHighlight !== undefined && !viewText(netHighlight, 512)) invalidSavedView("net highlight");
    if (filter !== undefined) {
      if (!object(filter) || typeof filter.mask !== "boolean" || typeof filter.highlight !== "boolean") invalidSavedView("filter");
      const {scope} = filter, Q = queryRecords();
      if (!object(scope) || !(scope.savedQueryId !== undefined ?
        typeof scope.savedQueryId === "string" && savedViewId.test(scope.savedQueryId) && Object.keys(scope).length === 1 :
        Q?.valid(scope, {allowUnknown:reading}) || reading && Q?.isFuture(scope))) invalidSavedView("filter scope");
    }
    return record;
  }

  function savedView(value, id, {reading = false, previous} = {}) {
    const retained = reading || previous?.filter && value?.filter &&
      sameNativeValue(previous.filter, V.encode(value.filter));
    return checkSavedView(value, id, {reading:!!retained});
  }
  const slideLimit = 128;
  const slideNotesControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u;
  function checkSlide(record, id = record?.id, {reading = false, previous} = {}) {
    if (!object(record) || !savedViewId.test(record.id) || record.id !== id) fail("Invalid slide identity.");
    if (!viewText(record.name, 200) || !record.name.trim()) fail("Invalid slide name.");
    if (record.aspect !== "16:9" && record.aspect !== "4:3") fail("Invalid slide aspect.");
    if (typeof record.notes !== "string" || record.notes.length > 16384 || slideNotesControls.test(record.notes)) fail("Invalid slide notes.");
    const source = record.source;
    const keys = source?.kind === "frame" ? ["documentId", "frameId"] :
      source?.kind === "savedView" ? ["savedViewId"] : null;
    const retained = reading || previous?.source && source && sameNativeValue(previous.source, V.encode(source));
    if (!object(source) || !keys || !keys.every(key => key === "savedViewId" ?
        typeof source[key] === "string" && savedViewId.test(source[key]) : viewText(source[key], 512)) ||
        !retained && Object.keys(source).length !== keys.length + 1) fail("Invalid slide source.");
    return record;
  }
  const scopeFields = new Set(["scope", "scope2"]);
  const twoScopeRules = new Set(["clearance", "sameNetClearance", "short", "creepage", "returnPathVia", "parallelSegment", "componentClearance", "relativeDelay"]);
  function ruleValue(rule, convert, {reading = false, newer = false, previous} = {}) {
    const invalid = key => { throw new F.FormatError("invalid-rule-scope", "Rule " + (rule?.id ?? "?") + " has an invalid native " + key + "."); };
    if (!object(rule) || typeof rule.type !== "string") invalid("type");
    const two = twoScopeRules.has(rule.type);
    if ((two || !newer) && Object.hasOwn(rule, "scope2") !== two) invalid("scope2");
    if (!G.WaffleDesignQueryRecord && typeof importScripts === "function") importScripts("../../kernel/records/design-query-record.js");
    // @ts-ignore: CommonJS tests and tools can also load the record on first use.
    if (!G.WaffleDesignQueryRecord && typeof require === "function") require("../records/design-query-record.js");
    const value = convert(fields(rule, scopeFields)), Q = queryRecords();
    for (const key of two || Object.hasOwn(rule, "scope2") ? ["scope", "scope2"] : ["scope"]) {
      const scope = rule[key];
      if (!Q.valid(scope)) {
        const original = previous?.[key];
        const retained = reading || (scope != null && original != null && F.canonical(scope) === F.canonical(original));
        // A later language cannot run here. Expose its version to the checker and retain the saved value.
        if (!retained || !(Q.isFuture(scope) || newer && Q.valid(scope, {allowUnknown:true}))) invalid(key);
      }
      // Bindings contain UTF-16 offsets and IDs. Future annotations also have their own units and spelling.
      value[key] = Q.copy(scope);
    }
    return value;
  }
  function ruleSetValue(store, convert, options) {
    if (!Array.isArray(store?.sets)) return convert(store);
    const sets = store.sets.map(set => Array.isArray(set?.rules?.list) ? {...set, rules:{...set.rules, list:[]}} : set);
    const value = convert({...store, sets});
    const previousSets = new Map((options.previous?.sets ?? []).map(set => [set.name, set]));
    store.sets.forEach((set, index) => {
      if (!Array.isArray(set?.rules?.list)) return;
      const previous = new Map((previousSets.get(set.name)?.rules?.list ?? []).map(rule => [rule.id, rule]));
      value.sets[index].rules.list = set.rules.list.map((rule, position) => ruleValue(rule,
        source => convert(source, ["sets", index, "rules", "list", position]), {...options, previous:previous.get(rule.id)}));
    });
    return value;
  }
  function outputDefaults(job) {
    if (!Array.isArray(job.outputs)) return job;
    return {...job, outputs:job.outputs.map(output => {
      if (output.kind !== "pdf" || !object(output.options)) return output;
      const options = {...output.options};
      if (options.infiniteLayout === "fit") delete options.infiniteLayout;
      if (options.infiniteScale === 1 || options.infiniteScale === "1") delete options.infiniteScale;
      return {...output, options};
    })};
  }
  function projectRows(project, manifestId, references, state, releases, previous, revisionPacks, withoutRevisions = false) {
    project = Layers.projectAsWritten(project);
    const allocate = idPool([manifestId, ...references.map(ref => ref.id), ...releases.map(row => row.id)], "manifest/" + manifestId);
    // Fields stored as their own records, or not at all, are not project settings.
    const rows = [...references, ...releases], skip = new Set([...UNSTORED, ...PROJECT_LISTS.map(([name]) => name), ...LINK_MAPS.map(([name]) => name), "id", "name",
      "format", "version", "formatVersion", "rules", "signals", "review", "releaseDescriptors"]);
    const savedSettings = new Map(), prior = previous && priorMembers(previous);
    if (previous) for (const row of previous.records()) if (row.kind === "projectSetting") savedSettings.set(row.key, row.id);
    function setting(key, value) {
      const kind = "projectSetting", id = allocate(savedSettings.get(key) ?? (key === "revision" ? revisionSettingId(manifestId) : seededIds ? undefined : projectSettingId(manifestId, key)), "manifest/" + manifestId + "/" + key);
      const encode = (source, path = []) => V.encode(source, key, path, residual(state, manifestId, id, kind));
      rows.push({kind, id, key, value:key === "ruleSets" ?
        ruleSetValue(value, encode, {newer:previous?.newer, previous:previous?.get(id)?.value}) : encode(value)});
    }
    function list(kind, entries) {
      if (!Array.isArray(entries)) return;
      if (kind === "savedQuery" && entries.length > queryRecords().savedLimit) fail("Too many saved queries.");
      if (kind === "savedView" && entries.length > savedViewLimit) fail("Too many saved views.");
      if (kind === "slide" && entries.length > slideLimit) fail("Too many slides.");
      const order = initialOrder(entries.length);
      const additions = [];
      for (const [index, entry] of entries.entries()) {
        const id = allocate(prior?.(kind, undefined, entry, index) ?? (typeof entry.id === "string" ? entry.id : undefined));
        if (kind === "savedQuery") savedQuery(entry,id,{previous:previous?.get(id)?.value});
        if (kind === "savedView") savedView(entry, id, {previous:previous?.get(id)?.value});
        if (kind === "slide") checkSlide(entry, id, {previous:previous?.get(id)?.value});
        const encode = value => V.encode(value, "", [], residual(state, manifestId, id, kind));
        const value = kind === "rule" ? ruleValue(entry, encode, {newer:previous?.newer, previous:previous?.get(id)?.value}) :
          datasheetKind(kind) ? V.encodeOpaque(datasheetValue(kind,entry,id)) :
          encode(kind === "outputJob" ? outputDefaults(entry) : entry);
        additions.push({kind, id, ...(datasheetKind(kind) ? {} : {order: order[index]}), value});
      }
      if (previous && !datasheetKind(kind)) retainOrders(additions, previous);
      for (const row of additions) rows.push(row);
    }
    const settingKeys = Object.keys(project).filter(key => !skip.has(key) && !key.startsWith(REVISION_KEY) && project[key] !== undefined);
    if (seededIds) settingKeys.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    for (const key of settingKeys) setting(key, project[key]);
    if (!withoutRevisions) revisionRows(project, previous, revisionPacks, setting);
    for (const [key, kind] of PROJECT_LISTS) list(kind, project[key]);
    for (const [key, kind] of LINK_MAPS) {
      if (project[key] === undefined) continue;
      if (!object(project[key])) fail("Invalid native " + key + " records.");
      for (const [id, entry] of Object.entries(project[key])) {
        const value = linkValue(kind, entry, id);
        if (allocate(id) !== id) fail("Duplicate native " + kind + " identity.");
        rows.push({kind, id, value:V.encode(value)});
      }
    }
    if (object(project.rules)) {
      setting("rules", fields(project.rules, new Set(["list"])));
      list("rule", project.rules.list);
    }
    if (object(project.signals)) {
      setting("signals", fields(project.signals, new Set(["signals", "tags"])));
      list("signal", project.signals.signals);
      list("tag", project.signals.tags);
    }
    if (object(project.review?.records)) {
      setting("review", fields(project.review, new Set(["records"])));
      const entries = Object.values(project.review.records);
      list("reviewThread", entries.filter(row => row.type === "thread"));
      list("reviewReply", entries.filter(row => row.type === "reply"));
    }
    return rows;
  }
  function createManifest(project, {id = project.id, references = [], releases = [], entryDocument, state, previous, revisionPacks} = {}) {
    let header = typed("project", id, {name: project.name, ...(entryDocument ? {entryDocument} : {})});
    if (references.some(r => r.requires?.includes(F.tableFeature))) header = F.withTable(header, true);
    return F.create(header, projectRows(project, id, references, state, releases, previous, revisionPacks), readOptions("project", id));
  }
  // options.revisionPacks: {revision id: the chunk packs it reads}, from a save that wrote or dropped a pack; a revision
  // it does not name keeps its saved packs, which its root must still be. Every writer goes through here, so here the
  // rule holds that a frozen revision never changes or goes (revision-store.js checkHistory).
  // options.snapshot: the edits for a revision's snapshot of the design (revision-store.js): no board revision is written,
  // so the delta drops them; designManifest drops the other history rows.
  function manifestEdits(base, project, {revisionPacks, snapshot = false} = {}) {
    const references = [], releases = [];
    for (const raw of base.records()) {
      // Membership changes are written separately by the folder engine. Keep their
      // existing bytes and avoid validating them as newly authored manifest rows.
      if (["document", "library", "layoutBlock", "importIndex"].includes(raw.kind)) references.push(raw);
      else if (raw.kind === "release") releases.push(raw);
    }
    const id = base.header.id;
    const metadata = (model, packs, without) => projectRows(model, id, references, undefined, releases, base, packs, without)
      .filter(row => !["document", "library", "layoutBlock", "importIndex", "release"].includes(row.kind));
    const saved = manifest(base);
    if (!snapshot) revisionsModule().checkHistory(saved.project.revisions, project.revisions);
    // A changed working revision is written with its status, also where the saved one states none and manifest supplied it.
    if (project.revision?.status && !sameNativeValue(saved.project.revision, project.revision)) delete saved.project.revision?.status;
    const delta = retainedRows(base, metadata(saved.project, saved.revisionPacksOf), metadata(project, revisionPacks, snapshot));
    return {...delta, ...(project.name !== base.header.name ? {header:{...base.header,name:project.name}} : {})};
  }
  function manifest(file) {
    const members = F.manifestMembers(file), lists = new Map(), settings = Object.create(null), releases = [], revisionValues = [];
    for (const row of file.projectedRecords?.() ?? file.records()) {
      if (file.isOpaque(row.id)) continue;
      if (row.kind === "projectSetting") {
        if (typeof row.key !== "string" || !row.key || Object.hasOwn(settings, row.key)) fail("Duplicate or invalid project setting.");
        if (row.key.startsWith(REVISION_KEY)) { revisionValues.push([row.key, row.value]); continue; }
        settings[row.key] = row.key === "ruleSets" ? ruleSetValue(row.value, source => V.decode(source), {reading:true, newer:file.newer}) : V.decode(row.value, row.key);
      } else if (row.kind === "release") releases.push(row);
      else if (Object.hasOwn(row, "value")) {
        if (!lists.has(row.kind)) lists.set(row.kind, []);
        lists.get(row.kind).push(row);
      }
    }
    const list = kind => (lists.get(kind) ?? []).sort(ordered).map(row => {
      if (kind === "rule") return ruleValue(row.value, V.decode, {reading:true, newer:file.newer});
      if (datasheetKind(kind)) return datasheetValue(kind,V.decodeOpaque(row.value),row.id,true);
      const value = V.decode(row.value);
      if (kind === "savedQuery") return savedQuery(value, row.id, {reading:true});
      if (kind === "savedView") return savedView(value, row.id, {reading:true});
      if (kind === "slide") return checkSlide(value, row.id, {reading:true});
      return value;
    });
    if ((lists.get("slide")?.length ?? 0) > slideLimit) fail("Too many slides.");
    if (Object.hasOwn(settings, "slides")) fail("Reserved native slides setting.");
    const savedQueries = lists.get("savedQuery");
    if (savedQueries && savedQueries.length > queryRecords().savedLimit) fail("Too many saved queries.");
    if ((lists.get("savedView")?.length || 0) > savedViewLimit) fail("Too many saved views.");
    for (const [key, kind] of PROJECT_LISTS) {
      if (F.isOptionalManifestKind(kind) && Object.hasOwn(settings,key)) fail("Reserved native " + key + " setting.");
      if (lists.has(kind)) settings[key] = list(kind);
    }
    for (const [key, kind] of LINK_MAPS) {
      if (Object.hasOwn(settings, key)) fail("Reserved native " + key + " setting.");
      if (lists.has(kind)) settings[key] = Object.fromEntries(lists.get(kind).map(row =>
        [row.id, linkValue(kind, V.decode(row.value), row.id, true)]));
    }
    if (lists.has("rule") && !object(settings.rules)) fail("Native rules need their project rule book.");
    if (settings.rules) settings.rules.list = list("rule");
    delete settings.layerSpellings;
    Layers.readRules(settings);
    if (settings.signals) { settings.signals.signals = list("signal"); settings.signals.tags = list("tag"); }
    if (settings.review) {
      settings.review.records = Object.fromEntries([...list("reviewThread"), ...list("reviewReply")].map(row => [row.id, row]));
    }
    const {id, name, entryDocument} = file.header;
    const project = {...settings, format: "atrium", version: 1, formatVersion: EDITOR_FORMAT, id, name, documents: [], library: []};
    // The board revisions, and the chunk packs each reads: the reader's to load on demand (revisionPackChunks).
    const revisions = readRevisions(revisionValues);
    if (revisions.entries.length) project.revisions = revisions.entries;
    if (revisions.unavailable.length) project.revisionsUnavailable = revisions.unavailable;
    // A working revision that states no status is the open draft. An open draft never shares a stored revision's ID, so
    // one that does stays as written.
    if (object(project.revision) && !revisions.entries.some(r => r.id === project.revision.id)) project.revision.status ??= "draft";
    // Projected records use the existing editor model. Its validators need the source
    // compatibility mode, while the single-file interchange stamp remains independent.
    delete project.atriumCompat;
    if (file.readOnly) project.atriumCompat = compatibility(file);
    else if (file.newer) project.atriumCompat = {newer: file.header.formatVersion};
    return {project, members: members.sort(ordered), releases, revisionPacks: revisions.packs, revisionPacksOf: revisions.packsOf, entryDocument,
      ...(file.readOnly ? {readOnly:true, unsupportedFeatures:file.unsupportedFeatures ?? []} : {})};
  }

  // A release an older Waffle saved with its own frozen copy (a release row and a snapshot asset): read as its letter
  // only, kept byte for byte, never converted.
  const releaseDescriptors = rows => rows.map(({id, value}) => ({id, name:value?.name, letter:value?.letter}));

  // ---- board revisions and their chunk packs
  // A revision (revision-store.js) is the setting boardRevision.<id>: {format: "waffle-revision-2", order, entry, packs}. order
  // keeps the list's order (a key that sorts as text); entry is the revision as the editor holds it: its root (the
  // snapshot's top chunk) and assets (the binary members its files reference, by digest) included; packs are the chunk
  // packs it reads. A reader that does not know the format tag, a status, a pack's media type, or
  // that finds more revisions or packs than it reads, lists the revision as unavailable and keeps its setting as it is.
  // A pack is an asset named by its SHA-256: deterministic gzip (format-2-models.js) of one line per chunk,
  // "<32 lowercase hex hash> <chunk text>" and a line feed, sorted by hash with no repeats. A chunk's text is canonical
  // JSON behind a one-letter tag and never holds a line break. A save that freezes a revision writes new packs with the
  // chunks no kept pack holds; a pack's file is never deleted.
  const REVISION_KEY = "boardRevision.", REVISION_FORMAT = "waffle-revision-2";
  const PACK_LIMIT = 64, PACK_RAW = 16 * 1048576;
  const PACK_LINE = /^([0-9a-f]{32}) ([srfp][^\n\r]*)$/;
  function revisionsModule() {
    if (!G.WaffleRevisionStore && typeof importScripts === "function") importScripts("../../kernel/model/revision-store.js");
    // @ts-ignore Standalone CommonJS format tests use the same model.
    if (!G.WaffleRevisionStore && typeof require === "function") require("../model/revision-store.js");
    return G.WaffleRevisionStore || fail("Load the revisions model before saving board revisions.");
  }
  function packCodec() {
    if (!G.WaffleFormat2Models && typeof importScripts === "function")
      importScripts("../../shared/encoding-crypto/zip.js", "../../kernel/format2/format-2-models.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js");
    // @ts-ignore Standalone CommonJS format tests use the same codec.
    if (typeof require === "function") for (const m of ["../../shared/encoding-crypto/zip.js", "./format-2-models.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js"])
      if (!G.WaffleFormat2Models || !G.WaffleZipDeflate || !G.WaffleZip) require(m);
    return G.WaffleFormat2Models || fail("Load the chunk pack codec (format-2-models.js).");
  }
  function revisionPackRef(value) {
    const ref = assetRef(value);
    if (ref.mediaType !== MEDIA.revisionChunks) fail("Invalid revision chunk pack reference.");
    return ref;
  }
  const revisionKey = id => REVISION_KEY + (/^[A-Za-z0-9_.-]{1,48}$/.test(id) ? id : "h" + F.sha256(new TextEncoder().encode(id)).slice(0, 40));
  // The revision settings: {entries (in order), packs (every pack once), packsOf {id: refs}, unavailable [{letter, reason}]}.
  function readRevisions(values) {
    const ok = [], unavailable = [], packsOf = {}, all = new Map();
    // An unavailable revision keeps its record (key, value), which every save writes back as it is.
    let key, value;
    const away = (v, reason) => unavailable.push({letter: typeof v?.entry?.letter === "string" ? v.entry.letter : null, reason, key, value});
    for ([key, value] of values) {
      try { value = V.decode(value, key); } catch { /* silent: probe */ away(null, "The revision record cannot be read."); continue; }
      const entry = value?.entry;
      // A record a newer Waffle wrote is an object with a format tag; anything else is damage.
      if (!object(value) || typeof value.format !== "string") { away(value, "The revision record is damaged."); continue; }
      if (value.format !== REVISION_FORMAT) { away(value, "Made by a newer Waffle (" + value.format + ")."); continue; }
      if (!object(entry) || typeof entry.id !== "string" || revisionKey(entry.id) !== key || typeof entry.letter !== "string" || !/^[0-9a-f]{32}$/.test(entry.root ?? "")) { away(value, "The revision record is damaged."); continue; }
      if (!G.WaffleRevisionRecord.STATUS.includes(entry.status)) { away(value, "Its status " + entry.status + " is from a newer Waffle."); continue; }
      if (!Array.isArray(value.packs) || value.packs.length > PACK_LIMIT || value.packs.some(ref => !object(ref) || ref.mediaType !== MEDIA.revisionChunks)) {
        away(value, "Its frozen copy is stored in a way a newer Waffle reads."); continue;
      }
      let refs;
      try {
        refs = value.packs.map(revisionPackRef);
        // Check paths before either host requests assets. Keep a damaged record intact for the next save.
        if (entry.assets != null) entry.assets.forEach(binaryMember);
      } catch { /* silent: probe */ away(value, "Its frozen copy reference is damaged."); continue; }
      ok.push({order: typeof value.order === "string" ? value.order : "", entry, refs, key, value});
    }
    ok.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : F.compare(a.entry.id, b.entry.id));
    for (const [i, {entry, refs, ...row}] of ok.entries()) {
      if (i >= G.WaffleRevisionRecord.LIMIT.revisions) { ({key, value} = row); away({entry}, "More revisions than this Waffle reads."); continue; }
      packsOf[entry.id] = refs;
      for (const ref of refs) all.set(ref.sha256, ref);
    }
    return {entries: ok.slice(0, G.WaffleRevisionRecord.LIMIT.revisions).map(x => x.entry), packs: [...all.values()], packsOf, unavailable};
  }
  // The revision settings of a project, each with its packs (revisionPacks[id], else its saved ones while its root is
  // the saved root) and an order key that keeps a saved one where it can.
  // The records this build cannot read are written back from the saved manifest (previous), as they are: never from the
  // project, whose revisionsUnavailable says what it shows and is no way to add, change or drop a record. A full write
  // with no saved manifest (a copy) takes them from the project it copies.
  function revisionRows(project, previous, revisionPacks, setting) {
    const kept = previous ? readRevisions([...previous.records()].filter(row => row.kind === "projectSetting" && typeof row.key === "string" &&
      row.key.startsWith(REVISION_KEY)).map(row => [row.key, row.value])).unavailable : Array.isArray(project.revisionsUnavailable) ? project.revisionsUnavailable : [];
    const written = new Set();
    for (const x of kept)
      if (typeof x?.key === "string" && x.key.startsWith(REVISION_KEY) && x.value !== undefined && !written.has(x.key)) { written.add(x.key); setting(x.key, x.value); }
    const entries = project.revisions;
    if (!Array.isArray(entries)) return;
    const saved = new Map();
    if (previous) for (const row of previous.records())
      if (row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)) { try { saved.set(row.key, V.decode(row.value, row.key)); } catch { /* silent: probe (unreadable: kept as it is) */ } }
    let last = "";
    for (const entry of entries) {
      const key = revisionKey(entry.id), before = saved.get(key);
      if (written.has(key)) fail("Rev " + entry.letter + " collides with a revision this Waffle cannot read.");
      const packs = revisionPacks?.[entry.id] ?? (before?.entry?.root === entry.root ? before.packs : null);
      if (!Array.isArray(packs)) fail("Rev " + entry.letter + " has no saved frozen copy. Read the frozen revisions, then save again.");
      const order = typeof before?.order === "string" && before.order > last ? before.order : between(last, null);
      last = order;
      setting(key, {format: REVISION_FORMAT, order, entry, packs: packs.map(revisionPackRef).sort((a, b) => F.compare(a.sha256, b.sha256))});
    }
  }
  // ---- a revision's snapshot: native files (revision-store.js stores them as chunks)
  // A revision's design is the set of files the folder writer produces for it: a manifest with the design's own rows
  // and every member file (documents, libraries, layout blocks). Assets, 3D models and blobs are referenced by their
  // digests, never copied: the revision lists them (entry.assets), so the project's closure keeps them while it exists.
  // Import bindings and their retained originals describe how the live project came from a foreign file; no output
  // depends on them, and a snapshot holds none. reuse(doc): {bytes, refs} the writer gave this unchanged document
  // before (a saved member, or the last park), else null. Returns {manifestPath, files: [{path, bytes}], refs (binary
  // members, sorted by digest), payloads: [{path, mediaType, bytes}] (heldBytes, for the next save to write),
  // owners: [{doc, bytes, refs}] (documents written now, for the caller's reuse)}.
  const binaryKinds = new Set(["asset", "model", "snapshot"]);
  const binaryRef = ref => ({sha256: ref.sha256, mediaType: ref.mediaType, byteLength: ref.byteLength});
  function revisionFiles(design, {reuse} = {}) {
    const reused = new Map();
    const lite = {...design, documents: (design.documents || []).map(doc => {
      const hit = doc?.id && reuse?.(doc);
      if (!hit) return doc;
      reused.set(doc.id, hit);
      return {id: doc.id, kind: doc.kind, name: doc.name, items: []};
    })};
    let conv;
    seededIds = {owner: null, counts: new Map()};
    try { conv = fromEditor(lite); } finally { seededIds = null; }
    const refs = new Map(), addRefs = list => { for (const r of list) if (binaryKinds.has(r.kind ?? "asset")) refs.set(r.sha256 + " " + (r.mediaType || ""), binaryRef(r)); };
    const files = [], owners = [], byId = new Map(design.documents.map(d => [d.id, d])), put = [];
    let root = conv.manifest;
    for (const {path, file} of conv.files) {
      if (file === conv.manifest) continue;
      const hit = reused.get(file.header.id);
      if (hit) {
        files.push({path, bytes: hit.bytes});
        addRefs(hit.refs);
        // The member's table feature is the reused file's.
        const head = JSON.parse(new TextDecoder().decode(hit.bytes.subarray(0, Math.max(0, hit.bytes.indexOf(10)))));
        const row = root.get(file.header.id), need = !!head.requires?.includes(F.tableFeature);
        if (row && need !== !!row.requires?.includes(F.tableFeature)) {
          const {requires, ...rest} = row; void requires;
          put.push({...rest, ...(need ? {requires: [F.tableFeature]} : {})});
        }
        continue;
      }
      const bytes = F.serialize(file), deps = dependencies(file).filter(r => binaryKinds.has(r.kind));
      files.push({path, bytes});
      addRefs(deps);
      if (byId.has(file.header.id)) owners.push({doc: byId.get(file.header.id), bytes, refs: deps.map(r => ({...binaryRef(r), kind: r.kind}))});
    }
    if (put.length) {
      root = F.edit(root, {put});
      const need = [...root.records()].some(r => r.kind === "document" && r.requires?.includes(F.tableFeature));
      if (need !== !!root.header.requires?.includes(F.tableFeature)) root = F.applyDelta(root, {header: F.withTable(root.header, need)}).file;
    }
    addRefs(dependencies(root).filter(r => binaryKinds.has(r.kind)));
    return {manifestPath: conv.manifestPath, files: [{path: conv.manifestPath, bytes: F.serialize(root)}, ...files],
      refs: [...refs.values()].sort((a, b) => F.compare(a.sha256, b.sha256) || F.compare(a.mediaType, b.mediaType)),
      payloads: heldBytes({payloads: conv.assets, models: conv.models}), owners};
  }
  // A design's manifest as a snapshot holds it: without the board revisions, the releases an older Waffle saved and the
  // import bindings (history, not design: a snapshot is the design alone).
  function designManifest(file) {
    const remove = [...file.records()].filter(row => row.kind === "release" || row.kind === "importIndex" ||
      row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)).map(row => row.id);
    return remove.length ? F.edit(file, {remove}) : file;
  }
  // A snapshot manifest's working revision record set to the one the revision is frozen or parked as.
  function withRevisionRecord(file, record) {
    const row = [...file.records()].find(r => r.kind === "projectSetting" && r.key === "revision");
    const value = V.encode(record, "revision");
    if (row) return JSON.stringify(row.value) === JSON.stringify(value) ? file : F.edit(file, {put: [{...row, value}]});
    const ids = new Set([file.header.id, ...[...file.records()].map(r => r.id)]), allocate = idPool([...ids]);
    return F.edit(file, {put: [{kind: "projectSetting", id: allocate(revisionSettingId(file.header.id)), key: "revision", value}]});
  }
  // A snapshot's files read as a project of their own format version, as Open reads a folder: the manifest, then each
  // member, a document raised by the registered native upgrades (format-2-upgrades.js) when it is an older minor.
  // files: Map(path -> bytes). Returns the design as the editor model.
  // onMember(ref, file): each member as read (its record, the file as parsed).
  function projectOfFiles(files, manifestPath, {upgrades = G.WaffleFormat2Upgrades?.current, onMember} = {}) {
    const get = path => files.get(path) ?? fail("The revision's file " + path + " is missing.");
    const root = parse(get(manifestPath), {kind: "project"});
    if (root.readOnly) fail("This revision was saved by a newer Waffle and is read-only here.");
    const read = manifest(root), project = read.project, blocks = [];
    const raise = (file, kind, id) => {
      if (file.readOnly || file.retainsSyntax || !upgrades?.pending(file.header.formatVersion)) return file;
      const {header, records} = upgrades.project(file.header, file.records());
      return F.create(header, records, readOptions(kind, id));
    };
    for (const ref of read.members) {
      if (Object.hasOwn(F.documentSuffix, ref.kind)) {
        const file = parse(get(ref.path), {kind: ref.kind, id: ref.id});
        F.checkMemberVersion(root, file);
        onMember?.(ref, file);
        project.documents.push(document(raise(file, ref.kind, ref.id), {name: ref.name, nativeAssets: true}));
      } else if (ref.kind === "library") project.library.push(library(parse(get(ref.path), {kind: "library", id: ref.id})));
      else if (ref.kind === "block") blocks.push(block(parse(get(ref.path), {kind: "block", id: ref.id})));
    }
    if (blocks.length) project.layoutBlocks = blocks;
    return project;
  }
  // chunks: [hash, text] pairs (or a Map). Returns the pack's uncompressed bytes.
  function utf8Length(s) {
    let n = s.length;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c >= 0x80) n += c < 0x800 || c >= 0xd800 && c <= 0xdfff ? 1 : 2; }
    return n;
  }
  function revisionPack(chunks) {
    const rows = [...chunks].sort((a, b) => F.compare(a[0], b[0]));
    let text = "";
    for (const [i, [hash, chunk]] of rows.entries()) {
      const line = hash + " " + chunk;
      if (!PACK_LINE.test(line) || i && rows[i - 1][0] === hash) fail("Invalid revision chunk.");
      text += line + "\n";
    }
    return new TextEncoder().encode(text);
  }
  // The deterministic gzip of the 3D models (format-2-models.js): a fixed 10-byte header, one DEFLATE stream, CRC-32
  // and length. A pack is named by the digest of these stored bytes; its lines name each chunk by its own digest.
  const PACK_READ = 32 * 1048576;
  // Read: any single-member gzip stream (RFC 1952, whatever its optional header fields), since a pack is named by its
  // stored bytes and another compressor gives another name for the same chunks. Written: the deterministic one.
  function packInflate(stored) {
    packCodec();
    const damaged = () => fail("A revision chunk pack is damaged.");
    if (stored.length < 18 || stored[0] !== 0x1f || stored[1] !== 0x8b || stored[2] !== 8 || stored[3] & 0xe0) damaged();
    let at = 10;
    const flags = stored[3];
    if (flags & 4) at += 2 + (stored[at] | stored[at + 1] << 8);
    for (const bit of [8, 16]) if (flags & bit) { while (at < stored.length && stored[at]) at++; at++; }
    if (flags & 2) at += 2;
    if (at > stored.length - 8) damaged();
    const trailer = new DataView(stored.buffer, stored.byteOffset + stored.length - 8, 8), n = trailer.getUint32(4, true);
    // DEFLATE expands at most 1032 to 1: a length beyond that is a broken trailer (a truncated pack), not a big one.
    if (n > (stored.length - at) * 1032) damaged();
    if (n > PACK_READ) fail("A revision chunk pack is larger than this Waffle reads.");
    const Z = G.WaffleZip;
    if (!Z?.inflate || !Z?.crc32) fail("Load the chunk pack codec (format-2-models.js).");
    let raw;
    try { raw = Z.inflate(stored.subarray(at, -8), n, n, true); } catch { /* silent: probe (the stream is the answer) */ damaged(); }
    if (raw.length !== n || Z.crc32(raw) !== trailer.getUint32(0, true)) damaged();
    return raw;
  }
  // A pack's chunks as {hash: text}, its bytes checked against ref (digest and length) when one is given.
  function revisionPackChunks(input, ref) {
    const bytes = byteView(input);
    if (ref && (revisionPackRef(ref).byteLength !== bytes.length || F.sha256(bytes) !== ref.sha256)) fail("A revision chunk pack does not match its reference.");
    const out = {}, text = new TextDecoder("utf-8", {fatal: true}).decode(packInflate(bytes));
    if (text && !text.endsWith("\n")) fail("A revision chunk pack is truncated.");
    let previous = "";
    for (const line of text ? text.slice(0, -1).split("\n") : []) {
      const m = PACK_LINE.exec(line);
      if (!m || m[1] <= previous) fail("A revision chunk pack is damaged.");
      out[previous = m[1]] = m[2];
    }
    return out;
  }
  // Stage packs of these chunks for the save (state.payloads), each at most PACK_RAW bytes before compression, and
  // return them as [{ref, hashes}].
  function stageRevisionPacks(state, chunks) {
    const out = [], rows = [...chunks].sort((a, b) => F.compare(a[0], b[0]));
    for (let i = 0; i < rows.length;) {
      let size = 0, j = i;
      // Measured in UTF-8 bytes, as a reader bounds it (PACK_READ): a chunk of BMP text is up to 3 bytes a code unit.
      while (j < rows.length && (j === i || size + rows[j][0].length + utf8Length(rows[j][1]) + 2 <= PACK_RAW)) size += rows[j][0].length + utf8Length(rows[j++][1]) + 2;
      const part = rows.slice(i, j);
      out.push({ref: attach(state, packCodec().encode(revisionPack(part)), MEDIA.revisionChunks), hashes: part.map(([h]) => h)});
      i = j;
    }
    return out;
  }
  // The packs each revision reads after a save (revision-store.js packPlan): its kept packs, and the new ones if it reads them.
  function revisionPacksOf(plan, fresh) {
    const keep = new Map(plan.keep.map(ref => [ref.sha256, ref])), out = {};
    for (const [id, use] of Object.entries(plan.entries)) out[id] = [...use.keep.map(sha => keep.get(sha)), ...(use.fresh ? fresh.map(pack => pack.ref) : [])];
    return out;
  }

  function assignMissingIds(project) {
    const assignable = [...project.documents, ...project.library, ...project.documents.flatMap(doc => doc.items ?? [])];
    const hasId = item => typeof item.id === "string" && item.id.length > 0;
    if (assignable.every(hasId)) return;
    const allocate = idPool(assignable.filter(hasId).map(item => item.id));
    for (const item of assignable) if (!hasId(item)) item.id = allocate();
  }
  function assignRuleIds(project) {
    const templates = Array.isArray(project.ruleSets?.sets) ? project.ruleSets.sets : [];
    const lists = [project.rules?.list, ...templates.map(set => set?.rules?.list)];
    if (!lists.some(Array.isArray)) return;
    const uuid = uuidAllocator(), current = new Map();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const rule of list) {
        if (!object(rule) || uuid.isV7(rule.id)) continue;
        const earlier = rule.id;
        if (seededIds) seededIds.owner = "rules";
        rule.id = newRecordId();
        if (list !== project.rules?.list || typeof earlier !== "string") continue;
        if (!current.has(earlier)) current.set(earlier, []);
        current.get(earlier).push(rule);
      }
    }
    // Old projects can reuse an ID on separately scoped boards. A waiver's
    // board and rule name disambiguate which authored constraint it refers to.
    for (const doc of project.documents) {
      if (!Array.isArray(doc.drcWaivers)) continue;
      for (const waiver of doc.drcWaivers) {
        const candidates = current.get(waiver?.ruleId)?.filter(rule => (!rule.boards || rule.boards.includes(doc.id)) &&
          !rule.exceptBoards?.includes(doc.id) && (!waiver.rule || waiver.rule === rule.name));
        if (candidates?.length === 1) waiver.ruleId = candidates[0].id;
      }
    }
  }
  function buildFiles(project, options, state, currentCopper = currentCertifiedPours(project)) {
    const claimedIds = new Set();
    for (const owner of [...project.documents, ...project.library]) {
      if (!owner.id || claimedIds.has(owner.id)) fail("Duplicate or missing owner ID.");
      claimedIds.add(owner.id);
      for (const item of owner.items ?? []) if (item.id) {
        if (claimedIds.has(item.id)) fail("Duplicate project object ID.");
        claimedIds.add(item.id);
      }
    }
    const allocate = idPool(claimedIds);
    const id = allocate(options.projectId || project.id);
    // A new manifest ID would orphan every frozen copy. Old unbound snapshots shared a seeded ID.
    if (project.revisions?.length && id !== project.id)
      fail("Cannot save revision history without its original project ID. Restore the original project from a backup.");
    const manifestPath = options.manifestPath ? F.portablePath(options.manifestPath) : namePart(project.name, "Project") + ".waffle";
    const pathFor = pathPool([manifestPath]);
    const files = [], references = [];
    const docOrder = initialOrder(project.documents.length), libraryOrder = initialOrder(project.library.length);
    for (const [index, doc] of project.documents.entries()) {
      const suffix = F.documentSuffix[doc.kind];
      if (!suffix || typeof suffix !== "string") fail("Unknown document kind.");
      const path = pathFor("", doc.name, suffix), name = pathStem(path, suffix);
      if (seededIds) seededIds.owner = doc.id;
      const file = createDocument(doc, {state, blobs: project.blobs, allocate}), polygons = state.valuesOnly && new Map();
      references.push({kind: "document", id: doc.id, docKind: doc.kind, name, path, order: docOrder[index],
        ...(file.header.requires?.includes(F.tableFeature) ? {requires:[F.tableFeature]} : {})});
      files.push(state.valuesOnly ? {path, header: file.header, polygons, value: document(file, {name, nativeAssets: true,
        onItem: record => { if (record.kind === "polygon") polygons.set(record.id, record); }})} : {path, file});
    }
    for (const [index, definition] of project.library.entries()) {
      // Where the engine offers it (the MCP host's): what an import leaves behind for its documents and a large library
      // is not reused in time by JavaScriptCore's own collections, so a large import would peak far higher.
      if (state.valuesOnly && index % 100 === 0) globalThis.gc?.();
      const path = pathFor("libraries/", definition.name, ".wlib");
      if (seededIds) seededIds.owner = definition.id;
      const file = createLibrary(definition, {state, blobs: project.blobs, allocate});
      references.push({kind: "library", id: definition.id, path, order: libraryOrder[index]});
      files.push(state.valuesOnly ? {path, header: file.header, value: library(file)} : {path, file});
    }
    const blocks = project.layoutBlocks || [], blockOrder = initialOrder(blocks.length);
    for (const [index, value] of blocks.entries()) {
      if (seededIds) seededIds.owner = value.id;
      const blockId = allocate(value.id);
      const path = pathFor("libraries/", value.name, ".wblock");
      references.push({kind: "layoutBlock", id: blockId, path, order: blockOrder[index]});
      files.push({path, file: createBlock(value, blockId, {state, blobs: project.blobs})});
    }
    for (const ref of options.importIndexes || []) references.push({...ref, kind: "importIndex"});
    // The frozen revisions' chunks: packs of those their roots reach (revision-store.js packPlan); and the bytes
    // they name that the editor held only in memory.
    stageHeld(state, project.revisionAssets);
    let revisionPacks;
    if (project.revisions?.length) {
      const plan = revisionsModule().packPlan(project, []);
      revisionPacks = revisionPacksOf(plan, stageRevisionPacks(state, plan.chunks));
    }
    if (seededIds) seededIds.owner = "manifest";
    const root = createManifest(project, {id, references, entryDocument: options.entryDocument, state, revisionPacks});
    F.manifestMembers(root);
    const result = {manifest: root, manifestPath, files: [{path: manifestPath, file: root}, ...files]};
    certifyCopper(currentCopper, result);
    return result;
  }
  function copperEngine() {
    if (!G.WaffleCopper.provider() && typeof importScripts === "function") {
      if (!G.WaffleTranslatorWorkerModules) importScripts("../../translator-worker-modules.js");
      const files = G.WaffleTranslatorWorkerModules["polygon-pour"].filter(p => !(p === "kernel/trace/kernel-host.js" && G.WaffleKernelHost));
      importScripts(...files.map(path => "../../" + path));
    }
    const provider = G.WaffleCopper.provider();
    if (!provider) fail("Load the copper geometry verifier before saving a filled polygon.");
    return provider;
  }
  // The owner of the board stamp (pcb-pours.js), which the engine loads. A page that shows stored copper has it.
  function boardStamp() {
    if (!G.WafflePCBPours) copperEngine();
    return G.WafflePCBPours;
  }
  function adoptSourceCopper(project) {
    if (project.documents.some(d => d.pcbDrawing?.sourceFill === true)) copperEngine().adoptSource(project);
  }
  // negation: the editor's Single "\" negation preference, where this is a worker.
  function currentCertifiedPours(project, negation, adopted) {
    project.documents = project.documents.map(doc => G.WaffleCopper.asSaved(doc, project));
    // Only a verified import or a committed fill supplies a current input stamp. An
    // ordinary save after moving a track must preserve the old basis, even if stale.
    const current = new Map();
    current.stamps = new Set();
    current.artwork = new Set();
    current.verifyCustom = new Set();
    if (adopted?.size) {
      for (const doc of project.documents) {
        const entry = adopted.get(doc.id);
        if (!entry) continue;
        if (entry.stamp) current.stamps.add(doc.id);
        if (entry.verifyCustom) current.verifyCustom.add(doc.id);
        if (entry.ids.length || entry.verifyCustom) current.set(doc.id, entry.ids);
      }
    }
    // Verified source hatches already have per-polygon bases after adoption. Reissue only
    // contour-backed board stamps here. A raw hatch awaiting repair keeps its original stamp.
    const certified = project.documents.filter(doc => !adopted?.has(doc.id) && G.WaffleCopper.certified(doc));
    if (!certified.length) return current;
    const stamped = certified.filter(doc => doc.sourcePourSignature), boards = certified.filter(doc => doc.pcbDrawing?.pourSignatures);
    const defs = new Map(project.library.map(d => [d.id, d]));
    for (const doc of stamped) {
      if (boardStamp().matchesSignature(doc, defs, project)) current.stamps.add(doc.id);
      if (boardStamp().heldArtwork(doc.pcbDrawing?.importedPourSignature, doc, defs, project)) current.artwork.add(doc.id);
    }
    const engine = boards.length ? copperEngine() : null;
    engine?.letterText(negation);
    for (const board of boards) {
      const verified = new Set(engine.inspect(board, defs, {project}).verified);
      const owners = new Set(board.pcbDrawing.pours?.map(r => r.polygon));
      for (const item of board.items) if (item.sourcePour != null) owners.add(item.sourcePour);
      const ids = board.items.filter(p => p.kind === "polygon" && verified.has(p.id) &&
        board.pcbDrawing.pourSignatures[p.id] && (p.copperBasis || owners.has(p.id))).map(p => p.id);
      current.set(board.id, ids);
    }
    return current;
  }
  function certifyCopper(current, result) {
    if (![...current.values()].some(ids => ids.length) && !current.stamps?.size && !current.artwork?.size) return;
    const engine = [...current.values()].some(ids => ids.length) ? copperEngine() : null;
    const {project: native, members} = manifest(result.manifest);
    const names = new Map(members.map(m => [m.id, m.name])), files = new Map();
    const read = (member, id) => member.value ?? document(member.file, {name: names.get(id)});
    // A member that quantize keeps as its value is certified in that value, any other in its file.
    for (const member of result.files) {
      const header = member.header ?? member.file.header;
      if (header.kind === "library") native.library.push(member.value ?? library(member.file));
      if (header.kind === "schematic") native.documents.push(read(member, header.id));
      else if (F.documentSuffix[header.kind]) files.set(header.id, member);
    }
    const nativeDefs = new Map(native.library.map(d => [d.id, d]));
    const boards = new Map();
    for (const documentId of new Set([...current.keys(), ...(current.stamps || []), ...(current.artwork || [])])) {
      const board = read(files.get(documentId), documentId);
      native.documents.push(board); // Inherited rules require the board to belong to this project.
      boards.set(documentId, board);
    }
    // Text on copper can show a field of any document (=B2.Value of a part on another board).
    if (engine && [...boards.values()].some(board => engine.showsFields(board, nativeDefs)))
      for (const [id, member] of files) if (!boards.has(id)) native.documents.push(read(member, id));
    for (const [documentId, ids] of current) {
      const member = files.get(documentId), board = boards.get(documentId);
      const checkCustom = !!current.verifyCustom?.has(documentId);
      if (!ids.length && !checkCustom) continue;
      // Physical source dimensions can fall between native nanometres. Establish the
      // retained contour against the same canonical values a fresh reader will see.
      // Share per-row hashes across the project and board-only passes (board is immutable here).
      const mirrorSignatures = new WeakMap(), sharedTable = {};
      const inputs = engine.signatures(board, nativeDefs, {project:native, mirrorSignatures, sharedTable});
      if (checkCustom && Object.values(inputs).includes(null)) {
        // An unanswerable custom copper rule refuses adoption, leaving sourceFill intact and links empty.
        if (board.pcbDrawing) {
          board.pcbDrawing.sourceFill = true;
          if (Array.isArray(board.pcbDrawing.pours)) for (const r of board.pcbDrawing.pours) if (Array.isArray(r.links) && r.links.length) r.links = [];
        }
        continue;
      }
      if (!ids.length) continue;
      const boardInputs = native.rules != null && board.rules == null ? engine.signatures(board, nativeDefs, {boardOnly:true, mirrorSignatures, sharedTable}) : null;
      const bases = engine.savedBases(board, inputs, ids, boardInputs), put = [];
      for (const [id, basis] of bases) {
        const row = member.value ? member.polygons.get(id) : member.file.get(id);
        if (row?.kind === "polygon") put.push({...row, copperBasis:basis});
      }
      if (member.value) {
        const certified = new Map(put.map(row => [row.id, itemProjection(F.written(row), {})]));
        board.items = board.items.map(item => certified.get(item.id) ?? item);
      } else if (put.length) member.file = F.edit(member.file, {put});
    }
    for (const documentId of new Set([...(current.stamps || []), ...(current.artwork || [])])) {
      const member = files.get(documentId), board = boards.get(documentId);
      const settings = member.value ?? [...member.file.records()].find(row => row.kind === "documentSettings");
      const stamp = current.stamps.has(documentId) && boardStamp().signature(board, nativeDefs, native) || board.sourcePourSignature;
      const artwork = current.artwork.has(documentId) && boardStamp().artworkSignature(board, nativeDefs, native) || board.pcbDrawing?.importedPourSignature;
      if (!settings || stamp === board.sourcePourSignature && artwork === board.pcbDrawing?.importedPourSignature) continue;
      const put = values => {
        values.sourcePourSignature = stamp;
        if (artwork) values.pcbDrawing.importedPourSignature = artwork;
        return values;
      };
      put(board);
      if (member.value) continue;
      member.file = F.edit(member.file, {put: [{...settings, value: V.encode(put(V.decode(settings.value)))}]});
    }
  }
  // A save's members as the editor model: the project its manifest names, with every document and
  // library member read back the way a reopened project reads it (buildFiles valuesOnly; renderAsset aside).
  function readBack(result) {
    const {project, members} = manifest(result.manifest), names = new Map(members.map(m => [m.id, m.name]));
    for (const {header, value} of result.files.slice(1)) {
      if (header?.kind === "library") project.library.push(value);
      else if (value) project.documents.push(Object.assign(value, {name: names.get(header.id)}));
    }
    return project;
  }
  // The live value as the file gives it back: the reader's values in the reader's key order (rule and
  // room digests read the order), then what the file does not hold, kept from the live value (model
  // and image payloads, source bookkeeping). Of the fields only the file supplies, the import takes the
  // record IDs that name pins and pads (terminalProjection) and the copper basis a save certifies.
  const fileFields = new Set([...terminalProjection, "copperBasis"]);
  const isComposite = value => value !== null && typeof value === "object";
  function asRead(live, read) {
    const lc = isComposite(live), rc = isComposite(read);
    if (!lc || !rc) return !lc && !rc && typeof live === typeof read ? read : live;
    if (Array.isArray(live) || Array.isArray(read)) {
      if (!Array.isArray(live) || !Array.isArray(read)) return live;
      const n = live.length;
      if (n === read.length) {
        let sameNums = true;
        for (let i = 0; i < n; i++) {
          if (typeof live[i] !== "number" || typeof read[i] !== "number") { sameNums = false; break; }
        }
        if (sameNums) return read;
      }
      const out = new Array(n);
      for (let i = 0; i < n; i++) out[i] = asRead(live[i], read[i]);
      return out;
    }
    const out = {}, rKeys = Object.keys(read);
    for (let i = 0; i < rKeys.length; i++) {
      const key = rKeys[i];
      if (Object.hasOwn(live, key)) out[key] = asRead(live[key], read[key]);
      else if (fileFields.has(key)) out[key] = read[key];
    }
    const lKeys = Object.keys(live);
    for (let i = 0; i < lKeys.length; i++) {
      const key = lKeys[i];
      if (!Object.hasOwn(out, key)) out[key] = live[key];
    }
    return out;
  }
  // Standard CAD items that quantize directly in place without special record projections
  // (excludes textframe/math/richtext/widget/frame/calculation/image/imageMarkup/inkStroke).
  const DIRECT_ITEM_KINDS = new Set(["part", "wire", "track", "graphic", "label", "netlabel", "junction", "via", "pad",
    "polygon", "power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness",
    "noerc", "directive", "compilemask", "blanket", "notesLayer", "sticky", "callout", "reviewItem"]);
  const DIRECT_LIB_OMIT = new Set(["id", "name", "sourceName", "source", "attribution", "layerSpellings"]);
  const SYMBOL_MEMBER_KEYS = new Set(["pins", "shapes"]);
  const FOOTPRINT_MEMBER_KEYS = new Set(["pads", "shapes", "bodies3d", "bodyModels"]);
  const probeResidual = Object.assign(() => {}, {bailOnResidual: true});
  function certifyCopperInPlace(current, project) {
    if (![...current.values()].some(ids => ids.length) && !current.stamps?.size && !current.artwork?.size && !current.verifyCustom?.size) return;
    const engine = [...current.values()].some(ids => ids.length) || current.verifyCustom?.size ? copperEngine() : null;
    const defs = new Map(project.library.map(d => [d.id, d]));
    const byId = new Map(project.documents.map(d => [d.id, d]));
    for (const [documentId, ids] of current) {
      const board = byId.get(documentId);
      const checkCustom = !!current.verifyCustom?.has(documentId);
      if (!board || (!ids.length && !checkCustom)) continue;
      const mirrorSignatures = new WeakMap(), sharedTable = {};
      const inputs = engine.signatures(board, defs, {project, mirrorSignatures, sharedTable});
      if (checkCustom && Object.values(inputs).includes(null)) {
        if (board.pcbDrawing) {
          board.pcbDrawing.sourceFill = true;
          if (Array.isArray(board.pcbDrawing.pours)) for (const r of board.pcbDrawing.pours) if (Array.isArray(r.links) && r.links.length) r.links = [];
        }
        continue;
      }
      if (!ids.length) continue;
      const boardInputs = project.rules != null && board.rules == null ? engine.signatures(board, defs, {boardOnly: true, mirrorSignatures, sharedTable}) : null;
      const bases = engine.savedBases(board, inputs, ids, boardInputs);
      if (bases.size) {
        for (let i = 0; i < board.items.length; i++) {
          const item = board.items[i];
          if (item.kind === "polygon") {
            const basis = bases.get(item.id);
            if (basis !== undefined) item.copperBasis = basis;
          }
        }
      }
    }
    for (const documentId of new Set([...(current.stamps || []), ...(current.artwork || [])])) {
      const board = byId.get(documentId);
      if (!board) continue;
      const stamp = current.stamps.has(documentId) && boardStamp().signature(board, defs, project) || board.sourcePourSignature;
      const artwork = current.artwork.has(documentId) && boardStamp().artworkSignature(board, defs, project) || board.pcbDrawing?.importedPourSignature;
      if (stamp === board.sourcePourSignature && artwork === board.pcbDrawing?.importedPourSignature) continue;
      board.sourcePourSignature = stamp;
      if (artwork) board.pcbDrawing.importedPourSignature = artwork;
    }
  }
  function quantizeItemFallback(doc, item, state, board, spellings, blobs) {
    const row = itemRecord(Layers.itemAsWritten(doc, item), doc.id, "a", state, undefined, blobs);
    const projected = itemProjection(F.written(row), {nativeAssets: true});
    const back = board ? Layers.read(projected, row.id, spellings) : projected;
    return asRead(item, back);
  }
  function quantizeLibraryInPlace(definition, state, allocate) {
    if (definition.layerSpellings || definition.model3d || definition.footprint?.model3d || definition.footprints ||
        definition.footprint?.bodyModels?.length || typeof definition.id !== "string" || !definition.id) return false;
    const owner = definition.id, path = [];
    // Check anonymous member lists with probeResidual first: any sub-nm rounding residual requires exactAddress.
    for (const {keys, kind, terminalIdentity} of libraryMembers) {
      const parent = parentAt(definition, keys), field = keys.at(-1), list = parent?.[field];
      if (list !== undefined && !Array.isArray(list)) return false;
      if (!list?.length) continue;
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry || typeof entry !== "object") return false;
        const authored = typeof entry.id === "string" && entry.id ? entry.id : null;
        const onRes = authored ? residual(state, owner, authored, kind) : probeResidual;
        const r = V.quantize(entry, "", path, onRes, F.repaired, true, false, 0, terminalIdentity ? terminalProjection : null);
        if (r === V.FALLBACK) return false;
      }
    }
    // Quantize remaining top-level definition fields (skipping already-visited member lists and omitted keys).
    const keys = Object.keys(definition);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (DIRECT_LIB_OMIT.has(k)) continue;
      if (F.repaired(k) !== k) return false;
      const val = definition[k];
      if (val === undefined) continue;
      if (k === "symbol" || k === "footprint") {
        if (!object(val)) {
          const r = V.quantize(val, k, [k], undefined, F.repaired, true, false, 0);
          if (r === V.FALLBACK) return false;
          if (!Object.is(r, val)) definition[k] = r;
          continue;
        }
        const skip = k === "symbol" ? SYMBOL_MEMBER_KEYS : FOOTPRINT_MEMBER_KEYS;
        const r = V.quantize(val, k, [k], undefined, F.repaired, true, false, 0, skip);
        if (r === V.FALLBACK) return false;
      } else {
        const r = V.quantize(val, k, [k], undefined, F.repaired, true, false, 0);
        if (r === V.FALLBACK) return false;
        if (!Object.is(r, val)) definition[k] = r;
      }
    }
    if (typeof definition.name === "string") definition.name = F.repaired(definition.name);
    // Repair strings inside kept attribution/source fields (matching librarySource/attribution).
    const repairAttribution = v => {
      for (const f of ["credit", "licence", "licenceText"]) if (typeof v[f] === "string") v[f] = F.repaired(v[f]);
      for (const f of ["sourceUrl", "licenceUrl"]) if (typeof v[f] === "string" && ATTRIBUTION_URL.test(v[f])) v[f] = F.repaired(v[f]);
    };
    for (const k of ["source", "attribution"]) {
      const v = definition[k];
      if (object(v)) {
        repairAttribution(v);
        if (k === "source" && object(v.attribution)) repairAttribution(v.attribution);
      }
    }
    // Assign terminal nativeId/nativeIdOwner from the project's allocate pool (matching buildFiles + memberRecords).
    for (const {keys: mkeys, terminalIdentity} of libraryMembers) {
      if (!terminalIdentity) continue;
      const parent = parentAt(definition, mkeys), list = parent?.[mkeys.at(-1)];
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        const owned = !entry.nativeIdOwner || entry.nativeIdOwner === owner;
        const nativeId = owned && typeof entry.nativeId === "string" && entry.nativeId ? entry.nativeId : undefined;
        entry.nativeId = allocate(nativeId, "owner/" + owner);
        entry.nativeIdOwner = owner;
      }
    }
    const readDef = Layers.readDefinition(definition);
    delete readDef.layerSpellings;
    return readDef;
  }
  function quantizeSlow(project, state, adopted) {
    const read = readBack(writeProject(project, {adopted}, state));
    const documents = new Map(read.documents.map(doc => [doc.id, doc])), library = new Map(read.library.map(def => [def.id, def]));
    project.documents = project.documents.map(doc => {
      const back = documents.get(doc.id), live = doc.items, backItems = back.items;
      let itemsMap = null;
      back.items = doc.items = null;
      // Item by item in place: the live item and the one read back go as soon as they are one.
      for (let index = 0; index < live.length; index++) {
        const item = live[index];
        let backItem = !itemsMap && backItems[index]?.id === item.id ? backItems[index] : undefined;
        if (backItem === undefined) {
          if (!itemsMap) {
            itemsMap = new Map();
            for (let j = index; j < backItems.length; j++) {
              const entry = backItems[j];
              if (entry) itemsMap.set(entry.id, entry);
            }
          }
          backItem = itemsMap.get(item.id);
          itemsMap.delete(item.id);
        } else {
          backItems[index] = null;
        }
        live[index] = asRead(item, backItem);
      }
      const quantised = asRead(doc, back);
      quantised.items = live;
      if (back.pcbDrawing?.sourceFill === true && quantised.pcbDrawing) {
        quantised.pcbDrawing.sourceFill = true;
        if (Array.isArray(quantised.pcbDrawing.pours)) for (const r of quantised.pcbDrawing.pours) if (Array.isArray(r.links) && r.links.length) r.links = [];
      }
      if (!quantised.pcbDrawing?.pourSignatures && !quantised.pcbDrawing?.pourBoardSignatures) return quantised;
      // The file keeps no live signatures: a verified pour is known by its copper basis.
      const {pourSignatures, pourBoardSignatures, pourSignatureVersion, ...drawing} = quantised.pcbDrawing;
      return {...quantised, pcbDrawing: drawing};
    });
    project.library = project.library.map(definition => asRead(definition, library.get(definition.id)));
    for (const key of Object.keys(read)) if (key !== "documents" && key !== "library" && Object.hasOwn(project, key)) project[key] = asRead(project[key], read[key]);
    return state.exact.text();
  }
  // An import holds what its native file will hold. The project is written as its first save writes it
  // and read back as a reopened project reads it, and takes the values the reader gives: lengths on the
  // 1 nm grid, angles on the nanodegree and arcs as start and sweep, by format-2-values.js alone; record
  // IDs of pins and pads; stored copper certified over those values as a save certifies it, so the
  // import itself makes no pour stale. Returns the exact values the rounding dropped, in one block
  // (format-2-units.js exactWriter; undefined without any). grid: the source's, which makes the block shorter.
  function quantize(project, grid, adopted) {
    assignMissingIds(project);
    const state = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: true, valuesOnly: true,
      exact: U.exactWriter(grid)};
    // Projects with frozen revisions, layout blocks, legacy layerSpellings or notebook tables use the full codec path.
    if (project.revisions?.length || project.layoutBlocks?.length || project.layerSpellings ||
        project.documents.some(d => d.layerSpellings || !Array.isArray(d.items) || d.items.some(tableItem))) {
      return quantizeSlow(project, state, adopted);
    }
    const claimedIds = new Set();
    for (const owner of [...project.documents, ...project.library]) {
      if (!owner.id || claimedIds.has(owner.id)) fail("Duplicate or missing owner ID.");
      claimedIds.add(owner.id);
      for (const item of owner.items ?? []) if (item.id) {
        if (claimedIds.has(item.id)) fail("Duplicate project object ID.");
        claimedIds.add(item.id);
      }
    }
    const allocate = idPool(claimedIds);
    const id = allocate(project.id);
    const currentCopper = currentCertifiedPours(project, undefined, adopted);
    assignRuleIds(project);
    const manifestPath = namePart(project.name, "Project") + ".waffle";
    const pathFor = pathPool([manifestPath]);
    const references = [];
    const docOrder = initialOrder(project.documents.length), libraryOrder = initialOrder(project.library.length);
    for (let di = 0; di < project.documents.length; di++) {
      const doc = project.documents[di];
      const suffix = F.documentSuffix[doc.kind];
      if (!suffix || typeof suffix !== "string") fail("Unknown document kind.");
      if (doc.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
      const path = pathFor("", doc.name, suffix), name = pathStem(path, suffix);
      references.push({kind: "document", id: doc.id, docKind: doc.kind, name, path, order: docOrder[di]});
      const live = doc.items, board = doc.kind === "pcb", spellings = {};
      const pathBuf = [];
      for (let i = 0; i < live.length; i++) {
        const item = live[i];
        if (!item || typeof item.id !== "string" || !item.id || !ITEM_KINDS.has(item.kind)) fail("Invalid editor item identity.");
        const hasPoint = DIRECT_ITEM_KINDS.has(item.kind) && Number.isFinite(item.x) && Number.isFinite(item.y);
        if (!DIRECT_ITEM_KINDS.has(item.kind) || hasModelPayload(item.model3d) || Object.hasOwn(item, "at") || F.repaired(item.id) !== item.id) {
          live[i] = quantizeItemFallback(doc, item, state, board, spellings, project.blobs);
          continue;
        }
        const onRes = residual(state, doc.id, item.id, item.kind);
        if (hasPoint && V.quantizePoint(item, onRes) === V.FALLBACK) {
          live[i] = quantizeItemFallback(doc, item, state, board, spellings, project.blobs);
          continue;
        }
        pathBuf.length = 0;
        const r = V.quantize(item, "", pathBuf, onRes, F.repaired, true, false, 0, hasPoint ? placedEnvelope : itemEnvelope);
        if (r === V.FALLBACK) {
          live[i] = quantizeItemFallback(doc, item, state, board, spellings, project.blobs);
          continue;
        }
        if (board) {
          const readItem = Layers.read(item, item.id, spellings);
          if (readItem !== item) live[i] = readItem;
        }
      }
      // Quantize pcbDrawing.pours in place when every region is exact on the 1 nm grid (avoids cloning huge base64 rings);
      // otherwise leave pours attached so createDocument's memberRecords handles exactAddress digests.
      let detachedPours = null;
      const rawPours = doc.pcbDrawing?.pours;
      if (Array.isArray(rawPours) && rawPours.length) {
        let poursOk = true;
        for (let pi = 0; pi < rawPours.length; pi++) {
          const region = rawPours[pi];
          if (!region || typeof region !== "object") { poursOk = false; break; }
          const authored = typeof region.id === "string" && region.id ? region.id : null;
          const onRes = authored ? residual(state, doc.id, authored, "copperRegion") : probeResidual;
          pathBuf.length = 0;
          if (V.quantize(region, "", pathBuf, onRes, F.repaired, true, false, 0) === V.FALLBACK) { poursOk = false; break; }
        }
        if (poursOk) {
          detachedPours = rawPours;
          doc.pcbDrawing.pours = [];
        }
      }
      // Document settings (outline, rooms, stackup, boardShape, sheet) stay on the full codec path so room key order is exact.
      doc.items = [];
      const settingsFile = createDocument(doc, {state, blobs: project.blobs, allocate});
      const back = document(settingsFile, {name, nativeAssets: true});
      const quantised = asRead(doc, back);
      quantised.items = live;
      if (detachedPours) {
        quantised.pcbDrawing.pours = detachedPours;
        if (board) {
          Layers.readSettings(quantised);
          delete quantised.layerSpellings;
        }
      }
      if (quantised.pcbDrawing?.pourSignatures || quantised.pcbDrawing?.pourBoardSignatures) {
        const {pourSignatures, pourBoardSignatures, pourSignatureVersion, ...drawing} = quantised.pcbDrawing;
        void pourSignatures; void pourBoardSignatures; void pourSignatureVersion;
        quantised.pcbDrawing = drawing;
      }
      project.documents[di] = quantised;
    }
    for (let li = 0; li < project.library.length; li++) {
      if (li % 100 === 0) globalThis.gc?.();
      const definition = project.library[li];
      const path = pathFor("libraries/", definition.name, ".wlib");
      references.push({kind: "library", id: definition.id, path, order: libraryOrder[li]});
      const inPlace = quantizeLibraryInPlace(definition, state, allocate);
      if (inPlace) {
        project.library[li] = inPlace;
      } else {
        const file = createLibrary(definition, {state, blobs: project.blobs, allocate});
        project.library[li] = asRead(definition, library(file));
      }
    }
    // Manifest (rules, signals, variants, outputJobs, etc.) stays on the full codec path for exact rule key order and validation.
    const root = createManifest(project, {id, references, state});
    F.manifestMembers(root);
    const {project: readManifest} = manifest(root);
    for (const key of Object.keys(readManifest)) {
      if (key !== "documents" && key !== "library" && Object.hasOwn(project, key)) {
        project[key] = asRead(project[key], readManifest[key]);
      }
    }
    certifyCopperInPlace(currentCopper, project);
    return state.exact.text();
  }
  // The save's writer: copper verified on the live values is certified again over the written ones.
  function writeProject(project, options, state) {
    // The live signature includes rule IDs. Verify it before assigning durable IDs,
    // and certify only those contours against the canonical native records afterward.
    const currentCopper = currentCertifiedPours(project, options.negation, options.adopted);
    assignRuleIds(project);
    return buildFiles(project, options, state, currentCopper);
  }
  // options.owned: the model is the caller's to give up, and is written without a copy of it.
  function fromEditor(input, options = {}) {
    const translated = input?.format === "atrium" ? null : input?.model;
    let provenance = input?.provenance ?? options.provenance;
    let project = options.owned ? translated ?? input : clone(translated ?? input);
    if (project?.format !== "atrium" || project.version !== 1 || !Array.isArray(project.documents) ||
        !Array.isArray(project.library)) fail("Expected a Waffle editor model.");
    assignMissingIds(project);
    adoptSourceCopper(project);
    const credits = new Map(project.library.map(definition => [definition.id, librarySource(definition.source)]));
    const provenanceSvc = !translated ? Host.get("translatorProvenance") : null;
    if (provenanceSvc) {
      provenance = provenance ? clone(provenance) : {version: 1, notes: []};
      project = provenanceSvc.separate(project, provenance);
    }
    for (const item of provenance?.fields || []) {
      if (item.type === "library" && !credits.get(item.id)) credits.set(item.id, librarySource(item.values?.source));
    }
    for (const definition of project.library) {
      const credit = credits.get(definition.id);
      if (credit) definition.source = credit;
    }
    const state = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: options.residuals !== false, owned: options.owned};
    const result = writeProject(project, options, state);
    // The scope of an import's exact values (translator-adapters.js settle) is not its record's: the values themselves are.
    if (provenance?.precision) {
      const {precision, ...rest} = provenance;
      void precision;
      provenance = rest;
    }
    const encodeModel = options.encodeModel ?? G.WaffleFormat2Models?.encode;
    const models = [...state.models.values()].map(model =>
      encodeModel ? {...model, bytes: encodeModel(model.raw)} : model);
    return {...result, assets: [...state.payloads.values()], models,
      report: input?.report, provenance, residuals: state.residuals, modelDiagnostics: state.modelDiagnostics};
  }
  // A revision-only member is named by digest in the manifest. Its availability cannot affect the version.
  // A first save has no verified closure yet. Resolve shared assets from the files just written.
  function projectVersion(manifest, members, convertedFiles) {
    const optional = convertedFiles && new Set(dependencies(manifest).filter(ref => ref.optional).map(ref => ref.path));
    if (optional?.size) for (const {file} of convertedFiles) {
      if (file.header.kind === "project") continue;
      for (const ref of dependencies(file)) optional.delete(ref.path);
    }
    return F.projectDigest(manifest, members.filter(member => !member.optional && !optional?.has(member.path)));
  }
  function detachImports(project, ids) {
    for (const id of ids) if (project.get(id)?.kind !== "importIndex") fail("Choose a retained import index.");
    return F.edit(project, {remove: ids});
  }

  return Object.freeze({checkSavedView, savedViewLimit, checkSlide, slideLimit, optionalProjectField, manifestField, manifestChanges,
    parse, readOptions, createManifest, withIdMemo, createDocument, createLibrary, createBlock, manifest, releaseDescriptors, revisionPackChunks, stageRevisionPacks, revisionPacksOf, heldBytes, stageHeld, revisionFiles, projectOfFiles, designManifest, withRevisionRecord, restoreResidual,
    document, documentWithDependencies, library, block, documentDependencies, ownerDependencies, documentEdits, staleTable, libraryEdits, manifestEdits, dependencies, snapshot, fromEditor, projectVersion, quantize, detachImports,
    assetRef, assetPath, modelRef, modelPath, revisionAssetPaths, pathPool, pathStem, MEDIA});
})();
