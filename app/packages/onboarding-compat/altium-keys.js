"use strict";
if (!globalThis.WaffleCopper && typeof require === "function") require("../../kernel/geometry/copper.js");
// Altium muscle memory that needs more than a key binding (lazy: lazy.js loads it on first use).
//
//   Net highlight mask    Ctrl/⌘+click (boards), Alt+click (sheets) or Highlight Net dims everything
//                         except the highlighted net, like the Filter panel's Mask (editor.js sets it).
//   E D                   Delete objects by clicking them, until Escape or right-click.
//   S I / S O             Select the objects inside / outside a two-click area.
//   Shift+W / Shift+V     While routing: choose a track width / via size preset near the cursor.
//   Route › Un-route      All, Net (delete-net-copper), Connection, Component, Room: one undo step each.
//
// Headless API (pure): WaffleAltiumKeys.unroute(doc, defs, scope, {ids, point}) -> {ids, locked, message}
//                      WaffleAltiumKeys.maskShapes(doc, defs, net) -> {fills, strokes} in world coordinates.
globalThis.WaffleAltiumKeys = (() => {
  const A = () => globalThis.Waffle;
  const EPS = 1e-4;
  const isCopperLayer = l => WaffleLayers.index(l) >= 0;
  // Routed copper: tracks on copper layers and vias, on a net, not keep-outs.
  const routed = i => !!i.net && !i.keepout && (i.kind === "via" || i.kind === "track" && Array.isArray(i.points) && i.points.length > 1 && isCopperLayer(i.layer));
  function distToPath(p, pts) {
    let d = Infinity;
    for (let k = 1; k < pts.length; k++) d = Math.min(d, A().nearSegment(p, pts[k - 1], pts[k]));
    if (pts.length === 1) d = Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]);
    return d;
  }
  const ends = i => i.kind === "via" ? [[i.x, i.y]] : [i.points[0], i.points[i.points.length - 1]];
  const shape = i => i.kind === "via" ? [[i.x, i.y]] : i.points;
  const reach = i => i.kind === "via" ? (i.diameter || .6) / 2 : (i.width || .2) / 2;

  const padBox = p => [p.at[0] - p.r - EPS, p.at[1] - p.r - EPS, p.at[0] + p.r + EPS, p.at[1] + p.r + EPS];
  const inPad = (q, pads) => pads.query([q[0], q[1], q[0], q[1]]).some(p => Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) <= p.r + EPS);
  // Two pieces of copper touch when an end of one lies on the other (same layer for tracks).
  // With `stops`, a touch inside a pad does not join them: a connection runs pad to pad.
  function touch(a, b, stops) {
    if (a.kind === "track" && b.kind === "track" && a.layer !== b.layer) return false;
    const test = (x, y) => {
      const tol = Math.max(reach(y), x.kind === "via" ? reach(x) : 0) + EPS;
      for (const q of ends(x)) if (distToPath(q, shape(y)) <= tol && !(stops && inPad(q, stops))) return true;
      return false;
    };
    return test(a, b) || test(b, a);
  }
  // Null for copper with no finite coordinates: the spatial grid leaves it out, and it touches nothing.
  const boxOf = i => A().bounds(shape(i));
  // Build each requested net's routed-copper and pad spatial grids in one O(N + P) pass over doc.items.
  // Copper is stored by its centreline box: a piece can only touch one whose box lies within the net's
  // widest reach (plus EPS) of its own.
  function buildNetGrids(doc, defs, nets, grids = new Map()) {
    const wanted = new Set();
    for (const net of nets) if (net && !grids.has(net)) wanted.add(net);
    if (!wanted.size) return grids;
    const copperByNet = new Map(), padsByNet = new Map(), reachByNet = new Map();
    for (const net of wanted) { copperByNet.set(net, []); padsByNet.set(net, []); reachByNet.set(net, 0); }
    for (const i of doc.items) {
      if (routed(i)) {
        if (wanted.has(i.net)) {
          copperByNet.get(i.net).push(i);
          const r = reach(i);
          if (r > reachByNet.get(i.net)) reachByNet.set(i.net, r);
        }
      } else if (i.kind === "pad") {
        if (wanted.has(i.net)) padsByNet.get(i.net).push({at:[i.x, i.y], r:Math.max(i.w || i.diameter || .5, i.h || i.diameter || .5) / 2});
      } else if (i.kind === "part") {
        for (const p of A().pins(i, defs.get(i.def), "pcb")) {
          const net = i.pinNets?.[p.number] ?? p.net;
          if (wanted.has(net)) padsByNet.get(net).push({at:p.at, r:Math.max(p.w || p.diameter || .5, p.h || p.diameter || .5) / 2, part:i.id});
        }
      }
    }
    for (const net of wanted) {
      grids.set(net, {
        copper: WaffleSpatial.create(copperByNet.get(net), boxOf),
        reach: reachByNet.get(net),
        pads: WaffleSpatial.create(padsByNet.get(net), padBox)
      });
    }
    return grids;
  }
  const around = (b, m) => [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
  // Copper connected to the seeds through tracks and vias of the same net, stopping at pads.
  function flood(doc, defs, seeds, grids = new Map()) {
    const out = new Set(), byNet = new Map();
    for (const s of seeds) {if (!byNet.has(s.net)) byNet.set(s.net, []); byNet.get(s.net).push(s);}
    buildNetGrids(doc, defs, byNet.keys(), grids);
    for (const [net, list] of byNet) {
      const g = grids.get(net);
      if (!g) { for (const a of list) out.add(a.id); continue; }
      const seen = new Set(), todo = [];
      for (const i of list) if (!seen.has(i.id)) { seen.add(i.id); todo.push(i); }
      while (todo.length) {
        const a = todo.pop(), box = boxOf(a); out.add(a.id);
        if (box) for (const b of g.copper.query(around(box, g.reach + 2 * EPS))) if (!seen.has(b.id) && touch(a, b, g.pads)) {seen.add(b.id); todo.push(b);}
      }
    }
    return out;
  }
  const onNets = nets => (nets.length === 1 ? "on net " : "on nets ") + nets.join(", ");
  // Ids of the routed copper an Un-Route scope removes. scope: all | net | connection | component | room.
  function unroute(doc, defs, scope, o = {}) {
    const ids = o.ids || [], idSet = ids.length ? new Set(ids) : null;
    const chosen = idSet ? doc.items.filter(i => idSet.has(i.id)) : [];
    let found = [], what = "";
    if (scope === "all") {found = doc.items.filter(routed); what = "on the board";}
    else if (scope === "net") {
      const nets = new Set(o.nets || chosen.map(i => i.net).filter(Boolean));
      if (!nets.size) return {ids:[], locked:0, message:"Select a track or via on a net first."};
      found = doc.items.filter(i => routed(i) && nets.has(i.net)); what = onNets([...nets]);
    } else if (scope === "connection") {
      const seeds = chosen.filter(routed);
      if (!seeds.length) return {ids:[], locked:0, message:"Click or select a track or via of the connection."};
      const set = flood(doc, defs, seeds); found = doc.items.filter(i => set.has(i.id)); what = "in the connection";
    } else if (scope === "component") {
      const parts = chosen.filter(i => i.kind === "part");
      if (!parts.length) return {ids:[], locked:0, message:"Click or select a component."};
      const partPins = [], nets = new Set();
      for (const part of parts) for (const p of A().pins(part, defs.get(part.def), "pcb")) {
        const net = part.pinNets?.[p.number] ?? p.net; if (!net) continue;
        nets.add(net); partPins.push({p, net});
      }
      const grids = buildNetGrids(doc, defs, nets), seeds = [];
      for (const {p, net} of partPins) {
        const r = Math.max(p.w || p.diameter || .5, p.h || p.diameter || .5) / 2, g = grids.get(net);
        for (const c of g.copper.query(around([p.at[0], p.at[1], p.at[0], p.at[1]], r + g.reach + 2 * EPS))) if (ends(c).some(q => Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) <= r + reach(c) + EPS)) seeds.push(c);
      }
      const set = flood(doc, defs, seeds, grids); found = doc.items.filter(i => set.has(i.id));
      what = "on " + parts.map(p => p.ref || "the component").join(", ");
    } else if (scope === "room") {
      // The room is WaffleRooms.roomFor's (rooms.js): the selection's room, else the room clicked.
      const R = globalThis.WaffleRooms;
      if (!R) return {ids:[], locked:0, message:"Rooms are unavailable in this build."};
      const room = R.roomFor(doc, o.point ? {point:o.point} : {selection:ids});
      if (!room) return {ids:[], locked:0, message:"Click inside a room, or select an object in one."};
      found = doc.items.filter(i => routed(i) && shape(i).every(p => R.inside(room, p))); what = "inside room " + (room.name || "");
    } else return {ids:[], locked:0, message:"Unknown unroute scope " + scope + "."};
    const locked = found.filter(i => i.locked).length, out = found.filter(i => !i.locked).map(i => i.id);
    const n = out.length;
    return {ids:out, locked, message:n ? "Un-routed " + n + " track and via object" + (n === 1 ? "" : "s") + " " + what + (locked ? " (" + locked + " locked kept)" : "") + ". Undo restores them."
      : "No unlocked tracks or vias " + what + "."};
  }

  // ------------------------------------------------------------------ highlight mask
  // World-space cut-outs for one net: fills (pads, vias, pours, labels, pins) and strokes by width.
  function maskShapes(doc, defs, net, graph, members) {
    const fills = [], strokes = new Map(), X = globalThis.WaffleCounterparts, C = globalThis.WaffleNavCommon;
    const stroke = (w, pts) => {const k = Math.round(w * 1e4) / 1e4; if (!strokes.has(k)) strokes.set(k, []); strokes.get(k).push(pts);};
    const rect = (b, pad = 0) => fills.push({rect:[b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]});
    const corners = (w, h, at) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => at([sx * w / 2, sy * h / 2]));
    if (doc.kind === "pcb") {
      const poured = new Set(WaffleCopper.regions(doc).map(r => r.polygon));
      for (const i of doc.items) {
        if (i.kind === "part") {
          const g = A().gate?.(A().geometries(defs.get(i.def), "pcb"), i);
          for (const p of g?.pads || []) {
            if ((i.pinNets?.[p.number] ?? p.net) !== net) continue;
            const w = p.w || p.diameter || .5, h = p.h || p.diameter || .5;
            fills.push({poly:corners(w, h, q => A().world(A().world(q, p), i))});
          }
          continue;
        }
        if (i.net !== net) continue;
        if (i.kind === "track" && i.points?.length) {if (i.fill && i.points.length > 2) fills.push({poly:i.points}); else stroke(i.width || .2, i.points);}
        else if (i.kind === "via") fills.push({circle:[i.x, i.y, (i.diameter || .6) / 2]});
        else if (i.kind === "pad") fills.push({poly:corners(i.w || i.diameter || .5, i.h || i.diameter || .5, q => A().world(q, i))});
        // A pour's outline only when it has no poured copper yet (poured regions are cut in overlay()).
        else if (i.kind === "polygon" && i.points?.length > 2 && !poured.has(i.id)) fills.push({poly:i.points});
      }
    } else {
      if (members && !members.ids.size && !members.pins.length) return {fills, strokes:[]};
      const n = members ? null : graph || X?.schematicNets?.(doc, defs, {project: host?.project?.(), revisionHost: host}) || A().connectivity(doc, defs);
      const wireMatches = members ? id => members.ids.has(id) : id => n.byWire.get(id) === net;
      if (members) for (const {pin} of members.pins) fills.push({circle:[pin.at[0], pin.at[1], 1.1]});
      let wirePoints;
      for (const i of doc.items) {
        if (i.kind === "wire" && wireMatches(i.id)) stroke(.6, i.points);
        else if (i.kind === "part" && !members) {
          for (const p of A().pins(i, defs.get(i.def), "schematic")) if (n.byPin.get(i.id + "/" + p.number) === net)
            fills.push({circle:[p.at[0], p.at[1], 1.1]});
        } else if ((members ? members.ids.has(i.id) : i.text === net) &&
          (i.kind === "netlabel" || globalThis.WaffleSchObjects?.KINDS?.has(i.kind)) && C?.itemBox) {
          const b = C.itemBox(doc, defs, i); if (b) rect(b, .6);
        }
        else if (i.kind === "junction") {
          if (!wirePoints) {
            wirePoints = new Set();
            for (const w of doc.items) if (w.kind === "wire" && wireMatches(w.id))
              for (const p of w.points) wirePoints.add(A().pointKey(p));
          }
          if (wirePoints.has(A().pointKey([i.x, i.y]))) fills.push({circle:[i.x, i.y, 1]});
        }
      }
    }
    return {fills, strokes:[...strokes]};
  }
  const cache = new WeakMap();
  function pathsFor(doc, defs, net, revision, members, transient) {
    const graph = !members && doc.kind === "schematic" && globalThis.WaffleCounterparts?.schematicNets?.(doc, defs, {project: host?.project?.(), revisionHost: host});
    const version = members || graph || revision;
    let c = cache.get(doc);
    if (!transient && c && c.net === net && c.items === doc.items && c.length === doc.items.length && c.version === version && c.defs === defs) return c.paths;
    const sh = maskShapes(doc, defs, net, graph, members), fill = new Path2D(), strokes = [];
    for (const f of sh.fills) {
      if (f.rect) fill.rect(f.rect[0], f.rect[1], f.rect[2] - f.rect[0], f.rect[3] - f.rect[1]);
      else if (f.circle) {fill.moveTo(f.circle[0] + f.circle[2], f.circle[1]); fill.arc(f.circle[0], f.circle[1], f.circle[2], 0, Math.PI * 2);}
      else if (f.poly) {fill.moveTo(f.poly[0][0], f.poly[0][1]); for (let k = 1; k < f.poly.length; k++) fill.lineTo(f.poly[k][0], f.poly[k][1]);} // filled only: fill() closes it
    }
    for (const [w, list] of sh.strokes) {
      const p = new Path2D();
      for (const pts of list) {p.moveTo(pts[0][0], pts[0][1]); for (let k = 1; k < pts.length; k++) p.lineTo(pts[k][0], pts[k][1]);}
      strokes.push([w, p]);
    }
    const paths = {fill, strokes};
    if (!transient) cache.set(doc, {net, items:doc.items, length:doc.items.length, version, defs, paths});
    return paths;
  }
  function colours(kind) {
    const PCB = globalThis.WafflePCBAppearance?.system, SCH = globalThis.WaffleSchAppearance;
    const base = String(kind === "pcb" ? PCB?.workspace || "#1e1e1e" : SCH?.workspace || "#f4f4f2");
    const m = /^#([0-9a-f]{6})$/i.exec(base), v = m ? parseInt(m[1], 16) : 0x1e1e1e;
    const light = (0.2126 * (v >> 16 & 255) + 0.7152 * (v >> 8 & 255) + 0.0722 * (v & 255)) > 140;
    return {dim:light ? "#ffffff" : "#000000", alpha:light ? .62 : .6};
  }
  let maskCanvas = null, maskKey = null;
  function overlay(host, doc) {
    return (ctx, info) => {
      const net = host.highlight();
      if (!net || !ctx.getTransform || typeof Path2D !== "function" || typeof document === "undefined") return;
      const members = host.highlightMembers?.(doc);
      const paths = pathsFor(doc, host.defs(), net, host.revision(), members, members && host.drag?.()?.before),
        cv = ctx.canvas, scale = info.scale || 1, c = colours(doc.kind);
      if (!maskCanvas) maskCanvas = document.createElement("canvas");
      if (maskCanvas.width !== cv.width || maskCanvas.height !== cv.height) {maskCanvas.width = cv.width; maskCanvas.height = cv.height; maskKey = null;}
      // Rebuilt only when the view, the canvas size, the net's shapes or its pours change.
      const t = ctx.getTransform(), pours = doc.kind === "pcb" ? WaffleCopper.regions(doc) : null;
      const key = [cv.width, cv.height, t.a, t.b, t.c, t.d, t.e, t.f, paths, pours, pours?.length, net, c.alpha, c.dim, scale, !!globalThis.WafflePourPaint];
      if (!maskKey || key.some((v, k) => v !== maskKey[k])) {
        const m = maskCanvas.getContext("2d");
        m.setTransform(1, 0, 0, 1, 0, 0); m.globalCompositeOperation = "source-over"; m.clearRect(0, 0, cv.width, cv.height);
        m.globalAlpha = c.alpha; m.fillStyle = c.dim; m.fillRect(0, 0, cv.width, cv.height);
        m.setTransform(t); m.globalAlpha = 1; m.globalCompositeOperation = "destination-out";
        m.fillStyle = "#000"; m.fill(paths.fill); m.lineCap = "round"; m.lineJoin = "round";
        if (doc.kind === "pcb" && globalThis.WafflePourPaint) for (const r of pours || []) if (r.net === net) try {WafflePourPaint.paint(m, r);} catch {}
        for (const [w, p] of paths.strokes) {m.lineWidth = w + 3 / scale; m.stroke(p);}
        m.globalCompositeOperation = "source-over";
        maskKey = key;
      }
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.drawImage(maskCanvas, 0, 0); ctx.restore();
    };
  }

  // ------------------------------------------------------------------ pick tools
  let host = null;
  const sel = () => host.selection();
  // Point picks snap to the grid; hit tests use the raw pointer.
  const raw = p => host.pointer?.() || p;
  async function deletePick() {
    let n = 0;
    for (;;) {
      const p = await host.pickPoint(n ? "Deleted " + n + ". Click the next object to delete; Escape or right-click ends." : "Delete: click the objects to delete. Escape or right-click ends.");
      if (!p) {if (n) host.info("Deleted " + n + " object" + (n === 1 ? "" : "s") + ". Undo restores them."); return n;}
      const ids = host.picked(host.pickAt(raw(p)));
      if (!ids.length) continue;
      const before = host.doc().items.length;
      host.select(ids); host.act("delete");
      n += before - host.doc().items.length;
    }
  }
  async function areaSelect(outside) {
    const a = await host.pickPoint((outside ? "Select outside area" : "Select inside area") + ": click the first corner.", {reads:true});
    if (!a) return;
    const b = await host.pickPoint("Click the opposite corner.", {from:a, reads:true});
    if (!b) return;
    const box = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
    const d = host.doc(), defs = host.defs();
    const ids = host.picked(outside ? host.selectableItems().filter(i => {
      const bb = A().bounds(A().itemPoints(i, defs.get(i.def), d.kind));
      return bb && (bb[2] < box[0] || bb[0] > box[2] || bb[3] < box[1] || bb[1] > box[3]);
    }) : host.enclosed(box));
    host.select(ids);
    host.info(ids.length + " object" + (ids.length === 1 ? "" : "s") + " selected " + (outside ? "outside" : "inside") + " the area.");
  }
  async function unrouteCommand(scope) {
    const d = host.doc(), focusMoved = host.watchFocus();
    const current = WaffleProjectSession.capture(host, {document:true, revision:true});
    if (scope === "room" && !globalThis.WaffleRooms) {await globalThis.WaffleLazy?.need?.("WaffleRooms").catch(() => {}); if (!current()) return;}
    let ids = sel(), point = null;
    const idSet = new Set(ids);
    const need = {connection:() => d.items.some(i => idSet.has(i.id) && routed(i)), component:() => d.items.some(i => idSet.has(i.id) && i.kind === "part"),
      room:() => !globalThis.WaffleRooms || WaffleRooms.roomFor(d, {selection:ids})}[scope];
    if (need && !need()) {
      const p = await host.pickPoint({connection:"Un-Route Connection: click a track or via of the connection.", component:"Un-Route Component: click a component.",
        room:"Un-Route Room: click inside the room."}[scope] + " Escape cancels.", {focusMoved});
      if (!p || !current()) return;
      if (scope === "room") point = raw(p);
      else {const hit = host.hitAt(raw(p)); ids = hit ? [hit.id] : [];}
    }
    const r = unroute(d, host.defs(), scope, {ids, point, ...(scope === "net" ? {nets:netsNow()} : {})});
    if (r.ids.length) {
      const gone = new Set(r.ids); let touched;
      host.edit(() => {({touched} = WaffleEditSelection.remove(host.project(), d, host.defs(), d.items.filter(i => gone.has(i.id))));}, undefined, () => touched);
      host.select([]);
    }
    host.info(r.message);
    return r;
  }

  // ------------------------------------------------------------------ net highlight, Select Net, layers, properties
  const X = () => globalThis.WaffleCounterparts;
  // Ctrl/⌘+click on a board (editor.js sets the pointer): highlight the net under it, or clear on empty canvas.
  function netClick() {
    const p = host.pointer(), d = host.doc(), hit = p && host.hitAt(p), net = hit ? X()?.targetAt(d, host.defs(), hit, p, {project: host.project?.(), revisionHost: host})?.net || "" : "";
    if (net) {
      host.setHighlight(net); host.info("Net " + net + " highlighted. [{query-clear} or a click|A click] on empty canvas clears it.");
    }
    else if (hit) host.info("This object is not on a net.");
    else if (host.clearHighlight()) host.info("Net highlight cleared.");
  }
  // Shift+C (and the status-bar chip): clear the Filter and the net highlight together.
  function clearAll() {
    const lit = host.clearHighlight(), Q = globalThis.WaffleQueryView, filtered = !!Q?.applied?.();
    if (filtered) Q.clear(true);
    host.info(filtered && lit ? "Filter and net highlight cleared" : filtered ? "Filter cleared" : lit ? "Net highlight cleared" : "No filter or net highlight to clear");
  }
  // The nets a net command acts on: every net selected, else the highlighted one.
  function netsNow() {
    const nets = X().netsOf(host.doc(), host.defs(), host.selection(), {project: host.project?.(), revisionHost: host}), lit = host.highlight();
    return nets.length || !lit ? nets : [lit];
  }
  function selectNet(...nets) {
    const d = host.doc(), defs = host.defs(), selectable = new Set(host.selectableItems().map(i => i.id)), ids = new Set();
    const cacheKey = !host.drag?.()?.before ? host.revision?.() : null;
    for (const row of X().netObjectsBatch(d, defs, nets, {project: host.project?.(), cacheKey, revisionHost: host}).values()) for (const id of row.ids) if (selectable.has(id)) ids.add(id);
    host.select([...ids]); host.info((nets.length === 1 ? "Net " : "Nets ") + nets.join(", ") + ": " + ids.size + " object" + (ids.size === 1 ? "" : "s") + " selected.");
  }
  // Select Net (S N, Ctrl+H on boards): the nets of the selection or highlight, else click an object on one.
  async function selectNetPick() {
    const nets = netsNow();
    if (nets.length) return selectNet(...nets);
    const p = await host.pickPoint("Select Net: click an object on the net. Escape cancels.", {reads:true}); if (!p) return;
    const at = raw(p), hit = host.hitAt(at), net = hit && X()?.targetAt(host.doc(), host.defs(), hit, at, {project: host.project?.(), revisionHost: host})?.net;
    if (!net) {host.info("That object is not on a net."); return;}
    selectNet(net);
  }
  // Move Selection (M S) leaves the attached tracks or wires where they are; Drag (M D) takes them along.
  async function stickyMove(sel) {
    const d = host.doc(), move = "Move without " + (d.kind === "pcb" ? "tracks" : "wires");
    if (d.kind === "panel") return;
    const ids = host.selection();
    const p = await host.pickPoint(sel ? move + ": click the reference point." : "Drag: click the object to drag."); if (!p) return;
    let item;
    if (sel) {const idSet = new Set(ids); host.select(ids); item = host.doc().items.find(i => idSet.has(i.id));}
    else {
      item = host.pickAt(raw(p)); const ids = host.picked(item);
      if (!ids.length) {host.info("Nothing to drag there."); return;}
      if (!host.selection().includes(item.id)) host.select(ids, item.id);
    }
    if (!item) return;
    if (host.beginStickyMove(item, p, {detach: sel}))
      host.info((sel ? move : "Drag " + (item.ref || item.kind)) + ", then click to place. Escape or right-click cancels.");
  }
  // Edit the selection in the Properties panel, or with nothing selected the object under the pointer (a double-click on a
  // board, E in the KiCad-like keys).
  function boardProperties() {
    const p = host.pointer(), ids = host.selection();
    const hit = ids.length ? host.doc().items.find(i => i.id === ids[0]) : p && !host.in3D() && host.pickAt(p);
    if (!hit) {host.info("Point at an object, or select one first."); return;}
    globalThis.WaffleWorkbench?.revealPanel?.("properties");
    if (!ids.length) host.select([hit.id], hit.id);
    // (Properties follows a selection in the frame: brought up to date now, to take the focus.)
    host.flushChrome?.();
    const field = [...document.querySelectorAll("#inspector input:not([type=hidden]):not([type=checkbox]):not([disabled]):not([readonly]),#inspector select:not([disabled]),#inspector textarea:not([disabled])")]
      .find(n => !n.closest(".pcb-edit-filter-section"));
    if (!host.focusMoved()) {field?.focus(); field?.select?.();}
    host.info("Properties: " + (ids.length > 1 ? ids.length + " objects" : hit.ref || hit.kind) + ". Enter applies, Escape returns to the canvas.");
  }
  // * steps through the signal layers (planes skipped); + and − are altium-tools.js stepLayer.
  function nextSignalLayer() {
    const d = host.doc(); if (d.kind !== "pcb") return;
    if (host.liveRoute()) {host.executeKey("route-layer-next"); return;}
    const hidden = host.hiddenLayers(), name = l => WaffleLayers.name(l);
    let ls = host.copperLayers().filter(l => !hidden.has(l));
    const planes = new Set((globalThis.WaffleStackup?.stored?.(d)?.layers || []).filter(l => l.type === "Plane").map(l => l.key));
    const sig = ls.filter(l => !planes.has(l)); if (sig.length) ls = sig;
    if (!ls.length) {host.info("Show a copper layer first."); return;}
    const cur = host.activeLayer(), next = ls[(ls.indexOf(cur) + 1) % ls.length];
    if (next === cur) {host.info("Only one layer is shown: " + name(next)); return;}
    host.setLayer(next);
    host.info("Current layer: " + name(next));
  }
  // Status-bar chip naming the highlighted net (click clears it); synced on every render.
  let chipNet = null;
  function syncChip(force = false) {
    const net = host.highlight();
    if ((!force && net === chipNet) || typeof document === "undefined") return;
    chipNet = net; let chip = document.getElementById("net-highlight");
    if (!net) {if (chip) chip.hidden = true; return;}
    if (!chip) {
      const st = document.getElementById("status"); if (!st) return;
      chip = document.createElement("button"); chip.type = "button"; chip.id = "net-highlight"; chip.className = "status-units status-net"; chip.dataset.action = "query-clear"; st.before(chip);
    }
    const label = "Highlighted net " + net + ". Click to clear it.";
    chip.hidden = false; chip.textContent = "Net " + net; chip.setAttribute("aria-label", label);
    globalThis.WaffleNavCommon.shortcutTitle(chip, label, globalThis.WaffleKeymap?.hintKey("query-clear", host.doc().kind));
  }

  globalThis.WaffleKeymap?.onChange(() => {if (host?.highlight?.()) syncChip(true);});

  // ------------------------------------------------------------------ Shift+W / Shift+V preset choosers
  let menu = null;
  function closeMenu(refocus = true) {if (!menu) return; const m = menu; menu = null; m.remove(); if (refocus) host?.canvas()?.focus();}
  function chooser(kind) {
    const R = host.routeTool?.();
    if (!R) {host.info("Start a route to choose its track width or via size."); return;}
    const ps = R.presets();
    if (!ps) {host.info("This routing mode has no presets."); return;}
    const U = A().units, unit = host.units(), f = v => U.format(v, unit);
    const st = R.state(), list = kind === "width" ? ps.widths || [] : ps.vias || [];
    if (!list.length) {host.info("No " + (kind === "width" ? "track width" : "via") + " presets for this net."); return;}
    closeMenu(false);
    const C = globalThis.WaffleNavCommon, el = C.el;
    menu = el("div", null, "nav-menu"); globalThis.WaffleWorkbench?.wholePixels(menu); menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", kind === "width" ? "Track width" : "Via size");
    const head = el("div", kind === "width" ? "Track width" : "Via size", "nav-menu-head"); head.setAttribute("role", "presentation"); menu.append(head);
    const items = [];
    list.slice(0, 9).forEach((v, n) => {
      const current = kind === "width" ? Math.abs(v - (st.width ?? -1)) < 1e-9 : st.via && Math.abs(v.diameter - st.via.diameter) < 1e-9 && Math.abs(v.drill - st.via.drill) < 1e-9;
      const label = kind === "width" ? f(v) : f(v.diameter) + " / " + f(v.drill) + " drill";
      const b = el("button", null, "nav-menu-item"); b.type = "button"; b.setAttribute("role", "menuitemradio"); b.setAttribute("aria-checked", String(!!current));
      b.append(el("span", label), WaffleShortcut.render(String(n + 1), {variant:"inline"}));
      b.onclick = () => {closeMenu(); if (kind === "width") R.setWidth(v); else {R.setVia(v); host.info("Via " + label);}};
      menu.append(b); items.push(b);
    });
    menu.addEventListener("keydown", e => {
      const at = items.indexOf(document.activeElement), k = e.key;
      e.stopPropagation();
      if (k === "Escape" || k === "Tab") {e.preventDefault(); closeMenu(); return;}
      if (/^[1-9]$/.test(k) && items[+k - 1]) {e.preventDefault(); items[+k - 1].click(); return;}
      const step = {ArrowDown:1, ArrowUp:-1}[k];
      if (step) {e.preventDefault(); items[(at + step + items.length) % items.length]?.focus();}
    });
    menu.addEventListener("focusout", e => {if (menu && !menu.contains(e.relatedTarget)) closeMenu(false);});
    menu.addEventListener("mousedown", e => e.preventDefault());
    document.body.append(menu);
    const c = host.canvas(), rc = c.getBoundingClientRect(), pt = host.pointer?.(), s = pt ? host.view().worldToScreen(pt) : [rc.width / 2, rc.height / 2];
    const placing = menu;
    globalThis.WaffleLayer.placed(placing, () => {
      const r = placing.getBoundingClientRect();
      placing.style.left = Math.max(4, Math.min(rc.left + s[0] + 12, innerWidth - r.width - 4)) + "px";
      placing.style.top = Math.max(4 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0), Math.min(rc.top + s[1] + 12, innerHeight - r.height - 4)) + "px"; // below the title bar
    });
    (items.find(b => b.getAttribute("aria-checked") === "true") || items[0]).focus();
    return menu;
  }

  function attach(h) {
    host = h;
    host.addRenderer((d, info) => {if (info?.active) syncChip(); return host.highlight() && d && d.kind !== "panel" ? {overlay:overlay(host, d)} : null;});
    host.on?.("highlight", () => {syncChip(); if (!host.highlight() && maskCanvas) {maskKey = null; maskCanvas.width = maskCanvas.height = 1;}});
    host.registerAction("net-click", netClick);
    host.registerAction("highlight-filter-clear", clearAll);
    host.registerAction("select-net-pick", selectNetPick);
    for (const a of ["move-selection", "sch-move-detach"]) host.registerAction(a, () => stickyMove(true));
    host.registerAction("drag-object", () => stickyMove(false));
    host.registerAction("board-properties", boardProperties);
    host.registerAction("layer-signal-next", nextSignalLayer);
    host.registerAction("delete-pick", deletePick);
    host.registerAction("select-inside", () => areaSelect(false));
    host.registerAction("select-outside", () => areaSelect(true));
    host.registerAction("delete-net-copper", () => unrouteCommand("net"));
    host.registerAction("unroute-all", () => unrouteCommand("all"));
    host.registerAction("unroute-connection", () => unrouteCommand("connection"));
    host.registerAction("unroute-component", () => unrouteCommand("component"));
    host.registerAction("unroute-room", () => unrouteCommand("room"));
    host.registerAction("route-width-pick", () => chooser("width"));
    host.registerAction("route-via-pick", () => chooser("via"));
    if (typeof document !== "undefined") document.addEventListener("pointerdown", e => {if (menu && !menu.contains(e.target)) closeMenu(false);}, true);
    syncChip(); host.redraw?.();
  }
  globalThis.WaffleNavCommon?.ready(attach);

  return Object.freeze({unroute, maskShapes, flood, chooser, selectNet, attach});
})();
