"use strict";
// The native byte model uses physical units. The current editor still uses mm and degrees.
globalThis.WaffleFormat2Values = (() => {
  const U = globalThis.WaffleFormat2Units, TURN = 360 * U.NDEG_PER_DEG, HALF = TURN / 2;
  const lengths = new Set([
    "x", "y", "z", "w", "h", "r", "grid", "width", "height", "size", "fontWidth", "radius", "diameter", "thickness",
    "drill", "drillX", "drillY", "slot", "slotLength", "pitch", "step", "offset", "spacing", "length",
    "clearance", "boardClearance", "maskExpansion", "pasteExpansion", "coverlayExpansion",
    "holeMin", "setbackMin", "setbackMax", "gap", "gapMin", "gapMax", "gapPreferred", "maxUncoupled",
    "widthMin", "widthMax", "widthPreferred", "powerWidth", "conductorWidth", "reliefAirGap", "reliefConductorWidth",
    "neckWidth", "airGap", "expansion", "strokeWidth", "hatchPitch", "hatchWidth", "minPrimLength", "margin",
    "bendKeepout", "minWeb", "minStackRun", "stiffenerGap", "transition", "dz", "minZ", "maxZ",
  ]);
  const vectors = new Set([
    "at", "offset", "centre", "center", "c", "a", "b", "bounds", "outline", "points", "refAt", "valueAt",
    "origin", "position", "start", "end", "poly", "rings", "courtyard", "controlPoints", "path", "box",
  ]);
  const clockwise = new Set(["angle", "hatchAngle", "cornerAngle", "slotAngle"]);
  const scalar = new Set([
    "opacity", "roundrectRadiusRatio", "islandAreaThreshold", "dk", "df",
    "tempRise", "infiniteScale",
  ]);
  const stackupScalar = new Set([
    "dkFreq", "resinPct", "rq", "rz", "topRq", "bottomRq", "hurayRadius",
    "hurayN", "hurayAhex", "sr", "rfLossFactor", "conductivity", "freq", "fGHz",
  ]);
  const STACKUP_OWNERS = new Set(["stackup", "impedanceProfiles", "roughness", "dkTable"]);
  const STACKUP_LAYER_TYPES = new Set(["Signal", "Plane", "Dielectric", "Solder Mask", "Overlay", "Surface Finish", "Coverlay", "Adhesive", "Stiffener"]);
  const isLayerRecord = (v, pathLen) => pathLen === 0 && jsonObject(v) && STACKUP_LAYER_TYPES.has(v.type) && v.thickness !== undefined;
  const geometryOwners = new Set([
    "value", "sheet", "clip", "crop", "ink", "regionShape", "pathArc", "arc", "body", "bodies3d",
    "symbol", "footprint", "stackup", "padStack", "boardShape", "pcbDrawing", "schDrawing",
    "drawing", "panel", "cells", "options", "outputs", "rules", "list", "designator", "boardLabels", "hiddenBoardLabels", "view",
    "shape", "shapes", "outline", "cutouts", "contours", "solids", "holes", "segments", "layers",
  ]);
  function nativeField(kind, path) {
    // The same names used by the native unit projection constrain the admitted physical tokens.
    // Crossing an unrecognized owner ends this projection, including explicit extension keys.
    const names = path.filter(key => typeof key === "string");
    if (!names.length || names.some(key => key.startsWith("x-"))) return;
    const key = names.pop();
    if (names.some(name => !geometryOwners.has(name))) return;
    if (kind === "widget" && path[0] === "widget") return;
    if (lengths.has(key) || clockwise.has(key) || vectors.has(key) ||
        key === "rotation" || key === "sweep" || key === "bendAngle" || (kind === "math" && key === "em")) return "integer";
  }
  // A typed decimal member distinguishes legacy author values whose field accepts either text or number.
  const NUMBER = "$number", LITERAL = "$literal";
  const jsonObject = v => !!v && typeof v === "object" && !Array.isArray(v);
  const reserved = v => Object.hasOwn(v, NUMBER) || Object.hasOwn(v, LITERAL);

  // path is the encoder's own list, a step pushed on the way in and popped on the way out: a residual gets a copy, unless it reads
  // the path at once (numberOnly).
  function physical(value, kind, path, onResidual) {
    if (kind === "length" && typeof value === "number") {
      const scaled = value * U.NM_PER_MM, exact = Math.round(scaled);
      if (Number.isSafeInteger(exact) && U.mm(exact) === value) return exact || 0;
      // Clear of a tie, the double rounds as its decimal does; only a residual needs the decimal's exact fraction.
      if ((!onResidual || onResidual.numberOnly) && Math.abs(exact) < 2 ** 36 && Math.abs(Math.abs(scaled - exact) - .5) > 1e-3) {
        onResidual?.(onResidual.numberOnly ? path : path.slice(), null, "nm", exact || 0, value, kind);
        return exact || 0;
      }
    }
    const result = U.quantity(value, kind);
    if (result.residual && onResidual) onResidual(path.slice(), result.residual, kind === "length" ? "nm" : "nanodeg", result.value, value, kind);
    return result.value;
  }
  function mapVector(value, kind, path, onResidual) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const part = value[i];
      path.push(i);
      out[i] = Array.isArray(part) ? mapVector(part, kind, path, onResidual) : typeof part === "number" ? physical(part, kind, path, onResidual) : part;
      path.pop();
    }
    return out;
  }
  // A bend's angle is a fold, not an orientation: +90 folds up and -90 down. `angle` is stored as every clockwise angle
  // is, in [0, 360), where a fold of up to half a turn keeps its direction; bendAngle, signed, says which way a half turn
  // goes and counts only beside one. A reader without it folds a half turn up.
  function encodeFold(bend, stored) {
    if (stored.angle === HALF && bend.angle < 0) stored.bendAngle = -HALF;
    return stored;
  }
  function decodeFold(stored, bend) {
    if (!jsonObject(stored) || typeof stored.angle !== "number") return bend;
    const down = stored.angle < HALF || stored.angle === HALF && stored.bendAngle === -HALF;
    bend.angle = U.degrees(down ? -stored.angle : TURN - stored.angle) || 0;
    delete bend.bendAngle;
    return bend;
  }
  const arcShape = v => v.kind === "arc" && Array.isArray(v.c) && typeof v.r === "number";
  // An arc's stored turn: its start and its signed sweep.
  function arcTurn(value, path, onResidual) {
    const direction = value.ccw ? 1 : -1;
    const delta = (direction * (value.end - value.start) % 360 + 360) % 360;
    // Equal start and end angles are a full circle, also when they are equal only on the file's nanodegree
    // grid. Altium (the Arc object): "A placed circle is an arc object that spans 360° (i.e. has the same
    // start and end angle)."
    const turn = delta && U.angle(delta, {signed: true}).value ? delta : 360;
    return {start: physical(value.start, "angle", [...path, "start"], onResidual), sweep: physical(direction * turn, "sweep", [...path, "sweep"], onResidual)};
  }
  function encode(value, key = "", path = [], onResidual, geometry = true, stackup = false) {
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return value;
    if (typeof value === "number") {
      if (geometry && lengths.has(key)) return physical(value, "length", path, onResidual);
      if (geometry && clockwise.has(key)) return physical(value, "clockwise", path, onResidual);
      if (geometry && (key === "sweep" || key === "bendAngle")) return physical(value, "sweep", path, onResidual);
      if (geometry && (scalar.has(key) || (stackup && stackupScalar.has(key)))) return U.decimal(value);
      if (Number.isSafeInteger(value)) return value || 0;
      return {[NUMBER]: U.decimal(value)};
    }
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return mapVector(value, "length", path, onResidual);
      if (geometry && key === "rotation") return mapVector(value, "angle", path, onResidual);
      const nextStackup = stackup || STACKUP_OWNERS.has(key);
      const folds = geometry && stackup && key === "bends";
      const n = value.length, out = new Array(n);
      for (let index = 0; index < n; index++) {
        const part = value[index];
        path.push(index);
        const result = encode(part, "", path, onResidual, geometry, nextStackup);
        path.pop();
        out[index] = folds && jsonObject(part) ? encodeFold(part, result) : result;
      }
      return out;
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, path.length);
    const result = Object.create(null);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean";
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = value[name];
      if (part === undefined || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name);
      result[name] = encode(part, name, path, onResidual, geometry, nextStackup);
      path.pop();
    }
    if (arc) Object.assign(result, arcTurn(value, path, onResidual));
    return reserved(value) ? {[LITERAL]: result} : result;
  }
  // Reading a physical vector needs no residual path. It can convert its leaves directly.
  function decodeVector(value, convert) {
    const n = value.length, out = new Array(n);
    for (let i = 0; i < n; i++) {
      const part = value[i];
      out[i] = Array.isArray(part) ? decodeVector(part, convert) : typeof part === "number" ? convert(part) : part;
    }
    return out;
  }
  function decode(value, key = "", literal = false, geometry = true, omit, stackup = false, isRoot = true) {
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return value;
    if (typeof value === "number") {
      if (geometry && lengths.has(key)) return U.mm(value);
      // Reverse the direction in exact nanodegrees and convert once, so 123.456 reads back as itself.
      if (geometry && clockwise.has(key)) return U.degrees((TURN - value) % TURN) || 0;
      if (geometry && (key === "sweep" || key === "bendAngle")) return U.degrees(value);
      return value;
    }
    if (value === null || typeof value !== "object") return geometry && (scalar.has(key) || (stackup && stackupScalar.has(key))) && U.isDecimal(value) ? Number(value) : value;
    if (Array.isArray(value)) {
      if (geometry && vectors.has(key)) return decodeVector(value, U.mm);
      if (geometry && key === "rotation") return decodeVector(value, U.degrees);
      const nextStackup = stackup || STACKUP_OWNERS.has(key);
      const folds = geometry && stackup && key === "bends";
      const n = value.length, out = new Array(n);
      for (let i = 0; i < n; i++) {
        const result = decode(value[i], "", false, geometry, undefined, nextStackup, false);
        out[i] = folds ? decodeFold(value[i], result) : result;
      }
      return out;
    }
    const keys = Object.keys(value);
    if (!literal && keys.length === 1) {
      if (Object.hasOwn(value, NUMBER) && U.isDecimal(value[NUMBER])) return Number(value[NUMBER]);
      if (Object.hasOwn(value, LITERAL)) return decode(value[LITERAL], key, true, geometry, omit, stackup, isRoot);
    }
    const nextStackup = stackup || STACKUP_OWNERS.has(key) || isLayerRecord(value, isRoot ? 0 : 1);
    const arc = geometry && arcShape(value) && typeof value.start === "number" && typeof value.sweep === "number";
    const result = {};
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      if (omit?.has(name) || arc && (name === "start" || name === "sweep")) continue;
      const part = decode(value[name], name, false, geometry, undefined, nextStackup, false);
      // JSON properties are data even when the normal object prototype defines a setter.
      if (name === "__proto__") Object.defineProperty(result, name, {value: part, writable: true, enumerable: true, configurable: true});
      else result[name] = part;
    }
    if (arc) {
      result.start = U.degrees(value.start);
      result.end = U.degrees((value.start + value.sweep + TURN) % TURN);
      result.ccw = value.sweep > 0;
    }
    return result;
  }
  const AT = [["at", 0], ["at", 1]];
  function point(x, y, onResidual) {
    return [physical(x, "length", AT[0], onResidual), physical(y, "length", AT[1], onResidual)];
  }
  const plain = value => {
    const proto = Object.getPrototypeOf(value);
    return (proto === Object.prototype || proto === null) && !reserved(value) && !Object.hasOwn(value, "__proto__") &&
      !Object.keys(value).some(name => /[\ud800-\udfff]/.test(name));
  };
  // The value a reopened file gives back for a live one: file.asRead(value, decode(file.written(encode(value)))) in one pass.
  // It is value itself where the file changes nothing, else a copy of what changes. value stays as it was: parts of
  // an import share their points, and a second reader of a point rounded in place would report no exact value for it.
  function quantize(value, key, path, onResidual, file, stackup = false, omit = null) {
    if (typeof value === "string") return file.written(value);
    if (value === null || typeof value === "boolean") return value;
    if (key.length >= 2 && key.charCodeAt(0) === 120 && key.charCodeAt(1) === 45) return file.asRead(value, file.written(value));
    if (typeof value === "number") {
      if (lengths.has(key)) return U.mm(physical(value, "length", path, onResidual));
      if (clockwise.has(key)) return U.degrees((TURN - physical(value, "clockwise", path, onResidual)) % TURN) || 0;
      if (key === "sweep" || key === "bendAngle") return U.degrees(physical(value, "sweep", path, onResidual));
      return Number(U.decimal(value));
    }
    if (path.length > 512) throw Error("A format record is nested too deeply.");
    const list = Array.isArray(value);
    if (list) {
      const kind = vectors.has(key) ? "length" : key === "rotation" ? "angle" : null;
      if (kind) return quantizeVector(value, kind, path, onResidual, file);
    }
    if (list ? stackup && key === "bends" : typeof value !== "object" || !plain(value)) {
      return file.asRead(value, decode(file.written(encode(value, key, path, onResidual, true, stackup)), key, false, true, undefined, stackup, !path.length));
    }
    const inStackup = stackup || STACKUP_OWNERS.has(key);
    let out = value;
    if (list) {
      for (let i = 0; i < value.length; i++) {
        path.push(i);
        const next = quantize(value[i], "", path, onResidual, file, inStackup);
        path.pop();
        if (!Object.is(next, value[i])) { if (out === value) out = value.slice(); out[i] = next; }
      }
      return out;
    }
    const nextStackup = inStackup || isLayerRecord(value, path.length);
    const arc = arcShape(value) && typeof value.start === "number" && typeof value.end === "number" && typeof value.ccw === "boolean";
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i], part = value[name];
      if (part === undefined || omit?.has(name) || arc && (name === "start" || name === "end" || name === "ccw")) continue;
      path.push(name);
      const next = quantize(part, name, path, onResidual, file, nextStackup);
      path.pop();
      if (!Object.is(next, part)) { if (out === value) out = {...value}; out[name] = next; }
    }
    if (!arc) return out;
    const {start, sweep} = arcTurn(value, path, onResidual);
    return {...out, start: U.degrees(start), end: U.degrees((start + sweep + TURN) % TURN), ccw: sweep > 0};
  }
  function quantizeVector(value, kind, path, onResidual, file) {
    let out = value;
    for (let i = 0; i < value.length; i++) {
      const part = value[i];
      path.push(i);
      const next = Array.isArray(part) ? quantizeVector(part, kind, path, onResidual, file) :
        typeof part === "number" ? (kind === "length" ? U.mm : U.degrees)(physical(part, kind, path, onResidual)) : file.asRead(part, file.written(part));
      path.pop();
      if (!Object.is(next, part)) { if (out === value) out = value.slice(); out[i] = next; }
    }
    return out;
  }
  const decodeFields = (value, omit) => decode(value, "", false, true, omit);
  const encodeOpaque = value => encode(value, "", [], undefined, false);
  const decodeOpaque = value => decode(value, "", false, false);
  return Object.freeze({encode, decode, decodeFields, encodeOpaque, decodeOpaque, point, nativeField, quantize, plain});
})();
