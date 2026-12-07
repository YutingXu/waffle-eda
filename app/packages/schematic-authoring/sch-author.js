"use strict";
// Design authoring operations shared by the editor, scripts and the MCP tools (mcp/headless.js).
// No DOM access. Every operation edits the project in place (call it inside the editor's edit()
// for one undo step) and returns plain JSON with the stable IDs it created or changed.
//
//   placePart(p,{sheet,def,x,y,rotation,designator,value,unit,parameters})  -> {id,ref,unit,def,link,pins:[{number,name,at}]}
//   addWire(p,{sheet,points} | {sheet,from,to,via},allowJoin)   from/to: {designator,pin} or {x,y}.
//     A wire joins every connection point on its segments (model.js), so a route that would pass
//     through another pin, wire end, label or port is refused unless allowJoin; from/to tries both elbows.
//   addNetLabel(p,{sheet,text,x,y | at:{designator,pin},rotation,netClass,diffPair})
//   addPowerPort(p,{sheet,net,style,x,y | at})
//   setBoardOutline(p,{board,rect:[x0,y0,x1,y1] | points:[[x,y],...],corners:[{style,size,at|contour|vertex}]})
//   moveComponent(p,{board,component,x,y,rotation,dx,dy})
//   deleteItems(p,{document,ids,designators,where,allDocuments})   designators need a document or allDocuments;
//                                                 where (a design query, query.js targets) needs a document
// Positions are millimetres. Schematic positions snap to the sheet grid unless snap is false.
globalThis.WaffleSchAuthor = (() => {
  const A = Waffle;
  const fail = m => { throw Error(m); };
  const up = s => String(s ?? "").trim().toUpperCase();
  const num = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e6;
  const round = v => Math.round(v * 1e4) / 1e4 + 0;

  function documentOf(p, ref, kind) {
    const docs = p.documents.filter(d => d.kind === kind);
    if (ref == null || ref === "") return docs[0] || fail("The project has no " + (kind === "pcb" ? "board layout." : "schematic sheet."));
    return docs.find(d => d.id === ref) || docs.find(d => up(d.name) === up(ref)) ||
      fail("No " + (kind === "pcb" ? "board" : "schematic sheet") + " is called " + ref + ". " + (kind === "pcb" ? "Boards" : "Sheets") + ": " + docs.map(d => d.name).join(", ") + ".");
  }
  // A library definition by ID or name; otherwise a built-in starter part (WaffleParts), copied
  // into the project library on first use; otherwise the shared library sources (WaffleLibrary).
  function resolveDef(p, ref) {
    if (ref == null || ref === "") fail("Name the component (library ID or name).");
    const key = up(ref);
    let d = p.library.find(x => x.id === ref) || p.library.find(x => up(x.name) === key);
    if (d) return d;
    const builtin = (globalThis.WaffleParts?.catalogue || []).find(x => x.id === ref || up(x.name) === key);
    const found = builtin || globalThis.WaffleLibrary?.findDef?.(p, ref) || null;
    if (!found) fail("The library has no component " + ref + ". Library: " + p.library.map(x => x.name).slice(0, 40).join(", ") + (globalThis.WaffleParts ? "; built-in: " + WaffleParts.catalogue.map(x => x.id).join(", ") : "") + ".");
    d = p.library.find(x => x.id === found.id);
    if (!d) { d = A.clone(found); p.library.push(d); }
    return d;
  }
  const defsOf = p => new Map(p.library.map(d => [d.id, d]));
  const unitOf = i => A.unitOf(i) || 1;
  const snapPt = (doc, x, y, snap) => snap === false ? [x, y] : [A.snap(x, doc.grid), A.snap(y, doc.grid)];
  const angleOf = r => {
    const a = ((Math.round(Number(r || 0)) % 360) + 360) % 360;
    if (a % 90) fail("Schematic rotation must be 0, 90, 180 or 270 degrees.");
    return a;
  };
  function pinList(item, def) {
    return A.pins(item, def, "schematic").map(x => ({number: String(x.number), name: x.name || "", at: [round(x.at[0]), round(x.at[1])]}));
  }

  // ------------------------------------------------------------------ schematic
  function placePart(p, a) {
    const doc = documentOf(p, a.sheet, "schematic"), def = resolveDef(p, a.def);
    const primary = def.mirrorOf ? p.library.find(d => d.id === def.mirrorOf) || def : def;
    const obsolete = globalThis.WaffleLibraryStore?.isPlaceable ? !WaffleLibraryStore.isPlaceable(primary) : String(primary?.state || "").trim().toLowerCase() === "obsolete";
    if (obsolete) fail(globalThis.WaffleLibraryStore?.obsoleteMessage ? WaffleLibraryStore.obsoleteMessage(primary) : (primary.name || primary.id) + " is marked obsolete and cannot be placed. Replace it with another component or change its lifecycle state.");
    if (!def.symbol) fail(def.name + " has no schematic symbol.");
    if (!num(a.x) || !num(a.y)) fail("Give the position as x and y in mm.");
    const parts = p.documents.flatMap(d => d.kind === "schematic" ? d.items.filter(i => i.kind === "part") : []);
    const gates = A.unitCount(def) || 1;
    let ref = a.designator != null ? String(a.designator).trim() : "", unit = a.unit ?? null;
    if (ref && /\s/.test(ref)) fail("A designator cannot contain spaces.");
    // "U1B" for a multi-gate part is gate B of U1, as the sheet shows it (Waffle.gateLabel).
    const parsed = A.parseGateRef(ref, gates);
    if (parsed.explicit) {
      if (parsed.outOfRange) fail(def.name + " has " + gates + " gates; " + ref + " names gate " + parsed.letter + ".");
      if (unit != null && unit !== parsed.unit) fail(ref + " names gate " + parsed.unit + ", but unit is " + unit + ".");
      ref = parsed.ref; unit = parsed.unit;
    }
    let package_ = null;
    if (ref && !ref.includes("?")) {
      const same = parts.filter(i => up(i.ref) === up(ref));
      if (same.length) {
        if (gates < 2 || same.some(i => i.def !== def.id)) fail("Designator " + ref + " is already in use.");
        const used = new Set(same.map(unitOf));
        if (unit == null) { for (let u = 1; u <= gates; u++) if (!used.has(u)) { unit = u; break; } }
        if (unit == null) fail("Every gate of " + ref + " is already placed.");
        if (used.has(unit)) fail("Gate " + unit + " of " + ref + " is already placed.");
        package_ = same[0];
      }
    } else {
      const prefix = A.designatorPrefix(ref, def);
      const fit = gates > 1 && unit != null ? A.packageTracker(p).findFit({def: def.id, unit, autoUnit: false}, {
        preferSheet: doc.id,
        match: pkg => pkg.sheets.has(doc.id) && A.designatorPrefix(pkg.ref, def).toUpperCase() === prefix.toUpperCase()
      }) : null;
      if (fit) { ref = fit.pkg.ref; unit = fit.unit; package_ = fit.pkg.part; }
      else ref = A.nextRef(p, prefix);
    }
    if (unit != null && (!Number.isInteger(unit) || unit < 1 || unit > gates)) fail(def.name + " has " + gates + " gate" + (gates === 1 ? "" : "s") + ".");
    if (gates > 1 && unit == null) unit = 1;
    const at = snapPt(doc, a.x, a.y, a.snap);
    const item = A.instantiate(p, def, at, angleOf(a.rotation));
    item.ref = ref;
    if (a.mirror) item.mirror = true;
    if (a.value != null) item.value = String(a.value);
    if (package_) { item.link = package_.link || item.link; item.value = a.value != null ? String(a.value) : package_.value; }
    if (typeof a.link === "string" && a.link.trim()) item.link = a.link.trim();
    if (a.refAt != null) {
      if (!Array.isArray(a.refAt) || a.refAt.length !== 2 || !num(a.refAt[0]) || !num(a.refAt[1])) fail("ref_at must be [dx, dy] in mm.");
      item.refAt = [Number(a.refAt[0]), Number(a.refAt[1])];
    }
    if (a.valueAt != null) {
      if (!Array.isArray(a.valueAt) || a.valueAt.length !== 2 || !num(a.valueAt[0]) || !num(a.valueAt[1])) fail("value_at must be [dx, dy] in mm.");
      item.valueAt = [Number(a.valueAt[0]), Number(a.valueAt[1])];
    }
    if (unit != null && gates > 1) item.unit = unit;
    if (a.parameters && typeof a.parameters === "object") item.parameters = Object.fromEntries(Object.entries(a.parameters).map(([k, v]) => [String(k), String(v)]));
    delete item.pinNets;
    doc.items.push(item);
    const split = a.splitWire ? globalThis.WaffleWireEdit?.splitForPart?.(doc, defsOf(p), item, {force: true}) : null;
    return {id: item.id, document_id: doc.id, ref: item.ref, unit: item.unit || null, label: A.gateLabel ? A.gateLabel(item, def).ref : item.ref,
      def: def.id, def_name: def.name, value: item.value, link: item.link, mirror: !!item.mirror, at: [round(item.x), round(item.y)], rotation: item.angle, pins: pinList(item, def),
      ...(split?.changed ? {splitWire: true} : {})};
  }
  // Where a pin of a placed part is. A multi-gate part looks in the gate that owns the pin.
  function pinAt(p, doc, designator, pin) {
    const defs = defsOf(p), parts = doc.items.filter(i => i.kind === "part" && (up(i.ref) === up(designator) || i.id === designator ||
      (A.gateLabel && up(A.gateLabel(i, defs.get(i.def)).ref) === up(designator))));
    if (!parts.length) fail("No part " + designator + " is on " + doc.name + ".");
    for (const part of parts) {
      const hit = A.pins(part, defs.get(part.def), "schematic").find(x => String(x.number) === String(pin) || x.name && up(x.name) === up(pin) && String(pin) !== "");
      if (hit) return {at: hit.at.map(round), part};
    }
    fail(designator + " has no pin " + pin + ".");
  }
  function endpoint(p, doc, e, name) {
    if (!e || typeof e !== "object") fail("Give the wire's " + name + " as {designator, pin} or {x, y}.");
    if (e.designator != null) return pinAt(p, doc, e.designator, e.pin ?? fail("Name the pin of " + e.designator + ".")).at;
    if (num(e.x) && num(e.y)) return snapPt(doc, e.x, e.y, e.snap);
    fail("Give the wire's " + name + " as {designator, pin} or {x, y}.");
  }
  // A junction where a new wire forms a T with an existing wire, delegating to WaffleWireEdit.autoJunctions.
  function junctions(doc, wire) {
    if (globalThis.WaffleWireEdit?.autoJunctions) return WaffleWireEdit.autoJunctions(doc, wire, {force: true}).map(j => j.id);
    const out = [];
    for (const end of [wire.points[0], wire.points[wire.points.length - 1]]) {
      const key = A.pointKey(end);
      if (doc.items.some(i => i.kind === "junction" && A.pointKey([i.x, i.y]) === key)) continue;
      const tee = doc.items.some(w => w.kind === "wire" && w !== wire && w.points.some((q, n) => n > 0 &&
        A.nearSegment(end, w.points[n - 1], q) < 1e-4 && !A.same(end, w.points[n - 1]) && !A.same(end, q)));
      if (tee) { const j = {id: A.id(), kind: "junction", x: end[0], y: end[1]}; doc.items.push(j); out.push(j.id); }
    }
    return out;
  }
  // Every point a wire would join if one of its segments passed over it (Waffle.connectivity):
  // pins, wire vertices, junctions, net labels, power ports, ports and sheet entries.
  function connectionPoints(p, doc) {
    const defs = defsOf(p), out = [];
    for (const i of doc.items) {
      if (i.kind === "part") {
        const def = defs.get(i.def), name = A.gateLabel ? A.gateLabel(i, def).ref : i.ref;
        for (const pin of A.pins(i, def, "schematic")) out.push({at: pin.at, what: name + " pin " + pin.number});
      } else if (i.kind === "wire") i.points.forEach((q, n) => out.push({at: q, what: "a wire " + (n === 0 || n === i.points.length - 1 ? "end" : "corner"), wire: i}));
      else if (i.kind === "junction") out.push({at: [i.x, i.y], what: "a junction"});
      else if (i.kind === "netlabel") out.push({at: [i.x, i.y], what: "net label " + i.text});
      else if (globalThis.WaffleSchObjects?.KINDS.has(i.kind)) for (const q of WaffleSchObjects.hotspots(i)) out.push({at: q, what: (i.kind === "power" ? "power port " : i.kind === "port" ? "port " : i.kind + " ") + (i.text || i.name || "")});
    }
    return out;
  }
  function collisions(p, doc, pts, points = connectionPoints(p, doc)) {
    const ends = new Set([A.pointKey(pts[0]), A.pointKey(pts[pts.length - 1])]), hits = new Map();
    for (let k = 1; k < pts.length; k++) for (const c of points) {
      const key = A.pointKey(c.at);
      if (!ends.has(key) && A.nearSegment(c.at, pts[k - 1], pts[k]) < 1e-4) hits.set(key + c.what, c.what + " at " + c.at.map(round).join(", "));
    }
    // A corner of the new wire lying on an existing wire joins it too.
    for (const q of pts.slice(1, -1)) for (const w of doc.items) if (w.kind === "wire")
      for (let k = 1; k < w.points.length; k++) if (A.nearSegment(q, w.points[k - 1], w.points[k]) < 1e-4) hits.set("w" + w.id, "a wire through " + q.map(round).join(", "));
    return [...hits.values()];
  }
  function addWire(p, a) {
    const doc = documentOf(p, a.sheet, "schematic");
    let pts;
    if (Array.isArray(a.points)) {
      if (a.points.length < 2) fail("A wire needs at least two points.");
      pts = a.points.map(q => { if (!Array.isArray(q) || !num(q[0]) || !num(q[1])) fail("Wire points are [x, y] in mm."); return snapPt(doc, q[0], q[1], a.snap); });
    } else {
      const from = endpoint(p, doc, a.from, "start"), to = endpoint(p, doc, a.to, "end");
      const via = (a.via || []).map(q => { if (!Array.isArray(q) || !num(q[0]) || !num(q[1])) fail("via points are [x, y] in mm."); return snapPt(doc, q[0], q[1], a.snap); });
      // Orthogonal route through the via points; without them, either elbow (horizontal or vertical first).
      const route = flip => {
        const out = [from];
        for (const q of [...via, to]) {
          const last = out[out.length - 1];
          const leg = flip && !via.length ? [last, [last[0], q[1]], q].filter((r, i, l) => !i || !A.same(r, l[i - 1])) : A.pathBetween(last, q);
          for (const r of leg.slice(1)) out.push(r);
        }
        return out;
      };
      if (a.autoRoute && !via.length && globalThis.WaffleAutoWire?.route) {
        pts = WaffleAutoWire.route(doc, defsOf(p), from, to);
      } else {
        pts = route(false);
        if (!a.allowJoin) {
          const points = connectionPoints(p, doc), first = collisions(p, doc, dedupe(pts), points);
          if (first.length) {
            const other = route(true);
            if (!via.length && !collisions(p, doc, dedupe(other), points).length) pts = other;
            else fail("The wire would connect to " + first.slice(0, 12).join("; ") + (first.length > 12 ? " and " + (first.length - 12) + " more" : "") +
              ". Add via points to route around them, or pass allow_join to connect them.");
          }
        }
      }
    }
    pts = dedupe(pts);
    if (pts.length < 2) fail("The wire's start and end are the same point.");
    if (Array.isArray(a.points) && !a.allowJoin) {
      const hit = collisions(p, doc, pts);
      if (hit.length) fail("The wire would connect to " + hit.slice(0, 12).join("; ") + (hit.length > 12 ? " and " + (hit.length - 12) + " more" : "") + ". Pass allow_join to connect them.");
    }
    const wire = {id: A.id(), kind: "wire", points: pts};
    if (a.width != null) {
      if (!num(a.width) || a.width <= 0 || a.width > 100) fail("Wire width must be a positive number in mm.");
      wire.width = Number(a.width);
    }
    const net = typeof a.net === "string" ? a.net.trim() : "";
    if (net) wire.net = net;
    doc.items.push(wire);
    return {id: wire.id, document_id: doc.id, points: pts.map(q => q.map(round)), junctions: junctions(doc, wire), ...(wire.net ? {net: wire.net} : {}), ...(wire.width != null ? {width: wire.width} : {})};
  }
  const dedupe = pts => pts.filter((q, i) => !i || !A.same(q, pts[i - 1]));
  function placeAt(p, doc, a) {
    if (a.at) return pinAt(p, doc, a.at.designator, a.at.pin).at;
    if (num(a.x) && num(a.y)) return snapPt(doc, a.x, a.y, a.snap);
    fail("Give the position as x and y in mm, or at: {designator, pin}.");
  }
  function addNetLabel(p, a) {
    const doc = documentOf(p, a.sheet, "schematic"), text = String(a.text ?? a.net ?? "").trim();
    if (!text) fail("Name the net.");
    const at = placeAt(p, doc, a), item = {id: A.id(), kind: "netlabel", x: at[0], y: at[1], text};
    if (a.rotation) item.angle = angleOf(a.rotation);
    if (a.netClass) item.netClass = String(a.netClass);
    if (a.diffPair) item.diffPair = String(a.diffPair);
    // Signal directives (format 1.4, signals.js): live on the board.
    if (a.signal) item.signal = String(a.signal).trim();
    if (a.polarity === 1 || a.polarity === -1 || a.polarity === "+" || a.polarity === "-") item.polarity = a.polarity === 1 || a.polarity === "+" ? 1 : -1;
    if (a.tags) { const t = (Array.isArray(a.tags) ? a.tags : String(a.tags).split(",")).map(x => String(x).trim()).filter(Boolean); if (t.length) item.tags = [...new Set(t)]; }
    doc.items.push(item);
    return {id: item.id, document_id: doc.id, text, at: at.map(round)};
  }
  const POWER_STYLES = ["gnd", "signal", "earth", "bar", "arrow", "circle", "wave"];
  function addPowerPort(p, a) {
    const doc = documentOf(p, a.sheet, "schematic"), net = String(a.net ?? "").trim();
    if (!net) fail("Name the power net, e.g. GND or +3V3.");
    const style = a.style || (/^(0V|GND|VSS|AGND|DGND|PGND)/i.test(net) ? "gnd" : "bar");
    if (!POWER_STYLES.includes(style)) fail("Power port style is one of " + POWER_STYLES.join(", ") + ".");
    const at = placeAt(p, doc, a), opts = {text: net, style};
    if (a.direction != null) opts.direction = a.direction;
    const item = globalThis.WaffleSchObjects ? WaffleSchObjects.make("power", at, opts) :
      {id: A.id(), kind: "power", x: at[0], y: at[1], text: net, style, direction: a.direction ?? (["gnd", "signal", "earth"].includes(style) ? 3 : 1), showName: true};
    doc.items.push(item);
    return {id: item.id, document_id: doc.id, net, style, at: at.map(round)};
  }

  // ------------------------------------------------------------------ board
  function setBoardOutline(p, a) {
    const doc = documentOf(p, a.board, "pcb");
    const outerSpecs = (a.rect != null ? 1 : 0) + (a.points != null ? 1 : 0) + (a.contour != null ? 1 : 0);
    if (outerSpecs > 1) fail("Give at most one of rect, points or contour.");
    if (outerSpecs === 0 && a.cutouts == null && a.corners == null) fail("Give the outline as rect [x0, y0, x1, y1], points polygon, contour, cutouts or corners.");
    const rectPts = r => {
      const [x0, y0, x1, y1] = r;
      if (!Array.isArray(r) || r.length !== 4 || ![x0, y0, x1, y1].every(num) || x1 <= x0 || y1 <= y0)
        fail("rect is [x0, y0, x1, y1] in mm with x1 > x0 and y1 > y0.");
      return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    };
    const polyPts = raw => {
      if (!Array.isArray(raw) || raw.length < 3) fail("A polygon needs at least three [x, y] points.");
      const q = raw.map(pt => {
        if (!Array.isArray(pt) || pt.length !== 2 || !num(pt[0]) || !num(pt[1])) fail("Polygon points must be [x, y] numbers in mm.");
        return [Number(pt[0]), Number(pt[1])];
      });
      if (!A.validOutline(q)) fail("The outline needs at least three points enclosing an area.");
      return q;
    };
    const BS = globalThis.WaffleBoardShape;
    const activeShape = BS?.fresh ? BS.fresh(doc) : doc.boardShape;
    const existingCutouts = activeShape?.cutouts?.length || 0;
    const keep = outerSpecs === 0 && a.cutouts == null, replaced = activeShape && a.cutouts == null && !keep ? {board_shape: true, cutouts: existingCutouts} : null;
    let corners = null;
    if (a.contour == null && a.cutouts == null && a.corners == null) {
      const pts = a.rect != null ? rectPts(a.rect) : polyPts(a.points);
      if (existingCutouts && !a.replaceCutouts)
        fail("The board shape has " + existingCutouts + " cutout" + (existingCutouts === 1 ? "" : "s") + ", which a new outline removes. Pass replace_cutouts to replace them.");
      doc.outline = pts.map(q => q.map(round));
      delete doc.boardShape;
    } else {
      if (!BS?.normalize || !BS?.validate || !BS?.flatten) fail("Board shape module is not loaded.");
      const parseSeg = s => {
        if (!s || typeof s !== "object") fail("Each contour segment must be a line or arc object.");
        if (s.kind === "line") {
          if (!Array.isArray(s.a) || s.a.length !== 2 || !Array.isArray(s.b) || s.b.length !== 2 ||
              !num(s.a[0]) || !num(s.a[1]) || !num(s.b[0]) || !num(s.b[1]))
            fail("Line contour segment requires finite a: [x, y] and b: [x, y].");
          return BS.line(s.a, s.b);
        }
        if (s.kind === "arc") {
          if (!Array.isArray(s.c) || s.c.length !== 2 || !num(s.c[0]) || !num(s.c[1]) ||
              !num(s.r) || s.r <= 0 || !num(s.start) || !num(s.end) || typeof s.ccw !== "boolean")
            fail("Arc contour segment requires c: [cx, cy], r > 0, start, end, and ccw: boolean.");
          return BS.arc(s.c, s.r, s.start, s.end, s.ccw);
        }
        fail("Unknown contour segment kind " + s.kind + ". Use line or arc.");
      };
      const parseContour = (segs, label = "Contour") => {
        if (!Array.isArray(segs) || !segs.length) fail(label + " must be a non-empty array of line/arc segments.");
        const list = segs.map(parseSeg);
        for (let i = 0; i < list.length; i++) {
          const end = BS.tail(list[i]), next = BS.head(list[(i + 1) % list.length]);
          if (Math.hypot(end[0] - next[0], end[1] - next[1]) > 1e-3)
            fail(label + " segments must form a closed ring (gap at segment " + i + ").");
        }
        const flat = BS.flattenContour(list);
        if (!A.validOutline(flat)) fail(label + " must enclose a non-zero area.");
        return list;
      };
      const parseCutout = (c, idx) => {
        if (c && typeof c === "object" && !Array.isArray(c)) {
          if (Object.keys(c).length !== 1 || !Array.isArray(c.rect))
            fail("cutouts[" + idx + "]: object cutout must be {rect: [x0, y0, x1, y1]}.");
          return BS.fromPolygon(rectPts(c.rect)).contour;
        }
        if (Array.isArray(c) && c.length) {
          if (Array.isArray(c[0])) return BS.fromPolygon(polyPts(c)).contour;
          if (c[0] && typeof c[0] === "object") return parseContour(c, "cutouts[" + idx + "]");
        }
        fail("cutouts[" + idx + "]: expected a polygon [[x,y],...], {rect:[x0,y0,x1,y1]}, or segment contour.");
      };
      let contour;
      if (a.rect != null) contour = BS.fromPolygon(rectPts(a.rect)).contour;
      else if (a.points != null) contour = BS.fromPolygon(polyPts(a.points)).contour;
      else if (a.contour != null) contour = parseContour(a.contour);
      else {
        const cur = BS.fresh(doc);
        if (cur) contour = cur.contour.map(s => ({...s}));
        else if (Array.isArray(doc.outline) && doc.outline.length >= 3 && A.validOutline(doc.outline))
          contour = BS.fromPolygon(doc.outline).contour;
        else fail("The board has no outline yet. Pass rect, points or contour along with cutouts.");
      }
      if (a.cutouts == null && existingCutouts && !a.replaceCutouts && !keep)
        fail("The board shape has " + existingCutouts + " cutout" + (existingCutouts === 1 ? "" : "s") + ", which a new outline removes. Pass replace_cutouts to replace them.");
      if (a.cutouts != null && !Array.isArray(a.cutouts)) fail("cutouts must be an array.");
      const cutouts = a.cutouts != null ? a.cutouts.map(parseCutout) : keep && activeShape ? activeShape.cutouts || [] : [];
      const weldedContour = BS.weld(contour);
      const weldedCutouts = cutouts.map(c => BS.weld(c));
      const outerBounds = BS.contourBounds(weldedContour);
      for (let idx = 0; idx < weldedCutouts.length; idx++) {
        const cb = BS.contourBounds(weldedCutouts[idx]);
        if (cb[0] < outerBounds[0] - 1e-3 || cb[1] < outerBounds[1] - 1e-3 ||
            cb[2] > outerBounds[2] + 1e-3 || cb[3] > outerBounds[3] + 1e-3)
          fail("cutouts[" + idx + "] extends outside the board outline bounds.");
      }
      let shape = BS.normalize({
        version: 1,
        contour: weldedContour,
        cutouts: weldedCutouts,
        ...(keep && activeShape?.cutoutRegions ? {cutoutRegions: activeShape.cutoutRegions} : {}),
        source: "vertices"
      });
      if (a.corners != null) ({shape, corners} = roundBoardCorners(shape, a.corners));
      BS.validate(shape);
      const flat = BS.flatten(shape).outline.map(q => q.map(round));
      if (!A.validOutline(flat)) fail("The outline needs at least three points enclosing an area.");
      shape.sig = BS.signature(flat);
      doc.outline = flat;
      doc.boardShape = shape;
    }
    const b = A.bounds(doc.outline);
    return {document_id: doc.id, points: doc.outline, width: round(b[2] - b[0]), height: round(b[3] - b[1]),
      cutouts: doc.boardShape?.cutouts?.length || 0, ...(replaced ? {replaced} : {}), ...(corners ? {corners} : {})};
  }
  // Corner fillets and chamfers (WaffleBoardShapeEditing.roundCornersEach): each request {style, size} names
  // one corner by its point (at) or contour (-1 outline, else cutout index) and vertex index, a whole
  // contour, or every corner, all of the shape as given. Reports what was cut and why the rest was not.
  function roundBoardCorners(shape, list) {
    const BS = globalThis.WaffleBoardShapeEditing;
    if (!BS?.roundCornersEach) fail("Board shape editing (board-shape-editing.js) is not loaded.");
    if (!Array.isArray(list) || !list.length) fail("corners must be a non-empty list of {style, size, at | contour | vertex}.");
    const contours = s => [s.contour, ...(s.cutouts || [])];
    const cornerAt = (p, n) => {
      if (!Array.isArray(p) || p.length !== 2 || !num(p[0]) || !num(p[1])) fail("corners[" + n + "].at is [x, y] in mm.");
      for (const [ci, contour] of contours(shape).entries()) {
        const k = contour.findIndex(g => { const h = BS.head(g); return Math.hypot(h[0] - p[0], h[1] - p[1]) <= .01; });
        if (k >= 0) return {contour: ci - 1, index: k};
      }
      return fail("corners[" + n + "]: no board corner is within 0.01 mm of [" + p.join(", ") + "].");
    };
    const items = list.map((c, n) => {
      if (!c || typeof c !== "object") fail("corners[" + n + "] must be an object.");
      return {style: c.style, size: c.size, ref: c.at != null ? cornerAt(c.at, n) : c.vertex != null ? {contour: c.contour ?? -1, index: c.vertex} : c.contour != null ? {contour: c.contour} : "all"};
    });
    const r = BS.roundCornersEach(shape, items), at = x => BS.head(contours(shape)[x.contour + 1][x.index]).map(round);
    const out = {applied: r.applied.map(x => ({...x, at: at(x)})), skipped: r.skipped.map(x => ({...x.ref, at: at(x.ref), reason: x.reason})),
      ...(r.reduced.length ? {reduced: r.reduced.map(x => ({...x.ref, at: at(x.ref), size: x.size, reason: x.reason}))} : {})};
    if (!out.applied.length && out.skipped.some(x => !/sharp/i.test(x.reason))) fail("No corner was cut: " + out.skipped.find(x => !/sharp/i.test(x.reason)).reason);
    return {shape: r.shape, corners: out};
  }
  function findPart(doc, ref) {
    const list = doc.items.filter(i => i.kind === "part" && (i.id === ref || up(i.ref) === up(ref)));
    if (!list.length) fail("No component " + ref + " is on " + doc.name + ".");
    if (list.length > 1) fail("Several components on " + doc.name + " are called " + ref + ". Use the ID.");
    return list[0];
  }
  function moveComponent(p, a) {
    const doc = documentOf(p, a.board, "pcb"), part = findPart(doc, a.component ?? fail("Name the component (designator or ID)."));
    if (part.locked) fail(part.ref + " is locked.");
    const x = num(a.x) ? a.x : part.x + (num(a.dx) ? a.dx : 0), y = num(a.y) ? a.y : part.y + (num(a.dy) ? a.dy : 0);
    if (!num(x) || !num(y)) fail("Give x and y (or dx and dy) in mm.");
    part.x = round(x); part.y = round(y);
    if (a.rotation != null) { if (!num(a.rotation)) fail("rotation is in degrees."); part.angle = round(((a.rotation % 360) + 360) % 360); }
    return {id: part.id, document_id: doc.id, ref: part.ref, at: [part.x, part.y], rotation: part.angle || 0};
  }
  function deleteItems(p, a) {
    const ids = new Set(a.ids || []), removed = [], missing = [], Q = globalThis.WaffleQuery;
    let hit;
    if (a.designators?.length && a.document == null && !a.allDocuments)
      fail("Name the document whose components to delete (a designator is on the schematic and the board), or pass all_documents.");
    const docs = a.document != null ? [p.documents.find(d => d.id === a.document || up(d.name) === up(a.document)) || fail("No document " + a.document + ".")] : p.documents;
    if (a.where != null) {
      if (!Q) fail("WaffleQuery is not available in this build (packages/query/query.js).");
      hit = Q.targets(p, docs[0], a.where, {expect: a.expectCount, named: a.document != null, picked: !!(a.ids || a.designators)});
      for (const id of hit.ids) ids.add(id);
    } else if (a.expectCount != null) fail("expect_count applies to a where query.");
    for (const ref of a.designators || []) {
      const hits = docs.flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(ref)));
      if (!hits.length) missing.push(ref);
      for (const h of hits) ids.add(h.id);
    }
    const found = new Set();
    for (const d of docs) for (const i of d.items) if (ids.has(i.id)) { found.add(i.id); if (i.locked) fail((i.ref || i.kind) + " is locked. Unlock it first."); }
    for (const id of ids) if (!found.has(id)) missing.push(id);
    if (missing.length) fail("Not found: " + missing.slice(0, 20).join(", ") + ".");
    const defs = new Map((p.library || []).map(def => [def.id, def]));
    for (const d of docs) {
      const drop = new Set(ids);
      if (d.kind === "schematic" && A.implicitPinWires) {
        const parts = d.items.filter(i => i.kind === "part" && ids.has(i.id));
        if (parts.length) for (const w of A.implicitPinWires(d, defs, parts, {selected: ids})) drop.add(w.id);
      }
      const keep = [];
      for (const i of d.items) {
        if (ids.has(i.id)) removed.push({id: i.id, kind: i.kind, document_id: d.id, ...(i.ref ? {ref: i.ref} : {})});
        else if (!drop.has(i.id)) keep.push(i);
      }
      d.items = keep;
    }
    return {removed, ...(hit ? Q.resolved([hit]) : {})};
  }

  return {resolveDef, documentOf, pinAt, placePart, addWire, addNetLabel, addPowerPort, setBoardOutline, moveComponent, deleteItems, POWER_STYLES};
})();
