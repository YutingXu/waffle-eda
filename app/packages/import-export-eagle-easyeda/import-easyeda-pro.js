"use strict";
// EasyEDA importer, Professional edition.
//
// The .esch and .epcb documents are one JSON array per line
// (["DOCTYPE","PCB",...], ["LINE",...]); an .epro project is a ZIP of them with
// SYMBOL/*.esym and FOOTPRINT/*.efoo libraries. Pro boards use mil with Y up.
// The V3 and V4 editors write a record log instead (.epro2, .esch2, .epcb2), which
// import-easyeda-log.js turns into the same rows.
// What both editions share is in import-easyeda.js, which reads the files and asks here for their boards and sheets.
globalThis.WaffleEasyEDAPro = (() => {
  const A = Waffle, F = () => WaffleImportFormats, G = () => WaffleImportFormats.geom;
  const {U, MIL, ownName} = WaffleEasyEDAImport.tables, {
    soft, num, norm, minorNum, on, used, outlineSource, finishOutline, textPaint, painted, regions, placed, pick, addPin, rectPath, isCopper, boardRules, namedStack,
    arcItemPoints, usedInnerMax, writeLayers, r4, r6, DASHED, dashed, OFF_BOARD, LOCKS, FILLS, PLAIN_NAME, ASSUMED, INCOMPLETE, ELECTRIC, drawing
  } = WaffleEasyEDAImport.shared;
  // The importers' 0.005 mm chord tolerance in source units of `unit` mm: Pro arcs are sampled in mil
  // (or 10 mil) before they are scaled, so the tolerance must be too.
  const chordIn = unit => .005 / unit;
  // A fill style: "SOLID", ["SOLID"], or one of a grid.
  const patterned = v => { const style = Array.isArray(v) ? v[0] : v; return typeof style === "string" && !!style && style !== "SOLID"; };
  const STRUCK = "Struck-out text is drawn without the line";
  const DAMAGED = "Damaged EasyEDA records were skipped";
  const GROUPS = "Groups of objects are not kept", SHOWN = "Attributes shown on the board beside a part, other than its designator and value, are not drawn",
    KEY_SHOWN = "The word Designator shown beside a part's designator is not drawn";
  // Attributes the importer reads as the part's name, value, symbol and footprint.
  const PART_FIELDS = new Set(["Device", "Symbol", "Designator", "Value", "Name", "Footprint", "Footprint Name", "designator", "footprint"]);
  // A part's parameters: its device's name, description and attributes and, over them, its own.
  function attributesOf(item, at, device, attrRows) {
    if (device?.title) F().put(item.parameters ||= {}, "Device", String(device.title));
    for (const [key, value] of Object.entries({...device?.description && {Description: device.description}, ...device?.attributes, ...at})) {
      if (PART_FIELDS.has(key) || typeof value !== "string" && typeof value !== "number" || value === "") continue;
      F().put(item.parameters ||= {}, key, proText(value, at, device));
      used(attrRows?.get(key), item);
    }
    if (/^no$/i.test(item.parameters?.["Add into BOM"] || "")) item.excludeFromBOM = true;
    return /^no$/i.test(item.parameters?.["Convert to PCB"] || "");
  }
  const PRO_LAYER = {1: "Top", 2: "Bottom", 3: "Silk", 4: "Bottom silk", 5: "Top mask", 6: "Bottom mask", 7: "Top paste", 8: "Bottom paste",
    9: "Mechanical 13", 10: "Mechanical 14", 11: "Outline", 12: "Multi", 13: "Mechanical", 14: "Mechanical 16"};
  const proLayer = (id, names) => names.get(+id) || (+id >= 15 && +id <= 46 ? "Inner " + (+id - 14) : pick(PRO_LAYER, +id, null));
  function lines(text, evidence, notes, member = "") {
    const result = [], input = String(text).split(/\r?\n/);
    for (let i = 0; i < input.length; i++) {
      const line = input[i].trim();
      if (!line) continue;
      let row;
      if (line[0] === "[") try { row = JSON.parse(line); } catch { /* silent: probe. The line is counted as damaged below. */ }
      const record = evidence && !/^(DOCTYPE|LINESTYLE|FONTSTYLE)$/.test(row?.[0]) && evidence.row(row?.[0], (member ? member + "#" : "") + "line " + (i + 1));
      if (Array.isArray(row)) { Object.assign(row,{line:i}); if (record) Object.assign(row, {fidelity: record}); result.push(row); }
      else {
        notes.add(DAMAGED);
        if (record) record.omission = "Line is not a readable EasyEDA Pro JSON record.";
      }
    }
    return result;
  }
  // Which column of a row says "locked", and the group column of a board row.
  const PRO_LOCK = {LINE: 10, ARC: 11, VIA: 12, PAD: 21, POLY: 7, FILL: 8, POUR: 11, REGION: 7, STRING: 17, FPC_FILL: 7, COMPONENT: 8};
  const SHEET_ROW_LOCK = {WIRE: 4, BUS: 4, TEXT: 7, POLY: 5, RECT: 10, CIRCLE: 6, ARC: 9, COMPONENT: 8};
  const STYLE_AT = {POLY: 4, CIRCLE: 5, ARC: 8, RECT: 9, TEXT: 6};
  const ANCHORS = ["top-left", "middle-left", "bottom-left", "top-center", "center", "bottom-center", "top-right", "middle-right", "bottom-right"];
  // The text columns a STRING (from 7) and a board ATTR (from 11) share: font, size, stroke, bold, italic, anchor, angle,
  // reverse, its margin and mirror.
  function proLetters(r, k, layer, minor) {
    const [, size, stroke, , italic, origin, angle, reverse, margin, mirror] = r.slice(k, k + 10), anchor = ANCHORS[origin - 1];
    return {size: r4(minor(size, 50) * MIL) || 1.27, angle: r4(norm(-minor(angle))), ...(minor(stroke) > 0 ? {width: r4(minor(stroke) * MIL)} : {}),
      ...(anchor && anchor !== "bottom-left" ? {justify: anchor} : {}), ...(on(italic) ? {italic: true} : {}),
      ...(on(reverse) ? {inverted: true, margin: r4(minor(margin) * MIL)} : {}), ...(mirror != null && on(mirror) !== /^Bottom/.test(layer) ? {mirrored: on(mirror)} : {})};
  }
  const proLettersApprox = (r, k) => r[k] && !/^default$/i.test(r[k]) || on(r[k + 3]) ? "The typeface and bold weight are not kept: the text is drawn in the stroke font." : undefined;
  const POUR = "First pour boundary imported without its pen width; native fill is regenerated.";
  // What a pad or via row says that the native one does not, as one reason.
  const given = v => v != null && v !== "" && !(Array.isArray(v) && !v.length);
  const reasons = list => list.filter(Boolean).join(" ") || undefined;
  const TWO_SIDES = "Independent mask or paste expansion on the two sides is not represented by the native scalar.";
  const UNUSED = "The inner layers its copper is left out of are not kept.";
  function proPadApprox(r, layerOf) {
    const current = Array.isArray(r[10]) && typeof r[10][0] === "string", shape = current ? r[10] : r[9];
    const hole = current ? r[9] : r.find((v, i) => i > 9 && Array.isArray(v) && /SLOT/i.test(String(v[0]))), l = layerOf(r[4]);
    const singleSide = !(Array.isArray(hole) && /ROUND|SLOT|CIRCLE|RECT/i.test(String(hole[0]))) && (l === "Top" || l === "Bottom");
    const basic = Array.isArray(shape) && /^(RECT|ELLIPSE|ROUND|CIRCLE|OVAL|POLY|POLYGON)$/i.test(shape[0]), [w, h] = shape?.slice?.(1).map(v => soft(v)) || [];
    return reasons([
      current && !singleSide && (r[17] !== r[18] || r[19] !== r[20]) && TWO_SIDES,
      Array.isArray(hole) && String(hole[0]).toUpperCase() === "RECT" && "Rectangular drill represented by an oblong slot.",
      (!basic || given(r[11]) && Array.isArray(r[11]) || /^(ELLIPSE|ROUND|CIRCLE)$/i.test(shape[0]) && h && w !== h) && "Pad stack represented by a native basic pad shape.",
      current && (r[12] || r[13]) && "The place of the hole off the pad's centre is not kept.",
      current && given(r[16]) && !/^(0|NORMAL|PAD)$/i.test(String(r[16])) && "The pad's use as a test point or fiducial is not kept.",
      current && given(r[22]) && "The pad's own connection to pours is not kept: the pour's applies.",
      current && given(r[26]) && UNUSED
    ]);
  }
  const proViaApprox = r => reasons([
    !(soft(r[7]) > 0 && soft(r[7]) < soft(r[8])) && "Missing or invalid drill replaced by half the via diameter.",
    r[4] && "The via rule " + JSON.stringify(String(r[4])) + " is not kept: the via goes through the whole board.",
    r[9] && !/^(0|1|NORMAL)$/i.test(String(r[9])) && "The via's use (a suture or test point) is not kept.",
    (r[10] ?? null) !== (r[11] ?? null) && TWO_SIDES, given(r[13]) && UNUSED]);
  // Pro path arrays: [x, y, "L", x, y, ..., "ARC", angle, x, y, "CIRCLE", cx, cy, r, "R", x, y, w, h, rot?, cornerRadius?].
  function proPath(a, map, depth = 0) {
    const out = [];
    if (!Array.isArray(a) || depth > 8) return out;
    if (Array.isArray(a[0])) { for (const sub of a) out.push(...proPath(sub, map, depth + 1)); return out; }
    let i = 0, line = null, cur = null;
    const isNum = v => typeof v === "number" ? Number.isFinite(v) : typeof v === "string" && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(v.trim());
    const n = () => {
      const v = a[i++], x = typeof v === "number" ? v : typeof v === "string" && v.trim() ? +v : NaN;
      if (!Number.isFinite(x)) throw Error("Invalid EasyEDA path.");
      return x;
    };
    while (i < a.length) {
      const t = a[i];
      if (t === "CIRCLE") { i++; const c = [n(), n()], r = n(); out.push(G().circlePoints(c, r, chordIn(MIL)).map(map)); line = null; continue; }
      if (t === "R") {
        i++;
        const x = n(), y = n(), w = n(), h = n();
        const rot = i < a.length && isNum(a[i]) ? n() : 0;
        const rad = i < a.length && isNum(a[i]) ? n() : 0;
        const cr = Math.max(0, Math.min(rad, Math.abs(w) / 2, Math.abs(h) / 2));
        let pts;
        if (cr > 1e-6) {
          const tol = chordIn(MIL), x0 = x, x1 = x + w, y0 = y - h, y1 = y;
          const arc = (p, q, ang) => G().arcByAngle(p, q, ang, tol);
          pts = [
            ...arc([x0, y1 - cr], [x0 + cr, y1], -90),
            ...arc([x1 - cr, y1], [x1, y1 - cr], -90),
            ...arc([x1, y0 + cr], [x1 - cr, y0], -90),
            ...arc([x0 + cr, y0], [x0, y0 + cr], -90)
          ].filter((p, k, all) => !k || !A.same(p, all[k - 1]));
          pts.push(pts[0]);
        } else pts = [[x, y], [x + w, y], [x + w, y - h], [x, y - h], [x, y]];
        if (rot) {
          const cx = x + w / 2, cy = y - h / 2;
          pts = pts.map(([px, py]) => { const q = A.rotate([px - cx, py - cy], rot); return [cx + q[0], cy + q[1]]; });
        }
        out.push(pts.map(map)); line = null; continue;
      }
      if (t === "L") { i++; continue; }
      if (t === "ARC" || t === "CARC") {
        i++; const ang = n(), end = [n(), n()];
        if (cur) { const pts = G().arcByAngle(cur, end, ang, chordIn(MIL)); line.push(...pts.slice(1).map(map)); }
        cur = end; continue;
      }
      if (typeof t === "string") { i++; continue; }
      const p = [n(), n()];
      if (!line) { line = []; out.push(line); }
      line.push(map(p)); cur = p;
    }
    const lines = out.filter(l => l.length >= 2);
    F().spend(lines.reduce((n, l) => n + l.length, 0));
    return lines;
  }
  // The LAYER_PHYS rows as a layer stack, in mil from top to bottom (a V3 row gives its place, a V2 row has
  // it). null unless they name every copper layer in Waffle's order with a thickness, and what is between them.
  function proStack(rows, names, given) {
    // A panel can hold the table once for each of its boards.
    const once = new Set(), phys = rows.filter(r => r[0] === "LAYER_PHYS" && !once.has(JSON.stringify(r)) && once.add(JSON.stringify(r))).sort((a, b) => (a[7] ?? 0) - (b[7] ?? 0)).map(r => ({r, layer: proLayer(r[1], names), mm: r4(soft(r[3]) * MIL)}));
    const copper = phys.filter(p => isCopper(p.layer)), n = copper.length;
    if (n < 2 || copper.some((p, i) => !(p.mm > 0 && p.mm < 10) || p.layer !== (i === 0 ? "Top" : i === n - 1 ? "Bottom" : "Inner " + i))) return null;
    const stack = {...namedStack(n - 2, given), source: "EasyEDA"}, dielectrics = stack.layers.filter(l => l.type === "Dielectric");
    const put = (l, {r, mm}) => {
      l.thickness = mm;
      if (typeof r[2] === "string" && r[2].trim() && l.type !== "Signal") l.material = r[2].trim();
      if (r[4] >= 1 && r[4] <= 20) l.dk = r[4];
      if (r[5] > 0 && r[5] <= 1) l.df = r[5];
    };
    stack.layers.filter(WaffleStackup.isCopper).forEach((l, i) => put(l, copper[i]));
    for (const [i, l] of dielectrics.entries()) {
      const between = phys.slice(phys.indexOf(copper[i]) + 1, phys.indexOf(copper[i + 1])).filter(p => p.mm > 0);
      if (between.length !== 1 || between[0].mm >= 10) return null;
      put(l, between[0]);
    }
    const masks = stack.layers.filter(l => l.type === "Solder Mask");
    for (const [i, side] of ["Top mask", "Bottom mask"].entries()) { const m = phys.find(p => p.layer === side && p.mm > 0); if (m) put(masks[i], m); }
    for (const r of rows) if (r[0] === "LAYER_PHYS") used(r.fidelity, null, "Thickness, material and dielectric constant kept in the layer stack.");
    return stack;
  }
  // A board's layer table: {names: id -> native layer, titles: id -> the file's name of a stiffener layer or one of
  // the designer's own, flexLayers: a stiffener layer is in use, activeInner: enabled inner copper indices, given: see
  // namedStack()}.
  function proLayers(rows) {
    const names = new Map(), titles = new Map(), activeInner = new Set(), given = new Map();
    let flexLayers = false;
    for (const r of rows) if (r[0] === "LAYER") {
      const id = +r[1], s = String(r[2] || r[3] || "").toUpperCase();
      const m = id >= 15 && id <= 46 && [s, id - 14];
      const l = s === "TOP" ? "Top" : s === "BOTTOM" ? "Bottom" : m ? "Inner " + +m[1] : /TOP_?SILK/.test(s) ? "Silk" : /BOT\w*_?SILK/.test(s) ? "Bottom silk" : /^(BOARD_?)?OUTLINE/.test(s) ? "Outline" : null;
      if (l) {
        names.set(id, l);
        if (m && (r[4] == null || (r[4] & 1))) activeInner.add(+m[1]);
        if (isCopper(l)) given.set(l, {name: String(r[3] || ""), plane: s === "PLANE"});
        used(r.fidelity, null, "Layer identity mapped to a native layer; source styling omitted.");
      }
      // The two stiffener layers and the designer's own; the flag's first bit is "in use".
      else if (/^(TOP|BOTTOM)_STIFFENER$|^CUSTOM$/.test(s)) {
        titles.set(id, String(r[3] || s));
        if (s !== "CUSTOM" && r[4] & 1) flexLayers = true;
        used(r.fidelity, null, "Kept as a drawing layer under its name when something is drawn on it; source styling omitted.");
      }
      else if (Object.hasOwn(PRO_LAYER, id)) used(r.fidelity, null, "Layer identity mapped to a native layer; source styling omitted.");
    }
    return {names, titles, flexLayers, activeInner, given};
  }
  const mm = p => [r4(p[0] * MIL), r4(-p[1] * MIL)], rawMm = p => [p[0] * MIL, -p[1] * MIL];
  const flipLayer = l => { const m = A.pcbMirror.layer(l); return m !== l ? m : A.pcbMirror.mechanicalTwin({})(l); };
  // The outline edge of a LINE or ARC row, in the frame of `map`; `turn` is -1 when that frame is turned over.
  function outlineEdge(r, map, turn = 1) {
    const a = map([num(r[5]), num(r[6])]), b = map([num(r[7]), num(r[8])]), arc = r[0] === "ARC" && G().arcFromChord(a, b, turn * num(r[9]));
    if (!arc) return {kind: "line", a, b};
    const mid = (arc.start + arc.end) / 2 * Math.PI / 180;
    return {kind: "arc", a, m: [arc.c[0] + arc.r * Math.cos(mid), arc.c[1] - arc.r * Math.sin(mid)], b};
  }
  function addRegion(r, mapFn, targetList, layerOf) {
    const rawLayers = Array.isArray(r[3]) ? r[3] : [r[3]];
    const pathArg = Array.isArray(r[6]) ? r[6] : Array.isArray(r[5]) ? r[5] : null;
    if (!pathArg) return;
    const shapes = proPath(pathArg, mapFn);
    for (const lid of rawLayers) {
      const l = layerOf(lid);
      for (const s of shapes) {
        if (s.length < 3) continue;
        if (isCopper(l)) targetList.push({id: A.id(), kind: "graphic", points: s, layer: l, width: 0, closed: true, fill: true, keepout: true});
        else if (l === "Multi" || l === "Keepout" || +lid === 12) targetList.push({id: A.id(), kind: "graphic", points: s, layer: "Keepout", width: 0, closed: true, fill: true});
      }
    }
  }
  // The smallest value of each design rule of the file.
  function proRule(r, proRules) {
    if (!r[3]) { if (r.fidelity) r.fidelity.omission = "The rule is turned off in the file."; return; }
    const least = () => used(r.fidelity, null, "Only the smallest value of the rule is kept, for every object.");
    const ruleKind = String(r[1] ?? ""), payload = r[4];
    if (ruleKind === "1" && Array.isArray(payload) && Array.isArray(payload[1])) {
      const vals = payload[1].flat().filter(v => typeof v === "number" && v > 0);
      if (vals.length) { const g = r4(Math.min(...vals) * MIL); proRules.clearance = proRules.clearance > 0 ? Math.min(proRules.clearance, g) : g; least(); }
    } else if (ruleKind === "2") {
      const hc = Array.isArray(payload) ? payload[3] : payload && typeof payload === "object" ? payload.holeClearance : null;
      if (typeof hc === "number" && hc > 0) { const g = r4(hc * MIL); proRules.holeClearance = proRules.holeClearance > 0 ? Math.min(proRules.holeClearance, g) : g; least(); }
    } else if (ruleKind === "3" && Array.isArray(payload) && typeof payload[1] === "number" && payload[1] > 0) {
      const w = r4(payload[1] * MIL);
      proRules.trackWidth = proRules.trackWidth > 0 ? Math.min(proRules.trackWidth, w) : w; least();
    } else if (ruleKind === "4" || ruleKind === "5") {
      const drillMil = Array.isArray(payload) ? payload[1] : payload?.viaDrillMin ?? payload?.drillMin ?? payload?.minRadius;
      if (typeof drillMil === "number" && drillMil > 0) { const d = r4(drillMil * MIL); proRules.viaDrill = proRules.viaDrill > 0 ? Math.min(proRules.viaDrill, d) : d; least(); }
    }
  }
  // One row of a board: what it draws goes in the document; its components, their attributes and their nets wait in `board`.
  function proBoardRow(board, r) {
    const {doc, notes, minor, layerOf, titles, edges, outlineRecords, stiffeners, parts, attrs, padNets} = board;
    const t = r[0], first = doc.items.length, lock = on(r[PRO_LOCK[t]]);
    if (lock && ["LINE", "ARC", "POLY", "FILL"].includes(t) && layerOf(r[4]) === "Outline") notes.add(LOCKS);
    if (t === "LINE" || t === "ARC") {
      const l = layerOf(r[4]), a = [num(r[5]), num(r[6])], b = [num(r[7]), num(r[8])];
      if (l === "Outline") {
        edges.push(outlineEdge(r, rawMm));
        outlineRecords?.push(r.fidelity); return;
      }
      if (!l) return;
      const width = r4(minor(t === "ARC" ? r[10] : r[9]) * MIL);
      if (t === "ARC") {
        const arc = G().arcFromChord(rawMm(a), rawMm(b), num(r[9]));
        const geom = arc ? arcItemPoints(arc) : {points: G().arcByAngle(a, b, num(r[9]), chordIn(MIL)).map(mm)};
        doc.items.push({id: A.id(), kind: isCopper(l) ? "track" : "graphic", ...geom, layer: l, width, ...(isCopper(l) ? {net: String(r[3] || "")} : {})});
      } else {
        doc.items.push({id: A.id(), kind: isCopper(l) ? "track" : "graphic", points: [mm(a), mm(b)], layer: l, width, ...(isCopper(l) ? {net: String(r[3] || "")} : {})});
      }
    } else if (t === "STRING") {
      // (Text on the outline layer is a note on the drawing, not part of the board's edge.)
      const l = layerOf(r[3]), layer = l === "Outline" ? "Mechanical" : l;
      if (layer) { const p = mm([num(r[4]), num(r[5])]); doc.items.push({id:A.id(),kind:"label",x:p[0],y:p[1],layer,text:String(r[6] ?? ""),...proLetters(r,7,layer,minor)}); }
    } else if (t === "VIA") {
      const p = mm([num(r[5]), num(r[6])]), drill = r4(minor(r[7]) * MIL), d = r4(num(r[8]) * MIL);
      if (d > 0) doc.items.push({id: A.id(), kind: "via", x: p[0], y: p[1], diameter: d, drill: drill > 0 && drill < d ? drill : r4(d / 2), layer: "Multi", net: String(r[3] || ""), ...(Number.isFinite(r[10]) && r[10]===r[11]?{maskExpansion:r4(r[10]*MIL)}:{})});
    } else if (t === "POLY" || t === "FILL") {
      const l = layerOf(r[4]), shapes = proPath(t === "POLY" ? r[6] : r[7], mm);
      if (l === "Outline" || t === "FILL" && l === "Multi" && !r[3]) {
        const edgeStart = edges.length;
        for (const s of shapes) edges.push({kind: "path", points: s});
        outlineSource(outlineRecords, edges, edgeStart, r.fidelity, l === "Outline" ? "Path converted to native outline segments." : "Multi-layer cutout fill converted to board outline cutout.");
        return;
      }
      if (!l) return;
      const width = r4(minor(r[5]) * MIL);
      if (t === "FILL" && patterned(r[6])) notes.add(FILLS);
      if (t === "FILL") for (const area of regions(shapes, notes)) doc.items.push({id: A.id(), kind: "graphic", ...area, layer: l, width, closed: true, fill: true, ...(r[3] && isCopper(l) ? {net: String(r[3])} : {})});
      else for (const s of shapes) {
        const open = !A.same(s[0], s.at(-1));
        if (isCopper(l) && width > 0 && open) {
          doc.items.push({id: A.id(), kind: "track", points: s, layer: l, width, net: String(r[3] || "")});
        } else {
          doc.items.push({id: A.id(), kind: "graphic", points: s, layer: l, width, closed: !open, fill: false, ...(r[3] && isCopper(l) ? {net: String(r[3])} : {})});
        }
      }
    } else if (t === "REGION") {
      addRegion(r, mm, doc.items, layerOf);
    } else if (t === "RULE") {
      proRule(r, board.rules);
    } else if (t === "FPC_FILL") {
      const l = layerOf(r[3]), shapes = l ? proPath(r[6], mm) : [];
      for (const s of shapes) doc.items.push({id: A.id(), kind: "graphic", points: s, layer: l, width: 0, closed: true, fill: true});
      const what = (r[4] || "Stiffener") + " " + r4(soft(r[5])) + " mm on " + titles.get(+r[3]);
      if (shapes.length) stiffeners.set(what, (stiffeners.get(what) || 0) + 1);
    } else if (t === "POUR") {
      const l = layerOf(r[4]), shapes = proPath(r[8], mm);
      if (!isCopper(l) || !shapes.length) return;
      const pts = shapes[0];
      if (A.same(pts[0], pts.at(-1))) pts.pop();
      if (pts.length >= 3) doc.items.push({id: A.id(), kind: "polygon", points: pts, closed: true, layer: l, net: String(r[3] || ""), name: String(r[6] || ""), pourIndex: minor(r[7], 0),
        connectStyle: "relief", viaConnectStyle: "direct", pourOverSameNet: true, removeDeadCopper: !on(r[10]), fillMode: "solid"});
      if (patterned(r[9])) notes.add(FILLS);
      notes.add("Pours import as unpoured polygon pours. Repour them before fabrication");
    } else if (t === "PAD") {
      const pad = proPad(r, mm, layerOf, minor);
      if (pad) doc.items.push({id: A.id(), kind: "pad", ...pad.pad, net: String(r[3] || "")});
    } else if (t === "COMPONENT") {
      const p = mm([num(r[4]), num(r[5])]), angle = r4(norm(-num(r[6])));
      const item = {id: A.id(), kind: "part", def: "", ref: "", value: "", x: p[0], y: p[1], angle, layer: layerOf(r[3]) === "Bottom" ? "Bottom" : "Top", link: "", pinNets: {}};
      if (on(r[8])) item.locked = true;
      parts.set(String(r[1]), {item, source: r, attrs: Object.assign(Object.create(null), r[7] && typeof r[7] === "object" ? r[7] : {})});
    } else if (t === "ATTR") attrs.push(r);
    // Like ATTR, pad nets name their component by id: read them once every component is known.
    else if (t === "PADNET" || t === "PAD_NET") padNets.push(r);
    if (r[2] && r[2] !== "0" && !["ATTR", "PADNET", "PAD_NET", "RULE", "NET", "LAYER", "LAYER_PHYS", "HEAD", "CANVAS", "DOCTYPE"].includes(t)) notes.add(GROUPS);
    if (lock) for (let i = first; i < doc.items.length; i++) doc.items[i].locked = true;
    if (doc.items.length === first+1 && ["LINE","ARC","VIA","PAD","POLY","FILL","POUR","STRING","FPC_FILL","REGION"].includes(t) && r.line != null) doc.items[first].sourceRecord = "easyeda/line/" + r.line;
    if (r.fidelity && doc.items[first]) {
      const reason = t === "ARC" && !doc.items[first].arc ? "Curved track sampled into segments." : t === "POUR" ? POUR : t === "STRING" ? proLettersApprox(r, 7) :
        t === "POLY" || t === "FILL" ? "Path geometry converted to native graphics." : t === "FPC_FILL" ? "Stiffener kept as a drawing; its material and thickness are in the notes." : t === "PAD" ? proPadApprox(r, layerOf) :
        t === "VIA" ? proViaApprox(r) : undefined;
      used(r.fidelity, doc.items[first], reason);
      r.fidelity.produced(doc, first);
    }
  }
  // The designator and value shown beside a part.
  function proPartLabels({notes, minor, layerOf}, {item, attrs: at, display}) {
    for (const [key, a] of display || []) {
      const isRef = key === "Designator", layer = layerOf(a[4]);
      if (key === "Name" && at.Value != null) { if (a[10]) notes.add(SHOWN); continue; }
      if (a[10] != null) item[isRef ? "showRef" : "showValue"] = !!a[10];
      if (Number.isFinite(a[5]) && Number.isFinite(a[6])) {
        const q = mm([a[5], a[6]]), local = A.rotate([q[0] - item.x, q[1] - item.y], -item.angle);
        const spot = item[isRef ? "refAt" : "valueAt"] = [r4(local[0]), r4(local[1])];
        if (layer && a[12] != null) {
          const {angle, mirrored, ...look} = proLetters(a, 11, layer, minor);
          (a[10] ? item.boardLabels ||= [] : item.hiddenBoardLabels ||= []).push({field: isRef ? "ref" : "value", at: spot.slice(), angle: r4(norm(angle - item.angle)), layer, mirrored: A.pcbMirror.lettering({mirrored}, layer), ...look});
        }
      }
    }
    if (item.hiddenBoardLabels) item.boardLabels ||= [];
  }
  // One row of a part's footprint, onto its pads and shapes; the outline rows of a footprint are edges of the board.
  function proFootprintRow(board, item, r, pads, shapes) {
    const {notes, minor, layerOf, titles, edges, outlineRecords, stiffeners} = board, toLocal = mm;
    const toBoard = q => { const p = item.layer === "Bottom" ? [q[0], -q[1]] : q; return A.world(p, item); };
    const firstPad = pads.length, firstShape = shapes.length;
    if (r[0] === "PAD") { const p = proPad(r, toLocal, layerOf, minor); if (p) pads.push(p.pad); }
    else if (r[0] === "LINE" || r[0] === "ARC") {
      const l = layerOf(r[4]), a = [num(r[5]), num(r[6])], b = [num(r[7]), num(r[8])];
      if (l === "Outline") {
        edges.push(outlineEdge(r, q => toBoard(rawMm(q)), item.layer === "Bottom" ? -1 : 1));
        outlineRecords?.push(r.fidelity);
        return;
      }
      if (!l) return;
      shapes.push({kind: "path", points: r[0] === "ARC" ? G().arcByAngle(a, b, num(r[9]), chordIn(MIL)).map(toLocal) : [toLocal(a), toLocal(b)], style: l === "Silk" || l === "Bottom silk" ? "silk" : "body", layer: l,
        width: r4(minor(r[0] === "ARC" ? r[10] : r[9]) * MIL), closed: false, fill: false});
    }
    else if (r[0] === "POLY" || r[0] === "FILL") {
      const layer = layerOf(r[4]), fill = r[0] === "FILL";
      if (layer === "Outline" || fill && layer === "Multi" && !r[3]) {
        const edgeStart = edges.length;
        for (const points of proPath(r[fill ? 7 : 6], q => toBoard(rawMm(q)))) edges.push({kind: "path", points});
        outlineSource(outlineRecords, edges, edgeStart, r.fidelity, "Footprint outline path converted to board outline.");
        return;
      }
      if (!layer) return;
      const width = r4(minor(r[5])*MIL);
      const paths = proPath(r[fill?7:6],toLocal);
      for (const area of fill ? regions(paths, notes) : paths.map(points => ({points}))) shapes.push({kind:"path",layer,...area,style:/silk/i.test(layer)?"silk":"body",width,closed:fill || A.same(area.points[0],area.points.at(-1)),fill});
    } else if (r[0] === "REGION") {
      const koShapes = [];
      addRegion(r, toLocal, koShapes, layerOf);
      for (const s of koShapes) shapes.push({kind: "path", points: s.points, layer: s.layer, style: "body", width: 0, closed: true, fill: true, ...(s.keepout ? {keepout: true} : {})});
    } else if (r[0] === "FPC_FILL") {
      const rawId = +r[3], lid = item.layer === "Bottom" ? (rawId === 58 ? 59 : rawId === 59 ? 58 : rawId) : rawId;
      if (!titles.has(lid) && (lid === 58 || lid === 59)) titles.set(lid, lid === 58 ? "Top Stiffener Layer" : "Bottom Stiffener Layer");
      const layer = layerOf(lid), ptsList = layer ? proPath(r[6], toLocal) : [];
      for (const points of ptsList) shapes.push({kind: "path", layer, points, style: "body", width: 0, closed: true, fill: true});
      if (ptsList.length) { const what = (r[4] || "Stiffener") + " " + r4(soft(r[5])) + " mm on " + (titles.get(lid) || layer); stiffeners.set(what, (stiffeners.get(what) || 0) + 1); if (lid === 58 || lid === 59) board.flexLayers = true; }
    } else if (r[0] === "STRING") {
      const layer = layerOf(r[3]), p = toLocal([num(r[4]),num(r[5])]);
      if (layer) shapes.push({kind:"text",layer,x:p[0],y:p[1],text:String(r[6] ?? ""),...proLetters(r,7,layer,minor)});
    }
    if (r.fidelity) {
      const target = pads[firstPad] || shapes[firstShape];
      if (target) used(r.fidelity, target, r[0] === "ARC" ? "Footprint arc sampled into segments." : r[0] === "FPC_FILL" ? "Stiffener kept as a drawing; its material and thickness are in the notes." : r[0] === "PAD" ? proPadApprox(r, layerOf) : r[0] === "STRING" ? proLettersApprox(r, 7) : undefined);
    }
  }
  // The pads and shapes of a footprint turned over, for a part on the bottom.
  function turnOver(pads, shapes) {
    for (const p of pads) {
      p.y = -p.y; p.angle = r4(norm(-p.angle));
      if (p.slotAngle) p.slotAngle = -p.slotAngle;
      if (p.poly) p.poly = p.poly.map(q => [q[0], -q[1]]);
      if (p.layer) p.layer = flipLayer(p.layer);
    }
    for (const s of shapes) {
      if (s.points) Object.assign(s, placed(s, q => [q[0], -q[1]]));
      else s.y = -s.y;
      const mirrored = !A.pcbMirror.lettering(s);
      if (s.layer) s.layer = flipLayer(s.layer);
      // Letters turned over top to bottom are mirrored ones after half a turn.
      if (s.kind === "text") { s.angle = r4(norm(180 - (s.angle || 0))); if (s.mirrored != null || A.pcbMirror.lettering(s) !== mirrored) s.mirrored = mirrored; }
    }
  }
  // A component with its footprint, as a part of the board.
  function proPart(board, part) {
    const {doc, library, notes, defs} = board, {item, source, attrs: at, attrRows} = part;
    item.ref = String(at.Designator || at.designator || "U?");
    const device = proDevice(library, at.Device);
    item.value = proText(at.Value ?? at.Name ?? device?.attributes?.Value ?? device?.attributes?.Name ?? device?.title ?? "", at, device);
    item.link = "easyeda-" + item.ref;
    proPartLabels(board, part);
    attributesOf(item, at, device, attrRows);
    const fpKey = String(at.Footprint || at.footprint || device?.attributes?.Footprint || ""), fp = library.footprints.get(fpKey);
    const fpName = fp?.title || String(at["Footprint Name"] || fpKey || "Footprint");
    const pads = [], shapes = [];
    if (fp) for (const r of fp.rows) F().guard(notes, () => proFootprintRow(board, item, r, pads, shapes));
    if (!fp) notes.add("Components whose footprint is not in the project file have no pads");
    if (!pads.length && !shapes.length) shapes.push({kind: "circle", x: 0, y: 0, r: .5, width: .1, layer: "Silk", style: "silk"});
    if (item.layer === "Bottom") turnOver(pads, shapes);
    const def = defs.add({id: A.id(), name: fpName, category: "EasyEDA footprints", prefix: item.ref.match(/^[A-Za-z]+/)?.[0] || "U", value: fpName,
      footprint: {name: fpName, pads, shapes}, sourceName: doc.sourceName}, JSON.stringify([fpName, item.layer, pads, shapes]));
    item.def = def.id;
    doc.items.push(item);
    if (source.fidelity) {
      source.fidelity.produced(doc, doc.items.length - 1);
      used(source.fidelity, item, !fp ? "Placed without its missing footprint; placeholder graphics substituted." : undefined);
      if (attrRows) {
        const fields = [at.Designator ? "Designator" : "designator", at.Value ? "Value" : "Name", at.Footprint ? "Footprint" : "footprint"];
        if (device) fields.push("Device");
        if (!fp?.title) fields.push("Footprint Name");
        for (const key of fields) if (at[key]) used(attrRows.get(key), item, "Attribute applied to the native component.");
      }
      used(fp?.header, def, "Library metadata supplied a footprint definition.");
      used(fp?.meta, def, "Footprint title and identity supplied by the project metadata.");
      if (device) used(library.deviceRecords?.get(String(at.Device)), item, "Selected device fields supplied the native component.");
    }
  }
  function proBoard(name, rows, library, notes, defs, evidence) {
    const doc = A.sheet("pcb", F().stem(name));
    doc.sourceName = name; doc.sourceEncoding = "easyeda-pro";
    const titled = proLayers(rows), {names, titles, activeInner, given} = titled, own = F().ownLayers(id => titles.get(id));
    const board = {doc, library, notes, defs, minor: minorNum(notes), titles, flexLayers: titled.flexLayers, edges: [], outlineRecords: evidence && [], stiffeners: new Map(),
      layerOf: id => proLayer(id, names) || (titles.has(+id) ? own.key(+id) : null), parts: new Map(), attrs: [], padNets: [], rules: {}};
    const {parts, attrs, padNets, stiffeners} = board;
    for (const r of rows) F().guard(notes, () => proBoardRow(board, r));
    for (const r of padNets) {
      // PADNET: [.., componentId (3), padNumber, net]. EasyEDA Pro 2.x: ["PAD_NET", componentId, padNumber, net, padId].
      const k = r[0] === "PADNET" ? 3 : 1, part = parts.get(String(r[k]));
      if (part && F().put(part.item.pinNets, String(r[k + 1]), String(r[k + 2] || ""))) used(r.fidelity, part.item);
    }
    for (const a of attrs) {
      const part = parts.get(String(a[3]));
      if (part && typeof a[7] === "string") {
        part.attrs[a[7]] = a[8];
        if (a[7] === "Designator" || a[7] === "Value" || a[7] === "Name") (part.display ||= new Map()).set(a[7], a);
        if (a[10] && (a[9] || a[7] !== "Designator" && a[7] !== "Value" && a[7] !== "Name")) notes.add(a[7] === "Designator" ? KEY_SHOWN : SHOWN);
        if (a.fidelity) (part.attrRows ||= new Map()).set(a[7], a.fidelity);
      }
    }
    for (const part of parts.values()) proPart(board, part);
    finishOutline(doc, board.edges, board.outlineRecords, notes);
    if (Object.keys(board.rules).length) boardRules(doc, board.rules, evidence);
    const stack = proStack(rows, names, given);
    if (stack) doc.stackup = stack; else {
      const innerCount = Math.min(30, Math.max(usedInnerMax(doc, defs.list), ...activeInner, 0));
      if (innerCount > 0 || [...given.values()].some(l => l.name && !PLAIN_NAME.test(l.name))) doc.stackup = namedStack(innerCount, given);
      notes.add(rows.some(r => r[0] === "LAYER_PHYS" && r[3] > 0) ? INCOMPLETE : ASSUMED);
    }
    if (doc.items.some(i => i.kind === "polygon" && i.net)) doc.pcbDrawing = {annotations: {}, ...doc.pcbDrawing, sourceFill: "pour"};
    own.name(doc);
    if (stiffeners.size) notes.add("Stiffeners of the file: " + [...stiffeners].map(([what, n]) => what + (n > 1 ? " (" + n + ")" : "")).join(", "));
    if (board.flexLayers) notes.add("The board uses EasyEDA's stiffener layers, as a flexible board does, but the file does not say that it is flex. If it is, turn on Flex for the stack in the Layer stack manager and check the materials of its layers");
    for (const n of WaffleFlexTransfer.importNotes(doc, defs.list, "EasyEDA")) notes.add(n);
    notes.add("EasyEDA Pro boards are read from the published line format; check layers and footprints");
    return doc;
  }
  // EasyEDA Pro 2.x (the published format): ["PAD", id, group, net, layer, number, x, y, rotation,
  // hole ([ROUND|SLOT, w, h] or null), [shape, w, h, ...], specialPads, ...]. Older or hand-written
  // files put the shape at index 9 with the hole after it; an empty index 10 tells them apart.
  // Position, size and a custom outline are required; rotation, hole, slot and corner radius are
  // minor (read through minor(), which defaults a malformed value with a note).
  function proPad(r, map, layerOf, minor) {
    const current = Array.isArray(r[10]) && r[10].length > 0 && typeof r[10][0] === "string";
    const s = current ? r[10] : Array.isArray(r[9]) ? r[9] : [], shape = String(s[0] || "RECT").toUpperCase();
    const rawX = num(r[6]), rawY = num(r[7]), c = map([rawX, rawY]), padAngle = r4(norm(-minor(r[8])));
    let custom = null;
    if (shape === "POLYGON") {
      // EasyEDA Pro V2/V3 POLYGON pad paths are in board/footprint coordinates centered on (r[6], r[7]) and rotated by r[8].
      const rawPts = proPath(s[1], q => [q[0] * MIL, -q[1] * MIL])[0];
      if (rawPts?.length >= 3) {
        const cx = rawX * MIL, cy = -rawY * MIL;
        const pts = rawPts.map(q => A.rotate([q[0] - cx, q[1] - cy], -padAngle).map(r6));
        if (pts.length > 3 && A.same(pts[0], pts.at(-1))) pts.pop();
        if (pts.length >= 3) custom = pts;
      }
    } else if (shape === "POLY") {
      const pts = proPath(s[1], q => [r4(q[0] * MIL), r4(-q[1] * MIL)])[0];
      if (pts?.length >= 3) custom = pts;
    }
    const box = custom?.length ? A.bounds(custom) : null;
    const w = box ? r4(box[2] - box[0]) : r4(num(s[1]) * MIL), h = box ? r4(box[3] - box[1]) : r4(num(s[2] ?? s[1]) * MIL);
    if (!(w > 0 && h > 0)) return null;
    const hole = current ? (Array.isArray(r[9]) && /ROUND|SLOT|CIRCLE|RECT/i.test(String(r[9][0])) ? r[9] : null) : r.find((v, i) => i > 9 && Array.isArray(v) && /ROUND|SLOT|CIRCLE/i.test(String(v[0])));
    const hw = hole ? minor(hole[1]) : 0, hh = hole ? minor(hole[2] ?? hole[1]) : 0, radius = minor(s[3]);
    const drill = hole ? r4(Math.min(hw, hh) * MIL) : 0, l = layerOf(r[4]);
    const padLayer = drill > 0 || l === "Multi" ? "Multi" : l || "Top";
    const maskRaw = !current ? null : padLayer === "Top" ? r[17] : padLayer === "Bottom" ? r[18] : r[17] === r[18] ? r[17] : null;
    const pasteRaw = !current ? null : padLayer === "Top" ? r[19] : padLayer === "Bottom" ? r[20] : r[19] === r[20] ? r[19] : null;
    return {pad: {number: String(r[5] ?? ""), x: c[0], y: c[1], w, h, drill, angle: padAngle, layer: padLayer,
      ...(Number.isFinite(maskRaw) ? {maskExpansion: r4(maskRaw * MIL)} : {}),
      ...(Number.isFinite(pasteRaw) ? {pasteExpansion: r4(pasteRaw * MIL)} : {}),
      ...(drill > 0 && hw!==hh ? {slotLength:r4(Math.max(hw,hh)*MIL),slotAngle:r4(norm((hh>hw?90:0)-minor(r[14])))} : {}),
      ...(current && r[15] === 0 ? {plated:false} : {}), ...(custom?{poly:custom}:{}), ...(shape === "RECT" && radius>0 ? {roundrectRadiusRatio:Math.min(.5,radius/Math.min(num(s[1]),num(s[2]))) } : {}),
      shape: custom?"custom":shape === "ELLIPSE" || shape === "ROUND" || shape === "CIRCLE" ? (w === h ? "round" : "oval") : shape === "OVAL" ? "oval" : radius > 0 ? "roundrect" : "rect"}};
  }
  // A row's style: LINESTYLE and FONTSTYLE rows by name, or the same columns given in place (V3).
  function proStyles(rows, notes) {
    const styles = new Map(rows.filter(r => r[0] === "FONTSTYLE" || r[0] === "LINESTYLE").map(r => [r[1], r]));
    const of = v => Array.isArray(v) ? v : styles.get(v);
    const pen = v => { const s = of(v); if (dashed(s?.[3])) notes.add(DASHED); return {fill: !!s?.[4] && s[4] !== "none", width: r4((soft(s?.[5], 1) || 1) * U)}; };
    const font = v => { const s = of(v); if (on(s?.[9])) notes.add(STRUCK); return {size: r4((soft(s?.[5], 7) || 7) * U), family: s?.[4], italic: s?.[6], bold: s?.[7], underline: s?.[8], baseline: s?.[10], align: s?.[11]}; };
    return {pen, font, styled: v => !!of(v)};
  }
  // The corners of a RECT row, turned about its middle.
  function proRect(r) {
    const [x1, y1, x2, y2] = [r[2], r[3], r[4], r[5]].map(v => num(v)), w = Math.abs(x2 - x1), h = Math.abs(y2 - y1), c = [(x1 + x2) / 2, (y1 + y2) / 2];
    return rectPath(-w / 2, -h / 2, w, h, soft(r[6]), soft(r[7])).map(p => A.rotate(p, soft(r[8]))).map(p => [p[0] + c[0], p[1] + c[1]]);
  }
  // The direction of a Pro net flag that is not turned: a ground points down and any other supply up.
  const flagBase = net => /gnd|ground/i.test(net) ? 3 : 1;
  function proSheet(name, rows, library, notes, defs, title) {
    const doc = A.sheet("schematic", title || F().stem(name));
    doc.sourceName = name; doc.sourceEncoding = "easyeda-pro"; doc.grid = 2.54;
    const mm = p => [r4(p[0] * U), r4(-p[1] * U)], comps = new Map(), wires = new Map(), attrs = [], minor = minorNum(notes);
    const styleOf = proStyles(rows, notes), offBoard = [];
    for (const r of rows) F().guard(notes, () => {
      if (r[0] === "WIRE" || r[0] === "BUS") {
        // Read every segment before adding any, so a malformed segment skips the whole record
        // (and its net) instead of leaving earlier segments on the sheet without the net.
        const ids = [];
        for (const seg of Array.isArray(r[2]) ? r[2] : []) { const p = []; for (let i = 0; i + 1 < seg.length; i += 2) p.push(mm([num(seg[i]), num(seg[i + 1])])); if (p.length >= 2) ids.push({id: A.id(), kind: r[0]==="BUS"?"bus":"wire", points: p, ...(styleOf.styled(r[3]) ? {width: styleOf.pen(r[3]).width} : {}), ...(on(r[4]) ? {locked: true} : {})}); }
        doc.items.push(...ids);
        wires.set(String(r[1]), ids);
        if (ids.length && r.fidelity) {
          used(r.fidelity, ids[0], ids.length > 1 ? "Wire split into separate native segments." : undefined);
          r.fidelity.produced(doc, doc.items.length - ids.length);
        }
      } else if (r[0] === "TEXT" || r[0] === "POLY" || r[0] === "RECT" || r[0] === "CIRCLE" || r[0] === "ARC") {
        let item;
        if (r[0]==="TEXT") {
          const p=mm([num(r[2]),num(r[3])]);
          const font=styleOf.font(r[6]);
          item={kind:"label",x:p[0],y:p[1],angle:r4(norm(-minor(r[4]))),text:String(r[5] ?? ""),size:font.size,...painted(textPaint(font))};
        } else {
          let points, closed=true;
          if (r[0]==="POLY") {
            points=[];for(let i=0;i+1<(r[2]?.length || 0);i+=2)points.push(mm([num(r[2][i]),num(r[2][i+1])]));
            closed=!!r[3];
          } else if (r[0]==="RECT") points=proRect(r).map(mm);
          else if (r[0]==="ARC") { points=proArc(r).map(mm); closed=false; }
          else points=G().circlePoints([num(r[2]),num(r[3])],num(r[4]),chordIn(U)).map(mm);
          if(points.length>=2) item={kind:"graphic",points,closed,...styleOf.pen(r[STYLE_AT[r[0]]])};
        }
        if(item){if(on(r[SHEET_ROW_LOCK[r[0]]]))item.locked=true;item.id=A.id();doc.items.push(item);used(r.fidelity,item,r[0]==="CIRCLE"?"Circle converted to editable vertices.":r[0]==="ARC"?"Arc sampled into segments.":undefined);r.fidelity?.produced(doc,doc.items.length-1);}
      } else if (r[0] === "COMPONENT") comps.set(String(r[1]), {r, attrs: Object.assign(Object.create(null), r[7] && typeof r[7] === "object" ? r[7] : {}), pos: mm([num(r[3]), num(r[4])]), turn: num(r[5])});
      else if (r[0] === "ATTR") attrs.push(r);
    });
    for (const a of attrs) F().guard(notes, () => {
      const key = String(a[3] ?? ""), value = a[4], parent = String(a[2] ?? "");
      if (comps.has(parent)) {
        const comp = comps.get(parent);
        comp.attrs[key] = value;
        if (a.fidelity) (comp.attrRows ||= new Map()).set(key, a.fidelity);
        if (key==="Designator" || key==="Value" || key==="Name" || a[6]) (comp.display ||= new Map()).set(key,a);
      } else if (wires.has(parent) && /^NET$/i.test(key) && value) {
        const native = wires.get(parent);
        for (const w of native) w.net = String(value);
        if (a[6] && Number.isFinite(a[7]) && Number.isFinite(a[8])) {
          const p=mm([a[7],a[8]]),font=styleOf.font(a[10]);doc.items.push({id:A.id(),kind:"netlabel",x:p[0],y:p[1],text:String(value),angle:r4(norm(-minor(a[9]))),...(styleOf.styled(a[10])?{size:font.size,...painted(textPaint(font))}:{})});
          a.fidelity?.produced(doc,doc.items.length-1);
        }
        if (native.length) used(a.fidelity, native[0]);
      }
    });
    for (const {r, attrs: at, attrRows, display, pos: p, turn} of comps.values()) {
      const mirror=!!r[6], angle=r4(norm((mirror?1:-1)*turn)), lock = on(r[8]) ? {locked: true} : {};
      // Pro 2.x names the symbol through the component's Device (project.json devices) or a Symbol
      // attribute; older files name it in the COMPONENT row ("<symbol>.<part>").
      const device = proDevice(library, at.Device);
      const symKey = String(at.Symbol || device?.attributes?.Symbol || String(r[2] || "").split(".")[0]);
      const sym = library.symbols.get(symKey) || library.symbols.get(String(r[2] || "").split(".")[0]);
      const netName = at["Global Net Name"] || at.Name || "";
      if (sym?.type === "frame") { if (r.fidelity) r.fidelity.omission = "Drawing frame omitted."; notes.add("Drawing frames omitted"); continue; }
      if (sym?.type === "netflag" || /^(gnd|vcc|power)/i.test(String(at["Symbol Type"] || ""))) {
        if (netName) { doc.items.push({id: A.id(), kind: "power", x: p[0], y: p[1], text: String(netName), style: flagBase(netName) === 3 ? "gnd" : "bar", direction: ((flagBase(netName) - Math.round(angle / 90)) % 4 + 4) % 4, ...lock});
          r.fidelity?.produced(doc, doc.items.length - 1);
          used(sym?.meta, doc.items.at(-1), "Symbol type mapped to a native net flag.");
          used(r.fidelity, doc.items.at(-1), "Net flag redrawn as a native power port."); used(attrRows?.get(at["Global Net Name"] ? "Global Net Name" : "Name"), doc.items.at(-1));
        }
        continue;
      }
      if (sym?.type === "netport") {
        if (netName) { doc.items.push({id: A.id(), kind: "offsheet", x: p[0], y: p[1], text: String(netName), angle, ...lock}); r.fidelity?.produced(doc, doc.items.length - 1); used(r.fidelity, doc.items.at(-1)); used(attrRows?.get(at["Global Net Name"] ? "Global Net Name" : "Name"), doc.items.at(-1)); }
        continue;
      }
      if (!sym) { if (r.fidelity) r.fidelity.omission = "Referenced library symbol is missing."; notes.add("Components whose symbol is not in the project file omitted"); continue; }
      const {geo, text} = proSymbol(sym, notes);
      if (sym.type === "short") {
        const points = geo.pins.map(q => A.world([q.x, q.y], {x: p[0], y: p[1], angle, mirror}).map(r4));
        if (points.length < 2) continue;
        doc.items.push({id: A.id(), kind: "wire", points, ...lock});
        r.fidelity?.produced(doc, doc.items.length - 1);
        used(sym.meta, doc.items.at(-1), "Symbol type mapped to a wire.");
        used(r.fidelity, doc.items.at(-1), "Short symbol redrawn as a wire that joins its nets.");
        continue;
      }
      const ref = String(at.Designator || "U?").replace(/\.\d+$/, ""), value = proText(at.Value ?? at.Name ?? device?.attributes?.Value ?? device?.attributes?.Name ?? device?.title ?? "", at, device);
      const fpName = String(at["Footprint Name"] || library.footprints.get(String(at.Footprint || device?.attributes?.Footprint || ""))?.title || "");
      const def = defs.add({id: A.id(), name: sym.title || symKey, category: "EasyEDA symbols", prefix: ref.replace(/[?\d]+$/, "") || "U", value, symbol: geo, ...drawing(text),
        footprintName: fpName, parameters: {}, sourceName: name}, JSON.stringify([symKey, fpName]));
      const item = /** @type {any} */ ({id: A.id(), kind: "part", def: def.id, ref, value, link: "easyeda-" + ref, pinNets: {}, x: p[0], y: p[1], angle, ...lock});
      if (mirror) item.mirror = true;
      for(const [key,a] of display || []) {
        const field=key==="Designator"?"ref":key===(at.Value!=null?"Value":"Name")?"value":"", font=styleOf.font(a[10]), turn=-minor(a[9]);
        let spot=null;
        if(Number.isFinite(a[7]) && Number.isFinite(a[8])) {
          const q=mm([a[7],a[8]]), local=A.rotate([q[0]-p[0],q[1]-p[1]],-angle);
          spot=[r4(mirror?-local[0]:local[0]),r4(local[1])];
        }
        if(a[5] && a[6] && field==="ref")notes.add(KEY_SHOWN);
        if(!field && a[6] && spot) {
          F().put(item.paramShow ||= {},key,true);
          F().put((item.schPaint ||= {}).parameters ||= {},key,{...textPaint(font,1),angle:r4(norm(turn-angle)),at:spot,text:proText(a[4],at,device),...(a[5]?{caption:key}:{})});
        }
        if(!field)continue;
        if(a[6]!=null)item[field==="ref"?"showRef":"showValue"]=!!a[6];
        if(spot)item[field+"At"]=spot;
        const caption=field==="value" && a[5] && a[6], paint=textPaint(font,turn) || (styleOf.styled(a[10]) || caption) && textPaint(font,1);
        if(paint)(item.schPaint ||= {})[field]={...paint,angle:r4(norm(turn-angle)),...(caption?{caption:key}:{})};
      }
      if (attributesOf(item, at, device, attrRows)) offBoard.push(ref);
      if (geo.parts > 1) item.unit = Math.max(1, Math.min(geo.parts, sym.units?.get(String(r[2])) || +(/(?:^|\.)(\d+)$/.exec(String(r[2] || ""))?.[1] || 1)));
      doc.items.push(item);
      if (r.fidelity) {
        r.fidelity.produced(doc, doc.items.length - 1);
        used(r.fidelity, item);
        used(sym.header, def, "Library metadata supplied a symbol definition.");
        used(sym.meta, def, "Symbol title and type supplied by the project metadata.");
        if (device) used(library.deviceRecords?.get(String(at.Device)), item, "Selected device fields supplied the native component.");
        if (attrRows) {
          const fields = ["Designator", at.Value ? "Value" : "Name", "Footprint Name"];
          if (device) fields.push("Device");
          if (at.Symbol && library.symbols.get(String(at.Symbol)) === sym) fields.push("Symbol");
          for (const key of fields) if (at[key]) used(attrRows.get(key), item, "Attribute applied to the native component.");
        }
      }
    }
    if (offBoard.length) notes.add(OFF_BOARD + offBoard.join(", "));
    notes.add("EasyEDA Pro schematics are read from the published line format; check symbols and net labels");
    return doc;
  }
  // ["ARC", id, start, a point on the arc, end, style] on a sheet or symbol.
  const proArc = r => G().arc3([num(r[2]), num(r[3])], [num(r[4]), num(r[5])], [num(r[6]), num(r[7])], chordIn(U));
  // A pin's type is its "Pin Type" attribute; older files number it in the PIN row.
  const PIN_TYPE = {IN: 0, BI: 1, OUT: 2, PASSIVE: 4, UNDEFINED: 4, POWER: 7};
  // The marks of a pin, as the file writes them.
  const PIN_SHAPE = {NONE: {}, CLOCK: {clock: true}, INVERTED: {inverted: true}, INVERTED_CLOCK: {clock: true, inverted: true}};
  const pinShape = r => String(r[9] || "NONE").trim().toUpperCase().replace(/[ -]/g, "_");
  const pinType = (at, code) => pick(PIN_TYPE, String(at["Pin Type"] || "").toUpperCase(), null) ?? pick(ELECTRIC, code, null);
  // A Pro symbol; ["PART", "<name>.<n>", ...] rows start gate n of a multi-part symbol.
  function proSymbol(sym, notes) {
    const map = p => [r4(p[0] * U), r4(-p[1] * U)], shapes = [], pins = [], text = [], pinAttrs = new Map(), minor = minorNum(notes);
    const partOf = v => { const m = /\.(\d+)$/.exec(String(v || "")); return m ? Math.min(64, +m[1]) : 0; };
    const parts = Math.max(1, ...sym.rows.filter(r => r[0] === "PART").map(r => partOf(r[1])));
    let part = 0;
    const attrSources = sym.reported ? new Map() : null, visible = new Set();
    for (const r of sym.rows) if (r[0] === "ATTR" && r[2]) { if (!pinAttrs.has(String(r[2]))) pinAttrs.set(String(r[2]), Object.create(null)); pinAttrs.get(String(r[2]))[String(r[3])] = r[4];
      if (r[6]) visible.add(String(r[2]) + "\u001f" + r[3]);
      if (attrSources && r.fidelity) attrSources.set(String(r[2]) + "\u001f" + r[3], r.fidelity);
    }
    const styleOf = proStyles(sym.rows, notes), pen = r => styleOf.pen(r[STYLE_AT[r[0]]]);
    const tag = () => parts > 1 && part > 0 ? {part} : {};
    for (const r of sym.rows) F().guard(notes, () => {
      if (r[0] === "PART") { part = partOf(r[1]); if (part) used(r.fidelity); return; }
      const n0 = shapes.length, p0 = pins.length, t0 = text.length;
      if (r[0] === "PIN") {
        // The connection point is required; the length and angle only draw the pin line.
        const c = [num(r[4]), num(r[5])], len = minor(r[6]), a = minor(r[7]) * Math.PI / 180, inner = [c[0] + len * Math.cos(a), c[1] + len * Math.sin(a)];
        const at = pinAttrs.get(String(r[1])) || {}, hot = map(c);
        const shows = (...keys) => keys.some(key => visible.has(String(r[1]) + "\u001f" + key));
        addPin({pins, shapes, text}, {x: hot[0], y: hot[1], number: String(at["Pin Number"] ?? at.NUMBER ?? ""), name: String(at["Pin Name"] ?? at.NAME ?? ""), hidden: r[2]===0, electrical: pinType(at, r[3]) ?? 4, ...PIN_SHAPE[pinShape(r)]},
          map(inner), [-Math.cos(a), Math.sin(a)], shows("Pin Name", "NAME"), shows("Pin Number", "NUMBER"));
      } else if (r[0] === "RECT") {
        shapes.push({kind: "path", style: "body", points: proRect(r).map(map), closed: true, ...pen(r)});
      } else if (r[0] === "TEXT") {
        const c = map([num(r[2]), num(r[3])]), font = styleOf.font(r[6]), turn = r4(norm(-minor(r[4]))), paint = textPaint(font);
        if (r[5]) shapes.push({kind: "text", style: "body", x: c[0], y: c[1], text: String(r[5]), size: font.size, ...(turn && {angle: turn}), ...(paint && {schPaint: {...paint, angle: turn}})});
      } else if (r[0] === "POLY") {
        const a = Array.isArray(r[2]) ? r[2] : [], p = [];
        for (let i = 0; i + 1 < a.length; i += 2) p.push(map([num(a[i]), num(a[i + 1])]));
        if (p.length >= 2) shapes.push({kind: "path", style: "body", points: p, closed: !!r[3], ...pen(r)});
      } else if (r[0] === "CIRCLE") { const c = map([num(r[2]), num(r[3])]); shapes.push({kind: "circle", style: "body", x: c[0], y: c[1], r: r4(num(r[4]) * U), ...pen(r)}); }
      else if (r[0] === "ARC") shapes.push({kind: "path", style: "body", points: proArc(r).map(map), closed: false, ...pen(r), fill: false});
      if (r.fidelity) {
        const target = pins[p0] || shapes[n0];
        if (target) used(r.fidelity, target, r[0] === "PIN" && pinType(pinAttrs.get(String(r[1])) || {}, r[3]) == null ? "Unspecified electrical pin type." : r[0] === "PIN" && !Object.hasOwn(PIN_SHAPE, pinShape(r)) ? "The pin's own shape is not kept." : r[0] === "ARC" ? "Arc sampled into segments." : undefined);
        if (pins[p0] && attrSources) for (const key of ["Pin Number", "NUMBER", "Pin Name", "NAME", "Pin Type"]) used(attrSources.get(String(r[1]) + "\u001f" + key), pins[p0]);
      }
      for (let i = n0; i < shapes.length; i++) Object.assign(shapes[i], tag());
      for (let i = p0; i < pins.length; i++) Object.assign(pins[i], tag());
      for (let i = t0; i < text.length; i++) Object.assign(text[i], tag());
    });
    return {geo: parts > 1 ? {shapes, pins, parts} : {shapes, pins}, text};
  }
  function proLibrary(files, io, evidence, notes) {
    const symbols = new Map(), footprints = new Map();
    let meta = {};
    const pj = [...files.keys()].find(k => /(^|\/)project\.json$/i.test(k));
    if (pj) try { meta = JSON.parse(io.utf8(files.get(pj))) || {}; } catch { // silent: probe. The note says what is missing without it.
      notes.add("The project's list of parts and sheets (project.json) is damaged. Names and part details that only it holds are missing");
    }
    const metaRecords = evidence && {symbols: new Map(), footprints: new Map(), devices: new Map()};
    if (metaRecords && pj) {
      for (const [field, values] of Object.entries(meta || {})) {
        const group = Object.hasOwn(metaRecords, field) && metaRecords[field];
        const locator = pj + "#$[" + JSON.stringify(field) + "]";
        if (!group || !values || typeof values !== "object") {
          const record = evidence.row("project field", locator);
          if (field === "pcbs" || field === "schematics") used(record, null, "The names of the boards and sheets are kept, in one project.");
          continue;
        }
        for (const key of Object.keys(values)) group.set(key, evidence.row("project " + field, locator + "[" + JSON.stringify(key) + "]"));
      }
    }
    for (const [k, bytes] of files) {
      const m = /(?:^|\/)(SYMBOL|FOOTPRINT)\/([^/]+)\.(esym|efoo)$/i.exec(k);
      if (!m) continue;
      const rows = lines(io.utf8(bytes), evidence, notes, k), key = m[2], header = rows.find(r => r[0] === "HEAD"), head = header?.[1] || {};
      const info = pick((m[1].toUpperCase() === "SYMBOL" ? meta.symbols : meta.footprints), key, null) || {};
      const group = m[1].toUpperCase() === "SYMBOL" ? "symbols" : "footprints";
      const entry = {rows, title: info.title || head.title || key, type: proType(info.type ?? head.symbolType)};
      if (evidence) Object.assign(entry, {reported: true, header: (!info.title && head.title || info.type == null && head.symbolType != null) ? header?.fidelity : null,
        meta: info.title || info.type != null ? metaRecords[group].get(key) : null});
      (m[1].toUpperCase() === "SYMBOL" ? symbols : footprints).set(key, entry);
    }
    const devices = new Map();
    if (meta.devices && typeof meta.devices === "object") for (const [k, v] of Object.entries(meta.devices)) if (v && typeof v === "object") devices.set(k, v);
    return {symbols, footprints, devices, deviceRecords: metaRecords?.devices, pcbs:meta.pcbs, schematics:meta.schematics};
  }
  // Pro symbol types are numbers since 2.x: 2 component, 18 net flag (power/ground), 19 net port, 20 drawing frame,
  // 22 short symbol (joins the nets on its pins).
  const PRO_TYPE = {18: "netflag", 19: "netport", 20: "frame", 22: "short"};
  const proType = t => { const v = String(t ?? "").toLowerCase(); return pick(PRO_TYPE, v, v); };
  const proDevice = (library, id) => id != null && library.devices?.get(String(id)) || null;
  // Pro attribute values may be references to another attribute: "={Manufacturer Part}".
  function proText(v, at, device) {
    const m = /^=\{([^{}]+)\}$/.exec(String(v ?? "").trim());
    if (!m) return String(v ?? "");
    // The Device attribute holds the device's id; its text is the device's name.
    const ref = m[1] === "Device" && device?.title || (at?.[m[1]] ?? device?.attributes?.[m[1]]);
    return ref == null || /^=\{/.test(String(ref)) ? "" : String(ref);
  }

  // The sheets and boards of a V3 or V4 record log. An .eprj3 folder names a sheet or board by its file.
  function readLog(name, members, evidence, notes, defs, documents, sheetIds) {
    const log = WaffleEasyEDALog.documents(members, evidence), of = type => log.documents.filter(d => d.type === type);
    const entries = type => new Map(of(type).map(d => [d.uuid, {rows: d.rows, title: String(d.meta.title || d.uuid), type: proType(d.meta.docType),
      units: d.units, reported: !!evidence, meta: d.record}]));
    const library = {symbols: entries("SYMBOL"), footprints: entries("FOOTPRINT"), devices: new Map(of("DEVICE").map(d => [d.uuid, d.meta])),
      deviceRecords: new Map(of("DEVICE").map(d => [d.uuid, d.record]))};
    if (log.grouped) notes.add(GROUPS, log.grouped);
    const titled = d => !/\.(esch2|epcb2)$/i.test(name) && d.meta.title || F().stem(name);
    for (const d of of("PCB")) documents.push(Object.assign(proBoard(name, d.rows, library, notes, defs, evidence), {name: String(titled(d))}));
    for (const d of of("SCH_PAGE").sort((a, b) => soft(a.meta.zIndex) - soft(b.meta.zIndex))) { documents.push(proSheet(name, d.rows, library, notes, defs, String(titled(d)))); sheetIds.push(d.uuid); }
    if (!documents.length) notes.add("EasyEDA simulation pages, panels and libraries are not imported");
    if (log.unreadable) notes.add(DAMAGED);
  }
  // Split embedded DOCTYPE FOOTPRINT/SYMBOL sections into a per-document library overlay ahead of PCB/SCH.
  function splitProSections(rows, baseLibrary) {
    const sections = []; let cur = null;
    for (const r of rows) {
      if (r[0] === "DOCTYPE") sections.push(cur = {type: String(r[1] || "").toUpperCase(), rows: [r]});
      else (cur || (sections.push(cur = {type: "", rows: []}), cur)).rows.push(r);
    }
    const footprints = new Map(baseLibrary.footprints), symbols = new Map(baseLibrary.symbols), mainRows = [];
    let mainType = "", overlaid = false;
    for (const sec of sections) {
      if (sec.type === "FOOTPRINT" || sec.type === "SYMBOL") {
        const header = sec.rows.find(r => r[0] === "HEAD"), head = header?.[1] || {}, target = sec.type === "FOOTPRINT" ? footprints : symbols;
        const entry = {rows: sec.rows, title: String(head.title || head.uuid || head.id || ""), type: proType(head.symbolType), reported: !!header?.fidelity, header: header?.fidelity || null};
        for (const k of [head.uuid, head.id]) if (k != null && String(k)) { target.set(String(k), entry); overlaid = true; }
      } else { if (!mainType && sec.type) mainType = sec.type; mainRows.push(...sec.rows); }
    }
    return {type: mainType, rows: mainRows, library: overlaid ? {...baseLibrary, footprints, symbols} : baseLibrary};
  }
  // The tables of this edition for its writer (export-easyeda-pro.js).
  const tables = {U, MIL, ownName, flagBase, partFields: PART_FIELDS, locks: {proSheet: SHEET_ROW_LOCK, proBoard: PRO_LOCK}, proLayer: writeLayers(PRO_LAYER, 14, {Outline: 11}),
    pinShape: pin => Object.keys(PIN_SHAPE).find(k => !PIN_SHAPE[k].clock === !pin.clock && !PIN_SHAPE[k].inverted === !pin.inverted)};
  return {proBoard, proSheet, proLibrary, readLog, splitProSections, lines, tables};
})();
