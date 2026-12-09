"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// 3D part editing and STEP face snapping (lazy-loaded on first use by view3d.js).
//
// Features:
//   - Move selected components in 3D along the board plane (ray-plane intersection with
//     PCB grid snapping and Alt free-move override), plus Z standoff adjustment.
//   - Rotate selected components in 3D (Space / Shift+Space for 90 deg CCW/CW, arbitrary
//     custom angles, single-part origin or multi-part group centroid rotation).
//   - Flip selected components between Top and Bottom board sides (L key / toolbar / menu),
//     routing through WafflePCBEdit so mirrored footprints, pads, orientation and Z placement
//     stay synchronized with 2D PCB and undo history.
//   - Extract planar faces from STEP B-Rep/mesh bodies (components, board, enclosures) and
//     snap/mate a source STEP face onto a target board or STEP face (antiparallel mate or
//     coplanar flush, solving exact PCB XY/angle and 3D model offset/rotation transforms).
//
// All model edits route through Waffle's standard undoable transaction callback (ctx.edit)
// when attached to the editor, or mutate doc/project directly in headless unit tests.
globalThis.WaffleView3DEdit = (() => {
  const G = globalThis;
  const D2R = Math.PI / 180;
  const R2D = 180 / Math.PI;
  const EPS = 1e-9;
  const Q = 1000; // 1 µm vertex quantization for edge adjacency

  // ------------------------------------------------------------------ vector & matrix math
  const nm = v => Math.round((+v || 0) * 1e6) / 1e6 || 0;
  const deg4 = v => Math.round((+v || 0) * 1e4) / 1e4 || 0;
  const normAngle = a => {
    const r = ((+a || 0) % 360 + 360) % 360;
    const d = deg4(r);
    return d >= 360 ? 0 : d;
  };
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
  const neg = a => [-a[0], -a[1], -a[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len = a => Math.hypot(a[0], a[1], a[2]);
  const unit = a => { const l = len(a); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 1]; };

  // 3x3 row-major matrix helpers (matching step-export.js eulerPlacement convention: R = Rz(c) * Ry(b) * Rx(a)).
  const mat3Mul = (A, B) => {
    const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++)
      out[r][c] = A[r][0] * B[0][c] + A[r][1] * B[1][c] + A[r][2] * B[2][c];
    return out;
  };
  const mat3T = A => [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
  const mat3Vec = (A, v) => [
    A[0][0] * v[0] + A[0][1] * v[1] + A[0][2] * v[2],
    A[1][0] * v[0] + A[1][1] * v[1] + A[1][2] * v[2],
    A[2][0] * v[0] + A[2][1] * v[1] + A[2][2] * v[2]
  ];

  // Extract 3x3 rotation matrix from a column-major 4x4 matrix.
  function mat4ToMat3(M) {
    return [
      [M[0], M[4], M[8]],
      [M[1], M[5], M[9]],
      [M[2], M[6], M[10]]
    ];
  }

  // Exact match to step-export.js eulerPlacement(offset, [rx, ry, rz]): R = Rz(rz) * Ry(ry) * Rx(rx).
  function eulerToMatrix3(rotation = [0, 0, 0]) {
    if (G.WaffleSTEP?.eulerPlacement) {
      return mat4ToMat3(G.WaffleSTEP.eulerPlacement([0, 0, 0], rotation).matrix);
    }
    const [a, b, c] = rotation.map(v => (+v || 0) * D2R);
    const ca = Math.cos(a), sa = Math.sin(a);
    const cb = Math.cos(b), sb = Math.sin(b);
    const cc = Math.cos(c), sc = Math.sin(c);
    return [
      [cc * cb, cc * sb * sa - sc * ca, cc * sb * ca + sc * sa],
      [sc * cb, sc * sb * sa + cc * ca, sc * sb * ca - cc * sa],
      [-sb, cb * sa, cb * ca]
    ];
  }

  // Exact inverse of eulerToMatrix3: recovers [rx, ry, rz] in degrees so eulerToMatrix3(out) === R.
  function matrix3ToEuler(R) {
    const sb = clamp(-R[2][0], -1, 1);
    const b = Math.asin(sb);
    let a, c;
    if (Math.abs(Math.cos(b)) > 1e-6) {
      a = Math.atan2(R[2][1], R[2][2]);
      c = Math.atan2(R[1][0], R[0][0]);
    } else {
      a = 0;
      c = Math.atan2(-R[0][1], R[1][1]);
    }
    const clean = v => {
      const d = deg4(v * R2D);
      return Math.abs(d) < 1e-4 ? 0 : d;
    };
    return [clean(a), clean(b), clean(c)];
  }

  // Shortest-arc 3x3 rotation matrix mapping unit vector nFrom -> nTo.
  function rotationBetween(nFrom, nTo) {
    const a = unit(nFrom), b = unit(nTo);
    const c = clamp(dot(a, b), -1, 1);
    if (c > 1 - 1e-9) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    if (c < -1 + 1e-9) {
      // 180° flip about a clean orthogonal cardinal axis.
      const ref = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      const ax = unit(cross(a, ref));
      const [x, y, z] = ax;
      return [
        [2 * x * x - 1, 2 * x * y, 2 * x * z],
        [2 * y * x, 2 * y * y - 1, 2 * y * z],
        [2 * z * x, 2 * z * y, 2 * z * z - 1]
      ];
    }
    const v = cross(a, b), s = len(v);
    const [kx, ky, kz] = [v[0] / s, v[1] / s, v[2] / s];
    const t = 1 - c;
    return [
      [c + kx * kx * t, kx * ky * t - kz * s, kx * kz * t + ky * s],
      [ky * kx * t + kz * s, c + ky * ky * t, ky * kz * t - kx * s],
      [kz * kx * t - ky * s, kz * ky * t + kx * s, c + kz * kz * t]
    ];
  }

  // ------------------------------------------------------------------ ray-plane & grid math
  function rayPlaneIntersect(o, d, planeOrigin, planeNormal) {
    const n = unit(planeNormal);
    const denom = dot(d, n);
    if (Math.abs(denom) < 1e-6) return null;
    const t = dot(sub(planeOrigin, o), n) / denom;
    if (!(t > 1e-6) || !Number.isFinite(t)) return null;
    return {t, point: add(o, d, t)};
  }

  function boardPlane(side = "Top", thickness = 1.6, zOffset = 0) {
    const base = side === "Bottom" ? 0 : (+thickness || 0);
    return {origin: [0, 0, base + (+zOffset || 0)], normal: [0, 0, 1]};
  }

  function snapToGrid(value, grid, enabled = true) {
    const g = +grid || 0;
    if (!enabled || !(g > 0)) return nm(value);
    return nm(Math.round(value / g) * g);
  }

  // Resolve definitions map from context or project.
  function defsOf(ctx) {
    if (typeof ctx.defsOf === "function") return ctx.defsOf();
    if (ctx.defs instanceof Map) return ctx.defs;
    const p = typeof ctx.currentProject === "function" ? ctx.currentProject() : ctx.project;
    return new Map((p?.library || []).map(d => [d.id, d]));
  }
  function docOf(ctx) {
    return typeof ctx.document === "function" ? ctx.document() : ctx.doc;
  }
  function projectOf(ctx) {
    return typeof ctx.currentProject === "function" ? ctx.currentProject() : ctx.project;
  }
  function selectedParts(doc, ids) {
    const set = ids instanceof Set ? ids : new Set(ids || []);
    return (doc?.items || []).filter(i => i.kind === "part" && set.has(i.id));
  }

  // Compute a 2D PCB move plan from a 3D ray-plane drag (3D Y-up -> PCB Y-down).
  function computeMovePlan(doc, defs, ids, startPoint, currentPoint, opts = {}) {
    const parts = selectedParts(doc, ids);
    if (!parts.length || !startPoint || !currentPoint) return {dx: 0, dy: 0, dz: 0, items: []};
    const dx3 = currentPoint[0] - startPoint[0];
    const dy3 = currentPoint[1] - startPoint[1];
    const rawDx = dx3, rawDy = -dy3;
    const grid = opts.grid != null ? +opts.grid : (+doc.grid || 0);
    const snap = opts.snap !== false && !opts.free && grid > 0;
    const anchor = (opts.anchorId && parts.find(p => p.id === opts.anchorId)) || parts[0];
    let dx, dy;
    if (snap) {
      if (opts.snapDelta) {
        dx = snapToGrid(rawDx, grid, true);
        dy = snapToGrid(rawDy, grid, true);
      } else {
        const tx = snapToGrid(anchor.x + rawDx, grid, true);
        const ty = snapToGrid(anchor.y + rawDy, grid, true);
        dx = nm(tx - anchor.x);
        dy = nm(ty - anchor.y);
      }
    } else {
      dx = nm(rawDx);
      dy = nm(rawDy);
    }
    return {
      dx, dy, dz: 0,
      dx3: dx, dy3: -dy,
      snapped: snap,
      grid: snap ? grid : 0,
      items: parts.map(p => ({id: p.id, ref: p.ref, fromX: p.x, fromY: p.y, toX: nm(p.x + dx), toY: nm(p.y + dy)}))
    };
  }

  // Compute a vertical Z standoff adjustment from a vertical 3D drag.
  function computeZMovePlan(doc, defs, ids, startPoint, currentPoint, opts = {}) {
    const parts = selectedParts(doc, ids);
    if (!parts.length || !startPoint || !currentPoint) return {dz: 0, items: []};
    const rawDz = currentPoint[2] - startPoint[2];
    const grid = opts.grid != null ? +opts.grid : (+doc.grid || 0);
    const snap = opts.snap !== false && !opts.free && grid > 0;
    const dz = snap ? snapToGrid(rawDz, grid, true) : nm(rawDz);
    return {
      dx: 0, dy: 0, dz,
      snapped: snap,
      items: parts.map(p => ({id: p.id, ref: p.ref, dzWorld: dz, side: p.layer === "Bottom" ? "Bottom" : "Top"}))
    };
  }

  // Compute a rotation plan for one or more parts.
  function rotatePlan(doc, defs, ids, deltaDeg, opts = {}) {
    const parts = selectedParts(doc, ids);
    if (!parts.length) return {about: "each", delta: 0, parts: []};
    const absolute = !!opts.absolute;
    const about = opts.about || (parts.length > 1 && !absolute ? "center" : "each");
    const delta = +deltaDeg || 0;
    let cx = 0, cy = 0;
    if (about === "center" && parts.length > 1) {
      const xs = parts.map(p => p.x), ys = parts.map(p => p.y);
      cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    }
    const rad = delta * D2R, c = Math.cos(rad), s = Math.sin(rad);
    return {
      about, delta: deg4(delta), absolute, center: [nm(cx), nm(cy)],
      parts: parts.map(p => {
        const toAngle = absolute ? normAngle(delta) : normAngle((p.angle || 0) + delta);
        let toX = p.x, toY = p.y;
        if (about === "center" && parts.length > 1 && !absolute) {
          const rx = p.x - cx, ry = p.y - cy;
          toX = nm(cx + rx * c - ry * s);
          toY = nm(cy + rx * s + ry * c);
        }
        return {id: p.id, ref: p.ref, from: {x: p.x, y: p.y, angle: p.angle || 0}, to: {x: toX, y: toY, angle: toAngle}};
      })
    };
  }

  // ------------------------------------------------------------------ model 3D offset helpers
  function hasAdjustable3DModel(part, def) {
    return !!(part?.model3d || def?.model3d || def?.footprint?.model3d || part?.bodies3d?.length || def?.footprint?.bodies3d?.length);
  }

  function bodySideSign(part, body) {
    const ownerSide = part?.layer === "Bottom" ? "Bottom" : "Top";
    const bodyOwnerSide = body?.ownerSide || "Top";
    const flipped = ownerSide !== bodyOwnerSide;
    const rawSide = body?.side || "Top";
    const effectiveSide = flipped ? (rawSide === "Bottom" ? "Top" : "Bottom") : rawSide;
    return effectiveSide === "Bottom" ? -1 : 1;
  }

  function hasOwnModel3dPayload(m3, defM3) {
    if (!m3) return false;
    if (m3.stepText || m3.sha256 || m3.model) return true;
    if (m3.file && (/^\$\{KICAD[0-9]*_3DMODEL_DIR\}/i.test(m3.file) || (!defM3?.model && !defM3?.stepText && !defM3?.sha256))) return true;
    return false;
  }

  function resolvedModel3d(part, def) {
    const defM3 = def?.model3d || def?.footprint?.model3d || null;
    const own = part?.model3d || null;
    if (own && defM3 && !hasOwnModel3dPayload(own, defM3)) return {...defM3, ...own};
    return own || defM3;
  }

  // Clone a component's inherited model3d or bodies3d onto the instance so edits affect only that instance.
  // For Format 2 native STEP models (owned by def.id), keep only transform overrides on part.model3d so
  // step-export.js preserves def.id ownership for folder.readModel verification.
  function ensureOwnModel3d(part, def) {
    const src = def?.model3d || def?.footprint?.model3d;
    if (part.model3d) {
      const base = src && !hasOwnModel3dPayload(part.model3d, src) ? src : null;
      const offSrc = Array.isArray(part.model3d.offset) ? part.model3d.offset : base?.offset;
      const rotSrc = Array.isArray(part.model3d.rotation) ? part.model3d.rotation : base?.rotation;
      part.model3d = {
        ...part.model3d,
        offset: Array.isArray(offSrc) ? offSrc.slice(0, 3).map(v => +v || 0) : [0, 0, 0],
        rotation: Array.isArray(rotSrc) ? rotSrc.slice(0, 3).map(v => +v || 0) : [0, 0, 0]
      };
      return part.model3d;
    }
    if (!src) return null;
    const offset = Array.isArray(src.offset) ? src.offset.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
    const rotation = Array.isArray(src.rotation) ? src.rotation.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
    if (src.model && !src.stepText && !src.zlib) {
      part.model3d = {offset, rotation};
      return part.model3d;
    }
    part.model3d = {...src, offset, rotation};
    return part.model3d;
  }

  function ensureOwnBodies3d(doc, part, def, state) {
    const fp = def?.footprint;
    if (!part.bodies3d?.length) {
      if (!fp?.bodies3d?.length) return null;
      part.bodies3d = fp.bodies3d.map(b => ({
        ...b,
        at: Array.isArray(b.at) ? b.at.slice() : [0, 0],
        rotation: Array.isArray(b.rotation) ? b.rotation.slice() : [0, 0, 0]
      }));
      // Copy only inline STEP body assets onto doc.bodyModels; leave Format 2 native assets (asset.model)
      // on fp.bodyModels so def.id remains their verified owner in folder.readModel.
      if (fp.bodyModels?.length) {
        const inlineAssets = fp.bodyModels.filter(a => a && (a.zlib || a.stepText));
        if (inlineAssets.length) {
          doc.bodyModels ||= [];
          const have = new Set(doc.bodyModels.map(a => a.id));
          for (const asset of inlineAssets) {
            if (!have.has(asset.id)) {
              doc.bodyModels.push({...asset});
              have.add(asset.id);
              if (state) state.bodyModelsChanged = true;
            }
          }
        }
      }
    } else {
      part.bodies3d = part.bodies3d.map(b => ({
        ...b,
        at: Array.isArray(b.at) ? b.at.slice() : [0, 0],
        rotation: Array.isArray(b.rotation) ? b.rotation.slice() : [0, 0, 0]
      }));
    }
    return part.bodies3d;
  }

  function readPartStandoff(part, def) {
    const m3 = resolvedModel3d(part, def);
    if (m3) return +m3.offset?.[2] || 0;
    const bodies = part?.bodies3d?.length ? part.bodies3d : def?.footprint?.bodies3d;
    const stepBody = bodies?.find(b => b.type === "step") || bodies?.[0];
    if (stepBody) return +stepBody.dz || 0;
    return null;
  }

  function applyLocalZDelta(doc, part, def, dzWorld, opts = {}) {
    const side = part.layer === "Bottom" ? "Bottom" : "Top";
    const sideSign = side === "Bottom" ? -1 : 1;
    const dzLocal = dzWorld * sideSign;
    const m3 = ensureOwnModel3d(part, def);
    if (m3) {
      m3.offset[2] = opts.absolute ? nm(dzWorld) : nm((m3.offset[2] || 0) + dzLocal);
      return true;
    }
    const bodies = ensureOwnBodies3d(doc, part, def, opts.state);
    if (bodies?.length) {
      for (const b of bodies) {
        const bDz = dzWorld * bodySideSign(part, b);
        if (b.type === "step") {
          b.dz = opts.absolute ? nm(dzWorld) : nm((b.dz || 0) + bDz);
        } else if (typeof b.minZ === "number" && typeof b.maxZ === "number") {
          const shift = opts.absolute ? nm(dzWorld - b.minZ) : nm(bDz);
          b.minZ = nm(b.minZ + shift);
          b.maxZ = nm(b.maxZ + shift);
        }
      }
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ undoable model edits
  function runEdit(ctx, fn, label, touchedFn) {
    if (typeof ctx.edit === "function") return ctx.edit(fn, label, touchedFn);
    fn();
    return true;
  }

  function guardLocked(ctx, doc, ids, label) {
    if (typeof ctx.guardLocked === "function") return ctx.guardLocked(ids, label);
    const locked = selectedParts(doc, ids).filter(p => p.locked === true);
    if (!locked.length) return true;
    ctx.info?.(locked.length === 1
      ? (locked[0].ref || "Component") + " is locked — unlock in Inspector"
      : locked.length + " objects are locked — unlock in Inspector");
    return false;
  }

  function transformPartInDoc(doc, defs, part, props, opts = {}) {
    const def = defs.get(part.def);
    if (G.Waffle?.transformPart && def) {
      return G.Waffle.transformPart(doc, part, def, props, undefined, {defs, avoidPinShorts: true, ...opts});
    }
    if (props.x != null) part.x = props.x;
    if (props.y != null) part.y = props.y;
    if (props.angle != null) part.angle = normAngle(props.angle);
    return [part];
  }

  function moveParts(ctx, ids, dx, dy, opts = {}) {
    const doc = docOf(ctx), defs = defsOf(ctx);
    const parts = selectedParts(doc, ids);
    if (!parts.length) return {ok: false, changed: [], message: "Select components to move."};
    const ddx = nm(dx), ddy = nm(dy), ddz = nm(opts.dz || 0);
    if (!ddx && !ddy && !ddz) return {ok: false, changed: [], message: "No movement."};
    if (!ddx && !ddy && ddz && !parts.some(p => hasAdjustable3DModel(p, defs.get(p.def)))) {
      return {ok: false, changed: [], message: "Z standoff requires a 3D model or STEP body (generated boxes sit flush on the board)."};
    }
    if (!guardLocked(ctx, doc, parts.map(p => p.id), "Move in 3D")) return {ok: false, changed: [], locked: true};
    let moved = [];
    const state = {bodyModelsChanged: false};
    const ok = runEdit(ctx, () => {
      const liveParts = selectedParts(doc, parts.map(p => p.id));
      const changed = [];
      for (const p of liveParts) {
        if (ddx || ddy) {
          changed.push(...transformPartInDoc(doc, defs, p, {x: nm(p.x + ddx), y: nm(p.y + ddy)}));
        }
        if (ddz && applyLocalZDelta(doc, p, defs.get(p.def), ddz, {absolute: false, state})) {
          if (!changed.includes(p)) changed.push(p);
        }
      }
      if (typeof ctx.afterFlip === "function") changed.push(...(ctx.afterFlip(liveParts.map(p => p.id)) || []));
      moved = changed;
    }, opts.label || "Move parts in 3D", () => state.bodyModelsChanged ? undefined : [{doc, items: moved, library: false}]);
    return {ok: !!ok, changed: moved, dx: ddx, dy: ddy, dz: ddz};
  }

  function setPartStandoff(ctx, ids, standoffZ, opts = {}) {
    const doc = docOf(ctx), defs = defsOf(ctx);
    const parts = selectedParts(doc, ids);
    if (!parts.length) return {ok: false, changed: [], message: "Select a component with a 3D model."};
    if (!parts.some(p => hasAdjustable3DModel(p, defs.get(p.def)))) {
      return {ok: false, updated: 0, changed: [], message: "Select a component with a 3D model or STEP body to adjust standoff."};
    }
    if (!guardLocked(ctx, doc, parts.map(p => p.id), "Set 3D standoff")) return {ok: false, changed: [], locked: true};
    let updated = 0, changed = [];
    const state = {bodyModelsChanged: false};
    const ok = runEdit(ctx, () => {
      const liveParts = selectedParts(doc, parts.map(p => p.id));
      for (const p of liveParts) {
        if (applyLocalZDelta(doc, p, defs.get(p.def), +standoffZ || 0, {absolute: opts.absolute !== false, state})) {
          updated++;
          changed.push(p);
        }
      }
    }, opts.label || "Adjust 3D standoff", () => state.bodyModelsChanged ? undefined : [{doc, items: changed, library: false}]);
    return {ok: !!ok && updated > 0, updated, changed};
  }

  function rotateParts(ctx, ids, deltaDeg, opts = {}) {
    const doc = docOf(ctx), defs = defsOf(ctx);
    const plan = rotatePlan(doc, defs, ids, deltaDeg, opts);
    if (!plan.parts.length) return {ok: false, changed: [], message: "Select components to rotate."};
    if (!guardLocked(ctx, doc, plan.parts.map(p => p.id), "Rotate in 3D")) return {ok: false, changed: [], locked: true};
    let moved = [];
    const ok = runEdit(ctx, () => {
      const changed = [];
      for (const step of plan.parts) {
        const p = doc.items.find(i => i.id === step.id);
        if (!p) continue;
        changed.push(...transformPartInDoc(doc, defs, p, {x: step.to.x, y: step.to.y, angle: step.to.angle}));
      }
      if (typeof ctx.afterFlip === "function") changed.push(...(ctx.afterFlip(plan.parts.map(p => p.id)) || []));
      moved = changed;
    }, opts.label || "Rotate parts in 3D", () => [{doc, items: moved, library: false}]);
    return {ok: !!ok, changed: moved, plan};
  }

  function flipParts(ctx, ids, opts = {}) {
    const doc = docOf(ctx), project = projectOf(ctx), defs = defsOf(ctx);
    const parts = selectedParts(doc, ids);
    if (!parts.length) return {ok: false, changed: [], message: "Select components to flip."};
    if (!guardLocked(ctx, doc, parts.map(p => p.id), "Flip in 3D")) return {ok: false, changed: [], locked: true};
    const PE = G.WafflePCBEdit;
    let changed = [], side = null;
    const ok = runEdit(ctx, () => {
      if (PE?.flipPlan && PE?.applyFlip) {
        const plan = PE.flipPlan(doc, defs, parts.map(p => p.id), opts);
        const flipped = PE.applyFlip(doc, project, plan, defs);
        side = plan.parts[0]?.to.side || null;
        changed = flipped.concat(ctx.afterFlip?.(flipped.map(p => p.id)) || []);
      } else {
        const live = selectedParts(doc, parts.map(p => p.id));
        for (const p of live) {
          const toBottom = p.layer !== "Bottom";
          if (toBottom) p.layer = "Bottom"; else delete p.layer;
          p.angle = normAngle(-(p.angle || 0));
          if (!side) side = toBottom ? "Bottom" : "Top";
          changed.push(p);
        }
      }
    }, opts.label || "Flip parts in 3D", () => [{doc, items: changed, library: true}]);
    return {ok: !!ok, changed, side};
  }

  // ------------------------------------------------------------------ STEP planar face extraction
  const vkey = (x, y, z) => Math.round(x * Q) + "," + Math.round(y * Q) + "," + Math.round(z * Q);
  const edgeKey = (a, b) => (a < b ? a + "|" + b : b + "|" + a);

  // Transform a mesh's positions into world coordinates (Float64Array).
  function worldPositions(positions, matrix) {
    const out = new Float64Array(positions.length);
    if (!matrix) {
      for (let i = 0; i < positions.length; i++) out[i] = positions[i];
      return out;
    }
    const m = matrix;
    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i], y = positions[i + 1], z = positions[i + 2];
      out[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
      out[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      out[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    return out;
  }

  function basisForNormal(n) {
    const ax = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const u = unit(cross(ax, n));
    const v = cross(n, u);
    return {u, v, n};
  }

  function simplifyLoop2D(loop) {
    if (loop.length < 3) return loop;
    const out = [];
    for (let i = 0; i < loop.length; i++) {
      const a = loop[(i + loop.length - 1) % loop.length];
      const b = loop[i];
      const c = loop[(i + 1) % loop.length];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      const span = Math.max(1, Math.hypot(c[0] - a[0], c[1] - a[1]));
      if (Math.abs(cr) > 1e-6 * span) out.push(b);
    }
    return out.length >= 3 ? out : loop;
  }

  function area2D(loop) {
    let a = 0;
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i], q = loop[(i + 1) % loop.length];
      a += p[0] * q[1] - q[0] * p[1];
    }
    return a / 2;
  }

  // Chain boundary edges (in 3D, on plane of face) into closed simplified 3D polygon loops.
  function clusterBoundaryLoops(triIndices, tris, W, basis, centroid) {
    const edgeCount = new Map();
    const directed = [];
    for (const ti of triIndices) {
      const base = ti * 3;
      const idx = [tris[base], tris[base + 1], tris[base + 2]];
      const keys = idx.map(vi => vkey(W[vi * 3], W[vi * 3 + 1], W[vi * 3 + 2]));
      for (let e = 0; e < 3; e++) {
        const a = idx[e], b = idx[(e + 1) % 3];
        const ka = keys[e], kb = keys[(e + 1) % 3];
        if (ka === kb) continue;
        const ek = edgeKey(ka, kb);
        edgeCount.set(ek, (edgeCount.get(ek) || 0) + 1);
        directed.push({a, b, ka, kb, ek});
      }
    }
    const from = new Map();
    const boundaryEdges = [];
    for (const seg of directed) {
      if (edgeCount.get(seg.ek) !== 1) continue;
      boundaryEdges.push(seg);
      const list = from.get(seg.ka);
      if (list) list.push(seg); else from.set(seg.ka, [seg]);
    }
    const used = new Set(), loops3D = [];
    const {u, v, n} = basis;
    const planeD = dot(centroid, n);
    const to2 = vi => {
      const p = [W[vi * 3] - centroid[0], W[vi * 3 + 1] - centroid[1], W[vi * 3 + 2] - centroid[2]];
      return [dot(p, u), dot(p, v)];
    };
    const to3 = q => {
      const p = add(add(centroid, u, q[0]), v, q[1]);
      // Project precisely onto face plane.
      const corr = planeD - dot(p, n);
      return add(p, n, corr);
    };
    for (const start of boundaryEdges) {
      if (used.has(start)) continue;
      used.add(start);
      const ring = [to2(start.a)];
      let cur = start, guard = 0;
      while (guard++ < boundaryEdges.length + 2) {
        if (cur.kb === start.ka) break;
        ring.push(to2(cur.b));
        const next = (from.get(cur.kb) || []).find(s => !used.has(s));
        if (!next) { ring.length = 0; break; }
        used.add(next);
        cur = next;
      }
      if (ring.length >= 3) {
        const simp = simplifyLoop2D(ring);
        loops3D.push({area: Math.abs(area2D(simp)), points: simp.map(to3)});
      }
    }
    loops3D.sort((a, b) => b.area - a.area);
    return loops3D.map(l => l.points);
  }

  // Build planar face summary from a set of triangle indices sharing world positions W and index array I.
  function buildFaceFromCluster(triList, W, I, owner, computeLoops = true) {
    let areaSum = 0, nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
    const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const ti of triList) {
      const i0 = I[ti * 3] * 3, i1 = I[ti * 3 + 1] * 3, i2 = I[ti * 3 + 2] * 3;
      const ax = W[i0], ay = W[i0 + 1], az = W[i0 + 2];
      const bx = W[i1], by = W[i1 + 1], bz = W[i1 + 2];
      const dx = W[i2], dy = W[i2 + 1], dz = W[i2 + 2];
      const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      const e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
      const tx = e1y * e2z - e1z * e2y, ty = e1z * e2x - e1x * e2z, tz = e1x * e2y - e1y * e2x;
      const l = Math.hypot(tx, ty, tz);
      if (l <= 1e-12) continue;
      const a = l * 0.5;
      areaSum += a;
      nx += tx; ny += ty; nz += tz;
      cx += (ax + bx + dx) / 3 * a;
      cy += (ay + by + dy) / 3 * a;
      cz += (az + bz + dz) / 3 * a;
      for (const [px, py, pz] of [[ax, ay, az], [bx, by, bz], [dx, dy, dz]]) {
        if (px < bounds[0]) bounds[0] = px; if (py < bounds[1]) bounds[1] = py; if (pz < bounds[2]) bounds[2] = pz;
        if (px > bounds[3]) bounds[3] = px; if (py > bounds[4]) bounds[4] = py; if (pz > bounds[5]) bounds[5] = pz;
      }
    }
    if (areaSum <= 1e-10) return null;
    const normal = unit([nx, ny, nz]);
    const centroid = [cx / areaSum, cy / areaSum, cz / areaSum];
    const d = dot(normal, centroid);
    const basis = basisForNormal(normal);
    const loops = computeLoops ? clusterBoundaryLoops(triList, I, W, basis, centroid) : [];
    return {
      normal, d, centroid,
      area: Math.round(areaSum * 1e4) / 1e4,
      bounds,
      basis,
      boundary: loops[0] || [],
      loops,
      triangles: triList.length,
      owner: owner || null
    };
  }

  // Normalize mesh input (scene instance, raw mesh, or array of meshes/instances) into [{W, I, owner}].
  function normalizeMeshSources(source, matrix) {
    if (!source) return [];
    if (Array.isArray(source)) return source.flatMap(s => normalizeMeshSources(s, matrix));
    if (source.batch && source.matrix) {
      const owner = {kind: source.kind || "component", id: source.id || null, ref: source.ref || source.name || "", side: source.side || null, name: source.name || source.ref || ""};
      return [{W: worldPositions(source.batch.positions, source.matrix), I: source.batch.indices, owner, inst: source}];
    }
    if (source.parts && Array.isArray(source.parts)) {
      return source.parts.flatMap(p => normalizeMeshSources(p, matrix || p.matrix));
    }
    if (source.positions && source.indices) {
      const M = matrix || source.matrix || null;
      const owner = source.owner || {kind: source.kind || "step", id: source.id || null, ref: source.ref || source.name || "", side: source.side || null, name: source.name || ""};
      return [{W: worldPositions(source.positions, M), I: source.indices, owner, inst: null}];
    }
    return [];
  }

  // Extract all connected planar faces from a mesh, scene instance, or tessellated STEP result.
  function extractPlanarFaces(source, opts = {}) {
    const normalCos = opts.normalCos ?? 0.999; // ~2.56 deg
    const planeTol = opts.planeTol ?? 1e-3;    // 1 µm coplanarity tolerance
    const minArea = opts.minArea ?? 1e-4;
    const computeLoops = opts.loops !== false;
    const chunks = normalizeMeshSources(source, opts.matrix);
    const faces = [];

    for (const chunk of chunks) {
      const {W, I, owner} = chunk;
      const triCount = (I.length / 3) | 0;
      if (!triCount) continue;
      const triN = new Float64Array(triCount * 3);
      const triD = new Float64Array(triCount);
      const triValid = new Uint8Array(triCount);
      const edgeTris = new Map();

      for (let t = 0; t < triCount; t++) {
        const i0 = I[t * 3] * 3, i1 = I[t * 3 + 1] * 3, i2 = I[t * 3 + 2] * 3;
        const ax = W[i0], ay = W[i0 + 1], az = W[i0 + 2];
        const bx = W[i1], by = W[i1 + 1], bz = W[i1 + 2];
        const cx = W[i2], cy = W[i2 + 1], cz = W[i2 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
        const l = Math.hypot(nx, ny, nz);
        if (l <= 1e-11) continue;
        const inv = 1 / l;
        const ux = nx * inv, uy = ny * inv, uz = nz * inv;
        triN[t * 3] = ux; triN[t * 3 + 1] = uy; triN[t * 3 + 2] = uz;
        triD[t] = ux * ax + uy * ay + uz * az;
        triValid[t] = 1;

        const k0 = vkey(ax, ay, az), k1 = vkey(bx, by, bz), k2 = vkey(cx, cy, cz);
        for (const ek of [edgeKey(k0, k1), edgeKey(k1, k2), edgeKey(k2, k0)]) {
          const list = edgeTris.get(ek);
          if (list) list.push(t); else edgeTris.set(ek, [t]);
        }
      }

      // Build triangle adjacency list across shared edges.
      const adj = Array.from({length: triCount}, () => []);
      for (const list of edgeTris.values()) {
        if (list.length < 2) continue;
        for (let i = 0; i < list.length; i++) {
          for (let j = i + 1; j < list.length; j++) {
            adj[list[i]].push(list[j]);
            adj[list[j]].push(list[i]);
          }
        }
      }

      const visited = new Uint8Array(triCount);
      for (let seed = 0; seed < triCount; seed++) {
        if (!triValid[seed] || visited[seed]) continue;
        visited[seed] = 1;
        const snx = triN[seed * 3], sny = triN[seed * 3 + 1], snz = triN[seed * 3 + 2], sd = triD[seed];
        const cluster = [seed];
        const queue = [seed];
        while (queue.length) {
          const cur = queue.pop();
          for (const nb of adj[cur]) {
            if (visited[nb] || !triValid[nb]) continue;
            const dp = snx * triN[nb * 3] + sny * triN[nb * 3 + 1] + snz * triN[nb * 3 + 2];
            if (dp < normalCos) continue;
            // Verify all three vertices of nb lie within planeTol of the seed plane.
            const b0 = I[nb * 3] * 3, b1 = I[nb * 3 + 1] * 3, b2 = I[nb * 3 + 2] * 3;
            if (Math.abs(snx * W[b0] + sny * W[b0 + 1] + snz * W[b0 + 2] - sd) > planeTol) continue;
            if (Math.abs(snx * W[b1] + sny * W[b1 + 1] + snz * W[b1 + 2] - sd) > planeTol) continue;
            if (Math.abs(snx * W[b2] + sny * W[b2 + 1] + snz * W[b2 + 2] - sd) > planeTol) continue;
            visited[nb] = 1;
            cluster.push(nb);
            queue.push(nb);
          }
        }
        const face = buildFaceFromCluster(cluster, W, I, owner, computeLoops);
        if (face && face.area >= minArea) faces.push(face);
      }
    }
    faces.sort((a, b) => b.area - a.area);
    return faces;
  }

  // Direct helper: tessellate STEP text via WaffleSTEPImport and extract planar faces.
  function extractPlanarFacesFromStep(stepText, matrix, opts = {}) {
    const SI = G.WaffleSTEPImport;
    if (!SI) throw Error("STEP face extraction needs WaffleSTEPImport (step-import.js).");
    const res = typeof stepText === "string" ? SI.tessellate(stepText) : stepText;
    if (!res?.parts?.length) return [];
    return extractPlanarFaces(res, {...opts, matrix});
  }

  const instFaceCache = new WeakMap();

  function sameMatrix(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function mat3DetSign(m) {
    if (!m) return 1;
    const d = m[0] * (m[5] * m[10] - m[6] * m[9])
      - m[4] * (m[1] * m[10] - m[2] * m[9])
      + m[8] * (m[1] * m[6] - m[2] * m[5]);
    return d < 0 ? -1 : 1;
  }

  function triFrontFacing(P, i0, i1, i2, dir, detSign) {
    const ax = P[i0 * 3], ay = P[i0 * 3 + 1], az = P[i0 * 3 + 2];
    const e1x = P[i1 * 3] - ax, e1y = P[i1 * 3 + 1] - ay, e1z = P[i1 * 3 + 2] - az;
    const e2x = P[i2 * 3] - ax, e2y = P[i2 * 3 + 1] - ay, e2z = P[i2 * 3 + 2] - az;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    return (nx * dir[0] + ny * dir[1] + nz * dir[2]) * detSign < 0;
  }

  function cachedInstWorld(inst, normalCos, planeTol) {
    let entry = instFaceCache.get(inst);
    if (!entry || !sameMatrix(entry.m, inst.matrix)) {
      entry = {
        m: inst.matrix ? Float32Array.from(inst.matrix) : null,
        W: worldPositions(inst.batch.positions, inst.matrix),
        normalCos,
        planeTol,
        faces: new Map()
      };
      instFaceCache.set(inst, entry);
    } else if (entry.normalCos !== normalCos || entry.planeTol !== planeTol) {
      entry.normalCos = normalCos;
      entry.planeTol = planeTol;
      entry.faces.clear();
    }
    return entry;
  }

  // Fast single-face picking along a 3D world ray on a Waffle3D scene.
  function pickFace(scene, o, d, opts = {}) {
    if (!scene?.batches?.length) return null;
    const M3D = G.Waffle3D?.math;
    if (!M3D?.rayBox || !M3D?.rayTri) return null;
    const {rayBox, rayTri} = M3D;
    const A3D = G.WaffleGeometry.affine3D;
    const visible = opts.visible || (() => true);
    const clip = opts.clip || null;
    const cullBack = !clip && opts.cullBackFaces !== false;
    const allowedKinds = opts.kinds || new Set(["component", "board", "stiffener", "enclosure", "preview"]);
    const keepClip = t => { if (!clip) return true; const p = add(o, d, t); return dot(p, clip.n) <= clip.d + 1e-9; };

    let best = {t: Infinity, inst: null, tri: -1};
    for (const b of scene.batches) {
      if (!allowedKinds.has(b.kind)) continue;
      for (const inst of b.instances) {
        if (!visible(inst)) continue;
        if (opts.onlyId && inst.id !== opts.onlyId) continue;
        if (opts.excludeId && inst.id === opts.excludeId) continue;
        if (!(rayBox(o, d, inst.box) < best.t)) continue;
        const P = inst.batch.positions, I = inst.batch.indices;
        const detSign = cullBack ? mat3DetSign(inst.matrix) : 1;
        const useInv = !!(inst.inv && (b.kind === "component" || !isIdentity(inst.matrix)));
        const lo = useInv ? A3D.point(inst.inv, o) : o;
        const ldRaw = useInv ? A3D.direction(inst.inv, d) : d;
        const l = len(ldRaw);
        if (!(l > 1e-12)) continue;
        const dir = [ldRaw[0] / l, ldRaw[1] / l, ldRaw[2] / l], sc = 1 / l;
        for (let i = 0; i < I.length; i += 3) {
          const i0 = I[i], i1 = I[i + 1], i2 = I[i + 2];
          const t = rayTri(lo, dir, P, i0, i1, i2) * sc;
          if (t < best.t && keepClip(t) && (!cullBack || triFrontFacing(P, i0, i1, i2, dir, detSign))) {
            best = {t, inst, tri: i / 3};
          }
        }
      }
    }
    if (!best.inst || best.tri < 0) return null;

    // Extract the single connected planar face containing best.tri (cached per instance & matrix).
    const inst = best.inst;
    const normalCos = opts.normalCos ?? 0.998;
    const planeTol = opts.planeTol ?? 2e-3;
    const entry = cachedInstWorld(inst, normalCos, planeTol);
    const W = entry.W;
    const I = inst.batch.indices;
    const tSeed = best.tri;
    const i0 = I[tSeed * 3] * 3, i1 = I[tSeed * 3 + 1] * 3, i2 = I[tSeed * 3 + 2] * 3;
    const seedCross = cross(
      [W[i1] - W[i0], W[i1 + 1] - W[i0 + 1], W[i1 + 2] - W[i0 + 2]],
      [W[i2] - W[i0], W[i2 + 1] - W[i0 + 1], W[i2 + 2] - W[i0 + 2]]
    );
    const seedLen = len(seedCross);
    if (seedLen <= 1e-11) return null;
    const seedN = [seedCross[0] / seedLen, seedCross[1] / seedLen, seedCross[2] / seedLen];
    if (cullBack && dot(seedN, d) >= 0) return null;

    const hitPoint = add(o, d, best.t);
    const cachedFace = entry.faces.get(tSeed);
    if (cachedFace) return {t: best.t, point: hitPoint, inst, face: cachedFace};

    const seedD = dot(seedN, [W[i0], W[i0 + 1], W[i0 + 2]]);

    // Collect only triangles coplanar with the hit triangle, then flood-fill from tSeed.
    const triCount = (I.length / 3) | 0;
    const edgeTris = new Map();
    for (let t = 0; t < triCount; t++) {
      const a0 = I[t * 3] * 3, a1 = I[t * 3 + 1] * 3, a2 = I[t * 3 + 2] * 3;
      if (Math.abs(seedN[0] * W[a0] + seedN[1] * W[a0 + 1] + seedN[2] * W[a0 + 2] - seedD) > planeTol) continue;
      if (Math.abs(seedN[0] * W[a1] + seedN[1] * W[a1 + 1] + seedN[2] * W[a1 + 2] - seedD) > planeTol) continue;
      if (Math.abs(seedN[0] * W[a2] + seedN[1] * W[a2 + 1] + seedN[2] * W[a2 + 2] - seedD) > planeTol) continue;
      const e1 = [W[a1] - W[a0], W[a1 + 1] - W[a0 + 1], W[a1 + 2] - W[a0 + 2]];
      const e2 = [W[a2] - W[a0], W[a2 + 1] - W[a0 + 1], W[a2 + 2] - W[a0 + 2]];
      const n = cross(e1, e2), l = len(n);
      if (l <= 1e-11 || dot(n, seedN) / l < normalCos) continue;
      const k0 = vkey(W[a0], W[a0 + 1], W[a0 + 2]);
      const k1 = vkey(W[a1], W[a1 + 1], W[a1 + 2]);
      const k2 = vkey(W[a2], W[a2 + 1], W[a2 + 2]);
      for (const ek of [edgeKey(k0, k1), edgeKey(k1, k2), edgeKey(k2, k0)]) {
        const list = edgeTris.get(ek);
        if (list) list.push(t); else edgeTris.set(ek, [t]);
      }
    }
    const adj = new Map();
    for (const list of edgeTris.values()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i++) {
        let aList = adj.get(list[i]);
        if (!aList) { aList = []; adj.set(list[i], aList); }
        for (let j = 0; j < list.length; j++) if (i !== j) aList.push(list[j]);
      }
    }
    const seen = new Set([tSeed]), cluster = [tSeed], q = [tSeed];
    while (q.length) {
      const cur = q.pop();
      for (const nb of adj.get(cur) || []) {
        if (seen.has(nb)) continue;
        seen.add(nb); cluster.push(nb); q.push(nb);
      }
    }
    const owner = {kind: inst.kind, id: inst.id || null, ref: inst.ref || inst.name || "", side: inst.side || null, name: inst.name || inst.ref || ""};
    const face = buildFaceFromCluster(cluster, W, I, owner, true);
    if (!face) return null;
    for (const ti of cluster) entry.faces.set(ti, face);
    return {t: best.t, point: hitPoint, inst, face};
  }

  function isIdentity(m) {
    if (!m) return true;
    for (let i = 0; i < 16; i++) if (Math.abs(m[i] - (i % 5 === 0 ? 1 : 0)) > 1e-6) return false;
    return true;
  }

  // ------------------------------------------------------------------ face-to-face snap / mate
  // Compute component seating elevation matching step-export.js:603-608 (outer copper foil for SMD pads).
  function computeSeatingZ(doc, defs, item, def, thickness = 1.6, sideOverride, geometryView) {
    const side = sideOverride || (item?.layer === "Bottom" ? "Bottom" : "Top");
    const bare = side === "Top" ? (+thickness || 1.6) : 0;
    const material = G.WaffleGeometryMaterial, land = G.WaffleResolvedLand, PCB = G.WafflePCBAppearance;
    const fp = def?.footprint;
    if (!material || !land || !PCB || !doc || !fp?.pads?.length) return bare;
    if (doc.stackup?.bends?.length || doc.stackup?.regions?.length) return bare;
    let datum = null;
    try {
      datum = geometryView ? material.datumFromLayers(geometryView.layers) : material.datum(doc, defs);
    } catch { return bare; }
    const foil = datum?.copper?.get(side);
    if (!foil) return bare;
    const copperLayers = [...datum.copper.keys()];
    if (!fp.pads.some(pad => PCB.onLayer(PCB.padLayer(item, pad), side, pad) && land.film(pad, side, copperLayers))) return bare;
    return side === "Top" ? foil[1] : foil[0];
  }

  // Compute the outer placement frame matching step-export.js for a component item.
  function ownerPlacementFrame(item, def, thickness = 1.6, seatingZOpt, partCtx) {
    const side = item.layer === "Bottom" ? "Bottom" : "Top";
    const theta = -(item.angle || 0) * D2R;
    const ref = [Math.cos(theta), Math.sin(theta), 0];
    const m3 = resolvedModel3d(item, def);
    const flip = m3?.flip === "y" ? "y" : "x";
    const axis = side === "Top" ? [0, 0, 1] : [0, 0, -1];
    const rd = side === "Top" || flip === "x" ? ref : [-ref[0], -ref[1], 0];
    const yAxis = cross(axis, rd);
    const sz = seatingZOpt != null
      ? seatingZOpt
      : (typeof partCtx?.seatingZOf === "function" ? partCtx.seatingZOf(item.id, side) : null)
        ?? computeSeatingZ(partCtx?.doc, partCtx?.defs, item, def, thickness, side, partCtx?.geometryView);
    // 3x3 row-major rotation whose columns are [rd, yAxis, axis]
    const R = [
      [rd[0], yAxis[0], axis[0]],
      [rd[1], yAxis[1], axis[1]],
      [rd[2], yAxis[2], axis[2]]
    ];
    return {origin: [item.x, -item.y, sz], R, side, seatingZ: sz};
  }

  // Compute the outer placement frame matching step-export.js:648-674 for an individual bodies3d STEP body.
  function bodyPlacementFrame(item, body, def, thickness = 1.6, partCtx) {
    const ownerBottom = item.layer === "Bottom";
    const ownerSide = body.ownerSide || "Top";
    const flipped = (ownerBottom ? "Bottom" : "Top") !== ownerSide;
    const sign = flipped ? -1 : 1;
    const rawSide = body.side || "Top";
    const side = flipped ? (rawSide === "Bottom" ? "Top" : "Bottom") : rawSide;
    const bottom = side === "Bottom";
    const originZ = (typeof partCtx?.seatingZOf === "function" ? partCtx.seatingZOf(item.id, side) : null)
      ?? (side === (ownerBottom ? "Bottom" : "Top") && partCtx?.seatingZ != null ? partCtx.seatingZ : null)
      ?? computeSeatingZ(partCtx?.doc, partCtx?.defs, item, def, thickness, side, partCtx?.geometryView);
    const theta = -(item.angle || 0) * D2R;
    const angle = theta + sign * (+body.angle || 0) * D2R;
    const localAt = [+(body.at?.[0]) || 0, sign * (+(body.at?.[1]) || 0)];
    let at2D;
    if (G.Waffle?.world) {
      at2D = G.Waffle.world(localAt, item);
    } else {
      const a = (item.angle || 0) * D2R, ca = Math.cos(a), sa = Math.sin(a);
      const u = item.mirror ? -localAt[0] : localAt[0], v = localAt[1];
      at2D = [u * ca - v * sa + item.x, u * sa + v * ca + item.y];
    }
    const axis = [0, 0, bottom ? -1 : 1];
    const rd = [Math.cos(angle), Math.sin(angle), 0];
    const yAxis = cross(axis, rd);
    const R = [
      [rd[0], yAxis[0], axis[0]],
      [rd[1], yAxis[1], axis[1]],
      [rd[2], yAxis[2], axis[2]]
    ];
    return {origin: [at2D[0], -at2D[1], originZ], R, side, bottom, sign, originZ};
  }

  // Compute exact rigid transform to snap/mate srcFace (on a component) to tgtFace (board, enclosure, or another STEP body).
  function computeFaceSnapTransform(srcFace, tgtFace, partCtx, opts = {}) {
    if (!srcFace?.normal || !tgtFace?.normal) return {ok: false, message: "Both source and target faces are required."};
    const item = partCtx?.item;
    if (!item) return {ok: false, message: "Source component not found."};
    const def = partCtx.def || null;
    const thickness = partCtx.thickness ?? 1.6;
    const gap = +opts.gap || 0;
    const alignCentroid = !!opts.alignCentroid;
    const allowTilt = opts.allowTilt !== false;
    const unitName = opts.unit === "mil" ? "mil" : "mm";
    const unitScale = unitName === "mil" ? 1 / 0.0254 : 1;
    const fmtU = (v, dp = unitName === "mil" ? 1 : 2) => (v * unitScale).toFixed(dp);
    const fmtSU = (v, dp = unitName === "mil" ? 1 : 3) => ((v * unitScale) >= 0 ? "+" : "") + (v * unitScale).toFixed(dp);

    const nS = unit(srcFace.normal), nT = unit(tgtFace.normal);
    const cS = srcFace.centroid.slice(), cT = tgtFace.centroid.slice();
    const dpST = dot(nS, nT);

    // Choose mate (antiparallel) vs flush (coplanar) when mode is "auto".
    let mode = opts.mode || "auto";
    if (mode === "auto") {
      if (tgtFace.owner?.kind === "board" || tgtFace.owner?.kind === "stiffener") mode = "mate";
      else mode = dpST > 0.15 ? "flush" : "mate";
    }
    const nWant = mode === "flush" ? nT : neg(nT);

    const side = item.layer === "Bottom" ? "Bottom" : "Top";
    const ownerFrame = ownerPlacementFrame(item, def, thickness, partCtx.seatingZ, partCtx);
    const P0 = ownerFrame.origin;
    const m3Src = resolvedModel3d(item, def);
    const bodiesSrc = item.bodies3d?.length ? item.bodies3d : (def?.footprint?.bodies3d?.length ? def.footprint.bodies3d : null);

    // Case 1: Both nS and nWant lie in the horizontal XY plane (vertical wall faces -> pure PCB Z-rotation + XY move!).
    if (Math.abs(nS[2]) < 1e-4 && Math.abs(nWant[2]) < 1e-4) {
      const nS2 = unit([nS[0], nS[1], 0]), nW2 = unit([nWant[0], nWant[1], 0]);
      const deltaTheta = Math.atan2(nS2[0] * nW2[1] - nS2[1] * nW2[0], nS2[0] * nW2[0] + nS2[1] * nW2[1]);
      const deltaAngle = deg4(-deltaTheta * R2D); // Waffle PCB angle increases CW in 3D Y-up
      const c = Math.cos(deltaTheta), s = Math.sin(deltaTheta);
      const rx = cS[0] - P0[0], ry = cS[1] - P0[1];
      const cSRot = [P0[0] + rx * c - ry * s, P0[1] + rx * s + ry * c, cS[2]];
      const shiftAlongN = dot(sub(cT, cSRot), nT) + gap;
      const shift3D = alignCentroid
        ? [cT[0] - cSRot[0] + nT[0] * gap, cT[1] - cSRot[1] + nT[1] * gap, 0]
        : scale(nT, shiftAlongN);
      const deltaX = nm(shift3D[0]);
      const deltaY = nm(-shift3D[1]);
      const toX = nm(item.x + deltaX);
      const toY = nm(item.y + deltaY);
      const toAngle = normAngle((item.angle || 0) + deltaAngle);
      const labelTarget = tgtFace.owner?.ref || tgtFace.owner?.name || tgtFace.owner?.kind || "target";
      return {
        ok: true, mode, kind: "board-plane",
        partId: item.id, ref: item.ref,
        deltaX, deltaY, deltaZ: 0, deltaAngle,
        to: {x: toX, y: toY, angle: toAngle, side},
        model3d: null, bodies3d: null,
        residualAngleDeg: 0, residualPlaneDist: 0,
        summary: (mode === "flush" ? "Aligned " : "Mated ") + (item.ref || "part") + " to " + labelTarget +
          " (ΔX " + fmtU(deltaX) + ", ΔY " + fmtU(deltaY) + " " + unitName + (Math.abs(deltaAngle) > 1e-3 ? ", Δθ " + deltaAngle.toFixed(1) + "°" : "") + ")"
      };
    }

    // Case 2: Parallel horizontal faces (nS already matches nWant along ±Z -> pure Z standoff + optional XY centroid!).
    if (Math.abs(nS[2]) > 1 - 1e-4 && Math.abs(nWant[2]) > 1 - 1e-4 && dot(nS, nWant) > 1 - 1e-4) {
      const shiftAlongN = dot(sub(cT, cS), nT) + gap;
      const dzWorld = nm(shiftAlongN * nT[2]);
      const dxWorld = alignCentroid ? nm(cT[0] - cS[0]) : 0;
      const dyWorld = alignCentroid ? nm(cT[1] - cS[1]) : 0;
      const deltaX = dxWorld, deltaY = nm(-dyWorld);
      const sideSign = side === "Bottom" ? -1 : 1;
      const dzLocal = nm(dzWorld * sideSign);
      let model3d = null, bodies3d = null;
      if (m3Src) {
        const oldOff = Array.isArray(m3Src.offset) ? m3Src.offset.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
        const oldRot = Array.isArray(m3Src.rotation) ? m3Src.rotation.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
        model3d = {offset: [nm(oldOff[0]), nm(oldOff[1]), nm(oldOff[2] + dzLocal)], rotation: oldRot};
      } else if (bodiesSrc) {
        bodies3d = bodiesSrc.map(b => {
          const bDz = nm(dzWorld * bodySideSign(item, b));
          return b.type === "step"
            ? {sourceRecord: b.sourceRecord, modelId: b.modelId, dz: nm((+b.dz || 0) + bDz), rotation: Array.isArray(b.rotation) ? b.rotation.slice() : [0, 0, 0]}
            : {sourceRecord: b.sourceRecord, minZ: nm((+b.minZ || 0) + bDz), maxZ: nm((+b.maxZ || 0) + bDz)};
        });
      } else if (!deltaX && !deltaY) {
        return {
          ok: false, mode, kind: "z-standoff",
          partId: item.id, ref: item.ref,
          message: (item.ref || "Component") + " has no 3D model or STEP body; Z standoff cannot be adjusted."
        };
      }
      const labelTarget = tgtFace.owner?.ref || tgtFace.owner?.name || tgtFace.owner?.kind || "target";
      return {
        ok: true, mode, kind: "z-standoff",
        partId: item.id, ref: item.ref,
        deltaX, deltaY, deltaZ: dzWorld, deltaAngle: 0,
        to: {x: nm(item.x + deltaX), y: nm(item.y + deltaY), angle: item.angle || 0, side},
        model3d, bodies3d,
        has3dOffset: !!(model3d || bodies3d),
        residualAngleDeg: 0, residualPlaneDist: (model3d || bodies3d) ? 0 : Math.abs(dzWorld),
        summary: (mode === "flush" ? "Aligned " : "Mated ") + (item.ref || "part") + " to " + labelTarget +
          " (ΔZ " + fmtSU(dzWorld) + " " + unitName +
          (deltaX || deltaY ? ", ΔX " + fmtU(deltaX) + ", ΔY " + fmtU(deltaY) + " " + unitName : "") + ")"
      };
    }

    // Case 3: General 3D orientation / tilted STEP face (shortest-arc 3D rotation + exact translation).
    const Rdelta = rotationBetween(nS, nWant);
    const cSRot = add(P0, mat3Vec(Rdelta, sub(cS, P0)));
    const shiftAlongN = dot(sub(cT, cSRot), nT) + gap;
    const shiftWorld = alignCentroid ? add(sub(cT, cSRot), scale(nT, gap)) : scale(nT, shiftAlongN);
    const dxW = nm(shiftWorld[0]), dyW = nm(shiftWorld[1]), dzW = nm(shiftWorld[2]);
    const deltaX = dxW, deltaY = nm(-dyW);

    if (m3Src && allowTilt) {
      const oldOff = Array.isArray(m3Src.offset) ? m3Src.offset.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
      const oldRot = Array.isArray(m3Src.rotation) ? m3Src.rotation.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
      const Rowner = ownerFrame.R, RownerT = mat3T(Rowner);
      const RinnerOld = eulerToMatrix3(oldRot);
      // R_inner_new = R_owner^T * R_delta * R_owner * R_inner_old
      const RlocalDelta = mat3Mul(RownerT, mat3Mul(Rdelta, Rowner));
      const RinnerNew = mat3Mul(RlocalDelta, RinnerOld);
      const newRot = matrix3ToEuler(RinnerNew);
      const offRot = mat3Vec(RlocalDelta, oldOff);
      const dzLocalVec = mat3Vec(RownerT, [0, 0, dzW]);
      const newOff = [nm(offRot[0] + dzLocalVec[0]), nm(offRot[1] + dzLocalVec[1]), nm(offRot[2] + dzLocalVec[2])];
      const labelTarget = tgtFace.owner?.ref || tgtFace.owner?.name || tgtFace.owner?.kind || "target";
      return {
        ok: true, mode, kind: "3d-mate",
        partId: item.id, ref: item.ref,
        deltaX, deltaY, deltaZ: dzW, deltaAngle: 0,
        to: {x: nm(item.x + deltaX), y: nm(item.y + deltaY), angle: item.angle || 0, side},
        model3d: {offset: newOff, rotation: newRot},
        bodies3d: null,
        has3dOffset: true,
        residualAngleDeg: 0, residualPlaneDist: 0,
        summary: (mode === "flush" ? "Aligned " : "Mated ") + (item.ref || "part") + " 3D face to " + labelTarget +
          " (rot [" + newRot.map(v => v.toFixed(1)).join(", ") + "]°, ΔZ " + fmtSU(dzW) + " " + unitName + ")"
      };
    }

    if (bodiesSrc && allowTilt) {
      const toX = nm(item.x + deltaX), toY = nm(item.y + deltaY);
      const aRad = (item.angle || 0) * D2R, ca = Math.cos(aRad), sa = Math.sin(aRad);
      const updatedBodies = bodiesSrc.map(b => {
        const bf = bodyPlacementFrame(item, b, def, thickness, partCtx);
        if (b.type !== "step") {
          const bDz = nm(dzW * (bf.bottom ? -1 : 1));
          return {sourceRecord: b.sourceRecord, minZ: nm((+b.minZ || 0) + bDz), maxZ: nm((+b.maxZ || 0) + bDz)};
        }
        const Rb = bf.R, RbT = mat3T(Rb);
        const oldRot = Array.isArray(b.rotation) ? b.rotation.slice(0, 3).map(v => +v || 0) : [0, 0, 0];
        const RinnerNew = mat3Mul(RbT, mat3Mul(Rdelta, mat3Mul(Rb, eulerToMatrix3(oldRot))));
        const newRot = matrix3ToEuler(RinnerNew);
        const oldInnerWorld = mat3Vec(Rb, [0, 0, +b.dz || 0]);
        const wTarget = add(add(P0, mat3Vec(Rdelta, add(sub(bf.origin, P0), oldInnerWorld))), [dxW, dyW, dzW]);
        const newDz = nm((wTarget[2] - bf.originZ) * (bf.bottom ? -1 : 1));
        const rx = wTarget[0] - toX, ry = -wTarget[1] - toY;
        const u = rx * ca + ry * sa;
        const v = -rx * sa + ry * ca;
        const newAt = [nm(item.mirror ? -u : u), nm(bf.sign * v)];
        return {sourceRecord: b.sourceRecord, modelId: b.modelId, at: newAt, dz: newDz, rotation: newRot};
      });
      const labelTarget = tgtFace.owner?.ref || tgtFace.owner?.name || tgtFace.owner?.kind || "target";
      return {
        ok: true, mode, kind: "3d-mate",
        partId: item.id, ref: item.ref,
        deltaX, deltaY, deltaZ: dzW, deltaAngle: 0,
        to: {x: toX, y: toY, angle: item.angle || 0, side},
        model3d: null, bodies3d: updatedBodies,
        has3dOffset: true,
        residualAngleDeg: 0, residualPlaneDist: 0,
        summary: (mode === "flush" ? "Aligned " : "Mated ") + (item.ref || "part") + " STEP body to " + labelTarget
      };
    }

    // Fallback for generated boxes (or when allowTilt is false): project onto board XY + optional side flip if antiparallel Z.
    const wantFlip = !!opts.allowSideFlip && Math.abs(nS[2]) > 0.9 && Math.abs(nWant[2]) > 0.9 && dot(nS, nWant) < -0.9;
    const toSide = wantFlip ? (side === "Top" ? "Bottom" : "Top") : side;
    const shiftProj = scale(nT, dot(sub(cT, cS), nT) + gap);
    const fbDx = nm(shiftProj[0]), fbDy = nm(-shiftProj[1]);
    if (!wantFlip && !fbDx && !fbDy) {
      return {
        ok: false, mode, kind: "board-plane-fallback",
        partId: item.id, ref: item.ref,
        message: (item.ref || "Component") + " has no 3D model or STEP body to tilt or offset in Z."
      };
    }
    const labelTarget = tgtFace.owner?.ref || tgtFace.owner?.name || tgtFace.owner?.kind || "target";
    return {
      ok: true, mode, kind: wantFlip ? "side-flip" : "board-plane-fallback",
      partId: item.id, ref: item.ref,
      deltaX: fbDx, deltaY: fbDy, deltaZ: nm(shiftProj[2]), deltaAngle: 0,
      to: {x: nm(item.x + fbDx), y: nm(item.y + fbDy), angle: item.angle || 0, side: toSide},
      flipSide: wantFlip,
      model3d: null, bodies3d: null,
      residualAngleDeg: deg4(Math.acos(clamp(dot(nS, nWant), -1, 1)) * R2D),
      residualPlaneDist: Math.abs(shiftProj[2]),
      summary: (wantFlip ? "Flipped and mated " : "Aligned ") + (item.ref || "part") + " to " + labelTarget
    };
  }

  // Commit a computed face snap plan undoably through ctx.edit.
  function applyFaceSnap(ctx, plan) {
    if (!plan?.ok || !plan.partId) return {ok: false, message: plan?.message || "Invalid snap plan."};
    const doc = docOf(ctx), project = projectOf(ctx), defs = defsOf(ctx);
    const part = doc?.items?.find(i => i.id === plan.partId);
    if (!part) return {ok: false, message: "Component no longer exists."};
    const has2dChange = !!(plan.to && (part.x !== plan.to.x || part.y !== plan.to.y || (part.angle || 0) !== plan.to.angle));
    if (!plan.flipSide && !has2dChange && !plan.model3d && !plan.bodies3d) {
      return {ok: false, changed: [], message: plan.message || "No 3D transform to apply."};
    }
    if (!guardLocked(ctx, doc, [part.id], "Snap face in 3D")) return {ok: false, locked: true};
    let changed = [], libraryChanged = false;
    const state = {bodyModelsChanged: false};
    const ok = runEdit(ctx, () => {
      const live = doc.items.find(i => i.id === plan.partId);
      if (!live) return;
      if (plan.flipSide) {
        const PE = G.WafflePCBEdit;
        if (PE?.flipPlan && PE?.applyFlip) {
          const fpPlan = PE.flipPlan(doc, defs, [live.id], {about: "each"});
          changed.push(...PE.applyFlip(doc, project, fpPlan, defs));
          libraryChanged = true;
        } else {
          if (live.layer === "Bottom") delete live.layer; else live.layer = "Bottom";
          live.angle = normAngle(-(live.angle || 0));
          changed.push(live);
        }
      }
      if (plan.to && (live.x !== plan.to.x || live.y !== plan.to.y || (live.angle || 0) !== plan.to.angle)) {
        changed.push(...transformPartInDoc(doc, defs, live, {x: plan.to.x, y: plan.to.y, angle: plan.to.angle}));
      } else if (!changed.includes(live)) {
        changed.push(live);
      }
      const def = defs.get(live.def);
      if (plan.model3d) {
        const m3 = ensureOwnModel3d(live, def);
        if (m3) {
          m3.offset = plan.model3d.offset.slice();
          m3.rotation = plan.model3d.rotation.slice();
        }
      }
      if (plan.bodies3d) {
        const bodies = ensureOwnBodies3d(doc, live, def, state);
        if (bodies) {
          for (let k = 0; k < bodies.length && k < plan.bodies3d.length; k++) {
            const u = plan.bodies3d[k];
            if (u.at) bodies[k].at = u.at.slice();
            if (u.dz != null) bodies[k].dz = u.dz;
            if (u.rotation) bodies[k].rotation = u.rotation.slice();
            if (u.minZ != null) bodies[k].minZ = u.minZ;
            if (u.maxZ != null) bodies[k].maxZ = u.maxZ;
          }
        }
      }
      if (typeof ctx.afterFlip === "function") changed.push(...(ctx.afterFlip([live.id]) || []));
    }, plan.summary || "Snap STEP face in 3D", () => state.bodyModelsChanged ? undefined : [{doc, items: changed, library: libraryChanged}]);
    return {ok: !!ok, changed, plan};
  }

  // ------------------------------------------------------------------ interactive 3D viewer controller
  function attach(viewer) {
    const {ctx, canvas} = viewer;
    let mode = null; // null | "move" | "snap"
    let dragState = null; // live XY/Z drag session
    let snapState = null; // {step: 1|2, srcFace, srcInst, hoverFace}
    let snapMode = "auto";
    let snapGap = 0;
    let customAngle = 45;
    let zAxisLock = false;
    let snapHoverRaf = 0;
    let snapHoverPos = null;
    let disposed = false;

    const el = (tag, cls, text) => G.WaffleNavCommon
      ? G.WaffleNavCommon.classedElement(canvas.ownerDocument, tag, cls, text)
      : Object.assign(canvas.ownerDocument.createElement(tag), cls ? {className: cls} : {}, text != null ? {textContent: text} : {});

    function displayUnit() {
      const raw = typeof viewer.displayUnit === "function" ? viewer.displayUnit()
        : typeof ctx.units === "function" ? ctx.units()
        : ctx.units ?? projectOf(ctx)?.units;
      return G.Waffle?.units?.normal ? G.Waffle.units.normal(raw) : (raw === "mil" ? "mil" : "mm");
    }

    function fmtLen(mm, digits) {
      const u = displayUnit();
      const k = u === "mil" ? 1 / 0.0254 : 1;
      const dp = digits != null ? digits : (u === "mil" ? 1 : 2);
      return (mm * k).toFixed(dp) + " " + u;
    }

    function fmtSignedLen(mm, digits) {
      const u = displayUnit();
      const k = u === "mil" ? 1 / 0.0254 : 1;
      const dp = digits != null ? digits : (u === "mil" ? 1 : 2);
      const val = mm * k;
      return (val >= 0 ? "+" : "") + val.toFixed(dp) + " " + u;
    }

    function fmtInputVal(mm) {
      const u = displayUnit();
      if (G.Waffle?.units?.value) return String(G.Waffle.units.value(mm, u, u === "mil" ? 2 : 3));
      const k = u === "mil" ? 1 / 0.0254 : 1;
      return String(Number((mm * k).toFixed(u === "mil" ? 2 : 3)) + 0);
    }

    function parseInputMm(val) {
      const u = displayUnit();
      if (G.Waffle?.units?.parse) return G.Waffle.units.parse(String(val), u);
      const n = +val;
      if (!Number.isFinite(n)) return NaN;
      return u === "mil" ? nm(n * 0.0254) : nm(n);
    }

    function isEditable() {
      return !viewer.isPreview?.() && !viewer.isFolded?.();
    }

    function guardEditable(actionLabel = "3D part editing") {
      if (viewer.isPreview?.()) {
        ctx.info?.(actionLabel + " is unavailable during folded STEP preview. Return to the live model first.");
        return false;
      }
      if (viewer.isFolded?.()) {
        ctx.info?.(actionLabel + " is unavailable while the rigid-flex board is folded. Unfold to flat first.");
        return false;
      }
      return true;
    }

    function cancelSnapHover() {
      if (snapHoverRaf) {
        G.cancelAnimationFrame?.(snapHoverRaf);
        snapHoverRaf = 0;
      }
      snapHoverPos = null;
    }

    function syncCursorAndButtons() {
      canvas.classList.toggle("is-moving", mode === "move");
      canvas.classList.toggle("is-snapping", mode === "snap");
      viewer.onModeChange?.(mode);
      viewer.hudText?.();
      viewer.invalidate?.();
    }

    function cancelDrag(restore = true) {
      if (!dragState) return;
      const ds = dragState;
      dragState = null;
      ds.stop?.();
      if (restore && ds.originals) {
        for (const [inst, orig] of ds.originals) {
          inst.matrix.set(orig.matrix);
          inst.inv = orig.inv;
          inst.box = orig.box.slice();
        }
        viewer.recolor?.();
      }
      viewer.hudText?.();
      viewer.invalidate?.();
    }

    function clearHover() {
      cancelSnapHover();
      if (snapState?.hoverFace) {
        snapState.hoverFace = null;
        viewer.hudText?.();
        viewer.invalidate?.();
      }
    }

    function cancelInput() {
      cancelDrag(true);
      clearHover();
    }

    function onSceneRebuild() {
      cancelSnapHover();
      if (dragState) cancelDrag(false);
      if (snapState) {
        const hadState = snapState.step === 2 || !!snapState.hoverFace;
        snapState = {step: 1, srcFace: null, srcInst: null, hoverFace: null};
        if (hadState) {
          viewer.hudText?.();
          viewer.invalidate?.();
        }
      }
    }

    function setMode(next) {
      cancelDrag(true);
      cancelSnapHover();
      const target = next === mode ? null : next;
      if (target && !guardEditable(target === "snap" ? "STEP face snap" : "3D move")) {
        if (mode) {
          mode = null;
          zAxisLock = false;
          snapState = null;
          syncCursorAndButtons();
        }
        return null;
      }
      mode = target;
      zAxisLock = false;
      snapState = mode === "snap" ? {step: 1, srcFace: null, srcInst: null, hoverFace: null} : null;
      syncCursorAndButtons();
      return mode;
    }

    function toggleMode(which) {
      return setMode(mode === which ? null : which);
    }

    function selectedIds() {
      const sel = viewer.selected?.();
      return sel ? [...sel] : [];
    }

    function ensurePCBEditLoaded() {
      if (G.WafflePCBEdit) return Promise.resolve(G.WafflePCBEdit);
      return G.WaffleLazy?.need?.("WafflePCBEdit").catch(() => null) || Promise.resolve(null);
    }

    function ensureContextMenuLoaded() {
      if (G.WaffleContextMenu?.popup) return Promise.resolve(G.WaffleContextMenu);
      return G.WaffleLazy?.need?.("WaffleContextMenu").then(() => G.WaffleContextMenu, () => null) || Promise.resolve(null);
    }

    function doRotate(deltaDeg, opts = {}) {
      if (!guardEditable("3D rotation")) return false;
      const ids = selectedIds();
      if (!ids.length) { ctx.info?.("Select a component in 3D to rotate."); return false; }
      if (dragState) cancelDrag(true);
      const r = rotateParts(ctx, ids, deltaDeg, opts);
      if (r.ok) {
        ctx.info?.("Rotated " + ids.length + (ids.length === 1 ? " component" : " components") + " by " + deg4(deltaDeg) + "°");
        viewer.refresh?.();
      }
      return r.ok;
    }

    function doFlip() {
      if (!guardEditable("3D flip")) return false;
      const ids = selectedIds();
      if (!ids.length) { ctx.info?.("Select a component in 3D to flip."); return false; }
      if (dragState) cancelDrag(true);
      const run = () => {
        if (disposed || !guardEditable("3D flip")) return false;
        const r = flipParts(ctx, ids);
        if (r.ok) {
          ctx.info?.("Flipped " + ids.length + (ids.length === 1 ? " component" : " components") + (r.side ? " to " + r.side : ""));
          viewer.refresh?.();
        }
        return r.ok;
      };
      if (G.WafflePCBEdit) return run();
      ensurePCBEditLoaded().then(run);
      return true;
    }

    function doSetStandoff(ids, standoffMm, opts = {}) {
      if (!guardEditable("3D standoff")) return {ok: false};
      const targetIds = ids?.length ? ids : selectedIds();
      const r = setPartStandoff(ctx, targetIds, standoffMm, opts);
      if (r.ok) {
        ctx.info?.("Set 3D standoff to " + fmtLen(standoffMm, displayUnit() === "mil" ? 1 : 3));
        viewer.refresh?.();
      } else if (r.message && !r.locked) {
        ctx.info?.(r.message);
      }
      return r;
    }

    function command(action, param) {
      switch (action) {
        case "move-object":
        case "view3d-move": {
          const prev = mode;
          toggleMode("move");
          if (mode === "move") {
            ctx.info?.("3D Move mode: drag a component on the board plane (Alt: free, Z: standoff, Esc: exit).");
          } else if (prev === "move") {
            ctx.info?.("3D Orbit mode.");
          }
          return true;
        }
        case "view3d-snap-face": {
          const prev = mode;
          toggleMode("snap");
          if (mode === "snap") {
            ctx.info?.("Snap face (1/2): click a planar face on a component.");
          } else if (prev === "snap") {
            ctx.info?.("Snap face cancelled.");
          }
          return true;
        }
        case "rotate":
          return doRotate(typeof param === "number" ? param : 90);
        case "rotate-ccw":
          return doRotate(typeof param === "number" ? param : -90);
        case "rotate-cw":
          return doRotate(typeof param === "number" ? param : 90);
        case "view3d-rotate":
          return doRotate(typeof param === "number" ? param : customAngle);
        case "flip-side":
          return doFlip();
        case "escape":
          if (dragState) { cancelDrag(true); ctx.info?.("3D move cancelled."); return true; }
          if (snapState && snapState.step === 2) {
            cancelSnapHover();
            snapState = {step: 1, srcFace: null, srcInst: null, hoverFace: null};
            viewer.hudText?.(); viewer.invalidate?.();
            return true;
          }
          if (mode) { setMode(null); return true; }
          return false;
      }
      return false;
    }

    // ---- live preview helpers for 3D drag
    function collectPartInstances(scene, ids) {
      const idSet = new Set(ids);
      const map = new Map();
      const A3D = G.WaffleGeometry.affine3D;
      for (const b of scene.batches) {
        if (b.kind !== "component") continue;
        for (const inst of b.instances) {
          if (!idSet.has(inst.id)) continue;
          map.set(inst, {matrix: Float32Array.from(inst.matrix), inv: inst.inv, box: inst.box.slice(), localBox: b.box, A3D});
        }
      }
      return map;
    }

    function applyPreviewDelta(dx3, dy3, dz3) {
      if (!dragState) return;
      const M3D = G.Waffle3D?.math;
      for (const [inst, orig] of dragState.originals) {
        inst.matrix.set(orig.matrix);
        inst.matrix[12] = orig.matrix[12] + dx3;
        inst.matrix[13] = orig.matrix[13] + dy3;
        inst.matrix[14] = orig.matrix[14] + dz3;
        inst.inv = M3D?.invert ? M3D.invert(inst.matrix) : orig.inv;
        inst.box = orig.A3D.bounds(inst.matrix, orig.localBox);
      }
      viewer.recolor?.();
    }

    function dragPlaneFor(startPoint, vertical) {
      if (!vertical) return {origin: startPoint, normal: [0, 0, 1]};
      const cam = viewer.camera?.();
      const f = cam && G.Waffle3D?.math?.frame(cam);
      const n = f && Math.hypot(f.fwd[0], f.fwd[1]) > 1e-4 ? unit([f.fwd[0], f.fwd[1], 0]) : [1, 0, 0];
      return {origin: startPoint, normal: n};
    }

    // ---- pointer hooks
    function onPointerDown(e, p) {
      if (e.pointerType === "touch") return false;
      const scene = viewer.scene?.();
      if (!scene) return false;

      // Context menu trigger is handled on right-click release without drag.
      if (e.button === 2) return false;
      // Pan (middle button or Shift+left) stays available even in Move/Snap modes.
      if (e.button !== 0 || e.shiftKey) return false;

      if (mode === "snap") {
        if (!guardEditable("STEP face snap")) { setMode(null); return true; }
        handleSnapClick(p[0], p[1]);
        return true;
      }

      if (mode === "move") {
        if (!guardEditable("3D move")) { setMode(null); return true; }
        const hit = viewer.pickAt(p[0], p[1], false);
        let ids = selectedIds();
        let anchorId = null;
        if (hit.inst?.kind === "component" && hit.inst.id) {
          anchorId = hit.inst.id;
          if (!ids.includes(hit.inst.id)) {
            ids = (e.ctrlKey || e.metaKey) ? [...ids, hit.inst.id] : [hit.inst.id];
            viewer.select?.(ids);
          }
        }
        if (!ids.length) return false; // Allow orbit when clicking empty space with no selection.
        const doc = docOf(ctx);
        if (!guardLocked(ctx, doc, ids, "Move in 3D")) return true;
        const primary = doc.items.find(i => i.id === (anchorId || ids[0]));
        const side = primary?.layer === "Bottom" ? "Bottom" : "Top";
        const plane = hit.point ? {origin: hit.point, normal: [0, 0, 1]} : boardPlane(side, scene.thickness);
        const startHit = hit.point ? {point: hit.point} : rayPlaneIntersect(hit.ray.o, hit.ray.d, plane.origin, plane.normal);
        if (!startHit) return false;
        const vertical = zAxisLock;
        dragState = {
          pointerId: e.pointerId,
          ids, anchorId: anchorId || ids[0],
          startScreen: p.slice(),
          startPoint: startHit.point.slice(),
          plane: dragPlaneFor(startHit.point, vertical),
          vertical,
          moved: false,
          dx: 0, dy: 0, dz: 0,
          originals: collectPartInstances(scene, ids),
          stop: null
        };
        if (G.WafflePointerDrag?.follow) {
          const toCanvasPos = ev => { const r = canvas.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
          dragState.stop = G.WafflePointerDrag.follow(canvas, e, {
            move: ev => handleDragMove(ev, toCanvasPos(ev)),
            end: ev => { if (ev) handleDragEnd(ev, toCanvasPos(ev)); else cancelDrag(true); }
          });
        }
        canvas.focus({preventScroll: true});
        viewer.hudText?.();
        return true;
      }
      return false;
    }

    function handleDragMove(e, p) {
      if (!dragState || dragState.pointerId !== e.pointerId) return;
      if (!dragState.moved && Math.hypot(p[0] - dragState.startScreen[0], p[1] - dragState.startScreen[1]) < 3) return;
      dragState.moved = true;
      const ray = viewer.rayAt(p[0], p[1]);
      const hit = rayPlaneIntersect(ray.o, ray.d, dragState.plane.origin, dragState.plane.normal);
      if (!hit) return;
      const scene = viewer.scene?.();
      const maxTravel = Math.max(500, (scene?.sphere?.r || 100) * 6);
      if (len(sub(hit.point, dragState.startPoint)) > maxTravel) return;
      const doc = docOf(ctx), defs = defsOf(ctx);
      if (dragState.vertical) {
        const plan = computeZMovePlan(doc, defs, dragState.ids, dragState.startPoint, hit.point, {free: e.altKey});
        dragState.dx = 0; dragState.dy = 0; dragState.dz = plan.dz;
        applyPreviewDelta(0, 0, plan.dz);
      } else {
        const plan = computeMovePlan(doc, defs, dragState.ids, dragState.startPoint, hit.point, {free: e.altKey, anchorId: dragState.anchorId});
        dragState.dx = plan.dx; dragState.dy = plan.dy; dragState.dz = 0;
        applyPreviewDelta(plan.dx3, plan.dy3, 0);
      }
      viewer.hudText?.();
      viewer.invalidate?.();
    }

    function handleDragEnd(e, p) {
      if (!dragState || dragState.pointerId !== e.pointerId) return;
      const ds = dragState;
      const commit = e.type === "pointerup" && ds.moved && (ds.dx || ds.dy || ds.dz);
      cancelDrag(true);
      if (commit) {
        if (!guardEditable("3D move")) return;
        const res = moveParts(ctx, ds.ids, ds.dx, ds.dy, {dz: ds.dz});
        if (res.ok) {
          ctx.info?.("Moved " + ds.ids.length + (ds.ids.length === 1 ? " component" : " components") +
            (ds.dz
              ? " (ΔZ " + fmtSignedLen(ds.dz, displayUnit() === "mil" ? 1 : 3) + ")"
              : " (ΔX " + fmtLen(ds.dx) + ", ΔY " + fmtLen(ds.dy) + ")"));
          viewer.refresh?.();
        } else if (res.message && !res.locked) {
          ctx.info?.(res.message);
        }
      }
      void p;
    }

    function scheduleSnapHover(x, y) {
      snapHoverPos = [x, y];
      if (snapHoverRaf) return;
      if (typeof G.requestAnimationFrame === "function") {
        snapHoverRaf = G.requestAnimationFrame(() => {
          snapHoverRaf = 0;
          if (disposed || !snapHoverPos || mode !== "snap" || !snapState) return;
          const [hx, hy] = snapHoverPos;
          snapHoverPos = null;
          updateSnapHover(hx, hy);
        });
      } else {
        const [hx, hy] = snapHoverPos;
        snapHoverPos = null;
        updateSnapHover(hx, hy);
      }
    }

    function onPointerMove(e, p) {
      if (dragState) {
        if (!dragState.stop) handleDragMove(e, p);
        return true;
      }
      if (mode === "snap" && snapState) {
        scheduleSnapHover(p[0], p[1]);
        return true;
      }
      return false;
    }

    function onPointerUp(e, p) {
      if (!dragState || dragState.pointerId !== e.pointerId) return false;
      if (!dragState.stop) handleDragEnd(e, p);
      return true;
    }

    function updateSnapHover(x, y) {
      const scene = viewer.scene?.();
      if (!scene || !snapState) return;
      const r = viewer.rayAt(x, y);
      const opts = snapState.step === 1
        ? {visible: viewer.visibleInst, clip: viewer.clipObj?.(), kinds: new Set(["component"])}
        : {visible: viewer.visibleInst, clip: viewer.clipObj?.(), excludeId: snapState.srcFace?.owner?.id};
      const picked = pickFace(scene, r.o, r.d, opts);
      snapState.hoverFace = picked?.face || null;
      viewer.hudText?.();
      viewer.invalidate?.();
    }

    function handleSnapClick(x, y) {
      cancelSnapHover();
      if (!guardEditable("STEP face snap")) { setMode(null); return; }
      const scene = viewer.scene?.();
      if (!scene || !snapState) return;
      const r = viewer.rayAt(x, y);
      if (snapState.step === 1) {
        const picked = pickFace(scene, r.o, r.d, {visible: viewer.visibleInst, clip: viewer.clipObj?.(), kinds: new Set(["component"])});
        if (!picked?.face || !picked.inst?.id) {
          ctx.info?.("Click a planar face on a component.");
          return;
        }
        snapState.srcFace = picked.face;
        snapState.srcInst = picked.inst;
        snapState.step = 2;
        snapState.hoverFace = null;
        viewer.select?.([picked.inst.id]);
        ctx.info?.("Source face picked on " + (picked.inst.ref || "component") + ". Click a target face on the board, enclosure, or another part.");
        viewer.hudText?.();
        viewer.invalidate?.();
        return;
      }
      const picked = pickFace(scene, r.o, r.d, {visible: viewer.visibleInst, clip: viewer.clipObj?.(), excludeId: snapState.srcFace?.owner?.id});
      if (!picked?.face) {
        ctx.info?.("Click a planar face on the board, an enclosure, or another component.");
        return;
      }
      const doc = docOf(ctx), defs = defsOf(ctx);
      const item = doc?.items?.find(i => i.id === snapState.srcFace.owner?.id);
      if (!item) { setMode(null); return; }
      const def = defs.get(item.def);
      const side = item.layer === "Bottom" ? "Bottom" : "Top";
      const geometryView = viewer.geometryView?.() || null;
      const seatingZ = (typeof viewer.seatingZOf === "function" ? viewer.seatingZOf(item.id, side) : null)
        ?? computeSeatingZ(doc, defs, item, def, scene.thickness, side, geometryView);
      const plan = computeFaceSnapTransform(snapState.srcFace, picked.face, {
        doc, project: projectOf(ctx), defs, item, def, thickness: scene.thickness,
        seatingZ, seatingZOf: viewer.seatingZOf, geometryView
      }, {mode: snapMode, gap: snapGap, unit: displayUnit()});
      if (!plan.ok) { ctx.info?.(plan.message || "Could not align those faces."); return; }
      const applied = applyFaceSnap(ctx, plan);
      if (applied.ok) {
        ctx.info?.(plan.summary);
        viewer.refresh?.();
      } else if (applied.message && !applied.locked) {
        ctx.info?.(applied.message);
      }
      // Reset to step 1 so user can snap another face or press Esc to finish.
      snapState = {step: 1, srcFace: null, srcInst: null, hoverFace: null};
      viewer.hudText?.();
      viewer.invalidate?.();
    }

    function onKeyDown(e) {
      if (e.ctrlKey || e.metaKey || e.altKey) return false;
      if (e.key === "Escape" && (dragState || mode)) {
        e.preventDefault(); e.stopPropagation();
        return command("escape");
      }
      if (mode === "snap" && e.key === "Tab") {
        e.preventDefault(); e.stopPropagation();
        const cycle = ["auto", "mate", "flush"];
        snapMode = cycle[(cycle.indexOf(snapMode) + 1) % cycle.length];
        viewer.hudText?.();
        return true;
      }
      if (mode === "move" && (e.key === "z" || e.key === "Z")) {
        e.preventDefault(); e.stopPropagation();
        zAxisLock = !zAxisLock;
        if (dragState) {
          dragState.vertical = zAxisLock;
          dragState.plane = dragPlaneFor(dragState.startPoint, zAxisLock);
          dragState.dx = 0; dragState.dy = 0; dragState.dz = 0;
          applyPreviewDelta(0, 0, 0);
        }
        viewer.hudText?.();
        viewer.invalidate?.();
        return true;
      }
      return false;
    }

    function openContextMenu(M, e, p) {
      if (disposed || !M?.popup) return false;
      const hit = viewer.pickAt(p[0], p[1], false);
      if (hit.inst?.kind === "component" && hit.inst.id && !selectedIds().includes(hit.inst.id)) {
        viewer.select?.([hit.inst.id]);
      }
      const ids = selectedIds();
      const hasSel = ids.length > 0;
      const editable = isEditable();
      const doc = docOf(ctx), defs = defsOf(ctx);
      const firstPart = hasSel ? doc?.items?.find(i => i.id === ids[0]) : null;
      const standoff = firstPart ? readPartStandoff(firstPart, defs.get(firstPart.def)) : null;
      const heading = firstPart ? (firstPart.ref || "Component") + " (3D)" : "3D Part Edit";
      const entries = [
        {label: mode === "move" ? "Exit move mode" : "Move in 3D", enabled: editable || mode === "move", run: () => toggleMode("move")},
        {label: mode === "snap" ? "Exit snap face" : "Snap face to STEP…", enabled: editable || mode === "snap", run: () => toggleMode("snap")},
        "-",
        {label: "Rotate 90° CCW", action: "rotate-ccw", enabled: editable && hasSel, run: () => doRotate(-90)},
        {label: "Rotate 90° CW", action: "rotate-cw", enabled: editable && hasSel, run: () => doRotate(90)},
        {label: "Rotate " + customAngle + "°", enabled: editable && hasSel, run: () => doRotate(customAngle)},
        {label: "Flip to Other Side", action: "flip-side", enabled: editable && hasSel, run: () => doFlip()}
      ];
      if (standoff != null && Math.abs(standoff) > 1e-6) {
        entries.push("-", {
          label: "Reset 3D standoff (0 " + displayUnit() + ")",
          enabled: editable && hasSel,
          run: () => doSetStandoff(selectedIds(), 0, {absolute: true})
        });
      }
      M.popup({host: G.WaffleNavHost, doc, kind: "pcb"}, entries, heading, e.clientX, e.clientY, canvas, {pointer: true});
      return true;
    }

    function onContextMenu(e, p) {
      const M = G.WaffleContextMenu;
      if (M?.popup) return openContextMenu(M, e, p);
      if (G.WaffleLazy?.need) {
        const snapEvent = {clientX: e.clientX, clientY: e.clientY};
        const snapPos = p.slice();
        ensureContextMenuLoaded().then(loaded => { if (loaded?.popup && !disposed) openContextMenu(loaded, snapEvent, snapPos); });
        return true;
      }
      return false;
    }

    // ---- HUD & SVG overlay
    function hudText() {
      const u = displayUnit();
      if (dragState) {
        const who = dragState.ids.length === 1
          ? (docOf(ctx)?.items?.find(i => i.id === dragState.ids[0])?.ref || "part")
          : dragState.ids.length + " parts";
        if (dragState.vertical) {
          return "Move " + who + " (Z): ΔZ " + fmtSignedLen(dragState.dz, u === "mil" ? 1 : 3) + " · Z: XY plane · Alt: free · Esc: cancel";
        }
        return "Move " + who + ": ΔX " + fmtSignedLen(dragState.dx) + " · ΔY " + fmtSignedLen(dragState.dy) + " · Z: standoff · Alt: free · Esc: cancel";
      }
      if (mode === "snap" && snapState) {
        const modeLabel = snapMode === "auto" ? "Auto" : snapMode === "mate" ? "Mate" : "Flush";
        if (snapState.step === 1) {
          const h = snapState.hoverFace;
          return "Snap face (1/2 · " + modeLabel + "): " + (h ? (h.owner?.ref || "face") + " (" + h.area.toFixed(1) + " mm²)" : "click a component STEP face") + " · Tab: mode · Esc: cancel";
        }
        const src = snapState.srcFace?.owner?.ref || "part";
        const h = snapState.hoverFace;
        return "Snap face (2/2 · " + modeLabel + "): " + src + " → " + (h ? (h.owner?.ref || h.owner?.kind || "target") + " (" + h.area.toFixed(1) + " mm²)" : "click target board/STEP face") + " · Tab: mode · Esc: back";
      }
      if (mode === "move") {
        const n = selectedIds().length;
        return "3D Move" + (zAxisLock ? " (Z)" : "") + ": " + (n ? n + " selected · drag to move" : "click & drag a component") + " · Z: axis · Esc: orbit";
      }
      return "";
    }

    function drawOverlay(svg, m, w, h) {
      const M3D = G.Waffle3D?.math;
      if (!M3D) return;
      const NS = "http://www.w3.org/2000/svg";
      const kids = [];

      const drawFaceHighlight = (face, cls) => {
        if (!face) return;
        if (face.boundary?.length >= 3) {
          const pts = face.boundary.map(p => M3D.project(m.vp, p, w, h)).filter(Boolean);
          if (pts.length >= 3) {
            const poly = canvas.ownerDocument.createElementNS(NS, "polygon");
            poly.setAttribute("class", cls);
            poly.setAttribute("points", pts.map(q => q[0].toFixed(1) + "," + q[1].toFixed(1)).join(" "));
            kids.push(poly);
          }
        }
        // Outward normal arrow from face centroid.
        const c0 = M3D.project(m.vp, face.centroid, w, h);
        const arrowLen = Math.max(1.5, Math.min(8, Math.sqrt(Math.max(0.25, face.area)) * 0.45));
        const c1 = M3D.project(m.vp, add(face.centroid, face.normal, arrowLen), w, h);
        if (c0 && c1) {
          const line = canvas.ownerDocument.createElementNS(NS, "line");
          line.setAttribute("class", cls + "-normal");
          line.setAttribute("x1", c0[0].toFixed(1)); line.setAttribute("y1", c0[1].toFixed(1));
          line.setAttribute("x2", c1[0].toFixed(1)); line.setAttribute("y2", c1[1].toFixed(1));
          kids.push(line);
          const dotEl = canvas.ownerDocument.createElementNS(NS, "circle");
          dotEl.setAttribute("class", cls);
          dotEl.setAttribute("cx", c0[0].toFixed(1)); dotEl.setAttribute("cy", c0[1].toFixed(1)); dotEl.setAttribute("r", "3.5");
          kids.push(dotEl);
        }
      };

      if (mode === "snap" && snapState) {
        drawFaceHighlight(snapState.srcFace, "v3d-face-src");
        drawFaceHighlight(snapState.hoverFace, snapState.step === 1 ? "v3d-face-src" : "v3d-face-tgt");
      }

      if (dragState && dragState.moved) {
        const p0 = M3D.project(m.vp, dragState.startPoint, w, h);
        const cur3 = add(dragState.startPoint, [dragState.dx, -dragState.dy, dragState.dz]);
        const p1 = M3D.project(m.vp, cur3, w, h);
        if (p0 && p1) {
          const l = canvas.ownerDocument.createElementNS(NS, "line");
          l.setAttribute("x1", p0[0].toFixed(1)); l.setAttribute("y1", p0[1].toFixed(1));
          l.setAttribute("x2", p1[0].toFixed(1)); l.setAttribute("y2", p1[1].toFixed(1));
          kids.push(l);
          for (const pt of [p0, p1]) {
            const c = canvas.ownerDocument.createElementNS(NS, "circle");
            c.setAttribute("cx", pt[0].toFixed(1)); c.setAttribute("cy", pt[1].toFixed(1)); c.setAttribute("r", "3.5");
            kids.push(c);
          }
          const t = canvas.ownerDocument.createElementNS(NS, "text");
          t.setAttribute("x", ((p0[0] + p1[0]) / 2 + 8).toFixed(1));
          t.setAttribute("y", ((p0[1] + p1[1]) / 2 - 8).toFixed(1));
          t.textContent = dragState.vertical
            ? "ΔZ " + fmtSignedLen(dragState.dz)
            : "Δ " + fmtLen(dragState.dx) + ", " + fmtLen(dragState.dy);
          kids.push(t);
        }
      }

      if (kids.length) svg.append(...kids);
    }

    // ---- View options popover section (strictly UI library components)
    function renderPop(pop) {
      const ids = selectedIds();
      const hasSel = ids.length > 0;
      const editable = isEditable();
      const canAct = hasSel && editable;
      const u = displayUnit();
      const unitWords = u === "mil" ? "mils" : "millimetres";
      const doc = docOf(ctx), defs = defsOf(ctx);
      const firstPart = hasSel ? doc?.items?.find(i => i.id === ids[0]) : null;
      const standoff = firstPart ? readPartStandoff(firstPart, defs.get(firstPart.def)) : null;

      const sec = el("div", "v3d-sec", "Part edit");
      const actRow = el("div", "v3d-pop-actions");
      const mkBtn = (label, title, run, opts = {}) => {
        const b = el("button", "ui-button", label);
        b.type = "button";
        b.dataset.size = "sm";
        if (title) { b.title = title; b.setAttribute("aria-label", title); }
        if (opts.pressed != null) b.setAttribute("aria-pressed", String(!!opts.pressed));
        if (opts.disabled) b.disabled = true;
        b.addEventListener("click", e => { e.stopPropagation(); run(); });
        return b;
      };

      actRow.append(
        mkBtn("CCW 90°", "Rotate selected components 90° counterclockwise", () => doRotate(-90), {disabled: !canAct}),
        mkBtn("CW 90°", "Rotate selected components 90° clockwise", () => doRotate(90), {disabled: !canAct}),
        mkBtn("Flip side", "Flip selected components between Top and Bottom", () => doFlip(), {disabled: !canAct})
      );

      // Custom rotation angle row
      const rotRow = el("div", "ui-prop-row"), rotValue = el("span", "v3d-value");
      const rotMeasure = el("span", "ui-field-measure");
      const rotInput = el("input", "ui-field");
      rotInput.type = "number"; rotInput.step = "15"; rotInput.value = String(customAngle);
      rotInput.setAttribute("aria-label", "Custom rotation angle in degrees");
      rotInput.addEventListener("change", () => { const v = +rotInput.value; if (Number.isFinite(v)) customAngle = v; });
      const applyCustomRotate = () => {
        const v = +rotInput.value;
        if (Number.isFinite(v) && v !== 0) { customAngle = v; doRotate(v); }
      };
      rotInput.addEventListener("keydown", e => {
        if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); applyCustomRotate(); }
      });
      rotMeasure.append(rotInput, el("span", "ui-field-unit", "°"));
      const rotGo = mkBtn("Rotate", "Rotate selected components by custom angle", applyCustomRotate, {disabled: !canAct});
      rotValue.append(rotMeasure, rotGo);
      rotRow.append(el("span", null, "Angle"), rotValue);

      pop.append(sec, actRow, rotRow);

      // Z standoff row when selected part has a 3D model / STEP body
      if (standoff != null) {
        const zRow = el("div", "ui-prop-row"), zValue = el("span", "v3d-value");
        const zMeasure = el("span", "ui-field-measure");
        const zInput = el("input", "ui-field");
        zInput.type = "number"; zInput.step = u === "mil" ? "5" : "0.1"; zInput.value = fmtInputVal(standoff);
        zInput.setAttribute("aria-label", "3D model Z standoff in " + unitWords);
        const applyStandoff = () => {
          const mm = parseInputMm(zInput.value);
          if (!Number.isFinite(mm)) return;
          doSetStandoff(selectedIds(), mm, {absolute: true});
        };
        zInput.addEventListener("keydown", e => {
          if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); applyStandoff(); }
        });
        zMeasure.append(zInput, el("span", "ui-field-unit", u));
        const zApply = mkBtn("Set", "Apply Z standoff to selected component 3D model", applyStandoff, {disabled: !canAct});
        zValue.append(zMeasure, zApply);
        zRow.append(el("span", null, "Standoff"), zValue);
        pop.append(zRow);
      }

      // STEP Face Snap alignment mode + gap
      const snapSeg = el("div", "v3d-seg ui-segmented");
      snapSeg.setAttribute("role", "group");
      snapSeg.setAttribute("aria-label", "STEP face snap alignment");
      for (const [k, label] of [["auto", "Auto"], ["mate", "Mate"], ["flush", "Flush"]]) {
        const b = el("button", "ui-segment", label);
        b.type = "button"; b.dataset.size = "sm";
        b.setAttribute("aria-pressed", String(snapMode === k));
        b.addEventListener("click", e => {
          e.stopPropagation();
          snapMode = k;
          for (const child of snapSeg.children) child.setAttribute("aria-pressed", String(child === b));
          viewer.hudText?.();
        });
        snapSeg.append(b);
      }
      const gapRow = el("label", "ui-prop-row");
      const gapMeasure = el("span", "ui-field-measure");
      const gapInput = el("input", "ui-field");
      gapInput.type = "number"; gapInput.step = u === "mil" ? "5" : "0.1"; gapInput.value = fmtInputVal(snapGap);
      gapInput.setAttribute("aria-label", "Face snap clearance gap in " + unitWords);
      const commitGap = () => {
        const mm = parseInputMm(gapInput.value);
        if (Number.isFinite(mm)) snapGap = mm;
      };
      gapInput.addEventListener("change", commitGap);
      gapInput.addEventListener("keydown", e => {
        if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); commitGap(); }
      });
      gapMeasure.append(gapInput, el("span", "ui-field-unit", u));
      gapRow.append(el("span", null, "Snap gap"), gapMeasure);
      pop.append(el("div", "v3d-sec", "STEP face snap"), snapSeg, gapRow);
    }

    function dispose() {
      disposed = true;
      cancelSnapHover();
      cancelDrag(true);
      mode = null;
      snapState = null;
      canvas.classList.remove("is-moving", "is-snapping");
    }

    return {
      mode: () => mode,
      isDragging: () => !!dragState,
      setMode,
      toggleMode,
      command,
      hudText,
      cancelInput,
      clearHover,
      onSceneRebuild,
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onKeyDown,
      onContextMenu,
      drawOverlay,
      renderPop,
      snapMode: () => snapMode,
      setSnapMode: m => { if (["auto", "mate", "flush"].includes(m)) snapMode = m; viewer.hudText?.(); },
      snapGap: () => snapGap,
      setSnapGap: g => { if (Number.isFinite(+g)) snapGap = +g; },
      state: () => ({mode, dragging: !!dragState, snapStep: snapState?.step || 0, snapMode, snapGap, zAxisLock}),
      dispose
    };
  }

  return Object.freeze({
    // Pure geometry & math
    rayPlaneIntersect,
    boardPlane,
    snapToGrid,
    eulerToMatrix3,
    matrix3ToEuler,
    rotationBetween,
    computeMovePlan,
    computeZMovePlan,
    rotatePlan,
    extractPlanarFaces,
    extractPlanarFacesFromStep,
    pickFace,
    computeSeatingZ,
    bodyPlacementFrame,
    computeFaceSnapTransform,
    readPartStandoff,
    // Undoable PCB model edits
    moveParts,
    setPartStandoff,
    rotateParts,
    flipParts,
    applyFaceSnap,
    // Interactive 3D viewer controller
    attach
  });
})();
