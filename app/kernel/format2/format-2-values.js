"use strict";
// Physical-unit conversion between editor mm/degrees and native Format 2 integers (encode/decode walkers).
globalThis.WaffleFormat2Values = (() => {
  const U = globalThis.WaffleFormat2Units, TURN = 360 * U.NDEG_PER_DEG, HALF = TURN / 2, wordSet = s => new Set(s.split(" "));
  const lengths = wordSet("x y z w h r grid width height size fontWidth radius diameter thickness drill drillX drillY slot slotLength pitch step offset spacing length clearance boardClearance maskExpansion pasteExpansion coverlayExpansion holeMin setbackMin setbackMax gap gapMin gapMax gapPreferred maxUncoupled widthMin widthMax widthPreferred powerWidth conductorWidth reliefAirGap reliefConductorWidth neckWidth airGap expansion strokeWidth hatchPitch hatchWidth minPrimLength margin bendKeepout minWeb minStackRun stiffenerGap transition dz minZ maxZ");
  const vectors = wordSet("at offset centre center c a b bounds outline points refAt valueAt origin position start end poly rings courtyard controlPoints path box");
  const clockwise = wordSet("angle hatchAngle cornerAngle slotAngle"), scalar = wordSet("opacity roundrectRadiusRatio islandAreaThreshold dk df tempRise infiniteScale");
  const stackupScalar = wordSet("dkFreq resinPct rq rz topRq bottomRq hurayRadius hurayN hurayAhex sr rfLossFactor conductivity freq fGHz");
  const STACKUP_OWNERS = wordSet("stackup impedanceProfiles roughness dkTable");
  const STACKUP_LAYER_TYPES = new Set(["Signal", "Plane", "Dielectric", "Solder Mask", "Overlay", "Surface Finish", "Coverlay", "Adhesive", "Stiffener"]);
  const geometryOwners = wordSet("value sheet clip crop ink regionShape pathArc arc body bodies3d symbol footprint footprints stackup padStack boardShape pcbDrawing schDrawing drawing panel cells options outputs rules list designator boardLabels hiddenBoardLabels view views shape shapes outline contour cutouts cutoutRegions contours solids holes segments layers bends regions stiffeners dimensions dimension model3d more pins pads axis sourceTextBox schPaint ref crossReferences bezier powerPlane pad via frame annotations tools sourceDrillDrawing lengthTuning meanders viaFences");
  const nonGeometryOwners = wordSet("params parameters properties fields notes");
  const GEOM_PARAM_ARRAYS = wordSet("meanders viaFences"), PAINT_OWNERS = wordSet("schPaint paint");
  const childGeometry = (geometry, name, ctx) => geometry && (ctx === 3 || !nonGeometryOwners.has(name) || ctx === 1 && name === "params" || ctx === 2 && name === "parameters");
  const childContext = (name, ctx) => ctx === 3 ? 0 : ctx === 2 && name === "parameters" ? 3 : PAINT_OWNERS.has(name) ? 2 : 0;
  const rootContext = (key, ctx) => ctx || (PAINT_OWNERS.has(key) ? 2 : 0);
  const NUMBER = "$number", LITERAL = "$literal", AT = [["at", 0], ["at", 1]];
  const jsonObject = v => !!v && typeof v === "object" && !Array.isArray(v);
  const isLayerRecord = (v, d) => d === 0 && jsonObject(v) && STACKUP_LAYER_TYPES.has(v.type) && v.thickness !== undefined;
  const reserved = v => Object.hasOwn(v, NUMBER) || Object.hasOwn(v, LITERAL), arcShape = v => v.kind === "arc" && Array.isArray(v.c) && typeof v.r === "number";
  const isExtKey = k => k.length >= 2 && k.charCodeAt(0) === 120 && k.charCodeAt(1) === 45;

  function nativeField(kind, path) {
    const names = path.filter(k => typeof k === "string");
    if (!names.length || names.some(k => k.startsWith("x-"))) return;
    if (kind === "datasheetRef" || kind === "datasheetAnnotation" || kind === "widget" && path[0] === "widget") return;
    const key = names.pop();
    for (let i = 0; i < names.length; i++) {
      const n = names[i], prev = i ? names[i - 1] : "";
      if (geometryOwners.has(n)) continue;
      if (prev === "cutoutRegions" && /^(?:0|[1-9]\d*)$/.test(n)) continue;
      if (prev === "padStack" || prev === "annotations") continue;
      if (n === "params" && GEOM_PARAM_ARRAYS.has(prev)) continue;
      if (n === "parameters" && PAINT_OWNERS.has(prev)) continue;
      if (i >= 2 && PAINT_OWNERS.has(names[i - 2]) && prev === "parameters") continue;
      return;
    }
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
  function mapVector(value, kind, path, onResidual) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) { const p = value[i]; path.push(i); out[i] = Array.isArray(p) ? mapVector(p, kind, path, onResidual) : typeof p === "number" ? physical(p, kind, path, onResidual) : p; path.pop(); }
    return out;
  }
  const encodeFold = (bend, stored) => { if (stored.angle === HALF && bend.angle < 0) stored.bendAngle = -HALF; return stored; };
  function decodeFold(stored, bend) {
    if (!jsonObject(stored) || typeof stored.angle !== "number") return bend;
    bend.angle = U.degrees(stored.angle < HALF || stored.angle === HALF && stored.bendAngle === -HALF ? -stored.angle : TURN - stored.angle) || 0;
    delete bend.bendAngle; return bend;
  }
  // Walker 1: encode
  function encode(value, key = "", path = [], onResidual, geometry = true, stackup = false, isRoot = true, context = 0) {
    if (isExtKey(key)) return value;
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
      if (geometry && vectors.has(key)) return mapVector(value, "length", path, onResidual);
      if (geometry && key === "rotation") return mapVector(value, "angle", path, onResidual);
      const nextStackup = stackup || STACKUP_OWNERS.has(key), folds = geometry && stackup && key === "bends", itemCtx = GEOM_PARAM_ARRAYS.has(key) ? 1 : 0, n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) { const p = value[i]; path.push(i); const res = encode(p, "", path, onResidual, geometry, nextStackup, false, itemCtx); path.pop(); out[i] = folds && jsonObject(p) ? encodeFold(p, res) : res; }
      return out;
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, path.length), curCtx = rootContext(key, context), result = Object.create(null);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean", keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = value[name]; if (part === undefined || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name); result[name] = encode(part, name, path, onResidual, childGeometry(geometry, name, curCtx), nextStackup, false, childContext(name, curCtx)); path.pop();
    }
    if (arc) {
      const dir = value.ccw ? 1 : -1, delta = (dir * (value.end - value.start) % 360 + 360) % 360;
      const turn = delta === 0 ? 360 : U.angle(delta, {signed: true}).value ? delta : 1e-9;
      result.start = physical(value.start, "angle", [...path, "start"], onResidual); result.sweep = physical(dir * turn, "sweep", [...path, "sweep"], onResidual);
    }
    return reserved(value) ? {[LITERAL]: result} : result;
  }
  function decodeVector(value, convert) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) { const p = value[i]; out[i] = Array.isArray(p) ? decodeVector(p, convert) : typeof p === "number" ? convert(p) : p; }
    return out;
  }
  // Walker 2: decode
  function decode(value, key = "", literal = false, geometry = true, omit, stackup = false, isRoot = true, context = 0) {
    if (isExtKey(key)) return value;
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
      if (geometry && vectors.has(key)) return decodeVector(value, U.mm);
      if (geometry && key === "rotation") return decodeVector(value, U.degrees);
      const nextStackup = stackup || STACKUP_OWNERS.has(key), folds = geometry && stackup && key === "bends", itemCtx = GEOM_PARAM_ARRAYS.has(key) ? 1 : 0, n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) { const res = decode(value[i], "", false, geometry, undefined, nextStackup, false, itemCtx); out[i] = folds ? decodeFold(value[i], res) : res; }
      return out;
    }
    const keys = Object.keys(value);
    if (!literal && keys.length === 1) {
      if (Object.hasOwn(value, NUMBER) && U.isDecimal(value[NUMBER])) return Number(value[NUMBER]);
      if (Object.hasOwn(value, LITERAL)) return decode(value[LITERAL], key, true, geometry, omit, stackup, isRoot, context);
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, isRoot ? 0 : 1), curCtx = rootContext(key, context);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.sweep === "number", result = {};
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i]; if (omit?.has(name) || arc && (name === "start" || name === "sweep")) continue;
      const part = decode(value[name], name, false, childGeometry(geometry, name, curCtx), undefined, nextStackup, false, childContext(name, curCtx));
      if (name === "__proto__") Object.defineProperty(result, name, {value: part, writable: true, enumerable: true, configurable: true}); else result[name] = part;
    }
    if (arc) { result.start = U.degrees(value.start); result.end = U.degrees((value.start + value.sweep + TURN) % TURN); result.ccw = value.sweep > 0; }
    return result;
  }
  const point = (x, y, onResidual) => [physical(x, "length", AT[0], onResidual), physical(y, "length", AT[1], onResidual)];
  return Object.freeze({encode, decode, decodeFields: (v, omit) => decode(v, "", false, true, omit),
    encodeOpaque: v => encode(v, "", [], undefined, false), decodeOpaque: v => decode(v, "", false, false),
    point, nativeField});
})();
