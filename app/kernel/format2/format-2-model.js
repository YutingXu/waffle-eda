"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
// Project members project to the editor's existing typed model. Filesystem grants belong to callers.
globalThis.WaffleFormat2Model = (() => {
  const G = globalThis, Host = G.WaffleKernelHost, F = G.WaffleFormat2, V = G.WaffleFormat2Values, U = G.WaffleFormat2Units;
  function load(name, workerFiles, cjsFiles, msg) {
    if (!G[name] && typeof importScripts === "function") importScripts(...workerFiles);
    // @ts-ignore CommonJS callers load the same kernel modules as the worker.
    if (!G[name] && typeof require === "function") for (const p of cjsFiles) require(p);
    if (!G[name] && msg) fail(msg);
    return G[name];
  }
  load("WaffleOrderKeys", ["../../shared/encoding-crypto/order-keys.js"], ["../../shared/encoding-crypto/order-keys.js"]);
  load("WaffleCopper", ["../../kernel/geometry/copper.js"], ["../geometry/copper.js"]);
  load("WaffleRevisionRecord", ["../../kernel/records/revision-record.js"], ["../records/revision-record.js"]);
  const Layers = load("WaffleLayers", ["../../kernel/model/layers.js"], ["../model/layers.js"]);
  const queryRecords = () => load("WaffleDesignQueryRecord", ["../../kernel/records/design-query-record.js"], ["../records/design-query-record.js"]);
  const uuidAllocator = () => load("WaffleUUID", ["../../shared/encoding-crypto/uuid-v7.js"], ["../../shared/encoding-crypto/uuid-v7.js"]);
  function boardShape() {
    if (G.WaffleBoardShape) return G.WaffleBoardShape;
    if (typeof importScripts === "function") {
      if (!G.WaffleGeometry) importScripts("../../shared/geometry-graphics/geometry.js");
      if (!G.WaffleGeometryCurves) importScripts("../../kernel/geometry/resolved-geometry-curves.js");
      importScripts("../../kernel/geometry/board-shape-core.js");
    }
    // @ts-ignore CommonJS callers load the same kernel geometry module.
    if (!G.WaffleBoardShape && typeof require === "function") require("../geometry/board-shape-core.js");
    return G.WaffleBoardShape;
  }
  function refreshShapeSig(before, after, beforePts, afterPts, encoded = true) {
    if (!object(before) || !object(after)) return after;
    const hasSig = typeof before.sig === "string" && typeof after.sig === "string" && Array.isArray(beforePts) && Array.isArray(afterPts) && (encoded || afterPts !== beforePts);
    const hasCutouts = object(before.cutoutRegions) && object(after.cutoutRegions) && Array.isArray(before.cutouts) && Array.isArray(after.cutouts) && (encoded || after.cutouts !== before.cutouts);
    if (!hasSig && !hasCutouts) return after;
    const S = boardShape(); if (!S) return after;
    let out = after;
    if (hasSig && before.sig === S.signature(beforePts)) {
      const next = S.signature(encoded ? V.decode(afterPts, "points") : afterPts);
      if (next !== out.sig) out = encoded ? (out.sig = next, out) : cowSet(out, before, "sig", next);
    }
    if (hasCutouts) {
      let regions = out.cutoutRegions;
      for (const [k, r] of Object.entries(before.cutoutRegions)) {
        const ra = regions[k], cb = before.cutouts[k], ca = after.cutouts[k];
        if (!object(r) || !object(ra) || typeof r.sig !== "string" || !Array.isArray(cb) || !Array.isArray(ca) || !encoded && ca === cb) continue;
        if (r.sig === S.signature(S.flattenContour(cb))) {
          const next = S.signature(S.flattenContour(encoded ? V.decode(ca) : ca));
          if (next !== ra.sig) {
            if (encoded) ra.sig = next;
            else { if (regions === before.cutoutRegions) regions = {...regions}; regions[k] = cowSet(ra, r, "sig", next); }
          }
        }
      }
      if (!encoded && regions !== out.cutoutRegions) out = cowSet(out, before, "cutoutRegions", regions);
    }
    return out;
  }
  function encodeSettings(values, onResidual) {
    const encoded = V.encode(values, "", [], onResidual);
    if (values.boardShape) refreshShapeSig(values.boardShape, encoded.boardShape, values.outline, encoded.outline);
    return encoded;
  }
  const wordSet = s => new Set(s.split(" ")), FORMAT = F.FORMAT, EDITOR_FORMAT = "1.5";
  const ITEM_KINDS = new Set(["part", "wire", "track", "graphic", "label", "netlabel", "junction", "via", "pad", "polygon", "power", "port", "offsheet", "sheetsymbol", "bus", "busentry", "harnessconnector", "signalharness", "noerc", "directive", "textframe", "image", "compilemask", "blanket", "frame", "richtext", "math", "calculation", "widget", "imageMarkup", "notesLayer", "sticky", "callout", "reviewItem", "inkStroke"]);
  const TABLE_ROWS = ["notebookTable","tableRow","tableColumn","tableCell","tableMerge"];
  const tableItem = item => item?.kind === "textframe" && item.widget?.type === "table" && item.widget.state?.tableVersion === 1;
  function tableFormat() {
    if (!G.WaffleTableFormat && typeof importScripts === "function") importScripts("../../kernel/records/table-data.js","../../kernel/records/table-format.js");
    // @ts-ignore CommonJS callers load the same table modules as the worker.
    if (!G.WaffleTableFormat && typeof require === "function") { require("../records/table-data.js"); require("../records/table-format.js"); }
    if (!G.WaffleTableFormat) fail("Load the notebook.table.v1 table reader.");
    return G.WaffleTableFormat;
  }
  const PROJECT_RECORDS = new Set(["document", "library", "layoutBlock", "importIndex", "release", "projectSetting", "rule", "signal", "tag", "variant", "bomView", "outputJob", "reviewThread", "reviewReply", "link", "linkAnchor", "savedQuery", "savedView", "slide", "datasheetRef", "datasheetAnnotation"]);
  const DOCUMENT_RECORDS = new Set([...ITEM_KINDS, "documentSettings", "panelCell", "drawingView", "drawingDimension", "boardBody", "modelAlias", "layer", "copperRegion"]);
  const LIBRARY_RECORDS = new Set(["librarySettings", "pin", "pad", "shape", "boardBody", "modelAlias"]);
  const BLOCK_RECORDS = new Set([...ITEM_KINDS, "blockSettings", "blockLibrary"]);
  const SNAPSHOT_RECORDS = new Set(["snapshotMember", "snapshotModel"]);
  const known = {project: PROJECT_RECORDS, schematic: new Set([...DOCUMENT_RECORDS,...TABLE_ROWS]), pcb: DOCUMENT_RECORDS, drawing: DOCUMENT_RECORDS, panel: DOCUMENT_RECORDS, library: LIBRARY_RECORDS, block: BLOCK_RECORDS, snapshot: SNAPSHOT_RECORDS};
  const SOURCE_DOCUMENT = wordSet("sourceName sourceEncoding sourceSha256 sourceProject sourceRules sourceRuleChecks sourceRuleLayers sourceClasses kicadUuid kicadInstances kicadInstanceList importPlaceholder");
  const SOURCE_ITEM = wordSet("sourceRecord sourcePourOver schSource altiumSourceId altiumSourcePath kicadSourceId kicadPath kicadPaths kicadUuid sourceDrillTool");
  const LOCAL = wordSet("ui view history activeVariant variantApplied atriumCompat layerSpellings");
  const UNSTORED = new Set([...LOCAL, "documents", "library", "layoutBlocks", "revisions", "revisionStore", "revisionsUnavailable", "revisionAssets", "blobs", "sourceDrillPlots", "source"]);
  const MEDIA = Object.freeze({snapshot: "application/vnd.waffle.snapshot+jsonl", text: "application/vnd.waffle.records+jsonl", step: "model/step", revisionChunks: "application/vnd.waffle.revision-chunks+gzip"});
  const IMAGE_EXT = Object.freeze({"image/heic": "heic", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/svg+xml": "svg", "image/gif": "gif"}), IMAGE_MEDIA = new Set(Object.keys(IMAGE_EXT));
  const MODEL_OMIT = wordSet("sha256 stepText zlib assetId model checksum"), LINK_MAPS = [["links", "link"], ["linkAnchors", "linkAnchor"]];
  const PROJECT_LISTS = [["variants", "variant"], ["outputJobs", "outputJob"], ["bomViews", "bomView"], ["savedQueries", "savedQuery"], ["savedViews", "savedView"], ["slides", "slide"], ["datasheets", "datasheetRef"], ["datasheetAnnotations", "datasheetAnnotation"]];
  const subdocuments = [{keys: ["panel", "cells"], kind: "panelCell"}, {keys: ["drawing", "views"], kind: "drawingView"}, {keys: ["drawing", "dimensions"], kind: "drawingDimension"}, {keys: ["bodies3d"], kind: "boardBody"}, {keys: ["bodyModels"], kind: "modelAlias"}, {keys: ["stackup", "layers"], kind: "layer"}, {keys: ["pcbDrawing", "pours"], kind: "copperRegion"}];
  const libraryMembers = [{keys: ["symbol", "pins"], kind: "pin", terminalIdentity: true}, {keys: ["symbol", "shapes"], kind: "shape", side: "symbol"}, {keys: ["footprint", "pads"], kind: "pad", terminalIdentity: true}, {keys: ["footprint", "shapes"], kind: "shape", side: "footprint"}, {keys: ["footprint", "bodies3d"], kind: "boardBody"}, {keys: ["footprint", "bodyModels"], kind: "modelAlias"}];
  const terminalProjection = wordSet("nativeId nativeIdOwner"), fileFields = new Set([...terminalProjection, "copperBasis"]);
  const itemEnvelope = new Set([...SOURCE_ITEM, "id", "kind", "order"]), placedEnvelope = new Set([...itemEnvelope, "x", "y"]);
  const omitOrder = wordSet("order"), omitInk = wordSet("order points"), omitWidget = wordSet("order widget"), omitPoint = wordSet("order at");
  const DIRECT_LIB_OMIT = wordSet("id name sourceName source attribution layerSpellings");
  const ATTRIBUTION_URL = /^https?:\/\/[^/\s?#@]+(?:[/?#]|$)/i, VARIABLE_FILE = /^\$\{KICAD[0-9]*_3DMODEL_DIR\}(?:\/(?!\.)[^/<>:"|?*$\u0000-\u001f\u007f]+)+$/i;
  const savedViewLimit = 128, slideLimit = 128, LAYER_MODES = wordSet("all dim single"), savedViewId = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const viewControls = /[\u0000-\u001f\u007f\ud800-\udfff]/u, slideNotesControls = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u, absent = Symbol();

  const object = Host.isPlain, encodeText = Host.utf8Encode, typed = (kind, id, extra = {}) => ({...extra, kind, formatVersion: FORMAT, id});
  const fail = msg => { throw new F.FormatError("invalid-model", msg); }, has = (v, k) => v != null && Object.hasOwn(v, k), get = (v, k) => has(v, k) ? v[k] : absent;
  const projectedRecord = (file, id, raw = file.get(id)) => file.hasRetainedSyntax?.(id) ? file.projectRecord(id) : raw;
  const compatibility = file => ({readOnly: file.header.formatVersion, ...(file.unsupportedFeatures?.length ? {unsupportedFeatures: file.unsupportedFeatures} : {})});
  const readOptions = (kind, id, features) => ({kind, id, features, knownKinds: known[kind], nativeField: V.nativeField});
  const parse = (bytes, options = {}) => F.parse(bytes, {...options, kindsByFile: known, nativeField: V.nativeField});
  const between = (a, b = null) => G.WaffleOrderKeys.between(a, b), initialOrder = n => G.WaffleOrderKeys.spread(n);
  const validOrder = v => typeof v === "string" && /^[0-9A-Za-z]*[1-9A-Za-z]$/.test(v), ordered = (a, b) => F.compare(a.order ?? "", b.order ?? "") || F.compare(a.id, b.id);
  const documentDefaults = kind => ({grid: kind === "pcb" ? 0.25 : 1.27, outline: [], notes: []}), manifestField = k => !UNSTORED.has(k);
  const optionalProjectField = name => [...PROJECT_LISTS, ...LINK_MAPS].some(([k, kind]) => k === name && F.isOptionalManifestKind(kind));
  const datasheetKind = kind => kind === "datasheetRef" || kind === "datasheetAnnotation", pathStem = (path, sfx) => path.split("/").at(-1).slice(0, -sfx.length);
  const staleTable = () => new F.FormatError("table-edit-stale", "The saved table changed before the cell edit could be applied.");

  function clone(v, key = "", unwrapped = false) {
    if (!unwrapped && v !== null && typeof v === "object" && typeof v.toJSON === "function") v = v.toJSON(key);
    if (v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
    if (v === null || typeof v !== "object") return typeof v === "number" ? (!Number.isFinite(v) ? null : v === 0 ? 0 : v) : v;
    if (Array.isArray(v)) {
      const n = v.length, out = new Array(n);
      for (let i = 0; i < n; i++) {
        let x = v[i];
        if (typeof x === "number") { out[i] = !Number.isFinite(x) ? null : x === 0 ? 0 : x; continue; }
        if (typeof x === "string" || typeof x === "boolean" || x === null) { out[i] = x; continue; }
        if (x === undefined || typeof x === "function" || typeof x === "symbol") { out[i] = null; continue; }
        if (typeof x.toJSON === "function") x = x.toJSON(String(i));
        out[i] = x === undefined || typeof x === "function" || typeof x === "symbol" ? null : clone(x, "", true);
      }
      return out;
    }
    const out = {}, keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) { const k = keys[i]; let x = v[k];
      if (x !== null && typeof x === "object" && typeof x.toJSON === "function") x = x.toJSON(k);
      if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
      if (k === "__proto__") Object.defineProperty(out, k, {value: clone(x, "", true), writable: true, enumerable: true, configurable: true});
      else out[k] = clone(x, "", true); }
    return out;
  }
  function fields(v, excluded) {
    if (Object.hasOwn(v, "__proto__")) return Object.fromEntries(Object.entries(v).filter(([k]) => !excluded.has(k)));
    const out = {}, keys = Object.keys(v); for (let i = 0; i < keys.length; i++) { const k = keys[i]; if (!excluded.has(k)) out[k] = v[k]; } return out;
  }
  function linkValue(kind, value, id, reading = false) {
    const L = load("WaffleLinkRecord", ["../../kernel/records/link-record.js"], ["../records/link-record.js"]);
    if (!object(value) || value.id !== id) fail("Invalid native " + kind + " identity.");
    let rec = value;
    if (reading) {
      const {id: lid, source, target, label, documentId, ownerId, terminal, terminalId} = value;
      if (kind === "link" && object(source) && object(target)) {
        const pick = (v, ks) => Object.fromEntries(ks.filter(k => Object.hasOwn(v, k)).map(k => [k, v[k]]));
        rec = {id: lid, source: pick(source, ["objectId", "documentId", "kind"]), target: pick(target, ["projectId", "objectId", "fragment"]), ...(label !== undefined && {label})};
      } else if (kind === "linkAnchor") rec = {id: lid, kind: value.kind, documentId, ownerId, ...(terminal !== undefined && {terminal}), ...(terminalId !== undefined && {terminalId})};
    }
    if (!(kind === "link" ? L.validRecord(rec) : L.validAnchor(rec))) fail("Invalid native " + kind + " record.");
    return rec;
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
    for (let i = 0; i < keys.length; i++) { const k = keys[i]; if (!has(b, k) || !sameNativeValue(a[k], b[k])) return false; }
    return true;
  }
  function retainedValue(raw, before, after, ctx = 0) {
    if (before === after) return raw;
    if (object(raw) && object(before) && object(after)) {
      const rawKeys = Object.keys(raw);
      if (rawKeys.length === 1 && rawKeys[0] === "$number" && has(before, "$number") && has(after, "$number") &&
          typeof raw.$number === "string" && typeof before.$number === "string" && typeof after.$number === "string" &&
          Object.keys(before).length === 1 && Object.keys(after).length === 1) return before.$number === after.$number ? raw : after;
      const out = {}, dict = V.isDictContext(ctx), settingKey = ctx === 0 && raw.kind === "projectSetting" && typeof raw.key === "string" ? raw.key : null;
      let same = true, kept = 0;
      for (const k of new Set([...rawKeys, ...Object.keys(before), ...Object.keys(after)])) {
        const prev = get(raw, k), req = get(after, k);
        if (!dict && prev !== absent && k.startsWith("x-")) {
          if (req !== absent && !sameNativeValue(get(before, k), req)) throw new F.FormatError("read-only-format", "This extension value requires its own reader.");
          out[k] = prev; kept++;
        } else {
          const nextCtx = Array.isArray(prev) || Array.isArray(req) ? V.arrayItemContext(k, ctx) : (settingKey && k === "value" ? V.childContext(settingKey, 0) : V.childContext(k, ctx));
          const v = retainedValue(prev, get(before, k), req, nextCtx);
          if (v !== absent) {
            if (k === "__proto__") Object.defineProperty(out, k, {value: v, writable: true, enumerable: true, configurable: true});
            else out[k] = v;
            kept++;
            if (prev === absent || !Object.is(v, prev)) same = false;
          } else if (prev !== absent) same = false;
        }
      }
      return same && kept === rawKeys.length ? raw : out;
    }
    if (Array.isArray(raw) && Array.isArray(before) && Array.isArray(after) && raw.length === before.length) {
      const len = before.length; let hasObjects = false, allHaveId = len > 0;
      for (let i = 0; i < len; i++) {
        const x = before[i];
        if (x !== null && typeof x === "object") { hasObjects = true; if (typeof x.id !== "string") allHaveId = false; } else allHaveId = false;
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
      if (allHaveId && after.every(x => typeof x?.id === "string")) {
        const idx = new Map(); for (let i = 0; i < len; i++) idx.set(before[i].id, i);
        if (idx.size === len) return after.map(x => { const i = idx.get(x.id); return i === undefined ? x : retainedValue(raw[i], before[i], x, ctx); });
      }
      if (after.length === len) {
        let same = true; const out = new Array(len);
        for (let i = 0; i < len; i++) { const v = retainedValue(raw[i], before[i], after[i], ctx); out[i] = v; if (!Object.is(v, raw[i])) same = false; }
        return same ? raw : out;
      }
    }
    return sameNativeValue(before, after) ? raw : after;
  }
  function retainedRows(file, before, after) {
    const base = new Map(before.map(r => [r.id, r])), ids = new Set(), put = [];
    for (const row of after) { ids.add(row.id); const raw = file.get(row.id), old = base.get(row.id), ret = old && raw ? retainedValue(raw, old, row) : row; if (!sameNativeValue(raw, ret)) put.push(ret); }
    return {put, remove: before.filter(r => !ids.has(r.id) && !file.isOpaque(r.id)).map(r => r.id)};
  }

  let seededIds = null, idMemo = null;
  const derivedId = text => { const h = F.sha256(encodeText(text)); return h.slice(0, 8) + "-" + h.slice(8, 12) + "-7" + h.slice(13, 16) + "-" + (8 | parseInt(h[16], 16) & 3).toString(16) + h.slice(17, 20) + "-" + h.slice(20, 32); };
  const revisionSettingId = id => derivedId("waffle-revision-setting\0" + id);
  function withIdMemo(memo, fn, drawn = new Map()) { const was = idMemo; idMemo = memo ? {memo, drawn} : null; try { return fn(); } finally { idMemo = was; } }
  function newRecordId(scope) {
    if (seededIds) { const o = seededIds.owner ?? "", n = (seededIds.counts.get(o) || 0) + 1; seededIds.counts.set(o, n); return derivedId("waffle-revision-id\0" + o + "\0" + n); }
    if (!idMemo || scope == null) return uuidAllocator().next();
    const n = idMemo.drawn.get(scope) || 0, list = idMemo.memo.get(scope) || []; idMemo.drawn.set(scope, n + 1); idMemo.memo.set(scope, list); return list[n] ??= uuidAllocator().next();
  }
  const idPool = (taken = [], scope) => { const ids = new Set(taken); return (pref, at = scope) => { let id = pref; while (!id || ids.has(id)) id = newRecordId(at); ids.add(id); return id; }; };
  const joins = /^[\p{M}‌‍︀-️\u{1f3fb}-\u{1f3ff}\u{e0020}-\u{e007f}]$/u, flagLetter = /^[\u{1f1e6}-\u{1f1ff}]$/u;
  function cut(text, limit) {
    const pts = Array.from(text); if (pts.length <= limit) return text;
    let end = limit; while (end > 0 && (joins.test(pts[end]) || pts[end - 1] === "‍")) end--;
    let flags = 0; while (flags < end && flagLetter.test(pts[end - 1 - flags])) flags++;
    if (flags % 2 && flagLetter.test(pts[end] || "")) end--;
    return pts.slice(0, end).join("");
  }
  function namePart(name, fallback) {
    const trim = s => s.trim().replace(/[. ]+$/, ""), cand = trim(cut(trim(String(name || "").normalize("NFC").replace(/[\\/<>:"|?*\u0000-\u001f\u007f-\u009f\ud800-\udfff]/gu, "-")), 64)) || fallback;
    try { return F.portablePath(cand); } catch { return F.portablePath("_" + cand); }
  }
  function pathPool(reserved = []) {
    const seen = new Set(reserved.map(F.pathKey));
    return (dir, name, suffix) => { const stem = namePart(name, "Untitled"); let p = dir + stem + suffix; for (let n = 2; seen.has(F.pathKey(p)); n++) p = dir + stem + " (" + n + ")" + suffix; seen.add(F.pathKey(p)); return F.portablePath(p); };
  }
  const byteView = b => b instanceof ArrayBuffer ? new Uint8Array(b) : ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : fail("Expected binary asset bytes.");
  function assetRef(v) {
    if (!object(v) || typeof v.mediaType !== "string" || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(v.mediaType) || !Number.isSafeInteger(v.byteLength) || v.byteLength < 0) fail("Invalid native asset reference.");
    return Object.freeze({sha256: F.checkDigest(v.sha256), mediaType: v.mediaType, byteLength: v.byteLength});
  }
  const imageRef = v => { const r = assetRef(v); if (!IMAGE_MEDIA.has(r.mediaType)) fail("The image reference requires an image payload."); return r; }, assetPath = ref => "assets/" + assetRef(ref).sha256;
  function modelRef(v) { if (!object(v) || v.mediaType !== MEDIA.step || !Number.isSafeInteger(v.byteLength) || v.byteLength < 1) fail("Invalid native model reference."); return Object.freeze({sha256: F.checkDigest(v.sha256), mediaType: v.mediaType, byteLength: v.byteLength}); }
  const modelPath = ref => "models/" + modelRef(ref).sha256 + ".step.gz";
  function base64(text) { if (typeof text !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 === 1) fail("Invalid base64 asset bytes."); try { return G.WaffleBase64.decode(text); } catch { fail("Invalid base64 asset bytes."); } }
  function attach(state, input, mediaType) { if (!state) fail("Import or stage the attachment before saving its reference.");
    const bytes = byteView(input), ref = assetRef({sha256: F.sha256(bytes), mediaType, byteLength: bytes.length}), path = assetPath(ref);
    if (!state.payloads.has(path)) state.payloads.set(path, {path, ref, bytes, sha256: ref.sha256});
    return ref; }
  function attachedModel(state, input) { if (!state) fail("Stage the model before saving a new model reference.");
    const bytes = byteView(input), ref = modelRef({sha256: F.sha256(bytes), mediaType: MEDIA.step, byteLength: bytes.length}), path = modelPath(ref);
    if (!state.models.has(path)) state.models.set(path, {path, ref, raw: bytes}); return ref; }
  const heldBytes = ({payloads, models}) => [...payloads.values(), ...models.values()].map(({path, ref, bytes, raw}) => ({path, mediaType: ref.mediaType, bytes: raw ?? bytes}));
  const stageHeld = (state, held) => { for (const {mediaType, data} of Object.values(object(held) ? held : {})) if (mediaType === MEDIA.step) attachedModel(state, base64(data)); else attach(state, base64(data), mediaType); };
  function legacyZlib(text) {
    const bytes = base64(text); if (G.WaffleFormat2Models?.inflateLegacy) return G.WaffleFormat2Models.inflateLegacy(bytes);
    if (!G.WaffleZip && typeof importScripts === "function") importScripts("../../shared/encoding-crypto/zip.js");
    if (!G.WaffleZip?.inflate || bytes.length < 6 || (bytes[0] & 15) !== 8 || (bytes[0] * 256 + bytes[1]) % 31 !== 0 || (bytes[1] & 32) !== 0) fail("Invalid legacy compressed STEP payload.");
    const raw = G.WaffleZip.inflate(bytes.subarray(2, -4), 0, 32 * 1024 * 1024); let a = 1, b = 0; for (const v of raw) { a = (a + v) % 65521; b = (b + a) % 65521; }
    if (((b << 16 | a) >>> 0) !== new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(bytes.length - 4)) fail("The legacy model checksum is invalid.");
    return raw;
  }
  function imageAsset(item, state) {
    if (typeof item.src !== "string") fail("The image has no retained bytes.");
    const data = /^data:(image\/(?:png|jpe?g|gif|webp|svg\+xml|heic));base64,(.*)$/i.exec(item.src); if (!data) fail("Unsupported legacy inline image.");
    const raw = base64(data[2]), declared = data[1].toLowerCase().replace("image/jpg", "image/jpeg"); let info;
    if (!G.WaffleNotebookImageFormat && typeof importScripts === "function") try { importScripts("../../shared/parsers/notebook-image-format.js"); } catch {}
    try { info = G.WaffleNotebookImageFormat?.info(raw); } catch { /* silent: probe */ }
    const mediaType = IMAGE_MEDIA.has(info?.mediaType) ? info.mediaType : declared;
    const base = [item.name, item.sourceName, item.file].find(v => typeof v === "string" && v.trim())?.split(/[\\/]/).at(-1).replace(/[\u0000-\u001f]/g, "").trim();
    return {asset: attach(state, raw, mediaType), name: base || "Image." + IMAGE_EXT[mediaType], ...(info?.extent ? {extent: info.extent} : {})};
  }
  function modelFor(v, state, blobs, local) {
    if (v.model) return modelRef(v.model); if (state?.valuesOnly) return undefined;
    if (typeof v.stepText === "string" && v.stepText.length) return attachedModel(state, encodeText(v.stepText));
    if (typeof v.zlib === "string" && v.zlib.length) return attachedModel(state, legacyZlib(v.zlib));
    if (v.sha256 && typeof blobs?.[v.sha256]?.stepText === "string") return attachedModel(state, encodeText(blobs[v.sha256].stepText));
    return typeof v.assetId === "string" ? local?.(v.assetId) : undefined;
  }
  const modelFile = f => { const w = f.length <= 2100 ? f.replace(/\\/g, "/") : ""; return VARIABLE_FILE.test(w) ? w : f.split(/[\\/]/).at(-1); };
  function modelLink(v, state, blobs) {
    const data = fields(v, MODEL_OMIT), model = modelFor(v, state, blobs);
    if (model) data.model = model; else if (state && typeof data.file === "string" && data.file) state.modelDiagnostics?.push({name: data.file.split(/[\\/]/).at(-1), reason: "Missing model payload."});
    if (typeof data.file === "string") data.file = modelFile(data.file); return data;
  }
  function resolveAliases(models, state, blobs) {
    const items = new Map(models.map(e => [e.id, e])), resolved = new Map(), active = new Set();
    const resolve = id => { if (resolved.has(id)) return resolved.get(id); const e = items.get(id); if (!e || active.has(id)) return undefined; active.add(id); const r = modelFor(e, state, blobs, resolve); active.delete(id); resolved.set(id, r); return r; };
    return models.map(e => {
      const alias = fields(e, MODEL_OMIT), model = resolve(e.id);
      if (typeof alias.file === "string") alias.file = modelFile(alias.file);
      if (!model && state && alias.file) state.modelDiagnostics?.push({id: alias.id, name: alias.file.split("/").at(-1), reason: "Missing model payload."});
      return model ? {...alias, model} : alias;
    });
  }

  const residualFingerprint = (owner, id, property, value) => F.sha256(encodeText(F.canonical({owner, id, property, value})));
  function residual(state, owner, id, recordKind) {
    if (!state?.trackResiduals) return undefined;
    const report = (path, quantity, unit, value, number, physicalKind) => {
      if (quantity && U.sweepRounding(Array.isArray(path) ? path.at(-1) : path.slice(path.lastIndexOf("/") + 1), quantity)) return;
      if (state.exact) return state.exact.add(owner, id, recordKind, path, number, physicalKind);
      const property = U.pointer(path), row = {owner, id, recordKind, property, unit, nativeValue: value, ...quantity};
      if (state.fingerprintResiduals !== false) row.fingerprint = residualFingerprint(owner, id, property, value);
      state.residuals.push(row);
    };
    report.numberOnly = !!state.exact; return report;
  }
  function restoreResidual(cur, proof) {
    if (!object(cur) || !object(proof)) return null;
    const {owner, id, recordKind, property, value, unit} = cur;
    if (typeof owner !== "string" || !owner || typeof id !== "string" || !id || typeof property !== "string" || !property.startsWith("/") || /~(?![01])/.test(property) ||
        unit !== "nm" && unit !== "nanodeg" || !Number.isSafeInteger(value) || proof.owner !== owner || proof.id !== id || proof.property !== property || proof.unit !== unit ||
        proof.nativeValue !== undefined && proof.nativeValue !== value || proof.recordKind !== undefined && (typeof proof.recordKind !== "string" || !proof.recordKind || proof.recordKind !== recordKind) ||
        typeof proof.numerator !== "string" || !/^-?[1-9]\d{0,2047}$/.test(proof.numerator) || typeof proof.denominator !== "string" || !/^[1-9]\d{0,2047}$/.test(proof.denominator) ||
        proof.fingerprint !== residualFingerprint(owner, id, property, value)) return null;
    const whole = BigInt(value), off = BigInt(proof.numerator), den = BigInt(proof.denominator), twice = off < 0n ? -2n * off : 2n * off;
    return twice > den || twice === den && whole % 2n !== 0n ? null : {unit, numerator: String(whole * den + off), denominator: proof.denominator};
  }

  const validateFrame = (name, w, h) => { if (typeof name !== "string" || !name.trim() || name.length > 300 || !Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) fail("Invalid named frame."); };
  const hasModelPayload = m => object(m) && (typeof m.stepText === "string" || typeof m.zlib === "string" || typeof m.sha256 === "string" || object(m.model));
  function itemRecord(item, owner, order, state, prior, blobs) {
    if (tableItem(item) && Array.isArray(item.widget.state.rows)) fail("A full table needs its guarded native schematic records.");
    if (!item || typeof item.id !== "string" || !item.id || !ITEM_KINDS.has(item.kind)) fail("Invalid editor item identity.");
    const hasPoint = !["image", "imageMarkup"].includes(item.kind) && Number.isFinite(item.x) && Number.isFinite(item.y);
    const out = fields(item, hasPoint ? placedEnvelope : itemEnvelope); let kind = item.kind;
    if (kind === "part" && state && hasModelPayload(out.model3d)) out.model3d = modelLink(out.model3d, state, blobs);
    if (kind === "offsheet" && out.io === "unspecified") delete out.io;
    if (kind === "imageMarkup") return {...out, kind, id: item.id, ...(order ? {order} : {})};
    if (kind === "textframe") {
      const modes = [item.math === true, object(item.richText), object(item.widget), object(item.calculation), item.role === "frame"];
      if (modes.filter(Boolean).length > 1) fail("A text frame has incompatible notebook content.");
      if (modes[0]) { kind = "math"; out.tex = item.text; if (out.size !== undefined) out.em = U.length(out.size).value; delete out.size; delete out.text; delete out.math; }
      else if (modes[1]) kind = "richtext"; else if (modes[2]) kind = "widget"; else if (modes[3]) kind = "calculation";
      else if (modes[4]) { kind = "frame"; out.name = item.text; delete out.text; delete out.role; }
    }
    if (kind === "image") {
      if (item.asset) out.asset = imageRef(item.asset); else if (state) Object.assign(out, imageAsset(item, state)); else out.asset = prior?.asset;
      if (!out.asset) fail("The image needs a staged asset.");
      delete out.src; delete out.sourceName; delete out.file;
    }
    const onResidual = residual(state, owner, item.id, kind); let ink;
    if (kind === "inkStroke" && Array.isArray(out.points)) {
      ink = out.points.map(([x, y, p]) => { if (!Number.isInteger(p) || p < 0 || p > 255) fail("Invalid ink pressure."); return [...V.point(x, y, onResidual), p]; });
      delete out.points;
    }
    const widget = kind === "widget" ? out.widget : undefined; if (widget !== undefined) delete out.widget;
    const value = V.encode(out, "", [], onResidual);
    if (out.regionShape) refreshShapeSig(out.regionShape, value.regionShape, out.points, value.points);
    if (kind === "frame") validateFrame(value.name, value.w, value.h);
    if (widget !== undefined) value.widget = V.encodeOpaque(widget);
    if (hasPoint) value.at = V.point(item.x, item.y, onResidual);
    if (ink) value.points = ink;
    return {...value, kind, id: item.id, ...(order ? {order} : {})};
  }
  function itemProjection(rec, options) {
    if (rec.kind === "imageMarkup") return clone(fields(rec, omitOrder));
    const rawInk = rec.kind === "inkStroke" && Array.isArray(rec.points) ? rec.points : null, widget = rec.kind === "widget" ? rec.widget : undefined;
    const point = !rawInk && widget === undefined && !Object.hasOwn(rec, "x") && Array.isArray(rec.at) && rec.at.length === 2 && rec.at.every(Number.isSafeInteger) ? rec.at : null;
    const value = V.decodeFields(rec, rawInk ? omitInk : widget !== undefined ? omitWidget : point ? omitPoint : omitOrder);
    if (rawInk) value.points = rawInk.map(([x, y, p]) => [U.mm(x), U.mm(y), p]);
    if (widget !== undefined) value.widget = V.decodeOpaque(widget);
    if (point) { value.x = U.mm(point[0]); value.y = U.mm(point[1]); } else if (Array.isArray(value.at) && value.at.length === 2 && !Object.hasOwn(value, "x")) { [value.x, value.y] = value.at; delete value.at; }
    if (rec.kind === "frame") { const {name, ...body} = value; validateFrame(name, body.w, body.h); return {...body, kind: "textframe", role: "frame", text: name}; }
    if (rec.kind === "math") { const {tex, em, ...body} = value; return {...body, kind: "textframe", text: tex, math: true, ...(em === undefined ? {} : {size: U.mm(em)})}; }
    if (["richtext", "widget", "calculation"].includes(rec.kind)) return {...value, kind: "textframe", text: value.text ?? ""};
    if (rec.kind === "part" && object(value.model3d)) restoreModel(value.model3d, options);
    if (rec.kind === "image") { value.asset = imageRef(rec.asset); const src = options.renderAsset?.(value.asset, value.id); if (src) value.src = src; else if (!options.nativeAssets) value.src = "data:image/png;base64,"; }
    return value;
  }
  function parentAt(data, keys, create = false) { let o = data; for (let i = 0; i < keys.length - 1; i++) { if (!object(o[keys[i]])) { if (!create) return null; o[keys[i]] = {}; } o = o[keys[i]]; } return o; }
  function exactAddress(geometry, exact) {
    const keys = exact.map(({path}) => JSON.stringify(path)), order = keys.map((_, i) => i).sort((a, b) => F.compare(keys[a], keys[b])), parts = [];
    for (const i of order) { const {quantity: {numerator, denominator}, unit, native} = exact[i]; parts.push(parts.length ? "," : '{"fractions":{', F.canonical(keys[i]), ':[{"denominator":"', denominator, '","numerator":"', numerator, '"},"', unit, '",', native, "]"); }
    parts.push('},"geometry":', F.canonical(geometry), "}"); return F.sha256(encodeText(parts.join("")));
  }
  function memberRecords(data, defs, owner, allocate, state, blobs, previous, unchanged) {
    const records = [];
    for (const {keys, kind, side, terminalIdentity} of defs) {
      const parent = parentAt(data, keys), field = keys.at(-1); if (!Array.isArray(parent?.[field]) || !parent[field].length) continue;
      let list = parent[field]; parent[field] = []; if (kind === "modelAlias") list = resolveAliases(list, state, blobs);
      const order = initialOrder(list.length), dupes = new Map();
      for (const [index, item] of list.entries()) {
        const ownedTerm = terminalIdentity && (!item.nativeIdOwner || item.nativeIdOwner === owner);
        const id = allocate((ownedTerm && typeof item.nativeId === "string" && item.nativeId ? item.nativeId : undefined) ?? previous?.(kind, side, item, index));
        if (unchanged && kind !== "modelAlias") {
          const hit = unchanged(kind, id, item);
          if (hit) { const kept = {kind, id, order: order[index], value: hit.raw.value}; unchanged.kept.set(kept, hit); records.push(kept); continue; }
        }
        const authored = typeof item.id === "string" && item.id ? item.id : null, exact = state?.trackResiduals && !authored ? [] : null;
        const report = authored ? residual(state, owner, authored, kind) : exact ? (path, quantity, unit, native, number, physical) => exact.push({path, quantity, unit, native, number, physical}) : undefined;
        const value = V.encode(terminalIdentity ? fields(item, terminalProjection) : item, "", [], report);
        if (exact?.length) {
          let geom = kind === "copperRegion" && item.source === "altium" && item.polygon != null ? (({links, ...rest}) => (void links, rest))(value) : value;
          geom = Layers.withLayers(geom, k => k === "Mechanical" ? Layers.name(k) : k);
          const digest = exactAddress(geom, exact), occ = dupes.get(digest) ?? 0; dupes.set(digest, occ + 1);
          const emit = residual(state, owner, owner, kind), at = U.pointer([...keys, digest, occ]);
          for (const {path, quantity, unit, native, number, physical} of exact) emit(state.exact ? at + U.pointer(path) : [...keys, digest, occ, ...path], quantity, unit, native, number, physical);
        }
        // After the digest: saved exact values are keyed with the signature that the import read.
        if (item.regionShape) refreshShapeSig(item.regionShape, value.regionShape, item.points, value.points);
        records.push({kind, id, order: order[index], value});
      }
    }
    return records;
  }
  function priorMembers(file, records = file.records()) {
    const groups = new Map(), rows = new Map();
    for (const r of records) if (!file.isOpaque(r.id)) { const k = r.kind + "/" + (r.side ?? ""); (groups.get(k) || groups.set(k, []).get(k)).push(r); }
    for (const [k, g] of groups) { const o = g.sort(ordered); rows.set(k, {byId: new Map(o.filter(r => typeof r.value?.id === "string").map(r => [r.value.id, r.id])), orderedRows: o}); }
    return (kind, side, item, index) => { const g = rows.get(kind + "/" + (side ?? "")); if (typeof item.id === "string") return g?.byId.get(item.id);
      const r = g?.orderedRows[index]; return r && typeof r.value?.id !== "string" && kind !== "pin" && kind !== "pad" ? r.id : undefined; };
  }
  function restoreModel(v, opts) { if (!v?.model) return; const p = opts.modelPayload?.(v.model); if (typeof p?.zlib === "string") v.zlib = p.zlib; else { const t = p?.stepText ?? opts.modelText?.(v.model); if (typeof t === "string") v.stepText = t; } }
  function restoreMembers(data, defs, records, opts, ownerId, decodedOut) {
    for (const {keys, kind, terminalIdentity} of defs) {
      const sel = records.filter(x => x.kind === kind).sort(ordered); if (!sel.length) continue;
      parentAt(data, keys, true)[keys.at(-1)] = sel.map(rec => { const v = V.decode(rec.value); if (kind === "modelAlias") restoreModel(v, opts); if (terminalIdentity) Object.assign(v, {nativeId: rec.id, nativeIdOwner: ownerId}); if (decodedOut) decodedOut.set(rec.id, v); return v; });
    }
  }
  const DOC_SETTINGS_SKIP = new Set([...SOURCE_DOCUMENT, ...LOCAL, "id", "kind", "name", "items", "order"]);
  const SCH_SETTINGS_SKIP = new Set([...DOC_SETTINGS_SKIP, "sheet"]);
  const MODEL_LINK_SKIP = new Set([...MODEL_OMIT, "file"]);
  const SPECIAL_ITEM_KINDS = new Set(["image", "imageMarkup", "inkStroke", "textframe", "widget", "frame", "math", "richtext", "calculation"]);
  const ATTRIBUTION_TEXT = ["credit", "licence", "licenceText"], ATTRIBUTION_URLS = ["sourceUrl", "licenceUrl"];
  const hasPourCache = d => !!d && (d.pourSignatures !== undefined || d.pourBoardSignatures !== undefined || d.pourSignatureVersion !== undefined);
  const hasLivePourCache = d => !!d && !!(d.pourSignatures || d.pourBoardSignatures);
  const SOURCE_ITEM_LIST = [...SOURCE_ITEM], POUR_CACHE_KEYS = ["pourSignatures", "pourBoardSignatures", "pourSignatureVersion"];
  const stripPourCache = d => { const {pourSignatures, pourBoardSignatures, pourSignatureVersion, ...rest} = d; void pourSignatures; void pourBoardSignatures; void pourSignatureVersion; return rest; };
  function sheetSettings(doc) { if (doc.kind !== "schematic" || !object(doc.sheet)) return; const s = {...doc.sheet}; if (s.infinite === false) delete s.infinite; if (Object.keys(s).length) return V.encode(s); }
  function documentSettings(doc) {
    if (doc.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
    const data = clone(fields(Layers.settingsAsWritten(doc), DOC_SETTINGS_SKIP));
    if (doc.kind === "schematic") delete data.sheet;
    if (hasPourCache(data.pcbDrawing)) data.pcbDrawing = stripPourCache(data.pcbDrawing);
    return data;
  }
  function createDocument(doc, options = {}) {
    if (!Object.hasOwn(F.documentSuffix, doc.kind) || typeof doc.id !== "string" || !doc.id || !Array.isArray(doc.items)) fail("Invalid editor document.");
    const {state, blobs} = options, order = initialOrder(doc.items.length), recordId = options.allocate ?? idPool([doc.id, ...doc.items.map(i => i.id).filter(Boolean)], "owner/" + doc.id);
    const values = documentSettings(doc), outside = memberRecords(values, subdocuments, doc.id, recordId, state, blobs);
    const settings = {kind: "documentSettings", id: recordId(), value: encodeSettings(values, residual(state, doc.id, doc.id, "documentSettings"))};
    const sheet = sheetSettings(doc), unverified = new Set(G.WaffleCopper.unverified(doc.pcbDrawing));
    let header = typed(doc.kind, doc.id, sheet ? {sheet} : {}); if (doc.items.some(tableItem)) header = F.withTable(header, true);
    function* records() {
      yield settings; yield* outside;
      for (const [i, value] of doc.items.entries()) {
        if (options.state?.owned) doc.items[i] = null;
        const item = value.id ? Layers.itemAsWritten(doc, value) : {...value, id: recordId()}, rank = validOrder(item.order) ? item.order : order[i];
        if (tableItem(item)) { const packed = tableFormat().pack(item, null, retainOrders); yield {...itemRecord(packed.item, doc.id, rank, state), kind: "notebookTable"}; yield* packed.parts; }
        else { const row = itemRecord(item, doc.id, rank, state, undefined, blobs); if (row.kind === "polygon" && unverified.has(row.id)) delete row.copperBasis; yield row; }
      }
    }
    return F.create(header, records(), readOptions(doc.kind, doc.id));
  }
  function document(file, options = {}, display) {
    const {id, kind} = file.header; if (!Object.hasOwn(F.documentSuffix, kind)) fail("Expected a document member.");
    let settings, itemsSorted = true, prevItem = null;
    const tableOwners = file.header.requires?.includes(F.tableFeature) ? tableFormat().children(file) : null, members = [], items = [], spellings = {}, board = kind === "pcb";
    for (const rec of file.projectedRecords?.() ?? file.records()) {
      if (file.isOpaque(rec.id)) continue; if (display) display.add(rec);
      if (ITEM_KINDS.has(rec.kind) || rec.kind === "notebookTable") {
        options.onItem?.(rec);
        const entry = {id: rec.id, order: rec.order, value: rec.kind === "notebookTable" ? tableFormat().project(itemProjection({...rec, kind: "widget"}, options), tableOwners.get(rec.id), ordered) : board ? Layers.read(itemProjection(rec, options), rec.id, spellings) : itemProjection(rec, options)};
        if (itemsSorted && prevItem && ordered(prevItem, entry) > 0) itemsSorted = false; prevItem = entry; items.push(entry);
      } else if (TABLE_ROWS.includes(rec.kind)) continue;
      else if (rec.kind === "documentSettings") { if (settings) fail("Duplicate document settings."); settings = rec; } else members.push(rec);
    }
    const result = settings ? V.decode(settings.value) : {}, header = file.projectedHeader ?? file.header;
    if (result.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
    if (kind === "schematic" && header.sheet) result.sheet = V.decode(header.sheet);
    if (members.length) restoreMembers(result, subdocuments, members, options);
    delete result.layerSpellings; if (board) { Layers.readSettings(result); Layers.keep(result, spellings); }
    if (!itemsSorted) items.sort(ordered); if (file.readOnly) result.atriumCompat = compatibility(file);
    return {...documentDefaults(kind), ...result, id, kind, name: options.name ?? kind, items: items.map(e => e.value)};
  }
  function retainOrders(rows, earlier) {
    const byKind = new Map(); for (const r of rows) { const k = r.kind + "/" + (r.side ?? ""); (byKind.get(k) || byKind.set(k, []).get(k)).push(r); }
    for (const g of byKind.values()) {
      const anchors = new Array(g.length); let right = null, reordered = false;
      for (let i = g.length - 1; i >= 0; i--) { anchors[i] = right?.order ?? null; const old = earlier.get(g[i].id); if (!old?.order) continue; if (right !== null && ordered(old, right) >= 0) { reordered = true; break; } right = old; }
      if (reordered) continue;
      let left = ""; for (const [i, r] of g.entries()) { r.order = earlier.get(r.id)?.order ?? (left === anchors[i] ? left : between(left, anchors[i])); left = r.order; }
    }
  }
  // Position keys for a list the editor has in the order of ids, between the keys of what stands before and after it
  // (null: nothing). The longest run whose saved keys already stand in this order keeps them; the others get new ones.
  // tail: the last key in use, which what comes last follows.
  function orderKeys(ids, saved, {before = null, after = null, tail = ""} = {}) {
    const keys = ids.map(id => { const k = saved(id); return validOrder(k) && (before === null || k > before) && (after === null || k < after) ? k : null; });
    const ends = [], prior = [], right = [];
    for (const [i, k] of keys.entries()) if (k !== null) {
      let low = 0, high = ends.length; while (low < high) { const mid = low + high >> 1; if (keys[ends[mid]] < k) low = mid + 1; else high = mid; }
      prior[i] = ends[low - 1]; ends[low] = i;
    }
    let kept = ends.at(-1), next = after, left = before ?? "";
    for (let i = keys.length - 1; i >= 0; i--) { right[i] = next; if (i === kept) { next = keys[i]; kept = prior[i]; } else keys[i] = null; }
    return new Map(ids.map((id, i) => [id, left = keys[i] ?? between(right[i] === null && tail > left ? tail : left, right[i])]));
  }
  const emptyShell = v => Array.isArray(v) ? !v.length : object(v) && Object.values(v).every(emptyShell);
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
  function metadataEdits(base, doc, before, state, blobs) {
    const nextSettings = documentSettings(doc), beforeSettings = before && documentSettings(before);
    if (beforeSettings && sameNativeValue(beforeSettings, nextSettings)) return {rows: [], removed: []};
    const earlier = new Map(), kinds = new Set(["documentSettings", ...subdocuments.map(m => m.kind)]); let current;
    for (const r of base.records(kinds)) if (r.kind === "documentSettings") current = r; else earlier.set(r.id, r);
    const claimed = new Set(), allocate = pref => { let id = pref; while (!id || claimed.has(id) || id === base.header.id || !earlier.has(id) && base.get(id)) id = newRecordId("owner/" + base.header.id); claimed.add(id); return id; };
    const projected = current && projectedRecord(base, current.id, current), saved = projected ? V.decode(projected.value) : {};
    const projectedEarlier = new Map(), decodedEarlier = new Map(), projectedRows = [];
    for (const r of earlier.values()) { const old = projectedRecord(base, r.id, r); projectedEarlier.set(r.id, old); projectedRows.push(old); }
    restoreMembers(saved, subdocuments, projectedRows, {}, undefined, decodedEarlier);
    const values = retainedValue(saved, beforeSettings ?? {...documentDefaults(doc.kind), ...saved}, nextSettings);
    const unchanged = (kind, id, item) => { const raw = earlier.get(id), old = projectedEarlier.get(id); return raw && old && old.kind === kind && sameEncodedMember(kind, decodedEarlier.get(id), item) ? {raw, old} : null; };
    unchanged.kept = new WeakMap();
    const rows = memberRecords(values, subdocuments, doc.id, allocate, state, blobs, priorMembers(base, earlier.values()), unchanged);
    retainOrders(rows, earlier);
    for (const [i, r] of rows.entries()) {
      const hit = unchanged.kept.get(r);
      if (hit) { rows[i] = r.order === hit.old.order ? hit.raw : {...hit.raw, order: r.order}; continue; }
      const raw = earlier.get(r.id); if (!raw) continue;
      const old = projectedEarlier.get(r.id) ?? projectedRecord(base, r.id, raw);
      const oldDecoded = decodedEarlier.has(r.id) ? decodedEarlier.get(r.id) : V.decode(old.value);
      rows[i] = retainedValue(raw, {kind: old.kind, id: old.id, order: old.order, value: V.encode(oldDecoded)}, r);
    }
    const value = encodeSettings(values);
    if (current) rows.push(retainedValue(current, {kind: "documentSettings", id: current.id, value: encodeSettings(V.decode(projected.value))}, {kind: "documentSettings", id: current.id, value}));
    else if (!emptyShell(value)) rows.push({kind: "documentSettings", id: allocate(), value});
    return {rows: rows.filter(r => { const prev = r.kind === "documentSettings" && current?.id === r.id ? current : earlier.get(r.id); return r !== prev && !sameNativeValue(prev, r); }),
      removed: [...earlier.keys()].filter(k => !claimed.has(k))};
  }
  function documentEdits(base, doc, {put = [], remove = [], tableCells = [], settings = false, settingsBefore, copperBases, state, blobs} = {}) {
    if (doc && doc.id !== base.header.id || settingsBefore && settingsBefore.id !== base.header.id) fail("The edit belongs to a different document.");
    let tail = base.tailOrder, count, header, unverified = settings ? new Set(G.WaffleCopper.unverified(doc?.pcbDrawing)) : null;
    const rows = [], acceptedBases = copperBases?.length ? new Map(copperBases) : null, removed = new Set(remove), editedTables = new Set();
    const prevTables = () => tableFormat().children(base), updateCount = d => { if (count === undefined) count = base.header.requires?.includes(F.tableFeature) ? prevTables().size : 0; count += d; };
    const savedUnverified = () => { for (const r of base.records(wordSet("documentSettings"))) return new Set(G.WaffleCopper.unverified(V.decode(projectedRecord(base, r.id, r).value?.pcbDrawing))); return new Set(); };
    for (const edit of tableCells) { const ch = !removed.has(edit.id) && !editedTables.has(edit.id) && tableFormat().editCell(base, edit); if (!ch) throw staleTable(); editedTables.add(edit.id); if (ch.put) rows.push(ch.put); else removed.add(ch.remove); }
    for (const id of remove) if (base.get(id)?.kind === "notebookTable") { for (const c of prevTables().get(id)?.keys() ?? []) removed.add(c); updateCount(-1); }
    for (let item of put) {
      item = Layers.itemAsWritten(doc, item); if (editedTables.has(item.id)) throw staleTable();
      const prior = base.get(item.id), table = tableItem(item), prevTable = prior?.kind === "notebookTable", order = validOrder(item.order) ? item.order : prior ? prior.order : (tail = between(tail));
      if (table || prevTable) {
        const prev = prevTable ? prevTables().get(item.id) : null; if (table !== prevTable) updateCount(table ? 1 : -1);
        if (table) {
          const packed = tableFormat().pack(item, prev, retainOrders, true); for (const p of packed.parts) rows.push(p); for (const id of packed.remove) removed.add(id);
          const owner = {...itemRecord(packed.item, base.header.id, order, null, prior), kind: "notebookTable"}; if (!prior || F.canonical(owner) !== F.canonical(prior)) rows.push(owner); continue;
        }
        for (const id of prev?.keys() ?? []) removed.add(id);
      }
      const inline = !item.asset && item.kind === "image" && /^data:image\/[^,]+,.+/.test(item.src || "") || item.kind === "part" && hasModelPayload(item.model3d);
      let row = itemRecord(item, base.header.id, order, inline ? state : null, prior, blobs);
      if (prior && !prevTable && !base.isOpaque(item.id)) { const src = projectedRecord(base, item.id, prior); row = retainedValue(prior, itemRecord(itemProjection(src, {nativeAssets: true}), base.header.id, prior.order, null, src), row); }
      if (row.kind === "polygon" && row.copperBasis) { unverified ??= savedUnverified(); if (unverified?.has(row.id)) { row = {...row}; delete row.copperBasis; } }
      if (row.kind === "polygon" && acceptedBases?.has(row.id) && !unverified?.has(row.id)) row = {...row, copperBasis: acceptedBases.get(row.id)};
      rows.push(row);
    }
    remove = [...removed];
    if (settings) {
      if (!doc) fail("Capture the document settings before saving them.");
      const sheet = sheetSettings(doc), exposed = projectedRecord(base, base.header.id, base.header).sheet;
      const baseline = settingsBefore ? sheetSettings(settingsBefore) : exposed && sheetSettings({kind: base.header.kind, sheet: V.decode(exposed)});
      if (!sameNativeValue(sheet, baseline)) { header = {...base.header}; const ch = retainedValue(base.header.sheet ?? absent, baseline ?? absent, sheet ?? absent); if (ch !== absent) header.sheet = ch; else delete header.sheet; }
      const meta = metadataEdits(base, doc, settingsBefore, state, blobs);
      if (unverified.size) { const written = new Set(rows.map(r => r.id));
        for (const id of unverified) if (!written.has(id) && !removed.has(id)) { const old = base.get(id);
          if (old?.kind === "polygon" && old.copperBasis && !base.isOpaque(id)) { const r = {...old};
          delete r.copperBasis; rows.push(r); } } }
      rows.push(...meta.rows); remove = [...remove, ...meta.removed];
    }
    if (acceptedBases) {
      const written = new Set(rows.map(r => r.id)); unverified ??= savedUnverified();
      for (const [id, basis] of acceptedBases) if (!written.has(id) && !removed.has(id) && !unverified.has(id)) { const old = base.get(id); if (old?.kind === "polygon" && !base.isOpaque(id) && !sameNativeValue(old.copperBasis, basis)) rows.push({...old, copperBasis: basis}); }
    }
    if (count !== undefined && !!base.header.requires?.includes(F.tableFeature) !== (count > 0)) return {put: rows, remove, header: F.withTable(header || base.header, count > 0), featureChange: F.tableFeature};
    return {put: rows, remove, ...(header ? {header} : {})};
  }

  function displayDependencies() {
    const libraries = new Set(), images = new Map();
    return { add(row) { if (row.kind === "part" && typeof row.def === "string") libraries.add(row.def); for (const r of ownerDependencies(row, {purpose: "display"})) images.set(row.id + "/" + r.path, r); },
      result: () => ({libraries: [...libraries].sort(F.compare), assets: [...images.values()].sort((a, b) => F.compare(a.path, b.path) || F.compare(a.ownerId, b.ownerId))}) };
  }
  const documentDependencies = (file, {itemIds} = {}) => { const d = displayDependencies(); for (const r of itemIds === undefined ? file.records() : Array.from(itemIds, id => file.get(id))) if (r && !file.isOpaque(r.id)) d.add(r); return d.result(); };
  const documentWithDependencies = (file, opts) => { const d = displayDependencies(); return {owner: document(file, opts, d), dependencies: d.result()}; };
  function ownerDependencies(item, {purpose = "save"} = {}) {
    let refs;
    const refer = (ref, media) => {
      if (!ref) return; const asset = assetRef(ref); if (media && asset.mediaType !== media) fail("Invalid asset type for its owner.");
      refs ??= new Map(); const path = assetPath(asset), old = refs.get(path);
      if (old && (old.byteLength !== asset.byteLength || old.mediaType !== asset.mediaType)) fail("Conflicting asset references.");
      refs.set(path, {path, ownerId: item.id, ...asset});
    };
    const cellAssets = c => { if (c?.kind === "image") refer(imageRef(c.assetRef)); if (c?.kind === "rich") refer(c.richText?.font?.assetRef); };
    if (item.kind === "image" && item.asset) { refer(imageRef(item.asset)); if (purpose === "save") refer(item.clip?.source, "application/pdf"); }
    if (item.kind === "tableCell") cellAssets(item.content);
    if (tableItem(item)) for (const c of item.widget.state.cells) cellAssets(c.content);
    refer(item.font?.assetRef ?? item.font?.asset ?? item.richText?.font?.assetRef ?? item.richText?.font?.asset);
    refer(item.widget?.fallback?.assetRef ?? item.fallback?.assetRef);
    return refs ? [...refs.values()].sort((a, b) => F.compare(a.path, b.path)) : [];
  }
  const binaryMember = v => v.mediaType === MEDIA.step ? ((r => ({path: modelPath(r), kind: "model", ...r}))(modelRef(v))) : ((r => ({path: assetPath(r), kind: r.mediaType === MEDIA.snapshot ? "snapshot" : "asset", ...r}))(assetRef(v)));
  const revisionAssetPaths = revisions => [...new Set((revisions || []).flatMap(r => (r.assets || []).map(ref => binaryMember(ref).path)))];
  function snapshot(file) {
    if (file.header.kind !== "snapshot") fail("Expected a frozen revision root.");
    const members = [], paths = new Set(); let root;
    for (const row of file.projectedRecords?.() ?? file.records()) {
      if (file.isOpaque(row.id)) continue;
      if (row.kind !== "snapshotMember") { if (row.kind !== "snapshotModel") fail("This frozen revision has an unsupported member."); continue; }
      const {path, fileKind, ownerId} = row; F.memberPath(path);
      if (paths.has(F.pathKey(path)) || typeof ownerId !== "string" || !ownerId || !["project", "library", "block", "schematic", "pcb", "drawing", "panel"].includes(fileKind)) fail("Invalid frozen revision member.");
      paths.add(F.pathKey(path)); const ref = binaryMember(row.asset); if (ref.mediaType !== MEDIA.text) fail("Invalid frozen native record payload.");
      const member = {...ref, kind: "archived", logicalPath: path, fileKind, id: ownerId};
      if (fileKind === "project") { if (root) fail("A frozen revision has more than one manifest."); root = member; }
      members.push(member);
    }
    if (!root) fail("A frozen revision needs its manifest."); return {root, members};
  }
  function dependencies(file, {archived = false} = {}) {
    const seen = new Map((file.header.kind === "project" && !archived ? F.manifestMembers(file) : []).map(r => [r.path, r]));
    const register = ref => {
      const prev = seen.get(ref.path);
      if (prev?.optional && !ref.optional && prev.kind === ref.kind && prev.sha256 === ref.sha256) { seen.set(ref.path, ref); return; }
      if (prev && (prev.kind !== ref.kind || prev.sha256 !== ref.sha256 || prev.byteLength !== ref.byteLength || prev.mediaType !== ref.mediaType)) fail("Conflicting member data " + ref.path + ".");
      if (!prev) seen.set(ref.path, ref);
    };
    function visit(v, optional = false, ctx = 0) {
      if (Array.isArray(v)) for (const x of v) visit(x, optional, ctx);
      else if (object(v)) {
        if (Object.hasOwn(v, "mediaType") && Object.hasOwn(v, "sha256") && Object.hasOwn(v, "byteLength")) {
          if (!optional) { register(binaryMember(v)); return; }
          let ref; try { ref = binaryMember(v); } catch { /* silent: probe (that revision is unavailable) */ return; }
          const prev = seen.get(ref.path); if (prev && (prev.kind !== ref.kind || prev.sha256 !== ref.sha256)) return;
          if (prev?.optional && prev.byteLength !== ref.byteLength) { const {byteLength, ...rest} = prev; void byteLength; seen.set(ref.path, rest); return; }
          if (!prev) register({...ref, optional: true});
        } else {
          const dict = V.isDictContext(ctx), settingKey = ctx === 0 && v.kind === "projectSetting" && typeof v.key === "string" ? v.key : null;
          for (const [k, x] of Object.entries(v)) if (dict || !k.startsWith("x-")) {
            visit(x, optional, Array.isArray(x) ? V.arrayItemContext(k, ctx) : (settingKey && k === "value" ? V.childContext(settingKey, 0) : V.childContext(k, ctx)));
          }
        }
      }
    }
    if (file.header.kind === "snapshot") { for (const ref of snapshot(file).members) register(ref); for (const row of file.records()) if (row.kind === "snapshotModel") visit(row); }
    else {
      visit(file.projectedHeader ?? file.header);
      for (const row of file.projectedRecords?.() ?? file.records()) {
        if (file.isOpaque(row.id)) continue;
        if (row.kind === "release" && (!row.snapshot || assetRef(row.snapshot).mediaType !== MEDIA.snapshot)) fail("A released revision needs its frozen snapshot.");
        if (row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)) { visit(row.value, true); continue; }
        visit(row);
      }
    }
    return [...seen.values()].sort((a, b) => F.compare(a.path, b.path));
  }

  function attribution(v) {
    if (!object(v)) return undefined; const out = {};
    for (const k of ATTRIBUTION_TEXT) if (typeof v[k] === "string") out[k] = v[k];
    for (const k of ATTRIBUTION_URLS) if (typeof v[k] === "string" && ATTRIBUTION_URL.test(v[k])) out[k] = v[k];
    if (typeof v.modified === "boolean") out.modified = v.modified; return Object.keys(out).length ? out : undefined;
  }
  const librarySource = src => { const c = attribution(src), n = attribution(src?.attribution); return n ? {...c, attribution: n} : c; };
  function libraryRows(def, {state, blobs, allocate = idPool([def.id], "owner/" + def.id), previous} = {}) {
    const id = def.id; if (typeof id !== "string" || !id) fail("The component definition needs an ID.");
    const data = clone(fields(Layers.definitionAsWritten(def), DIRECT_LIB_OMIT));
    for (const k of ["source", "attribution"]) { const c = k === "source" ? librarySource(def[k]) : attribution(def[k]); if (c) data[k] = c; }
    if (data.model3d) data.model3d = modelLink(data.model3d, state, blobs);
    if (data.footprint?.model3d) data.footprint.model3d = modelLink(data.footprint.model3d, state, blobs);
    if (Array.isArray(data.footprints)) for (const fp of data.footprints) { if (fp?.model3d) fp.model3d = modelLink(fp.model3d, state, blobs); if (Array.isArray(fp?.bodyModels)) fp.bodyModels = resolveAliases(fp.bodyModels, state, blobs); }
    const leaves = [], prior = previous && priorMembers(previous);
    for (const m of libraryMembers) leaves.push(...memberRecords(data, [m], id, allocate, state, blobs, prior).map(r => m.side ? {...r, side: m.side} : r));
    const encoded = V.encode(data);
    if (Array.isArray(data.footprints) && Array.isArray(encoded.footprints)) {
      for (let i = 0; i < data.footprints.length; i++) {
        const bs = data.footprints[i]?.shapes, as = encoded.footprints[i]?.shapes;
        if (Array.isArray(bs) && Array.isArray(as)) for (let j = 0; j < bs.length; j++) if (bs[j]?.regionShape) refreshShapeSig(bs[j].regionShape, as[j]?.regionShape, bs[j].points, as[j]?.points);
      }
    }
    return [{kind: "librarySettings", id: allocate(prior?.("librarySettings", undefined, {}, 0)), value: encoded}, ...leaves];
  }
  const createLibrary = (def, opts) => F.create(typed("library", def.id, {name: def.name}), libraryRows(def, opts), readOptions("library", def.id));
  function libraryEdits(base, def, opts) {
    if (def.id !== base.header.id) fail("The edit belongs to a different library member.");
    const before = libraryRows(library(base), {previous: base}), after = libraryRows(def, {...opts, previous: base});
    retainOrders(after.filter(r => r.order !== undefined), base);
    return {...retainedRows(base, before, after), ...(def.name !== base.header.name ? {header: {...base.header, name: def.name}} : {})};
  }
  function library(file, opts = {}) {
    if (file.header.kind !== "library") fail("Expected a library member.");
    const entries = Array.from(file.projectedRecords?.() ?? file.records()).filter(r => !file.isOpaque(r.id));
    const meta = entries.find(r => r.kind === "librarySettings"), res = meta ? V.decode(meta.value) : {};
    for (const m of libraryMembers) restoreMembers(res, [m], entries.filter(r => !m.side || r.side === m.side), opts, file.header.id);
    for (const t of [res, res.footprint, ...(Array.isArray(res.footprints) ? res.footprints : [])]) { restoreModel(t?.model3d, opts); if (Array.isArray(t?.bodyModels)) for (const m of t.bodyModels) restoreModel(m, opts); }
    delete res.layerSpellings; return Layers.readDefinition({...res, id: file.header.id, name: file.header.name});
  }
  // previous: the saved file, whose rows keep their IDs and, where the order allows, their position keys.
  function blockRows(blk, id, {state, blobs, previous} = {}) {
    const allocate = idPool([id, ...blk.items.map(i => i.id)], "owner/" + id), order = initialOrder(blk.items.length), extra = fields(blk, wordSet("format version id name size items library"));
    if (blk.format === "waffle-block" || blk.version >= 2) { extra.blockFormat = "waffle-block"; extra.blockVersion = blk.version || 2; }
    const saved = previous ? [...previous.records()].filter(r => !previous.isOpaque(r.id)) : [], defs = new Map(saved.filter(r => r.kind === "blockLibrary").map(r => [r.header.id, r]));
    const keys = previous && orderKeys(blk.items.map(i => i.id), k => previous.get(k)?.order);
    const settings = {kind: "blockSettings", id: allocate(saved.find(r => r.kind === "blockSettings")?.id), value: V.encode(extra), size: V.encode(blk.size, "points")};
    const items = blk.items.map((item, i) => itemRecord(item.id ? item : {...item, id: allocate()}, id, keys?.get(item.id) ?? order[i], state, undefined, blobs));
    return [settings, ...items, ...blk.library.map(d => {
      const old = defs.get(d.id), base = old && F.create(old.header, old.records);
      const f = base ? F.applyDelta(base, libraryEdits(base, d, {state, blobs})).file : createLibrary(d, {state, blobs});
      return {kind: "blockLibrary", id: allocate(old?.id), header: f.header, records: Array.from(f.records())};
    })];
  }
  const createBlock = (blk, id, opts) => F.create(typed("block", id, {name: blk.name}), blockRows(blk, id, opts), readOptions("block", id));
  function blockEdits(base, blk, opts) {
    const {id, name} = base.header;
    return {...retainedRows(base, blockRows(block(base), id, {previous: base}), blockRows(blk, id, {...opts, previous: base})), ...(blk.name !== name ? {header: {...base.header, name: blk.name}} : {})};
  }
  function block(file, opts = {}) {
    if (file.header.kind !== "block") fail("Expected a layout block.");
    const entries = Array.from(file.projectedRecords?.() ?? file.records()).filter(r => !file.isOpaque(r.id)), settings = entries.find(r => r.kind === "blockSettings");
    if (!settings) fail("Missing layout block settings.");
    const decoded = V.decode(settings.value) || {}, isV2 = decoded.blockFormat === "waffle-block" || decoded.blockVersion === 2, {blockFormat, blockVersion, ...rest} = decoded; void blockFormat;
    return {...rest, ...(isV2 ? {format: "waffle-block", version: blockVersion || 2} : {format: "atrium-block", version: 1}), id: file.header.id, name: file.header.name, size: V.decode(settings.size, "points"),
      items: entries.filter(r => ITEM_KINDS.has(r.kind)).sort(ordered).map(r => Layers.withLayers(itemProjection(r, opts), Layers.keyed)),
      library: entries.filter(r => r.kind === "blockLibrary").map(r => library(F.create(r.header, r.records), opts))};
  }

  function manifestChanges(base, local, disk) {
    const saved = manifest(base).project, keep = [], conflicts = [];
    for (const k of new Set([...Object.keys(saved), ...Object.keys(local)])) {
      if (!manifestField(k) || k === "revision" || k === "releaseDescriptors" || sameNativeValue(local[k], saved[k]) || sameNativeValue(local[k], disk[k])) continue;
      (sameNativeValue(disk[k], saved[k]) ? keep : conflicts).push(k);
    }
    return {keep, conflicts};
  }
  const viewText = (v, n) => typeof v === "string" && v.length > 0 && v.length <= n && !viewControls.test(v), viewFinite = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
  const viewPixels = v => Number.isSafeInteger(v) && v >= 1 && v <= 32768, viewIds = (v, max) => Array.isArray(v) && v.length <= max && new Set(v).size === v.length && v.every(s => viewText(s, 512));
  function savedQuery(v, id, {reading = false, previous} = {}) { const Q = queryRecords(); if (id !== v?.id || !Q?.validSaved(v, {allowUnknown: !!(reading || previous && sameNativeValue(previous, v))})) fail("Invalid saved query record."); return v; }
  function datasheetValue(kind, row, id, reading = false) {
    const D = load("WaffleDatasheetRecord", ["../../kernel/records/datasheet-record.js"], ["../records/datasheet-record.js"]);
    if (!object(row) || !queryRecords().savedId(id) || !reading && row.id !== id) fail("Invalid native " + kind + " identity.");
    const payload = reading ? row : fields(row, wordSet("id")), ks = kind === "datasheetRef" ? ["sha256", "byteLength", "title", "version", "sourceURL", "pageCount", "asset"] : ["datasheetId", "page", "region", "type", "text", "points"];
    const value = reading ? Object.fromEntries(Object.entries(payload).filter(([k]) => ks.includes(k))) : payload;
    if (!(kind === "datasheetRef" ? D?.validateReference(value) : D?.validateAnnotation(value))) fail("Invalid native " + kind + " record.");
    return reading ? {id, ...value} : value;
  }
  function checkSavedView(rec, id = rec?.id, {reading = false} = {}) {
    const bad = n => fail("Invalid saved view " + n + ".");
    if (!object(rec) || typeof rec.id !== "string" || !savedViewId.test(rec.id) || rec.id !== id) bad("identity");
    if (!viewText(rec.name, 200) || !rec.name.trim()) bad("name"); if (!viewText(rec.documentId, 512)) bad("document");
    const {camera: c, viewport: vp, layers, selection, filter, netHighlight} = rec;
    if (!object(c) || !Array.isArray(c.center) || c.center.length !== 2 || !c.center.every(v => viewFinite(v, -1e9, 1e9)) || !viewFinite(c.scale, 1e-9, 1e6) || !viewFinite(c.referenceScale, 1e-9, 1e6) || !viewFinite(c.rotationRadians, -Math.PI, Math.PI) || typeof c.flipped !== "boolean") bad("camera");
    if (!object(vp) || !viewPixels(vp.pixelWidth) || !viewPixels(vp.pixelHeight)) bad("viewport");
    if (layers !== undefined && (!object(layers) || !viewIds(layers.hidden, 4096) || !viewText(layers.active, 512) || !LAYER_MODES.has(layers.mode))) bad("layers");
    if (!viewIds(selection, 10000)) bad("selection"); if (netHighlight !== undefined && !viewText(netHighlight, 512)) bad("net highlight");
    if (filter !== undefined) {
      if (!object(filter) || typeof filter.mask !== "boolean" || typeof filter.highlight !== "boolean") bad("filter");
      const {scope} = filter, Q = queryRecords();
      if (!object(scope) || !(scope.savedQueryId !== undefined ? typeof scope.savedQueryId === "string" && savedViewId.test(scope.savedQueryId) && Object.keys(scope).length === 1 : Q?.valid(scope, {allowUnknown: reading}) || reading && Q?.isFuture(scope))) bad("filter scope");
    }
    return rec;
  }
  const savedView = (v, id, {reading = false, previous} = {}) => checkSavedView(v, id, {reading: !!(reading || previous?.filter && v?.filter && sameNativeValue(previous.filter, V.encode(v.filter)))});
  function checkSlide(rec, id = rec?.id, {reading = false, previous} = {}) {
    if (!object(rec) || !savedViewId.test(rec.id) || rec.id !== id) fail("Invalid slide identity.");
    if (!viewText(rec.name, 200) || !rec.name.trim()) fail("Invalid slide name.");
    if (rec.aspect !== "16:9" && rec.aspect !== "4:3") fail("Invalid slide aspect.");
    if (typeof rec.notes !== "string" || rec.notes.length > 16384 || slideNotesControls.test(rec.notes)) fail("Invalid slide notes.");
    const src = rec.source, keys = src?.kind === "frame" ? ["documentId", "frameId"] : src?.kind === "savedView" ? ["savedViewId"] : null;
    const retained = reading || previous?.source && src && sameNativeValue(previous.source, V.encode(src));
    if (!object(src) || !keys || !keys.every(k => k === "savedViewId" ? typeof src[k] === "string" && savedViewId.test(src[k]) : viewText(src[k], 512)) || !retained && Object.keys(src).length !== keys.length + 1) fail("Invalid slide source.");
    return rec;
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
        if (!retained || !(Q.isFuture(scope) || newer && Q.valid(scope, {allowUnknown:true}))) invalid(key);
      }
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
      value.sets[index].rules.list = set.rules.list.map((rule, position) => ruleValue(rule, source => convert(source, ["sets", index, "rules", "list", position]), {...options, previous:previous.get(rule.id)}));
    });
    return value;
  }
  function outputDefaults(job) {
    if (!Array.isArray(job.outputs)) return job;
    return {...job, outputs: job.outputs.map(o => { if (o.kind !== "pdf" || !object(o.options)) return o; const opts = {...o.options}; if (opts.infiniteLayout === "fit") delete opts.infiniteLayout; if (opts.infiniteScale === 1 || opts.infiniteScale === "1") delete opts.infiniteScale; return {...o, options: opts}; })};
  }
  const LIST_CHECKS = {savedQuery, savedView, slide: checkSlide};
  function projectRows(project, manifestId, references, state, releases, previous, revisionPacks, withoutRevisions = false) {
    project = Layers.projectAsWritten(project);
    const allocate = idPool([manifestId, ...references.map(r => r.id), ...releases.map(r => r.id)], "manifest/" + manifestId);
    const rows = [...references, ...releases], skip = new Set([...UNSTORED, ...PROJECT_LISTS.map(([k]) => k), ...LINK_MAPS.map(([k]) => k), "id", "name", "format", "version", "formatVersion", "rules", "signals", "review", "releaseDescriptors"]);
    const savedSettings = new Map(), prior = previous && priorMembers(previous);
    if (previous) for (const r of previous.records()) if (r.kind === "projectSetting") savedSettings.set(r.key, r.id);
    const setting = (key, value) => {
      const id = allocate(savedSettings.get(key) ?? (key === "revision" ? revisionSettingId(manifestId) : undefined), "manifest/" + manifestId + "/" + key);
      const enc = (src, path = []) => V.encode(src, key, path, residual(state, manifestId, id, "projectSetting"));
      rows.push({kind: "projectSetting", id, key, value: key === "ruleSets" ? ruleSetValue(value, enc, {newer: previous?.newer, previous: previous?.get(id)?.value}) : enc(value)});
    };
    const list = (kind, entries) => {
      if (!Array.isArray(entries)) return;
      if (kind === "savedQuery" && entries.length > queryRecords().savedLimit) fail("Too many saved queries.");
      if (kind === "savedView" && entries.length > savedViewLimit) fail("Too many saved views.");
      if (kind === "slide" && entries.length > slideLimit) fail("Too many slides.");
      const order = initialOrder(entries.length), additions = [], ds = datasheetKind(kind);
      for (const [i, entry] of entries.entries()) {
        const id = allocate(prior?.(kind, undefined, entry, i) ?? (typeof entry.id === "string" ? entry.id : undefined));
        LIST_CHECKS[kind]?.(entry, id, {previous: previous?.get(id)?.value});
        const enc = v => V.encode(v, "", [], residual(state, manifestId, id, kind));
        const value = kind === "rule" ? ruleValue(entry, enc, {newer: previous?.newer, previous: previous?.get(id)?.value}) : ds ? V.encodeOpaque(datasheetValue(kind, entry, id)) : enc(kind === "outputJob" ? outputDefaults(entry) : entry);
        additions.push({kind, id, ...(ds ? {} : {order: order[i]}), value});
      }
      if (previous && !ds) retainOrders(additions, previous);
      for (const r of additions) rows.push(r);
    };
    for (const [k, v] of Object.entries(project)) if (!skip.has(k) && !k.startsWith(REVISION_KEY) && v !== undefined) setting(k, v);
    if (!withoutRevisions) revisionRows(project, previous, revisionPacks, setting);
    for (const [k, kind] of PROJECT_LISTS) list(kind, project[k]);
    for (const [k, kind] of LINK_MAPS) if (project[k] !== undefined) {
      if (!object(project[k])) fail("Invalid native " + k + " records.");
      for (const [id, e] of Object.entries(project[k])) { const v = linkValue(kind, e, id); if (allocate(id) !== id) fail("Duplicate native " + kind + " identity."); rows.push({kind, id, value: V.encode(v)}); }
    }
    if (object(project.rules)) { setting("rules", fields(project.rules, wordSet("list"))); list("rule", project.rules.list); }
    if (object(project.signals)) { setting("signals", fields(project.signals, wordSet("signals tags"))); list("signal", project.signals.signals); list("tag", project.signals.tags); }
    if (object(project.review?.records)) { setting("review", fields(project.review, wordSet("records"))); const es = Object.values(project.review.records); list("reviewThread", es.filter(r => r.type === "thread")); list("reviewReply", es.filter(r => r.type === "reply")); }
    return rows;
  }
  function createManifest(project, {id = project.id, references = [], releases = [], entryDocument, state, previous, revisionPacks} = {}) {
    let header = typed("project", id, {name: project.name, ...(entryDocument ? {entryDocument} : {})});
    if (references.some(r => r.requires?.includes(F.tableFeature))) header = F.withTable(header, true);
    return F.create(header, projectRows(project, id, references, state, releases, previous, revisionPacks), readOptions("project", id));
  }
  function manifestEdits(base, project, {revisionPacks, snapshot: isSnap = false} = {}) {
    const references = [], releases = [], id = base.header.id, refKinds = wordSet("document library layoutBlock importIndex");
    for (const raw of base.records()) { if (refKinds.has(raw.kind)) references.push(raw); else if (raw.kind === "release") releases.push(raw); }
    const metadata = (model, packs, without) => projectRows(model, id, references, undefined, releases, base, packs, without).filter(r => !refKinds.has(r.kind) && r.kind !== "release");
    const saved = manifest(base);
    if (!isSnap) revisionsModule().checkHistory(saved.project.revisions, project.revisions);
    if (project.revision?.status && !sameNativeValue(saved.project.revision, project.revision)) delete saved.project.revision?.status;
    return {...retainedRows(base, metadata(saved.project, saved.revisionPacksOf), metadata(project, revisionPacks, isSnap)), ...(project.name !== base.header.name ? {header: {...base.header, name: project.name}} : {})};
  }
  // Whether a save of these settings would write nothing, whatever numbers and empty fields the editor holds them with.
  // (Not the packs of the frozen revisions, which only a save can name.)
  function sameManifest(base, project) {
    const revisions = manifest(base).project.revisions ?? [];
    if (!sameNativeValue(V.encode(revisions), V.encode(project.revisions ?? []))) return false;
    try { const {put, remove, header} = manifestEdits(base, {...project, revisions}); return !put.length && !remove.length && !header; }
    catch { return false; } // silent: probe (settings a save refuses are not what the file has)
  }
  function manifest(file) { const members = F.manifestMembers(file), lists = new Map(), settings = Object.create(null), releases = [], revisionValues = [];
  for (const row of file.projectedRecords?.() ?? file.records()) { if (file.isOpaque(row.id)) continue; if (row.kind === "projectSetting") {
  if (typeof row.key !== "string" || !row.key || Object.hasOwn(settings, row.key)) fail("Duplicate or invalid project setting.");
  if (row.key.startsWith(REVISION_KEY)) { revisionValues.push([row.key, row.value]); continue; }
  settings[row.key] = row.key === "ruleSets" ? ruleSetValue(row.value, source => V.decode(source), {reading:true, newer:file.newer}) : V.decode(row.value, row.key);
  } else if (row.kind === "release") releases.push(row); else if (Object.hasOwn(row, "value")) { if (!lists.has(row.kind)) lists.set(row.kind, []);
  lists.get(row.kind).push(row); } }
  const list = kind => (lists.get(kind) ?? []).sort(ordered).map(row => { if (kind === "rule") return ruleValue(row.value, V.decode, {reading:true, newer:file.newer});
  if (datasheetKind(kind)) return datasheetValue(kind,V.decodeOpaque(row.value),row.id,true); const value = V.decode(row.value);
  if (kind === "savedQuery") return savedQuery(value, row.id, {reading:true}); if (kind === "savedView") return savedView(value, row.id, {reading:true});
  if (kind === "slide") return checkSlide(value, row.id, {reading:true}); return value; }); if ((lists.get("slide")?.length ?? 0) > slideLimit) fail("Too many slides.");
  if (Object.hasOwn(settings, "slides")) fail("Reserved native slides setting."); const savedQueries = lists.get("savedQuery");
  if (savedQueries && savedQueries.length > queryRecords().savedLimit) fail("Too many saved queries.");
  if ((lists.get("savedView")?.length || 0) > savedViewLimit) fail("Too many saved views."); for (const [key, kind] of PROJECT_LISTS) {
  if (F.isOptionalManifestKind(kind) && Object.hasOwn(settings,key)) fail("Reserved native " + key + " setting."); if (lists.has(kind)) settings[key] = list(kind); }
  for (const [key, kind] of LINK_MAPS) { if (Object.hasOwn(settings, key)) fail("Reserved native " + key + " setting.");
  if (lists.has(kind)) settings[key] = Object.fromEntries(lists.get(kind).map(row =>
  [row.id, linkValue(kind, V.decode(row.value), row.id, true)])); }
  if (lists.has("rule") && !object(settings.rules)) fail("Native rules need their project rule book."); if (settings.rules) settings.rules.list = list("rule");
  delete settings.layerSpellings; Layers.readRules(settings); if (settings.signals) { settings.signals.signals = list("signal"); settings.signals.tags = list("tag"); }
  if (settings.review) { settings.review.records = Object.fromEntries([...list("reviewThread"), ...list("reviewReply")].map(row => [row.id, row])); }
  const {id, name, entryDocument} = file.header; const project = {...settings, format: "atrium", version: 1, formatVersion: EDITOR_FORMAT, id, name, documents: [], library: []};
  const revisions = readRevisions(revisionValues); if (revisions.entries.length) project.revisions = revisions.entries;
  if (revisions.unavailable.length) project.revisionsUnavailable = revisions.unavailable;
  if (object(project.revision) && !revisions.entries.some(r => r.id === project.revision.id)) project.revision.status ??= "draft"; delete project.atriumCompat;
  if (file.readOnly) project.atriumCompat = compatibility(file); else if (file.newer) project.atriumCompat = {newer: file.header.formatVersion};
  return {project, members: members.sort(ordered), releases, revisionPacks: revisions.packs, revisionPacksOf: revisions.packsOf, entryDocument,
  ...(file.readOnly ? {readOnly:true, unsupportedFeatures:file.unsupportedFeatures ?? []} : {})}; }
  const releaseDescriptors = rows => rows.map(({id, value}) => ({id, name:value?.name, letter:value?.letter}));
  const REVISION_KEY = "boardRevision.", REVISION_FORMAT = "waffle-revision-2"; const PACK_LIMIT = 64, PACK_RAW = 16 * 1048576;
  const PACK_LINE = /^([0-9a-f]{32}) ([srfp][^\n\r]*)$/;
  function revisionsModule() { if (!G.WaffleRevisionStore && typeof importScripts === "function") importScripts("../../kernel/model/revision-store.js");
  // @ts-ignore Standalone CommonJS format tests use the same model.
  if (!G.WaffleRevisionStore && typeof require === "function") require("../model/revision-store.js");
  return G.WaffleRevisionStore || fail("Load the revisions model before saving board revisions."); }
  function packCodec() { if (!G.WaffleFormat2Models && typeof importScripts === "function")
  importScripts("../../shared/encoding-crypto/zip.js", "../../kernel/format2/format-2-models.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js");
  // @ts-ignore Standalone CommonJS format tests use the same codec.
  if (typeof require === "function") for (const m of ["../../shared/encoding-crypto/zip.js", "./format-2-models.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js"])
  if (!G.WaffleFormat2Models || !G.WaffleZipDeflate || !G.WaffleZip) require(m); return G.WaffleFormat2Models || fail("Load the chunk pack codec."); }
  function revisionPackRef(value) { const ref = assetRef(value); if (ref.mediaType !== MEDIA.revisionChunks) fail("Invalid revision chunk pack reference."); return ref; }
  const revisionKey = id => REVISION_KEY + (/^[A-Za-z0-9_.-]{1,48}$/.test(id) ? id : "h" + F.sha256(new TextEncoder().encode(id)).slice(0, 40));
  function readRevisions(values) { const ok = [], unavailable = [], packsOf = {}, all = new Map(); let key, value;
  const away = (v, reason) => unavailable.push({letter: typeof v?.entry?.letter === "string" ? v.entry.letter : null, reason, key, value}); for ([key, value] of values) {
  try { value = V.decode(value, key); } catch { /* silent: probe */ away(null, "The revision record cannot be read."); continue; }
  const entry = value?.entry; if (!object(value) || typeof value.format !== "string") { away(value, "The revision record is damaged."); continue; }
  if (value.format !== REVISION_FORMAT) { away(value, "Made by a newer Waffle (" + value.format + ")."); continue; }
  if (!object(entry) || typeof entry.id !== "string" || revisionKey(entry.id) !== key || typeof entry.letter !== "string" || !/^[0-9a-f]{32}$/.test(entry.root ?? "")) { away(value, "The revision record is damaged."); continue; }
  if (!G.WaffleRevisionRecord.STATUS.includes(entry.status)) { away(value, "Its status " + entry.status + " is from a newer Waffle."); continue; }
  if (!Array.isArray(value.packs) || value.packs.length > PACK_LIMIT || value.packs.some(ref => !object(ref) || ref.mediaType !== MEDIA.revisionChunks)) {
  away(value, "Its frozen copy is stored in a way a newer Waffle reads."); continue; }
  let refs; try { refs = value.packs.map(revisionPackRef); if (entry.assets != null) entry.assets.forEach(binaryMember);
  } catch { /* silent: probe */ away(value, "Its frozen copy reference is damaged."); continue; }
  ok.push({order: typeof value.order === "string" ? value.order : "", entry, refs, key, value}); }
  ok.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : F.compare(a.entry.id, b.entry.id)); for (const [i, {entry, refs, ...row}] of ok.entries()) {
  if (i >= G.WaffleRevisionRecord.LIMIT.revisions) { ({key, value} = row); away({entry}, "More revisions than this Waffle reads."); continue; }
  packsOf[entry.id] = refs; for (const ref of refs) all.set(ref.sha256, ref); }
  return {entries: ok.slice(0, G.WaffleRevisionRecord.LIMIT.revisions).map(x => x.entry), packs: [...all.values()], packsOf, unavailable}; }
  function revisionRows(project, previous, revisionPacks, setting) {
  const kept = previous ? readRevisions([...previous.records()].filter(row => row.kind === "projectSetting" && typeof row.key === "string" &&
  row.key.startsWith(REVISION_KEY)).map(row => [row.key, row.value])).unavailable : Array.isArray(project.revisionsUnavailable) ? project.revisionsUnavailable : [];
  const written = new Set(); for (const x of kept)
  if (typeof x?.key === "string" && x.key.startsWith(REVISION_KEY) && x.value !== undefined && !written.has(x.key)) { written.add(x.key); setting(x.key, x.value); }
  const entries = project.revisions; if (!Array.isArray(entries)) return; const saved = new Map(); if (previous) for (const row of previous.records())
  if (row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)) { try { saved.set(row.key, V.decode(row.value, row.key)); } catch { /* silent: probe (unreadable: kept as it is) */ } }
  let last = ""; for (const entry of entries) { const key = revisionKey(entry.id), before = saved.get(key);
  if (written.has(key)) fail("Rev " + entry.letter + " collides with a revision this Waffle cannot read.");
  const packs = revisionPacks?.[entry.id] ?? (before?.entry?.root === entry.root ? before.packs : null);
  if (!Array.isArray(packs)) fail("Rev " + entry.letter + " has no saved frozen copy. Read the frozen revisions, then save again.");
  const order = typeof before?.order === "string" && before.order > last ? before.order : between(last, null); last = order;
  setting(key, {format: REVISION_FORMAT, order, entry, packs: packs.map(revisionPackRef).sort((a, b) => F.compare(a.sha256, b.sha256))}); } }
  const binaryKinds = new Set(["asset", "model", "snapshot"]); const binaryRef = ref => ({sha256: ref.sha256, mediaType: ref.mediaType, byteLength: ref.byteLength});
  function revisionFiles(design, {reuse} = {}) { const reused = new Map(); const lite = {...design, documents: (design.documents || []).map(doc => {
  const hit = doc?.id && reuse?.(doc); if (!hit) return doc; reused.set(doc.id, hit); return {id: doc.id, kind: doc.kind, name: doc.name, items: []}; })}; let conv;
  seededIds = {owner: null, counts: new Map()}; try { conv = fromEditor(lite); } finally { seededIds = null; }
  const refs = new Map(), addRefs = list => { for (const r of list) if (binaryKinds.has(r.kind ?? "asset")) refs.set(r.sha256 + " " + (r.mediaType || ""), binaryRef(r)); };
  const files = [], owners = [], byId = new Map(design.documents.map(d => [d.id, d])), put = []; let root = conv.manifest; for (const {path, file} of conv.files) {
  if (file === conv.manifest) continue; const hit = reused.get(file.header.id); if (hit) { files.push({path, bytes: hit.bytes}); addRefs(hit.refs);
  const head = JSON.parse(new TextDecoder().decode(hit.bytes.subarray(0, Math.max(0, hit.bytes.indexOf(10)))));
  const row = root.get(file.header.id), need = !!head.requires?.includes(F.tableFeature); if (row && need !== !!row.requires?.includes(F.tableFeature)) {
  const {requires, ...rest} = row; void requires; put.push({...rest, ...(need ? {requires: [F.tableFeature]} : {})}); }
  continue; }
  const bytes = F.serialize(file), deps = dependencies(file).filter(r => binaryKinds.has(r.kind)); files.push({path, bytes}); addRefs(deps);
  if (byId.has(file.header.id)) owners.push({doc: byId.get(file.header.id), bytes, refs: deps.map(r => ({...binaryRef(r), kind: r.kind}))}); }
  if (put.length) { root = F.edit(root, {put}); const need = [...root.records()].some(r => r.kind === "document" && r.requires?.includes(F.tableFeature));
  if (need !== !!root.header.requires?.includes(F.tableFeature)) {
  const baseHeader = need && root.header.formatVersion === "2.1" && !root.header.requires?.length ? {...root.header, formatVersion: "2.0"} : root.header;
  root = F.create(F.withTable(baseHeader, need), [...root.records()], readOptions("project", root.header.id)); } }
  addRefs(dependencies(root).filter(r => binaryKinds.has(r.kind)));
  return {manifestPath: conv.manifestPath, files: [{path: conv.manifestPath, bytes: F.serialize(root)}, ...files],
  refs: [...refs.values()].sort((a, b) => F.compare(a.sha256, b.sha256) || F.compare(a.mediaType, b.mediaType)),
  payloads: heldBytes({payloads: conv.assets, models: conv.models}), owners}; }
  function designManifest(file) { const remove = [...file.records()].filter(row => row.kind === "release" || row.kind === "importIndex" ||
  row.kind === "projectSetting" && typeof row.key === "string" && row.key.startsWith(REVISION_KEY)).map(row => row.id); return remove.length ? F.edit(file, {remove}) : file; }
  function withRevisionRecord(file, record) { const row = [...file.records()].find(r => r.kind === "projectSetting" && r.key === "revision");
  const value = V.encode(record, "revision"); if (row) return JSON.stringify(row.value) === JSON.stringify(value) ? file : F.edit(file, {put: [{...row, value}]});
  const ids = new Set([file.header.id, ...[...file.records()].map(r => r.id)]), allocate = idPool([...ids]);
  return F.edit(file, {put: [{kind: "projectSetting", id: allocate(revisionSettingId(file.header.id)), key: "revision", value}]}); }
  function projectOfFiles(files, manifestPath, {upgrades = G.WaffleFormat2Upgrades?.current, onMember} = {}) {
  const get = path => files.get(path) ?? fail("The revision's file " + path + " is missing."); const root = parse(get(manifestPath), {kind: "project"});
  if (root.readOnly) fail("This revision was saved by a newer Waffle and is read-only here."); const read = manifest(root), project = read.project, blocks = [];
  const raise = (file, kind, id) => { if (file.readOnly || file.retainsSyntax || !upgrades?.pending(file.header.formatVersion)) return file;
  const {header, records} = upgrades.project(file.header, file.records()); return F.create(header, records, readOptions(kind, id)); }; for (const ref of read.members) {
  if (Object.hasOwn(F.documentSuffix, ref.kind)) { const file = parse(get(ref.path), {kind: ref.kind, id: ref.id}); F.checkMemberVersion(root, file); onMember?.(ref, file);
  project.documents.push(document(raise(file, ref.kind, ref.id), {name: ref.name, nativeAssets: true}));
  } else if (ref.kind === "library") project.library.push(library(parse(get(ref.path), {kind: "library", id: ref.id})));
  else if (ref.kind === "block") blocks.push(block(parse(get(ref.path), {kind: "block", id: ref.id}))); }
  if (blocks.length) project.layoutBlocks = blocks; return project; }
  function utf8Length(s) { let n = s.length;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c >= 0x80) n += c < 0x800 || c >= 0xd800 && c <= 0xdfff ? 1 : 2; }
  return n; }
  function revisionPack(chunks) { const rows = [...chunks].sort((a, b) => F.compare(a[0], b[0])); let text = ""; for (const [i, [hash, chunk]] of rows.entries()) {
  const line = hash + " " + chunk; if (!PACK_LINE.test(line) || i && rows[i - 1][0] === hash) fail("Invalid revision chunk."); text += line + "\n"; }
  return new TextEncoder().encode(text); }
  const PACK_READ = 32 * 1048576;
  function packInflate(stored) { packCodec(); const damaged = () => fail("A revision chunk pack is damaged.");
  if (stored.length < 18 || stored[0] !== 0x1f || stored[1] !== 0x8b || stored[2] !== 8 || stored[3] & 0xe0) damaged(); let at = 10; const flags = stored[3];
  if (flags & 4) at += 2 + (stored[at] | stored[at + 1] << 8); for (const bit of [8, 16]) if (flags & bit) { while (at < stored.length && stored[at]) at++; at++; }
  if (flags & 2) at += 2; if (at > stored.length - 8) damaged();
  const trailer = new DataView(stored.buffer, stored.byteOffset + stored.length - 8, 8), n = trailer.getUint32(4, true); if (n > (stored.length - at) * 1032) damaged();
  if (n > PACK_READ) fail("A revision chunk pack is larger than this Waffle reads."); const Z = G.WaffleZip;
  if (!Z?.inflate || !Z?.crc32) fail("Load the chunk pack codec."); let raw;
  try { raw = Z.inflate(stored.subarray(at, -8), n, n, true); } catch { /* silent: probe (the stream is the answer) */ damaged(); }
  if (raw.length !== n || Z.crc32(raw) !== trailer.getUint32(0, true)) damaged(); return raw; }
  function revisionPackChunks(input, ref) { const bytes = byteView(input);
  if (ref && (revisionPackRef(ref).byteLength !== bytes.length || F.sha256(bytes) !== ref.sha256)) fail("A revision chunk pack does not match its reference.");
  const out = {}, text = new TextDecoder("utf-8", {fatal: true}).decode(packInflate(bytes)); if (text && !text.endsWith("\n")) fail("A revision chunk pack is truncated.");
  let previous = ""; for (const line of text ? text.slice(0, -1).split("\n") : []) { const m = PACK_LINE.exec(line);
  if (!m || m[1] <= previous) fail("A revision chunk pack is damaged."); out[previous = m[1]] = m[2]; }
  return out; }
  function stageRevisionPacks(state, chunks) { const out = [], rows = [...chunks].sort((a, b) => F.compare(a[0], b[0])); for (let i = 0; i < rows.length;) { let size = 0, j = i;
  while (j < rows.length && (j === i || size + rows[j][0].length + utf8Length(rows[j][1]) + 2 <= PACK_RAW)) size += rows[j][0].length + utf8Length(rows[j++][1]) + 2;
  const part = rows.slice(i, j); out.push({ref: attach(state, packCodec().encode(revisionPack(part)), MEDIA.revisionChunks), hashes: part.map(([h]) => h)}); i = j; }
  return out; }
  function revisionPacksOf(plan, fresh) { const keep = new Map(plan.keep.map(ref => [ref.sha256, ref])), out = {};
  for (const [id, use] of Object.entries(plan.entries)) out[id] = [...use.keep.map(sha => keep.get(sha)), ...(use.fresh ? fresh.map(pack => pack.ref) : [])]; return out; }

  function assignMissingIds(project) {
    const all = [...project.documents, ...project.library, ...project.documents.flatMap(d => d.items ?? [])], hasId = x => typeof x.id === "string" && x.id.length > 0;
    if (all.every(hasId)) return; const allocate = idPool(all.filter(hasId).map(x => x.id)); for (const x of all) if (!hasId(x)) x.id = allocate();
  }
  function claimProjectIds(project) {
    const claimed = new Set();
    for (const owner of [...project.documents, ...project.library]) {
      if (!owner.id || claimed.has(owner.id)) fail("Duplicate or missing owner ID."); claimed.add(owner.id);
      for (const item of owner.items ?? []) if (item.id) { if (claimed.has(item.id)) fail("Duplicate project object ID."); claimed.add(item.id); }
    }
    return claimed;
  }
  function assignRuleIds(project) {
    const templates = Array.isArray(project.ruleSets?.sets) ? project.ruleSets.sets : [], lists = [project.rules?.list, ...templates.map(s => s?.rules?.list)];
    if (!lists.some(Array.isArray)) return; const uuid = uuidAllocator(), current = new Map();
    for (const list of lists) if (Array.isArray(list)) for (const rule of list) {
      if (!object(rule) || uuid.isV7(rule.id)) continue; const earlier = rule.id; if (seededIds) seededIds.owner = "rules"; rule.id = newRecordId();
      if (list === project.rules?.list && typeof earlier === "string") (current.get(earlier) || current.set(earlier, []).get(earlier)).push(rule);
    }
    for (const doc of project.documents) if (Array.isArray(doc.drcWaivers)) for (const w of doc.drcWaivers) {
      const cands = current.get(w?.ruleId)?.filter(r => (!r.boards || r.boards.includes(doc.id)) && !r.exceptBoards?.includes(doc.id) && (!w.rule || w.rule === r.name));
      if (cands?.length === 1) w.ruleId = cands[0].id;
    }
  }
  function buildFiles(project, options, state, currentCopper = currentCertifiedPours(project)) {
    const allocate = idPool(claimProjectIds(project)), id = allocate(options.projectId || project.id);
    if (project.revisions?.length && id !== project.id) fail("Cannot save revision history without its original project ID. Restore the original project from a backup.");
    const manifestPath = options.manifestPath ? F.portablePath(options.manifestPath) : namePart(project.name, "Project") + ".waffle", pathFor = pathPool([manifestPath]);
    const files = [], references = [], docOrder = initialOrder(project.documents.length), libOrder = initialOrder(project.library.length);
    for (const [i, doc] of project.documents.entries()) {
      const suffix = F.documentSuffix[doc.kind]; if (!suffix || typeof suffix !== "string") fail("Unknown document kind.");
      const path = pathFor("", doc.name, suffix), name = pathStem(path, suffix); if (seededIds) seededIds.owner = doc.id;
      const file = createDocument(doc, {state, blobs: project.blobs, allocate});
      references.push({kind: "document", id: doc.id, docKind: doc.kind, name, path, order: docOrder[i], ...(file.header.requires?.includes(F.tableFeature) ? {requires: [F.tableFeature]} : {})});
      files.push({path, file});
    }
    for (const [i, def] of project.library.entries()) {
      const path = pathFor("libraries/", def.name, ".wlib"); if (seededIds) seededIds.owner = def.id;
      const file = createLibrary(def, {state, blobs: project.blobs, allocate});
      references.push({kind: "library", id: def.id, path, order: libOrder[i]});
      files.push({path, file});
    }
    const blocks = project.layoutBlocks || [], blockOrder = initialOrder(blocks.length);
    for (const [i, v] of blocks.entries()) { if (seededIds) seededIds.owner = v.id; const blockId = allocate(v.id), path = pathFor("libraries/", v.name, ".wblock");
      references.push({kind: "layoutBlock", id: blockId, path, order: blockOrder[i]}); files.push({path, file: createBlock(v, blockId, {state, blobs: project.blobs})}); }
    for (const ref of options.importIndexes || []) references.push({...ref, kind: "importIndex"});
    stageHeld(state, project.revisionAssets);
    let revisionPacks; if (project.revisions?.length) { const plan = revisionsModule().packPlan(project, []); revisionPacks = revisionPacksOf(plan, stageRevisionPacks(state, plan.chunks)); }
    if (seededIds) seededIds.owner = "manifest";
    const root = createManifest(project, {id, references, entryDocument: options.entryDocument, state, revisionPacks}); F.manifestMembers(root);
    const result = {manifest: root, manifestPath, files: [{path: manifestPath, file: root}, ...files]}; certifyCopper(currentCopper, result); return result;
  }
  function copperEngine() {
    if (!G.WaffleCopper.provider() && typeof importScripts === "function") {
      if (!G.WaffleTranslatorWorkerModules) importScripts("../../translator-worker-modules.js");
      importScripts(...G.WaffleTranslatorWorkerModules["polygon-pour"].filter(p => !(p === "kernel/trace/kernel-host.js" && G.WaffleKernelHost)).map(p => "../../" + p));
    }
    return G.WaffleCopper.provider() || fail("Load the copper geometry verifier before saving a filled polygon.");
  }
  const boardStamp = () => { if (!G.WafflePCBPours) copperEngine(); return G.WafflePCBPours; };
  const adoptSourceCopper = project => { if (project.documents.some(d => d.pcbDrawing?.sourceFill === true)) copperEngine().adoptSource(project); };
  function currentCertifiedPours(project, negation, adopted) {
    project.documents = project.documents.map(doc => G.WaffleCopper.asSaved(doc, project));
    const current = new Map(); current.stamps = new Set(); current.artwork = new Set(); current.verifyCustom = new Set();
    if (adopted?.size) for (const doc of project.documents) { const e = adopted.get(doc.id); if (!e) continue; if (e.stamp) current.stamps.add(doc.id); if (e.verifyCustom) current.verifyCustom.add(doc.id); if (e.ids.length || e.verifyCustom) current.set(doc.id, e.ids); }
    const certified = project.documents.filter(d => !adopted?.has(d.id) && G.WaffleCopper.certified(d)); if (!certified.length) return current;
    const defs = new Map(project.library.map(d => [d.id, d])), boards = certified.filter(d => d.pcbDrawing?.pourSignatures);
    for (const doc of certified.filter(d => d.sourcePourSignature)) { if (boardStamp().matchesSignature(doc, defs, project)) current.stamps.add(doc.id); if (boardStamp().heldArtwork(doc.pcbDrawing?.importedPourSignature, doc, defs, project)) current.artwork.add(doc.id); }
    const engine = boards.length ? copperEngine() : null; engine?.letterText(negation);
    for (const board of boards) {
      const verified = new Set(engine.inspect(board, defs, {project}).verified), owners = new Set(board.pcbDrawing.pours?.map(r => r.polygon));
      for (const item of board.items) if (item.sourcePour != null) owners.add(item.sourcePour);
      current.set(board.id, board.items.filter(p => p.kind === "polygon" && verified.has(p.id) && board.pcbDrawing.pourSignatures[p.id] && (p.copperBasis || owners.has(p.id))).map(p => p.id));
    }
    return current;
  }
  function computeBoardBases(board, defs, project, ids, checkCustom, engine) {
    const mirrorSignatures = new WeakMap(), sharedTable = {}, inputs = engine.signatures(board, defs, {project, mirrorSignatures, sharedTable});
    if (checkCustom && Object.values(inputs).includes(null)) {
      if (board.pcbDrawing) { board.pcbDrawing.sourceFill = true; if (Array.isArray(board.pcbDrawing.pours)) for (const r of board.pcbDrawing.pours) if (Array.isArray(r.links) && r.links.length) r.links = []; }
      return null;
    }
    if (!ids.length) return null;
    return engine.savedBases(board, inputs, ids, project.rules != null && board.rules == null ? engine.signatures(board, defs, {boardOnly: true, mirrorSignatures, sharedTable}) : null);
  }
  function runCertify(current, native, loadBoard, otherBoards, onBases, onStamp) {
    const needsEngine = [...current.values()].some(ids => ids.length) || !!current.verifyCustom?.size;
    if (!needsEngine && !current.stamps?.size && !current.artwork?.size) return;
    const engine = needsEngine ? copperEngine() : null, nativeDefs = new Map(native.library.map(d => [d.id, d])), boards = new Map();
    for (const id of new Set([...current.keys(), ...(current.stamps || []), ...(current.artwork || [])])) { const b = loadBoard(id); native.documents.push(b); boards.set(id, b); }
    if (engine && [...boards.values()].some(b => engine.showsFields(b, nativeDefs))) for (const b of otherBoards(boards)) native.documents.push(b);
    for (const [docId, ids] of current) {
      const checkCustom = !!current.verifyCustom?.has(docId); if (!ids.length && !checkCustom) continue;
      const board = boards.get(docId), bases = computeBoardBases(board, nativeDefs, native, ids, checkCustom, engine);
      onBases(docId, board, bases, boards);
    }
    for (const docId of new Set([...(current.stamps || []), ...(current.artwork || [])])) {
      const board = boards.get(docId);
      const stamp = current.stamps.has(docId) && boardStamp().signature(board, nativeDefs, native) || board.sourcePourSignature;
      const artwork = current.artwork.has(docId) && boardStamp().artworkSignature(board, nativeDefs, native) || board.pcbDrawing?.importedPourSignature;
      if (stamp !== board.sourcePourSignature || artwork !== board.pcbDrawing?.importedPourSignature) onStamp(docId, board, stamp, artwork);
    }
  }
  function certifyCopper(current, result) {
    if (![...current.values()].some(ids => ids.length) && !current.verifyCustom?.size && !current.stamps?.size && !current.artwork?.size) return;
    const {project: native, members} = manifest(result.manifest), names = new Map(members.map(m => [m.id, m.name])), files = new Map(), read = (m, id) => document(m.file, {name: names.get(id)});
    for (const m of result.files) { const h = m.file.header; if (h.kind === "library") native.library.push(library(m.file)); if (h.kind === "schematic") native.documents.push(read(m, h.id)); else if (F.documentSuffix[h.kind]) files.set(h.id, m); }
    runCertify(current, native, id => read(files.get(id), id), boards => [...files].filter(([id]) => !boards.has(id)).map(([id, m]) => read(m, id)),
      (docId, board, bases) => {
        const member = files.get(docId), put = [];
        if (!bases) {
          if (board.pcbDrawing?.sourceFill === true) {
            const settings = [...member.file.records()].find(r => r.kind === "documentSettings");
            if (settings) { const v = V.decode(settings.value); (v.pcbDrawing ||= {}).sourceFill = true; put.push({...settings, value: V.encode(v)}); }
            for (const row of member.file.records()) if (row.kind === "copperRegion" && Array.isArray(row.value?.links) && row.value.links.length) put.push({...row, value: {...row.value, links: []}});
            if (put.length) member.file = F.edit(member.file, {put});
          }
          return;
        }
        for (const [id, basis] of bases) { const row = member.file.get(id); if (row?.kind === "polygon") put.push({...row, copperBasis: basis}); }
        if (put.length) member.file = F.edit(member.file, {put});
      },
      (docId, board, stamp, artwork) => {
        const member = files.get(docId), settings = [...member.file.records()].find(r => r.kind === "documentSettings"); if (!settings) return;
        const put = v => { v.sourcePourSignature = stamp; if (artwork) v.pcbDrawing.importedPourSignature = artwork; return v; };
        put(board); member.file = F.edit(member.file, {put: [{...settings, value: V.encode(put(V.decode(settings.value)))}]});
      });
  }
  const isComposite = v => v !== null && typeof v === "object";
  function asRead(live, read) {
    const lc = isComposite(live), rc = isComposite(read);
    if (!lc || !rc) return !lc && !rc && typeof live === typeof read ? read : live;
    if (Array.isArray(live) || Array.isArray(read)) {
      if (!Array.isArray(live) || !Array.isArray(read)) return live;
      const n = live.length;
      if (n === read.length) { let nums = true; for (let i = 0; i < n; i++) if (typeof live[i] !== "number" || typeof read[i] !== "number") { nums = false; break; } if (nums) return read; }
      const out = new Array(n); for (let i = 0; i < n; i++) out[i] = asRead(live[i], read[i]); return out;
    }
    const out = {}, rKeys = Object.keys(read), lKeys = Object.keys(live);
    for (let i = 0; i < rKeys.length; i++) { const k = rKeys[i]; if (Object.hasOwn(live, k)) out[k] = asRead(live[k], read[k]); else if (fileFields.has(k)) out[k] = read[k]; }
    for (let i = 0; i < lKeys.length; i++) { const k = lKeys[i]; if (!Object.hasOwn(out, k)) out[k] = live[k]; }
    return out;
  }
  const stripPourSignatures = doc => doc.pcbDrawing?.pourSignatures || doc.pcbDrawing?.pourBoardSignatures ? {...doc, pcbDrawing: stripPourCache(doc.pcbDrawing)} : doc;
  const cowSet = (cur, orig, k, v) => cur === orig ? {...orig, [k]: v} : (cur[k] = v, cur);
  const cowMap = (list, fn, orig = list) => { let out = list; for (let i = 0; i < list.length; i++) { const v = fn(list[i], i); if (!Object.is(v, list[i])) { if (out === orig) out = list.slice(); out[i] = v; } } return out; };
  function quantizeMasked(src, shallow, run) {
    const keys = Object.keys(shallow), input = keys.length ? {...src, ...shallow} : src, q = run(input);
    if (q === input && input !== src) return src;
    if (q !== src) for (const k of keys) if (q[k] === shallow[k]) q[k] = src[k];
    return q;
  }
  function syncRegionShape(q, before) {
    if (!before?.regionShape || q.points === before.points && q.regionShape?.cutouts === before.regionShape?.cutouts) return q;
    const rs = refreshShapeSig(before.regionShape, q.regionShape, before.points, q.points, false);
    return rs !== q.regionShape ? cowSet(q, before, "regionShape", rs) : q;
  }
  function clearSourceFillLinks(doc, orig) {
    if (doc.pcbDrawing?.sourceFill !== true || !Array.isArray(doc.pcbDrawing.pours)) return doc;
    const pours = cowMap(doc.pcbDrawing.pours, r => Array.isArray(r?.links) && r.links.length ? {...r, links: []} : r);
    return pours === doc.pcbDrawing.pours ? doc : cowSet(doc, orig, "pcbDrawing", cowSet(doc.pcbDrawing, orig.pcbDrawing, "pours", pours));
  }
  function stripUndefined(v) {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return cowMap(v, stripUndefined);
    let out = v;
    for (const k of Object.keys(v)) {
      const val = v[k];
      if (val === undefined) { if (out === v) out = {...v}; delete out[k]; continue; }
      const q = stripUndefined(val); if (out === v && q !== val) out = {...v}; if (out !== v) out[k] = q;
    }
    return out;
  }
  function quantizeAttribution(src, repair, nested = false) {
    if (!object(src)) return src;
    let out = src;
    for (const k of ATTRIBUTION_TEXT) if (typeof src[k] === "string") { const r = repair(src[k]); if (r !== src[k]) out = cowSet(out, src, k, r); }
    for (const k of ATTRIBUTION_URLS) if (typeof src[k] === "string" && ATTRIBUTION_URL.test(src[k])) { const r = repair(src[k]); if (r !== src[k]) out = cowSet(out, src, k, r); }
    if (nested && object(src.attribution)) { const r = quantizeAttribution(src.attribution, repair, false); if (r !== src.attribution) out = cowSet(out, src, "attribution", r); }
    return out;
  }
  function quantizeModelFile(q, src, opts, path, report) {
    if (typeof src.file === "string") { const f = opts.repair(modelFile(src.file)); return f !== q.file ? cowSet(q, src, "file", f) : q; }
    if (src.file === undefined) return q;
    path.push("file"); const f = V.quantize(src.file, "file", path, report, opts.coerce); path.pop();
    return Object.is(f, q.file) ? q : cowSet(q, src, "file", f);
  }
  const quantizeModelLink = (v, opts, path) => !object(v) ? v : (v.model && modelRef(v.model), quantizeModelFile(V.quantize(v, "", path, undefined, opts.modelLink), v, opts, path));
  function quantizeMemberList(list, keys, kind, terminalIdentity, owner, allocate, state, opts, path) {
    const dupes = new Map();
    return cowMap(list, item => {
      let id;
      if (terminalIdentity) { id = allocate((!item.nativeIdOwner || item.nativeIdOwner === owner) && typeof item.nativeId === "string" && item.nativeId ? item.nativeId : undefined); F.recordIdentity({kind, id}); }
      if (kind === "modelAlias" && item.model) modelRef(item.model);
      const authored = typeof item.id === "string" && item.id ? item.id : null, exact = !authored ? [] : null;
      const report = authored ? residual(state, owner, authored, kind) : (p, quantity, unit, native, number, physical) => exact.push({path: p, quantity, unit, native, number, physical});
      let q = V.quantize(item, "", path, report, kind === "modelAlias" ? opts.modelLink : terminalIdentity ? opts.terminal : opts.coerce);
      if (kind === "modelAlias") q = quantizeModelFile(q, item, opts, path, report);
      if (exact?.length) {
        const src = kind === "modelAlias" ? fields(item, MODEL_OMIT) : terminalIdentity ? fields(item, terminalProjection) : item;
        if (kind === "modelAlias") { if (item.model) src.model = modelRef(item.model); if (typeof src.file === "string") src.file = modelFile(src.file); }
        let geom = V.encode(clone(src));
        if (kind === "copperRegion" && item.source === "altium" && item.polygon != null) { const {links, ...rest} = geom; void links; geom = rest; }
        geom = Layers.withLayers(geom, k => k === "Mechanical" ? Layers.name(k) : k);
        const digest = exactAddress(geom, exact), occ = dupes.get(digest) ?? 0; dupes.set(digest, occ + 1);
        const emit = residual(state, owner, owner, kind), at = U.pointer([...keys, digest, occ]);
        for (const {path: ep, quantity, unit, native, number, physical} of exact) emit(at + U.pointer(ep), quantity, unit, native, number, physical);
      }
      q = syncRegionShape(q, item);
      if (terminalIdentity && (q.nativeId !== id || q.nativeIdOwner !== owner)) { q = cowSet(q, item, "nativeId", id); q.nativeIdOwner = owner; }
      return q;
    });
  }
  function restoreSubLists(qObj, srcObj, results) {
    for (const {keys, qList, origList} of results) {
      if (keys.length === 1) { if (qObj[keys[0]] !== qList) qObj = cowSet(qObj, srcObj, keys[0], qList); }
      else { const k0 = keys[0], curP = qObj[k0]; if (curP === srcObj[k0] && qList === origList) continue;
        const nextP = cowSet(curP, srcObj[k0], keys[1], qList); if (nextP !== qObj[k0]) qObj = cowSet(qObj, srcObj, k0, nextP); }
    }
    return qObj;
  }
  function syncSpellings(qObj, origObj, fileSpellings) {
    if (Object.hasOwn(origObj, "layerSpellings")) {
      const merged = fileSpellings ? asRead(origObj.layerSpellings, fileSpellings) : origObj.layerSpellings;
      return merged !== qObj.layerSpellings ? cowSet(qObj, origObj, "layerSpellings", merged) : qObj;
    }
    if (!Object.hasOwn(qObj, "layerSpellings")) return qObj;
    const out = qObj === origObj ? {...origObj} : qObj; delete out.layerSpellings; return out;
  }
  function quantizeDocument(doc, name, allocate, state, blobs, opts) {
    if (!Object.hasOwn(F.documentSuffix, doc.kind) || typeof doc.id !== "string" || !doc.id || !Array.isArray(doc.items)) fail("Invalid editor document.");
    if (doc.rules != null) fail("Board rules belong to the project rule book. Re-import this design.");
    F.recordIdentity({kind: doc.kind, id: doc.id});
    const flag = {sawUndefined: false, needsNativeCertify: false}; opts.setFlag(flag);
    if (doc.items.some(tableItem)) {
      const file = createDocument(doc, {state, blobs, allocate}), back = document(file, {name, nativeAssets: true}), live = doc.items.slice(), backItems = back.items;
      let itemsMap = null; back.items = null;
      for (let i = 0; i < live.length; i++) {
        const item = live[i]; let backItem = !itemsMap && backItems[i]?.id === item.id ? backItems[i] : undefined;
        if (backItem === undefined) { if (!itemsMap) { itemsMap = new Map(); for (let j = i; j < backItems.length; j++) if (backItems[j]) itemsMap.set(backItems[j].id, backItems[j]); } backItem = itemsMap.get(item.id); itemsMap.delete(item.id); }
        else backItems[i] = null;
        live[i] = asRead(item, backItem);
      }
      const q = asRead({...doc, items: null}, back); q.items = live;
      return {doc: clearSourceFillLinks(stripPourSignatures(q), doc), hasTable: true, unverified: new Set(G.WaffleCopper.unverified(doc.pcbDrawing)), fileSpellings: back.layerSpellings, sawUndefined: true, needsNativeCertify: false};
    }
    const board = doc.kind === "pcb", srcDoc = doc.layerSpellings ? Layers.settingsAsWritten(doc) : doc, subResults = [], shallow = {}, path = [];
    for (const {keys, kind} of subdocuments) {
      const parent = parentAt(srcDoc, keys), field = keys.at(-1);
      if (!Array.isArray(parent?.[field]) || !parent[field].length) continue;
      subResults.push({keys, qList: quantizeMemberList(parent[field], keys, kind, false, doc.id, allocate, state, opts, path), origList: parent[field]});
      if (keys.length === 1) shallow[field] = []; else shallow[keys[0]] = {...(shallow[keys[0]] || srcDoc[keys[0]]), [field]: []};
    }
    const hadCache = hasPourCache(srcDoc.pcbDrawing), liveCache = hasLivePourCache(srcDoc.pcbDrawing);
    if (hadCache) shallow.pcbDrawing = stripPourCache(shallow.pcbDrawing || srcDoc.pcbDrawing);
    let qDoc = quantizeMasked(srcDoc, shallow, s => V.quantize(s, "", path, residual(state, doc.id, doc.id, "documentSettings"), doc.kind === "schematic" ? opts.schSettings : opts.docSettings));
    if (hadCache && !liveCache && qDoc.pcbDrawing && qDoc.pcbDrawing !== srcDoc.pcbDrawing) {
      for (const k of POUR_CACHE_KEYS) if (Object.hasOwn(srcDoc.pcbDrawing, k)) qDoc.pcbDrawing[k] = srcDoc.pcbDrawing[k];
    }
    if (srcDoc.boardShape && (qDoc.outline !== srcDoc.outline || qDoc.boardShape?.cutouts !== srcDoc.boardShape?.cutouts)) {
      const bs = refreshShapeSig(srcDoc.boardShape, qDoc.boardShape, srcDoc.outline, qDoc.outline, false); if (bs !== qDoc.boardShape) qDoc = cowSet(qDoc, srcDoc, "boardShape", bs);
    }
    if (doc.kind === "schematic" && object(srcDoc.sheet)) {
      const sSrc = srcDoc.sheet.infinite === false ? fields(srcDoc.sheet, wordSet("infinite")) : srcDoc.sheet;
      const qSheet = Object.keys(sSrc).length ? V.quantize(sSrc, "", path, undefined, opts.strict) : sSrc;
      const finalSheet = qSheet === sSrc ? srcDoc.sheet : (srcDoc.sheet.infinite === false ? {...qSheet, infinite: false} : qSheet);
      if (finalSheet !== qDoc.sheet) qDoc = cowSet(qDoc, srcDoc, "sheet", finalSheet);
    }
    qDoc = stripPourSignatures(restoreSubLists(qDoc, srcDoc, subResults));
    if (typeof doc.name === "string" && qDoc.name !== name) qDoc = cowSet(qDoc, srcDoc, "name", name);
    const unverified = new Set(G.WaffleCopper.unverified(doc.pcbDrawing)), spellings = {};
    const qItems = cowMap(doc.items, orig => {
      if (!orig || typeof orig.id !== "string" || !orig.id || !ITEM_KINDS.has(orig.kind)) fail("Invalid editor item identity.");
      F.recordIdentity({kind: orig.kind, id: orig.id});
      const item = doc.layerSpellings ? Layers.itemAsWritten(doc, orig) : orig, hasPoint = !SPECIAL_ITEM_KINDS.has(item.kind) && Number.isFinite(item.x) && Number.isFinite(item.y);
      if (SPECIAL_ITEM_KINDS.has(item.kind) || (item.kind === "part" && hasModelPayload(item.model3d)) || (item.kind === "polygon" && unverified.has(item.id)) || Object.hasOwn(item, "at")) {
        flag.sawUndefined = true; if (SPECIAL_ITEM_KINDS.has(item.kind) || Object.hasOwn(item, "at")) flag.needsNativeCertify = true;
        const row = itemRecord(item, doc.id, undefined, state, undefined, blobs); if (row.kind === "polygon" && unverified.has(row.id)) delete row.copperBasis;
        const proj = itemProjection(F.written(row), {nativeAssets: true}); return asRead(orig, board ? Layers.read(proj, orig.id, spellings) : proj);
      }
      const onResidual = residual(state, doc.id, item.id, item.kind);
      let q = syncRegionShape(V.quantize(item, "", path, onResidual, hasPoint ? opts.placed : opts.item), item);
      if (hasPoint) {
        const qx = V.quantizePointLength(item.x, 0, onResidual), qy = V.quantizePointLength(item.y, 1, onResidual);
        if (!Object.is(qx, q.x) || !Object.is(qy, q.y)) { q = cowSet(q, item, "x", qx); q.y = qy; }
      }
      return board ? Layers.read(q, orig.id, spellings) : q;
    });
    let fileSpellings;
    if (board) {
      const probe = {...qDoc}; delete probe.layerSpellings; Layers.readSettings(probe); Layers.keep(probe, spellings);
      for (const f of Layers.SETTINGS) if (probe[f] !== qDoc[f]) qDoc = cowSet(qDoc, doc, f, probe[f]);
      qDoc = syncSpellings(qDoc, doc, fileSpellings = probe.layerSpellings);
    }
    if (qItems !== qDoc.items) qDoc = cowSet(qDoc, doc, "items", qItems);
    return {doc: clearSourceFillLinks(qDoc, doc), hasTable: false, unverified, fileSpellings, sawUndefined: flag.sawUndefined, needsNativeCertify: flag.needsNativeCertify};
  }
  function quantizeFootprints(list, opts, path) {
    return cowMap(list, (fp, i) => {
      path.push("footprints", i); let qfp;
      if (!object(fp)) qfp = V.quantize(fp, "", path, undefined, opts.coerce, true, false, false, 0, 1, false);
      else {
        const fpShallow = {}; if (fp.model3d) fpShallow.model3d = undefined; if (Array.isArray(fp.bodyModels)) fpShallow.bodyModels = undefined;
        qfp = quantizeMasked(fp, fpShallow, s => V.quantize(s, "", path, undefined, opts.coerce, true, false, false, 0, 1, false));
        if (fp.model3d) { const m = quantizeModelLink(fp.model3d, opts, path); if (m !== qfp.model3d) qfp = cowSet(qfp, fp, "model3d", m); }
        if (Array.isArray(fp.bodyModels)) { const bms = cowMap(fp.bodyModels, bm => quantizeModelLink(bm, opts, path)); if (bms !== qfp.bodyModels) qfp = cowSet(qfp, fp, "bodyModels", bms); }
        if (Array.isArray(fp.shapes) && Array.isArray(qfp.shapes)) { const shapes = cowMap(qfp.shapes, (as, j) => syncRegionShape(as, fp.shapes[j]), fp.shapes); if (shapes !== qfp.shapes) qfp = cowSet(qfp, fp, "shapes", shapes); }
      }
      path.length -= 2; return qfp;
    });
  }
  function readQuantizedDefLayers(qDef, origDef) {
    const sp = {}, readFp = (fp, origFp, at) => {
      if (!fp || typeof fp !== "object") return fp;
      let out = fp;
      for (const f of ["pads", "shapes", "bodies3d"]) {
        if (!Array.isArray(out[f])) continue;
        const nextList = cowMap(out[f], (row, i) => row && typeof row === "object" ? Layers.read(row, at + "/" + f + "/" + i, sp) : row, origFp?.[f]);
        if (nextList !== out[f]) out = cowSet(out, origFp, f, nextList);
      }
      return out;
    };
    if (qDef.footprint) { const fp = readFp(qDef.footprint, origDef.footprint, "footprint"); if (fp !== qDef.footprint) qDef = cowSet(qDef, origDef, "footprint", fp); }
    if (Array.isArray(qDef.footprints)) { const fps = cowMap(qDef.footprints, (fp, i) => readFp(fp, origDef.footprints?.[i], "footprints/" + i), origDef.footprints); if (fps !== qDef.footprints) qDef = cowSet(qDef, origDef, "footprints", fps); }
    const host = {}; Layers.keep(host, sp); return {def: syncSpellings(qDef, origDef, host.layerSpellings), fileSpellings: host.layerSpellings};
  }
  function quantizeLibrary(def, allocate, state, blobs, opts) {
    const id = def.id; if (typeof id !== "string" || !id) fail("The component definition needs an ID.");
    F.recordIdentity({kind: "library", id});
    const qName = V.quantizeRaw(def.name, opts.repair, false, 0, "name", F.hasSurrogate), flag = {sawUndefined: false, needsNativeCertify: false}; opts.setFlag(flag);
    const srcDef = def.layerSpellings ? Layers.definitionAsWritten(def) : def, memResults = [], shallow = {}, path = [];
    for (const {keys, kind, terminalIdentity} of libraryMembers) {
      const parent = parentAt(srcDef, keys), field = keys.at(-1); if (!Array.isArray(parent?.[field]) || !parent[field].length) continue;
      memResults.push({keys, qList: quantizeMemberList(parent[field], keys, kind, terminalIdentity, id, allocate, state, opts, path), origList: parent[field]});
      shallow[keys[0]] = {...(shallow[keys[0]] || srcDef[keys[0]]), [field]: []};
    }
    if (srcDef.model3d) shallow.model3d = undefined; if (srcDef.footprint?.model3d) shallow.footprint = {...(shallow.footprint || srcDef.footprint), model3d: undefined}; if (Array.isArray(srcDef.footprints)) shallow.footprints = undefined;
    let qDef = quantizeMasked(srcDef, shallow, s => V.quantize(s, "", path, undefined, opts.libSettings));
    if (qName !== qDef.name) qDef = cowSet(qDef, srcDef, "name", qName);
    if (object(def.source)) { const s = quantizeAttribution(def.source, opts.repair, true); if (s !== qDef.source) qDef = cowSet(qDef, srcDef, "source", s); }
    if (object(def.attribution)) { const a = quantizeAttribution(def.attribution, opts.repair, false); if (a !== qDef.attribution) qDef = cowSet(qDef, srcDef, "attribution", a); }
    if (srcDef.model3d) { const m = quantizeModelLink(srcDef.model3d, opts, path); if (m !== qDef.model3d) qDef = cowSet(qDef, srcDef, "model3d", m); }
    if (srcDef.footprint?.model3d) { const m = quantizeModelLink(srcDef.footprint.model3d, opts, path); if (m !== qDef.footprint.model3d) qDef = cowSet(qDef, srcDef, "footprint", cowSet(qDef.footprint, srcDef.footprint, "model3d", m)); }
    if (Array.isArray(srcDef.footprints)) { const fps = quantizeFootprints(srcDef.footprints, opts, path); if (fps !== qDef.footprints) qDef = cowSet(qDef, srcDef, "footprints", fps); }
    const res = readQuantizedDefLayers(restoreSubLists(qDef, srcDef, memResults), def);
    return {def: res.def, fileSpellings: res.fileSpellings, sawUndefined: flag.sawUndefined, needsNativeCertify: flag.needsNativeCertify};
  }
  const stripSourceItem = x => { let c = x; for (let j = 0; j < SOURCE_ITEM_LIST.length; j++) { const k = SOURCE_ITEM_LIST[j]; if (Object.hasOwn(x, k)) { if (c === x) c = {...x}; delete c[k]; } } return c; };
  function projectBoardForCertify(d, unv, fileSpellings, sawUndefined, checkCustom) {
    let items = cowMap(d.items, stripSourceItem), raw = fields(d, DOC_SETTINGS_SKIP);
    if (unv?.size) items = items.map(x => x.kind === "polygon" && unv.has(x.id) && x.copperBasis !== undefined ? fields(x, wordSet("copperBasis")) : x);
    if (items.some(x => validOrder(x.order))) { const ord = initialOrder(items.length), wrapped = items.map((x, i) => ({id: x.id, order: validOrder(x.order) ? x.order : ord[i], value: x})); wrapped.sort(ordered); items = wrapped.map(w => w.value); }
    if (sawUndefined) { raw = stripUndefined(raw); items = stripUndefined(items); }
    const out = {...documentDefaults(d.kind), ...raw, id: d.id, kind: d.kind, name: d.name, items};
    if (fileSpellings) out.layerSpellings = fileSpellings;
    if (checkCustom && out.pcbDrawing) { const dr = {...out.pcbDrawing}; if (Array.isArray(dr.pours)) dr.pours = dr.pours.map(r => Array.isArray(r?.links) && r.links.length ? {...r} : r); out.pcbDrawing = dr; }
    return out;
  }
  function quantizeCertify(current, native, docRes, libRes, origDocs, blobs) {
    if (![...current.values()].some(ids => ids.length) && !current.verifyCustom?.size && !current.stamps?.size && !current.artwork?.size) return;
    const docIdx = new Map(docRes.map((r, i) => [r.doc.id, i])), silent = fn => { const r0 = F.textRepairs(); try { return fn({payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: false}); } finally { F.commitTextRepairs(r0 - F.textRepairs()); } };
    native.library = libRes.map(r => {
      if (r.needsNativeCertify) return silent(st => library(createLibrary(r.fileSpellings ? {...r.def, layerSpellings: r.fileSpellings} : r.def, {state: st, blobs})));
      let d = r.sawUndefined ? stripUndefined(r.def) : r.def;
      if (d.layerSpellings !== r.fileSpellings) { d = {...d}; if (r.fileSpellings) d.layerSpellings = r.fileSpellings; else delete d.layerSpellings; }
      return d;
    });
    const viewOf = (idx, checkCustom = false) => { const r = docRes[idx]; return r.needsNativeCertify ? silent(st => document(createDocument(origDocs[idx], {state: st, blobs}), {name: r.doc.name})) : projectBoardForCertify(r.doc, r.unverified, r.fileSpellings, r.sawUndefined, checkCustom); };
    for (let i = 0; i < docRes.length; i++) if (docRes[i].doc.kind === "schematic") native.documents.push(docRes[i].needsNativeCertify ? viewOf(i) : docRes[i].doc);
    runCertify(current, native, id => viewOf(docIdx.get(id), !!current.verifyCustom?.has(id)),
      boards => docRes.filter(r => r.doc.kind !== "schematic" && !boards.has(r.doc.id)).map(r => viewOf(docIdx.get(r.doc.id))),
      (docId, board, bases, boards) => {
        const idx = docIdx.get(docId);
        if (!bases) { if (board.pcbDrawing?.sourceFill === true && docRes[idx].doc.pcbDrawing) docRes[idx].doc = clearSourceFillLinks(cowSet(docRes[idx].doc, origDocs[idx], "pcbDrawing", {...docRes[idx].doc.pcbDrawing, sourceFill: true}), origDocs[idx]); return; }
        if (!bases.size) return;
        const items = docRes[idx].doc.items === origDocs[idx].items ? docRes[idx].doc.items.slice() : docRes[idx].doc.items;
        for (let j = 0; j < items.length; j++) { const x = items[j], basis = x.kind === "polygon" ? bases.get(x.id) : undefined; if (basis) items[j] = cowSet(x, origDocs[idx].items[j], "copperBasis", basis); }
        docRes[idx].doc = cowSet(docRes[idx].doc, origDocs[idx], "items", items);
        boards.set(docId, {...board, items: board.items.map(x => { const b = x.kind === "polygon" ? bases.get(x.id) : undefined; return b ? {...x, copperBasis: b} : x; })});
      },
      (docId, board, stamp, artwork) => {
        const idx = docIdx.get(docId), orig = origDocs[idx]; let d = docRes[idx].doc;
        if (Object.hasOwn(orig, "sourcePourSignature") && d.sourcePourSignature !== stamp) d = cowSet(d, orig, "sourcePourSignature", stamp);
        if (artwork && d.pcbDrawing && Object.hasOwn(orig.pcbDrawing || {}, "importedPourSignature") && d.pcbDrawing.importedPourSignature !== artwork) d = cowSet(d, orig, "pcbDrawing", cowSet(d.pcbDrawing, orig.pcbDrawing, "importedPourSignature", artwork));
        docRes[idx].doc = d;
      });
  }
  function quantize(project, grid, adopted) {
    assignMissingIds(project);
    const repairsBefore = F.textRepairs(), counter = {n: 0}, repair = v => F.repairText(v, counter), hasSurr = F.hasSurrogate, mk = (coerce, skip) => ({repair, coerce, skip, hasSurr, flag: null});
    const opts = {repair, item: mk(false, itemEnvelope), placed: mk(false, placedEnvelope), strict: mk(false, null), coerce: mk(true, null),
      terminal: mk(true, terminalProjection), modelLink: mk(true, MODEL_LINK_SKIP), docSettings: mk(true, DOC_SETTINGS_SKIP), schSettings: mk(true, SCH_SETTINGS_SKIP), libSettings: mk(true, DIRECT_LIB_OMIT),
      setFlag(f) { for (const k of ["item", "placed", "strict", "coerce", "terminal", "modelLink", "docSettings", "schSettings", "libSettings"]) this[k].flag = f; }};
    try {
      const currentCopper = currentCertifiedPours(project, undefined, adopted); assignRuleIds(project);
      const state = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: true, valuesOnly: true, exact: U.exactWriter(grid)};
      const allocate = idPool(claimProjectIds(project)), id = allocate(project.id);
      if (project.revisions?.length && id !== project.id) fail("Cannot save revision history without its original project ID. Restore the original project from a backup.");
      const manifestPath = namePart(project.name, "Project") + ".waffle", pathFor = pathPool([manifestPath]);
      const references = [], docOrder = initialOrder(project.documents.length), libOrder = initialOrder(project.library.length), origDocs = project.documents, docRes = new Array(origDocs.length);
      for (let i = 0; i < origDocs.length; i++) { const doc = origDocs[i], suffix = F.documentSuffix[doc.kind]; if (!suffix || typeof suffix !== "string") fail("Unknown document kind.");
        const path = pathFor("", doc.name, suffix), name = pathStem(path, suffix), res = docRes[i] = quantizeDocument(doc, name, allocate, state, project.blobs, opts);
        references.push({kind: "document", id: doc.id, docKind: doc.kind, name, path, order: docOrder[i], ...(res.hasTable ? {requires: [F.tableFeature]} : {})}); }
      const origLibs = project.library, libRes = new Array(origLibs.length);
      for (let i = 0; i < origLibs.length; i++) { const def = origLibs[i], path = pathFor("libraries/", def.name, ".wlib");
        libRes[i] = quantizeLibrary(def, allocate, state, project.blobs, opts); references.push({kind: "library", id: def.id, path, order: libOrder[i]}); }
      const blocks = project.layoutBlocks || [], blockOrder = initialOrder(blocks.length);
      for (let i = 0; i < blocks.length; i++) { const v = blocks[i], blockId = allocate(v.id), path = pathFor("libraries/", v.name, ".wblock");
        references.push({kind: "layoutBlock", id: blockId, path, order: blockOrder[i]}); createBlock(v, blockId, {state, blobs: project.blobs}); }
      stageHeld(state, project.revisionAssets);
      const revisionPacks = project.revisions?.length ? (() => { const plan = revisionsModule().packPlan(project, []); return revisionPacksOf(plan, stageRevisionPacks(state, plan.chunks)); })() : undefined;
      const root = createManifest(project, {id, references, state, revisionPacks}); F.manifestMembers(root);
      const read = manifest(root).project;
      quantizeCertify(currentCopper, {...read, documents: [], library: []}, docRes, libRes, origDocs, project.blobs);
      F.commitTextRepairs(counter.n); project.documents = docRes.map(r => r.doc); project.library = libRes.map(r => r.def);
      for (const k of Object.keys(read)) if (k !== "documents" && k !== "library" && Object.hasOwn(project, k)) project[k] = asRead(project[k], read[k]);
      return state.exact.text();
    } catch (e) { F.commitTextRepairs(repairsBefore - F.textRepairs()); throw e; }
  }
  const writeProject = (project, options, state) => { const c = currentCertifiedPours(project, options.negation, options.adopted); assignRuleIds(project); return buildFiles(project, options, state, c); };
  function fromEditor(input, options = {}) {
    const translated = input?.format === "atrium" ? null : input?.model;
    let provenance = input?.provenance ?? options.provenance, project = options.owned ? translated ?? input : clone(translated ?? input);
    if (project?.format !== "atrium" || project.version !== 1 || !Array.isArray(project.documents) || !Array.isArray(project.library)) fail("Expected a Waffle editor model.");
    assignMissingIds(project); adoptSourceCopper(project);
    const credits = new Map(project.library.map(d => [d.id, librarySource(d.source)])), provSvc = !translated ? Host.get("translatorProvenance") : null;
    if (provSvc) { provenance = provenance ? clone(provenance) : {version: 1, notes: []}; project = provSvc.separate(project, provenance); }
    for (const item of provenance?.fields || []) if (item.type === "library" && !credits.get(item.id)) credits.set(item.id, librarySource(item.values?.source));
    for (const d of project.library) { const c = credits.get(d.id); if (c) d.source = c; }
    const state = {payloads: new Map(), models: new Map(), residuals: [], modelDiagnostics: [], trackResiduals: options.residuals !== false || !!options.exact, fingerprintResiduals: options.residuals !== "unfingerprinted", exact: options.exact || null, owned: options.owned};
    const result = writeProject(project, options, state);
    if (provenance?.precision) { const {precision, ...rest} = provenance; void precision; provenance = rest; }
    const encodeModel = options.encodeModel ?? G.WaffleFormat2Models?.encode;
    return {...result, assets: [...state.payloads.values()], models: [...state.models.values()].map(m => encodeModel ? {...m, bytes: encodeModel(m.raw)} : m),
      report: input?.report, provenance, residuals: state.residuals, modelDiagnostics: state.modelDiagnostics};
  }
  function projectVersion(manifestFile, members, convertedFiles) {
    const optional = convertedFiles && new Set(dependencies(manifestFile).filter(r => r.optional).map(r => r.path));
    if (optional?.size) for (const {file} of convertedFiles) if (file.header.kind !== "project") for (const r of dependencies(file)) optional.delete(r.path);
    return F.projectDigest(manifestFile, members.filter(m => !m.optional && !optional?.has(m.path)));
  }
  const detachImports = (project, ids) => { for (const id of ids) if (project.get(id)?.kind !== "importIndex") fail("Choose a retained import index."); return F.edit(project, {remove: ids}); };

  return Object.freeze({checkSavedView, savedViewLimit, checkSlide, slideLimit, optionalProjectField, manifestField, manifestChanges,
    parse, readOptions, createManifest, withIdMemo, createDocument, createLibrary, createBlock, manifest, releaseDescriptors, revisionPackChunks, stageRevisionPacks, revisionPacksOf, heldBytes, stageHeld, revisionFiles, projectOfFiles, designManifest, withRevisionRecord, restoreResidual,
    document, documentWithDependencies, library, block, documentDependencies, ownerDependencies, documentEdits, staleTable, libraryEdits, blockEdits, orderKeys, manifestEdits, sameManifest, sameNativeValue, dependencies, snapshot, fromEditor, projectVersion, quantize, detachImports,
    assetRef, assetPath, modelRef, modelPath, revisionAssetPaths, pathPool, pathStem, MEDIA});
})();
