"use strict";
// Rooms: board regions that hold a group of components, usually one channel of a
// multichannel design (multichannel.js creates one per channel on Update Board).
//
// Stored on the board document, outside doc.items so the item model is unchanged:
//   doc.rooms = [{id, name, points:[[x,y],...] (>= 3, a rectangle has 4), channel?, sheet?,
//                 members?:[part id], locked?:true, color?:"#rrggbb"}]
//   channel  the hierarchy instance id of the channel (WaffleHierarchy.instances); a
//            board part belongs to the room when part.channel === room.channel
//   sheet    the schematic document the channel instantiates; rooms of one sheet are the
//            channels that Copy Room Formats can copy between
//   members  explicit part ids, for rooms that are not channels
//
// Moving a room moves its parts and its copper (roomCopper). The Room Definition
// check reports a part that is not wholly inside its room (WaffleRules.drc calls drc()).
// Model functions are DOM-free; install(host) wires the canvas overlay and actions.
globalThis.WaffleRooms = (() => {
  const A = () => globalThis.Waffle;
  const EPS = 1e-6;
  const finite = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
  const point = p => Array.isArray(p) && p.length === 2 && p.every(finite);
  const str = s => typeof s === "string";
  const COPPER = new Set(["track", "via", "polygon"]);

  // ------------------------------------------------------------------ model
  function validate(rooms, invalid = () => {throw Error("This file is not a supported Waffle project.");}) {
    if (!Array.isArray(rooms) || rooms.length > 4096) invalid();
    const ids = new Set();
    for (const r of rooms) {
      if (!r || typeof r !== "object" || !str(r.id) || !r.id || ids.has(r.id) || !str(r.name) || r.name.length > 200) invalid();
      ids.add(r.id);
      if (!Array.isArray(r.points) || r.points.length < 3 || r.points.length > 4096 || !r.points.every(point)) invalid();
      if (r.channel != null && !str(r.channel) || r.sheet != null && !str(r.sheet) || r.channelGroup != null && !str(r.channelGroup)) invalid();
      if (r.members != null && (!Array.isArray(r.members) || !r.members.every(str))) invalid();
      if (r.locked != null && typeof r.locked !== "boolean") invalid();
      if (r.componentClass != null && !(str(r.componentClass) && r.componentClass.length <= 200)) invalid();
      if (r.color != null && !(str(r.color) && /^#[0-9a-f]{6}$/i.test(r.color))) invalid();
    }
    return rooms;
  }
  const list = doc => Array.isArray(doc?.rooms) ? doc.rooms : [];
  // What a room command changes, for the undo journal: the board's rooms.
  const roomsHint = doc => [{doc, items:[], fields:["rooms"]}];
  const rectPoints = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  function bbox(points) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of points) {if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;}
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }
  // The room origin is its bounding box's top-left corner (minimum x and y, Y down):
  // Copy Room Formats keeps every object at the same offset from it.
  function origin(room) {const b = bbox(room.points); return [b[0], b[1]];}
  function onSegment(p, a, b) {return A().nearSegment(p, a, b) <= EPS;}
  // Even-odd point in polygon; points on the outline count as inside.
  function inside(room, p) {
    const pts = room.points || room;
    let hit = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[i], b = pts[j];
      if (onSegment(p, a, b)) return true;
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) hit = !hit;
    }
    return hit;
  }
  const make = ({id, name, points, channel, channelGroup, sheet, members, componentClass, color}) => {
    const r = {id:id || A().id(), name:String(name || "Room"), points:points.map(p => [p[0], p[1]])};
    if (channel) r.channel = channel; if (channelGroup) r.channelGroup = channelGroup; if (sheet) r.sheet = sheet; if (members) r.members = [...members]; if (componentClass) r.componentClass = componentClass; if (color) r.color = color;
    return r;
  };
  // The channel a board part belongs to: part.channel, else the deepest room channel that
  // its channel link (schematicLink@instanceId, as ECO creates them) falls in.
  function channelOf(doc, part) {
    if (part.channel) return part.channel;
    const at = typeof part.link === "string" ? part.link.indexOf("@") : -1;
    if (at < 0) return "";
    const inst = part.link.slice(at + 1);
    let best = "";
    for (const r of list(doc)) if (r.channel && r.channel.length > best.length && (inst === r.channel || inst.startsWith(r.channel + "/"))) best = r.channel;
    return best;
  }
  // room.componentClass: the parts of a component class (component-classes.js; room classes left out).
  const projectOf = doc => globalThis.WaffleSignals?.projectOf?.(doc) ?? globalThis.WaffleNavHost?.project?.();
  function classMembers(doc, room) {
    if (!room.componentClass) return null;
    return globalThis.WaffleComponentClasses?.map(doc, projectOf(doc), {rooms:false}).get(room.componentClass);
  }
  // A part's room: its channel's, before any room that lists it or its class (a sheet's room from before
  // the sheet became channels can still list it).
  function roomOf(doc, part) {
    const ch = channelOf(doc, part), rooms = list(doc);
    return (ch && rooms.find(r => r.channel === ch)) || rooms.find(r => r.members?.includes(part.id) || classMembers(doc, r)?.has(part.ref)) || null;
  }
  function members(doc, room, refs = classMembers(doc, room)) {
    const is = memberTest(room, refs);
    return doc.items.filter(i => i.kind === "part" && is(i, room.channel ? channelOf(doc, i) : ""));
  }
  // Whether a part (with its channel, channelOf) is a member of a bound room.
  function memberTest(room, refs) {
    const ids = room.members ? new Set(room.members) : null;
    return (part, channel) => !!(room.channel && channel === room.channel) || !!ids?.has(part.id) || !!refs?.has(part.ref);
  }
  // A room's binding: a channel, listed members or a component class. An unbound room holds what lies in it.
  const bound = room => !!(room.channel || room.members?.length || room.componentClass);
  // The parts a room tool acts on (Arrange Within Room, Auto Route / Un-Route Room): the members of a
  // bound room, else the parts whose origin lies inside it. members() stays the binding (DRC, autoplace).
  function contents(doc, room) {return bound(room) ? members(doc, room) : partsInside(doc, room.points);}
  // The room a selection or a click means: the room a selected part belongs to, else the room whose shape
  // holds a selected object's origin, else the room under the point.
  function roomFor(doc, {selection = [], point = null} = {}) {
    const sel = new Set(selection), chosen = doc.items.filter(i => sel.has(i.id));
    for (const i of chosen) if (i.kind === "part") {const r = roomOf(doc, i); if (r) return r;}
    for (const i of chosen) {const at = Number.isFinite(i.x) ? [i.x, i.y] : i.points?.[0]; const r = at && roomAt(doc, at); if (r) return r;}
    return point ? roomAt(doc, point) : null;
  }
  // ECO "Create a room per sheet" (eco.js): rooms around the footprints it just added. The
  // footprints of a multichannel sheet are packed into one block per channel, each with its
  // own room; an inline channel (channelGroup) gets one room bound to its channel; any others
  // get one room named after the sheet.
  function ecoRoom(board, {name, sheet, channel, channelGroup, bounds, components = [], project} = {}) {
    const M = globalThis.WaffleMultichannel;
    const made = M && project && !channelGroup ? M.ecoRooms(project, board, components, bounds, {name, sheet}) : null;
    if (made) return made;
    const ids = new Set(components), parts = board.items.filter(i => i.kind === "part" && ids.has(i.id));
    const defs = new Map((project?.library || []).map(d => [d.id, d]));
    const points = Array.isArray(bounds) && bounds.length === 4 && bounds.every(finite) ? rectPoints(...bounds) : around(parts, defs, 1);
    if (!points) return [];
    const room = make({name:uniqueName(board, name || "Room"), points, sheet, ...(channelGroup ? {channel, channelGroup} : {members:[...ids]})});
    (board.rooms ||= []).push(room);
    return [room];
  }
  function uniqueName(doc, name) {
    const used = new Set(list(doc).map(r => r.name));
    let n = name, k = 2; while (used.has(n)) n = name + "_" + k++;
    return n;
  }
  // A room outline: at least three finite vertices that do not cross (pcb-draw.js outlineProblem when loaded).
  function shapeProblem(points) {
    if (!Array.isArray(points) || points.length < 3 || points.length > 4096 || !points.every(point)) return "A room needs at least three vertices.";
    return globalThis.WafflePCBDraw?.outlineProblem?.(points) || null;
  }
  const cleanShape = points => (globalThis.WafflePCBDraw?.cleanPoints?.(points) || points).map(p => [p[0], p[1]]);
  // An outline's corners: the clean shape without vertices on a straight run or repeating a neighbour
  // (a closing vertex), so two outlines drawn differently compare alike (Copy Room Formats' turn detection).
  function corners(points) {
    const pts = cleanShape(points);
    for (let again = true; again;) {
      again = false;
      for (let i = 0; i < pts.length && pts.length > 3; i++) {
        const n = pts.length;
        if (onSegment(pts[i], pts[(i + n - 1) % n], pts[(i + 1) % n])) {pts.splice(i--, 1); again = true;}
      }
    }
    return pts;
  }
  // Parts whose origin lies inside an outline.
  const partsInside = (doc, points) => doc.items.filter(i => i.kind === "part" && inside(points, [i.x, i.y]));
  // Hand-drawn rooms (Place Rectangular / Polygonal Room, MCP room add). Bindings: members (part ids),
  // componentClass and/or channel (membership is their union). With none, the parts whose origin lies inside
  // become members; members:[] (or no part inside) makes an empty room. An unknown class or channel is refused
  // when component-classes.js / multichannel.js can tell; a channel room takes its sheet as channel sync
  // gives it, so Copy Room Formats sees it. Call inside the editor's edit() for undo.
  function add(doc, {points, name, members, componentClass, channel, color, project = projectOf(doc)} = {}) {
    const bad = shapeProblem(points); if (bad) throw Error(bad);
    const CC = globalThis.WaffleComponentClasses, M = globalThis.WaffleMultichannel;
    let classes = null; if (componentClass && CC?.names) try {classes = CC.names(doc, project, {rooms:false});} catch {/* cannot tell */}
    if (classes && !classes.includes(componentClass)) throw Error("This board has no component class " + componentClass + ".");
    let chans = null; if (channel && project && M?.channels) try {chans = M.channels(project);} catch {/* no hierarchy */}
    // An inline channel (channels.js) binds by its channel and group, as ECO's channel rooms do.
    const inline = channel ? M?.inlineChannels?.(project).find(e => e.channel.id === channel) : null;
    const ch = chans?.find(c => c.id === channel);
    if (chans && !ch && !inline) throw Error("The project has no channel " + channel + ".");
    if (members == null && !componentClass && !channel) members = partsInside(doc, points).map(p => p.id);
    const room = make({name:uniqueName(doc, String(name || "Room").slice(0, 200)), points:cleanShape(points), members:members?.length ? members : null, componentClass, channel,
      channelGroup:inline?.group.id, sheet:ch?.sheet ?? inline?.doc.id, color});
    (doc.rooms ||= []).push(room);
    return room;
  }
  // A new outline for a room (vertex editing, MCP room set_points). Throws on an outline that crosses itself.
  function setPoints(doc, room, points) {
    const bad = shapeProblem(points); if (bad) throw Error(bad);
    room.points = cleanShape(points);
    return room;
  }
  // Delete rooms by id (their components and copper stay); the board drops doc.rooms with its last room.
  function remove(doc, ids) {
    // A new list, not a splice: the undo history may share the old array with the step before.
    const want = new Set(ids), gone = list(doc).filter(r => want.has(r.id)), kept = list(doc).filter(r => !want.has(r.id));
    if (!gone.length) return gone;
    if (kept.length) doc.rooms = kept; else delete doc.rooms;
    return gone;
  }
  // Footprint extent of a part (pads and outline shapes) in board coordinates.
  function partPoints(part, def) {
    const pts = A().itemPoints(part, def, "pcb");
    return pts.length ? pts : [[part.x, part.y]];
  }
  function itemPoints(item) {
    if (item.points) return item.points;
    const r = (item.diameter || item.w || 0) / 2;
    return r ? [[item.x - r, item.y - r], [item.x + r, item.y + r], [item.x - r, item.y + r], [item.x + r, item.y - r]] : [[item.x, item.y]];
  }
  const within = (room, pts) => pts.every(p => inside(room, p));
  // Where copper is for a room: a track's vertices, a via's centre, a pour's outline. It is inside when all of
  // them are; a track with some inside and some outside crosses the outline.
  const spots = i => i.kind === "via" ? [[i.x, i.y]] : i.points || [];
  const meets = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
  // Every room's parts (contents), each part's channel read once.
  function memberMap(doc, rooms) {
    const tests = rooms.map(r => bound(r) ? memberTest(r, classMembers(doc, r)) : null), out = new Map(rooms.map(r => [r, []]));
    for (const i of doc.items) {
      if (i.kind !== "part") continue;
      const ch = channelOf(doc, i);
      rooms.forEach((r, k) => {if (tests[k] ? tests[k](i, ch) : inside(r, [i.x, i.y])) out.get(r).push(i);});
    }
    return out;
  }
  // Every room's copper, for moving rooms and Copy Room Formats: Map room -> {owned, foreign, leaving, crossing}.
  // Of the copper inside a room, foreign is on another room's net (on its members' pads and none of this room's).
  // With defs, copper of a shared net (on pads of this room's members and of others') or of a net on no member's
  // pad is leaving when its island (WaffleConnectivity.islands: routed copper and pads; a pour is refilled, so it
  // joins nothing) does not lie wholly inside the room. The rest is owned. crossing: tracks over the outline. Nets and islands are built once.
  function roomCopper(doc, {defs, project} = {}) {
    const rooms = list(doc), parts = memberMap(doc, rooms), boxes = new Map(rooms.map(r => [r, bbox(r.points)]));
    const nets = new Map(), count = new Map();
    for (const r of rooms) {
      const own = new Set(); for (const p of parts.get(r)) for (const n of Object.values(p.pinNets || {})) if (n) own.add(n);
      nets.set(r, own); for (const n of own) count.set(n, (count.get(n) || 0) + 1);
    }
    const out = new Map(rooms.map(r => [r, {owned:[], foreign:[], leaving:[], crossing:[]}])), test = [];
    for (const i of doc.items) {
      const pts = COPPER.has(i.kind) ? spots(i) : [], b = pts.length && A().bounds(pts);
      if (b) for (const r of rooms) {
        if (!meets(b, boxes.get(r))) continue;
        if (!within(r, pts)) {if (i.kind === "track" && pts.some(p => inside(r, p))) out.get(r).crossing.push(i); continue;}
        const here = !!i.net && nets.get(r).has(i.net), there = !!i.net && (count.get(i.net) || 0) > (here ? 1 : 0);
        if (there && !here) out.get(r).foreign.push(i);
        else if (defs && i.net && there === here && i.kind !== "polygon") test.push([i, r]);
        else out.get(r).owned.push(i);
      }
    }
    const home = test.length ? islandRooms(doc, defs, project, rooms, boxes, new Set(test.map(([i]) => i.id))) : null;
    for (const [i, r] of test) out.get(r)[home.get(i.id)?.has(r) ? "owned" : "leaving"].push(i);
    return out;
  }
  // The rooms that the island of each wanted track or via lies wholly in (a pad by its centre).
  function islandRooms(doc, defs, project, rooms, boxes, wanted) {
    const C = globalThis.WaffleConnectivity;
    if (!C?.islands) throw Error("Telling a room's copper from copper joined outside it needs the connectivity module (connectivity.js).");
    const byId = new Map(doc.items.map(i => [i.id, i])), out = new Map();
    for (const group of C.islands(doc, defs, {project, pours:false})) {
      if (!group.some(e => wanted.has(e.id))) continue;
      let fits = rooms;
      for (const e of group) {
        const item = byId.get(e.id), pts = item?.kind === "track" || item?.kind === "via" ? spots(item) : e.anchors.map(a => a.at), b = A().bounds(pts);
        fits = b ? fits.filter(r => meets(b, boxes.get(r)) && within(r, pts)) : fits;
        if (!fits.length) break;
      }
      const set = new Set(fits);
      for (const e of group) if (wanted.has(e.id)) out.set(e.id, set);
    }
    return out;
  }
  // A rectangle around parts (and optional extra points), grown by margin and snapped
  // outward to 0.01 mm so rooms have tidy coordinates.
  function around(parts, defs, margin = 1, extra = []) {
    const pts = [...extra];
    for (const p of parts) pts.push(...partPoints(p, defs.get(p.def)));
    const b = bbox(pts); if (!b) return null;
    const lo = v => Math.floor((v - margin) * 100) / 100, hi = v => Math.ceil((v + margin) * 100) / 100;
    return rectPoints(lo(b[0]), lo(b[1]), hi(b[2]), hi(b[3]));
  }
  function fitPlan(doc, defs, margin = 1, ids = null) {
    const out = [];
    for (const r of list(doc)) {
      if (ids && !ids.includes(r.id) || r.locked) continue;
      const parts = members(doc, r); if (!parts.length) continue;
      const pts = around(parts, defs, margin); if (pts) out.push({id:r.id, points:pts});
    }
    return out;
  }
  function applyFit(doc, plan) {
    const byId = new Map(list(doc).map(r => [r.id, r]));
    for (const f of plan) {const r = byId.get(f.id); if (r) r.points = f.points;}
    return plan.length;
  }

  // ------------------------------------------------------------------ move
  // Moving a room moves its parts (unless locked) and the copper inside it but another channel's (roomCopper).
  function movePlan(doc, room, dx, dy, {skipLocked = true} = {}) {
    const parts = members(doc, room), skipped = [];
    const moved = parts.filter(p => {if (skipLocked && p.locked === true) {skipped.push(p.ref); return false;} return true;});
    const copper = roomCopper(doc).get(room).owned.filter(i => !(skipLocked && i.locked === true));
    return {room:room.id, dx, dy, parts:moved.map(p => p.id), copper:copper.map(i => i.id), skipped};
  }
  function applyMove(doc, plan, defs) {
    const room = list(doc).find(r => r.id === plan.room); if (!room) return 0;
    const {dx, dy} = plan, ids = new Set([...plan.parts, ...plan.copper]);
    room.points = room.points.map(([x, y]) => [x + dx, y + dy]);
    let polygons = [];
    for (const i of doc.items) if (ids.has(i.id)) {A().moveItem(i, dx, dy); if (i.kind === "polygon") polygons.push(i.id);}
    if (polygons.length) repour(doc, defs, polygons);
    return ids.size;
  }
  // Moved or copied pours are refilled when the pour engine is loaded; otherwise their old
  // copper regions are dropped so nothing stale is plotted (Repour All refills them).
  function repour(doc, defs, ids) {
    const P = globalThis.WafflePolygonPour;
    if (P?.apply && defs) {try {P.apply(doc, defs, {only:ids}); return true;} catch {}}
    const pours = doc.pcbDrawing?.pours;
    if (Array.isArray(pours)) {
      const s = new Set(ids), kept = pours.filter(r => !s.has(r.polygon));
      if (kept.length) doc.pcbDrawing.pours = kept; else {delete doc.pcbDrawing.pours; delete doc.pcbDrawing.pourSignatures; delete doc.sourcePourSignature;}
    }
    return false;
  }

  // ------------------------------------------------------------------ check
  // Room Definition: every member part must lie wholly inside its room.
  function check(doc, defs) {
    const out = [];
    for (const room of list(doc)) for (const p of members(doc, room)) {
      const pts = partPoints(p, defs.get(p.def));
      if (within(room, pts)) continue;
      const outside = pts.find(q => !inside(room, q)) || [p.x, p.y];
      out.push({id:p.id, room:room.id, title:"Component " + p.ref + " is outside room " + room.name, detail:"Room " + room.name, at:[p.x, p.y], point:outside});
    }
    return out;
  }
  function ensureRuleType() {
    const T = globalThis.WaffleRules?.types;
    if (T && !T.roomDefinition) T.roomDefinition = {category:"Placement", title:"Room Definition", altium:"RoomDefinition",
      help:"Components assigned to a room (a channel of a multichannel design) must lie inside it.", fields:[]};
  }
  // Hook for WaffleRules.drc: flags room violations under a pseudo rule and returns its
  // summary row (or null when the board has no rooms).
  function drc(doc, defs, flag, tallies) {
    if (!list(doc).length) return null;
    ensureRuleType();
    const rule = {id:"room-definition", type:"roomDefinition", name:"RoomDefinition", label:"Room Definition"};
    for (const v of check(doc, defs)) flag(rule, v);
    return {id:rule.id, name:rule.name, type:rule.type, priority:1, count:tallies.get(rule.id)?.count || 0, description:"Components stay inside their rooms"};
  }

  // ------------------------------------------------------------------ editor
  let H = null, shown = true, drag = null;
  const isPcb = () => H?.doc?.()?.kind === "pcb";
  function roomAt(doc, p) {
    // Smallest room under the point wins, so nested rooms stay reachable.
    let best = null, area = Infinity;
    for (const r of list(doc)) if (inside(r, p)) {const b = bbox(r.points), a = (b[2] - b[0]) * (b[3] - b[1]); if (a < area) {area = a; best = r;}}
    return best;
  }
  const PALETTE = ["#b07cff", "#4fb3ff", "#4cd08a", "#ffb347", "#ff6f91", "#3dd6d0", "#d4d44f", "#ff8f5a"];
  const colorOf = (r, k) => r.color || PALETTE[k % PALETTE.length];
  function tabRect(info, r) {
    const b = bbox(r.points), [x, y] = info.worldToScreen([b[0], b[1]]);
    return [x, y - 16, Math.min(220, 14 + (r.locked ? LOCK_W : 0) + r.name.length * 6.6), 16];
  }
  // A small vector padlock (10 px wide) for locked rooms, drawn in the tab's ink.
  const LOCK_W = 11;
  function lock(ctx, x, cy) {
    ctx.save(); ctx.lineWidth = 1.4; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(x + 2.5, cy - 1); ctx.lineTo(x + 2.5, cy - 2.5); ctx.arc(x + 5, cy - 2.5, 2.5, Math.PI, 0); ctx.lineTo(x + 7.5, cy - 1); ctx.stroke();
    ctx.fillRect(x + 1, cy - 1, 8, 5.5);
    ctx.restore();
  }
  function paint(ctx, info) {
    const doc = H.doc(); if (!doc || doc.kind !== "pcb") return;
    const px = 1 / info.scale, rooms = list(doc), sel = new Set(H.selection());
    ctx.save(); ctx.lineJoin = "round";
    rooms.forEach((r, k) => {
      const offset = drag && drag.room === r.id ? drag.delta : [0, 0], pts = r.points.map(p => [p[0] + offset[0], p[1] + offset[1]]);
      const c = colorOf(r, k), active = drag?.room === r.id || members(doc, r).some(p => sel.has(p.id));
      ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath();
      ctx.globalAlpha = active ? .16 : .07; ctx.fillStyle = c; ctx.fill();
      ctx.globalAlpha = .9; ctx.strokeStyle = c; ctx.lineWidth = (active ? 2 : 1.2) * px;
      if (r.locked) ctx.setLineDash([6 * px, 3 * px]);
      ctx.stroke(); ctx.setLineDash([]);
      if (drag && drag.room === r.id) {
        ctx.globalAlpha = .55; ctx.strokeStyle = c; ctx.lineWidth = px;
        for (const p of members(doc, r)) {
          const b = bbox(partPoints(p, H.defs().get(p.def))); if (!b) continue;
          ctx.strokeRect(b[0] + offset[0], b[1] + offset[1], b[2] - b[0], b[3] - b[1]);
        }
      }
    });
    // Name tabs in screen space, above each room's top-left corner.
    ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.globalAlpha = 1;
    ctx.font = "600 11px ui-sans-serif, system-ui, sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "left";
    rooms.forEach((r, k) => {
      const shifted = drag && drag.room === r.id ? {...r, points:r.points.map(p => [p[0] + drag.delta[0], p[1] + drag.delta[1]])} : r;
      const [x, y, w, h] = tabRect(info, shifted); if (x > info.width || y > info.height || x + w < 0 || y + h < 0) return;
      ctx.fillStyle = colorOf(r, k); ctx.globalAlpha = .85; ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 1; ctx.fillStyle = ctx.strokeStyle = "#111";
      const lx = r.locked ? LOCK_W : 0;
      if (r.locked) lock(ctx, x + 6, y + h / 2);
      ctx.fillText(r.name, x + 6 + lx, y + h / 2 + .5, w - 10 - lx);
    });
    ctx.restore();
  }
  function render(d, info) {
    if (!info?.active || d.kind !== "pcb" || !shown || !list(d).length) return null;
    return {overlay:paint};
  }
  function worldOf(e) {const c = H.canvas(), b = c.getBoundingClientRect(); return H.view().screenToWorld([e.clientX - b.left, e.clientY - b.top]);}
  function tabAt(e) {
    const doc = H.doc(), c = H.canvas(), b = c.getBoundingClientRect(), x = e.clientX - b.left, y = e.clientY - b.top;
    const view = H.view(), info = {worldToScreen:p => view.worldToScreen(p)};
    for (const r of list(doc).slice().reverse()) {const [tx, ty, w, h] = tabRect(info, r); if (x >= tx && x <= tx + w && y >= ty && y <= ty + h) return r;}
    return null;
  }
  const swallow = e => {e.preventDefault(); e.stopImmediatePropagation();};
  // A drag on a room's name tab (Select tool) moves the room.
  function onDown(e) {
    if (!H || e.button !== 0 || e.target !== H.canvas?.() || !isPcb() || drag) return;
    const room = shown && H.tool?.() === "select" ? tabAt(e) : null;
    if (!room) return;
    if (room.locked) {swallow(e); H.info("Room " + room.name + " is locked."); return;}
    swallow(e);
    const at = H.snapAt ? H.snapAt(worldOf(e)) : worldOf(e);
    drag = {room:room.id, start:at, delta:[0, 0], moved:false};
    try {H.canvas().setPointerCapture(e.pointerId);} catch {}
    H.info("Moving room " + room.name + ". Release to place, Esc cancels.");
    H.redraw();
  }
  function onMove(e) {
    if (!drag || drag.follow && H.tool?.() !== "pick-point") return;
    const p = H.snapAt ? H.snapAt(worldOf(e)) : worldOf(e);
    drag.delta = [p[0] - drag.start[0], p[1] - drag.start[1]];
    drag.moved = Math.hypot(...drag.delta) > EPS;
    if (!drag.follow) swallow(e);
    H.redraw();
  }
  function onUp(e) {
    if (!drag || drag.follow) return;
    swallow(e);
    const d = drag; drag = null;
    finishMove(d);
  }
  function finishMove(d) {
    const doc = H.doc(), room = list(doc).find(r => r.id === d.room);
    if (!room || !d.moved) {H.info("Room not moved."); H.redraw(); return;}
    const plan = movePlan(doc, room, d.delta[0], d.delta[1]);
    // The room, the objects that move with it and the pours refilled after them.
    H.edit(() => applyMove(doc, plan, H.defs()), undefined, [{doc, items:[...plan.parts, ...plan.copper], fields:["rooms", "pcbDrawing", "sourcePourSignature"]}]);
    H.info("Moved room " + room.name + " with " + plan.parts.length + " component" + (plan.parts.length === 1 ? "" : "s") + " and " + plan.copper.length + " copper object" + (plan.copper.length === 1 ? "" : "s") +
      (plan.skipped.length ? " · locked, left in place: " + plan.skipped.join(", ") : "") + ".");
  }
  // Esc cancels a tab drag; picks (pickRoom, Move Room's destination) are the editor's pickPoint, which
  // Esc, a tool change, another command and a document switch all cancel.
  function onKey(e) {
    if (e.key !== "Escape" || !drag || drag.follow) return;
    drag = null; swallow(e); H.info("Room move cancelled."); H.redraw();
  }
  // One room pick for the room commands: the editor's pickPoint, then the room under the pointer.
  async function pickRoom(doc, what) {
    shown = true; globalThis.WaffleNavCommon?.setChecked?.("rooms-show", true); H.redraw();
    const p = await H.pickPoint(what + ": click inside a room. Escape cancels.");
    if (!p || H.doc() !== doc) return null;
    const room = roomFor(doc, {point:H.pointer?.() || p});
    if (!room) H.info("No room there.");
    return room;
  }
  // Move Room: pick a room, it follows the pointer, a second click places it (as in Altium).
  async function moveRoom(doc) {
    const room = await pickRoom(doc, "Move Room"); if (!room) return;
    if (room.locked) {H.info("Room " + room.name + " is locked."); return;}
    const start = H.pointer?.() || bbox(room.points).slice(0, 2);
    drag = {room:room.id, start:H.snapAt ? H.snapAt(start) : start, delta:[0, 0], moved:false, follow:true};
    const to = await H.pickPoint("Moving room " + room.name + ": click to place it; its components and copper move with it. Escape cancels.");
    const d = drag; drag = null;
    if (!to || !d || H.doc() !== doc) {H.info("Room move cancelled."); H.redraw(); return;}
    d.delta = [to[0] - d.start[0], to[1] - d.start[1]]; d.moved = Math.hypot(...d.delta) > EPS;
    finishMove(d);
  }
  function needBoard() {
    if (isPcb()) return true;
    const p = H.project(), b = globalThis.Waffle?.preferredDocument?.(p, "pcb", H.currentId?.()) || p.documents.find(d => d.kind === "pcb");
    if (!b) {H.info("Open a board layout first."); return false;}
    H.selectDocument(b.id); return isPcb();
  }
  function command(a) {
    if (!needBoard()) return;
    const doc = H.doc(), rooms = list(doc);
    if (a === "rooms-show") {shown = !shown; globalThis.WaffleNavCommon?.setChecked?.("rooms-show", shown); H.info(shown ? "Rooms shown." : "Rooms hidden."); H.redraw(); return;}
    if (!rooms.length) {H.info("This board has no rooms. Place one with Design › Rooms › Place rectangular room, or use Design › Update board from channels for channel rooms."); return;}
    if (a === "room-move") return moveRoom(doc);
    if (a === "rooms-fit") {
      const sel = new Set(H.selection()), picked = rooms.filter(r => members(doc, r).some(p => sel.has(p.id))).map(r => r.id);
      const plan = fitPlan(doc, H.defs(), globalThis.WaffleMultichannel?.settings?.(H.project()).margin ?? 1, picked.length ? picked : null);
      if (!plan.length) {H.info("No unlocked room has components to fit."); return;}
      H.edit(() => applyFit(doc, plan), undefined, roomsHint(doc)); H.info("Fitted " + plan.length + " room" + (plan.length === 1 ? "" : "s") + " to their components."); return;
    }
    if (a === "rooms-lock") {
      const sel = new Set(H.selection()), picked = rooms.filter(r => members(doc, r).some(p => sel.has(p.id)));
      const target = picked.length ? picked : rooms, lock = !target.every(r => r.locked), all = picked.length || rooms.length < 2 ? "" : "all ";
      H.edit(() => {for (const r of target) {if (lock) r.locked = true; else delete r.locked;}}, undefined, roomsHint(doc));
      H.info((lock ? "Locked " : "Unlocked ") + all + target.length + " room" + (target.length === 1 ? "" : "s") + "."); return;
    }
    if (a === "room-delete") return deleteCommand(doc);
  }
  // Delete Room: the rooms of the selected objects (roomFor each), else the room clicked next.
  async function deleteCommand(doc) {
    const picked = [...new Set(H.selection().map(id => roomFor(doc, {selection:[id]})).filter(Boolean))];
    if (picked.length) {deleteRooms(picked); return;}
    const room = await pickRoom(doc, "Delete Room");
    if (room) deleteRooms([room]);
  }
  // Delete Room: the rooms go, their components and copper stay. One undo step; locked rooms are kept.
  function deleteRooms(target) {
    const doc = H.doc(), kept = target.filter(r => r.locked), ids = target.filter(r => !r.locked).map(r => r.id);
    if (!ids.length) {H.info((kept.length === 1 ? "Room " + kept[0].name + " is" : "These rooms are") + " locked: unlock with Design › Rooms › Lock / unlock rooms first."); return;}
    let gone = [];
    H.edit(() => {gone = remove(doc, ids);}, undefined, roomsHint(doc));
    if (!gone.length) return;
    H.info("Deleted room" + (gone.length === 1 ? " " + gone[0].name : "s " + gone.map(r => r.name).join(", ")) + (kept.length ? " · locked, kept: " + kept.map(r => r.name).join(", ") : "") +
      (gone.some(r => r.channel) ? " · Update board from channels adds channel rooms back" : "") + ".");
    H.redraw();
  }
  const ACTIONS = ["room-move", "rooms-fit", "rooms-lock", "rooms-show", "room-delete"];
  let installed = false;
  function install(host) {
    H = host;
    for (const a of ACTIONS) host.registerAction(a, () => command(a));
    if (installed) return;
    installed = true;
    host.addRenderer(render);
    host.on("document", () => {drag = null;});
    const NC = globalThis.WaffleNavCommon;
    if (NC?.menuItem) {
      NC.menuItem("design", "room-move", "Rooms: Move room", {scope:"pcb"});
      NC.menuItem("design", "rooms-fit", "Rooms: Fit rooms to components", {after:"room-move", scope:"pcb"});
      NC.menuItem("design", "rooms-lock", "Rooms: Lock / unlock rooms", {after:"rooms-fit", scope:"pcb"});
      NC.menuItem("design", "rooms-show", "Rooms: Show rooms", {after:"rooms-lock", scope:"pcb", checkable:true});
      NC.menuItem("design", "room-delete", "Rooms: Delete room", {after:"rooms-show", scope:"pcb"});
      NC.setChecked?.("rooms-show", shown);
    }
    const K = globalThis.WaffleKeymap;
    if (K?.registerCommand) for (const [id, title, key] of [["room-move", "Move room", "D M M"], ["rooms-fit", "Fit rooms to components", "D M F"],
      ["rooms-lock", "Lock or unlock rooms", null], ["rooms-show", "Show rooms", null], ["room-delete", "Delete room", null]])
      try {K.registerCommand({id:"rooms:" + id, title, category:"Design", when:"pcb", action:id, defaultKeys:key ? [key] : []});} catch {}
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onDown, true);
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("keydown", onKey, true);
    }
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once:true});

  return {validate, list, make, rectPoints, bbox, origin, inside, channelOf, roomOf, members, contents, roomFor, ecoRoom, uniqueName, shapeProblem, corners, partsInside, add, setPoints, remove, partPoints, itemPoints, within, roomCopper, around,
    fitPlan, applyFit, movePlan, applyMove, repour, check, drc, roomAt, install, ensureRuleType};
})();
