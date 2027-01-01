"use strict";
// Design authoring operations shared by the editor, scripts and MCP tools (no DOM access).
// Every operation edits the project in place and returns plain JSON with stable IDs.
globalThis.WaffleSchAuthor = (() => {
  const A = Waffle;
  const fail = m => { throw Error(m); };
  const up = s => String(s ?? "").trim().toUpperCase();
  const num = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e6;
  const round = v => Math.round(v * 1e4) / 1e4 + 0;
  const isPt = q => Array.isArray(q) && q.length === 2 && num(q[0]) && num(q[1]);
  const pt2 = (q, msg) => isPt(q) ? [Number(q[0]), Number(q[1])] : fail(msg);
  const defsOf = p => new Map((p.library || []).map(d => [d.id, d]));
  const unitOf = i => A.unitOf(i) || 1;
  // snap: false keeps raw mm, true forces doc.grid, unset follows the sheet (snapStep, 0 when snap is off).
  const snapPt = (doc, x, y, snap) => { const g = snap === false ? 0 : snap === true ? doc.grid : A.snapStep(doc); return [A.snap(x, g), A.snap(y, g)]; };
  const dedupe = pts => pts.filter((q, i) => !i || !A.same(q, pts[i - 1]));
  const angleOf = r => {
    const a = ((Math.round(Number(r || 0)) % 360) + 360) % 360;
    return a % 90 ? fail("Schematic rotation must be 0, 90, 180 or 270 degrees.") : a;
  };
  const pinList = (item, def) => A.pins(item, def, "schematic").map(x => ({number: String(x.number), name: x.name || "", at: x.at.map(round)}));

  function documentOf(p, ref, kind) {
    const docs = p.documents.filter(d => d.kind === kind), pcb = kind === "pcb";
    if (ref == null || ref === "") return docs[0] || fail("The project has no " + (pcb ? "board layout." : "schematic sheet."));
    return A.findDocument(p, ref, kind) ||
      fail("No " + (pcb ? "board" : "schematic sheet") + " is called " + ref + ". " + (pcb ? "Boards" : "Sheets") + ": " + docs.map(d => d.name).join(", ") + ".");
  }
  function resolveDef(p, ref) {
    if (ref == null || ref === "") fail("Name the component (library ID or name).");
    const key = up(ref);
    let d = p.library.find(x => x.id === ref) || p.library.find(x => up(x.name) === key);
    if (d) return d;
    const found = (globalThis.WaffleParts?.catalogue || []).find(x => x.id === ref || up(x.name) === key);
    if (!found) fail("The library has no component " + ref + ". Library: " + p.library.map(x => x.name).slice(0, 40).join(", ") + (globalThis.WaffleParts ? "; built-in: " + WaffleParts.catalogue.map(x => x.id).join(", ") : "") + ".");
    d = p.library.find(x => x.id === found.id);
    if (!d) { d = A.clone(found); p.library.push(d); }
    return d;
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
    const parsed = A.parseGateRef(ref, gates);
    if (parsed.explicit) {
      if (parsed.outOfRange) fail(def.name + " has " + gates + (gates === 1 ? " gate" : " gates") + "; " + ref + " names gate " + parsed.letter + ".");
      if (unit != null && unit !== parsed.unit) fail(ref + " names gate " + parsed.unit + ", but unit is " + unit + ".");
      ref = parsed.ref; unit = parsed.unit;
    }
    let package_ = null;
    if (ref && !ref.includes("?")) {
      const same = parts.filter(i => up(i.ref) === up(ref));
      if (same.length) {
        if (gates < 2 || same.some(i => i.def !== def.id)) fail("Designator " + ref + " is already in use.");
        const used = new Set(same.map(unitOf));
        if (unit == null) for (let u = 1; u <= gates; u++) if (!used.has(u)) { unit = u; break; }
        if (unit == null) fail("Every gate of " + ref + " is already placed.");
        if (used.has(unit)) fail("Gate " + unit + " of " + ref + " is already placed.");
        package_ = same[0];
      }
    } else {
      const prefix = A.designatorPrefix(ref, def);
      const fit = gates > 1 && unit != null ? A.packageTracker(p).findFit({def: def.id, unit, autoUnit: false}, {
        preferSheet: doc.id, match: pkg => pkg.sheets.has(doc.id) && A.designatorPrefix(pkg.ref, def).toUpperCase() === prefix.toUpperCase()
      }) : null;
      if (fit) { ref = fit.pkg.ref; unit = fit.unit; package_ = fit.pkg.part; }
      else ref = A.nextRef(p, prefix);
    }
    if (unit != null && (!Number.isInteger(unit) || unit < 1 || unit > gates)) fail(def.name + " has " + gates + " gate" + (gates === 1 ? "" : "s") + ".");
    if (gates > 1 && unit == null) unit = 1;
    const item = A.instantiate(p, def, snapPt(doc, a.x, a.y, a.snap), angleOf(a.rotation));
    item.ref = ref;
    if (a.mirror) item.mirror = true;
    const value = a.value != null ? String(a.value) : undefined;
    const parameters = a.parameters && typeof a.parameters === "object" ? Object.fromEntries(Object.entries(a.parameters).map(([k, v]) => [String(k), String(v)])) : undefined;
    if (package_) A.joinGate(item, package_, {value, parameters});
    else {
      if (value != null) item.value = value;
      if (parameters) item.parameters = parameters;
    }
    if (typeof a.link === "string" && a.link.trim()) item.link = a.link.trim();
    if (a.refAt != null) item.refAt = pt2(a.refAt, "ref_at must be [dx, dy] in mm.");
    if (a.valueAt != null) item.valueAt = pt2(a.valueAt, "value_at must be [dx, dy] in mm.");
    if (unit != null && gates > 1) item.unit = unit;
    doc.items.push(item);
    const split = a.splitWire ? wireEdit()?.finish?.(doc, defsOf(p), [item], {allowSplit: true, forceSplit: true}) : null;
    return {id: item.id, document_id: doc.id, ref: item.ref, unit: item.unit || null, label: A.gateLabel ? A.gateLabel(item, def).ref : item.ref,
      def: def.id, def_name: def.name, value: item.value, link: item.link, mirror: !!item.mirror, at: [round(item.x), round(item.y)], rotation: item.angle, pins: pinList(item, def),
      ...(split?.some(x => x.kind === "wire") ? {split_wire: true} : {})};
  }
  function pinAt(p, doc, designator, pin) {
    const defs = defsOf(p), parts = doc.items.filter(i => i.kind === "part" && (up(i.ref) === up(designator) || i.id === designator ||
      (A.gateLabel && up(A.gateLabel(i, defs.get(i.def)).ref) === up(designator))));
    if (!parts.length) fail("No part " + designator + " is on " + doc.name + ".");
    for (const part of parts) {
      const hit = A.pins(part, defs.get(part.def), "schematic").find(x => String(x.number) === String(pin) || x.name && up(x.name) === up(pin) && String(pin) !== "");
      if (hit) return {at: hit.at.map(round), part, pin: hit};
    }
    fail(designator + " has no pin " + pin + ".");
  }
  function wireEndPt(p, doc, x, y, snap) {
    const g = snap === false ? 0 : snap === true ? doc.grid : A.snapStep(doc);
    const snapped = [A.snap(x, g), A.snap(y, g)];
    if (g > 0 && doc.electricalGridOn !== false && globalThis.WaffleDynamicSymbol?.snapEdgeInDoc) {
      const defs = defsOf(p), hide = globalThis.WaffleSchChannels?.hiddenItems?.(doc);
      const onContact = doc.items.some(i => {
        if (hide?.has?.(i)) return false;
        if (i.kind === "wire") return !A.isImplicitWire?.(i) && i.points?.some((q, n) => A.same(q, snapped) || n > 0 && A.nearSegment(snapped, i.points[n - 1], q) < 1e-4);
        return A.terminalContacts(i, defs).some(q => A.same(q, snapped));
      });
      if (!onContact) {
        const hit = WaffleDynamicSymbol.snapEdgeInDoc(doc, defs, [x, y], {step: g, tolerance: g * 0.5 + 1e-4, hide});
        if (hit) return hit.point;
      } else {
        const exact = WaffleDynamicSymbol.snapEdgeInDoc(doc, defs, [x, y], {step: g, tolerance: 1e-4, hide});
        if (exact) return exact.point;
      }
    }
    return snapped;
  }
  function endpoint(p, doc, e, name) {
    const msg = "Give the wire's " + name + " as {designator, pin} or {x, y}.";
    if (!e || typeof e !== "object") fail(msg);
    if (e.designator != null) return pinAt(p, doc, e.designator, e.pin ?? fail("Name the pin of " + e.designator + ".")).at;
    return num(e.x) && num(e.y) ? wireEndPt(p, doc, e.x, e.y, e.snap) : fail(msg);
  }
  const wireEdit = () => globalThis.WaffleWireEdit;
  function junctions(p, doc, wire) {
    return wireEdit()?.autoJunctions?.(doc, wire, {force: true, defs: defsOf(p)}).map(j => j.id) || [];
  }
  function connectionPoints(p, doc) {
    const defs = defsOf(p), out = [];
    for (const i of doc.items) {
      if (i.kind === "part") {
        const def = defs.get(i.def), name = A.gateLabel ? A.gateLabel(i, def).ref : i.ref;
        for (const pin of A.pins(i, def, "schematic")) out.push({at: pin.at, what: name + " pin " + pin.number, part: i});
      } else if (i.kind === "wire") A.wireVertices(i.points).forEach((q, n, v) => out.push({at: q, what: "a wire " + (n === 0 || n === v.length - 1 ? "end" : "corner"), wire: i}));
      else if (i.kind === "junction") out.push({at: [i.x, i.y], what: "a junction"});
      else if (i.kind === "netlabel") out.push({at: [i.x, i.y], what: "net label " + i.text});
      else if (globalThis.WaffleSchObjects?.KINDS.has(i.kind)) for (const q of WaffleSchObjects.hotspots(i)) out.push({at: q, what: (i.kind === "power" ? "power port " : i.kind === "port" ? "port " : i.kind + " ") + (i.text || i.name || "")});
    }
    return out;
  }
  function collisions(p, doc, pts, points = connectionPoints(p, doc)) {
    const ends = new Set([A.pointKey(pts[0]), A.pointKey(pts.at(-1))]), hits = new Map();
    // The parts with a pin at a wire end: another of their pins on the wire would short the part.
    const own = new Set(points.filter(c => c.part && ends.has(A.pointKey(c.at))).map(c => c.part));
    for (let k = 1; k < pts.length; k++) for (const c of points) {
      const key = A.pointKey(c.at);
      if (!ends.has(key) && A.nearSegment(c.at, pts[k - 1], pts[k]) < 1e-4) hits.set(key + c.what, {text: c.what + " at " + c.at.map(round).join(", "), what: c.what, own: own.has(c.part)});
    }
    for (const q of A.wireVertices(pts).slice(1, -1)) for (const w of doc.items) if (w.kind === "wire")
      for (let k = 1; k < w.points.length; k++) if (A.nearSegment(q, w.points[k - 1], w.points[k]) < 1e-4) hits.set("w" + w.id, {text: "a wire through " + q.map(round).join(", ")});
    return [...hits.values()];
  }
  // Joining another pin of the part at a wire end would short it: then only rerouting helps, and allow_join is not offered.
  function failCollisions(hit, tail, ownTail) {
    const own = hit.find(h => h.own)?.what;
    fail("The wire would connect to " + hit.slice(0, 12).map(h => h.text).join("; ") + (hit.length > 12 ? " and " + (hit.length - 12) + " more" : "") +
      (own ? ". " + own + " belongs to the part at the wire's end, so joining it would short that part: " + ownTail : tail));
  }
  function addWire(p, a) {
    const doc = documentOf(p, a.sheet, "schematic");
    let pts;
    if (Array.isArray(a.points)) {
      if (a.points.length < 2) fail("A wire needs at least two points.");
      pts = a.points.map((q, idx, list) => {
        const [x, y] = pt2(q, "Wire points are [x, y] in mm.");
        return idx === 0 || idx === list.length - 1 ? wireEndPt(p, doc, x, y, a.snap) : snapPt(doc, x, y, a.snap);
      });
    } else {
      const from = endpoint(p, doc, a.from, "start"), to = endpoint(p, doc, a.to, "end");
      const via = (a.via || []).map(q => { const [x, y] = pt2(q, "via points are [x, y] in mm."); return snapPt(doc, x, y, a.snap); });
      const route = flip => {
        const out = [from];
        for (const q of [...via, to]) {
          const last = out.at(-1);
          const leg = flip && !via.length ? dedupe([last, [last[0], q[1]], q]) : A.pathBetween(last, q);
          out.push(...leg.slice(1));
        }
        return out;
      };
      if (a.autoRoute && !via.length && globalThis.WaffleAutoWire?.route) pts = WaffleAutoWire.route(doc, defsOf(p), from, to);
      else {
        pts = route(false);
        if (!a.allowJoin) {
          const points = connectionPoints(p, doc), first = collisions(p, doc, dedupe(pts), points);
          if (first.length) {
            const other = route(true);
            if (!via.length && !collisions(p, doc, dedupe(other), points).length) pts = other;
            else failCollisions(first, ". Add via points to route around them, or pass allow_join to connect them.", "add via points to route around it.");
          }
        }
      }
    }
    pts = dedupe(pts);
    if (pts.length < 2) fail((Array.isArray(a.points) ? "points" : "from and to") + ": the wire's start and end are the same point.");
    if (Array.isArray(a.points) && !a.allowJoin) {
      const hit = collisions(p, doc, pts);
      if (hit.length) failCollisions(hit, ". Pass allow_join to connect them.", "change the wire's points (a stub's direction or length) so it does not reach that pin.");
    }
    const wire = {id: A.id(), kind: "wire", points: pts};
    if (a.width != null) { if (!num(a.width) || a.width <= 0 || a.width > 100) fail("Wire width must be a positive number in mm."); wire.width = Number(a.width); }
    const net = typeof a.net === "string" ? a.net.trim() : "";
    if (net) wire.net = net;
    doc.items.push(wire);
    return {id: wire.id, document_id: doc.id, points: pts.map(q => q.map(round)), junctions: junctions(p, doc, wire), ...(wire.net ? {net: wire.net} : {}), ...(wire.width != null ? {width: wire.width} : {})};
  }
  const placeAt = (p, doc, a) => a.at ? pinAt(p, doc, a.at.designator, a.at.pin).at : num(a.x) && num(a.y) ? snapPt(doc, a.x, a.y, a.snap) : fail("Give the position as x and y in mm, or at: {designator, pin}.");
  function addNetLabel(p, a) {
    const doc = documentOf(p, a.sheet, "schematic"), text = String(a.text ?? a.net ?? "").trim();
    if (!text) fail("Name the net.");
    const at = placeAt(p, doc, a), item = {id: A.id(), kind: "netlabel", x: at[0], y: at[1], text};
    if (a.rotation) item.angle = angleOf(a.rotation);
    if (a.netClass) item.netClass = String(a.netClass);
    if (a.diffPair) item.diffPair = String(a.diffPair);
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
    if (a.style != null && !POWER_STYLES.includes(a.style)) fail("Power port style is one of " + POWER_STYLES.join(", ") + ".");
    const at = placeAt(p, doc, a), item = WaffleSchObjects.make("power", at, {text: net, style: a.style, direction: a.direction});
    doc.items.push(item);
    return {id: item.id, document_id: doc.id, net, style: item.style, at: at.map(round)};
  }

  // ------------------------------------------------------------------ board
  function setBoardOutline(p, a) {
    const doc = documentOf(p, a.board, "pcb");
    const outerSpecs = (a.rect != null ? 1 : 0) + (a.points != null ? 1 : 0) + (a.contour != null ? 1 : 0);
    if (outerSpecs > 1) fail("Give at most one of rect, points or contour.");
    if (outerSpecs === 0 && a.cutouts == null && a.corners == null) fail("Give the outline as rect [x0, y0, x1, y1], points polygon, contour, cutouts or corners.");
    const rectPts = r => {
      if (!Array.isArray(r) || r.length !== 4 || !r.every(num) || r[2] <= r[0] || r[3] <= r[1]) fail("rect is [x0, y0, x1, y1] in mm with x1 > x0 and y1 > y0.");
      return [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
    };
    const polyPts = raw => {
      if (!Array.isArray(raw) || raw.length < 3) fail("A polygon needs at least three [x, y] points.");
      const q = raw.map(pt => pt2(pt, "Polygon points must be [x, y] numbers in mm."));
      return A.validOutline(q) ? q : fail("The outline needs at least three points enclosing an area.");
    };
    const BS = globalThis.WaffleBoardShape, activeShape = BS?.fresh ? BS.fresh(doc) : doc.boardShape;
    const existingCutouts = activeShape?.cutouts?.length || 0;
    const keep = outerSpecs === 0 && a.cutouts == null;
    const replaced = activeShape && a.cutouts == null && !keep ? {board_shape: true, cutouts: existingCutouts} : null;
    const guardCutouts = () => {
      if (existingCutouts && !a.replaceCutouts)
        fail("The board shape has " + existingCutouts + " cutout" + (existingCutouts === 1 ? "" : "s") + ", which a new outline removes. Pass replace_cutouts to replace them.");
    };
    let corners = null;
    if (a.contour == null && a.cutouts == null && a.corners == null) {
      const pts = a.rect != null ? rectPts(a.rect) : polyPts(a.points);
      guardCutouts();
      doc.outline = pts.map(q => q.map(round));
      delete doc.boardShape;
    } else {
      if (!BS?.normalize || !BS?.validate || !BS?.flatten) fail("Board shape module is not loaded.");
      const parseSeg = s => {
        if (!s || typeof s !== "object") fail("Each contour segment must be a line or arc object.");
        if (s.kind === "line") return isPt(s.a) && isPt(s.b) ? BS.line(s.a, s.b) : fail("Line contour segment requires finite a: [x, y] and b: [x, y].");
        if (s.kind === "arc") return isPt(s.c) && num(s.r) && s.r > 0 && num(s.start) && num(s.end) && typeof s.ccw === "boolean" ? BS.arc(s.c, s.r, s.start, s.end, s.ccw) : fail("Arc contour segment requires c: [cx, cy], r > 0, start, end, and ccw: boolean.");
        fail("Unknown contour segment kind " + s.kind + ". Use line or arc.");
      };
      const parseContour = (segs, label = "Contour") => {
        if (!Array.isArray(segs) || !segs.length) fail(label + " must be a non-empty array of line/arc segments.");
        const list = segs.map(parseSeg);
        for (let i = 0; i < list.length; i++) {
          const end = BS.tail(list[i]), next = BS.head(list[(i + 1) % list.length]);
          if (Math.hypot(end[0] - next[0], end[1] - next[1]) > 1e-3) fail(label + " segments must form a closed ring (gap at segment " + i + ").");
        }
        return A.validOutline(BS.flattenContour(list)) ? list : fail(label + " must enclose a non-zero area.");
      };
      const parseCutout = (c, idx) => {
        if (c && typeof c === "object" && !Array.isArray(c)) {
          if (Object.keys(c).length !== 1 || !Array.isArray(c.rect)) fail("cutouts[" + idx + "]: object cutout must be {rect: [x0, y0, x1, y1]}.");
          return BS.fromPolygon(rectPts(c.rect)).contour;
        }
        if (Array.isArray(c) && c.length) {
          if (Array.isArray(c[0])) return BS.fromPolygon(polyPts(c)).contour;
          if (c[0] && typeof c[0] === "object") return parseContour(c, "cutouts[" + idx + "]");
        }
        fail("cutouts[" + idx + "]: expected a polygon [[x,y],...], {rect:[x0,y0,x1,y1]}, or segment contour.");
      };
      let contour = a.rect != null ? BS.fromPolygon(rectPts(a.rect)).contour
        : a.points != null ? BS.fromPolygon(polyPts(a.points)).contour
        : a.contour != null ? parseContour(a.contour) : null;
      if (!contour) {
        const cur = BS.fresh(doc);
        if (cur) contour = cur.contour.map(s => ({...s}));
        else if (Array.isArray(doc.outline) && doc.outline.length >= 3 && A.validOutline(doc.outline)) contour = BS.fromPolygon(doc.outline).contour;
        else fail("The board has no outline yet. Pass rect, points or contour along with cutouts.");
      }
      if (a.cutouts == null && !keep) guardCutouts();
      if (a.cutouts != null && !Array.isArray(a.cutouts)) fail("cutouts must be an array.");
      const cutouts = a.cutouts != null ? a.cutouts.map(parseCutout) : keep && activeShape ? activeShape.cutouts || [] : [];
      const weldedContour = BS.weld(contour), weldedCutouts = cutouts.map(c => BS.weld(c)), ob = BS.contourBounds(weldedContour);
      weldedCutouts.forEach((wc, idx) => {
        const cb = BS.contourBounds(wc);
        if (cb[0] < ob[0] - 1e-3 || cb[1] < ob[1] - 1e-3 || cb[2] > ob[2] + 1e-3 || cb[3] > ob[3] + 1e-3) fail("cutouts[" + idx + "] extends outside the board outline bounds.");
      });
      const next = {version: 1, contour: weldedContour, cutouts: weldedCutouts, source: "vertices"};
      let shape = BS.normalize(keep && activeShape ? BS.mapCutoutRegions(activeShape, next, c => BS.weld(c)) : next);
      if (a.corners != null) ({shape, corners} = roundBoardCorners(shape, a.corners));
      BS.validate(shape);
      const flat = BS.flatten(shape).outline.map(q => q.map(round));
      if (!A.validOutline(flat)) fail("The outline needs at least three points enclosing an area.");
      shape.sig = BS.signature(flat); doc.outline = flat; doc.boardShape = shape;
    }
    const b = A.bounds(doc.outline);
    return {document_id: doc.id, points: doc.outline, width: round(b[2] - b[0]), height: round(b[3] - b[1]),
      cutouts: doc.boardShape?.cutouts?.length || 0, ...(replaced ? {replaced} : {}), ...(corners ? {corners} : {})};
  }
  function roundBoardCorners(shape, list) {
    const BS = globalThis.WaffleBoardShapeEditing;
    if (!BS?.roundCornersEach) fail("Board shape editing is not loaded.");
    if (!Array.isArray(list) || !list.length) fail("corners must be a non-empty list of {style, size, at | contour | vertex}.");
    const contours = [shape.contour, ...(shape.cutouts || [])];
    const cornerAt = (p, n) => {
      pt2(p, "corners[" + n + "].at is [x, y] in mm.");
      for (const [ci, contour] of contours.entries()) {
        const k = contour.findIndex(g => { const h = BS.head(g); return Math.hypot(h[0] - p[0], h[1] - p[1]) <= .01; });
        if (k >= 0) return {contour: ci - 1, index: k};
      }
      return fail("corners[" + n + "]: no board corner is within 0.01 mm of [" + p.join(", ") + "].");
    };
    const items = list.map((c, n) => {
      if (!c || typeof c !== "object") fail("corners[" + n + "] must be an object.");
      return {style: c.style, size: c.size, ref: c.at != null ? cornerAt(c.at, n) : c.vertex != null ? {contour: c.contour ?? -1, index: c.vertex} : c.contour != null ? {contour: c.contour} : "all"};
    });
    const r = BS.roundCornersEach(shape, items), at = x => BS.head(contours[x.contour + 1][x.index]).map(round);
    const out = {applied: r.applied.map(x => ({...x, at: at(x)})), skipped: r.skipped.map(x => ({...x.ref, at: at(x.ref), reason: x.reason})),
      ...(r.reduced.length ? {reduced: r.reduced.map(x => ({...x.ref, at: at(x.ref), size: x.size, reason: x.reason}))} : {})};
    if (!out.applied.length && out.skipped.some(x => !/sharp/i.test(x.reason))) fail("No corner was cut: " + out.skipped.find(x => !/sharp/i.test(x.reason)).reason);
    return {shape: r.shape, corners: out};
  }
  // Moves the part a.component to its place, or each of a.moves ({component, x, y, dx, dy, rotation}): all of them, or none.
  function moveComponent(p, a) {
    const sheet = a.board != null && A.findDocument(p, a.board)?.kind === "schematic", doc = documentOf(p, a.board, sheet ? "schematic" : "pcb"), poses = new Map();
    const beside = a.moves ? ["component", "x", "y", "dx", "dy", "rotation"].filter(k => a[k] != null) : [];
    if (beside.length) fail("moves takes no " + beside.join(", ") + " beside it. Give each part its own entry in moves, with its own place.");
    for (const [n, m] of (a.moves || [a]).entries()) {
      const part = A.findPart(doc, m.component ?? fail("Name the component (designator or ID)."), (a.moves ? "moves[" + n + "]." : "") + "component" + (a.board != null ? " (in document_id)" : ""));
      if (part.locked) A.refuse(part.ref + " is locked.", "", "lock");
      if (poses.has(part)) fail(part.ref + " is listed twice.");
      // Along an axis that nothing is said of, a part keeps its place to the last digit.
      const to = (at, by, was) => num(at) ? round(at) : num(by) && by ? round(was + by) : was, x = to(m.x, m.dx, part.x), y = to(m.y, m.dy, part.y);
      if (!num(x) || !num(y)) fail("Give x and y (or dx and dy) in mm.");
      if (m.rotation != null && !num(m.rotation)) fail("rotation is in degrees.");
      if (sheet && m.rotation % 90) fail("rotation on a sheet is a multiple of 90 degrees.");
      poses.set(part, {x, y, ...(m.rotation != null ? {angle: round(((m.rotation % 360) + 360) % 360)} : {})});
    }
    const {refusal} = A.locks.group(doc.items, {moves: new Set([...poses.keys()].map(part => part.id))});
    if (refusal) A.refuse(refusal);
    globalThis.WafflePCBEdit.placeAll(doc, p, new Map([...poses].map(([part, pose]) => [part.id, pose])), defsOf(p));
    const moved = [...poses.keys()].map(part => ({id: part.id, at: [part.x, part.y], rotation: part.angle || 0}));
    return a.moves ? {document_id: doc.id, moved, ref: Object.fromEntries([...poses.keys()].map(part => [part.id, part.ref]))} :
      {...moved[0], document_id: doc.id, ref: [...poses.keys()][0].ref};
  }
  function deleteItems(p, a) {
    const ids = new Set(a.ids || []), removed = [], missing = [], Q = globalThis.WaffleQuery;
    let hit;
    if (a.designators?.length && a.document == null && !a.allDocuments)
      fail("Name the document whose components to delete (a designator is on the schematic and the board), or pass all_documents.");
    const docs = a.document != null ? [A.findDocument(p, a.document) || fail("No document " + a.document + ".")] : p.documents;
    if (a.where != null) {
      if (!Q) fail("Queries are not available in this build.");
      hit = Q.targets(p, docs[0], a.where, {expect: a.expectCount, named: a.document != null, picked: !!(a.ids || a.designators)});
      for (const id of hit.ids) ids.add(id);
    } else if (a.expectCount != null) fail("expect_count applies to a where query.");
    for (const ref of a.designators || []) {
      const hits = docs.flatMap(d => d.items.filter(i => i.kind === "part" && up(i.ref) === up(ref)));
      if (!hits.length) missing.push(ref);
      for (const h of hits) ids.add(h.id);
    }
    const found = new Set();
    for (const d of docs) for (const i of d.items) if (ids.has(i.id)) { found.add(i.id); if (i.locked) A.refuse((i.ref || i.kind) + " is locked.", "Unlock it first.", "lock"); }
    for (const id of ids) if (!found.has(id)) missing.push(id);
    if (missing.length) fail("Not found: " + missing.slice(0, 20).join(", ") + ".");
    const defs = defsOf(p), row = (d, i) => ({id: i.id, kind: i.kind, document_id: d.id, ...(i.ref ? {ref: i.ref} : {})});
    for (const d of docs) {
      const targets = d.items.filter(i => ids.has(i.id)), CH = d.channelGroups?.length ? globalThis.WaffleSchChannels : null;
      if (!targets.length) continue;
      const own = CH?.linkedOwners(d, targets)[0];
      if (own) A.refuse(own.channel.label + " is a linked channel and follows its master. Delete the object in the master channel.", "To take it out of " + own.channel.label + " alone, remove it in a script (run_script): that unlinks " + own.channel.label + ".");
      const {pruned} = globalThis.WaffleEditSelection.remove(p, d, defs, targets);
      removed.push(...targets.map(i => row(d, i)), ...pruned.map(i => row(d, i)));
    }
    return {removed, ...(hit ? Q.resolved([hit]) : {})};
  }

  return {resolveDef, documentOf, pinAt, connectionPoints, placePart, addWire, addNetLabel, addPowerPort, setBoardOutline, moveComponent, deleteItems, POWER_STYLES};
})();
