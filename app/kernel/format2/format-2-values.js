"use strict";
// Physical-unit conversion between editor mm/degrees and native Format 2 integers (encode/decode walkers).
globalThis.WaffleFormat2Values = (() => {
  const U = globalThis.WaffleFormat2Units, TURN = 360 * U.NDEG_PER_DEG, HALF = TURN / 2, wordSet = s => new Set(s.split(" "));
  const lengths = wordSet("x y z w h r grid width height size fontWidth radius diameter thickness drill drillX drillY slot slotLength pitch step offset spacing length clearance boardClearance maskExpansion pasteExpansion coverlayExpansion holeMin setbackMin setbackMax gap gapMin gapMax gapPreferred maxUncoupled widthMin widthMax widthPreferred powerWidth conductorWidth reliefAirGap reliefConductorWidth neckWidth airGap expansion strokeWidth hatchPitch hatchWidth minPrimLength margin bendKeepout minWeb minStackRun stiffenerGap transition dz minZ maxZ dieLength thermalBridgeWidth thermalGap");
  const vectors = wordSet("at offset centre center c a b bounds outline points refAt valueAt origin position start end poly rings courtyard controlPoints path box");
  const clockwise = wordSet("angle hatchAngle cornerAngle slotAngle thermalBridgeAngle"), scalar = wordSet("opacity roundrectRadiusRatio islandAreaThreshold dk df tempRise infiniteScale");
  const stackupScalar = wordSet("dkFreq resinPct rq rz topRq bottomRq hurayRadius hurayN hurayAhex sr rfLossFactor conductivity freq fGHz");
  const STACKUP_OWNERS = wordSet("stackup impedanceProfiles roughness dkTable");
  const STACKUP_LAYER_TYPES = new Set(["Signal", "Plane", "Dielectric", "Solder Mask", "Overlay", "Surface Finish", "Coverlay", "Adhesive", "Stiffener"]);
  const geometryOwners = wordSet("value sheet clip crop ink regionShape pathArc arc body bodies3d bodyModels symbol footprint footprints stackup substacks impedanceProfiles padStack boardShape pcbDrawing schDrawing schRestored paint drawing panel cells options outputs rules sets list designator boardLabels hiddenBoardLabels view views shape shapes outline contour cutouts cutoutRegions contours solids holes segments layers bends regions stiffeners dimensions dimension model3d more pins pads axis sourceTextBox schPaint ref crossReferences bezier powerPlane pad via viaTemplates backdrill hdi microvia teardropStyle frame annotations tools sourceDrillDrawing lengthTuning meanders viaFences rooms pinFont nameFont numberFont");
  const nonGeometryOwners = wordSet("params parameters properties fields notes");
  const GEOM_PARAM_ARRAYS = wordSet("meanders viaFences"), PAINT_OWNERS = wordSet("schPaint paint");
  const GEOM_DICTS = wordSet("padStack annotations cutoutRegions parts");
  const OPAQUE_DICTS = wordSet("params parameters properties fields notes pinNets pinMap pinDelays packageLengths pinLengths padFabTestpoints padAssyTestpoints fitted targets netClasses diffPairClasses xSignalClasses netCurrents classCurrents layerNames sourceRuleLayers componentClasses members overrides");
  // Container context for distinguishing schema extension slots from user-keyed dictionaries:
  // 0 schema, 1 meander/viaFence item, 2 schPaint/paint, 3 paint.parameters dict, 4 geometric user dict,
  // 5 opaque user dict (all descendants are user keys), 6 impedanceProfile item, 7 schRestored, 8 viaDelays.
  const isDictContext = ctx => ctx === 3 || ctx === 4 || ctx === 5;
  function childContext(name, ctx) {
    if (ctx === 5) return 5;
    if (ctx === 3 || ctx === 4) return 0;
    if (ctx === 1 && name === "params") return 0;
    if (ctx === 2 && name === "parameters") return 3;
    if (ctx === 6 && name === "layers") return 4;
    if (ctx === 7 && (name === "items" || name === "definitions")) return 4;
    if (ctx === 8 && name === "pairs") return 5;
    if (PAINT_OWNERS.has(name)) return 2;
    if (GEOM_DICTS.has(name)) return 4;
    if (OPAQUE_DICTS.has(name)) return 5;
    if (name === "schRestored") return 7;
    if (name === "viaDelays") return 8;
    return 0;
  }
  const arrayItemContext = (name, ctx) => ctx === 5 ? 5 : GEOM_PARAM_ARRAYS.has(name) ? 1 : name === "impedanceProfiles" ? 6 : 0;
  const childGeometry = (geometry, name, ctx) => geometry && (ctx === 3 || !nonGeometryOwners.has(name) || ctx === 1 && name === "params" || ctx === 2 && name === "parameters");
  const rootContext = (key, ctx) => ctx || (key ? childContext(key, 0) : 0);
  const NUMBER = "$number", LITERAL = "$literal", AT = [["at", 0], ["at", 1]], MAX_DEPTH = 512;
  const tooDeep = () => {
    const E = globalThis.WaffleFormat2?.FormatError;
    if (E) throw new E("invalid-format", "A format record is nested too deeply.");
    throw Object.assign(Error("A format record is nested too deeply."), {name: "FormatError", code: "invalid-format"});
  };
  const jsonObject = v => !!v && typeof v === "object" && !Array.isArray(v);
  const isLayerRecord = (v, d) => d === 0 && jsonObject(v) && STACKUP_LAYER_TYPES.has(v.type) && v.thickness !== undefined;
  const reserved = v => Object.hasOwn(v, NUMBER) || Object.hasOwn(v, LITERAL), arcShape = v => v.kind === "arc" && Array.isArray(v.c) && typeof v.r === "number";
  const isExtKey = k => k.length >= 2 && k.charCodeAt(0) === 120 && k.charCodeAt(1) === 45;

  function nativeField(kind, path) {
    if (!path.length) return;
    if (kind === "datasheetRef" || kind === "datasheetAnnotation" || kind === "widget" && path[0] === "widget") return;
    let lastKey = -1;
    for (let i = path.length - 1; i >= 0; i--) if (typeof path[i] === "string") { lastKey = i; break; }
    if (lastKey < 0) return;
    const key = path[lastKey];
    let ctx = 0, prev = "", inImpLayer = false;
    for (let i = 0; i < lastKey; i++) {
      const seg = path[i];
      if (typeof seg !== "string") { ctx = arrayItemContext(prev, ctx); inImpLayer = false; continue; }
      const userKey = isDictContext(ctx);
      if (!userKey && isExtKey(seg)) return;
      let nextImpLayer = false;
      if (ctx === 3) { /* schPaint/paint.parameters.<userKey> -> geometry paint object */ }
      else if (ctx === 4) {
        if (prev === "cutoutRegions" && !/^(?:0|[1-9]\d*)$/.test(seg)) return;
        if (prev === "parts") return;
        if (prev === "layers") nextImpLayer = true;
      } else if (ctx === 5) return;
      else if (geometryOwners.has(seg)) { /* known geometry owner */ }
      else if (prev === "backdrill" && (seg === "top" || seg === "bottom")) { /* via.backdrill.{top,bottom} */ }
      else if (prev === "schRestored" && (seg === "items" || seg === "definitions")) { /* schRestored.{items,definitions} */ }
      else if (inImpLayer && seg === "field") { /* impedanceProfiles[*].layers.<layer>.field */ }
      else if (ctx === 1 && seg === "params") { /* meanders/viaFences[*].params */ }
      else if (ctx === 2 && seg === "parameters") { /* schPaint/paint.parameters */ }
      else return;
      ctx = childContext(seg, ctx);
      prev = seg; inImpLayer = nextImpLayer;
    }
    if (isDictContext(ctx) || isExtKey(key)) return;
    if (lengths.has(key) || clockwise.has(key) || vectors.has(key) || key === "rotation" || key === "sweep" || key === "bendAngle" || kind === "math" && key === "em") return "integer";
  }
  function physical(value, kind, path, onResidual) {
    if (kind === "length" && typeof value === "number") {
      const scaled = value * U.NM_PER_MM, exact = Math.round(scaled);
      if (Number.isSafeInteger(exact) && U.mm(exact) === value) return exact || 0;
      if ((!onResidual || onResidual.numberOnly) && Math.abs(exact) < 2 ** 36 && Math.abs(Math.abs(scaled - exact) - .5) > 1e-3) {
        onResidual?.(onResidual.numberOnly ? path : path.slice(), null, "nm", exact || 0, value, kind); return exact || 0;
      }
    }
    const r = U.quantity(value, kind);
    if (r.residual && onResidual) onResidual(path.slice(), r.residual, kind === "length" ? "nm" : "nanodeg", r.value, value, kind);
    return r.value;
  }
  function mapVector(value, kind, path, onResidual, depth = 0) {
    if (depth > MAX_DEPTH) tooDeep();
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) { const p = value[i]; path.push(i); out[i] = Array.isArray(p) ? mapVector(p, kind, path, onResidual, depth + 1) : typeof p === "number" ? physical(p, kind, path, onResidual) : p; path.pop(); }
    return out;
  }
  const encodeFold = (bend, stored) => { if (stored.angle === HALF && bend.angle < 0) stored.bendAngle = -HALF; return stored; };
  function decodeFold(stored, bend) {
    if (!jsonObject(stored) || typeof stored.angle !== "number") return bend;
    bend.angle = U.degrees(stored.angle < HALF || stored.angle === HALF && stored.bendAngle === -HALF ? -stored.angle : TURN - stored.angle) || 0;
    delete bend.bendAngle; return bend;
  }
  // Walker 1: encode
  function encode(value, key = "", path = [], onResidual, geometry = true, stackup = false, isRoot = true, context = 0, depth = 0, userKey = false) {
    if (depth > MAX_DEPTH) tooDeep();
    if (!userKey && isExtKey(key)) return value;
    if (isRoot && geometry && nonGeometryOwners.has(key)) geometry = false;
    if (typeof value === "number") {
      if (geometry) {
        if (lengths.has(key)) return physical(value, "length", path, onResidual);
        if (clockwise.has(key)) return physical(value, "clockwise", path, onResidual);
        if (key === "sweep" || key === "bendAngle") return physical(value, "sweep", path, onResidual);
        if (scalar.has(key) || stackup && stackupScalar.has(key)) return U.decimal(value);
      }
      return Number.isSafeInteger(value) ? value || 0 : {[NUMBER]: U.decimal(value)};
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return mapVector(value, "length", path, onResidual, depth + 1);
      if (geometry && key === "rotation") return mapVector(value, "angle", path, onResidual, depth + 1);
      const nextStackup = stackup || STACKUP_OWNERS.has(key), folds = geometry && stackup && key === "bends", itemCtx = arrayItemContext(key, context), n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) { const p = value[i]; path.push(i); const res = encode(p, "", path, onResidual, geometry, nextStackup, false, itemCtx, depth + 1, false); path.pop(); out[i] = folds && jsonObject(p) ? encodeFold(p, res) : res; }
      return out;
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, path.length), curCtx = isRoot ? rootContext(key, context) : context, dictChild = isDictContext(curCtx), result = Object.create(null);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean", keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = value[name]; if (part === undefined || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name); result[name] = encode(part, name, path, onResidual, childGeometry(geometry, name, curCtx), nextStackup, false, childContext(name, curCtx), depth + 1, dictChild); path.pop();
    }
    if (arc) {
      const dir = value.ccw ? 1 : -1, delta = (dir * (value.end - value.start) % 360 + 360) % 360;
      const turn = delta === 0 ? 360 : U.angle(delta, {signed: true}).value ? delta : 1e-9;
      result.start = physical(value.start, "angle", [...path, "start"], onResidual); result.sweep = physical(dir * turn, "sweep", [...path, "sweep"], onResidual);
    }
    return reserved(value) ? {[LITERAL]: result} : result;
  }
  function decodeVector(value, convert, depth = 0) {
    if (depth > MAX_DEPTH) tooDeep();
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) { const p = value[i]; out[i] = Array.isArray(p) ? decodeVector(p, convert, depth + 1) : typeof p === "number" ? convert(p) : p; }
    return out;
  }
  // Walker 2: decode
  function decode(value, key = "", literal = false, geometry = true, omit, stackup = false, isRoot = true, context = 0, depth = 0, userKey = false) {
    if (depth > MAX_DEPTH) tooDeep();
    if (!userKey && isExtKey(key)) return value;
    if (isRoot && geometry && nonGeometryOwners.has(key)) geometry = false;
    if (typeof value === "number") {
      if (!geometry) return value;
      if (lengths.has(key)) return U.mm(value);
      if (clockwise.has(key)) return U.degrees((TURN - value) % TURN) || 0;
      if (key === "sweep" || key === "bendAngle") return U.degrees(value);
      return value;
    }
    if (value === null || typeof value !== "object") return geometry && (scalar.has(key) || stackup && stackupScalar.has(key)) && U.isDecimal(value) ? Number(value) : value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return decodeVector(value, U.mm, depth + 1);
      if (geometry && key === "rotation") return decodeVector(value, U.degrees, depth + 1);
      const nextStackup = stackup || STACKUP_OWNERS.has(key), folds = geometry && stackup && key === "bends", itemCtx = arrayItemContext(key, context), n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) { const res = decode(value[i], "", false, geometry, undefined, nextStackup, false, itemCtx, depth + 1, false); out[i] = folds ? decodeFold(value[i], res) : res; }
      return out;
    }
    const keys = Object.keys(value);
    if (!literal && keys.length === 1) {
      if (Object.hasOwn(value, NUMBER) && U.isDecimal(value[NUMBER])) return Number(value[NUMBER]);
      if (Object.hasOwn(value, LITERAL)) return decode(value[LITERAL], key, true, geometry, omit, stackup, isRoot, context, depth + 1, userKey);
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, isRoot ? 0 : 1), curCtx = isRoot ? rootContext(key, context) : context, dictChild = isDictContext(curCtx);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.sweep === "number", result = {};
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i]; if (omit?.has(name) || arc && (name === "start" || name === "sweep")) continue;
      const part = decode(value[name], name, false, childGeometry(geometry, name, curCtx), undefined, nextStackup, false, childContext(name, curCtx), depth + 1, dictChild);
      if (name === "__proto__") Object.defineProperty(result, name, {value: part, writable: true, enumerable: true, configurable: true}); else result[name] = part;
    }
    if (arc) { result.start = U.degrees(value.start); result.end = U.degrees((value.start + value.sweep + TURN) % TURN); result.ccw = value.sweep > 0; }
    return result;
  }
  const point = (x, y, onResidual) => [physical(x, "length", AT[0], onResidual), physical(y, "length", AT[1], onResidual)];
  const jsonInvalid = msg => {
    const E = globalThis.WaffleFormat2?.FormatError;
    if (E) throw new E("invalid-format", msg);
    throw Object.assign(Error(msg), {name: "FormatError", code: "invalid-format"});
  };
  const isPlain = v => v !== null && typeof v === "object" && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
  const cloneShallow = v => {
    if (!Object.hasOwn(v, "__proto__")) return {...v};
    const out = {}, ks = Object.keys(v);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      if (k === "__proto__") Object.defineProperty(out, k, {value: v[k], writable: true, enumerable: true, configurable: true});
      else out[k] = v[k];
    }
    return out;
  };
  function quantizeLength(value, path, onResidual) {
    const scaled = value * U.NM_PER_MM, exact = Math.round(scaled);
    if (Number.isSafeInteger(exact) && U.mm(exact) === value) return value === 0 ? 0 : value;
    if ((!onResidual || onResidual.numberOnly) && Math.abs(exact) < 2 ** 36 && Math.abs(Math.abs(scaled - exact) - .5) > 1e-3) {
      onResidual?.(onResidual.numberOnly ? path : path.slice(), null, "nm", exact || 0, value, "length");
      return U.mm(exact || 0);
    }
    const r = U.quantity(value, "length");
    if (r.residual && onResidual) onResidual(path.slice(), r.residual, "nm", r.value, value, "length");
    return U.mm(r.value);
  }
  const quantizePointLength = (value, idx, onResidual) => quantizeLength(value, AT[idx], onResidual);
  function checkKeyRepairs(keys, v, skipSet, coerce, repair) {
    const hasSurr = globalThis.WaffleFormat2?.hasSurrogate;
    if (!hasSurr) return null;
    let any = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (skipSet?.has(k)) continue;
      const p = v[k];
      if (p === undefined || coerce && (typeof p === "function" || typeof p === "symbol")) continue;
      if (hasSurr(k)) { any = true; break; }
    }
    if (!any) return null;
    const seen = new Set(), renamed = new Set();
    for (let i = 0; i < keys.length; i++) {
      const raw = keys[i];
      if (skipSet?.has(raw)) continue;
      const p = v[raw];
      if (p === undefined || coerce && (typeof p === "function" || typeof p === "symbol")) continue;
      const name = repair(raw);
      if (seen.has(name)) jsonInvalid("Repaired object keys collide: " + JSON.stringify(name) + ".");
      seen.add(name);
      if (name !== raw) renamed.add(raw);
    }
    return renamed.size ? renamed : null;
  }
  function quantizeRaw(value, repair, coerce = false, depth = 0, key = "") {
    if (depth > MAX_DEPTH) tooDeep();
    let v = value;
    if (coerce && v !== null && typeof v === "object") {
      if (typeof v.toJSON === "function") v = v.toJSON(key);
      if (v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
    }
    if (typeof v === "string") return coerce && typeof value !== "string" ? value : repair(v);
    if (typeof v === "number") {
      if (coerce && !Number.isFinite(v)) return value;
      if (!Number.isSafeInteger(v)) jsonInvalid("Native JSON numbers must be safe integers.");
      return coerce && typeof value !== "number" ? value : v || 0;
    }
    if (v === null || typeof v === "boolean") return coerce && typeof value !== typeof v ? value : v;
    if (typeof v !== "object") {
      if (coerce && (v === undefined || typeof v === "function" || typeof v === "symbol")) return value;
      jsonInvalid("A native value must be JSON.");
    }
    if (Array.isArray(v)) {
      let copy = v;
      for (let i = 0; i < v.length; i++) {
        const p = quantizeRaw(v[i], repair, coerce, depth + 1, String(i));
        if (copy === v && !Object.is(p, v[i])) copy = v.slice(0, i);
        if (copy !== v) copy[i] = p;
      }
      return v === value ? copy : value;
    }
    if (!coerce && !isPlain(v)) jsonInvalid("A native value must be JSON.");
    const keys = Object.keys(v), renamed = checkKeyRepairs(keys, v, null, coerce, repair);
    let copy = v;
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = v[name];
      if (coerce && (part === undefined || typeof part === "function" || typeof part === "symbol")) continue;
      const q = quantizeRaw(part, repair, coerce, depth + 1, name);
      const kept = renamed?.has(name) ? part : q;
      if (copy === v && !Object.is(kept, part)) copy = cloneShallow(v);
      if (copy !== v) {
        if (name === "__proto__") Object.defineProperty(copy, name, {value: kept, writable: true, enumerable: true, configurable: true});
        else copy[name] = kept;
      }
    }
    return v === value ? copy : value;
  }
  function quantizeVector(value, kind, path, onResidual, repair, coerce, depth = 0) {
    if (depth > MAX_DEPTH) tooDeep();
    const n = value.length, isLen = kind === "length", nm = U.NM_PER_MM, mm = U.mm;
    let copy = value;
    for (let i = 0; i < n; i++) {
      const orig = value[i];
      if (isLen && Array.isArray(orig) && orig.length === 2) {
        const x0 = orig[0], y0 = orig[1];
        if (typeof x0 === "number" && typeof y0 === "number" && Number.isFinite(x0) && Number.isFinite(y0)) {
          let sx = x0 * nm, ex = Math.round(sx), qx;
          if (Number.isSafeInteger(ex) && mm(ex) === x0) qx = x0 === 0 ? 0 : x0;
          else { path.push(i, 0); qx = quantizeLength(x0, path, onResidual); path.length -= 2; }
          let sy = y0 * nm, ey = Math.round(sy), qy;
          if (Number.isSafeInteger(ey) && mm(ey) === y0) qy = y0 === 0 ? 0 : y0;
          else { path.push(i, 1); qy = quantizeLength(y0, path, onResidual); path.length -= 2; }
          const pt = Object.is(qx, x0) && Object.is(qy, y0) ? orig : [qx, qy];
          if (copy === value && pt !== orig) copy = value.slice(0, i);
          if (copy !== value) copy[i] = pt;
          continue;
        }
      }
      let p = orig;
      if (coerce && p !== null && typeof p === "object") {
        if (typeof p.toJSON === "function") p = p.toJSON(String(i));
        if (p instanceof Number || p instanceof String || p instanceof Boolean) p = p.valueOf();
      }
      let q;
      if (typeof p === "number") {
        if (!Number.isFinite(p)) {
          if (coerce) q = null;
          else { path.push(i); physical(p, kind, path, onResidual); path.pop(); }
        } else if (isLen) {
          const scaled = p * nm, exact = Math.round(scaled);
          if (Number.isSafeInteger(exact) && mm(exact) === p) q = p === 0 ? 0 : p;
          else { path.push(i); q = quantizeLength(p, path, onResidual); path.pop(); }
        } else {
          path.push(i); q = U.degrees(physical(p, kind, path, onResidual)); path.pop();
        }
      } else if (Array.isArray(p)) {
        path.push(i); q = quantizeVector(p, kind, path, onResidual, repair, coerce, depth + 1); path.pop();
      } else if (typeof p === "string") {
        q = repair(p);
      } else if (p === null || typeof p === "boolean") {
        q = p;
      } else if (p && typeof p === "object" && (coerce || isPlain(p))) {
        q = quantizeRaw(p, repair, coerce, depth + 1, String(i));
      } else if (coerce && (p === undefined || typeof p === "function" || typeof p === "symbol")) {
        q = null;
      } else {
        jsonInvalid("A native value must be JSON.");
      }
      const kept = coerce && typeof orig !== typeof q ? orig : q;
      if (copy === value && !Object.is(kept, orig)) copy = value.slice(0, i);
      if (copy !== value) copy[i] = kept;
    }
    return copy;
  }
  // Single-pass copy-on-write quantizer equivalent to asRead(live, decode(written(encode(live)))).
  function quantize(value, key = "", path = [], onResidual, opts, geometry = true, stackup = false, isRoot = true, context = 0, depth = 0, userKey = false) {
    if (depth > MAX_DEPTH) tooDeep();
    const {repair, coerce, skip} = opts;
    if (!userKey && isExtKey(key)) return quantizeRaw(value, repair, coerce, depth, key);
    if (isRoot && geometry && nonGeometryOwners.has(key)) geometry = false;
    let v = value;
    if (coerce && v !== null && typeof v === "object") {
      if (typeof v.toJSON === "function") v = v.toJSON(key);
      if (v instanceof Number || v instanceof String || v instanceof Boolean) v = v.valueOf();
    }
    if (typeof v === "number") {
      if (!Number.isFinite(v)) { if (coerce) return value; U.decimal(v); }
      let q;
      if (geometry) {
        if (lengths.has(key)) q = quantizeLength(v, path, onResidual);
        else if (clockwise.has(key)) q = U.degrees((TURN - physical(v, "clockwise", path, onResidual)) % TURN) || 0;
        else if (key === "sweep" || key === "bendAngle") q = U.degrees(physical(v, "sweep", path, onResidual));
        else q = v === 0 ? 0 : v;
      } else q = v === 0 ? 0 : v;
      return coerce && typeof value !== "number" ? value : q;
    }
    if (typeof v === "string") return coerce && typeof value !== "string" ? value : repair(v);
    if (v === null || typeof v === "boolean") return coerce && typeof value !== typeof v ? value : v;
    if (typeof v !== "object") {
      if (coerce && (v === undefined || typeof v === "function" || typeof v === "symbol")) return value;
      jsonInvalid("A native value must be JSON.");
    }
    if (Array.isArray(v)) {
      if (geometry && vectors.has(key)) { const res = quantizeVector(v, "length", path, onResidual, repair, coerce, depth + 1); return v === value ? res : value; }
      if (geometry && key === "rotation") { const res = quantizeVector(v, "angle", path, onResidual, repair, coerce, depth + 1); return v === value ? res : value; }
      const nextStackup = stackup || STACKUP_OWNERS.has(key), folds = geometry && stackup && key === "bends", itemCtx = arrayItemContext(key, context), n = v.length;
      let copy = v;
      for (let i = 0; i < n; i++) {
        const p = v[i]; path.push(i);
        let res = quantize(p, "", path, onResidual, opts, geometry, nextStackup, false, itemCtx, depth + 1, false);
        if (folds && jsonObject(p) && typeof p.angle === "number") {
          const storedAngle = physical(p.angle, "clockwise", path, undefined);
          const foldAngle = U.degrees(storedAngle < HALF || storedAngle === HALF && p.angle < 0 ? -storedAngle : TURN - storedAngle) || 0;
          if (!Object.is(res.angle, foldAngle)) res = res === p ? {...p, angle: foldAngle} : (res.angle = foldAngle, res);
        }
        path.pop();
        if (copy === v && !Object.is(res, p)) copy = v.slice(0, i);
        if (copy !== v) copy[i] = res;
      }
      return v === value ? copy : value;
    }
    if (!coerce && !isPlain(v)) jsonInvalid("A native value must be JSON.");
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(v, path.length), curCtx = isRoot ? rootContext(key, context) : context, dictChild = isDictContext(curCtx);
    const arc = geometry && arcShape(v) && typeof v.start === "number" && typeof v.end === "number" && typeof v.ccw === "boolean";
    const keys = Object.keys(v), skipSet = isRoot ? skip : null, renamed = checkKeyRepairs(keys, v, skipSet, coerce, repair);
    const extraDepth = reserved(v) ? 1 : 0, nextDepth = depth + 1 + extraDepth;
    if (depth + extraDepth > MAX_DEPTH) tooDeep();
    const nm = U.NM_PER_MM, mm = U.mm;
    let copy = v;
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      if (skipSet?.has(name)) continue;
      const part = v[name];
      if (part === undefined || coerce && (typeof part === "function" || typeof part === "symbol")) continue;
      if (arc && (name === "start" || name === "end" || name === "ccw")) continue;
      let q;
      const t = typeof part, isExt = !dictChild && isExtKey(name);
      if (t === "string") {
        q = repair(part);
      } else if (t === "boolean" || part === null) {
        q = part;
      } else if (t === "number" && !isExt) {
        if (!Number.isFinite(part)) { if (coerce) q = part; else U.decimal(part); }
        else if (geometry && lengths.has(name)) {
          const scaled = part * nm, exact = Math.round(scaled);
          if (Number.isSafeInteger(exact) && mm(exact) === part) q = part === 0 ? 0 : part;
          else { path.push(name); q = quantizeLength(part, path, onResidual); path.pop(); }
        } else if (geometry && clockwise.has(name)) {
          path.push(name); q = U.degrees((TURN - physical(part, "clockwise", path, onResidual)) % TURN) || 0; path.pop();
        } else if (geometry && (name === "sweep" || name === "bendAngle")) {
          path.push(name); q = U.degrees(physical(part, "sweep", path, onResidual)); path.pop();
        } else {
          q = part === 0 ? 0 : part;
        }
      } else if (Array.isArray(part) && !isExt && geometry && vectors.has(name)) {
        path.push(name); q = quantizeVector(part, "length", path, onResidual, repair, coerce, nextDepth + 1); path.pop();
      } else {
        path.push(name);
        q = quantize(part, name, path, onResidual, opts, childGeometry(geometry, name, curCtx), nextStackup, false, childContext(name, curCtx), nextDepth, dictChild);
        path.pop();
      }
      const kept = renamed?.has(name) ? part : q;
      if (copy === v && !Object.is(kept, part)) copy = cloneShallow(v);
      if (copy !== v) {
        if (name === "__proto__") Object.defineProperty(copy, name, {value: kept, writable: true, enumerable: true, configurable: true});
        else copy[name] = kept;
      }
    }
    if (arc) {
      const dir = v.ccw ? 1 : -1, delta = (dir * (v.end - v.start) % 360 + 360) % 360;
      const turn = delta === 0 ? 360 : U.angle(delta, {signed: true}).value ? delta : 1e-9;
      path.push("start"); const startNd = physical(v.start, "angle", path, onResidual); path.pop();
      path.push("sweep"); const sweepNd = physical(dir * turn, "sweep", path, onResidual); path.pop();
      const qStart = U.degrees(startNd), qEnd = U.degrees((startNd + sweepNd + TURN) % TURN), qCcw = sweepNd > 0;
      if (!Object.is(qStart, v.start) || !Object.is(qEnd, v.end) || qCcw !== v.ccw) {
        if (copy === v) copy = cloneShallow(v);
        copy.start = qStart; copy.end = qEnd; copy.ccw = qCcw;
      }
    }
    return v === value ? copy : value;
  }
  return Object.freeze({encode, decode, decodeFields: (v, omit) => decode(v, "", false, true, omit),
    encodeOpaque: v => encode(v, "", [], undefined, false), decodeOpaque: v => decode(v, "", false, false),
    quantize, quantizeRaw, quantizePointLength,
    point, nativeField, isDictContext, childContext, arrayItemContext});
})();
