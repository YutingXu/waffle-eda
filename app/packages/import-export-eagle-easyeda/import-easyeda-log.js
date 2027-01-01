"use strict";
// EasyEDA Pro V3 and V4 source, from EasyEDA's published format (github.com/easyeda/easyeda-format-skill).
//
// The .epru member of an .epro2 archive and the .esch2 and .epcb2 files of an .eprj3 folder hold one
// append-only log, a record a line:
//   {"type":"LINE","id":"a904c24b28bce4db","ticket":7}||{"startX":0,"startY":0,…}|
// A DOCHEAD record starts a document (a sheet, board, symbol, footprint or device). An edit appends the
// record again and a deletion appends it empty, so documents() first replays the log. It then returns the
// records as the positional rows of the V2 line format, which import-easyeda.js reads for both generations.
globalThis.WaffleEasyEDALog = (() => {
  // Editor state and log bookkeeping: nothing here is part of the design, so the import report omits it.
  const STATE = new Set(["META", "ELE_PLACEHOLDER", "META_PLACEHOLDER", "EDIT_HEAD", "ACTIVE_LAYER", "PREFERENCE", "PRIMITIVE", "CANVAS"]);
  const LIBRARY = {SYMBOL: "project symbols", FOOTPRINT: "project footprints", DEVICE: "project devices"};
  const json = text => {
    try { return JSON.parse(text); }
    catch { return undefined; } // silent: probe. The callers count a record that does not parse.
  };
  // A keyed id is a JSON array: ["LAYER", 1], ["PAD_NET", component, pad number, pad].
  const keys = id => { const k = json(id); return Array.isArray(k) ? k.slice(1) : []; };
  const flag = v => v == null ? null : +!!v;
  // V2 LINESTYLE and FONTSTYLE rows, given inline.
  const lineStyle = d => [null, null, null, d.strokeStyle, /^none$/i.test(d.fillStyle ?? "none") || d.fillColor === "none" ? "" : d.fillColor, d.strokeWidth];
  const fontStyle = d => [null, null, null, null, d.fontFamily, d.fontSize, d.italic, d.bold, d.underline, d.strikeout, d.vAlign, d.hAlign];
  const lock = d => +!!d.locked;

  // A record replaces the one with its id by the larger ticket (a logical clock), then the larger client id,
  // then its place in the log.
  function replay(members) {
    const documents = new Map();
    let unreadable = 0;
    for (const {text, member} of members) {
      let doc = null, client = "", number = 0;
      for (const raw of text.split("\n")) {
        const line = raw.trim(), split = line.indexOf("}||");
        number++;
        if (!line) continue;
        const body = line.slice(split + 3).replace(/\|$/, ""), head = json(line.slice(0, split + 1)), data = body ? json(body) : null;
        if (typeof head?.type !== "string" || Array.isArray(head) || typeof data !== "object" || Array.isArray(data)) { unreadable++; continue; }
        if (head.type === "DOCHEAD") {
          const uuid = String(data?.uuid ?? "");
          client = String(data?.client ?? "");
          doc = documents.get(uuid);
          if (!doc) documents.set(uuid, doc = {type: String(data?.docType ?? ""), uuid, records: new Map()});
          continue;
        }
        if (!doc) { unreadable++; continue; }
        const id = String(head.id ?? head.type), ticket = Number(head.ticket) || 0, old = doc.records.get(id);
        if (old && (ticket < old.ticket || ticket === old.ticket && client < old.client)) continue;
        // A centre arc (CARC) holds the fields of an ARC, and a round ellipse (a pin-1 dot) is a circle.
        const round = head.type === "ELLIPSE" && data && Math.abs(data.radiusX) === Math.abs(data.radiusY);
        doc.records.set(id, {type: head.type === "CARC" ? "ARC" : round ? "CIRCLE" : head.type, id, ticket, client, data: round ? {...data, radius: data.radiusX} : data, object: (member ? member + "#" : "") + "line " + number});
      }
    }
    return {documents: [...documents.values()].filter(d => d.records.get("DELETE_DOC")?.data?.isDelete !== true), unreadable};
  }

  // Sheets and symbols, in 0.01 inch. Y points down unless the record says "up", as an .eprj3 file may;
  // the V2 rows point up. Rotations are counter-clockwise either way.
  const SHEET = {
    TEXT: (d, y) => [d.x, y(d.y), d.rotation, d.value, fontStyle(d), lock(d)],
    POLY: (d, y) => [(Array.isArray(d.points) ? d.points : []).flatMap(p => [p?.x, y(p?.y)]), +!!d.closed, lineStyle(d), lock(d)],
    RECT: (d, y) => [d.dotX1, y(d.dotY1), d.dotX2, y(d.dotY2), d.radiusX, d.radiusY, d.rotation, lineStyle(d), lock(d)],
    CIRCLE: (d, y) => [d.centerX, y(d.centerY), Math.abs(d.radius), lineStyle(d), lock(d)],
    ARC: (d, y) => [d.startX, y(d.startY), d.referX, y(d.referY), d.endX, y(d.endY), lineStyle(d), lock(d)],
    PIN: (d, y) => [d.display === false ? 0 : 1, null, d.x, y(d.y), d.length, d.rotation, null, d.pinShape],
    COMPONENT: (d, y) => [d.partId, d.x, y(d.y), d.rotation, +!!d.isMirror, d.attrs, lock(d)],
    ATTR: (d, y) => [d.parentId, d.key, d.value, flag(d.keyVisible), flag(d.valueVisible), d.x, y(d.y), d.rotation, d.fontSize ? fontStyle(d) : null]
  };
  function sheetRows(doc, row) {
    const records = [...doc.records.values()].filter(r => r.data), groups = new Map(), pens = new Map();
    // A wire is a WIRE record and LINE records that name it, one a segment. Segments that follow one
    // another become one path, as V2 stores them.
    for (const {type, data: d} of records) if (type === "LINE") {
      const y = upward(d), a = [d.startX, y(d.startY)], b = [d.endX, y(d.endY)], paths = groups.get(d.lineGroup) || [], last = paths.at(-1);
      if (last && last.at(-2) === a[0] && last.at(-1) === a[1]) last.push(...b); else paths.push([...a, ...b]);
      groups.set(d.lineGroup, paths);
      if (d.strokeWidth || d.strokeStyle) pens.set(d.lineGroup, lineStyle(d));
    }
    // A symbol's records name their part; the V2 rows follow their PART row, and parts count from 1.
    const units = new Map(records.filter(r => r.type === "PART").map((r, i) => [r.id, i + 1]));
    const order = r => units.get(r.type === "PART" ? r.id : r.data.partId) || 0;
    if (units.size > 1) records.sort((a, b) => order(a) - order(b) || +(b.type === "PART") - +(a.type === "PART"));
    const rows = [];
    for (const r of records) {
      if (r.type === "LINE") { if (!doc.records.get(r.data.lineGroup)?.data) row(r, null, "The wire of this line is not in the file."); }
      else if (r.type === "WIRE" || r.type === "BUS") rows.push(row(r, [r.id, groups.get(r.id) || [], pens.get(r.id) || null, lock(r.data)]));
      else if (r.type === "PART") rows.push(row(r, ["." + units.get(r.id)]));
      else rows.push(row(r, Object.hasOwn(SHEET, r.type) && [r.id, ...SHEET[r.type](r.data, upward(r.data))]));
    }
    return {rows, units};
  }
  const upward = d => d.yAxisDirection === "up" ? y => y : y => typeof y === "number" ? -y : y;

  // Boards and footprints, in mil with Y up, as in V2.
  const shapeOf = p => p?.padType === "POLYGON" ? ["POLYGON", p.path] : [String(p?.padType || "RECT"), p?.width, p?.height, p?.radius];
  const BOARD = {
    LINE: d => [0, d.netName, d.layerId, d.startX, d.startY, d.endX, d.endY, d.width, lock(d)],
    ARC: d => [0, d.netName, d.layerId, d.startX, d.startY, d.endX, d.endY, d.angle, d.width, lock(d)],
    VIA: d => [0, d.netName, d.ruleName, d.centerX, d.centerY, d.holeDiameter, d.viaDiameter, d.viaType, d.topSolderExpansion, d.bottomSolderExpansion, lock(d), d.unusedInnerLayers],
    PAD: d => [0, d.netName, d.layerId, d.num, d.centerX, d.centerY, d.padAngle, d.hole && [d.hole.holeType, d.hole.width, d.hole.height], shapeOf(d.defaultPad),
      d.specialPad, d.padOffsetX, d.padOffsetY, d.relativeAngle, d.plated === false ? 0 : 1, d.padType,
      d.topSolderExpansion, d.bottomSolderExpansion, d.topPasteExpansion, d.bottomPasteExpansion, lock(d), d.connectMode, null, null, null, d.unusedInnerLayers],
    POLY: d => [0, d.netName, d.layerId, d.width, d.path, lock(d)],
    FILL: d => [0, d.netName, d.layerId, d.width, d.fillStyle, d.path, lock(d)],
    POUR: d => [0, d.netName, d.layerId, d.width, d.name, d.order, d.path, d.pourType, d.keepIsland, lock(d)],
    REGION: d => [0, d.layerId, d.lineWidth ?? .2, d.ruleType, d.path, lock(d)],
    STRING: d => [0, d.layerId, d.x, d.y, d.text, d.fontFamily, d.fontSize, d.strokeWidth, d.bold, d.italic, d.origin, d.angle, d.reverse, d.expansion, d.mirror, lock(d)],
    COMPONENT: d => [0, d.layerId, d.x, d.y, d.angle, d.attrs, lock(d)],
    ATTR: d => [0, d.parentId, d.layerId, d.x, d.y, d.key, d.value, flag(d.keyVisible), flag(d.valueVisible), d.fontFamily, d.fontSize, d.strokeWidth, d.bold, d.italic, d.origin, d.angle, d.reverse, d.expansion, d.mirror],
    FPC_FILL: d => [0, d.layerId, d.material, d.thickness, d.path, lock(d)]
  };
  function boardRows(doc, row) {
    const rows = [];
    for (const r of doc.records.values()) if (r.data) {
      if (r.type === "LAYER") rows.push(row(r, [r.data.layerId ?? keys(r.id)[0], r.data.layerType, r.data.layerName, +!!r.data.use]));
      else if (r.type === "LAYER_PHYS") rows.push(row(r, [keys(r.id)[0], r.data.material, r.data.thickness, r.data.permittivity, r.data.lossTangent, 0, r.data.zIndex]));
      else if (r.type === "PAD_NET") { const [component, number, pad] = keys(r.id); rows.push(row(r, [component, number, r.data.padNet, pad])); }
      else if (r.type === "RULE") {
        const [kind, name] = keys(r.id), rc = r.data.ruleContext || {};
        const on = /^(DISABLED|CLOSE|OFF)$/i.test(String(r.data.ruleState || "")) || r.data.enabled === false ? 0 : 1;
        let v2 = null;
        if (kind === "SAFE" && Array.isArray(rc.safeSpacing)) {
          const mat = rc.safeSpacing.filter(s => s && s.isOpen !== false && Array.isArray(s.content)).flatMap(s => s.content);
          if (mat.length) v2 = ["1", name || "Default", on, [rc.unit || "mm", mat]];
        } else if (kind === "OTHER" && typeof rc.holeClearance === "number" && rc.holeClearance > 0) {
          v2 = ["2", name || "otherClearance", on, {unit: rc.unit || "mm", holeClearance: rc.holeClearance}];
        } else if (kind === "TRACK") {
          const tr = rc.track, open = tr ? tr.isOpen !== false : true;
          const ws = (Array.isArray(tr?.content) ? tr.content : []).map(c => c?.stroMin).filter(v => typeof v === "number" && v > 0);
          const minW = ws.length ? Math.min(...ws) : (typeof rc.stroMin === "number" && rc.stroMin > 0 ? rc.stroMin : typeof rc.minWidth === "number" && rc.minWidth > 0 ? rc.minWidth : 0);
          if (minW > 0) v2 = ["3", name || "Default", open ? on : 0, [rc.unit || "mm", minW]];
        } else if (kind === "RADIUS" || kind === "VIA") {
          const d = rc.minRadius > 0 ? rc.minRadius : rc.viaDrillMin > 0 ? rc.viaDrillMin : rc.drillMin > 0 ? rc.drillMin : 0;
          if (d > 0) v2 = ["4", name || "viaSize", on, [rc.unit || "mm", d]];
        }
        rows.push(row(r, v2));
      }
      else rows.push(row(r, Object.hasOwn(BOARD, r.type) && [r.id, ...BOARD[r.type](r.data)]));
    }
    return {rows, units: null};
  }

  // members: [{text, member}]. Each document comes back as {type, uuid, meta, rows, units, record}. The
  // report counts library records only for the kinds of document in the log: a sheet file carries its
  // parts' footprints and a board file their symbols, which nothing there places.
  function documents(members, evidence) {
    const log = replay(members), has = type => log.documents.some(d => d.type === type);
    const reported = {SYMBOL: has("SCH_PAGE"), FOOTPRINT: has("PCB"), DEVICE: true, SCH_PAGE: true, PCB: true};
    const grouped = log.documents.filter(d => Object.hasOwn(reported, d.type) && reported[d.type]).flatMap(d => [...d.records.values()]).filter(r => r.data?.groupId && r.data.groupId !== "0").length;
    return {unreadable: log.unreadable, grouped, documents: log.documents.map(doc => {
      const report = !!evidence && Object.hasOwn(reported, doc.type) && reported[doc.type];
      // A record without a V2 row is still counted, as unsupported. An attribute without a value holds nothing.
      const row = (r, values, omission) => {
        const fidelity = report && !STATE.has(r.type) && !(r.type === "ATTR" && (r.data.value ?? "") === "") ? evidence.row(r.type, r.object) : null;
        if (fidelity && omission) fidelity.omission = omission;
        return values && Object.assign([r.type, ...values], fidelity && {fidelity});
      };
      const read = doc.type === "SCH_PAGE" || doc.type === "SYMBOL" ? sheetRows : doc.type === "PCB" || doc.type === "FOOTPRINT" ? boardRows : () => ({rows: [], units: null});
      const {rows, units} = read(doc, row), meta = doc.records.get("META");
      return {type: doc.type, uuid: doc.uuid, meta: meta?.data || {}, units, rows: rows.filter(Boolean),
        record: report && meta && Object.hasOwn(LIBRARY, doc.type) ? evidence.row(LIBRARY[doc.type], meta.object) : null};
    })};
  }
  // A V3 source file starts with a record rather than a V2 row or a Standard document.
  const handles = text => /^\{[^\n]*\}\|\|/.test(text);
  return {documents, handles};
})();
