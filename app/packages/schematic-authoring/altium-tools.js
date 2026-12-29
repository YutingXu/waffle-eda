"use strict";

if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Altium chords that need a tool of their own (lazy: lazy.js loads it on first use).
//
//   S T                  Select touching line: click two points; everything the line crosses is selected.
//   S C                  Select connection: the tracks and vias between two pads (it stops at pads).
//   S P                  Select physical connection: all copper joined to the seed, through pads too.
//   Edit › Align › Align…  (E G A, A A on sheets) horizontal and vertical alignment, distribution,
//                        fixed spacing and grid snap in one undo step. E G … mirrors the A … chords.
//   Increase / Decrease Horizontal / Vertical Spacing (Edit › Align, boards): ± one grid step.
//   U A M                Auto route › Room…: the autorouter dialog scoped to a room's components.
//   + / −                Step through every shown layer, copper and non-copper. Copper sets the current
//                        (routing) layer; a non-copper layer becomes the current *drawing* layer for the
//                        Line, Arc and dimension tools while routing stays on the last copper layer.
//   Shift+Space / Tab    During M S / M D (or any drag): cycle the move corner mode (any angle, 90°, 45°)
//                        and open Properties on the object being moved.
//
// Headless API (pure, DOM-free):
//   WaffleAltiumTools.touching(doc, defs, a, b, {tol, filter}) -> [ids crossed by segment a–b]
//   WaffleAltiumTools.connection(doc, defs, seedIds, {physical}) -> [copper ids]
//   WaffleAltiumTools.alignPlan(doc, defs, ids, {h, v, hGap, vGap}) -> {moves:[{id,dx,dy}], locked}
//   WaffleAltiumTools.roomParts(doc, defs, room) -> [part ids]
//   WaffleAltiumTools.constrain(mode, origin, p) -> p constrained to 90° or 45° from origin
//   WaffleAltiumTools.layerCycle(copper, others, current, step) -> next layer name
globalThis.WaffleAltiumTools = (() => {
  const A = () => globalThis.Waffle;
  const EPS = 1e-6;

  // ------------------------------------------------------------------ geometry
  const {pointSegmentDistance: ptSeg, segmentDistance: segSeg, inRing: inPoly} = globalThis.WaffleGeometry;
  const boxPts = b => [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
  const CLOSED = new Set(["polygon", "region", "fill", "pour", "zone", "cutout", "keepout-region"]);
  // The outline a line has to touch to "touch" an item: a stroked path, a filled outline or a circle.
  function shapeOf(item, defs, kind) {
    if (item.kind === "via" || item.kind === "pad" || item.kind === "junction")
      return {circle:[item.x, item.y], r:Math.max(item.diameter || 0, item.w || 0, item.h || 0, item.kind === "junction" ? .4 : .5) / 2};
    const pts = Array.isArray(item.points) && item.points.length ? item.points : null;
    if (pts && item.kind !== "part") {
      const closed = CLOSED.has(item.kind) || CLOSED.has(item.shape) || item.closed === true || item.filled === true;
      return {path:pts, r:(item.width || 0) / 2, closed:closed && pts.length > 2};
    }
    const b = A().bounds(A().itemPoints(item, defs.get(item.def), kind));
    return b ? {path:boxPts(b), r:0, closed:true} : null;
  }
  // Ids of the items the segment a–b crosses or touches (within tol plus half the stroke width).
  function touching(doc, defs, a, b, o = {}) {
    const tol = o.tol ?? 0, out = [], lo = [Math.min(a[0], b[0]) - tol, Math.min(a[1], b[1]) - tol], hi = [Math.max(a[0], b[0]) + tol, Math.max(a[1], b[1]) + tol];
    for (const item of doc.items) {
      if (o.filter && !o.filter(item)) continue;
      const s = shapeOf(item, defs, doc.kind); if (!s) continue;
      if (s.circle) {if (ptSeg(s.circle, a, b) <= s.r + tol) out.push(item.id); continue;}
      const p = s.path, reach = s.r + tol;
      // Cheap reject on the bounding boxes.
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of p) {x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]);}
      if (x1 + reach < lo[0] || x0 - reach > hi[0] || y1 + reach < lo[1] || y0 - reach > hi[1]) continue;
      let hit = s.closed && (inPoly(a, p) || inPoly(b, p));
      const n = s.closed ? p.length : p.length - 1;
      for (let k = 0; !hit && k < n; k++) hit = segSeg(a, b, p[k], p[(k + 1) % p.length]) <= reach;
      if (!hit && p.length === 1) hit = ptSeg(p[0], a, b) <= reach;
      if (hit) out.push(item.id);
    }
    return out;
  }

  // ------------------------------------------------------------------ connection / physical connection
  const isCopper = l => WaffleLayers.index(l) >= 0;
  const copperItem = i => !i.keepout && (i.kind === "via" || i.kind === "track" && Array.isArray(i.points) && i.points.length > 1 && isCopper(i.layer));
  const ends = i => i.kind === "via" ? [[i.x, i.y]] : [i.points[0], i.points[i.points.length - 1]];
  const pathOf = i => i.kind === "via" ? [[i.x, i.y]] : i.points;
  const reachOf = i => i.kind === "via" ? (i.diameter || .6) / 2 : (i.width || .2) / 2;
  function distPath(p, pts) {
    if (pts.length === 1) return Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]);
    let d = Infinity; for (let k = 1; k < pts.length; k++) d = Math.min(d, ptSeg(p, pts[k - 1], pts[k])); return d;
  }
  // Where two pieces of copper join: the ends of one that lie on the other (tracks on the same layer).
  function joints(a, b) {
    if (a.kind === "track" && b.kind === "track" && a.layer !== b.layer) return [];
    const tol = Math.max(reachOf(a), reachOf(b)) + 1e-4, out = [];
    for (const q of ends(a)) if (distPath(q, pathOf(b)) <= tol) out.push(q);
    for (const q of ends(b)) if (distPath(q, pathOf(a)) <= tol) out.push(q);
    return out;
  }
  // Pads as terminals: free pads and the pins of board parts, with the layer they sit on.
  function padsOf(doc, defs) {
    const out = [];
    for (const i of doc.items) {
      if (i.kind === "pad") out.push({id:i.id, at:[i.x, i.y], r:Math.max(i.w || i.diameter || .5, i.h || i.diameter || .5) / 2, layer:WaffleLayers.padLayer(null, i), net:i.net || ""});
      else if (i.kind === "part") for (const p of A().pins(i, defs.get(i.def), "pcb"))
        out.push({id:null, part:i.id, at:p.at, r:Math.max(p.w || p.diameter || .5, p.h || p.diameter || .5) / 2, layer:WaffleLayers.padLayer(i, p), net:i.pinNets?.[p.number] ?? p.net ?? ""});
    }
    return out;
  }
  const onPadLayer = (c, pad) => c.kind === "via" || !pad.layer || pad.layer === "Multi" || pad.layer === c.layer;
  const atPad = (c, pad) => onPadLayer(c, pad) && ends(c).some(q => Math.hypot(q[0] - pad.at[0], q[1] - pad.at[1]) <= pad.r + 1e-4);
  // S C: copper between pads (a pad ends the walk). S P: copper joined through pads as well.
  // Only copper on the seeds' nets (and net-less copper) is considered, so a 25k-object board stays fast.
  function connection(doc, defs, seedIds, o = {}) {
    const byId = new Map(doc.items.map(i => [i.id, i])), seeds = seedIds.map(id => byId.get(id)).filter(Boolean);
    // A part is on its pads' nets.
    const all = padsOf(doc, defs), seedParts = new Set(seeds.filter(i => i.kind === "part").map(i => i.id));
    const nets = new Set([...seeds.filter(i => i.kind !== "part").map(i => i.net || ""), ...all.filter(p => seedParts.has(p.part)).map(p => p.net)]);
    const pads = all.filter(p => nets.has(p.net) || !p.net);
    const copper = doc.items.filter(i => copperItem(i) && nets.has(i.net || ""));
    const slack = (x, y) => Math.max(1e-9, (Math.abs(x) + Math.abs(y)) * 1e-12);
    const padBox = p => {
      const r = Math.max(0, p.r) + 1e-4 + slack(p.at[0], p.at[1]);
      return [p.at[0] - r, p.at[1] - r, p.at[0] + r, p.at[1] + r];
    };
    const copperBox = c => {
      const r = Math.max(0, reachOf(c)) + 1e-4;
      if (c.kind === "via") {
        const m = r + slack(c.x, c.y);
        return [c.x - m, c.y - m, c.x + m, c.y + m];
      }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of c.points) {
        if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
        if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
      }
      const m = r + slack(Math.max(Math.abs(x0), Math.abs(x1)), Math.max(Math.abs(y0), Math.abs(y1)));
      return [x0 - m, y0 - m, x1 + m, y1 + m];
    };
    const copperEntries = copper.map(item => ({item, box: copperBox(item)}));
    const boxOf = new Map(copperEntries.map(e => [e.item, e.box]));
    const copperIndex = copperEntries.length > 8 ? WaffleSpatial.create(copperEntries, e => e.box, 4) : null;
    const padIndex = pads.length > 8 ? WaffleSpatial.create(pads, padBox, 4) : null;
    const padsAt = q => {
      if (!padIndex) return pads;
      const s = slack(q[0], q[1]);
      return padIndex.query([q[0] - s, q[1] - s, q[0] + s, q[1] + s]);
    };
    const seen = new Set(), out = [], todo = [];
    const visit = c => {if (!seen.has(c.id)) {seen.add(c.id); out.push(c.id); todo.push(c);}};
    // A pad seed (or a part's pin under a selected part) starts from the copper on it.
    for (const s of seeds) {
      if (copperItem(s)) visit(s);
      else if (s.kind === "pad" || s.kind === "part") {
        const mine = pads.filter(p => p.id === s.id || p.part === s.id);
        for (const p of mine) {
          const cands = copperIndex ? copperIndex.query(padBox(p)) : copperEntries;
          for (const {item: c} of cands) if (!seen.has(c.id) && atPad(c, p)) visit(c);
        }
      }
    }
    const padSeen = new Set();
    while (todo.length) {
      const a = todo.pop();
      const nearCopper = copperIndex ? copperIndex.query(boxOf.get(a)) : copperEntries;
      for (const {item: b} of nearCopper) {
        if (seen.has(b.id)) continue;
        const js = joints(a, b); if (!js.length) continue;
        // Connection: copper that only meets inside a pad belongs to another pad-to-pad connection.
        if (!o.physical && js.every(q => padsAt(q)
          .some(p => onPadLayer(a, p) && onPadLayer(b, p) && Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) <= p.r + 1e-4))) continue;
        visit(b);
      }
      if (o.physical) {
        const nearPads = padIndex ? (() => {
          const hit = new Set();
          for (const q of ends(a)) for (const p of padsAt(q)) hit.add(p);
          return hit;
        })() : pads;
        for (const p of nearPads) {
          const key = p.id || p.part + "@" + p.at.join(",");
          if (padSeen.has(key) || !atPad(a, p)) continue;
          padSeen.add(key); if (p.id && !seen.has(p.id)) {seen.add(p.id); out.push(p.id);}
          const padCopper = copperIndex ? copperIndex.query(padBox(p)) : copperEntries;
          for (const {item: b} of padCopper) if (!seen.has(b.id) && atPad(b, p)) visit(b);
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ align plan (Align… dialog)
  // h: none | left | hcenter | right | distribute | gap ; v: none | top | vcenter | bottom | distribute | gap.
  function alignPlan(doc, defs, ids, o = {}) {
    const G = globalThis.WaffleGuides; if (!G) throw Error("Alignment is not loaded.");
    const one = (mode, axis, gap) => mode === "none" || !mode ? {moves:[]} : mode === "distribute" ? G.distribute(doc, defs, ids, axis)
      : mode === "gap" ? G.distribute(doc, defs, ids, axis, {gap:Number(gap) || 0}) : G.align(doc, defs, ids, mode);
    const h = one(o.h, "x", o.hGap), v = one(o.v, "y", o.vGap), m = new Map();
    for (const x of h.moves) m.set(x.id, {...x, dy:0});
    for (const y of v.moves) {const e = m.get(y.id) || {...y, dx:0}; e.dy = y.dy; m.set(y.id, e);}
    return {moves:[...m.values()], locked:[...new Set([...h.locked || [], ...v.locked || []])], labels:h.labels || v.labels};
  }
  // Average gap between neighbours along an axis (Increase / Decrease Spacing steps it by one grid). Those between two
  // locked objects are left out: a step can't change them (distribute).
  function currentGap(doc, defs, ids, axis) {
    const G = globalThis.WaffleGuides, a = axis === "y" ? 1 : 0, found = G.selection(doc, defs, ids);
    if (found.length < 2) return null;
    found.sort(({box:p}, {box:q}) => p[a] + p[a + 2] - q[a] - q[a + 2]);
    const from = found.findIndex(x => x.locked), to = found.findLastIndex(x => x.locked), gaps = found.slice(1).map((x, k) => x.box[a] - found[k].box[a + 2]);
    const free = gaps.filter((_, k) => k < from || k >= to), counted = free.length ? free : gaps;
    return counted.reduce((s, g) => s + g, 0) / counted.length;
  }

  // ------------------------------------------------------------------ rooms, corner modes, layer cycle
  // Rooms belong to WaffleRooms (rooms.js): contents and roomFor, loaded before these run.
  function roomParts(doc, defs, room) {
    return (globalThis.WaffleRooms?.contents?.(doc, room) || []).map(p => p.id);
  }
  function roomAt(doc, defs, ids, point) {
    return globalThis.WaffleRooms?.roomFor?.(doc, point ? {point} : {selection:ids}) || null;
  }
  const CORNERS = [null, "90", "45"], CORNER_NAMES = {null:"Any angle", 90:"90° (horizontal or vertical)", 45:"45°"};
  function constrain(mode, o, p) {
    const dx = p[0] - o[0], dy = p[1] - o[1];
    if (mode === "90") return Math.abs(dx) >= Math.abs(dy) ? [p[0], o[1]] : [o[0], p[1]];
    if (mode === "45") {
      const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), len = dx * Math.cos(ang) + dy * Math.sin(ang);
      return [o[0] + len * Math.cos(ang), o[1] + len * Math.sin(ang)];
    }
    return p;
  }
  // + / −: shown copper layers first (stack order), then shown non-copper layers.
  function layerCycle(copper, others, current, step) {
    const all = [...copper, ...others];
    if (!all.length) return null;
    const k = all.indexOf(current);
    return all[k < 0 ? 0 : (k + step + all.length) % all.length];
  }

  // ------------------------------------------------------------------ editor wiring
  let host = null, linePick = null;
  const info = t => host.info(t);
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + w + (n === 1 ? "" : "s");
  const raw = p => host.pointer?.() || p;
  const tolerance = () => 4 / (host.view?.()?.scale?.() || 1);

  async function selectTouching() {
    const d = host.doc(); if (d.kind === "panel") return;
    const a = await host.pickPoint("Select touching line: click the start of the line. Escape cancels.", {reads:true}); if (!a) return;
    linePick = a;
    let b;
    try {b = await host.pickPoint("Click the end of the line: everything it touches is selected.", {reads:true, moved:() => host.redraw()});}
    finally {linePick = null; host.redraw();}
    if (!b) return;
    const hits = new Set(touching(host.doc(), host.defs(), a, b, {tol:tolerance()})), ids = host.picked(host.doc().items.filter(i => hits.has(i.id)));
    host.select(ids); info(plural(ids.length, "object") + " touching the line selected.");
  }
  async function selectConnection(physical) {
    if (host.only2D?.()) return;
    const d = host.doc(), what = physical ? "Select physical connection" : "Select connection";
    if (d.kind !== "pcb") {info(what + " works on a board layout.[ On a sheet, {select-net} selects a net.]"); return;}
    const usable = i => copperItem(i) || i.kind === "pad" || i.kind === "part";
    let seeds = host.selection().filter(id => usable(d.items.find(i => i.id === id) || {}));
    if (!seeds.length) {
      const p = await host.pickPoint(what + ": click a track, via or pad. Escape cancels.", {reads:true}); if (!p) return;
      const hit = host.hitAt(raw(p));
      if (!hit || !usable(hit)) {info("Click a track, via or pad."); return;}
      seeds = [hit.id];
    }
    const ok = new Set(host.selectableItems().map(i => i.id)), ids = connection(host.doc(), host.defs(), seeds, {physical}).filter(id => ok.has(id));
    if (!ids.length) {info("No routed copper there."); return;}
    host.select(ids);
    info(plural(ids.length, "copper object") + " selected in the " + (physical ? "physical connection" : "connection") + ".");
  }

  // Align… : one dialog for both axes, applied as one undo step. Each axis is a section of radio rows; Space equally by
  // carries its spacing field, in the document unit, and typing in it chooses that row.
  let alignPrefs = {h:"none", v:"none", hGap:null, vGap:null, grid:false};
  async function alignDialog() {
    const current = WaffleProjectSession.capture(host, {document:true, object:false});
    const L = globalThis.WaffleLazy; if (!globalThis.WaffleGuides && L) await L.need("WaffleGuides");
    if (!current()) return;
    const d = host.doc(), ids = host.selection();
    const K = await L.need("WaffleUIKit"), U = A().units, unit = host.units();
    if (!current()) return;
    const distribute = {value:"distribute", label:"Distribute equally", detail:"Keeps the first and last in place."};
    const group = (title, name, options, gapKey) => {
      const radios = K.radioGroup([["none", "No change"], ...options, distribute, ["gap", "Space equally by"]], {value:alignPrefs[name], label:title});
      const gap = K.field({value:U.value(alignPrefs[gapKey] ?? d.grid, unit), unit, label:title + " spacing"}), input = gap.querySelector("input");
      input.inputMode = "decimal";
      input.oninput = () => {radios.querySelector('input[value="gap"]').checked = true;};
      radios.lastElementChild.append(gap);
      const section = K.section(title, {}, radios);
      return Object.assign(section, {gap:input, pick:() => radios.querySelector("input:checked")?.value || "none"});
    };
    const hf = group("Horizontal", "h", [["left", "Left"], ["hcenter", "Centre"], ["right", "Right"]], "hGap");
    const vf = group("Vertical", "v", [["top", "Top"], ["vcenter", "Centre"], ["bottom", "Bottom"]], "vGap");
    const grid = K.checkbox("Move to grid", {checked:alignPrefs.grid});
    // Each axis in its own cell, so the two sections start on one line.
    const el = globalThis.WaffleNavCommon.el, axes = el("div", null, "align-cols"), cell = section => { const c = el("div"); c.append(section); return c; };
    axes.append(cell(hf), cell(vf));
    const dlg = globalThis.WaffleShell.dialog({title:"Align objects", labelWidth:120, body:[axes, grid, el("p", plural(ids.length, "object") + " selected.")],
      actions:[{label:"Cancel", role:"dismiss"}, {label:"Align", role:"primary", run:() => {
        if (!current()) return;
        const o = {h:hf.pick(), v:vf.pick(), hGap:U.parse(hf.gap.value, unit), vGap:U.parse(vf.gap.value, unit), grid:grid.firstElementChild.checked};
        if ((o.h === "gap" && !Number.isFinite(o.hGap)) || (o.v === "gap" && !Number.isFinite(o.vGap))) {dlg.update({status:K.statusLine("Enter a spacing such as 1mm or 50mil.", {tone:"danger"})}); return false;}
        alignPrefs = {...o, hGap:Number.isFinite(o.hGap) ? o.hGap : alignPrefs.hGap, vGap:Number.isFinite(o.vGap) ? o.vGap : alignPrefs.vGap};
        applyAlign(o); return true;
      }}]});
    return dlg;
  }
  function applyPlan(plan, label, grid) {
    const d = host.doc(), defs = host.defs(), G = globalThis.WaffleGuides, {free, plan:{moves}, stuck} = G.unlockedPlan(plan, host.selection(), host.unlocked);
    if (!free) return 0;
    if (!moves.length && !grid) {if (stuck) info(stuck); else info("Nothing to move."); return 0;}
    const query = b => host.view().query(d, defs, b), result = G.applyPlan(d, defs, {...plan, moves}, null, {query, trial:true});
    if (moves.length && !result.moves.length) {info(G.outcome(d, result) + free.blame); return 0;}
    let n = result.moves.length, offGrid = "";
    // The plan reports the objects it moved and the wires that followed them.
    const touched = new Set();
    if (host.edit(() => {
      result.apply(touched);
      if (grid) {
        const g = G.applyPlan(d, defs, G.alignToGrid(d, defs, free.items.map(i => i.id)), touched, {query});
        offGrid = g.why; n = new Set([...result.moves, ...g.moves].map(m => m.id)).size;
      }
    }, undefined, () => [{doc:d, items:[...touched]}]) === false) return 0;
    info((label ? label + ": " : "") + G.outcome(d, result, n).replace(/\.$/, "") + free.kept + (offGrid ? ", not all to the grid: " + offGrid : "") + ".");
    return n;
  }
  function applyAlign(o) {
    // The dialog names the sides as the screen shows them.
    const on = {};
    for (const [axis, how, gap] of [["x", o.h, o.hGap], ["y", o.v, o.vGap]]) {
      const [to, as] = globalThis.WaffleGuides.onBoard(axis, how, host.boardStep);
      Object.assign(on, to === "x" ? {h:as, hGap:gap} : {v:as, vGap:gap});
    }
    const plan = alignPlan(host.doc(), host.defs(), host.selection(), on);
    applyPlan(plan, "Align", o.grid);
  }
  async function spacing(axis, sign) {
    const current = WaffleProjectSession.capture(host, {document:true, revision:true});
    const L = globalThis.WaffleLazy; if (!globalThis.WaffleGuides && L) await L.need("WaffleGuides");
    if (!current()) return;
    const d = host.doc(), ids = host.selection(), [to] = globalThis.WaffleGuides.onBoard(axis, "", host.boardStep);
    const gap = currentGap(d, host.defs(), ids, to); if (gap == null) return;
    const next = Math.max(0, gap + sign * d.grid);
    applyPlan(alignPlan(d, host.defs(), ids, to === "x" ? {h:"gap", hGap:next} : {v:"gap", vGap:next}), (sign > 0 ? "Increase " : "Decrease ") + (axis === "x" ? "horizontal" : "vertical") + " spacing");
  }

  // U A M: the autorouter dialog with the room's components chosen.
  async function autorouteRoom() {
    const d = host.doc();
    if (!(d.rooms || []).length) {info("This board has no rooms. Place one with Design › Rooms › Place rectangular room, or use Auto route › Component…."); return;}
    const current = WaffleProjectSession.capture(host, {document:true, revision:true}), focusMoved = host.watchFocus();
    const L = globalThis.WaffleLazy; if (!globalThis.WaffleRooms && L) await L.need("WaffleRooms").catch(() => {});
    if (!current()) return;
    let room = roomAt(d, host.defs(), host.selection(), null);
    if (!room) {const p = await host.pickPoint("Auto route room: click inside a room. Escape cancels.", {focusMoved}); if (!p || !current()) return; room = roomAt(d, host.defs(), [], raw(p));}
    if (!room) {info("Click inside a room."); return;}
    const parts = roomParts(d, host.defs(), room);
    if (!parts.length) {info("Room " + (room.name || "") + " has no components."); return;}
    host.select(parts);
    host.act("autoroute-component");
    info("Auto route room " + (room.name || "") + ": " + plural(parts.length, "component") + " chosen. Press Route component to start.");
  }

  // + / −: copper and non-copper layers. A route steps through the layers its rules allow.
  function shownOthers() {
    if (typeof document !== "undefined") {
      const dom = [...document.querySelectorAll("#layer-tabs .layer-tab:not(.copper)[aria-pressed=true]")].map(b => b.dataset.layer).filter(l => l && l !== "Multi");
      if (dom.length) return dom;
    }
    return (globalThis.WafflePCBLayerBar?.otherLayers?.(host) || []).filter(l => l && l !== "Multi");
  }
  function stepLayer(action) {
    const d = host.doc(); if (d.kind !== "pcb") return;
    if (host.liveRoute()) {host.executeKey("route-" + action); return;}
    const hidden = host.hiddenLayers(), name = l => WaffleLayers.name(l);
    const copper = host.copperLayers().filter(l => !hidden.has(l)), others = shownOthers().filter(l => !hidden.has(l));
    const cur = host.activeLayer();
    const next = layerCycle(copper, others, cur, action === "layer-prev" ? -1 : 1);
    if (!next) {info("Show a layer first."); return;}
    if (next === cur) {info("Only one layer is shown: " + name(next)); return;}
    const tool = host.tool?.();
    host.setLayer(next);
    // A tool change (Route becomes Place Line on a non-signal layer) has its own prompt: keep it.
    if (host.tool?.() === tool) info("Current layer: " + name(next));
  }

  // Shift+Space and Tab while moving (M S, M D or a held drag).
  function cornerMode() {
    const g = host.drag?.();
    if (!g || g.kind !== "move") {info("Start moving objects first[ ({drag-object})], then change the corner mode."); return;}
    if (g.segment) {info("Wire segments keep their own corners."); return;}
    g.corner = CORNERS[(CORNERS.indexOf(g.corner ?? null) + 1) % CORNERS.length];
    info("Move corner mode: " + CORNER_NAMES[g.corner] + ".[ {move-corner-mode} cycles.]");
  }
  function moveProperties() {
    const g = host.drag?.();
    if (!g || g.kind !== "move") {info(/^(?:place|paste|move-object)$/.test(host.tool()) ? "Place it first, then edit its properties." : "This tool has no properties."); return;}
    globalThis.WaffleWorkbench?.revealPanel?.("properties");
    host.select(host.selection(), g.item?.id);
    // (Properties follows a selection in the frame: brought up to date now, to take the focus.)
    host.flushChrome?.();
    const field = [...document.querySelectorAll("#inspector input:not([type=hidden]):not([type=checkbox]):not([disabled]):not([readonly]),#inspector select:not([disabled])")]
      .find(n => !n.closest(".pcb-edit-filter-section"));
    field?.focus(); field?.select?.();
    info("Properties of " + (g.item?.ref || g.item?.kind || "the object") + ". Move back over the canvas to keep moving; click places, Escape cancels.");
  }

  // Live line for Select Touching Line.
  function overlay() {
    return (ctx, o) => {
      const p = host.pointer?.(); if (!linePick || !p) return;
      const css = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() : "";
      ctx.save(); ctx.strokeStyle = css || "#3794ff"; ctx.lineWidth = 1.5 / (o.scale || 1); ctx.setLineDash([6 / (o.scale || 1), 4 / (o.scale || 1)]);
      ctx.beginPath(); ctx.moveTo(linePick[0], linePick[1]); ctx.lineTo(p[0], p[1]); ctx.stroke(); ctx.restore();
    };
  }

  function attach(h) {
    host = h;
    host.addRenderer((d, inf) => linePick && inf?.active ? {overlay:overlay()} : null);
    host.registerAction("select-touching", selectTouching);
    host.registerAction("select-connection", () => selectConnection(false));
    host.registerAction("select-physical", () => selectConnection(true));
    host.registerAction("align-dialog", alignDialog);
    host.registerAction("spacing-h-more", () => spacing("x", 1));
    host.registerAction("spacing-h-less", () => spacing("x", -1));
    host.registerAction("spacing-v-more", () => spacing("y", 1));
    host.registerAction("spacing-v-less", () => spacing("y", -1));
    host.registerAction("autoroute-room", autorouteRoom);
    // Replaces the copper-only stepping in altium-keys.js (this module loads after it).
    host.registerAction("layer-next", () => stepLayer("layer-next"));
    host.registerAction("layer-prev", () => stepLayer("layer-prev"));
    host.registerAction("move-corner-mode", cornerMode);
    host.registerAction("move-properties", moveProperties);
  }
  globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({touching, connection, alignPlan, currentGap, roomParts, roomAt, constrain, layerCycle, CORNERS, attach});
})();
