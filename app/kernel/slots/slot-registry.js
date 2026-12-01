"use strict";
// Kernel Slot Registry & Broker: binds standard and third-party packages to catalogue slots,
// persists active slot selections, enforces headless shape/allowlist gates and binding runtime
// budgets without exemptions for standard packages, and tracks stability across independent packages.
globalThis.WaffleSlots = (() => {
  const G = globalThis;
  if (!G.WaffleSlotCatalogue && typeof require === "function") require("./slot-catalogue.js");
  const C = G.WaffleSlotCatalogue;
  const SELECTION_KEY = "waffle.slots.selection.v1";
  const MAX_HISTORY = 100;
  const PKG_ID_RE = /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/i;

  const isPlain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const nowMs = () => G.performance?.now?.() ?? Date.now();
  function utf8Bytes(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes += 1;
      else if (c < 0x800) bytes += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }
  const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
  const taBufferGet = Object.getOwnPropertyDescriptor(TypedArrayProto, "buffer")?.get;
  const taByteOffsetGet = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteOffset")?.get;
  const taByteLengthGet = Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")?.get;
  const taTagGet = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)?.get;
  const dvBufferGet = Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")?.get;
  const dvByteOffsetGet = Object.getOwnPropertyDescriptor(DataView.prototype, "byteOffset")?.get;
  const dvByteLengthGet = Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")?.get;
  const abByteLengthGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;
  const abDetachedGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
  const abResizableGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;
  const abSlice = ArrayBuffer.prototype.slice;
  const abTransfer = typeof (/** @type {any} */ (ArrayBuffer.prototype)).transfer === "function"
    ? (/** @type {any} */ (ArrayBuffer.prototype)).transfer : null;
  const sabByteLengthGet = typeof SharedArrayBuffer === "function"
    ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "byteLength")?.get : null;
  const mapEntries = Map.prototype.entries;
  const setValues = Set.prototype.values;
  const dateGetTime = Date.prototype.getTime;
  const regexpSourceGet = Object.getOwnPropertyDescriptor(RegExp.prototype, "source")?.get;
  const regexpFlagsGet = Object.getOwnPropertyDescriptor(RegExp.prototype, "flags")?.get;
  const VIEW_CTORS = Object.create(null);
  for (const name of [
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
    "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
    "Float16Array", "BigInt64Array", "BigUint64Array",
  ]) {
    if (typeof G[name] === "function") VIEW_CTORS[name] = G[name];
  }
  const nodeTypes = (() => {
    try {
      const p = /** @type {any} */ (G)["process"];
      if (p?.getBuiltinModule) return p.getBuiltinModule("node:util")?.types || null;
      if (p?.versions?.node && typeof require === "function") return /** @type {any} */ (require)("node:util")?.types || null;
      return null;
    } catch { return null; }
  })();

  const isIntrinsicArrayBuffer = b => nodeTypes ? nodeTypes.isArrayBuffer(b) : b instanceof ArrayBuffer;
  const isSharedArrayBuffer = b => nodeTypes ? nodeTypes.isSharedArrayBuffer(b) : (typeof SharedArrayBuffer === "function" && b instanceof SharedArrayBuffer);
  const isIntrinsicMap = v => nodeTypes ? nodeTypes.isMap(v) : v instanceof Map;
  const isIntrinsicSet = v => nodeTypes ? nodeTypes.isSet(v) : v instanceof Set;
  const isIntrinsicDate = v => nodeTypes ? nodeTypes.isDate(v) : v instanceof Date;
  const isIntrinsicRegExp = v => nodeTypes ? nodeTypes.isRegExp(v) : v instanceof RegExp;
  const setObjProp = (obj, k, val) => {
    if (k === "__proto__") Object.defineProperty(obj, k, {value: val, enumerable: true, writable: true, configurable: true});
    else obj[k] = val;
  };
  function inspectView(v) {
    if (!ArrayBuffer.isView(v)) return null;
    const tag = taTagGet ? taTagGet.call(v) : undefined;
    if (tag && VIEW_CTORS[tag]) {
      return {
        tag,
        Ctor: VIEW_CTORS[tag],
        buffer: taBufferGet.call(v),
        byteOffset: taByteOffsetGet.call(v),
        byteLength: taByteLengthGet.call(v),
        detached: false,
      };
    }
    const buffer = dvBufferGet.call(v);
    try {
      return {
        tag: null,
        Ctor: DataView,
        buffer,
        byteOffset: dvByteOffsetGet.call(v),
        byteLength: dvByteLengthGet.call(v),
        detached: false,
      };
    } catch {
      return {tag: null, Ctor: DataView, buffer, byteOffset: 0, byteLength: 0, detached: true};
    }
  }
  function isDetachedBuffer(buf, viewInfo) {
    if (!buf || viewInfo?.detached) return true;
    if (abDetachedGet) {
      if (abDetachedGet.call(buf) === true) return true;
    } else {
      try { abSlice.call(buf, 0, 0); } catch { return true; }
    }
    const bufLen = abByteLengthGet ? abByteLengthGet.call(buf) : buf.byteLength;
    if (viewInfo && viewInfo.byteOffset + viewInfo.byteLength > bufLen) return true;
    return false;
  }
  function cloneBinaryView(v, mode) {
    const info = inspectView(v);
    if (!info) {
      if (mode === "copy") return abSlice.call(v, 0);
      return abTransfer ? abTransfer.call(v) : abSlice.call(v, 0);
    }
    const buf = info.buffer;
    const bufLen = abByteLengthGet ? abByteLengthGet.call(buf) : buf.byteLength;
    const exact = info.byteOffset === 0 && info.byteLength === bufLen;
    if (mode === "transfer" && !exact) {
      throw slotError("slot_memory_unsafe", "Zero-copy transfer requires a full-buffer view without subarray slicing or offset.");
    }
    const nextBuf = mode === "copy" || !exact
      ? abSlice.call(buf, info.byteOffset, info.byteOffset + info.byteLength)
      : (abTransfer ? abTransfer.call(buf) : abSlice.call(buf, 0));
    return new info.Ctor(nextBuf);
  }
  function cloneValue(value) {
    if (value === undefined) return undefined;
    const memo = new Map();
    function walk(v) {
      if (v === null || typeof v !== "object") return v;
      if (isIntrinsicDate(v)) return new Date(dateGetTime.call(v));
      if (isIntrinsicRegExp(v)) return new RegExp(regexpSourceGet ? regexpSourceGet.call(v) : v.source, regexpFlagsGet ? regexpFlagsGet.call(v) : v.flags);
      if (isIntrinsicArrayBuffer(v) || ArrayBuffer.isView(v)) return cloneBinaryView(v, "copy");
      if (memo.has(v)) return memo.get(v);
      if (Array.isArray(v)) {
        const out = new Array(v.length);
        memo.set(v, out);
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          out[i] = item === undefined || typeof item === "function" || typeof item === "symbol" ? null : walk(item);
        }
        return out;
      }
      if (isIntrinsicMap(v)) {
        const out = new Map();
        memo.set(v, out);
        for (const [mk, mv] of mapEntries.call(v)) out.set(walk(mk), walk(mv));
        return out;
      }
      if (isIntrinsicSet(v)) {
        const out = new Set();
        memo.set(v, out);
        for (const sv of setValues.call(v)) out.add(walk(sv));
        return out;
      }
      const out = Object.getPrototypeOf(v) === null ? Object.create(null) : {};
      memo.set(v, out);
      const keys = Object.keys(v);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const prop = v[k];
        if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") continue;
        setObjProp(out, k, walk(prop));
      }
      return out;
    }
    return walk(value);
  }

  function slotError(code, message) {
    return Object.assign(Error(message), {code});
  }

  function storageOf() {
    try { return G.localStorage || null; } catch { return null; }
  }

  let safeModeEnabled = false;
  const selections = new Map();
  const registry = new Map(); // slotId -> Map<providerId, record>
  const telemetry = new Map(); // slotId -> {runs, packages:Set<string>, totalMs, lastMs, failures}
  const paintStreaks = new Map(); // slotId + "\0" + providerId -> consecutive over-budget frames
  const recoveryHistory = [];
  const listeners = new Set();

  function initialAllowlist() {
    const raw = G.WaffleStorageMigrate?.env?.("WAFFLE_MCP_SLOT_ALLOWLIST", "ATRIUM_MCP_SLOT_ALLOWLIST")
      ?? G.WAFFLE_MCP_SLOT_ALLOWLIST ?? G.ATRIUM_MCP_SLOT_ALLOWLIST
      ?? G.process?.env?.WAFFLE_MCP_SLOT_ALLOWLIST ?? G.process?.env?.ATRIUM_MCP_SLOT_ALLOWLIST;
    if (typeof raw === "string" && raw.trim()) {
      return raw.split(",").map(s => s.trim()).filter(Boolean);
    }
    return ["standard"];
  }

  const headless = {
    enabled: false,
    allowlist: initialAllowlist(),
  };

  function emitChange(detail) {
    for (const fn of [...listeners]) {
      try { fn(detail); } catch (err) { G.console?.error?.(err); }
    }
  }

  function loadSelections() {
    selections.clear();
    const s = storageOf();
    if (!s) return;
    try {
      const raw = JSON.parse(s.getItem(SELECTION_KEY) || "null");
      if (isPlain(raw)) {
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === "string" && v) selections.set(k, v);
        }
      }
    } catch {}
  }

  function saveSelections() {
    const s = storageOf();
    if (!s) return;
    const obj = Object.fromEntries(selections.entries());
    try {
      if (Object.keys(obj).length === 0) s.removeItem?.(SELECTION_KEY);
      else s.setItem(SELECTION_KEY, JSON.stringify(obj));
    } catch {}
  }

  loadSelections();

  function slotSpec(slotId) {
    const spec = C.get(slotId);
    if (!spec) throw slotError("slot_unknown", "Unknown slot: " + slotId);
    return spec;
  }

  function ensureStats(slotId) {
    let t = telemetry.get(slotId);
    if (!t) {
      t = {runs: 0, packages: new Set(), totalMs: 0, lastMs: 0, failures: 0};
      telemetry.set(slotId, t);
    }
    return t;
  }

  function recordSuccess(slotId, provider, ms) {
    const t = ensureStats(slotId);
    t.runs++;
    t.packages.add(provider.packageId);
    t.totalMs += ms;
    t.lastMs = ms;
  }

  function recordFailure(slotId) {
    ensureStats(slotId).failures++;
  }

  const SIZE_BREACH = {};

  function validatePayload(value, limit, what = "payload", exact = false, requireExactTransfer = false) {
    if (value === undefined) return {bytes: 0, hasBinary: false};
    const MAX_DEPTH = 128, MAX_NODES = 2_000_000;
    let seen = null;
    let seenBuffers = null;
    let total = 0, nodes = 0, hasBinary = false, upperUsed = false;
    function exceedSize() {
      if (!exact && upperUsed) throw SIZE_BREACH;
      throw slotError(
        "slot_budget_payload",
        "Slot " + what + " size (" + total + " B) exceeds budget (" + limit + " B)."
      );
    }
    function add(n) {
      total += n;
      if (total > limit) exceedSize();
    }
    function strBytes(s) {
      if (exact) return utf8Bytes(s);
      upperUsed = true;
      return s.length * 3;
    }
    function checkBuffer(buf, viewInfo) {
      if (isSharedArrayBuffer(buf)) {
        throw slotError("slot_memory_unsafe", "Slot " + what + " cannot pass SharedArrayBuffer across slot boundaries.");
      }
      if (isDetachedBuffer(buf, viewInfo)) {
        throw slotError("slot_memory_unsafe", "Slot " + what + " references a detached ArrayBuffer.");
      }
      if (abResizableGet ? abResizableGet.call(buf) === true : buf.resizable === true) {
        throw slotError("slot_memory_unsafe", "Slot " + what + " cannot pass resizable ArrayBuffer across slot boundaries.");
      }
      if (requireExactTransfer && viewInfo) {
        const bufLen = abByteLengthGet ? abByteLengthGet.call(buf) : buf.byteLength;
        if (viewInfo.byteOffset !== 0 || viewInfo.byteLength !== bufLen) {
          throw slotError("slot_memory_unsafe", "Zero-copy transfer requires a full-buffer view without subarray slicing or offset.");
        }
      }
      if (!seenBuffers) seenBuffers = new Set();
      if (seenBuffers.has(buf)) {
        throw slotError("slot_memory_unsafe", "Slot " + what + " contains aliased views onto the same ArrayBuffer.");
      }
      seenBuffers.add(buf);
      hasBinary = true;
    }
    function walk(v, depth) {
      if (++nodes > MAX_NODES) {
        throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
      }
      if (depth > MAX_DEPTH) {
        throw slotError("slot_budget_payload", "Slot " + what + " exceeds nesting depth budget (" + MAX_DEPTH + ").");
      }
      if (v === null) { add(4); return; }
      const t = typeof v;
      if (t === "string") { add(strBytes(v) + 2); return; }
      if (t === "number") { add(8); return; }
      if (t === "boolean") { add(5); return; }
      if (t !== "object") {
        if (t === "bigint") throw slotError("slot_budget_payload", "Slot " + what + " is not JSON-serializable.");
        return;
      }

      if (Array.isArray(v)) {
        if (seen !== null && seen.has(v)) {
          throw slotError("slot_budget_payload", "Slot " + what + " is not JSON-serializable.");
        }
        add(2);
        const len = v.length;
        if (len * 2 > limit - total) {
          total += len * 2;
          exceedSize();
        }
        if (nodes + len > MAX_NODES) {
          throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
        }
        if (len > 0 && depth >= MAX_DEPTH) {
          throw slotError("slot_budget_payload", "Slot " + what + " exceeds nesting depth budget (" + MAX_DEPTH + ").");
        }
        let added = false;
        for (let i = 0; i < len; i++) {
          const item = v[i];
          const it = typeof item;
          if (item === undefined || it === "function" || it === "symbol") {
            nodes++;
            total += 4;
          } else if (item === null) {
            nodes++;
            total += 4;
          } else if (it === "string") {
            nodes++;
            total += (exact ? utf8Bytes(item) : (upperUsed = true, item.length * 3)) + 2;
          } else if (it === "number") {
            nodes++;
            total += 8;
          } else if (it === "boolean") {
            nodes++;
            total += 5;
          } else {
            if (!added) {
              if (!seen) seen = new Set();
              seen.add(v);
              added = true;
            }
            walk(item, depth + 1);
            continue;
          }
          if (total > limit) exceedSize();
        }
        if (added) seen.delete(v);
        return;
      }

      const proto = Object.getPrototypeOf(v);
      if ((proto === Object.prototype || proto === null) && !ArrayBuffer.isView(v) &&
          !(nodeTypes && (nodeTypes.isAnyArrayBuffer(v) || nodeTypes.isMap(v) || nodeTypes.isSet(v) || nodeTypes.isDate(v) || nodeTypes.isRegExp(v)))) {
        if (seen !== null && seen.has(v)) {
          throw slotError("slot_budget_payload", "Slot " + what + " is not JSON-serializable.");
        }
        add(2);
        let added = false;
        const shallowOk = depth < MAX_DEPTH;
        for (const k in v) {
          if (proto !== null && !Object.hasOwn(v, k)) continue;
          const prop = v[k];
          const pt = typeof prop;
          if (pt === "undefined" || pt === "function" || pt === "symbol") continue;
          total += (exact ? utf8Bytes(k) : (upperUsed = true, k.length * 3)) + 4;
          if (total > limit) exceedSize();
          if (shallowOk && prop === null) {
            if (++nodes > MAX_NODES) throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
            total += 4;
          } else if (shallowOk && pt === "string") {
            if (++nodes > MAX_NODES) throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
            total += (exact ? utf8Bytes(prop) : (upperUsed = true, prop.length * 3)) + 2;
          } else if (shallowOk && pt === "number") {
            if (++nodes > MAX_NODES) throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
            total += 8;
          } else if (shallowOk && pt === "boolean") {
            if (++nodes > MAX_NODES) throw slotError("slot_budget_payload", "Slot " + what + " exceeds node budget (" + MAX_NODES + ").");
            total += 5;
          } else {
            if (!added) {
              if (!seen) seen = new Set();
              seen.add(v);
              added = true;
            }
            walk(prop, depth + 1);
            continue;
          }
          if (total > limit) exceedSize();
        }
        if (added) seen.delete(v);
        return;
      }

      if (isSharedArrayBuffer(v)) {
        throw slotError("slot_memory_unsafe", "Slot " + what + " cannot pass SharedArrayBuffer across slot boundaries.");
      }
      if (isIntrinsicArrayBuffer(v)) {
        checkBuffer(v, null);
        add(Math.max(4, abByteLengthGet ? abByteLengthGet.call(v) : v.byteLength));
        return;
      }
      const viewInfo = inspectView(v);
      if (viewInfo) {
        checkBuffer(viewInfo.buffer, viewInfo);
        add(Math.max(4, viewInfo.byteLength));
        return;
      }
      if (isIntrinsicDate(v)) { add(32); return; }
      if (isIntrinsicRegExp(v)) { add(strBytes(regexpSourceGet ? regexpSourceGet.call(v) : v.source) + 8); return; }
      if (seen !== null && seen.has(v)) {
        throw slotError("slot_budget_payload", "Slot " + what + " is not JSON-serializable.");
      }
      if (!seen) seen = new Set();
      seen.add(v);
      try {
        if (isIntrinsicMap(v)) {
          add(2);
          for (const [mk, mv] of mapEntries.call(v)) {
            walk(mk, depth + 1);
            walk(mv, depth + 1);
          }
          return;
        }
        if (isIntrinsicSet(v)) {
          add(2);
          for (const sv of setValues.call(v)) walk(sv, depth + 1);
          return;
        }
        add(2);
        const keys = Object.keys(v);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const prop = v[k];
          if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") continue;
          add(strBytes(k) + 4);
          walk(prop, depth + 1);
        }
      } finally {
        seen.delete(v);
      }
    }
    try {
      walk(value, 0);
      return {bytes: total, hasBinary};
    } catch (err) {
      if (err === SIZE_BREACH) return validatePayload(value, limit, what, true, requireExactTransfer);
      throw err;
    }
  }

  function isolateBinary(value, mode = "copy") {
    const memo = new Map();
    function walk(v) {
      if (v === null || typeof v !== "object") return v;
      if (isIntrinsicDate(v) || isIntrinsicRegExp(v)) return v;
      if (isIntrinsicArrayBuffer(v) || ArrayBuffer.isView(v)) return cloneBinaryView(v, mode);
      if (memo.has(v)) return memo.get(v);
      if (Array.isArray(v)) {
        let changed = false;
        const next = new Array(v.length);
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          const iso = walk(item);
          if (!Object.is(iso, item)) changed = true;
          next[i] = iso;
        }
        const out = changed ? (Object.isFrozen(v) ? Object.freeze(next) : next) : v;
        memo.set(v, out);
        return out;
      }
      if (isIntrinsicMap(v)) {
        let changed = false;
        const next = new Map();
        for (const [mk, mv] of mapEntries.call(v)) {
          const ik = walk(mk);
          const iv = walk(mv);
          if (!Object.is(ik, mk) || !Object.is(iv, mv)) changed = true;
          next.set(ik, iv);
        }
        const out = changed ? next : v;
        memo.set(v, out);
        return out;
      }
      if (isIntrinsicSet(v)) {
        let changed = false;
        const next = new Set();
        for (const sv of setValues.call(v)) {
          const isv = walk(sv);
          if (!Object.is(isv, sv)) changed = true;
          next.add(isv);
        }
        const out = changed ? next : v;
        memo.set(v, out);
        return out;
      }
      let changed = false;
      const keys = Object.keys(v);
      const next = Object.getPrototypeOf(v) === null ? Object.create(null) : {};
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const prop = v[k];
        const iso = walk(prop);
        if (!Object.is(iso, prop)) changed = true;
        setObjProp(next, k, iso);
      }
      const out = changed ? (Object.isFrozen(v) ? Object.freeze(next) : next) : v;
      memo.set(v, out);
      return out;
    }
    return walk(value);
  }

  function prepareBoundaryValue(value, limit, what, mode) {
    const check = validatePayload(value, limit, what, false, mode === "transfer");
    return {
      hasBinary: check.hasBinary,
      value: check.hasBinary ? isolateBinary(value, mode) : value,
    };
  }

  function effectiveBudgets(spec, options) {
    const base = {...spec.budgets};
    const over = options?.budgets;
    if (isPlain(over)) {
      if (Number.isFinite(over.timeoutMs) && over.timeoutMs > 0 && base.timeoutMs) {
        base.timeoutMs = Math.min(base.timeoutMs, over.timeoutMs);
      }
      if (Number.isFinite(over.maxPayloadBytes) && over.maxPayloadBytes > 0) {
        base.maxPayloadBytes = Math.min(base.maxPayloadBytes, over.maxPayloadBytes);
      }
      if (Number.isSafeInteger(over.maxEmissions) && over.maxEmissions > 0 && base.maxEmissions) {
        base.maxEmissions = Math.min(base.maxEmissions, over.maxEmissions);
      }
      if (Number.isFinite(over.frameBudgetMs) && over.frameBudgetMs > 0 && base.frameBudgetMs) {
        base.frameBudgetMs = Math.min(base.frameBudgetMs, over.frameBudgetMs);
      }
      if (Number.isSafeInteger(over.maxOverBudgetFrames) && over.maxOverBudgetFrames > 0 && base.maxOverBudgetFrames) {
        base.maxOverBudgetFrames = Math.min(base.maxOverBudgetFrames, over.maxOverBudgetFrames);
      }
    }
    return base;
  }

  function validateProtocol(shape, impl) {
    if (shape === "declaration") {
      if (typeof impl === "function") return {read: impl};
      if (isPlain(impl) && typeof impl.read === "function") return impl;
      if (impl && typeof impl === "object") return {read: () => cloneValue(impl)};
      throw slotError("slot_protocol_invalid", "Declaration slot provider requires data, function, or {read}.");
    }
    if (!impl || (typeof impl !== "object" && typeof impl !== "function")) {
      throw slotError("slot_protocol_invalid", "Slot provider requires an implementation object.");
    }
    if (shape === "job") {
      if (typeof impl.run !== "function") throw slotError("slot_protocol_invalid", "Job provider requires run(input, ctx).");
      return impl;
    }
    if (shape === "stream") {
      if (typeof impl.open !== "function") throw slotError("slot_protocol_invalid", "Stream provider requires open(input, emit, ctx).");
      return impl;
    }
    if (shape === "view") {
      if (typeof impl.render !== "function") throw slotError("slot_protocol_invalid", "View provider requires render(input, ctx).");
      if (impl.onEvent !== undefined && typeof impl.onEvent !== "function") {
        throw slotError("slot_protocol_invalid", "View provider onEvent must be a function.");
      }
      return impl;
    }
    if (shape === "gesture") {
      for (const m of ["start", "move", "commit", "cancel"]) {
        if (typeof impl[m] !== "function") {
          throw slotError("slot_protocol_invalid", "Gesture provider requires " + m + "(...) method.");
        }
      }
      return impl;
    }
    if (shape === "draw") {
      if (typeof impl.paint !== "function") throw slotError("slot_protocol_invalid", "Draw provider requires paint(scene, ctx).");
      return impl;
    }
    throw slotError("slot_protocol_invalid", "Unsupported slot shape: " + shape);
  }

  function standardMatch(spec, packageId) {
    if (!spec.standardProvider) return false;
    return packageId === spec.standardProvider || packageId.startsWith(spec.standardProvider + ".");
  }

  function register(descriptor) {
    if (!isPlain(descriptor)) throw slotError("slot_invalid", "Slot provider descriptor must be an object.");
    const spec = slotSpec(descriptor.slot);
    if (spec.status === "proposed" && descriptor.allowProposed !== true) {
      throw slotError("slot_proposed", "Slot " + spec.id + " is proposed and cannot be registered without allowProposed.");
    }
    if (typeof descriptor.id !== "string" || !descriptor.id || descriptor.id.length > 120) {
      throw slotError("slot_invalid", "Slot provider id must be a non-empty string.");
    }
    if (typeof descriptor.packageId !== "string" || !PKG_ID_RE.test(descriptor.packageId)) {
      throw slotError("slot_invalid", "Slot provider packageId must look like publisher.name.");
    }
    const standard = Boolean(descriptor.standard);
    if (standard && (!spec.standardProvider || !standardMatch(spec, descriptor.packageId))) {
      throw slotError("slot_invalid", "Standard flag reserved for slot's designated standard package (" + (spec.standardProvider || "none") + ").");
    }
    const perms = descriptor.permissions === undefined ? [...spec.permissions] : descriptor.permissions;
    if (!Array.isArray(perms) || perms.some(p => !C.isAllowedPermission(p))) {
      throw slotError("slot_permission_invalid", "Slot provider declares an unsupported permission.");
    }
    for (const req of spec.permissions) {
      if (!perms.includes(req)) {
        throw slotError("slot_permission_missing", "Slot provider lacks required permission " + req + " for " + spec.id + ".");
      }
    }
    const impl = descriptor.load ? null : validateProtocol(spec.shape, descriptor.impl);
    if (descriptor.load && typeof descriptor.load !== "function") {
      throw slotError("slot_protocol_invalid", "Lazy slot provider load must be a function.");
    }
    let bySlot = registry.get(spec.id);
    if (!bySlot) registry.set(spec.id, bySlot = new Map());
    if (bySlot.has(descriptor.id)) {
      throw slotError("slot_duplicate_provider", "Duplicate provider " + descriptor.id + " for slot " + spec.id + ".");
    }
    const record = {
      id: descriptor.id,
      slot: spec.id,
      packageId: descriptor.packageId,
      name: typeof descriptor.name === "string" && descriptor.name.trim() ? descriptor.name.trim() : descriptor.id,
      standard,
      priority: Number.isFinite(descriptor.priority) ? descriptor.priority : (standard ? 0 : 10),
      permissions: Object.freeze([...new Set(perms)]),
      impl,
      load: descriptor.load || null,
    };
    bySlot.set(record.id, record);
    emitChange({type: "register", slot: spec.id, providerId: record.id});
    return {
      dispose() {
        const map = registry.get(spec.id);
        if (map?.get(record.id) === record) {
          map.delete(record.id);
          paintStreaks.delete(spec.id + "\0" + record.id);
          emitChange({type: "unregister", slot: spec.id, providerId: record.id});
        }
      },
    };
  }

  function publicProvider(rec) {
    return Object.freeze({
      id: rec.id,
      slot: rec.slot,
      packageId: rec.packageId,
      name: rec.name,
      standard: rec.standard,
      priority: rec.priority,
      permissions: rec.permissions,
    });
  }

  function providers(slotId) {
    slotSpec(slotId);
    const map = registry.get(slotId);
    return map ? [...map.values()].map(publicProvider) : [];
  }

  function findStandard(slotId) {
    const map = registry.get(slotId);
    if (!map) return null;
    for (const rec of map.values()) if (rec.standard) return rec;
    return null;
  }

  function activeRecord(slotId, explicitId = null) {
    const spec = slotSpec(slotId);
    const map = registry.get(slotId);
    if (!map || !map.size) return null;
    if (explicitId) {
      const rec = map.get(explicitId) || null;
      if (rec && safeModeEnabled && !rec.standard) {
        throw slotError("slot_safe_mode", "Safe mode blocks non-standard provider " + rec.id + " for " + spec.id + ".");
      }
      return rec;
    }
    if (safeModeEnabled) return findStandard(slotId);
    const chosenId = selections.get(slotId);
    if (chosenId && map.has(chosenId)) return map.get(chosenId);
    if (spec.cardinality === "single") {
      const std = findStandard(slotId);
      if (std) return std;
    }
    return [...map.values()].sort((a, b) => a.priority - b.priority)[0] || null;
  }

  function active(slotId) {
    const rec = activeRecord(slotId);
    return rec ? publicProvider(rec) : null;
  }

  function select(slotId, providerId) {
    const spec = slotSpec(slotId);
    const map = registry.get(slotId);
    const prev = selections.get(slotId) || null;
    if (prev) paintStreaks.delete(slotId + "\0" + prev);
    if (providerId === null || providerId === undefined) {
      selections.delete(slotId);
      saveSelections();
      emitChange({type: "select", slot: slotId, providerId: null});
      return active(slotId);
    }
    const target = map?.get(providerId);
    if (!target) throw slotError("slot_provider_missing", "Provider " + providerId + " is not registered for " + spec.id + ".");
    paintStreaks.delete(slotId + "\0" + target.id);
    selections.set(slotId, target.id);
    saveSelections();
    emitChange({type: "select", slot: slotId, providerId: target.id});
    return publicProvider(target);
  }

  function logRecovery(slotId, fromId, toId, reason) {
    recoveryHistory.push(Object.freeze({
      at: Date.now(),
      slot: slotId,
      from: fromId || null,
      to: toId || null,
      reason: String(reason || "recovered"),
    }));
    if (recoveryHistory.length > MAX_HISTORY) recoveryHistory.shift();
  }

  function recover(slotId, reason = "manual") {
    slotSpec(slotId);
    const prev = selections.get(slotId) || null;
    if (prev) paintStreaks.delete(slotId + "\0" + prev);
    selections.delete(slotId);
    saveSelections();
    const std = findStandard(slotId);
    logRecovery(slotId, prev, std?.id || null, reason);
    emitChange({type: "recover", slot: slotId, providerId: std?.id || null, reason});
    return std ? publicProvider(std) : null;
  }

  function recoverAll(reason = "safe-mode") {
    const out = [];
    for (const slotId of [...selections.keys()]) {
      out.push(recover(slotId, reason));
    }
    return out.filter(Boolean);
  }

  function setSafeMode(enabled) {
    safeModeEnabled = Boolean(enabled);
    emitChange({type: "safeMode", enabled: safeModeEnabled});
    return safeModeEnabled;
  }

  function configureHeadless(opts = {}) {
    if (opts.enabled !== undefined) headless.enabled = Boolean(opts.enabled);
    if (opts.allowlist !== undefined) {
      if (!Array.isArray(opts.allowlist) || opts.allowlist.some(x => typeof x !== "string" || !x.trim())) {
        throw slotError("slot_invalid", "Headless allowlist must be an array of non-empty strings.");
      }
      headless.allowlist = [...new Set(opts.allowlist.map(x => x.trim()))];
    }
    return headlessConfig();
  }

  function headlessConfig() {
    return Object.freeze({enabled: headless.enabled, allowlist: Object.freeze([...headless.allowlist])});
  }

  function checkHeadless(spec, provider, options) {
    const isHeadless = options?.headless !== undefined ? Boolean(options.headless) : headless.enabled;
    if (!isHeadless) return;
    if (!spec.headless) {
      throw slotError("slot_not_headless", "Slot " + spec.id + " (" + spec.shape + ") is unavailable in headless mode.");
    }
    if (!provider) return;
    const allow = Array.isArray(options?.allowlist) ? options.allowlist : headless.allowlist;
    const ok = (provider.standard && allow.includes("standard")) || allow.includes(provider.packageId) || allow.includes(provider.id);
    if (!ok) {
      throw slotError(
        "slot_not_allowlisted",
        "Provider " + provider.packageId + " is not in the headless slot allowlist for " + spec.id + "."
      );
    }
  }

  async function resolveImpl(spec, rec) {
    if (!rec.impl) {
      const loaded = await rec.load();
      rec.impl = validateProtocol(spec.shape, loaded);
    }
    return rec.impl;
  }

  function resolveImplSync(spec, rec) {
    if (!rec.impl) {
      const loaded = rec.load();
      if (loaded && typeof loaded.then === "function") {
        throw slotError("slot_async_load_unsupported", "Async loader is unsupported for synchronous slot call " + spec.id + ".");
      }
      rec.impl = validateProtocol(spec.shape, loaded);
    }
    return rec.impl;
  }

  function runWithTimeout(fn, timeoutMs, externalSignal) {
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    let onExtAbort = null;
    if (ctrl && externalSignal) {
      if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
      else {
        onExtAbort = () => ctrl.abort(externalSignal.reason);
        externalSignal.addEventListener("abort", onExtAbort, {once: true});
      }
    }
    const signal = ctrl?.signal || externalSignal || null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = slotError("slot_budget_timeout", "Slot execution exceeded timeout budget (" + timeoutMs + " ms).");
        if (ctrl && !ctrl.signal.aborted) ctrl.abort(err);
        reject(err);
      }, timeoutMs);
    });
    const work = Promise.resolve().then(() => fn(signal));
    return Promise.race([work, timeoutPromise]).finally(() => {
      if (timer != null) clearTimeout(timer);
      if (onExtAbort && externalSignal) externalSignal.removeEventListener("abort", onExtAbort);
    });
  }

  function read(slotId, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "declaration") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not declaration.");
    const budgets = effectiveBudgets(spec, options);
    const list = [];
    if (spec.cardinality === "single") {
      const rec = activeRecord(slotId, options.providerId);
      if (!rec) throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
      checkHeadless(spec, rec, options);
      list.push(rec);
    } else {
      const map = registry.get(slotId);
      if (map) {
        const sorted = [...map.values()].sort((a, b) => a.priority - b.priority);
        for (const rec of sorted) {
          if (safeModeEnabled && !rec.standard) continue;
          if (options.providerId && rec.id !== options.providerId) continue;
          try {
            checkHeadless(spec, rec, options);
          } catch (err) {
            if (options.providerId || err.code !== "slot_not_allowlisted") throw err;
            continue;
          }
          list.push(rec);
        }
      }
      if (options.providerId && !list.length) {
        throw slotError("slot_provider_missing", "Provider " + options.providerId + " is not available for " + slotId + ".");
      }
    }
    const out = [];
    for (const rec of list) {
      const t0 = nowMs();
      try {
        const impl = resolveImplSync(spec, rec);
        const data = impl.read({slot: spec.id, packageId: rec.packageId, providerId: rec.id, standard: rec.standard, ...(options.context || {})});
        validatePayload(data, budgets.maxPayloadBytes, "declaration data");
        recordSuccess(spec.id, rec, nowMs() - t0);
        out.push({providerId: rec.id, packageId: rec.packageId, standard: rec.standard, data: cloneValue(data)});
      } catch (err) {
        recordFailure(spec.id);
        throw err;
      }
    }
    return spec.cardinality === "single" ? out[0].data : out;
  }

  async function invokeJobProvider(spec, rec, input, budgets, options) {
    const t0 = nowMs();
    const impl = await resolveImpl(spec, rec);
    const result = await runWithTimeout(
      signal => impl.run(input, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, standard: rec.standard, budgets, signal, ...(options.context || {})}),
      budgets.timeoutMs,
      options.signal
    );
    const isolatedResult = prepareBoundaryValue(result, budgets.maxPayloadBytes, "job output", "move").value;
    const ms = nowMs() - t0;
    recordSuccess(spec.id, rec, ms);
    return {providerId: rec.id, packageId: rec.packageId, standard: rec.standard, ms, result: isolatedResult};
  }

  async function run(slotId, input, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "job") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not job.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const prep = prepareBoundaryValue(input, budgets.maxPayloadBytes, "job input", options.transfer === true ? "transfer" : "copy");
    const canFallback = options.fallbackToStandard === true && !options.providerId && !rec.standard;
    const fallbackInput = canFallback && prep.hasBinary ? cloneValue(prep.value) : prep.value;
    try {
      return await invokeJobProvider(spec, rec, prep.value, budgets, options);
    } catch (err) {
      recordFailure(spec.id);
      const blocked = err.code === "slot_not_headless" || err.code === "slot_not_allowlisted" || err.code === "slot_safe_mode";
      if (canFallback && !blocked) {
        const std = findStandard(slotId);
        if (std && std !== rec) {
          checkHeadless(spec, std, options);
          recover(slotId, err.code || err.message || "fault");
          const fallback = await invokeJobProvider(spec, std, fallbackInput, budgets, options);
          return {...fallback, recoveredFrom: rec.id};
        }
      }
      throw err;
    }
  }

  function invokeJobProviderSync(spec, rec, input, budgets, options) {
    const t0 = nowMs();
    const impl = resolveImplSync(spec, rec);
    const result = impl.run(input, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, standard: rec.standard, budgets, signal: null, ...(options.context || {})});
    if (result && typeof result.then === "function") {
      throw slotError("slot_async_unsupported", "Synchronous slot call " + spec.id + " cannot await an async provider.");
    }
    const ms = nowMs() - t0;
    if (ms > budgets.timeoutMs) {
      throw slotError("slot_budget_timeout", "Slot execution exceeded timeout budget (" + budgets.timeoutMs + " ms).");
    }
    const isolatedResult = prepareBoundaryValue(result, budgets.maxPayloadBytes, "job output", "move").value;
    recordSuccess(spec.id, rec, ms);
    return {providerId: rec.id, packageId: rec.packageId, standard: rec.standard, ms, result: isolatedResult};
  }

  function runSync(slotId, input, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "job") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not job.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const prep = prepareBoundaryValue(input, budgets.maxPayloadBytes, "job input", options.transfer === true ? "transfer" : "copy");
    const canFallback = options.fallbackToStandard === true && !options.providerId && !rec.standard;
    const fallbackInput = canFallback && prep.hasBinary ? cloneValue(prep.value) : prep.value;
    try {
      return invokeJobProviderSync(spec, rec, prep.value, budgets, options);
    } catch (err) {
      recordFailure(spec.id);
      const blocked = err.code === "slot_not_headless" || err.code === "slot_not_allowlisted" || err.code === "slot_safe_mode";
      if (canFallback && !blocked) {
        const std = findStandard(slotId);
        if (std && std !== rec) {
          checkHeadless(spec, std, options);
          recover(slotId, err.code || err.message || "fault");
          const fallback = invokeJobProviderSync(spec, std, fallbackInput, budgets, options);
          return {...fallback, recoveredFrom: rec.id};
        }
      }
      throw err;
    }
  }

  function open(slotId, input, emit, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "stream") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not stream.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    if (typeof emit !== "function") throw slotError("slot_invalid", "stream.open requires an emit callback.");
    const budgets = effectiveBudgets(spec, options);
    const streamInput = prepareBoundaryValue(input, budgets.maxPayloadBytes, "stream input", options.transfer === true ? "transfer" : "copy").value;
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false, settled = false, emitted = 0, timer = null;
    let resolveDone = null, rejectDone = null, onExtAbort = null;
    function cleanup() {
      if (timer != null) { clearTimeout(timer); timer = null; }
      if (onExtAbort && options.signal) {
        options.signal.removeEventListener("abort", onExtAbort);
        onExtAbort = null;
      }
    }
    function succeedOnce(res, countSuccess) {
      if (settled) return;
      settled = true;
      cleanup();
      if (countSuccess) recordSuccess(spec.id, rec, nowMs() - t0);
      resolveDone(res);
    }
    function failOnce(err) {
      if (settled) return;
      settled = true;
      cleanup();
      recordFailure(spec.id);
      rejectDone(err);
    }
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (ctrl && !ctrl.signal.aborted) ctrl.abort();
      if (!settled) succeedOnce({cancelled: true}, false);
    };
    const t0 = nowMs();
    const done = new Promise((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
      if (options.signal) {
        if (options.signal.aborted) {
          cancel();
          return;
        }
        onExtAbort = () => cancel();
        options.signal.addEventListener("abort", onExtAbort, {once: true});
      }
      timer = setTimeout(() => {
        const err = slotError("slot_budget_timeout", "Stream slot exceeded timeout budget (" + budgets.timeoutMs + " ms).");
        failOnce(err);
        cancelled = true;
        if (ctrl && !ctrl.signal.aborted) ctrl.abort(err);
      }, budgets.timeoutMs);
      const checkedEmit = item => {
        if (cancelled || settled) return false;
        emitted++;
        if (emitted > budgets.maxEmissions) {
          const err = slotError("slot_budget_emissions", "Stream exceeded maxEmissions budget (" + budgets.maxEmissions + ").");
          failOnce(err);
          cancelled = true;
          if (ctrl && !ctrl.signal.aborted) ctrl.abort(err);
          throw err;
        }
        let isolatedItem = item;
        try {
          isolatedItem = prepareBoundaryValue(item, budgets.maxPayloadBytes, "stream emission", "move").value;
        } catch (err) {
          failOnce(err);
          cancelled = true;
          if (ctrl && !ctrl.signal.aborted) ctrl.abort(err);
          throw err;
        }
        emit(isolatedItem);
        return true;
      };
      Promise.resolve()
        .then(() => resolveImpl(spec, rec))
        .then(impl => {
          if (cancelled || settled) return undefined;
          return impl.open(streamInput, checkedEmit, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, budgets, signal: ctrl?.signal || null, ...(options.context || {})});
        })
        .then(res => {
          if (settled || cancelled) return;
          if (Array.isArray(res) && emitted + res.length > budgets.maxEmissions) {
            failOnce(slotError("slot_budget_emissions", "Stream exceeded maxEmissions budget (" + budgets.maxEmissions + ")."));
            return;
          }
          let isolatedRes = res;
          try {
            isolatedRes = prepareBoundaryValue(res, budgets.maxPayloadBytes, "stream output", "move").value;
          } catch (err) {
            failOnce(err);
            return;
          }
          succeedOnce(isolatedRes, true);
        }, err => {
          failOnce(err);
        });
    });
    return {cancel, done};
  }

  async function render(slotId, input, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "view") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not view.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const viewInput = prepareBoundaryValue(input, budgets.maxPayloadBytes, "view input", options.transfer === true ? "transfer" : "copy").value;
    const t0 = nowMs();
    try {
      const impl = await resolveImpl(spec, rec);
      const view = await runWithTimeout(
        signal => impl.render(viewInput, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, budgets, signal, ...(options.context || {})}),
        budgets.timeoutMs,
        options.signal
      );
      const isolatedView = prepareBoundaryValue(view, budgets.maxPayloadBytes, "view output", "move").value;
      recordSuccess(spec.id, rec, nowMs() - t0);
      return {providerId: rec.id, packageId: rec.packageId, view: isolatedView};
    } catch (err) {
      recordFailure(spec.id);
      throw err;
    }
  }

  function renderSync(slotId, input, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "view") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not view.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const viewInput = prepareBoundaryValue(input, budgets.maxPayloadBytes, "view input", options.transfer === true ? "transfer" : "copy").value;
    const t0 = nowMs();
    try {
      const impl = resolveImplSync(spec, rec);
      const view = impl.render(viewInput, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, budgets, signal: null, ...(options.context || {})});
      if (view && typeof view.then === "function") {
        throw slotError("slot_async_unsupported", "Synchronous view slot call " + spec.id + " cannot await an async provider.");
      }
      const ms = nowMs() - t0;
      if (ms > budgets.timeoutMs) {
        throw slotError("slot_budget_timeout", "View execution exceeded timeout budget (" + budgets.timeoutMs + " ms).");
      }
      const isolatedView = prepareBoundaryValue(view, budgets.maxPayloadBytes, "view output", "move").value;
      recordSuccess(spec.id, rec, ms);
      return {providerId: rec.id, packageId: rec.packageId, view: isolatedView};
    } catch (err) {
      recordFailure(spec.id);
      throw err;
    }
  }

  async function dispatchViewEvent(slotId, event, state, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "view") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not view.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const viewEvent = prepareBoundaryValue(event, budgets.maxPayloadBytes, "view event", options.transfer === true ? "transfer" : "copy").value;
    const t0 = nowMs();
    try {
      const impl = await resolveImpl(spec, rec);
      if (typeof impl.onEvent !== "function") return null;
      const next = await runWithTimeout(
        signal => impl.onEvent(viewEvent, state, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, budgets, signal, ...(options.context || {})}),
        budgets.timeoutMs,
        options.signal
      );
      const isolatedNext = prepareBoundaryValue(next, budgets.maxPayloadBytes, "view state", "move").value;
      recordSuccess(spec.id, rec, nowMs() - t0);
      return isolatedNext;
    } catch (err) {
      recordFailure(spec.id);
      throw err;
    }
  }

  function beginGesture(slotId, initialState, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "gesture") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not gesture.");
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const init = prepareBoundaryValue(initialState, budgets.maxPayloadBytes, "gesture init", options.transfer === true ? "transfer" : "copy").value;
    const impl = resolveImplSync(spec, rec);
    const ctx = {slot: spec.id, packageId: rec.packageId, providerId: rec.id, standard: rec.standard, budgets, ...(options.context || {})};
    let session;
    try {
      session = impl.start(init, ctx);
    } catch (err) {
      recordFailure(spec.id);
      throw err;
    }
    ctx.session = session;
    let overBudgetFrames = 0, consecutiveOverBudget = 0, closed = false;
    return {
      providerId: rec.id,
      packageId: rec.packageId,
      standard: rec.standard,
      move(point) {
        if (closed) throw slotError("slot_budget_frame", "Gesture provider " + rec.id + " was cancelled after exceeding frame budget.");
        const t0 = nowMs();
        let frameBreached = false;
        try {
          const res = impl.move(point, ctx);
          const dt = nowMs() - t0;
          if (dt > budgets.frameBudgetMs) {
            overBudgetFrames++;
            consecutiveOverBudget++;
            if (!rec.standard && budgets.maxOverBudgetFrames > 0 && consecutiveOverBudget >= budgets.maxOverBudgetFrames) {
              closed = true;
              frameBreached = true;
              try { impl.cancel(ctx); } catch {}
              recordFailure(spec.id);
              if (!options.providerId && selections.get(spec.id) === rec.id) {
                recover(spec.id, "slot_budget_frame");
              }
              throw slotError(
                "slot_budget_frame",
                "Gesture provider " + rec.id + " exceeded frameBudgetMs (" + budgets.frameBudgetMs + " ms) for " + budgets.maxOverBudgetFrames + " consecutive frames."
              );
            }
          } else {
            consecutiveOverBudget = 0;
          }
          return res;
        } catch (err) {
          if (!frameBreached) recordFailure(spec.id);
          throw err;
        }
      },
      key(event) {
        if (closed) throw slotError("slot_budget_frame", "Gesture provider " + rec.id + " is no longer active.");
        return typeof impl.key === "function" ? impl.key(event, ctx) : undefined;
      },
      hasAction(name) {
        if (closed) return false;
        if (typeof impl.hasAction === "function") return Boolean(impl.hasAction(name, ctx));
        return Boolean(session && typeof session[name] === "function");
      },
      action(name, ...args) {
        if (closed) throw slotError("slot_budget_frame", "Gesture provider " + rec.id + " is no longer active.");
        if (typeof impl.action === "function") return impl.action(name, args, ctx);
        if (session && typeof session[name] === "function") return session[name](...args);
        throw slotError("slot_action_unsupported", "Gesture provider " + rec.id + " does not support action " + name + ".");
      },
      get state() {
        return typeof impl.state === "function" ? impl.state(ctx) : session?.state;
      },
      commit() {
        if (closed) throw slotError("slot_budget_frame", "Gesture provider " + rec.id + " was cancelled after exceeding frame budget.");
        try {
          const res = impl.commit(ctx);
          const isolated = prepareBoundaryValue(res, budgets.maxPayloadBytes, "gesture commit", "move").value;
          closed = true;
          recordSuccess(spec.id, rec, 0);
          return {result: isolated, overBudgetFrames};
        } catch (err) {
          recordFailure(spec.id);
          throw err;
        }
      },
      cancel() {
        if (closed) return undefined;
        closed = true;
        return impl.cancel(ctx);
      },
      get overBudgetFrames() { return overBudgetFrames; },
    };
  }

  function paint(slotId, scene, options = {}) {
    const spec = slotSpec(slotId);
    if (spec.shape !== "draw") throw slotError("slot_shape_mismatch", slotId + " is a " + spec.shape + " slot, not draw.");
    if (options.allowProposed !== true) {
      throw slotError("slot_proposed", "Draw slot " + spec.id + " is proposed and cannot execute without allowProposed: true.");
    }
    const rec = activeRecord(slotId, options.providerId);
    if (!rec) {
      checkHeadless(spec, null, options);
      throw slotError("slot_no_provider", "No provider registered for " + slotId + ".");
    }
    checkHeadless(spec, rec, options);
    const budgets = effectiveBudgets(spec, options);
    const t0 = nowMs();
    let frameBreached = false;
    try {
      const impl = resolveImplSync(spec, rec);
      const res = impl.paint(scene, {slot: spec.id, packageId: rec.packageId, providerId: rec.id, budgets, ...(options.context || {})});
      const ms = nowMs() - t0;
      const over = ms > budgets.frameBudgetMs;
      if (!rec.standard) {
        const streakKey = spec.id + "\0" + rec.id;
        if (over) {
          const streak = (paintStreaks.get(streakKey) || 0) + 1;
          paintStreaks.set(streakKey, streak);
          if (budgets.maxOverBudgetFrames > 0 && streak >= budgets.maxOverBudgetFrames) {
            paintStreaks.delete(streakKey);
            frameBreached = true;
            recordFailure(spec.id);
            if (!options.providerId && selections.get(spec.id) === rec.id) {
              recover(spec.id, "slot_budget_frame");
            }
            throw slotError(
              "slot_budget_frame",
              "Draw provider " + rec.id + " exceeded frameBudgetMs (" + budgets.frameBudgetMs + " ms) for " + budgets.maxOverBudgetFrames + " consecutive frames."
            );
          }
        } else {
          paintStreaks.delete(streakKey);
        }
      }
      recordSuccess(spec.id, rec, ms);
      return {providerId: rec.id, ms, overBudget: over, result: res};
    } catch (err) {
      if (!frameBreached) recordFailure(spec.id);
      throw err;
    }
  }

  function status(slotId) {
    const spec = slotSpec(slotId);
    if (spec.shape === "draw") return "proposed";
    if (spec.status === "stable") return "stable";
    const t = telemetry.get(slotId);
    if (t && t.packages.size >= 2) return "stable";
    return spec.status;
  }

  function stats(slotId) {
    if (slotId !== undefined) {
      slotSpec(slotId);
      const t = telemetry.get(slotId);
      return t
        ? Object.freeze({runs: t.runs, packages: t.packages.size, totalMs: t.totalMs, lastMs: t.lastMs, failures: t.failures, status: status(slotId)})
        : Object.freeze({runs: 0, packages: 0, totalMs: 0, lastMs: 0, failures: 0, status: status(slotId)});
    }
    const out = {};
    for (const s of C.list()) out[s.id] = stats(s.id);
    return out;
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function reset() {
    registry.clear();
    telemetry.clear();
    paintStreaks.clear();
    selections.clear();
    recoveryHistory.length = 0;
    safeModeEnabled = false;
    headless.enabled = false;
    headless.allowlist = initialAllowlist();
    saveSelections();
    emitChange({type: "reset"});
  }

  return Object.freeze({
    SELECTION_KEY,
    register,
    providers,
    active,
    select,
    recover,
    recoverAll,
    setSafeMode,
    safeMode: () => safeModeEnabled,
    configureHeadless,
    headlessConfig,
    read,
    run,
    runSync,
    open,
    render,
    renderSync,
    dispatchViewEvent,
    beginGesture,
    paint,
    status,
    stats,
    history: () => recoveryHistory.slice(),
    onChange,
    reset,
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSlots;
