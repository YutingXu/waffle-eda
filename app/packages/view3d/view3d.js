"use strict";
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
// 3D layout view (key 3; key 2 returns to 2D). Loaded on first use by editor.js.
//
// No 3D library: a ~40-line shader pair over plain WebGL2 (or WebGL1 with ANGLE_instanced_arrays +
// OES_element_index_uint). Geometry comes from WaffleSTEP.model/mesh (board prisms with true arcs, generated or
// boxed component bodies, optional copper and silk); identical bodies share arrays and are drawn instanced.
//
// Rendering is on demand only: input, camera animation, option changes and editor refreshes request a single
// animation frame. Nothing runs while idle. Meshes follow the committed board, library and assembly data. They
// are built and uploaded on demand while visible and deleted on close.
// Pressing 3 draws the board and component bodies at once; copper, silk and mask openings follow
// in time-sliced tasks (layerJob) and STEP bodies from a worker, both cancelled when the view hides.
// Covered copper takes the mask or coverlay colour; bare copper shows only at mask openings (stencil).
// The first camera looks straight down over the 2D framing; the last one is kept per document (keep3d).
//
// API (editor.js):
//   open(ctx)            ctx: {doc, defs, project, stage, info, revision(), and optionally
//                        document(), selection(), select(ids), activate(), alive(), exportFile(name, bytes),
//                        view2d() (canvas.js camera), folder() (the folder session, for the stored 3D camera),
//                        camera3d(cam?) (optional: replaces that store)}
//   isOpen(stage)        open on that stage (no argument: on any stage)
//   close(stage)         close on that stage (no argument: all)
//   command(action, stage, param)  editor actions while 3D is open; true when handled
//   refresh()            re-check revision, document and selection (called from the editor's frame)
//   stats(stage)         renderer and build figures
// Embedded STEP models are tessellated in a worker (step-jobs.js, lazy) and replace their
// bounding boxes when ready. Collisions (toolbar; collision-3d.js, lazy) tints bodies that
// break the board's Component Clearance rule, or simply touch, at the current fold. View options ›
// Rigid-flex › Preview folded STEP writes the folded STEP export and shows it read back.
// Pure helpers for tests: math, buildScene, pick.
globalThis.Waffle3D = (() => {
  const D2R = Math.PI / 180, now = () => globalThis.performance?.now ? performance.now() : Date.now();

  // ---------------------------------------------------------------- math (column-major 4x4)
  function mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++)
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  }
  function invert(m) {
    const a = m, o = new Float64Array(16);
    const b00 = a[0] * a[5] - a[1] * a[4], b01 = a[0] * a[6] - a[2] * a[4], b02 = a[0] * a[7] - a[3] * a[4], b03 = a[1] * a[6] - a[2] * a[5];
    const b04 = a[1] * a[7] - a[3] * a[5], b05 = a[2] * a[7] - a[3] * a[6], b06 = a[8] * a[13] - a[9] * a[12], b07 = a[8] * a[14] - a[10] * a[12];
    const b08 = a[8] * a[15] - a[11] * a[12], b09 = a[9] * a[14] - a[10] * a[13], b10 = a[9] * a[15] - a[11] * a[13], b11 = a[10] * a[15] - a[11] * a[14];
    const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (!det) return null;
    const d = 1 / det;
    o[0] = (a[5] * b11 - a[6] * b10 + a[7] * b09) * d; o[1] = (a[2] * b10 - a[1] * b11 - a[3] * b09) * d;
    o[2] = (a[13] * b05 - a[14] * b04 + a[15] * b03) * d; o[3] = (a[10] * b04 - a[9] * b05 - a[11] * b03) * d;
    o[4] = (a[6] * b08 - a[4] * b11 - a[7] * b07) * d; o[5] = (a[0] * b11 - a[2] * b08 + a[3] * b07) * d;
    o[6] = (a[14] * b02 - a[12] * b05 - a[15] * b01) * d; o[7] = (a[8] * b05 - a[10] * b02 + a[11] * b01) * d;
    o[8] = (a[4] * b10 - a[5] * b08 + a[7] * b06) * d; o[9] = (a[1] * b08 - a[0] * b10 - a[3] * b06) * d;
    o[10] = (a[12] * b04 - a[13] * b02 + a[15] * b00) * d; o[11] = (a[9] * b02 - a[8] * b04 - a[11] * b00) * d;
    o[12] = (a[5] * b07 - a[4] * b09 - a[6] * b06) * d; o[13] = (a[0] * b09 - a[1] * b07 + a[2] * b06) * d;
    o[14] = (a[13] * b01 - a[12] * b03 - a[14] * b00) * d; o[15] = (a[8] * b03 - a[9] * b01 + a[10] * b00) * d;
    return o;
  }
  const add = (a, b, s = 1) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const len = a => Math.hypot(a[0], a[1], a[2]);

  // Camera: orbit about `target`; yaw/pitch in degrees, pitch in [-90, 90] (90 looks
  // straight down). The up vector is the derivative of the eye direction, so the
  // poles are well defined: pitch 90, yaw -90 is the 2D view (x right, y up).
  const TOP = {yaw: -90, pitch: 90}, BOTTOM = {yaw: 90, pitch: -90}, HOME = {yaw: -115, pitch: 38};
  function frame(cam) {
    const cy = Math.cos(cam.yaw * D2R), sy = Math.sin(cam.yaw * D2R), cp = Math.cos(cam.pitch * D2R), sp = Math.sin(cam.pitch * D2R);
    const back = [cp * cy, cp * sy, sp], up = [-sp * cy, -sp * sy, cp], fwd = [-back[0], -back[1], -back[2]];
    return {eye: add(cam.target, back, cam.dist), fwd, up, right: cross(fwd, up), back};
  }
  // View-projection for an aspect ratio; near/far hug the scene sphere {c, r}.
  // clearance: the least distance from the eye to anything drawn (clearanceOf). Inside the sphere the near
  // plane would otherwise sit at far/4000 (about 0.05 mm on a 150 mm board), leaving a 24-bit depth step of
  // 5-12 µm at 40-115 mm: the 1-3 µm package markings of STEP models then fight the body top they sit on
  // (WebKit drops them; Chrome happens to keep the later draw). Geometry clearance away along any ray inside
  // the frustum is at least clearance × cos(corner angle) deep, so the near plane can move out that far.
  function matrices(cam, aspect, sphere, clearance = 0) {
    const f = frame(cam), {eye, up, right, back} = f;
    const view = new Float32Array([right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0,
      -dot(right, eye), -dot(up, eye), -dot(back, eye), 1]);
    const r = sphere?.r || cam.dist, dc = sphere ? len(sub(sphere.c, eye)) : cam.dist;
    const tan = Math.tan(cam.fov * D2R / 2), corner = 1 / Math.hypot(1, tan * Math.hypot(1, aspect));
    const far = Math.max(dc + r * 1.2, 1e-3), clear = clearance > 0 && Number.isFinite(clearance) ? Math.min(clearance * corner * 0.98, far / 2) : 0;
    const near = Math.max(dc - r * 1.2, far / 4000, clear);
    const t = 1 / Math.tan(cam.fov * D2R / 2);
    const proj = new Float32Array([t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0]);
    return {...f, view, proj, vp: mul(proj, view), near, far};
  }
  // Least distance from point p to the boxes [x0, y0, z0, x1, y1, z1] that pass keep (0 inside one).
  function clearanceOf(p, batches, keep = () => true) {
    let d2 = Infinity;
    for (const b of batches) for (const x of b.instances) {
      if (!keep(x)) continue;
      const q = x.box, dx = Math.max(q[0] - p[0], 0, p[0] - q[3]), dy = Math.max(q[1] - p[1], 0, p[1] - q[4]), dz = Math.max(q[2] - p[2], 0, p[2] - q[5]);
      d2 = Math.min(d2, dx * dx + dy * dy + dz * dz);
      if (!d2) return 0;
    }
    return Math.sqrt(d2);
  }
  // Ray through normalised device coordinates (x right, y up, both in [-1, 1]).
  function ray(cam, aspect, nx, ny) {
    const f = frame(cam), t = Math.tan(cam.fov * D2R / 2);
    const d = add(add(f.fwd, f.right, nx * t * aspect), f.up, ny * t), l = len(d);
    return {o: f.eye, d: [d[0] / l, d[1] / l, d[2] / l]};
  }
  function project(vp, p, w, h) {
    const x = vp[0] * p[0] + vp[4] * p[1] + vp[8] * p[2] + vp[12], y = vp[1] * p[0] + vp[5] * p[1] + vp[9] * p[2] + vp[13];
    const W = vp[3] * p[0] + vp[7] * p[1] + vp[11] * p[2] + vp[15];
    return W > 1e-9 ? [(x / W + 1) / 2 * w, (1 - y / W) / 2 * h] : null;
  }
  // Slab test; returns the entry distance (0 when inside) or Infinity.
  function rayBox(o, d, b) {
    let t0 = 0, t1 = Infinity;
    for (let k = 0; k < 3; k++) {
      if (Math.abs(d[k]) < 1e-12) { if (o[k] < b[k] || o[k] > b[k + 3]) return Infinity; continue; }
      let a = (b[k] - o[k]) / d[k], c = (b[k + 3] - o[k]) / d[k];
      if (a > c) { const s = a; a = c; c = s; }
      if (a > t0) t0 = a; if (c < t1) t1 = c;
      if (t0 > t1) return Infinity;
    }
    return t0;
  }
  // Möller–Trumbore, double-sided; P is a flat xyz array.
  function rayTri(o, d, P, i0, i1, i2) {
    const ax = P[i0 * 3], ay = P[i0 * 3 + 1], az = P[i0 * 3 + 2];
    const e1x = P[i1 * 3] - ax, e1y = P[i1 * 3 + 1] - ay, e1z = P[i1 * 3 + 2] - az, e2x = P[i2 * 3] - ax, e2y = P[i2 * 3 + 1] - ay, e2z = P[i2 * 3 + 2] - az;
    const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x, det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-14) return Infinity;
    const inv = 1 / det, tx = o[0] - ax, ty = o[1] - ay, tz = o[2] - az, u = (tx * px + ty * py + tz * pz) * inv;
    if (u < 0 || u > 1) return Infinity;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x, v = (d[0] * qx + d[1] * qy + d[2] * qz) * inv;
    if (v < 0 || u + v > 1) return Infinity;
    const t = (e2x * qx + e2y * qy + e2z * qz) * inv;
    return t > 1e-9 ? t : Infinity;
  }
  const geometryBounds = new WeakMap();
  function boxOf(P) {
    if (geometryBounds.has(P)) return geometryBounds.get(P);
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { const v = P[i + k]; if (v < b[k]) b[k] = v; if (v > b[k + 3]) b[k + 3] = v; }
    geometryBounds.set(P, b);
    return b;
  }
  const sphereOf = b => ({c: [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2], r: Math.max(1e-3, Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]) / 2)});
  // Camera that frames box b at the current (or given) angles.
  function cameraFor(b, aspect, angles = HOME, fov = 30) {
    const s = sphereOf(b), half = Math.min(fov, 2 * Math.atan(Math.tan(fov * D2R / 2) * aspect) / D2R) * D2R / 2;
    return {target: s.c, dist: s.r / Math.sin(half) * 1.04, yaw: angles.yaw, pitch: angles.pitch, fov};
  }
  // Straight down over the 2D view's centre at its zoom (v2: canvas.js camera(): cx, cy, scale px/mm,
  // flipped). The board's top face (bottom face when flipped) fills the canvas as the 2D view did.
  function cameraFrom2D(v2, thickness, [w, h], fov = 30) {
    if (!v2 || !(v2.scale > 0) || !Number.isFinite(v2.cx) || !Number.isFinite(v2.cy) || !(h > 0)) return null;
    const dist = h / v2.scale / 2 / Math.tan(fov * D2R / 2), angles = v2.flipped ? BOTTOM : TOP;
    return {target: [v2.cx, -v2.cy, v2.flipped ? 0 : thickness || 0], dist, yaw: angles.yaw, pitch: angles.pitch, fov};
  }
  function orbit(cam, dx, dy) {
    return {...cam, yaw: cam.yaw - dx * 0.35, pitch: Math.max(-90, Math.min(90, cam.pitch + dy * 0.35))};
  }
  // Drag by (dx, dy) pixels in a viewport `h` pixels high: the point under the cursor follows it.
  function pan(cam, dx, dy, h, depth = cam.dist) {
    const f = frame(cam), w = 2 * depth * Math.tan(cam.fov * D2R / 2) / Math.max(1, h);
    return {...cam, target: add(add(cam.target, f.right, -dx * w), f.up, dy * w)};
  }
  // Scale the camera rig about p: p keeps its place on screen.
  function zoomAt(cam, p, factor, min = 1e-3, max = 1e6) {
    const d = Math.max(min, Math.min(max, cam.dist * factor)), f = d / cam.dist;
    return {...cam, dist: d, target: p ? add(p, sub(cam.target, p), f) : cam.target};
  }
  // The lamp stands over the board's back left corner, on the side looked at: from the top left in the top view.
  // It stays there as the camera turns, and so do the shadows.
  const lightOver = side => [-0.5 * side, 0.3, 0.812 * side];
  const flipped = cam => ({...cam, yaw: cam.yaw + 180, pitch: -cam.pitch});
  // canvas.js boardStep() for this camera: a step along the screen's axes as one along the nearest board axes (Y down).
  function boardStep(cam, [x, y]) {
    const [rx, ry] = frame(cam).right, below = cam.pitch < 0 ? -1 : 1;
    const right = Math.abs(rx) >= Math.abs(ry) ? [Math.sign(rx), 0] : [0, -Math.sign(ry)];
    return [x * right[0] - y * below * right[1], x * right[1] + y * below * right[0]];
  }
  function lerpCam(a, b, t) {
    let dy = ((b.yaw - a.yaw) % 360 + 540) % 360 - 180;
    return {target: a.target.map((v, i) => v + (b.target[i] - v) * t), dist: a.dist * Math.pow(b.dist / a.dist, t), yaw: a.yaw + dy * t, pitch: a.pitch + (b.pitch - a.pitch) * t, fov: a.fov};
  }
  const ease = t => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  // ---------------------------------------------------------------- scene
  // Batches of instances that share one body. Board, stiffener and layer meshes are
  // single instances with an identity matrix; components group by shared arrays.
  // Bare copper is metal. A body only has a colour: greys, also bluish ones, and pale golds are what models give leads,
  // shields and contacts; white, black, yellow and orange are plastics, and so is the tan of resistor and capacitor bodies. Models that name no colours are all one grey, and
  // so are generated boxes, so a part of a single colour says nothing. shown: the colours of the body's part.
  function isMetal(kind, color, shown) {
    if (kind === "opening" || kind === "barrel") return true;
    if (!color || !(shown?.size > 1)) return false;
    const [red, green, blue] = color, hi = Math.max(...color), lo = Math.min(...color);
    if (hi - lo < (blue === hi ? 0.15 : 0.06)) return hi > 0.55 && hi < 0.94;
    return hi > 0.6 && hi - lo > 0.25 && lo > hi / 3 && red === hi && blue === lo && green > lo + 0.6 * (hi - lo);
  }
  function buildScene(meshed) {
    const batches = [], byArray = new Map(), parts = [], colors = new Map(), owner = x => x.id ?? x.ref;
    let triangles = 0, cpuBytes = 0;
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], grow = b => { for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], b[k]); box[k + 3] = Math.max(box[k + 3], b[k + 3]); } };
    for (const p of meshed.parts) {
      if (!p.indices?.length) continue;
      let b = byArray.get(p.positions);
      if (!b) {
        b = {kind: p.kind, side: p.side || null, layerKey: p.layerKey || null, name: p.name, positions: p.positions, normals: p.normals, indices: p.indices, walls: p.walls || null, box: boxOf(p.positions), instances: [], gl: null};
        byArray.set(p.positions, b); batches.push(b);
        cpuBytes += p.positions.byteLength + p.normals.byteLength + p.indices.byteLength + (p.walls?.byteLength || 0);
      }
      const M = p.matrix, inst = {kind: p.kind, bodyRecord: p.bodyRecord, id: p.id || null, ref: p.ref || p.name, side: p.side || null, layerKey: p.layerKey || null, color: p.color, cover: p.cover, opacity: p.opacity, draft: p.draft, matrix: M,
        inv: invert(M), box: globalThis.WaffleGeometry.affine3D.bounds(M, b.box), batch: b, boundsOnly: !!p.boundsOnly};
      b.instances.push(inst); triangles += p.indices.length / 3;
      if (p.color && p.kind === "component") {
        if (!colors.has(owner(inst))) colors.set(owner(inst), new Set());
        colors.get(owner(inst)).add(String(p.color));
      }
      if (p.kind === "component" && !p.sub && p.draft !== "made") parts.push(inst);
      grow(inst.box);
    }
    for (const b of batches) b.metal = isMetal(b.kind, b.instances[0].color, colors.get(owner(b.instances[0])));
    return {batches, parts, box, sphere: sphereOf(box), triangles, cpuBytes};
  }
  // Copper and silk are 15-35 µm prisms: their walls and the caps facing the board are
  // never seen, so keep only the outward caps and compact the vertices (about a third).
  function outerCaps(p) {
    const N = p.normals, I = p.indices, sign = p.side === "Bottom" ? -1 : 1, map = new Int32Array(p.positions.length / 3).fill(-1);
    const keep = [];
    for (let i = 0; i < I.length; i += 3) if (N[I[i] * 3 + 2] * sign > 0.5) keep.push(I[i], I[i + 1], I[i + 2]);
    let n = 0;
    for (const v of keep) if (map[v] < 0) map[v] = n++;
    const P = new Float32Array(n * 3), Q = new Float32Array(n * 3), J = new Uint32Array(keep.length);
    for (let v = 0; v < map.length; v++) { const k = map[v]; if (k < 0) continue; for (let c = 0; c < 3; c++) { P[k * 3 + c] = p.positions[v * 3 + c]; Q[k * 3 + c] = N[v * 3 + c]; } }
    for (let i = 0; i < keep.length; i++) J[i] = map[keep[i]];
    return {...p, positions: P, normals: Q, indices: J};
  }
  // For many rays from the eye to points within px pixels of (x, y): the triangles of a mesh (in world coordinates) that can lie
  // before a point, from a list for each square of that window. A mesh is gone through once, when a ray first needs it.
  function trianglesBefore(vp, [x, y], [w, h], px) {
    const n = 8, k = n / 2 / px, sorted = new Map(), row = f => [0, 4, 8, 12].map(f);
    const U = row(i => k * (vp[i] * w / 2 + vp[i + 3] * (w / 2 - x + px))), V = row(i => k * (vp[i + 3] * (h / 2 - y + px) - vp[i + 1] * h / 2)), W = row(i => vp[i + 3]);
    const on = (r, a, b, c) => r[0] * a + r[1] * b + r[2] * c + r[3];
    const clampCell = v => Math.max(0, Math.min(n - 1, Math.floor(v)));
    const sort = ({positions: P, indices: I}) => {
      const cells = Array.from({length: n * n}, () => ({positions: P, indices: []})), at = new Float32Array(P.length / 3 * 2);
      for (let i = 0, j = 0; i < P.length; i += 3) {
        const d = on(W, P[i], P[i + 1], P[i + 2]), q = d > 1e-9 ? 1 / d : NaN; // behind the eye: anywhere
        at[j++] = on(U, P[i], P[i + 1], P[i + 2]) * q; at[j++] = on(V, P[i], P[i + 1], P[i + 2]) * q;
      }
      for (let i = 0; i < I.length; i += 3) {
        const a = I[i] * 2, b = I[i + 1] * 2, c = I[i + 2] * 2;
        let u0 = Math.min(at[a], at[b], at[c]) - 0.01, u1 = Math.max(at[a], at[b], at[c]) + 0.01, v0 = Math.min(at[a + 1], at[b + 1], at[c + 1]) - 0.01, v1 = Math.max(at[a + 1], at[b + 1], at[c + 1]) + 0.01;
        if (u1 < 0 || v1 < 0 || u0 > n || v0 > n) continue;
        if (u0 !== u0) { u0 = v0 = 0; u1 = v1 = n; }
        u1 = clampCell(u1); v1 = clampCell(v1);
        for (let v = clampCell(v0); v <= v1; v++) for (let u = clampCell(u0); u <= u1; u++) cells[v * n + u].indices.push(I[i], I[i + 1], I[i + 2]);
      }
      sorted.set(P, cells);
      return cells;
    };
    return (mesh, p) => {
      const d = on(W, ...p);
      return (sorted.get(mesh.positions) || sort(mesh))[clampCell(on(V, ...p) / d) * n + clampCell(on(U, ...p) / d)];
    };
  }
  // Nearest hit along a world ray. Components test a world box, then their
  // triangles in the part frame; board and layers (opts.surfaces) test triangles. With
  // opts.within any hit nearer than that will do; opts.mesh gives the triangles of a batch that are worth a test.
  function pick(scene, o, d, opts = {}) {
    const visible = opts.visible || (() => true), clip = opts.clip;
    let best = {t: opts.within ?? Infinity, inst: null, point: null};
    const keep = t => { if (!clip) return true; const p = add(o, d, t); return dot(p, clip.n) <= clip.d + 1e-9; };
    const test = (inst, lo, ld, scale) => {
      const {positions: P, indices: I} = opts.mesh?.(inst.batch) || inst.batch;
      for (let i = 0; i < I.length; i += 3) {
        const t = rayTri(lo, ld, P, I[i], I[i + 1], I[i + 2]) * scale;
        if (t < best.t && keep(t)) { best = {t, inst, point: null}; if (opts.within) return; }
      }
    };
    for (const b of scene.batches) {
      if (b.kind !== "component" && !opts.surfaces) continue;
      for (const inst of b.instances) {
        if (!visible(inst) || opts.within && best.inst) continue;
        const tb = rayBox(o, d, inst.box);
        if (!(tb < best.t)) continue;
        if (b.kind !== "component") { test(inst, o, d, 1); continue; }
        const A = globalThis.WaffleGeometry.affine3D, lo = A.point(inst.inv, o), ld = A.direction(inst.inv, d), l = len(ld);
        test(inst, lo, [ld[0] / l, ld[1] / l, ld[2] / l], 1 / l);
      }
    }
    if (best.inst) best.point = add(o, d, best.t);
    return best;
  }

  // ---------------------------------------------------------------- GL
  const VS = `
attribute vec3 aPos;attribute vec3 aNor;attribute vec4 aM0;attribute vec4 aM1;attribute vec4 aM2;attribute vec4 aM3;attribute vec4 aCol;attribute float aWall;
uniform mat4 uVP;varying vec3 vN;varying vec3 vW;varying vec4 vC;varying float vWall;
void main(){vWall=aWall;mat4 M=mat4(aM0,aM1,aM2,aM3);vec4 w=M*vec4(aPos,1.0);vW=w.xyz;vN=mat3(M)*aNor;vC=aCol;gl_Position=uVP*w;}`;
  // Light is reckoned in linear light; the square of a colour is near enough and spares software drawing the powers.
  // With uShade it holds shadows and the shade between parts, baked for the side looked at (bakeShade). uFloor: half the
  // thickness of the board, 0 without shade. uOwn: from which height over the board a face has a shade of its own, out of
  // reach for the board and what lies in its faces.
  const FS = `
precision highp float;
uniform vec3 uEye;uniform vec3 uLight;uniform vec3 uHemi;uniform vec4 uClip;uniform float uEdge;uniform vec4 uCore;uniform float uMetal;
uniform sampler2D uShade;uniform vec4 uArea;uniform float uFloor;uniform float uOwn;uniform float uCoat;
varying vec3 vN;varying vec3 vW;varying vec4 vC;varying float vWall;
// How much of the sky and of the lamp reaches a point: the board's face has its own, a part's top has its own (read
// a little inside its edge), and a wall goes from that of the board beside it to full light above.
vec2 reach(float up){
  if(uFloor<=0.0)return vec2(1.0);
  vec2 at=(vW.xy+vN.xy*(up>0.5?-0.2:0.15)-uArea.xy)*uArea.zw;float rise=(vW.z-uFloor)*uHemi.z-uFloor;vec4 t=texture2D(uShade,at);
  return rise<uOwn?t.rg:mix(mix(t.rg,vec2(1.0),clamp(rise/2.5,0.0,1.0)),t.ba,smoothstep(0.5,0.9,up));
}
// What a surface mirrors: a room with a dim floor and a bright ceiling, and the lamp.
float room(vec3 R){return mix(0.16,0.88,smoothstep(-0.25,0.9,R.z*uHemi.z))+0.9*smoothstep(0.80,0.99,dot(R,uLight));}
void main(){
  if(uClip.x+uClip.y+uClip.z!=0.0&&dot(vW,uClip.xyz)>uClip.w)discard;
  vec3 N=normalize(vN);vec3 V=normalize(uEye-vW);vec3 base=vC.rgb;
  // Back faces are only visible through a section: paint them as the cut material.
  if(!gl_FrontFacing){gl_FragColor=vec4(uCore.a>0.0?uCore.rgb*0.8:vC.rgb*0.5,vC.a);return;}
  // A board's walls show its core. A folded board says which they are (vWall); a flat one's stand upright.
  float coat=uCoat;
  if(uCore.a>0.0&&(vWall<0.0?abs(N.z)<0.5:vWall>0.5)){base=uCore.rgb;coat=0.0;}
  base*=base;
  float up=N.z*uHemi.z,facing=abs(dot(N,V)),graze=1.0-facing;vec2 open=reach(up);
  float dull=(mix(0.12,0.34,0.5+0.5*up)+0.08*facing)*open.x+0.72*max(dot(N,uLight),0.0)*open.y;
  float mirror=room(reflect(-V,N))*mix(0.35,1.0,open.x)*mix(0.6,1.0,open.y),shallow=graze*graze*graze*graze*graze,gloss=0.004+0.12*shallow;
  vec3 c=mix(base*dull+gloss*mirror,base*(0.25*dull+mirror),uMetal)*mix(1.0-uEdge,1.0,sqrt(facing));
  // The solder mask is glossy: it mirrors the lamp as a glint with a soft edge, which travels as the board turns.
  float lamp=max(dot(reflect(-V,N),uLight),0.0);
  c+=coat*open.y*(0.035+shallow)*(1.2*pow(lamp,9.0)+5.0*pow(lamp,110.0));
  gl_FragColor=vec4(sqrt(min(c,1.0)),vC.a);
}`;
  // Two passes over the scene seen straight from above or below bake the shade. RELIEF_FS writes heights; their square
  // root keeps the steps of a byte fine near the board, where most parts are. SHADE_FS reads them around each point:
  // the parts that hide the sky (red or blue) and the lamp (green or alpha). uHeight: the plane heights count from, span, side.
  const RELIEF_FS = `
precision highp float;uniform vec3 uHeight;varying vec3 vN;varying vec3 vW;varying vec4 vC;varying float vWall;
void main(){gl_FragColor=vec4(sqrt(clamp((vW.z-uHeight.x)*uHeight.z/uHeight.y,0.0,1.0)));}`;
  const SHADE_FS = `
precision highp float;uniform vec3 uHeight;uniform vec3 uLight;uniform sampler2D uRelief;uniform vec4 uArea;uniform float uTexels;
varying vec3 vN;varying vec3 vW;varying vec4 vC;varying float vWall;
float height(vec2 p,float w){float v=texture2D(uRelief,(p-uArea.xy)*uArea.zw,log2(max(w*uTexels,1.0))).r;return v*v*uHeight.y;}
void main(){
  float z=(vW.z-uHeight.x)*uHeight.z,hidden=0.0,lit=1.0,run=max(0.0,uHeight.y-z)/(uLight.z*uHeight.z);
  for(int i=0;i<16;i++){
    float k=(float(i)+0.5)/16.0,r=0.1+5.0*k*k,a=2.39996*float(i),h=max(0.0,height(vW.xy+vec2(cos(a),sin(a))*r,r*0.7)-z);
    hidden+=h/sqrt(h*h+r*r);
  }
  // Finer steps towards the lamp: with fewer, the shadow of a tall part has stairs in its side.
  for(int i=0;i<64;i++){
    float k=float(i+1)/64.0,r=run*k*k,w=0.1+r*0.22;
    lit=min(lit,1.0-smoothstep(0.0,w,height(vW.xy+uLight.xy*r,w*0.6)-z-uLight.z*uHeight.z*r-0.08));
  }
  hidden=1.0-hidden/16.0;hidden*=hidden;gl_FragColor=vec4(hidden,lit,hidden,lit);
}`;
  const STANDS = new Set(["component", "stiffener", "enclosure"]);
  // Returns null when neither WebGL2 nor WebGL1 with the needed extensions is available.
  // info: tells the user what the view goes without.
  function createRenderer(canvas, info = null) {
    const attrs = {antialias: true, depth: true, stencil: true, alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "default"};
    let gl = canvas.getContext("webgl2", attrs), version = 2, inst = null;
    if (!gl) { gl = canvas.getContext("webgl", attrs) || canvas.getContext("experimental-webgl", attrs); version = 1; }
    if (!gl) return null;
    const divisor = (i, n) => version === 2 ? gl.vertexAttribDivisor(i, n) : inst.vertexAttribDivisorANGLE(i, n);
    const drawInst = (count, indexType, n) => version === 2 ? gl.drawElementsInstanced(gl.TRIANGLES, count, indexType, 0, n) : inst.drawElementsInstancedANGLE(gl.TRIANGLES, count, indexType, 0, n);
    const live = new Set(), sizes = new Map();
    const shaders = [], programs = [], shades = new Map();
    let main, relief, shade, samples, stencilAvailable, batches = [], moved = false, shadeless = false;
    const buffer = (target, data, usage = gl.STATIC_DRAW) => {
      const b = gl.createBuffer(); live.add(b); gl.bindBuffer(target, b); gl.bufferData(target, data, usage); sizes.set(b, data.byteLength); return b;
    };
    const drop = b => { if (b && live.delete(b)) { sizes.delete(b); gl.deleteBuffer(b); } };
    const dropVertexArray = g => { if (g.vao) { gl.deleteVertexArray(g.vao); g.vao = null; } };
    function shader(type, src) {
      const s = gl.createShader(type);
      if (!s) throw Error("3D shader could not be created.");
      shaders.push(s); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw Error("3D shader: " + gl.getShaderInfoLog(s));
      return s;
    }
    // A program over the shared vertex shader (shaders[0]), and its uniforms by name.
    function program(fragment, ...uniforms) {
      const p = gl.createProgram();
      if (!p) throw Error("3D program could not be created.");
      programs.push(p); gl.attachShader(p, shaders[0]); gl.attachShader(p, shader(gl.FRAGMENT_SHADER, fragment));
      ["aPos", "aNor", "aM0", "aM1", "aM2", "aM3", "aCol", "aWall"].forEach((n, i) => gl.bindAttribLocation(p, i, n));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS) && !gl.isContextLost()) throw Error("3D program: " + gl.getProgramInfoLog(p));
      return {p, U: Object.fromEntries(uniforms.map(n => [n, gl.getUniformLocation(p, n)]))};
    }
    function enableAttributes() {
      for (let i = 0; i < 7; i++) { gl.enableVertexAttribArray(i); divisor(i, i >= 2 ? 1 : 0); }
    }
    try {
      if (version === 1) {
        inst = gl.getExtension("ANGLE_instanced_arrays");
        if (!inst || !gl.getExtension("OES_element_index_uint")) { dispose(); return null; }
      }
      shader(gl.VERTEX_SHADER, VS);
      main = program(FS, "uVP", "uEye", "uLight", "uHemi", "uClip", "uEdge", "uCore", "uMetal", "uShade", "uArea", "uFloor", "uOwn", "uCoat");
      gl.useProgram(main.p); enableAttributes(); gl.vertexAttrib1f(7, -1);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
      samples = gl.getParameter(gl.SAMPLES) || 0;
      stencilAvailable = (gl.getContextAttributes?.()?.stencil ?? true) && gl.getParameter(gl.STENCIL_BITS) > 0;
    } catch (error) {
      dispose();
      throw error;
    }
    function upload(scene, incremental = false) {
      if (!incremental) release();
      else if (batches === scene.batches) return;
      // Reuse substrate, layer and already-visible component buffers when another
      // component model becomes ready. Only removed or replaced arrays leave the GPU.
      const previous = new Map(batches.map(b => [b.positions, b]));
      for (const b of scene.batches) {
        const old = previous.get(b.positions);
        if (old?.gl && old.normals === b.normals && old.indices === b.indices && old.walls === b.walls) {
          b.gl = old.gl; old.gl = null;
          continue;
        }
        // WebGL2 reserves 0xffff for primitive restart with UNSIGNED_SHORT.
        const narrow = b.indices instanceof Uint32Array && b.positions.length / 3 <= 0xffff && b.indices.every(i => i < 0xffff);
        const indices = narrow ? new Uint16Array(b.indices) : b.indices;
        b.gl = {pos: buffer(gl.ARRAY_BUFFER, b.positions), nor: buffer(gl.ARRAY_BUFFER, b.normals), wall: b.walls && buffer(gl.ARRAY_BUFFER, b.walls), idx: buffer(gl.ELEMENT_ARRAY_BUFFER, indices),
          indexType: narrow ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT,
          inst: null, cap: 0, count: 0, data: null, vao: null};
      }
      release(); batches = scene.batches;
    }
    // Instance data: 16 floats of matrix and 4 of colour per visible instance. A body that came or went leaves the
    // shade out of date, and so does one that moved, once it rests (draw); a colour does not.
    function instances(b, list) {
      const n = list.length, g = b.gl;
      if (!g.data || g.data.length < n * 20) g.data = new Float32Array(Math.max(20, n * 20));
      const D = g.data;
      let changed = !g.inst || g.count !== n;
      if (changed) dropShades();
      for (let i = 0; i < n; i++) {
        const x = list[i], start = i * 20;
        if (!changed) {
          for (let k = 0; k < 16; k++) if (D[start + k] !== Math.fround(x.matrix[k])) { changed = moved = true; break; }
          for (let k = 0; k < 4; k++) if (D[start + 16 + k] !== Math.fround(x.rgba[k])) { changed = true; break; }
        }
        if (changed) { D.set(x.matrix, start); D.set(x.rgba, start + 16); }
      }
      if (!changed) return;
      if (!g.inst || g.cap < n) {
        // A vertex array captures the instance buffer as well as the mesh.
        dropVertexArray(g); drop(g.inst);
        g.inst = buffer(gl.ARRAY_BUFFER, D, gl.DYNAMIC_DRAW); g.cap = D.length / 20;
      }
      else { gl.bindBuffer(gl.ARRAY_BUFFER, g.inst); gl.bufferSubData(gl.ARRAY_BUFFER, 0, D.subarray(0, n * 20)); }
      g.count = n;
    }
    function bind(b) {
      const g = b.gl;
      if (version === 2) {
        if (g.vao) { gl.bindVertexArray(g.vao); return; }
        g.vao = gl.createVertexArray();
        gl.bindVertexArray(g.vao);
        if (g.vao) enableAttributes();
        // The default vertex array is configured above if allocation fails.
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, g.pos); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.nor); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      if (g.wall) { gl.enableVertexAttribArray(7); gl.bindBuffer(gl.ARRAY_BUFFER, g.wall); gl.vertexAttribPointer(7, 1, gl.FLOAT, false, 0, 0); } else gl.disableVertexAttribArray(7);
      gl.bindBuffer(gl.ARRAY_BUFFER, g.inst);
      for (let k = 0; k < 4; k++) gl.vertexAttribPointer(2 + k, 4, gl.FLOAT, false, 80, k * 16);
      gl.vertexAttribPointer(6, 4, gl.FLOAT, false, 80, 64);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.idx);
    }
    // Exposed copper: copper marks its pixels in the stencil (bit 1 top, 2 bottom), anything opaque drawn
    // after it clears them, and the solder mask openings (kind "opening", drawn last) paint bare copper only
    // where copper shows. Copper elsewhere keeps its mask tint. Without a stencil buffer the openings
    // simply draw over the copper.
    function stencil(b) {
      const bit = b.side === "Bottom" ? 2 : 1;
      if (b.kind === "opening") { gl.stencilFunc(gl.EQUAL, bit, 3); gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP); }
      else { gl.stencilFunc(gl.ALWAYS, b.kind === "copper" ? bit : 0, 3); gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE); }
      // Openings lie in the plane of the copper they expose.
      if (b.kind === "opening") { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -4); } else gl.disable(gl.POLYGON_OFFSET_FILL);
    }
    function target(n) {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return texture;
    }
    // The programs that bake the shade. A context that cannot make them draws without shadows, and says so once.
    function shadeReady() {
      if (shade || shadeless) return !shadeless;
      try {
        relief = program(RELIEF_FS, "uVP", "uHeight");
        shade = program(SHADE_FS, "uVP", "uHeight", "uLight", "uRelief", "uArea", "uTexels");
      } catch (error) { shadeless = true; info?.("The 3D view is drawn without shadows. " + error.message); }
      return !shadeless;
    }
    // Bakes the shade of one side (1 above, -1 below) for draw: once for a scene, on the first frame that shows the
    // side. floor: half the board's thickness. Its texture is null where the context cannot draw to one.
    // Heights count from the board's middle plane, or from the face of a flex region that lies beyond it: what lies
    // lower, seen past the edge or through a hole, has no shade of its own (own, as uOwn).
    function bakeShade({box, floor, light}, side, list) {
      const base = side * list.reduce((z, b) => b.kind === "board" ? Math.min(z, side * b.box[side > 0 ? 5 : 2]) : z, side * floor);
      const span = Math.max(side * ((side > 0 ? box[5] : box[2]) - base), 1e-3), width = Math.max(box[3] - box[0], box[4] - box[1]) * 1.06;
      const n = 2 ** Math.max(8, Math.min(11, Math.round(Math.log2(width * 10)))), x = (box[0] + box[3] - width) / 2, y = (box[1] + box[4] - width) / 2;
      const area = [x, y, 1 / width, 1 / width], k = 2 / width, d = -side / span, solids = list.filter(b => b.gl?.count && ["board", "stiffener", "component"].includes(b.kind));
      const vp = new Float32Array([k, 0, 0, 0, 0, k, 0, 0, 0, 0, d, 0, -1 - x * k, -1 - y * k, -base * d, 1]);
      if (!shadeReady()) return {texture: null, area, floor: 0};
      const frame = gl.createFramebuffer(), depth = gl.createRenderbuffer();
      const pass = bodies => { for (const b of bodies) { bind(b); drawInst(b.indices.length, b.gl.indexType, b.gl.count); } };
      const use = ({p, U}) => { gl.useProgram(p); gl.uniformMatrix4fv(U.uVP, false, vp); gl.uniform3f(U.uHeight, base, span, side); };
      gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
      gl.bindRenderbuffer(gl.RENDERBUFFER, depth); gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, n, n);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      const heights = target(n);
      let texture = null;
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        gl.viewport(0, 0, n, n); gl.disable(gl.BLEND); gl.disable(gl.STENCIL_TEST); gl.disable(gl.POLYGON_OFFSET_FILL); gl.depthMask(true);
        gl.enable(gl.CULL_FACE); gl.cullFace(side > 0 ? gl.BACK : gl.FRONT);
        gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        use(relief); pass(solids); gl.generateMipmap(gl.TEXTURE_2D);
        texture = target(n); gl.bindTexture(gl.TEXTURE_2D, heights);
        // Off the board, where copper may stick out over its edge, is in full light.
        gl.clearColor(1, 1, 0.75, 0.75); gl.clear(gl.COLOR_BUFFER_BIT);
        use(shade); gl.uniform3fv(shade.U.uLight, light); gl.uniform4fv(shade.U.uArea, area); gl.uniform1f(shade.U.uTexels, n / width);
        // The tops of parts and stiffeners where they are the highest, then the board's whole face, under them too.
        gl.colorMask(false, false, true, true); pass(solids.filter(b => b.kind !== "board"));
        gl.disable(gl.DEPTH_TEST); gl.colorMask(true, true, false, false); pass(solids.filter(b => b.kind === "board"));
        gl.enable(gl.DEPTH_TEST); gl.colorMask(true, true, true, true); gl.cullFace(gl.BACK);
        gl.bindTexture(gl.TEXTURE_2D, texture); gl.generateMipmap(gl.TEXTURE_2D);
        sizes.set(texture, Math.round(n * n * 16 / 3));
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(frame); gl.deleteRenderbuffer(depth); gl.deleteTexture(heights);
      return {texture, area, floor: texture ? floor : 0, own: side * (base - floor) - floor};
    }
    function dropShades() {
      for (const {texture} of shades.values()) if (texture) { sizes.delete(texture); gl.deleteTexture(texture); }
      shades.clear(); moved = false;
    }
    // f: {w, h, bg, m (matrices), shade: {box, floor} (bakeShade) or null for light without shadows, dragging: a part is on the move and keeps the shadow it had, light, hemi, clip [nx,ny,nz,d] or null, edge, core, opaque: [batch], blend: [batch]}
    function draw(f) {
      let calls = 0;
      const side = f.hemi[2], {U} = main;
      if (moved && !f.dragging) dropShades();
      if (f.shade && !shades.has(side)) shades.set(side, bakeShade({...f.shade, light: f.light}, side, f.opaque));
      const shadow = f.shade ? shades.get(side) : null;
      gl.viewport(0, 0, f.w, f.h);
      gl.clearColor(f.bg[0], f.bg[1], f.bg[2], 1); gl.clearStencil(0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | (stencilAvailable ? gl.STENCIL_BUFFER_BIT : 0));
      gl.useProgram(main.p);
      gl.uniformMatrix4fv(U.uVP, false, f.m.vp); gl.uniform3fv(U.uEye, f.m.eye); gl.uniform3fv(U.uLight, f.light); gl.uniform3fv(U.uHemi, f.hemi);
      gl.uniform4fv(U.uClip, f.clip || [0, 0, 0, 0]); gl.uniform1f(U.uEdge, f.edge);
      gl.uniform1f(U.uFloor, shadow?.floor || 0);
      if (shadow) { gl.bindTexture(gl.TEXTURE_2D, shadow.texture); gl.uniform4fv(U.uArea, shadow.area); }
      const clipped = !!f.clip;
      const pass = (list, blend) => {
        if (blend) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); } else { gl.disable(gl.BLEND); gl.depthMask(true); }
        if (stencilAvailable && !blend) gl.enable(gl.STENCIL_TEST); else gl.disable(gl.STENCIL_TEST);
        for (const b of list) {
          if (!b.gl?.count) continue;
          if (stencilAvailable && !blend) stencil(b);
          else if (b.kind === "opening") { gl.enable(gl.POLYGON_OFFSET_FILL); gl.polygonOffset(-1, -4); } else gl.disable(gl.POLYGON_OFFSET_FILL);
          // Closed solids: cull back faces unless a section shows their insides.
          if (clipped || blend && b.kind !== "board") gl.disable(gl.CULL_FACE); else gl.enable(gl.CULL_FACE);
          gl.uniform4fv(U.uCore, b.kind === "board" && f.core ? f.core : [0, 0, 0, 0]);
          gl.uniform1f(U.uMetal, b.metal ? 1 : 0); gl.uniform1f(U.uCoat, b.coat || 0); gl.uniform1f(U.uOwn, shadow && STANDS.has(b.kind) ? shadow.own : 1e6);
          bind(b); drawInst(b.indices.length, b.gl.indexType, b.gl.count); calls++;
        }
      };
      pass(f.opaque, false); if (f.blend.length) pass(f.blend, true);
      // Geometry uploads may bind the element buffer between frames.
      if (version === 2 && calls) gl.bindVertexArray(null);
      gl.depthMask(true); gl.disable(gl.STENCIL_TEST); gl.disable(gl.POLYGON_OFFSET_FILL);
      return calls;
    }
    function release() {
      for (const b of batches) {
        if (!b.gl) continue;
        dropVertexArray(b.gl); drop(b.gl.pos); drop(b.gl.nor); drop(b.gl.wall); drop(b.gl.idx); drop(b.gl.inst); b.gl = null;
      }
      batches = [];
      dropShades();
    }
    function bytes() { let n = 0; for (const v of sizes.values()) n += v; return n; }
    function dispose() {
      release();
      for (const b of [...live]) drop(b);
      gl.useProgram(null);
      for (const p of programs) gl.deleteProgram(p);
      for (const shader of shaders) gl.deleteShader(shader);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    return {gl, version, samples, upload, instances, draw, release, dispose, bytes, live: () => live.size,
      program: () => main.p, renderer: () => { try { return gl.getParameter(gl.RENDERER); } catch { return ""; } }};
  }

  // ---------------------------------------------------------------- options
  const STORE = "atrium-3d-v1";
  const MASKS = [["Green", "#0d5426"], ["Black", "#141414"], ["Blue", "#123d8a"], ["Red", "#8a1616"], ["White", "#e6e6e2"], ["Purple", "#4a2270"], ["Yellow", "#b49512"]];
  const DEFAULTS = {board: true, components: true, copper: true, innerLayers: true, barrels: true, silk: true, sides: "all", boardOpacity: 1, xray: false, edge: true, measureSnap: true};
  function loadOptions() {
    // Hidden inner layers and the mask colour are not options of every board (hiddenInner, maskOf); a stored text may still have them.
    try { const {hiddenInnerLayers: _, mask: __, ...o} = JSON.parse(globalThis.localStorage?.getItem(STORE) || "{}"); return {...DEFAULTS, ...o}; } catch { /* default */ }
    return {...DEFAULTS};
  }
  function saveOptions(o) { try { globalThis.localStorage?.setItem(STORE, JSON.stringify(o)); } catch { /* private window */ } }
  function rgb(hex, fallback = [0.2, 0.2, 0.2]) {
    const s = String(hex || "").trim(), m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) { const h = m[1].length === 3 ? m[1].replace(/./g, c => c + c) : m[1]; return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); }
    const r = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
    if (r) return [r[1] / 255, r[2] / 255, r[3] / 255];
    const mixed = /^color\(srgb ([\d.e-]+) ([\d.e-]+) ([\d.e-]+)/.exec(s); // what color-mix() computes to
    return mixed ? [+mixed[1], +mixed[2], +mixed[3]] : fallback;
  }
  // Copper seen through the solder mask: a lighter shade of the mask, as it reflects more than laminate does (a white
  // mask hides it). Bare copper is left only where the mask opens (kind "opening").
  const COPPER = [0.83, 0.68, 0.32];
  const coveredCopper = mask => mask.map(v => Math.sqrt(v * v * (1.6 - 0.67 * v * v) + 0.006));
  const reducedMotion = () => {
    try { const M = globalThis.WaffleMotion; if (M?.level) return M.level() !== "full"; } catch {}
    const m = globalThis.document?.documentElement?.getAttribute("data-motion");
    if (m === "reduce" || m === "off") return true; if (m) return false;
    try { return !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches; } catch { return false; }
  };

  // ---------------------------------------------------------------- build cache
  // One entry per board document, dropped a minute after its last view closes.
  const cache = new WeakMap(), dropTimers = new WeakMap();
  const BODY_MODULES = ["WaffleSTEP", "WaffleBoardShape", "WaffleStackup", "WaffleRigidFlex", "WaffleGeometryMaterial"];
  const modulesChanged = (names, refs) => names.some((name, i) => globalThis[name] !== refs[i]);
  const moduleRefs = names => names.map(name => globalThis[name]);
  const versionsOf = (project, doc, committed) => globalThis.WaffleJournal?.documentVersions?.(doc, project, committed) ?? null;
  const bodyKey = asset => asset.zlib || asset.stepText || asset.link || [asset.model.mediaType, asset.model.sha256, asset.model.byteLength].join("/");
  const BODY_LIMIT = 128 * 1048576, SNAP_PX = 14;
  // The shapes this view has read, as WaffleSTEP.mesh takes them.
  const shapesOf = doc => (asset, text) => {
    const c = cache.get(doc), I = globalThis.WaffleSTEPImport;
    return text ? c?.textModels.get(text) || I?.ensure(text) : c?.nativeBodies.get(bodyKey(asset))?.mesh || I?.cachedAsset(asset);
  };
  function excludedParts(project, doc) {
    const excluded = new Set(), include = globalThis.WaffleVariants?.includer(project);
    if (include) for (const i of doc.items || []) if (i.kind === "part" && !include(i)) excluded.add(i);
    return excluded;
  }
  function meshGeometry(project, doc, revision, versions, c) {
    const R = globalThis.WaffleResolvedGeometry, U = globalThis.WaffleJournal;
    if (!R) throw Error("Load the resolved geometry module before requesting a 3D mesh.");
    if (versions || U?.verifiedDocumentVersion?.(doc) != null)
      return R.read({kind: "editor", project, root: doc});
    if (c?.project === project && c.revision === revision && c.geometryRevision?.kind === "snapshot")
      return c.geometryView;
    return R.read({kind: "snapshot", project, root: doc,
      revision: {kind: "snapshot", projectId: project.id, rootId: doc.id, generation: String(revision)}});
  }
  const ownerId = ({documentId, instancePath, id}) => JSON.stringify([documentId, instancePath, id]);
  const profile = (geometry, doc) => geometry.owner({documentId: doc.id, instancePath: [], kind: "board"})
    ?.features.filter(f => f.key.role === "profile").map(({ink, polarity}) => [ink, polarity]) || [];
  function bodyChanges(c, doc, geometry, change) {
    const parts = new Set(), items = globalThis.WaffleJournal?.documentItems?.(doc, c.project)?.byId;
    let board = !c.profile.length && change.bounds.length > 0;
    for (const owner of change.owners) {
      if (owner.kind === "board") {
        if (JSON.stringify(profile(geometry, doc)) !== JSON.stringify(c.profile)) board = true;
        continue;
      }
      const item = items ? items.get(owner.id) : doc.items.find(item => item.id === owner.id);
      if (item?.kind === "part" || c.partIds.has(owner.id)) parts.add(owner.id);
      if (c.boreOwners.has(ownerId(owner)) || geometry.owner(owner)?.bores.length) board = true;
    }
    return {board, parts};
  }
  function invalidateLayers(c, keys) {
    const dirty = VIEW_LAYERS.filter(key => keys.includes(key));
    const innerDirty = globalThis.WaffleView3DMeasureLayers ? keys.filter(key => /^Inner \d+$/.test(key)) : [];
    if (!dirty.length && !innerDirty.length) return;
    for (const key of dirty) c.dirtyLayers.add(key);
    for (const key of innerDirty) c.dirtyInnerLayers.add(key);
    if (c.layers) c.staleLayers = c.layers;
    c.layers = null; c.layerError = null; c.layerGeneration++; c.layerJob?.cancel();
  }
  function cachedMesh(project, doc, revision, versions, folder, geometry, build = buildMesh) {
    const c = cache.get(doc), mc = globalThis.WaffleKiCadModels?.changes?.() || 0;
    if (!c || c.invalid || c.modelChanges !== mc || c.project !== project || c.folder !== folder || modulesChanged(BODY_MODULES, c.bodyModules)) return null;
    if (c.modelsReady || c.pendingModels.some(t => globalThis.WaffleSTEPImport?.cached(t)?.parts?.length)) return null;
    const old = c.versions, next = geometry.revision;
    // No part names the definition that the active variant fits in its place.
    if (old?.library !== versions?.library) {
      const alternates = globalThis.WaffleVariants?.alternates(project, doc);
      const changed = alternates?.size && globalThis.WaffleJournal?.libraryChanges(old?.library, versions?.library);
      if (changed === null || changed && [...changed].some(id => alternates.has(id))) return null;
    }
    const variantSig = globalThis.WaffleVariants?.signature?.(project) || "";
    if (c.variants !== globalThis.WaffleVariants || old?.assembly !== versions?.assembly || variantSig !== c.variantSig) {
      const variantModelSig = globalThis.WaffleVariants?.modelSignature?.(project, doc) || "";
      if (variantModelSig !== c.variantModelSig) return null;
      const excluded = excludedParts(project, doc);
      if (excluded.size !== c.excluded.size || [...excluded].some(part => !c.excluded.has(part))) return null;
      c.variantSig = variantSig;
      c.variants = globalThis.WaffleVariants;
    }
    if (next !== c.geometryRevision) {
      const change = geometry.changes(c.geometryRevision);
      if (change.kind === "cold" || old?.outer !== versions?.outer || old?.project !== versions?.project) return null;
      if (change.owners.length) {
        const bodies = bodyChanges(c, doc, geometry, change);
        if (bodies.board || bodies.parts.size)
          return build(project, doc, revision, versions, folder, geometry, {...bodies, layers: change.layers});
      }
      invalidateLayers(c, change.layers);
      // A pending job held the old view. Keep its dirty layers for the new view.
      c.layerJob?.cancel();
    }
    Object.assign(c, {revision, versions, geometryView: geometry, geometryRevision: next});
    return c;
  }
  // Puts the bodies that stand in for the lost parts in the model, and gives them. standIn: that of WaffleSTEP.
  const standIns = (standIn, model, lost) => { const had = new Set(model.parts); model.parts = standIn(model.parts, lost); return model.parts.filter(p => !had.has(p)); };
  // The files of KiCad's folders that a board still names and that were not found: the bodies that stand in for them are drawn at once.
  function stillMissing(standIn, model, lost) {
    const linkOf = p => p.model?.asset?.link, missingLinks = new Map();
    for (const p of lost?.size ? model.parts : []) if (lost.has(linkOf(p))) missingLinks.set(linkOf(p), lost.get(linkOf(p)));
    return {missingLinks, standing: missingLinks.size ? standIns(standIn, model, p => missingLinks.has(linkOf(p))).length : 0};
  }
  function buildMesh(project, doc, revision, versions, folder, geometry, update) {
    const S = globalThis.WaffleSTEP, t0 = now(), excluded = excludedParts(project, doc);
    const variantSig = globalThis.WaffleVariants?.signature?.(project) || "";
    const variantModelSig = globalThis.WaffleVariants?.modelSignature?.(project, doc) || "";
    const model = S.model(project, doc, {copper: false, silk: false, include: i => !excluded.has(i),
      deferBodyModels: true, deferNativeModels: true, geometryView: geometry});
    const old = cache.get(doc), same = old?.project === project && old.folder === folder;
    const modelChanges = globalThis.WaffleKiCadModels?.changes?.() || 0, sameLinks = same && old.modelChanges === modelChanges;
    const {missingLinks, standing} = stillMissing(S.standIn, model, sameLinks && old.missingLinks);
    // What this board uses stays with it, whatever the importer's shared cache drops.
    // The model keeps `include`, and with it what any function here names: `old` would keep every earlier state of the board.
    const known = same ? old.textModels : null, textModels = new Map(), getModel = text => {
      const r = known?.get(text) || globalThis.WaffleSTEPImport?.cached(text);
      if (r && r.worker !== "worker-lost") textModels.set(text, r); // that one is asked for again, but not at once
      return r;
    };
    const pendingModels = [...new Set(model.parts.filter(p => p.source === "model" && !p.model.asset && !getModel(p.model.text)).map(p => p.model.text))];
    // A library publication or an edit can rebuild placements without changing the STEP bytes.
    // Keep only still-referenced verified meshes in this board and folder's existing cache.
    const pendingBodies = new Map(), nativeBodies = new Map(), leftOut = new Map(), bodyWarnings = [];
    let bodyBytes = 0;
    for (const p of model.parts) {
      const a = p.model?.asset;
      if (!a) continue;
      const key = bodyKey(a), retained = (a.link ? sameLinks : same) && old.nativeBodies.get(key);
      if (retained) {
        if (!nativeBodies.has(key)) { nativeBodies.set(key, retained); bodyBytes += retained.bytes; }
        continue;
      }
      if (!pendingBodies.has(a)) pendingBodies.set(a, []);
      pendingBodies.get(a).push(p);
    }
    // A body that did not fit is not read again until there is room for it.
    for (const a of pendingBodies.keys()) {
      const key = bodyKey(a), left = same && old.leftOut.get(key);
      if (!left || bodyBytes + left.bytes <= BODY_LIMIT) continue;
      pendingBodies.delete(a); leftOut.set(key, left); bodyWarnings.push(left.warning); model.notes.push(left.warning);
    }
    const sceneModel = update ? {...model, board: update.board ? model.board : {bodies: []},
      parts: model.parts.filter(part => update.parts.has(part.id))} : model;
    const meshed = S.mesh(sceneModel, {tolerance: 0.02, modelMesh: assetOrText => typeof assetOrText === "string" ?
      getModel(assetOrText) : nativeBodies.get(bodyKey(assetOrText))?.mesh});
    if (update) {
      // Regenerate only changed body meshes. Retain array identity for unchanged
      // components and preserve model order so picks and GPU reuse agree.
      const board = (update.board ? meshed : old.meshed).parts.filter(p => p.kind !== "component");
      const placed = new Map();
      for (const [source, changed] of [[old.meshed, false], [meshed, true]])
        for (const part of source.parts) if (part.kind === "component" && update.parts.has(part.id) === changed) {
          if (!placed.has(part.id)) placed.set(part.id, []);
          placed.get(part.id).push(part);
        }
      meshed.parts = board.concat([...new Set(model.parts.map(p => p.id))].flatMap(id => placed.get(id) || []));
      meshed.stats.parts = meshed.parts.length;
      meshed.stats.triangles = meshed.parts.reduce((n, p) => n + p.indices.length / 3, 0);
    }
    old?.layerJob?.cancel();
    const c = {revision, project, folder, versions, geometryView: geometry, geometryRevision: geometry.revision,
      profile: profile(geometry, doc), boreOwners: new Set(Array.from(geometry.bores(), bore => ownerId(bore.key.owner))),
      dirtyLayers: new Set(VIEW_LAYERS), dirtyAllInner: true, dirtyInnerLayers: new Set(), dirtyBarrels: true,
      layerMeshes: new Map(), elevations: null, partIds: new Set(model.parts.map(p => p.id)),
      excluded, variantSig, variantModelSig, model, meshed, pendingModels, pendingBodies, nativeBodies, leftOut, awayBodies: new Map(), bodyBytes, bodyRevision: 0, bodyWarnings, missingLinks, standing, standIn: S.standIn, bodiless: model.missing.filter(p => p.reason === S.NO_BODY).length, loadingModels: false, modelChanges,
      textModels, modelsReady: false, layers: null, staleLayers: null, layerJob: null, layerGeneration: 0, layerError: null, layerWarnings: [], layerMs: 0, bodyModules: moduleRefs(BODY_MODULES), variants: globalThis.WaffleVariants, ms: now() - t0};
    tellMissing(c);
    if (same) c.staleLayers = old.layers || old.staleLayers;
    if (update) {
      c.layers = old.layers;
      c.layerMeshes = old.layerMeshes;
      c.layerWarnings = old.layerWarnings;
      c.layerMs = old.layerMs;
      c.elevations = old.elevations;
      c.hasMeasureLayers = old.hasMeasureLayers;
      c.dirtyLayers = new Set(old.dirtyLayers);
      c.dirtyInnerLayers = new Set(old.dirtyInnerLayers || []);
      c.dirtyAllInner = !!old.dirtyAllInner || !!update.board;
      c.dirtyBarrels = !!old.dirtyBarrels || !!update.board;
      if ((c.dirtyAllInner || c.dirtyBarrels) && globalThis.WaffleView3DMeasureLayers) {
        if (c.layers) { c.staleLayers = c.layers; c.layers = null; }
        c.layerError = null; c.layerGeneration++;
      }
      invalidateLayers(c, update.layers);
    }
    cache.set(doc, c);
    return c;
  }
  async function loadBodyMeshes(c, importer, {signal, selected, current, update} = {}) {
    if (c.loadingBodies || !c.pendingBodies.size || signal?.aborted) return;
    c.loadingBodies = true;
    const away = new Set();
    try {
      const first = selected?.size ? [...c.pendingBodies].sort((a, b) =>
        Number(b[1].some(p => selected.has(p.id))) - Number(a[1].some(p => selected.has(p.id)))) : c.pendingBodies;
      const accept = (asset, r) => {
        if (signal?.aborted || current?.() === false) return;
        const parts = c.pendingBodies.get(asset);
        c.pendingBodies.delete(asset);
        const bytes = r.parts.reduce((n, g) => n + g.positions.byteLength + g.normals.byteLength + g.indices.byteLength, 0);
        const key = bodyKey(asset), draw = (parts, modelMesh) => {
          const more = globalThis.WaffleSTEP.mesh({board: {bodies: []}, parts, layers: []}, {modelMesh});
          for (const p of more.parts) c.meshed.parts.push(p);
          c.meshed.stats.parts += more.stats.parts; c.meshed.stats.triangles += more.stats.triangles;
        };
        if (asset.link && !r.parts.length) {
          c.missingLinks.set(asset.link, r.error || "No readable faces.");
          const left = new Set(parts), stands = standIns(c.standIn, c.model, p => left.has(p));
          c.standing += stands.length;
          draw(stands);
          tellMissing(c);
        } else if (!r.parts.length || c.bodyBytes + bytes > BODY_LIMIT) {
          const warning = "STEP body " + (asset.file || asset.id) + " was omitted. " + (r.error || (bytes ? "The view exceeds its 128 MB component mesh limit." : "No readable faces."));
          c.model.notes.push(warning);
          c.bodyWarnings.push(warning);
          if (bytes) c.leftOut.set(key, {bytes, warning});
          else if (away.has(asset)) c.awayBodies.set(asset, {parts, warning});
        } else {
          draw(parts, () => r); c.bodyBytes += bytes;
          c.nativeBodies.set(key, {mesh: r, bytes});
        }
        c.bodyRevision++;
        update?.();
      };
      const assets = [...first].map(([asset]) => asset), M = globalThis.WafflePartModels || await globalThis.WaffleLazy.need("WafflePartModels");
      const linked = assets.filter(a => a.link), K = linked.length && (globalThis.WaffleKiCadModels || await globalThis.WaffleLazy.need("WaffleKiCadModels"));
      const open = asset => M.open({ownerId: asset.ownerId, slot: asset}, c.project, c.folder, signal);
      // Without a folder for them there is nothing to give the STEP reader.
      const lost = new Set(linked.filter(a => !K.known(a.link, c.project.id)));
      for (const asset of lost) accept(asset, {parts: [], error: await open(asset).catch(e => e.message)});
      await importer.readAssets(lost.size ? assets.filter(a => !lost.has(a)) : assets, {
        signal,
        readModel: asset => {
          if (current?.() === false) throw new DOMException("STEP loading cancelled.", "AbortError");
          return open(asset).catch(e => { away.add(asset); throw e; });
        }
      }, accept);
    } finally { c.loadingBodies = false; }
  }
  // One line for all the files of KiCad's folders that are not there: a board can name hundreds.
  function tellMissing(c) {
    const [[link, why] = [], ...more] = c.missingLinks, old = c.missingNote;
    const fate = !c.standing ? "" : more.length ? " Bodies drawn from the footprints stand in for them." : " A body drawn from the footprint stands in for it.";
    c.missingNote = link && (more.length ? WaffleI18n.plural(c.missingLinks.size, "KiCad 3D model") + " were not found. " : "") + why + fate;
    for (const list of [c.bodyWarnings, c.model.notes]) { if (old) list.splice(list.indexOf(old), 1); if (c.missingNote) list.push(c.missingNote); }
  }
  // The files that could not be read from the project folder are asked for again: one that was away may be back.
  function readAgain(c) {
    if (!c?.awayBodies.size || c.loadingBodies) return false;
    for (const [asset, {parts, warning}] of c.awayBodies) {
      c.pendingBodies.set(asset, parts);
      for (const list of [c.bodyWarnings, c.model.notes]) { const idx = list.indexOf(warning); if (idx >= 0) list.splice(idx, 1); }
    }
    c.awayBodies.clear();
    return true;
  }
  const VIEW_LAYERS = ["Top", "Bottom", "Top mask", "Bottom mask", "Silk", "Bottom silk"];
  const BARRELS_KEY = "__barrels__";
  const layersCurrent = c => c.layers && !c.dirtyLayers.size &&
    (!globalThis.WaffleView3DMeasureLayers || (c.hasMeasureLayers && !c.dirtyAllInner && !c.dirtyInnerLayers.size && !c.dirtyBarrels));
  const LAYER_MESH = {tolerance: 0.02, skipInvalidLayerPrisms: true, flatLayerCaps: true};
  // The writer encodes only the current view's dirty films. Tessellation is
  // still sliced, and no work is published until the requested view is current.
  function* layerSteps(c, project, doc, budget = () => Infinity, pause) {
    const S = globalThis.WaffleSTEP, geometry = c.geometryView, t0 = now();
    const keys = VIEW_LAYERS.filter(key => c.dirtyLayers.has(key));
    const meshes = new Map(c.layerMeshes), board = {bodies: []};
    for (const key of keys) meshes.set(key, {parts: [], warnings: []});
    let layers = [], layerWarnings = [];
    if (keys.length) {
      const artwork = S.layerStepsFor(project, doc, c.model,
        {copper: true, silk: true, maskOpenings: true, geometryView: geometry, layerKeys: keys}, pause);
      let result;
      while (!(result = artwork.next()).done) yield {done: 0, total: 0, n: 0};
      layers = result.value.layers;
      layerWarnings = result.value.layerWarnings;
    }
    const ML = globalThis.WaffleView3DMeasureLayers;
    let elevations = null, dirtyInnerKeys = [], needBarrels = false;
    if (ML) {
      elevations = c.elevations || (c.elevations = ML.computeLayerElevations(doc, new Map((project.library || []).map(d => [d.id, d])), {geometryView: geometry}));
      const validInner = new Set(elevations.innerKeys);
      for (const k of [...meshes.keys()]) if (/^Inner \d+$/.test(k) && !validInner.has(k)) meshes.delete(k);
      dirtyInnerKeys = !c.hasMeasureLayers || c.dirtyAllInner
        ? elevations.innerKeys.slice()
        : elevations.innerKeys.filter(k => c.dirtyInnerLayers.has(k) || !meshes.has(k));
      needBarrels = !c.hasMeasureLayers || c.dirtyBarrels || !meshes.has(BARRELS_KEY);
    }
    const outerTotal = layers.reduce((count, layer) => count + layer.prisms.length, 0);
    const unitWeight = outerTotal > 0 ? Math.max(10, Math.round(outerTotal * 0.15)) : 10;
    const innerWeight = dirtyInnerKeys.length * unitWeight;
    const barrelWeight = needBarrels ? unitWeight : 0;
    const total = outerTotal + innerWeight + barrelWeight;
    let done = 0;
    yield {done, total, n: 0};
    for (const layer of layers) {
      const output = meshes.get(layer.key);
      for (let at = 0; at < layer.prisms.length;) {
        const n = Math.max(1, Math.min(layer.prisms.length - at, budget())), t = now();
        const r = S.mesh({board, parts: [], layers: [{...layer, prisms: layer.prisms.slice(at, at + n)}]}, LAYER_MESH);
        output.parts.push(...r.parts); output.warnings.push(...r.layerWarnings);
        at += n; done += n;
        yield {done, total, n, ms: now() - t};
      }
    }
    const extraWarnings = [];
    if (ML) {
      if (dirtyInnerKeys.length) {
        for (const key of dirtyInnerKeys) meshes.set(key, {parts: [], warnings: []});
        const innerGen = ML.innerCopperSteps(project, doc, {geometryView: geometry, elevations, layerKeys: dirtyInnerKeys}, pause);
        let ir;
        while (!(ir = innerGen.next()).done) {
          const step = ir.value || {};
          const frac = ((step.layerIndex || 0) + (step.frac || 0)) / Math.max(1, dirtyInnerKeys.length);
          done = outerTotal + Math.min(innerWeight, Math.round(innerWeight * frac));
          yield {done, total, n: 0};
        }
        for (const part of ir.value.parts) {
          const bucket = meshes.get(part.layerKey) || {parts: [], warnings: []};
          bucket.parts.push(part);
          meshes.set(part.layerKey, bucket);
        }
        for (const w of ir.value.warnings) {
          const m = /^(Inner \d+): /.exec(w);
          const bucket = m && meshes.get(m[1]);
          if (bucket) bucket.warnings.push(w);
          else extraWarnings.push(w);
        }
        done = outerTotal + innerWeight;
      }
      if (needBarrels) {
        const barrelGen = ML.barrelSteps(project, doc, {geometryView: geometry, elevations, thickness: c.model.board.thickness}, pause);
        let br;
        while (!(br = barrelGen.next()).done) {
          const step = br.value || {};
          const frac = step.total > 0 ? step.done / step.total : 0;
          done = outerTotal + innerWeight + Math.min(barrelWeight, Math.round(barrelWeight * frac));
          yield {done, total, n: 0};
        }
        meshes.set(BARRELS_KEY, {parts: br.value.parts, warnings: []});
        done = total;
      }
    }
    geometry.assertCurrent();
    const ordered = VIEW_LAYERS.map(key => meshes.get(key)).filter(Boolean);
    const innerOrdered = elevations ? elevations.innerKeys.map(key => meshes.get(key)).filter(Boolean) : [];
    const barrelEntry = ML ? meshes.get(BARRELS_KEY) : null;
    const allEntries = ordered.concat(innerOrdered, barrelEntry ? [barrelEntry] : []);
    return {meshes, parts: allEntries.flatMap(layer => layer.parts),
      warnings: layerWarnings.concat(allEntries.flatMap(layer => layer.warnings), extraWarnings), ms: now() - t0};
  }
  function applyLayers(c, r) {
    c.layers = r.parts; c.staleLayers = null; c.layerWarnings = r.warnings; c.layerMs = r.ms; c.layerError = null;
    c.layerMeshes = r.meshes; c.dirtyLayers.clear(); c.dirtyAllInner = false; c.dirtyInnerLayers.clear(); c.dirtyBarrels = false;
    c.hasMeasureLayers = !!globalThis.WaffleView3DMeasureLayers;
  }
  function meshLayers(c, project, doc) {
    c.layerJob?.cancel();
    const steps = layerSteps(c, project, doc);
    let s;
    while (!(s = steps.next()).done);
    applyLayers(c, s.value);
  }
  // The same work in time slices of about SLICE ms, one task each, so pressing 3 shows the board at once
  // and input and frames keep flowing while copper arrives. The job belongs to the board's cache entry;
  // it stops when no view of the board is visible (2 pressed, pane hidden) or the copper changes, and
  // the next visible refresh starts it again.
  const SLICE = 12;
  function layerJob(c, project, doc, {alive, progress, done}) {
    c.layerJob?.cancel();
    const generation = c.layerGeneration;
    let size = 256, deadline;
    const steps = layerSteps(c, project, doc, () => size, () => now() >= deadline);
    let span = globalThis.WaffleDiagnostics?.performance?.queue("3d", "build"), started = false;
    const job = {done: 0, total: 0, timer: 0, cancelled: false, cancel() {
      span?.end("cancelled"); span = null;
      job.cancelled = true; clearTimeout(job.timer); job.timer = 0;
      if (c.layerJob === job) c.layerJob = null;
    }};
    c.layerJob = job;
    const step = () => {
      job.timer = 0;
      if (job.cancelled) return;
      if (c.layerGeneration !== generation || !alive()) { job.cancel(); return; }
      if (span && !started) { span.start(); started = true; }
      const t = now();
      deadline = t + SLICE * 0.75;
      try {
        for (;;) {
          const s = steps.next();
          if (s.done) {
            c.layerJob = null; applyLayers(c, s.value);
            span?.ready(); span?.end("completed"); span = null;
            done(); return;
          }
          job.done = s.value.done; job.total = s.value.total;
          // Artwork yields at its deadline. Tessellation then fits measured chunks to each slice.
          if (!s.value.n) break;
          if (s.value.ms > 0) size = Math.max(64, Math.min(50000, Math.round(s.value.n * SLICE / s.value.ms)));
          if (now() >= deadline) break;
        }
      } catch (e) {
        c.layerJob = null;
        span?.end(e.code === "STALE_GEOMETRY" ? "cancelled" : "failed"); span = null;
        if (e.code === "STALE_GEOMETRY") { done(); return; }
        c.layerError = e.message; done(e); return;
      }
      progress();
      job.timer = setTimeout(step, 0);
    };
    job.timer = setTimeout(step, 0);
    return job;
  }
  function meshFor(project, doc, revision, layers) {
    const versions = versionsOf(project, doc, true);
    const geometry = meshGeometry(project, doc, revision, versions, cache.get(doc));
    const c = cachedMesh(project, doc, revision, versions, undefined, geometry) ||
      buildMesh(project, doc, revision, versions, undefined, geometry);
    if (layers && !layersCurrent(c)) meshLayers(c, project, doc);
    return c;
  }

  // ---------------------------------------------------------------- viewer
  const viewers = new Map(), recolorAll = d => { for (const view of viewers.values()) if (view.doc?.() === d) view.recolor?.(); };
  // A closed view's board keeps its build a minute, for a 3D view opened on it again (retain), else loses it
  // now. The timer holds the board weakly, so a board closed with its project goes at once, with its build.
  // (Made here, not inside a view: a view's own closures would hold its board through the view's scope.)
  function dropLater(d, retain) {
    clearTimeout(dropTimers.get(d));
    const board = new WeakRef(d), drop = () => {
      const b = board.deref();
      if (!b) return;
      if (![...viewers.values()].some(x => x.doc?.() === b)) { cache.get(b)?.layerJob?.cancel(); cache.delete(b); }
      dropTimers.delete(b);
    };
    if (retain) dropTimers.set(d, setTimeout(drop, 60000)); else drop();
  }
  // What the 3D view keeps of each board, its last camera (cameras3d) and the colours picked in it (masks3d, silks3d, finishes3d): for this
  // session by document, and for a folder project in the folder's local workspace state (session.setView, by document id)
  // beside the 2D cameras, so it survives a reopen. UI state only: the design files are never written.
  const kept3d = {cameras3d: new WeakMap(), masks3d: new WeakMap(), silks3d: new WeakMap(), finishes3d: new WeakMap()};
  const recall = (ctx, d, kind) => d && (kept3d[kind].has(d) ? kept3d[kind].get(d) : ctx.folder?.()?.localState?.[kind]?.[d.id]) || null;
  function keep3d(ctx, d, kind, value) {
    if (!d) return;
    kept3d[kind].set(d, value);
    const session = ctx.folder?.();
    if (typeof session?.setView === "function" && d.id) Promise.resolve(session.setView({[kind]: {...session.localState?.[kind], [d.id]: value}})).catch(() => {});
  }
  // The colours a board is drawn in (WaffleStackup.boardColors): those picked in its view, else its layer stack's, else a green mask.
  function colorsOf(ctx, d) {
    const c = WaffleStackup.boardColors(d, {mask: recall(ctx, d, "masks3d"), silk: recall(ctx, d, "silks3d"), finish: recall(ctx, d, "finishes3d")});
    return {...c, mask: c.mask || MASKS[0][1]};
  }
  // The inner layers hidden on each board, for this session, as the 2D view keeps its own.
  const hiddenInnerLayers = new WeakMap(), hiddenInner = d => hiddenInnerLayers.get(d) || [];
  // Body meshes arrive one asset at a time (a whole batch at once from the cache): one rebuild per frame.
  const refreshQueue = new Set(); let refreshTimer = 0;
  function refreshSoon(d) {
    refreshQueue.add(d);
    if (!refreshTimer) refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      const docs = new Set(refreshQueue); refreshQueue.clear();
      for (const view of [...viewers.values()]) if (docs.has(view.doc?.())) view.refresh();
    }, 16);
  }
  const enclosureSoon = (d, ctx) => WaffleLazy.need("WaffleMCADEnclosure").then(E => E.once(d)).then(enc => { if (enc) refreshSoon(d); }, e => ctx.info?.(e.message));
  let cssLoaded = false, optionsId = 0;
  function ensureCSS() {
    if (cssLoaded || !globalThis.document) return; cssLoaded = true;
    if (document.querySelector('link[href$="packages/view3d/view3d.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/view3d/view3d.css"; document.head.append(l);
  }
  const el = (tag, cls, text) => WaffleNavCommon.classedElement(document, tag, cls, text);
  function button(text, title, fn, cls = "v3d-btn") {
    const b = el("button", cls, text); b.type = "button"; if (title) { b.title = title; b.setAttribute("aria-label", title); }
    b.addEventListener("click", e => { e.stopPropagation(); fn(e); }); return b;
  }

  const alive = ({ctx, stage}) => stage.isConnected && (!ctx.alive || ctx.alive());
  function createViewer(ctx, openingSpan) {
    const stage = ctx.stage, t0 = now();
    const root = el("div", "v3d ui-viewport-layer"), canvas = el("canvas", "v3d-canvas ui-viewport");
    canvas.setAttribute("data-interaction", "orbit"); canvas.tabIndex = 0; canvas.setAttribute("role", "img"); canvas.setAttribute("aria-label", "3D board view");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("class", "v3d-overlay"); svg.setAttribute("aria-hidden", "true");
    const hud = el("div", "v3d-hud"); hud.setAttribute("role", "status"); hud.setAttribute("aria-live", "polite");
    root.append(canvas, svg, hud);
    stage.append(root);
    let R = null;
    try { R = createRenderer(canvas, message => ctx.info?.(message)); } catch (e) { R = null; globalThis.console?.warn?.(e); }
    const v = {ctx, stage, root, canvas, R, closed: false};
    if (!R) { openingSpan?.end("failed"); fallback(v); return v; }

    const opt = loadOptions();
    let toldStack = null; // the last stack whose fault was told
    let scene = null, built = {doc: null, revision: null, project: null, mesh: null, layers: null}, cam = null, anim = null;
    let rafId = 0, dirty = true, colorsDirty = true, sceneDirty = false;
    let renderedSize = null, renderedDpr, queuedDraw = null, openingReady = false;
    let hover = null, selected = new Set(), marked = new Set(), selSig = "", pointer = null, hoverPending = false, measure = null, clip = null;
    let lastStats = {draws: 0, ms: 0}, buildMs = 0, rebuildTimer = 0, journalTimer = 0, journalIdle = 0;
    let rendererPending = false, contextLost = false, bodyJob = null, preparing = null;
    let releaseOpening, releaseInput, inputTimer = 0;
    const touches = new Map();
    let drag = null, gesture = null, lastTouch = -Infinity, touchSeen = false, touchOrbit = false;
    const hasTouch = () => touchSeen || globalThis.navigator?.maxTouchPoints > 0 || globalThis.matchMedia?.("(any-pointer: coarse)").matches;
    function updateCanvasHelp() {
      const desktop = "Arrow keys orbit. Shift with an arrow takes a larger step. Drag to orbit, or Shift-drag to pan. Trackpad scroll pans. Mouse wheel or pinch zooms.";
      const touch = " One finger pans, or drags a component in Move. Pinch to zoom. View options can switch one-finger drag to orbit.";
      canvas.setAttribute("aria-description", desktop + (hasTouch() ? touch : ""));
    }
    updateCanvasHelp();
    const coveredCanvas = stage.querySelector(":scope > canvas[tabindex]");
    const coveredTabIndex = coveredCanvas?.getAttribute("tabindex"), coveredAria = coveredCanvas?.getAttribute("aria-hidden");
    function forwardFocus() {
      if (!root.hidden && !stage.querySelector(":scope > .doc-view:not([hidden])")) canvas.focus({preventScroll: true});
    }
    if (coveredCanvas) {
      // Exclude the covered canvas from sequential focus. Existing pane and panel shortcuts can
      // still focus it programmatically and land on this visible surface instead.
      coveredCanvas.tabIndex = -1;
      coveredCanvas.setAttribute("aria-hidden", "true");
      coveredCanvas.addEventListener("focus", forwardFocus);
    }
    canvas.addEventListener("focus", () => ctx.activate?.());
    const docOf = () => { try { return ctx.document ? ctx.document() : ctx.doc; } catch { return null; } };
    const projectOf = () => ctx.currentProject?.() || ctx.project;
    const openingDoc = openingSpan ? docOf() : null, openingProject = openingSpan ? projectOf() : null;
    function endOpening(outcome) { openingSpan?.end(outcome); openingSpan = null; }
    const visible = () => !v.closed && globalThis.WafflePower?.visible?.() !== false && document.visibilityState !== "hidden" &&
      stage.isConnected && stage.clientWidth > 0 && stage.clientHeight > 0 && !root.hidden;
    const wantLayers = () => opt.copper || opt.silk || (!!globalThis.WaffleView3DMeasureLayers && ((opt.copper && opt.innerLayers) || opt.barrels));
    const completeScene = allowLayerError =>
      (!wantLayers() || scene.hasLayers || allowLayerError && built.mesh?.layerError) &&
      (!opt.components || !built.mesh?.pendingBodies.size && !built.mesh?.pendingModels.length);
    function readyOpening() {
      if (openingSpan && !openingReady) { openingSpan.ready(); openingReady = true; }
    }
    function finishFallbackOpening() {
      if (!scene || !completeScene()) return;
      readyOpening();
      // Unreadable inline models keep the existing boxes without forcing a draw.
      if (v.lastMatrices && !dirty && !rafId) endOpening("completed");
    }
    const size = () => [canvas.clientWidth || stage.clientWidth || 1, canvas.clientHeight || stage.clientHeight || 1];
    const pixelRatio = () => Math.min(2, globalThis.devicePixelRatio || 1);
    const aspect = () => { const [w, h] = size(); return w / h; };

    // ---- toolbar and options popover
    const bar = el("div", "v3d-bar ui-canvas-tools"); bar.setAttribute("data-canvas-tools", "right"); bar.setAttribute("role", "toolbar"); bar.setAttribute("aria-label", "3D view");
    const pop = el("div", "v3d-pop ui-popover"); pop.id = "v3d-options-" + ++optionsId; pop.hidden = true; pop.setAttribute("data-anchor", "right");
    pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "3D view options");
    const optBtn = button("View", "View options", () => togglePop(undefined, true));
    optBtn.setAttribute("aria-haspopup", "dialog"); optBtn.setAttribute("aria-expanded", "false"); optBtn.setAttribute("aria-controls", pop.id);
    const shortcutButtons = [];
    function viewButton(text, label, actions, run, cls = "") {
      const b = button(text, label, run, "v3d-btn " + cls);
      shortcutButtons.push({b, label, actions});
      return b;
    }
    bar.append(viewButton("Top", "View from top", ["view3d-top"], () => command("view3d-top")),
      viewButton("Bottom", "View from bottom", ["view3d-bottom"], () => command("view3d-bottom")),
      viewButton("Flip", "Flip board", ["view3d-flip"], () => command("view3d-flip")),
      viewButton("Fit", "Fit board", ["fit", "fit-objects", "fit-document"], () => command("fit")), optBtn,
      viewButton("2D", "Back to 2D layout", ["view-2d"], back2D, "v3d-2d"));
    const keys = globalThis.WaffleKeymap;
    function updateShortcuts() {
      const state = keys.stateOf({kind: "pcb", canvas: true, view3d: true});
      for (const {b, label, actions} of shortcutButtons) {
        const key = actions.flatMap(a => keys.bindingsFor(a)).find(({key}) => actions.includes(keys.resolve(key, state)))?.key;
        globalThis.WaffleNavCommon?.shortcutTitle(b, label, key);
      }
    }
    if (keys) updateShortcuts();
    const offShortcuts = keys?.onChange(updateShortcuts);
    root.append(bar, pop);
    // ---- rigid-flex fold (flex-fold.js): bend lines fold in their fold order; t 0 flat, 1 folded.
    const foldBtn = button("Fold", "Fold the flex bends in fold order", () => command("view3d-fold"));
    foldBtn.hidden = true; foldBtn.setAttribute("aria-pressed", "false"); bar.insertBefore(foldBtn, optBtn);
    // The pane's board can change: each board keeps its own fold, and one without bend lines is flat.
    const fold = {t: 0, anim: null, board: null, project: null}, folds = new Map();
    let foldSrc = null;
    const foldNotes = () => { const notes = foldPlan()?.notes || []; return notes.map((_, i) => Waffle.units.told(notes, i, displayUnit())); };
    const foldPlan = () => { try { return globalThis.WaffleFlexFold.plan(foldSrc.d, new Map((foldSrc.project?.library || []).map(x => [x.id, x]))); } catch { return null; } };
    const foldLabel = to => { foldBtn.setAttribute("aria-pressed", String(to > 0)); foldBtn.textContent = to > 0 ? "Unfold" : "Fold"; };
    function foldBoard(d, project, has) {
      if (fold.board !== d.id || fold.project !== project) {
        // Boards of two projects can have the same id.
        if (fold.project === project) folds.set(fold.board, fold.anim ? fold.anim.to : fold.t); else folds.clear();
        fold.board = d.id; fold.project = project; fold.anim = null; fold.t = folds.get(d.id) || 0;
      }
      if (!has) { fold.anim = null; fold.t = 0; }
      foldBtn.hidden = !has; foldLabel(fold.anim ? fold.anim.to : fold.t);
    }
    // ---- collisions (collision-3d.js) and the folded STEP preview
    const collBtn = button("Collisions", "Show colliding component bodies (Component Clearance rule)", () => command("view3d-collisions"));
    collBtn.setAttribute("aria-pressed", "false"); bar.insertBefore(collBtn, optBtn);
    // ---- 3D part editing and STEP face snapping (view3d-edit.js, lazy)
    const moveBtn = button("Move", "Move, rotate, and flip components in 3D", () => command("view3d-move"));
    moveBtn.setAttribute("aria-pressed", "false"); bar.insertBefore(moveBtn, optBtn);
    const snapBtn = button("Snap face", "Snap a component STEP face to the board or another STEP face", () => command("view3d-snap-face"));
    snapBtn.setAttribute("aria-pressed", "false"); bar.insertBefore(snapBtn, optBtn);
    let editCtrl = null, editLoading = null;
    function seatingZOf(id, side) {
      const parts = built.mesh?.model?.parts;
      if (!parts?.length) return null;
      const p = parts.find(x => x.id === id && (!side || x.side === side)) || parts.find(x => x.id === id);
      return p?.placement?.origin?.[2] ?? null;
    }
    function attachEdit(E) {
      if (editCtrl || v.closed || !E?.attach) return editCtrl;
      editCtrl = E.attach({ctx, canvas, scene: () => scene, camera: () => cam, selected: selection,
        select: ids => { if (ctx.select) ctx.select(ids); else { selected = new Set(ids); } syncSelection(); colorsDirty = true; invalidate(); },
        pickAt, rayAt, visibleInst, clipObj: () => { const c = clipPlane(); return c ? {n: c.slice(0, 3), d: c[3]} : null; },
        isFolded: () => fold.t > 0, isPreview: () => !!preview, displayUnit,
        geometryView: () => built.mesh?.geometryView || null, seatingZOf,
        recolor: () => { colorsDirty = true; invalidate(); }, invalidate, refresh, upToDate, hudText,
        onModeChange: m => {
          if (m && measure) toggleMeasure(false);
          moveBtn.setAttribute("aria-pressed", String(m === "move"));
          snapBtn.setAttribute("aria-pressed", String(m === "snap"));
        }});
      return editCtrl;
    }
    function ensureEdit() {
      if (editCtrl) return Promise.resolve(editCtrl);
      if (globalThis.WaffleView3DEdit) return Promise.resolve(attachEdit(globalThis.WaffleView3DEdit));
      if (!editLoading) {
        const L = globalThis.WaffleLazy;
        editLoading = (L ? L.need("WaffleView3DEdit") : Promise.reject(Error("unavailable")))
          .then(E => attachEdit(E || globalThis.WaffleView3DEdit), e => { ctx.info?.("3D part editing could not be loaded: " + e.message); return null; })
          .finally(() => { editLoading = null; });
      }
      return editLoading;
    }
    const coll = {on: false, ids: new Set(), findings: [], timer: 0, text: ""};
    let preview = null, previewRequest = 0, previewPending = null, previewController = null;
    function collisionRules(d, project) {
      const R = globalThis.WaffleRules, set = R?.stored(d, project);
      return set ? R.kit.compile(R.migrate(set), {doc:d, project}).byType.componentClearance : [];
    }
    function runCollisions() {
      if (!coll.on || !visible()) return;
      const C = globalThis.WaffleCollision3D, d = docOf(), project = projectOf();
      if (!C || !d) return;
      const rules = collisionRules(d, project);
      let res;
      try { res = C.check(d, new Map((project.library || []).map(x => [x.id, x])), {project, rules, modelMesh: shapesOf(d), t: fold.t, gap: 0}); }
      catch (e) { coll.text = "Collision check failed: " + e.message; hudText(); return; }
      coll.findings = res.findings; coll.ids = new Set(res.findings.flatMap(f => [f.a.id, f.b?.id].filter(Boolean)));
      const n = res.findings.length;
      const touches = f => ["collision", "board", "self", "enclosure-collision"].includes(f.kind), hasClearance = !res.findings.every(touches);
      const encGap = C.resolveEnclosure(d).enc ? (d.mcad?.enclosure?.gap ?? 1) : 0;
      const len = mm => Waffle.units.format(mm, displayUnit());
      const gaps = [...new Set(rules.map(r => Waffle.units.value(r.gap, displayUnit()) + " / " + len(r.vertical)))];
      const what = gaps.length > 1 ? "closer than their rules allow" : gaps.length ? "closer than " + gaps[0] : encGap > 0 ? "touching / " + len(encGap) + " enclosure" : "touching";
      const noun = hasClearance ? (n === 1 ? "clearance issue" : "clearance issues") : (n === 1 ? "collision" : "collisions");
      const found = " (" + what + ")" + (res.folded ? " folded " + Math.round(fold.t * 100) + " %" : "");
      const idle = !n && rules.length && globalThis.WaffleFlexFold?.hasBends(d) && rules.every(r => r.fold === (res.folded ? "flat" : "folded"));
      coll.text = idle ? "Collisions not checked: no Component Clearance rule covers the " + (res.folded ? "folded" : "flat") + " board"
        : (n ? n + " " + noun + found + ": " + res.findings.slice(0, 4).map(f => f.a.ref + " ↔ " + (f.b?.ref || f.enclosure || "board") + (touches(f) ? "" : " " + Waffle.units.readout(f.actual, displayUnit(), 2))).join(", ") + (n > 4 ? " …" : "")
          : "No collisions" + found) + C.leftOut(res.unassessed) + " · " + res.stats.ms.toFixed(0) + " ms";
      colorsDirty = true; hudText(); invalidate();
    }
    function setCollisions(on) {
      coll.on = on; collBtn.setAttribute("aria-pressed", String(on)); collBtn.classList.toggle("is-on", on);
      if (!on) { coll.ids = new Set(); coll.findings = []; coll.text = ""; colorsDirty = true; hudText(); invalidate(); return Promise.resolve(null); }
      const L = globalThis.WaffleLazy, ready = globalThis.WaffleCollision3D ? Promise.resolve() : L ? L.need("WaffleCollision3D") : Promise.reject(Error("unavailable"));
      return ready.then(() => { if (readAgain(cache.get(docOf()))) refresh(); runCollisions(); return coll.findings; }, e => { coll.text = "Collisions need the 3D collision module: " + e.message; hudText(); return null; });
    }
    const collisionsSoon = () => { if (!coll.on || !visible()) return; clearTimeout(coll.timer); coll.timer = setTimeout(runCollisions, fold.anim ? 120 : 0); };
    // The folded STEP export, read back with the STEP reader and shown instead of the live model.
    async function setPreview(on) {
      previewController?.abort();
      previewController = null;
      const request = ++previewRequest;
      previewPending = null;
      if (!on) { preview = null; rebuild({force: true}); hudText(); invalidate(); return null; }
      if (!visible()) return null;
      const d = docOf(), project = projectOf();
      const current = () => !v.closed && request === previewRequest && docOf() === d && projectOf() === project;
      hud.textContent = "Writing the folded STEP export…";
      const J = globalThis.WaffleSTEPJobs || await WaffleLazy.need("WaffleSTEPJobs");
      if (!current()) return null;
      if (!visible()) {
        previewPending = () => { if (current()) setPreview(true).catch(e => { hud.textContent = "STEP preview failed: " + e.message; }); };
        return null;
      }
      const t = fold.t > 0 ? fold.t : 1, t0 = now(), controller = new AbortController();
      previewController = controller;
      let out;
      const folder = ctx.folder?.(), readModel = folder?.readModel && (a => folder.readModel({ownerId: a.ownerId, modelRef: a.model, signal: controller.signal}));
      try { out = await J.build(project, d, {fold: t, deterministic: true, readModel}, controller.signal); }
      catch (error) { if (controller.signal.aborted) return null; throw error; }
      finally { if (previewController === controller) previewController = null; }
      if (!current()) return null;
      const res = await J.load(out.text);
      if (!current()) return null;
      const show = () => {
        if (!current()) return null;
        const parts = res.parts.map((g, i) => ({kind: "preview", name: "STEP " + i, color: g.color, matrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), positions: g.positions, normals: g.normals, indices: g.indices}));
        scene = buildScene({parts}); scene.notes = out.notes; scene.thickness = foldSrc?.c.model.board.thickness || 1.6; R.upload(scene); colorsDirty = true;
        const b = res.bbox || [0, 0, 0, 0, 0, 0];
        preview = {t, text: "STEP preview, folded " + Math.round(t * 100) + " % · " + (res.stats.solids || 0) + (res.stats.solids === 1 ? " solid" : " solids") + " · " + (out.stats.entities || 0) + (out.stats.entities === 1 ? " entity" : " entities") + " · " + (out.text.length / 1024).toFixed(0) + " KB · " +
          [0, 1, 2].map(k => Waffle.units.reading(b[k + 3] - b[k], displayUnit(), 1)).join(" × ") + " " + displayUnit() + " · " + Math.round(now() - t0) + " ms", stats: res.stats, bbox: res.bbox, notes: out.notes, solids: res.stats.solids, bytes: out.text.length};
        if (editCtrl?.mode?.()) editCtrl.setMode(null);
        editCtrl?.onSceneRebuild?.();
        hudText(); fit(); invalidate();
        return preview;
      };
      if (visible()) return show();
      previewPending = show;
      return null;
    }
    function foldedParts(c, d, project, layers) {
      const draft = ctx.drafted?.() || null;
      foldSrc = {c, d, project, layers, draft, placement: globalThis.WaffleMCADStep?.current?.(d)?.matrix};
      const own = [...c.meshed.parts, ...(layers || [])], all = draft ? withDraft(own, c, d, project, draft) : own, F = globalThis.WaffleFlexFold, ref3d = globalThis.WaffleMCADStep?.sceneParts?.(d) || []; // the MCAD enclosure (mcad-step.js) never folds
      let has = false; try { has = !!F?.hasBends(d); } catch { has = false; }
      foldBoard(d, project, has);
      if (!has || !(fold.t > 0)) return all.concat(ref3d);
      try { return F.fold(all, {doc: d, project, t: fold.t}).concat(ref3d); }
      catch (e) { ctx.info?.("The board could not be folded: " + e.message); return all.concat(ref3d); }
    }
    // The suggestion that the preview shows, drawn in the board (view3d-draft.js).
    function withDraft(parts, c, d, project, draft) {
      const again = error => {
        if (v.closed || foldSrc?.draft !== draft) return;
        if (error) ctx.info?.("The suggestion could not be drawn in 3D: " + error.message); else refresh({moved: true});
      };
      if (globalThis.WaffleView3DDraft) return WaffleView3DDraft.parts(parts, project, d, draft, c.model.board.thickness, again);
      globalThis.WaffleLazy.need("WaffleView3DDraft").then(() => again(), again);
      return parts;
    }
    function refold() {
      if (!foldSrc || v.closed || preview) return;
      if (!visible()) { sceneDirty = true; return; }
      const {c, d, project, layers} = foldSrc;
      scene = buildScene({parts: foldedParts(c, d, project, layers)}); scene.hasLayers = !!layers; scene.notes = layers ? c.model.notes.concat(c.layerWarnings) : c.model.notes; scene.thickness = c.model.board.thickness;
      R.upload(scene); colorsDirty = true; editCtrl?.onSceneRebuild?.(); hudText(); invalidate(); collisionsSoon();
    }
    function setFold(t, animate) {
      const to = Math.max(0, Math.min(1, +t || 0));
      if (to > 0 && editCtrl?.mode?.()) editCtrl.setMode(null);
      foldLabel(to);
      if (!animate || reducedMotion() || !globalThis.requestAnimationFrame) { fold.anim = null; fold.t = to; refold(); return fold.t; }
      fold.anim = {from: fold.t, to, start: now(), ms: 900 * (foldPlan()?.groups || 1) * Math.abs(to - fold.t)};
      requestFrame();
      return to;
    }
    let popBack = optBtn;
    function togglePop(force, restoreFocus = false) {
      const open = force ?? pop.hidden, surface = globalThis.WaffleSurfaceMotion;
      // The popover is built from the UI kit (lazy); it opens once the kit is there.
      if (open && !globalThis.WaffleUIKit) { globalThis.WaffleLazy?.need?.("WaffleUIKit").then(() => togglePop(force, restoreFocus)); return; }
      if (open) popBack = globalThis.WaffleShell?.opener?.(optBtn) || optBtn;
      if (surface) surface.popover(pop, open);
      else pop.hidden = !open;
      optBtn.setAttribute("aria-expanded", String(open));
      if (!pop.hidden) { renderPop(); pop.querySelector(".ui-section :is(input,select,button)")?.focus({preventScroll: true}); }
      else if (restoreFocus) popBack.focus({preventScroll: true});
    }
    function back2D() {
      ctx.activate?.();
      if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") globalThis.dispatchEvent(new CustomEvent("atrium-command", {detail: "view-2d"}));
      if (!v.closed) close();
    }
    function setOpt(k, val) { opt[k] = val; saveOptions(opt); colorsDirty = true; if (k === "copper" || k === "silk" || k === "innerLayers" || k === "barrels") ensureLayers(); if (k === "components") rebuild(); invalidate(); }
    function toggleInnerLayer(key) {
      const d = docOf(), hidden = hiddenInner(d);
      hiddenInnerLayers.set(d, hidden.includes(key) ? hidden.filter(k => k !== key) : [...hidden, key]);
      recolorAll(d);
    }
    function setColor(kind, color) {
      const d = docOf();
      keep3d(ctx, d, kind, color); recolorAll(d);
      return colorsOf(ctx, d);
    }
    const setMask = color => setColor("masks3d", color).mask;
    // The options popover: its head (title and ×), then sections of check rows and captioned rows on one value column.
    function renderPop() {
      const K = globalThis.WaffleUIKit;
      if (!K) return;
      const focusKey = pop.contains(document.activeElement) && document.activeElement.dataset.v3dControl;
      const check = (key, label) => K.checkbox(label, {checked: !!opt[key], onChange: value => setOpt(key, value)});
      const section = (title, ...content) => K.section(title, {quiet: true}, ...content);
      const segments = (label, items, value, change) => {
        const g = K.segmented(items.map(([k, t]) => [k ?? "off", t]), {value: value ?? "off", label, size: "sm", onChange: change});
        return g;
      };
      const buttons = (...list) => { const row = el("div", "v3d-pop-actions"); row.append(...list); return row; };
      const small = (text, title, run, key) => {
        const b = K.button(text, {size: "sm", title, run: e => { e.stopPropagation(); run(); }});
        if (title) b.setAttribute("aria-label", title);
        if (key) b.dataset.v3dControl = key;
        return b;
      };
      const body = [];
      if (hasTouch()) body.push(section("Touch", K.checkbox("Orbit with one finger", {checked: touchOrbit, onChange: value => { touchOrbit = value; }})));
      body.push(section("Show", check("board", "Board"), check("components", "Components"), check("copper", "Copper"), check("innerLayers", "Inner layers"), check("barrels", "Plated barrels"), check("silk", "Silkscreen"),
        K.propRow("Sides", segments("Component sides", [["all", "Both"], ["Top", "Top"], ["Bottom", "Bottom"]], opt.sides, k => setOpt("sides", k)))));
      const opacity = K.slider({value: opt.boardOpacity, min: 0.15, max: 1, step: 0.05, label: "Board opacity", output: v => Math.round(v * 100) + " %", onInput: v => setOpt("boardOpacity", v)});
      const picked = recall(ctx, docOf(), "masks3d"), isPreset = c => !c || MASKS.some(m => m[1].toLowerCase() === String(c).toLowerCase());
      const mask = K.select([["", "Layer stack"], ...MASKS.map(([n, c]) => [c, n]), ...(isPreset(picked) ? [] : [[picked, "Custom"]])], {value: picked || "", label: "Solder mask colour"});
      const syncMask = value => {
        const preset = value && MASKS.find(m => m[1].toLowerCase() === String(value).toLowerCase()), custom = [...mask.options].find(o => !isPreset(o.value));
        if (!value || preset) { custom?.remove(); mask.value = preset ? preset[1] : ""; pick.value = setMask(preset ? preset[1] : null); }
        else { const optEl = custom || mask.appendChild(el("option", null, "Custom")); optEl.value = value; mask.value = value; pick.value = setMask(value); }
      };
      const pick = K.colorWell({value: colorsOf(ctx, docOf()).mask, label: "Custom solder mask colour", onInput: syncMask, onChange: syncMask});
      mask.addEventListener("change", () => syncMask(mask.value));
      const swatches = (label, kind, list) => {
        const s = K.select([["", "Layer stack"], ...list.map(([name, c]) => [c, name])], {value: recall(ctx, docOf(), kind) || "", label: label + " colour"});
        s.addEventListener("change", () => setColor(kind, s.value || null));
        return K.propRow(label, s);
      };
      body.push(section("Board", K.propRow("Opacity", opacity), check("xray", "X-ray (translucent)"), K.propRow("Solder mask", K.fieldWith(mask, pick)),
        swatches("Silkscreen", "silks3d", WaffleStackupMaterials.PRINTS), swatches("Bare copper", "finishes3d", WaffleStackupMaterials.FINISH_COLORS), check("edge", "Edge shading")));
      const innerElev = cachedElevations();
      if (innerElev?.innerKeys?.length) {
        const hidden = hiddenInner(docOf());
        const chips = K.chips(innerElev.innerKeys.map(key => {
          const info = innerElev.copper.get(key), lbl = info?.name && info.name !== key ? key + " · " + info.name : key;
          const chip = K.chip(lbl, {pressed: !hidden.includes(key), onToggle: () => { toggleInnerLayer(key); renderPop(); }});
          chip.dataset.v3dControl = "inner-" + key;
          return chip;
        }), "Inner copper layers");
        body.push(section("Inner layers", chips));
      }
      const cut = segments("Section", [[null, "Off"], ["x", "X"], ["y", "Y"]], clip?.axis, k => { setClip(k === "off" ? null : k); renderPop(); });
      for (const b of cut.children) { b.dataset.v3dControl = "section-" + b.textContent; b.title = "Section " + (b.value === "off" ? "off" : "along " + b.textContent); }
      const sectionRows = [K.propRow("Cut along", cut)];
      if (clip && scene) {
        const k = clip.axis === "x" ? 0 : 1;
        const fmtClip = mm => {
          const u = displayUnit(), ML = globalThis.WaffleView3DMeasureLayers;
          if (ML?.formatDistance) return ML.formatDistance(mm, u, u === "mil" ? 1 : 2);
          return u === "mil" ? (mm / 0.0254).toFixed(1) + " mil" : mm.toFixed(2) + " mm";
        };
        const s = K.slider({value: clip.pos, min: scene.box[k], max: scene.box[k + 3], step: "any", label: "Section position", output: fmtClip, onInput: v => { clip.pos = v; invalidate(); }});
        const flip = small("Flip", "Keep the other side", () => { clip.flip = !clip.flip; invalidate(); });
        sectionRows.push(K.fieldWith(s, flip));
      }
      body.push(section("Section", ...sectionRows));
      if (!foldBtn.hidden) {
        const fs = K.slider({value: fold.t, min: 0, max: 1, step: 0.01, label: "Fold sequence", output: v => Math.round(v * 100) + " %", onInput: v => setFold(v, false)});
        const previewButton = small(preview ? "Back to the live model" : "Preview folded STEP", "Write the STEP export at this fold (fully folded when flat) and show it read back", () => { command("view3d-step-preview"); renderPop(); }, "preview");
        previewButton.setAttribute("aria-pressed", String(!!preview));
        const notes = foldNotes();
        body.push(section("Rigid-flex", K.propRow("Fold", fs), ...(notes.length ? [K.notice({tone: "warning", items: notes})] : []), buttons(previewButton)));
      }
      const shortcut = globalThis.WaffleKeymap?.hintKey?.("measure", "pcb"), measureLabel = "Measure the distance between two points";
      const measureButton = small(measure ? "Stop measuring" : "Measure", null, () => { toggleMeasure(); renderPop(); }, "measure");
      globalThis.WaffleNavCommon?.shortcutTitle(measureButton, measureLabel, shortcut);
      measureButton.setAttribute("aria-pressed", String(!!measure));
      body.push(section("Tools", buttons(measureButton, small("Screenshot…", "Save the view as PNG", () => screenshot())), check("measureSnap", "Snap to 3D features")));
      const edit = editCtrl || (globalThis.WaffleView3DEdit ? attachEdit(globalThis.WaffleView3DEdit) : null);
      if (edit) body.push(...edit.renderPop(K));
      else ensureEdit().then(ctrl => { if (ctrl && !pop.hidden && !v.closed) renderPop(); });
      body.push(el("div", "v3d-stats", statsText()));
      const shell = K.popover({title: "3D view options", body, onClose: () => togglePop(false, true)});
      pop.replaceChildren(...[...shell.children]);
      if (focusKey) pop.querySelector('[data-v3d-control="' + focusKey + '"]')?.focus({preventScroll: true});
    }
    function statsText() {
      const s = stats();
      return "GPU " + (s.gpuBytes / 1048576).toFixed(2) + " MB · " + Math.round(s.triangles / 1000) + "k triangles · " + s.batches + (s.batches === 1 ? " body" : " bodies") + " · " +
        s.draws + (s.draws === 1 ? " draw" : " draws") + " · " + s.frameMs.toFixed(1) + " ms · WebGL" + s.webgl + (s.samples ? " · MSAA ×" + s.samples : "");
    }

    // ---- scene
    function ensureLayers() {
      if (wantLayers()) rebuild();
      else { built.mesh?.layerJob?.cancel(); hudText(); }
    }
    function stopJournalWait() {
      if (journalIdle) globalThis.WaffleIdle?.cancel(journalIdle);
      clearTimeout(journalTimer); journalIdle = journalTimer = 0;
    }
    function waitForJournal() {
      if (journalTimer) return;
      // The undo writer already has an idle callback. Let it publish the exact
      // range first, with a conservative rebuild if no committed read arrives.
      journalIdle = globalThis.WaffleIdle?.idle(() => {
        journalIdle = 0;
        if (visible() && versionsOf(projectOf(), docOf())) rebuild();
      }, {timeout: 420}) || 0;
      journalTimer = setTimeout(() => { stopJournalWait(); rebuild({fallback: true}); }, 440);
    }
    // Copper and silk follow the first frame of the board and its bodies (layerJob, time-sliced).
    function layersSoon(c, d, project) {
      if (c.layerJob || c.layerError) return;
      const views = () => [...viewers.values()].filter(view => !view.closed && view.doc?.() === d);
      layerJob(c, project, d, {
        alive: () => cache.get(d) === c && views().some(view => view.visible?.() && view.wantLayers?.()),
        progress: () => { for (const view of views()) view.progress?.(); },
        done: e => {
          if (e) ctx.info?.("3D copper and silkscreen could not be built. " + e.message);
          for (const view of views()) view.refresh();
        }});
    }
    const modelsChanged = e => {
      const c = cache.get(docOf()), only = e?.detail?.links?.length ? new Set(e.detail.links) : null;
      if (c) { c.invalid = true; for (const {model} of c.model.parts) { const l = model?.asset?.link; if (l && (!only || only.has(l))) { c.missingLinks.delete(l); c.nativeBodies.delete(l); } } if (!only) c.missingLinks.clear(); }
      rebuild();
    };
    for (const ev of ["atrium-kicad-models-change", "atrium-kicad-models-refresh"]) globalThis.addEventListener?.(ev, modelsChanged);
    function cancelBodies() { bodyJob?.controller.abort(); bodyJob = null; }
    function bodiesSoon(c, d) {
      if (bodyJob && (bodyJob.cache !== c || !opt.components)) cancelBodies();
      if (bodyJob || !opt.components || !visible() || !c.pendingBodies.size || c.loadingBodies) return;
      const controller = new AbortController(), job = {cache: c, controller};
      const current = () => visible() && docOf() === d && projectOf() === c.project &&
        ctx.folder?.() === c.folder && cache.get(d) === c;
      bodyJob = job;
      Promise.resolve(globalThis.WaffleSTEPJobs || globalThis.WaffleLazy?.need("WaffleSTEPJobs")).then(I => {
        if (!I || controller.signal.aborted || !current()) return;
        return loadBodyMeshes(c, I, {signal: controller.signal, selected, current, update: () => refreshSoon(d)});
      }).catch(e => {
        if (!controller.signal.aborted && current()) {
          endOpening("failed");
          ctx.info?.("STEP body could not be read. " + e.message);
        }
      })
        .finally(() => {
          if (bodyJob === job) bodyJob = null;
          if (controller.signal.aborted && cache.get(d) === c) refreshSoon(d);
        });
    }
    function modelsSoon(c, d, project) {
      if (!c.pendingModels.length || c.loadingModels) return;
      const L = globalThis.WaffleLazy, importer = globalThis.WaffleSTEPJobs;
      if (!importer && !L) return;
      const current = () => visible() && alive(v) && cache.get(d) === c && docOf() === d && projectOf() === project;
      const pending = c.pendingModels;
      c.loadingModels = true;
      (importer ? Promise.resolve(importer) : L.need("WaffleSTEPJobs"))
        .then(async I => {
          const results = [];
          // Do not queue work on the shared importer after this view stops needing it.
          for (const text of pending) {
            if (!current()) break;
            results.push(await I.load(text));
          }
          return results;
        })
        .then(rs => {
          c.loadingModels = false;
          if (cache.get(d) !== c) return;
          rs.forEach((r, n) => c.textModels.set(pending[n], r));
          c.modelsReady = rs.some(r => r.parts?.length);
          c.pendingModels = pending.slice(rs.length);
          const bad = rs.filter(r => r.error);
          if (c.modelsReady || c.pendingModels.length) {
            for (const view of viewers.values()) if (view.doc?.() === d) view.refresh();
          } else if (openingSpan && opt.components && current()) finishFallbackOpening();
          if (bad.length && current()) ctx.info?.(bad.length + " STEP model" + (bad.length === 1 ? "" : "s") + " could not be read and show as boxes: " + bad[0].error);
        }, () => {
          c.loadingModels = false; c.pendingModels = [];
          if (openingSpan && opt.components && current()) finishFallbackOpening();
        });
    }
    function geometryFor(d, project, revision, versions, host) {
      if (!host) return meshGeometry(project, d, revision, versions, cache.get(d));
      const view = host.boardGeometry(d);
      if (view || preparing?.project === project && preparing.doc === d) return view;
      const pending = preparing = {project, doc: d};
      const current = () => !v.closed && preparing === pending && docOf() === d && projectOf() === project;
      host.prepareBoardGeometry(d).then(() => {
        if (current()) rebuild();
      }, error => {
        if (current()) {
          endOpening("failed");
          failure = "3D geometry could not be prepared: " + error.message; hudText();
        }
      });
      return null;
    }
    function rebuild({force = false, urgent = false, fallback = false} = {}) {
      const d = docOf(), project = projectOf(), revision = ctx.revision?.(), folder = ctx.folder?.();
      if (bodyJob && (built.doc !== d || built.project !== project || bodyJob.cache.folder !== folder)) cancelBodies();
      if (openingSpan && (openingDoc !== d || openingProject !== project)) endOpening("cancelled");
      if (!d || d.kind !== "pcb") { close(); return; }
      if (force) sceneDirty = true;
      if (!visible()) return;
      if (editCtrl?.isDragging()) return;   // the drag draws its parts itself and refreshes when it ends
      if (previewPending) { const apply = previewPending; previewPending = null; apply(); }
      if (preview && !force) { if (built.doc === d && built.project === project) return; preview = null; }
      const same = built.doc === d && built.project === project;
      const nav = globalThis.WaffleNavHost, host = nav?.project?.() === project && nav.boardGeometry ? nav : null;
      const t = now(), perf = globalThis.WaffleDiagnostics?.performance;
      let c, span;
      const build = perf ? (...args) => {
        span = perf.begin("3d", "build");
        return buildMesh(...args);
      } : buildMesh;
      try {
        const versions = versionsOf(project, d, true);
        if (!host && !fallback && same && built.revision !== revision && !versions && globalThis.WaffleJournal?.root() === project) {
          waitForJournal();
          return;
        }
        const geometry = geometryFor(d, project, revision, versions, host);
        if (!geometry) { if (!fallback) waitForJournal(); return; }
        stopJournalWait();
        c = cachedMesh(project, d, revision, versions, folder, geometry, build);
        if (!c && same && buildMs > 40 && !urgent && !force) {
          if (!rebuildTimer) rebuildTimer = setTimeout(() => { rebuildTimer = 0; rebuild({urgent: true, fallback}); }, 150);
          return;
        }
        clearTimeout(rebuildTimer); rebuildTimer = 0;
        c ||= build(project, d, revision, versions, folder, geometry);
      } catch (e) {
        span?.end(e.code === "STALE_GEOMETRY" ? "cancelled" : "failed");
        if (e.code === "STALE_GEOMETRY") { if (!fallback) waitForJournal(); return; }
        endOpening("failed");
        failure = "3D build failed: " + e.message; hudText(); return;
      }
      try {
        const layers = wantLayers() ? c.layers || c.staleLayers : c.layers;
        const unchanged = built.mesh === c && built.layers === layers && built.bodyRevision === c.bodyRevision;
        built = {doc: d, revision, project, mesh: c, layers, bodyRevision: c.bodyRevision}; failure = "";
        if (wantLayers() && !layersCurrent(c)) layersSoon(c, d, project);
        if (d.stackup && toldStack !== d.stackup) {
          toldStack = d.stackup;
          const why = WaffleStackup.unreadable(d);
          if (why) ctx.info?.(why + " The 3D view shows a stack derived from the board.");
        }
        bodiesSoon(c, d);
        modelsSoon(c, d, project);
        if (d.mcad?.enclosure && !globalThis.WaffleMCADStep?.current(d)) enclosureSoon(d, ctx);
        const curUnit = displayUnit();
        if (curUnit !== lastUnit) {
          lastUnit = curUnit;
          if (!pop.hidden) renderPop();
          if (measure && v.lastMatrices) drawOverlay(v.lastMatrices, ...size());
        }
        hudText();
        if (openingSpan && wantLayers() && c.layerError) endOpening("failed");
        // Enclosure placement and clearance colors can change without rebuilding the PCB mesh.
        if (unchanged && !force && !sceneDirty && (ctx.drafted?.() || null) === foldSrc?.draft && foldSrc?.placement === globalThis.WaffleMCADStep?.current?.(d)?.matrix) {
          if (scene.flagged && scene.flagged !== globalThis.WaffleMCADPanel?.clearance?.(d)?.flagged) v.recolor();
          span?.ready(); span?.end("completed"); return;
        }
        if (span === undefined) span = perf?.begin("3d", "build");
        sceneDirty = false;
        scene = buildScene({parts: foldedParts(c, d, project, layers)});
        scene.hasLayers = !!c.layers; scene.notes = c.layers ? c.model.notes.concat(c.layerWarnings) : c.model.notes; scene.thickness = c.model.board.thickness;
        try { R.upload(scene, same); }
        catch (error) {
          if (v.lastMatrices) throw error;
          span?.end("failed"); failOpening(error); return;
        }
        buildMs = now() - t; colorsDirty = true;
        editCtrl?.onSceneRebuild?.();
        if (!cam || !same) { cam = initialCamera(c); savedCam = cam; }
        if (clip) clip.pos = Math.max(scene.box[clip.axis === "x" ? 0 : 1], Math.min(scene.box[clip.axis === "x" ? 3 : 4], clip.pos));
        canvas.setAttribute("aria-label", "3D view of " + (d.name || "the board") + ": " + scene.parts.length + (scene.parts.length === 1 ? " component" : " components"));
        span?.ready(); span?.end("completed"); span = null;
        if (openingSpan && completeScene()) readyOpening();
        invalidate(); collisionsSoon();
      } catch (error) { span?.end("failed"); endOpening("failed"); throw error; }
    }
    // ---- camera memory: the board's last 3D camera (keep3d, or ctx.camera3d when given),
    // else straight down over what the 2D view showed, so pressing 3 only adds depth.
    let savedCam = null, camTimer = 0;
    function validCamera(x) {
      const n = v => typeof v === "number" && Number.isFinite(v);
      if (!x || !Array.isArray(x.target) || x.target.length !== 3 || !x.target.every(n) || !n(x.dist) || !(x.dist > 0) || !n(x.yaw) || !n(x.pitch)) return null;
      return {target: x.target.slice(), dist: x.dist, yaw: x.yaw, pitch: Math.max(-90, Math.min(90, x.pitch)), fov: n(x.fov) && x.fov >= 5 && x.fov <= 120 ? x.fov : 30};
    }
    function initialCamera(c) {
      let saved = null;
      try { saved = validCamera(ctx.camera3d ? ctx.camera3d() : recall(ctx, docOf(), "cameras3d")); } catch { saved = null; }
      if (saved) return saved;
      return cameraFrom2D(ctx.view2d?.(), c.model.board.thickness, size()) || cameraFor(scene.box, aspect(), TOP);
    }
    function saveCamera() {
      clearTimeout(camTimer); camTimer = 0;
      if (!cam || cam === savedCam || anim) return;
      savedCam = cam;
      const keep = {target: cam.target.slice(), dist: cam.dist, yaw: cam.yaw, pitch: cam.pitch, fov: cam.fov};
      try { if (ctx.camera3d) ctx.camera3d(keep); else keep3d(ctx, built.doc, "cameras3d", keep); } catch { /* view state is best effort */ }
    }
    function visibleInst(x) {
      if (x.kind === "board" || x.kind === "stiffener") return opt.board;
      if (x.kind === "copper" || x.kind === "opening") return opt.copper;
      if (x.kind === "inner-copper") return opt.copper && opt.innerLayers && !hiddenInner(built.doc).includes(x.layerKey);
      if (x.kind === "barrel" || x.kind === "backdrill-bore") return opt.barrels;
      if (x.kind === "silk") return opt.silk;
      if (x.kind === "preview" || x.kind === "enclosure") return true;
      return opt.components && (opt.sides === "all" || x.side === opt.sides);
    }
    function colors() {
      const look = colorsOf(ctx, built.doc), mask = rgb(look.mask), print = side => rgb(look.silk[side] || WaffleStackupMaterials.PRINTS[0][1]), finish = rgb(look.finish, COPPER), over = x => x.cover ? rgb(x.cover, mask) : mask, selC = rgb(cssVar("--v3d-selection") || "#3d8bff", [0.24, 0.55, 1]), markC = rgb(cssVar("--agent-mark"), selC), errC = rgb(cssVar("--error") || "#f0706a", [0.94, 0.44, 0.42]);
      scene.flagged = globalThis.WaffleMCADPanel?.clearance?.(built.doc)?.flagged;
      const boardAlpha = opt.xray ? Math.min(opt.boardOpacity, 0.22) : opt.boardOpacity;
      for (const b of scene.batches) {
        const list = [];
        for (const x of b.instances) {
          if (!visibleInst(x)) continue;
          let c = x.kind === "board" ? over(x) : x.kind === "copper" && opt.board ? coveredCopper(over(x)) : x.kind === "silk" ? print(x.side) : x.kind === "opening" || x.kind === "barrel" || x.kind === "copper" ? finish : x.color || [0.5, 0.5, 0.5], a = x.kind === "board" || (x.kind === "stiffener" && opt.xray) ? boardAlpha : x.kind === "enclosure" ? 0.3 : x.opacity ?? 1;
          if (x.id && (coll.ids.has(x.id) || scene.flagged?.has(x.id))) c = c.map((v, i) => v * 0.2 + errC[i] * 0.8);
          if (x.id && selected.has(x.id)) c = c.map((v, i) => v * 0.35 + selC[i] * 0.65);
          else if (x.draft === "made" || !x.draft && x.id && marked.has(x.id)) c = c.map((v, i) => v * 0.1 + markC[i] * 0.9); // pale: on a black body it would pass for a grey part
          if (x.draft === "gone") a = .3;
          if (x === hover) c = c.map(v => v + (1 - v) * 0.28);
          x.rgba = [c[0], c[1], c[2], a]; list.push(x);
        }
        b.coat = opt.board && (b.kind === "board" || b.kind === "copper") ? look.matte && !b.instances[0].cover ? 0.15 : 1 : 0;
        b.translucent = list.some(x => x.rgba[3] < .999);
        R.instances(b, list);
      }
      scene.core = [...rgb(look.core), 1];
      colorsDirty = false;
    }
    function cssVar(n) { try { return getComputedStyle(root).getPropertyValue(n).trim(); } catch { return ""; } }
    function background() {
      const sys = globalThis.WafflePCBAppearance?.system;
      return rgb(sys?.workspace || cssVar("--canvas-bg") || "#1e1e1e", [0.12, 0.12, 0.12]);
    }

    // ---- rendering (on demand)
    function invalidate() { dirty = true; requestFrame(); }
    function requestFrame() {
      if (rafId || !globalThis.requestAnimationFrame || !visible()) return;
      if (scene && dirty) queuedDraw = globalThis.WaffleDiagnostics?.performance?.queue("3d", "draw");
      rafId = requestAnimationFrame(tick);
    }
    function endQueuedDraw(outcome) { const span = queuedDraw; queuedDraw = null; span?.end(outcome); }
    function tick(ts) {
      rafId = 0;
      if (!visible()) { endQueuedDraw("cancelled"); endOpening("cancelled"); return; }
      if (anim) {
        const t = Math.min(1, (now() - anim.start) / anim.ms);
        cam = lerpCam(anim.from, anim.to, ease(t)); dirty = true;
        if (t >= 1) { cam = anim.to; anim = null; }
      }
      if (fold.anim) {
        const a = fold.anim, k = a.ms > 0 ? Math.min(1, (now() - a.start) / a.ms) : 1;
        fold.t = a.from + (a.to - a.from) * ease(k);
        if (k >= 1) fold.anim = null;
        refold();
      }
      if (hoverPending) updateHover();
      if (dirty) renderNow();
      if (anim || fold.anim) requestFrame();
      void ts;
    }
    function finishOpening() {
      if (!releaseOpening) return;
      releaseOpening(); releaseOpening = null;
    }
    function finishInput() {
      clearTimeout(inputTimer); inputTimer = 0;
      releaseInput?.(); releaseInput = null;
    }
    function cameraInput() {
      if (!ctx.holdIdle) return;
      releaseInput ||= ctx.holdIdle();
      clearTimeout(inputTimer); inputTimer = setTimeout(finishInput, 100);
    }
    function renderNow() {
      if (!visible()) { endQueuedDraw("cancelled"); endOpening("cancelled"); return; }
      if (!scene) return;
      let span = queuedDraw; queuedDraw = null;
      if (span) span.start();
      else span = globalThis.WaffleDiagnostics?.performance?.begin("3d", "draw");
      try { paintFrame(); }
      catch (error) {
        span?.end("failed");
        endOpening("failed");
        if (v.lastMatrices) throw error;
        failOpening(error); return;
      }
      if (!span && !openingSpan) return;
      if (contextLost) { span?.end("failed"); endOpening("failed"); return; }
      // The initial board/body preview lacks the requested sliced artwork or
      // models. Only a complete foreground submission can finish a visible view.
      const complete = completeScene();
      const outcome = complete && lastStats.draws && !coveredCanvas?.inert && !root.closest?.("[hidden], [inert]") ? "visible" : "completed";
      span?.ready(); span?.end(outcome);
      if (openingSpan && complete) { readyOpening(); endOpening(outcome); }
    }
    function paintFrame() {
      if (contextLost) return;
      const t = now(), dpr = pixelRatio(), cssSize = size(), [cw, ch] = cssSize;
      const w = Math.max(1, Math.round(cw * dpr)), h = Math.max(1, Math.round(ch * dpr));
      globalThis.WaffleCanvas.resizeBacking(canvas, w, h);
      if (colorsDirty) colors();
      const m = matrices(cam, w / h, scene.sphere, clearanceOf(frame(cam).eye, scene.batches, visibleInst));
      const side = cam.pitch >= 0 ? 1 : -1, shaded = !clip && !preview && !(fold.t > 0) && completeScene(true) && !WafflePower.efficient() &&
        opt.board && scene.batches.every(b => b.kind !== "board" || !b.translucent);
      const opaque = [], blend = [], openings = [];
      for (const b of scene.batches) (b.translucent ? blend : b.kind === "opening" ? openings : opaque).push(b);
      for (const b of openings) opaque.push(b);
      lastStats.draws = R.draw({w, h, bg: background(), m, light: lightOver(side), hemi: [0, 0, side], shade: shaded ? {box: scene.box, floor: scene.thickness / 2} : null, dragging: !!editCtrl?.isDragging?.(),
        clip: clipPlane(), edge: opt.edge ? 0.38 : 0, core: scene.core, opaque, blend});
      renderedSize = cssSize; renderedDpr = dpr;
      lastStats.ms = now() - t; v.lastMatrices = m; dirty = false;
      if (cam !== savedCam && !anim && !camTimer) camTimer = setTimeout(saveCamera, 400);
      if (releaseOpening && completeScene(true)) finishOpening();
      drawOverlay(m, cw, ch);
    }
    function clipPlane() {
      if (!clip) return null;
      const n = clip.axis === "x" ? [1, 0, 0] : [0, 1, 0], s = clip.flip ? -1 : 1;
      return [n[0] * s, n[1] * s, n[2] * s, clip.pos * s];
    }
    function setClip(axis) {
      if (!axis) clip = null;
      else { const k = axis === "x" ? 0 : 1, b = scene?.box || [0, 0, 0, 0, 0, 0]; clip = {axis, pos: clip?.axis === axis ? clip.pos : (b[k] + b[k + 3]) / 2, flip: false}; }
      invalidate();
    }

    // ---- camera
    const bound = () => anim?.to ?? cam; // where the view goes, else where it is: one asked for on the way keeps no passing angle
    function goTo(next, instant) {
      if (instant || reducedMotion() || !globalThis.requestAnimationFrame) { anim = null; cam = next; invalidate(); return; }
      anim = {from: cam, to: next, start: now(), ms: 260}; invalidate();
    }
    // To a place of the board ([x0, y0, x1, y1]) with what stands round it, from the side it is on.
    function goToPlace([x0, y0, x1, y1], side) {
      if (!scene || !cam) return;
      const at = bound(), room = Math.max(6, x1 - x0, y1 - y0) * .6, low = at.pitch < 0, turn = low === (side === "Bottom") ? at : {yaw: -at.yaw, pitch: -at.pitch};
      goTo(cameraFor([x0 - room, -y1 - room, 0, x1 + room, -y0 + room, scene.thickness || 0], aspect(), turn, cam.fov));
    }
    function fit(angles) { if (scene) goTo(cameraFor(visibleBox(), aspect(), angles || bound(), cam.fov)); }
    function visibleBox() {
      const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (const bt of scene.batches) for (const x of bt.instances) if (visibleInst(x)) for (let k = 0; k < 3; k++) { b[k] = Math.min(b[k], x.box[k]); b[k + 3] = Math.max(b[k + 3], x.box[k + 3]); }
      return b[0] <= b[3] ? b : scene.box;
    }
    function rayAt(x, y) { const [w, h] = size(); return ray(cam, w / h, x / w * 2 - 1, 1 - y / h * 2); }
    function pickAt(x, y, surfaces) {
      const r = rayAt(x, y), c = clipPlane();
      return {...pick(scene, r.o, r.d, {visible: visibleInst, surfaces, clip: c ? {n: c.slice(0, 3), d: c[3]} : null}), ray: r};
    }
    // Zoom anchor: the part under the cursor, else the board plane facing the camera.
    function anchorAt(x, y) {
      const h = pickAt(x, y, false);
      if (h.point) return h.point;
      const {o, d} = h.ray, z = o[2] >= (scene.thickness || 0) / 2 ? (scene.thickness || 0) : 0;
      if (Math.abs(d[2]) > 1e-6) { const t = (z - o[2]) / d[2]; if (t > 0) return add(o, d, t); }
      return add(o, d, cam.dist);
    }
    function zoomCamera(factor, x, y) {
      const r = scene.sphere.r;
      cam = zoomAt(cam, x == null ? null : anchorAt(x, y), factor, r * 0.01, r * 40);
    }
    function zoom(factor, x, y) {
      cameraInput(); zoomCamera(factor, x, y); anim = null; invalidate();
    }

    // ---- selection
    function syncSelection() {
      const ids = ctx.selection?.() || [], marks = ctx.marked?.() || [], sig = [ids.join("\u0001"), ...marks].join("\u0002");
      if (sig === selSig) return false;
      selSig = sig; selected = new Set(ids); marked = new Set(marks); colorsDirty = true; invalidate(); return true;
    }
    // What is selected now: the editor may have changed it since the last frame.
    function selection() { syncSelection(); return selected; }
    let measureAlt = false, snapCache = null;
    const displayUnit = () => {
      const raw = typeof ctx.units === "function" ? ctx.units() : ctx.units ?? projectOf()?.units;
      return globalThis.Waffle?.units?.normal ? globalThis.Waffle.units.normal(raw) : (raw === "mil" ? "mil" : "mm");
    };
    let lastUnit = displayUnit();
    function cachedElevations() {
      const ML = globalThis.WaffleView3DMeasureLayers, d = docOf();
      if (!ML || !d) return null;
      if (built.mesh?.elevations) return built.mesh.elevations;
      const elev = ML.computeLayerElevations(d, new Map((projectOf()?.library || []).map(x => [x.id, x])), {geometryView: built.mesh?.geometryView});
      if (built.mesh) built.mesh.elevations = elev;
      return elev;
    }
    function measureReadout(a, b) {
      const ML = globalThis.WaffleView3DMeasureLayers;
      if (ML) return ML.computeMeasurement(a, b, displayUnit());
      const d = sub(b, a), u = displayUnit(), k = u === "mil" ? 1 / 0.0254 : 1, dp = u === "mil" ? 2 : 3;
      const shortText = (len(d) * k).toFixed(dp) + " " + u;
      return {shortText, text: "Distance " + shortText + " · ΔX " + (d[0] * k).toFixed(dp) + " · ΔY " + (d[1] * k).toFixed(dp) + " · ΔZ " + (d[2] * k).toFixed(dp)};
    }
    function snapTargets() {
      const ML = globalThis.WaffleView3DMeasureLayers, d = docOf();
      if (!ML || !d || !scene) return null;
      const includeInner = !!(opt.copper && opt.innerLayers && (opt.xray || opt.boardOpacity < 0.99 || clip || !opt.board));
      const rev = built.revision;
      const sig = [includeInner, hiddenInner(d).join(","), fold.t, opt.sides, opt.components, opt.board, opt.copper].join("|");
      if (snapCache && snapCache.scene === scene && snapCache.doc === d && snapCache.revision === rev && snapCache.sig === sig) return snapCache.targets;
      const targets = ML.extractSnapTargets(projectOf(), d, {scene, geometryView: built.mesh?.geometryView, elevations: cachedElevations(), includeBoard: opt.board, includeInner, hiddenInnerLayers: hiddenInner(d), visibleInst, foldT: fold.t});
      snapCache = {scene, doc: d, revision: rev, sig, targets};
      return targets;
    }
    // Whether the board hides a point near the pointer from the eye: the far side of a thin one is hardly deeper than the near side.
    function boardCover(vp, eye, pointer, clip) {
      const visible = x => (x.kind === "board" || x.kind === "stiffener") && visibleInst(x), before = trianglesBefore(vp, pointer, size(), SNAP_PX);
      return p => { const to = sub(p, eye), d = len(to); return !!pick(scene, eye, to.map(v => v / d), {visible, surfaces: true, within: d - 0.05, clip, mesh: b => before(b, p)}).inst; };
    }
    function snapAt(x, y, opts = {}) {
      const h = pickAt(x, y, true), ML = globalThis.WaffleView3DMeasureLayers;
      if (!ML || !scene) return {snapped: false, point: h.point, kind: h.point ? "surface" : "none", label: "", target: null};
      const [w, vh] = size(), m = v.lastMatrices || matrices(cam, w / vh, scene.sphere);
      const c = clipPlane(), opaque = !opt.xray && opt.boardOpacity >= 0.99, section = c && {n: c.slice(0, 3), d: c[3]};
      return ML.snapMeasurePoint(snapTargets(), {
        ray: h.ray, vp: m.vp, viewport: [w, vh], pointer: [x, y],
        clip: section, snapRadiusPx: SNAP_PX,
        fallbackPoint: h.point,
        fallbackLabel: h.inst?.ref || (h.inst?.kind === "board" ? "Board surface" : "Surface"),
        enabled: opts.freePick ? false : opt.measureSnap !== false,
        maxDepth: h.point && opaque ? h.t : Infinity,
        allowOccluded: !!opt.xray,
        hidden: opaque ? boardCover(m.vp, h.ray.o, [x, y], section) : null
      });
    }
    function updateHover() {
      hoverPending = false;
      if (!scene) return;
      if (measure) {
        measure.hover = pointer && !drag ? snapAt(pointer[0], pointer[1], {freePick: measureAlt}) : null;
        hudText();
        if (v.lastMatrices) drawOverlay(v.lastMatrices, ...size());
        return;
      }
      const h = pointer && !drag ? pickAt(pointer[0], pointer[1], false).inst : null;
      if (h !== hover) {
        hover = h; colorsDirty = true; invalidate();
        hudText();
      }
    }
    let failure = ""; // Why the board as it is now has no model: shown until one is built.
    function hudText() {
      if (failure) { hud.textContent = failure; return; }
      const editHud = editCtrl?.hudText?.();
      if (editHud) { hud.textContent = editHud; return; }
      if (measure) {
        const [a, b] = measure.points, [la, lb] = measure.labels || [], hv = measure.hover;
        if (!a) hud.textContent = (hv?.snapped ? hv.label + " · " : "") + "Measure: click the first point (Alt for free pick, Escape cancels).";
        else if (!b) {
          if (hv?.point) hud.textContent = measureReadout(a, hv.point).text + (hv.snapped ? " · " + hv.label : "");
          else hud.textContent = "Measure: click the second point" + (la ? " (from " + la + ")" : "") + ".";
        } else {
          const end = la || lb ? " · " + (la || "Point 1") + " → " + (lb || "Point 2") : "";
          hud.textContent = measureReadout(a, b).text + end;
        }
        return;
      }
      if (hover) { const it = docOf()?.items?.find(i => i.id === hover.id); hud.textContent = [hover.ref, it?.value, hover.side, hover.boundsOnly ? "model box" : "", coll.ids.has(hover.id) ? "collides" : ""].filter(Boolean).join(" · "); return; }
      const warnings = (built.mesh?.layers && wantLayers() ? built.mesh.layerWarnings : []).concat(built.mesh?.bodyWarnings || []);
      // What the fold could not do as drawn; the view options list all of it.
      const bends = !preview && fold.t > 0 && foldSrc ? foldNotes() : [], more = bends.length - 1;
      const text = preview ? preview.text : coll.text || [warnings.length > 1 ? warnings[0] + " " + (warnings.length - 1) + (warnings.length - 1 === 1 ? " more shape" : " more shapes") + " could not be displayed." : warnings[0],
        more > 0 ? bends[0] + " View lists " + more + " more " + (more === 1 ? "note" : "notes") + " on bends." : bends[0]].filter(Boolean).join(" ");
      const busy = !text && showProgress && pendingText();
      if (!busy) {
        const bodiless = !text && !preview && opt.components && built.mesh?.bodiless;
        hud.textContent = bodiless ? WaffleI18n.plural(bodiless, "part has no 3D body", "parts have no 3D body") + "." : text; return;
      }
      // The library's status line: a small spinner and what is still on its way (docs/ui-library.md#progress).
      const line = el("span", "ui-status-line"), spin = el("span", "ui-spinner");
      spin.setAttribute("data-size", "sm"); spin.setAttribute("aria-hidden", "true");
      line.append(spin, el("span", "ui-status-text", busy));
      hud.textContent = ""; hud.append(line);
    }
    // What the view still builds or reads, for the status line; null when the view is complete.
    function pendingText() {
      const c = built.mesh;
      if (!c || preview) return null;
      const out = [], job = c.layerJob;
      if (wantLayers() && !c.layers && !c.layerError)
        out.push("Building copper and silkscreen" + (job?.total ? " " + Math.min(99, Math.floor(100 * job.done / job.total)) + " %" : "…"));
      const bodies = opt.components ? c.pendingBodies.size + c.pendingModels.length : 0;
      if (bodies) out.push("Reading " + bodies + " 3D model" + (bodies === 1 ? "" : "s") + "…");
      return out.length ? out.join(" · ") : null;
    }
    // Work under a second shows nothing; after that the status line follows it (docs/ui-library.md).
    let showProgress = false, progressTimer = setTimeout(() => { progressTimer = 0; showProgress = true; if (!v.closed) hudText(); }, 1000);
    let progressFrame = 0;
    function progress() {
      if (!showProgress || progressFrame || !globalThis.requestAnimationFrame) return;
      progressFrame = requestAnimationFrame(() => { progressFrame = 0; if (!v.closed) hudText(); });
    }
    function clickSelect(x, y, additive) {
      const h = pickAt(x, y, false).inst, id = h?.id, press = !id ? [] : ctx.pick ? ctx.pick(id) : [id];
      let ids = press;
      if (additive) { ids = new Set(selection()); const drop = ids.has(id); for (const i of press) if (drop) ids.delete(i); else ids.add(i); ids = [...ids]; }
      if (ctx.select) ctx.select(ids);
      else { selected = new Set(ids); }
      syncSelection(); colorsDirty = true; invalidate();
      if (press.length) ctx.info?.(h.ref + " selected in 3D");
    }

    // ---- measure
    function toggleMeasure(on = !measure) {
      measure = on ? {points: [], labels: [], hover: null} : null; canvas.classList.toggle("is-measuring", !!measure);
      if (measure) editCtrl?.setMode?.(null);
      if (measure && !globalThis.WaffleView3DMeasureLayers && globalThis.WaffleLazy) {
        globalThis.WaffleLazy.need("WaffleView3DMeasureLayers").then(() => { if (!v.closed && measure) invalidate(); }, () => {});
      }
      hudText(); invalidate();
    }
    function measureClick(x, y, opts = {}) {
      const hit = snapAt(x, y, opts);
      if (!hit.point) return;
      if (measure.points.length >= 2) { measure.points = []; measure.labels = []; }
      measure.points.push(hit.point); measure.labels.push(hit.label || ""); hudText(); invalidate();
    }
    function drawOverlay(m, w, h) {
      svg.setAttribute("viewBox", "0 0 " + w + " " + h); svg.setAttribute("width", w); svg.setAttribute("height", h);
      const pts = measure?.points || [], hv = measure?.hover;
      const kids = [];
      if (pts.length || hv?.point) {
        const NS = "http://www.w3.org/2000/svg", mk = (tag, attrs) => { const n = document.createElementNS(NS, tag); for (const [k, val] of Object.entries(attrs)) n.setAttribute(k, val); return n; };
        const s = pts.map(p => project(m.vp, p, w, h)).filter(Boolean);
        if (s.length === 2) kids.push(mk("line", {x1: s[0][0], y1: s[0][1], x2: s[1][0], y2: s[1][1]}));
        const hs = hv?.point ? project(m.vp, hv.point, w, h) : null;
        if (s.length === 1 && hs) {
          kids.push(mk("line", {class: "v3d-measure-preview", x1: s[0][0], y1: s[0][1], x2: hs[0], y2: hs[1]}));
          const t = mk("text", {x: (s[0][0] + hs[0]) / 2 + 8, y: (s[0][1] + hs[1]) / 2 - 8});
          t.textContent = measureReadout(pts[0], hv.point).shortText; kids.push(t);
        }
        for (const p of s) kids.push(mk("circle", {cx: p[0], cy: p[1], r: 4}));
        if (s.length === 2) {
          const t = mk("text", {x: (s[0][0] + s[1][0]) / 2 + 8, y: (s[0][1] + s[1][1]) / 2 - 8});
          t.textContent = measureReadout(pts[0], pts[1]).shortText; kids.push(t);
        }
        if (hs && hv.snapped) {
          const [x, y] = hs, r = 6;
          if (hv.kind === "board-vertex" || hv.kind === "body-vertex") {
            kids.push(mk("polygon", {class: "v3d-snap-reticle", points: [x, y - r, x + r, y, x, y + r, x - r, y].join(" ")}));
          } else if (hv.kind === "body-face") {
            kids.push(mk("rect", {class: "v3d-snap-reticle", x: x - 5, y: y - 5, width: 10, height: 10}));
          } else {
            kids.push(mk("circle", {class: "v3d-snap-reticle", cx: x, cy: y, r}));
            if (hv.kind === "pad" || hv.kind === "via" || hv.kind === "hole") {
              kids.push(mk("line", {class: "v3d-snap-reticle", x1: x - 9, y1: y, x2: x + 9, y2: y}));
              kids.push(mk("line", {class: "v3d-snap-reticle", x1: x, y1: y - 9, x2: x, y2: y + 9}));
            }
          }
          if (hv.label) {
            const lt = mk("text", {class: "v3d-snap-label", x: x + 10, y: y - 8});
            lt.textContent = hv.label; kids.push(lt);
          }
        }
      }
      if (kids.length || svg.firstChild) svg.replaceChildren(...kids);
      editCtrl?.drawOverlay?.(svg, m, w, h);
    }

    // ---- screenshot
    async function screenshot() {
      renderNow();
      const url = canvas.toDataURL("image/png"), bin = atob(url.slice(url.indexOf(",") + 1)), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const name = String(docOf()?.name || "board").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").trim() + " 3D.png";
      try { if (await (ctx.exportFile || globalThis.WaffleIO?.exportFile)?.(name, bytes)) ctx.info?.("Saved " + name + " (" + canvas.width + "×" + canvas.height + ")"); }
      catch (e) { ctx.info?.("Screenshot failed: " + e.message); }
      return bytes;
    }

    // ---- input
    const pos = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const touchMode = () => touchOrbit ? "orbit" : "pan";
    function contacts() {
      const points = touches.values(), a = points.next().value, b = points.next().value;
      return {at: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], span: Math.hypot(a[0] - b[0], a[1] - b[1])};
    }
    function startPinch(at, scale) {
      // Keep the point first under the fingers at their moving midpoint in perspective.
      const anchor = anchorAt(...at), f = frame(cam);
      return {at, scale, anchor, depth: dot(sub(anchor, f.eye), f.fwd)};
    }
    function movePinch(g, at, scale) {
      const dx = at[0] - g.at[0], dy = at[1] - g.at[1], factor = g.scale > 0 && scale > 0 ? g.scale / scale : 1;
      if (dx || dy) cam = pan(cam, dx, dy, size()[1], g.depth);
      if (factor !== 1) {
        const before = cam.dist, radius = scene.sphere.r;
        cam = zoomAt(cam, g.anchor, factor, radius * 0.01, radius * 40);
        g.depth *= cam.dist / before;
      }
      g.at = at; g.scale = scale;
      if (dx || dy || factor !== 1) { cameraInput(); anim = null; invalidate(); }
    }
    function resetTouchDrag(moved) {
      if (touches.size >= 2) {
        const {at, span} = contacts();
        drag = {touch: true, input: startPinch(at, span), moved: true};
      } else {
        const at = touches.values().next().value;
        drag = at ? {touch: true, mode: touchMode(), start: at, last: at, moved} : null;
      }
    }
    canvas.addEventListener("pointerdown", e => {
      if (!scene || e.button > 2) return;
      const touch = e.pointerType === "touch", p = pos(e);
      if (drag && !(touch && drag.touch)) return;
      e.preventDefault(); anim = null;
      if (!pop.hidden) togglePop(false);
      if (touch && drag?.held) editCtrl.letGo(touches.keys().next().value); // A second finger: the two pinch.
      // Whether the press is the editor's: a mouse's, or that of a finger that lands alone.
      const held = !measure && !touches.size && editCtrl?.onPointerDown?.(e, p);
      if (held && !touch) return;
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
      if (touch) {
        if (!touchSeen) { touchSeen = true; updateCanvasHelp(); }
        pointer = null; hoverPending = true; requestFrame();
        if (gesture) gesture.direct = true;
        touches.set(e.pointerId, p);
        if (touches.size <= 2) resetTouchDrag(false);
        if (held) Object.assign(drag, {held, moved: true}); // It leaves the camera alone until it is lifted.
      } else {
        canvas.focus({preventScroll: true}); lastTouch = -Infinity;
        const panMode = e.button === 1 || e.button === 2 || e.shiftKey && e.button === 0;
        drag = {id: e.pointerId, mode: panMode ? "pan" : "orbit", start: p, last: p, moved: false, button: e.button, additive: e.ctrlKey || e.metaKey || e.shiftKey};
      }
    });
    function moveDrag(p) {
      const dx = p[0] - drag.last[0], dy = p[1] - drag.last[1];
      if (!dx && !dy || !drag.moved && Math.hypot(p[0] - drag.start[0], p[1] - drag.start[1]) < 4) return;
      drag.moved = true; drag.last = p; cameraInput();
      cam = drag.mode === "pan" ? pan(cam, dx, dy, size()[1]) : orbit(cam, dx, dy); invalidate();
    }
    function moveTouch(id, p) {
      touches.set(id, p);
      if (drag.input) {
        const {at, span} = contacts();
        movePinch(drag.input, at, span);
      } else if (!drag.held) moveDrag(p);
    }
    canvas.addEventListener("pointermove", e => {
      if (!scene) return;
      const p = pos(e);
      if (e.pointerType === "touch") {
        if (touches.has(e.pointerId)) { e.preventDefault(); moveTouch(e.pointerId, p); }
        return;
      }
      if (editCtrl?.isDragging?.() && editCtrl.onPointerMove(e, p)) return;
      if (drag) { if (drag.id === e.pointerId) moveDrag(p); return; }
      if (editCtrl?.onPointerMove?.(e, p)) return;
      measureAlt = !!e.altKey;
      pointer = p; hoverPending = true; requestFrame();
    });
    function end(e) {
      const d = drag, touch = touches.has(e.pointerId), edited = editCtrl?.onPointerUp?.(e, pos(e));
      if (edited && !touch) return;
      const up = e.type === "pointerup";
      if (!d || !touch && d.id !== e.pointerId) return;
      if (touch) {
        e.preventDefault(); lastTouch = now();
        if (up) moveTouch(e.pointerId, pos(e));
        touches.delete(e.pointerId); resetTouchDrag(true);
      } else drag = null;
      if (!drag) finishInput();
      if (!up || d.moved) return;
      if (!touch && d.button === 2) { ensureEdit().then(ctrl => ctrl?.onContextMenu?.(e, pos(e))); return; }
      if (!touch && d.button !== 0) return;
      if (touch) canvas.focus({preventScroll: true});
      const [x, y] = pos(e);
      if (measure) measureClick(x, y, {freePick: !!e.altKey}); else if (!touch || !editCtrl?.onTap([x, y])) clickSelect(x, y, d.additive);
    }
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(type, end);
    canvas.addEventListener("pointerleave", () => { if (!drag) { pointer = null; hoverPending = true; requestFrame(); } editCtrl?.clearHover?.(); });
    canvas.addEventListener("dblclick", e => {
      e.stopPropagation();
      if (!scene || e.pointerType === "touch" || touches.size || now() - lastTouch < 700) return;
      const h = pickAt(...pos(e), true); if (!h.point) return;
      goTo({...bound(), target: h.point, dist: h.inst?.kind === "component" ? Math.max(scene.sphere.r * 0.08, len(sub(h.inst.box.slice(3), h.inst.box.slice(0, 3))) * 2.5) : bound().dist});
    });
    canvas.addEventListener("contextmenu", e => { e.preventDefault(); e.stopPropagation(); });
    canvas.addEventListener("wheel", e => {
      e.preventDefault();
      if (!scene || gesture || touches.size) return;
      // Keep the 3D pixel-wheel convention when the host supplies no device signal.
      const packet = globalThis.WaffleCamera.wheelPacket(e, 40, true);
      if (!packet) return;
      const {steps, detent, pinch} = packet, modified = e.ctrlKey || e.metaKey, prefs = globalThis.WaffleCamera.cfg;
      const speed = (e.ctrlKey ? 0.01 : 0.0015) * (pinch ? 1 : prefs["mouse.zoomSpeed"] * (prefs["mouse.invertZoom"] ? -1 : 1));
      const at = pinch || prefs["mouse.zoomAt"] !== "centre" ? pos(e) : size().map(v => v / 2);
      const zooms = modified || detent && !e.shiftKey && prefs["mouse.wheel"] === "zoom";
      if (steps?.length > 1 && zooms) {
        // Each signed notch clamps around the pointer at its own camera, even when the DOM total is zero.
        cameraInput();
        for (const step of steps) zoomCamera(Math.exp(step.deltaY * speed), ...at);
        anim = null; invalidate();
        return;
      }
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * k, dy = e.deltaY * k;
      if (!dx && !dy) return;
      if (modified || zooms && dy) {
        zoom(Math.exp((dy || dx) * speed), ...at);
      } else {
        const h = size()[1];
        cameraInput(); anim = null;
        cam = e.shiftKey && !dx ? pan(cam, -dy, 0, h) : pan(cam, -dx, -dy, h);
        invalidate();
      }
    }, {passive: false});
    function webPinch(e) {
      e.preventDefault();
      if (!scene) return;
      const at = Number.isFinite(e.clientX) && Number.isFinite(e.clientY) ? pos(e) : gesture?.at || pointer || size().map(x => x / 2);
      const scale = Number.isFinite(e.scale) && e.scale > 0 ? e.scale : 0;
      if (e.type === "gesturestart") {
        anim = null;
        gesture = touches.size ? {at, direct: true} : startPinch(at, scale || 1);
      } else if (e.type !== "gesturechange") gesture = null;
      else if (gesture && !gesture.direct && scale) movePinch(gesture, at, scale);
    }
    for (const type of ["gesturestart", "gesturechange", "gestureend", "gesturecancel"]) canvas.addEventListener(type, webPinch, {passive: false});
    canvas.addEventListener("keydown", e => {
      if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && command("escape")) { e.stopPropagation(); e.preventDefault(); return; }
      if (editCtrl?.onKeyDown?.(e)) return;
      if (!cam || e.ctrlKey || e.metaKey || e.altKey) return;
      const step = e.shiftKey ? 45 : 15, a = {ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step]}[e.key];
      if (a) { e.preventDefault(); goTo({...cam, yaw: cam.yaw - a[0], pitch: Math.max(-90, Math.min(90, cam.pitch - a[1]))}, true); }
    });
    pop.addEventListener("keydown", e => {
      if (e.key === "Escape" && !e.isComposing) { e.preventDefault(); e.stopPropagation(); togglePop(false, true); }
    });
    function stopDrawing() {
      renderedSize = null;
      endQueuedDraw("cancelled"); endOpening("cancelled");
      finishOpening();
      finishInput();
      cancelBodies();
      if (rafId) globalThis.cancelAnimationFrame?.(rafId);
      clearTimeout(rebuildTimer); clearTimeout(coll.timer); clearTimeout(progressTimer); stopJournalWait();
      rafId = rebuildTimer = coll.timer = progressTimer = 0;
    }
    function cancelInput() {
      finishInput();
      editCtrl?.cancelInput?.();
      if (touches.size) lastTouch = now();
      touches.clear(); drag = null; gesture = null; pointer = null;
      hoverPending = true; requestFrame();
    }
    globalThis.addEventListener?.("blur", cancelInput);
    function visibilityChanged() {
      if (!visible()) { cancelInput(); stopDrawing(); return; }
      refresh(); invalidate();
      collisionsSoon();
    }
    const powerChanged = () => { if (visible()) readAgain(cache.get(docOf())); visibilityChanged(); };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => {
      // Observation starts after the synchronous opening draw. Redraw only
      // if the viewport changed or drawing was suspended while it was hidden.
      if (renderedSize && visible()) {
        const [w, h] = size();
        if (w === renderedSize[0] && h === renderedSize[1] && pixelRatio() === renderedDpr) return;
      }
      visibilityChanged();
    }) : null;
    ro?.observe(stage);
    const offPower = globalThis.WafflePower?.onChange?.(powerChanged);
    if (!offPower) document.addEventListener?.("visibilitychange", powerChanged);
    const offTheme = globalThis.WafflePCBAppearance?.onChange?.(() => invalidate());
    const onTheme = () => { colorsDirty = true; invalidate(); };
    globalThis.addEventListener?.("atrium-theme", onTheme);
    const onLost = e => {
      e.preventDefault(); contextLost = true; endQueuedDraw("failed"); endOpening("failed");
      scene && scene.batches.forEach(b => { b.gl = null; });
    };
    const onRestored = () => {
      rendererPending = !visible();
      if (rendererPending) return;
      try {
        const r = createRenderer(canvas, message => ctx.info?.(message));
        if (r) { R = r; v.R = r; contextLost = false; rebuild({force: true}); invalidate(); }
      } catch { /* stay blank */ }
    };
    canvas.addEventListener("webglcontextlost", onLost); canvas.addEventListener("webglcontextrestored", onRestored);

    // ---- commands (keys routed by the editor while this pane shows 3D)
    // What works on the covered 2D view itself: its camera, cursor, grid and layers, and the dialogs that end in a placement
    // there. A tool, a paste and a placement are refused where the editor starts them (only2D in editor.js), so none is listed.
    const BLOCKED = /^(camera[:-].+|view-back|view-forward|place-at-pointer|select-at-pointer|cursor-step|nudge|grid|grid-next|grid-picker|grid-custom|layer-mode|layer-controls|view-config|tool-properties|polygon-pour|polygon-combine|polygon-subtract|library|logo|waffle-.+)$/;
    const EDIT = /^(move-object|rotate|rotate-ccw|rotate-cw|flip-side|view3d-move|view3d-snap-face|view3d-rotate)$/;
    // True when the 3D view answers for the command, also when it refuses it: the 2D editor must not then run it.
    function command(a, param) {
      if (!scene) return (EDIT.test(a) || BLOCKED.test(a)) && (ctx.info?.(failure || "The 3D view is still opening."), true);
      if (EDIT.test(a)) {
        if (ctx.refused(a)) return true;
        const ctrl = attachEdit(globalThis.WaffleView3DEdit);
        if (ctrl) ctrl.command(a, param); else ensureEdit().then(c => c?.command(a, param));
        return true;
      }
      switch (a) {
        case "view3d-top": goTo(cameraFor(visibleBox(), aspect(), TOP, cam.fov)); return true;
        case "view3d-bottom": goTo(cameraFor(visibleBox(), aspect(), BOTTOM, cam.fov)); return true;
        case "view3d-flip": case "flip-board": goTo(flipped(bound())); return true;
        case "view3d-home": goTo(cameraFor(visibleBox(), aspect(), HOME, cam.fov)); return true;
        case "fit": case "fit-objects": case "fit-document": fit(); return true;
        case "zoom-in": case "zoom-out": case "zoom-at": {
          const f = a === "zoom-at" ? 1 / param : a === "zoom-in" ? 0.8 : 1.25, p = a === "zoom-at" && pointer || size().map(v => v / 2);
          zoom(f, p[0], p[1]); return true;
        }
        case "measure": toggleMeasure(); return true;
        case "escape": if (editCtrl?.command("escape")) return true; if (measure) { toggleMeasure(false); return true; } if (!pop.hidden) { togglePop(false); return true; } return false;
        case "view-3d": canvas.focus({preventScroll: true}); refresh(); return true;
        case "screenshot-3d": screenshot(); return true;
        case "view3d-options": togglePop(); return true;
        case "view3d-fold": if (foldBtn.hidden) { ctx.info?.("This board has no bend lines to fold."); return true; } if (preview) setPreview(false); setFold(fold.t > 0 ? 0 : 1, true); return true;
        case "view3d-collisions": setCollisions(!coll.on); return true;
        case "view3d-step-preview": setPreview(!preview).catch(e => { preview = null; hud.textContent = "STEP preview failed: " + e.message; }); return true;
      }
      if (BLOCKED.test(a)) return ctx.only2D();
      return false;
    }
    // moved: a drag left its own matrices in the scene, so the next build draws it anew even from the same mesh.
    function refresh({moved = false} = {}) {
      if (v.closed) return;
      if (moved) sceneDirty = true;
      if (!alive(v)) { close(); return; }
      if (rendererPending && visible()) onRestored();
      rebuild();
      if (visible()) syncSelection();
    }
    function failOpening(error) {
      endOpening("failed");
      close({discard: true});
      ctx.info?.("3D view could not open: " + error.message);
    }
    function close({discard = false} = {}) {
      if (v.closed) return;
      const retain = !discard && viewers.get(stage) === v;
      saveCamera();
      v.closed = true;
      editCtrl?.dispose?.(); editCtrl = null;
      stopDrawing();
      previewPending = null; previewController?.abort();
      ro?.disconnect(); offPower?.(); offTheme?.(); offShortcuts?.();
      globalThis.removeEventListener?.("blur", cancelInput);
      if (!offPower) document.removeEventListener?.("visibilitychange", powerChanged);
      globalThis.removeEventListener?.("atrium-theme", onTheme);
      for (const ev of ["atrium-kicad-models-change", "atrium-kicad-models-refresh"]) globalThis.removeEventListener?.(ev, modelsChanged);
      canvas.removeEventListener("webglcontextlost", onLost); canvas.removeEventListener("webglcontextrestored", onRestored);
      const had = R.live(); R.dispose(); v.freed = {buffers: had, live: R.live()};
      if (scene) for (const b of scene.batches) b.gl = null;
      scene = null;
      const wasFocused = root.contains(document.activeElement);
      if (coveredCanvas) {
        coveredCanvas.removeEventListener("focus", forwardFocus);
        if (coveredTabIndex == null) coveredCanvas.removeAttribute("tabindex"); else coveredCanvas.setAttribute("tabindex", coveredTabIndex);
        if (coveredAria == null) coveredCanvas.removeAttribute("aria-hidden"); else coveredCanvas.setAttribute("aria-hidden", coveredAria);
      }
      root.remove(); viewers.delete(stage);
      if (built.doc) dropLater(built.doc, retain);
      if (wasFocused) coveredCanvas?.focus({preventScroll: true});
    }
    function upToDate() { return !sceneDirty && built.revision === ctx.revision?.(); }
    function stats() {
      return {webgl: R.version, samples: R.samples, gpuBytes: R.bytes(), buffers: R.live(), triangles: scene?.triangles || 0, batches: scene?.batches.length || 0,
        instances: scene ? scene.batches.reduce((n, b) => n + b.instances.length, 0) : 0, parts: scene?.parts.length || 0,
        draws: lastStats.draws, frameMs: lastStats.ms, buildMs, openMs: v.openMs || 0, renderer: R.renderer(),
        bodyBuildMs: built.mesh?.ms ?? null, layerBuildMs: built.mesh?.layers ? built.mesh.layerMs : null};
    }

    // ---- open
    // A full online check can take a frame while its requested board detail is still in flight.
    // Hold only idle jobs through the first complete draw. Slow external loads have a short upper bound.
    try {
      if (visible()) releaseOpening = ctx.holdIdle?.(250);
      rebuild();
      if (!v.closed) {
        if (visible()) syncSelection();
        renderNow();
      }
    } catch (error) { failOpening(error); }
    if (v.closed) return v;
    v.openMs = now() - t0;
    Object.assign(v, {command, refresh, close, stats, renderNow, invalidate, screenshot, doc: () => built.doc, visible, wantLayers, progress, pending: pendingText,
      // Test and automation hooks.
      renderPending: () => !!(rafId || rebuildTimer || journalTimer || refreshQueue.has(built.doc)),
      camera: (c, instant = true) => { if (c) goTo({...cam, ...c}, instant); return cam; }, scene: () => scene, options: () => opt, setOption: setOpt, setMask, setColor,
      setClip: (axis, p) => { setClip(axis); if (clip && p != null) clip.pos = p; invalidate(); }, pickAt, toggleMeasure, measureClick, snapAt, measureState: () => measure, hover: (x, y) => { pointer = [x, y]; updateHover(); return hover; },
      clickSelect, togglePop, goToPlace, fold: setFold, foldState: () => fold.t, refold, recolor: () => { colorsDirty = true; invalidate(); },
      edit: () => editCtrl, ensureEdit,
      collisions: on => on == null ? {on: coll.on, findings: coll.findings, ids: [...coll.ids], text: coll.text} : setCollisions(!!on), stepPreview: on => on == null ? preview : setPreview(!!on)});
    // Count fitted placements on this PCB even if resolved geometry or STEP bodies are still on their way.
    const board = docOf(), excluded = built.mesh?.excluded ?? excludedParts(projectOf(), board);
    let parts = 0;
    for (const item of board?.items || []) if (item.kind === "part" && !excluded.has(item)) parts++;
    ctx.info?.("3D layout mode · " + parts + " component" + (parts === 1 ? "" : "s") + " · Drag to orbit · Shift-drag or trackpad scroll to pan · Mouse wheel or pinch to zoom");
    if (visible() && !ctx.focusMoved?.()) canvas.focus({preventScroll: true});
    return v;
  }

  // No usable WebGL: explain and offer the STEP export instead.
  function fallback(v) {
    v.closed = false; v.fallback = true;
    const box = el("div", "v3d-fallback ui-popover"); box.setAttribute("role", "alert");
    const exp = button("Export 3D model…", "File → Export → 3D model…", () => {
      if (typeof CustomEvent === "function") globalThis.dispatchEvent(new CustomEvent("atrium-command", {detail: "step"}));
    }, "ui-button"); exp.dataset.variant = "primary";
    const back = button("Back to 2D", "Back to 2D layout", () => { v.close(); if (typeof CustomEvent === "function") globalThis.dispatchEvent(new CustomEvent("atrium-command", {detail: "view-2d"})); }, "ui-button");
    globalThis.WaffleNavCommon?.shortcutTitle(back, "Back to 2D layout", globalThis.WaffleKeymap?.hintKey?.("view-2d", "pcb"));
    box.append(el("h2", null, "3D view needs WebGL"), el("p", null, "This system has neither WebGL 2 nor WebGL 1 with instancing and 32-bit indices, so the 3D view cannot run here. Export the board as STEP and open it in an MCAD viewer instead."), el("div", "v3d-actions"));
    box.lastChild.append(back, exp);
    v.root.querySelector(".v3d-hud")?.remove();
    v.root.append(box);
    Object.assign(v, {command: a => a === "escape" ? (v.close(), true) : false, refresh() { if (!alive(v)) v.close(); }, stats: () => ({webgl: 0}),
      close() { if (v.closed) return; v.closed = true; v.root.remove(); viewers.delete(v.stage); }, renderNow() {}});
    v.ctx.info?.("3D view is unavailable: WebGL is not supported here. Use File → Export → 3D model… instead.");
    exp.focus();
  }

  // ---------------------------------------------------------------- module API
  function open(ctx) {
    if (!ctx?.stage) throw Error("Waffle3D.open needs a stage element.");
    if (!globalThis.WaffleSTEP) { ctx.info?.("3D needs the STEP geometry module."); return null; }
    const have = viewers.get(ctx.stage);
    if (have && !have.closed) { have.command?.("view-3d"); return have; }
    const s = ctx.stage, perf = globalThis.WaffleDiagnostics?.performance;
    const span = perf && s.isConnected && s.clientWidth > 0 && s.clientHeight > 0 &&
      globalThis.WafflePower?.visible?.() !== false && document.visibilityState !== "hidden" ? perf.begin("3d", "load") : null;
    let v;
    try { ensureCSS(); v = createViewer(ctx, span); }
    catch (error) { span?.end("failed"); throw error; }
    if (!v.closed) viewers.set(ctx.stage, v);
    return v;
  }
  function isOpen(stage) {
    if (stage === undefined) { for (const v of viewers.values()) if (!v.closed) return true; return false; }
    const v = stage ? viewers.get(stage) : null; return !!(v && !v.closed);
  }
  function close(stage) {
    if (stage === undefined) { for (const v of [...viewers.values()]) v.close(); return; }
    viewers.get(stage)?.close();
  }
  function command(action, stage, param) {
    const v = stage === undefined ? [...viewers.values()][0] : viewers.get(stage);
    return !!(v && !v.closed && v.command(action, param));
  }
  // Without a camera yet (still opening, or no WebGL) it is the board as it lies.
  function stepOnBoard(step, stage) { const cam = viewers.get(stage)?.camera?.(); return cam ? boardStep(cam, step) : step; }
  function refresh() { for (const v of [...viewers.values()]) v.refresh(); }
  function stats(stage) { const v = stage === undefined ? [...viewers.values()][0] : viewers.get(stage); return v ? v.stats() : null; }
  return Object.freeze({open, isOpen, close, command, boardStep: stepOnBoard, refresh, stats, viewers,
    math: Object.freeze({mul, invert, frame, matrices, clearanceOf, lightOver, ray, project, rayBox, rayTri, boxOf,
      cameraFor, cameraFrom2D, orbit, pan, zoomAt, flipped, boardStep, lerpCam, ease, TOP, BOTTOM, HOME}),
    buildScene, pick, outerCaps, createRenderer, meshFor, loadBodyMeshes, MASKS, DEFAULTS, reducedMotion});
})();
