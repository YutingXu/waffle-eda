"use strict";
// Independent schematic readers and comparison oracle (tests/e2e/sch-oracle.cjs).
//
// No app/ code. Uses altium-oracle.cjs (MS-CFB), kicad-oracle.cjs (S-expressions),
// census-eagle.cjs (XML) and sch-shared.cjs to read exported Altium .SchDoc, KiCad .kicad_sch and
// Eagle .sch files into a neutral representation:
//   {format, sheets, components, wires, labels, powerPorts, junctions, nets, issues}
// Coordinates are millimetres with Y down (Waffle's neutral frame). `issues` lists what the file
// gets wrong on its own (a truncated record, a <pinref> naming no pin or a pin off its net).

const O = require("./altium-oracle.cjs");
const K = require("./kicad-oracle.cjs");
const E = require("./census-eagle.cjs");
const {u8s, isCfb, altiumFrames, altiumText, altiumBinaryPin, altiumOwners, placeWorld, kicadPlace} = require("./sch-shared.cjs");

const isL = Array.isArray;
const textOf = b => (typeof b === "string" ? b : new TextDecoder("utf-8").decode(b)).replace(/^\uFEFF/, "");
const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
const near = (a, b, t = 0.05) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= t;

// ------------------------------------------------------------------ connectivity (union-find)

function ptOnSeg(p, a, b, tol = 0.02) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  if (l2 < 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]) <= tol;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy) <= tol;
}

function buildNets(sheets, {globalNetNames = false, sheetLinks = []} = {}) {
  // Each sheet has {name, components, wires, labels, powerPorts, junctions, ports}.
  const parent = [];
  const make = () => { const id = parent.length; parent.push(id); return id; };
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };

  const globalLabels = new Map();
  const sheetPortNodes = new Map(); // sheetKey -> Map<portName, nodeId[]>
  const pinNodes = []; // {id, label}

  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const sh = sheets[sIdx];
    const pts = []; // {x, y, id}
    const bucket = new Map();
    const keyOf = (x, y) => Math.round(x * 50) + "," + Math.round(y * 50);
    const nodeAt = (x, y) => {
      const kx = Math.round(x * 50), ky = Math.round(y * 50);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        for (const p of bucket.get((kx + dx) + "," + (ky + dy)) || []) {
          if (Math.hypot(p.x - x, p.y - y) <= 0.02) return p.id;
        }
      }
      const id = make(), rec = {x, y, id};
      pts.push(rec);
      const k = keyOf(x, y);
      if (!bucket.has(k)) bucket.set(k, []);
      bucket.get(k).push(rec);
      return id;
    };

    const wireIds = [];
    for (const w of sh.wires || []) {
      const ps = w.points || [];
      if (!ps.length) continue;
      const first = nodeAt(ps[0][0], ps[0][1]);
      for (let i = 1; i < ps.length; i++) union(first, nodeAt(ps[i][0], ps[i][1]));
      wireIds.push({points:ps, id:first, net:w.net || ""});
      if (w.net) {
        const nk = (globalNetNames || sh.globalNames) ? "G:" + w.net : "S" + sIdx + ":" + w.net;
        if (!globalLabels.has(nk)) globalLabels.set(nk, []);
        globalLabels.get(nk).push(first);
      }
    }

    const attachPoint = (x, y) => {
      const id = nodeAt(x, y);
      for (const w of wireIds) {
        for (let i = 1; i < w.points.length; i++) {
          if (ptOnSeg([x, y], w.points[i - 1], w.points[i])) { union(id, w.id); break; }
        }
      }
      return id;
    };

    for (const j of sh.junctions || []) attachPoint(j.x, j.y);

    const shLabels = new Map();
    const regName = (map, name, id) => {
      if (!name) return;
      if (!map.has(name)) map.set(name, []);
      map.get(name).push(id);
    };

    for (const l of sh.labels || []) {
      const id = attachPoint(l.x, l.y);
      if (l.endX != null && l.endY != null) union(id, attachPoint(l.endX, l.endY));
      if (l.global || globalNetNames) regName(globalLabels, "G:" + l.text, id);
      else if (l.kind === "port") {
        if (!sheetPortNodes.has(sIdx)) sheetPortNodes.set(sIdx, new Map());
        regName(sheetPortNodes.get(sIdx), l.text, id);
      } else regName(shLabels, l.text, id);
    }

    for (const pw of sh.powerPorts || []) {
      const id = attachPoint(pw.x, pw.y);
      regName(globalLabels, "P:" + pw.text, id);
      regName(globalLabels, "G:" + pw.text, id);
    }

    for (const c of sh.components || []) {
      for (const p of c.pins || []) {
        if (!c.ref || p.number === "") continue;
        const id = attachPoint(p.x, p.y);
        pinNodes.push({id, refPin:c.ref.toUpperCase() + "." + p.number});
        if (p.implicitNet) regName(globalLabels, "G:" + p.implicitNet, id);
        if (p.eagleNet) regName(globalLabels, "S" + sIdx + ":" + p.eagleNet, id);
      }
    }

    for (const ss of sh.sheetSymbols || []) {
      for (const en of ss.entries || []) {
        const id = attachPoint(en.x, en.y);
        const targetSheet = sheetLinks.find(l => l.from === sIdx && l.symbolName === ss.name && l.file === ss.file)?.to;
        if (targetSheet != null) {
          const targetPorts = sheetPortNodes.get(targetSheet);
          if (targetPorts?.has(en.name)) for (const pid of targetPorts.get(en.name)) union(id, pid);
          else {
            // Defer until all sheets are walked via sheetLinks loop below.
            if (!ss._pending) ss._pending = [];
            ss._pending.push({en, id, targetSheet});
          }
        }
      }
    }

    for (const ids of shLabels.values()) for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }

  for (const sh of sheets) for (const ss of sh.sheetSymbols || []) {
    for (const p of ss._pending || []) {
      const targetPorts = sheetPortNodes.get(p.targetSheet);
      if (targetPorts?.has(p.en.name)) for (const pid of targetPorts.get(p.en.name)) union(p.id, pid);
    }
    delete ss._pending;
  }

  for (const ids of globalLabels.values()) for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);

  // Group pins by root. Also tag named nets.
  const nameOfRoot = new Map();
  for (const [k, ids] of globalLabels) if (ids.length) nameOfRoot.set(find(ids[0]), k.replace(/^[GPS]\d*:/, ""));
  const groups = new Map();
  for (const {id, refPin} of pinNodes) {
    const r = find(id);
    if (!groups.has(r)) groups.set(r, new Set());
    groups.get(r).add(refPin);
  }
  const nets = new Map();
  let anon = 0;
  for (const [r, set] of groups) {
    const nm = nameOfRoot.get(r);
    if (set.size < 2 && !nm) continue;
    const key = nm || ("__anon_" + (++anon));
    if (!nets.has(key)) nets.set(key, new Set());
    for (const pin of set) nets.get(key).add(pin);
  }
  return nets;
}

// ------------------------------------------------------------------ Altium .SchDoc reader

function readAltiumSch(bytesOrFiles) {
  const list = Array.isArray(bytesOrFiles) ? bytesOrFiles : [{name:"sheet.SchDoc", bytes:bytesOrFiles}];
  const sheets = list.map(f => ({name:f.name || "sheet.SchDoc", ...parseOneAltiumSheet(f.bytes ?? f.text ?? f, f.name || "sheet.SchDoc")}));
  const sheetLinks = [];
  sheets.forEach((sh, from) => {
    for (const ss of sh.sheetSymbols) {
      const to = sheets.findIndex(o => o.name === ss.file || o.name.replace(/\.schdoc$/i, "") === ss.name);
      if (to >= 0) sheetLinks.push({from, to, symbolName:ss.name, file:ss.file});
    }
  });
  const nets = buildNets(sheets, {sheetLinks});
  return {
    format:"altium-sch",
    sheets,
    components:sheets.flatMap(s => s.components),
    wires:sheets.flatMap(s => s.wires),
    labels:sheets.flatMap(s => s.labels),
    powerPorts:sheets.flatMap(s => s.powerPorts),
    junctions:sheets.flatMap(s => s.junctions),
    nets,
    issues:sheets.flatMap(s => s.issues),
  };
}

function parseOneAltiumSheet(bytesOrText, name) {
  const bytes = typeof bytesOrText === "string" ? Uint8Array.from(bytesOrText, c => c.charCodeAt(0) & 0xff) : u8s(bytesOrText);
  const records = [], binary = [], issues = [];
  if (isCfb(bytes)) {
    const fh = O.compoundFile(bytes).get("fileheader");
    if (!fh) throw Error("Missing SchDoc FileHeader stream");
    const {frames, truncated} = altiumFrames(fh);
    if (truncated) issues.push(name + ": FileHeader record frame at byte " + truncated.offset + " runs past the end of the stream (" +
      (truncated.length ?? "?") + " bytes declared, " + truncated.available + " left)");
    // Every record after the header keeps its place: OWNERINDEX counts them all.
    for (const {flag, payload} of frames) {
      const rec = flag === 0 ? altiumText(payload) : payload[0] === 2 ? altiumBinaryPin(payload) : null;
      if (flag !== 0 && payload[0] === 2 && !rec) issues.push(name + ": damaged binary pin record");
      if (flag === 0 && rec.HEADER !== undefined && rec.RECORD === undefined) continue;
      records.push(rec || {RECORD:"binary"});
      binary.push(flag !== 0);
    }
  } else {
    for (const line of O.splitAsciiLines(O.stripBom(bytes))) {
      const rec = altiumText(line);
      if (rec.RECORD !== undefined) { records.push(rec); binary.push(false); }
    }
  }
  const owners = altiumOwners(records, binary);

  const mm = (r, k) => Number(r[k] ?? 0) * 0.254 + Number(r[k + "_FRAC"] ?? 0) * 0.00000254;
  const pt = (r, stem = "LOCATION") => [r4(mm(r, stem + ".X")), r4(-mm(r, stem + ".Y"))];
  const truthy = v => /^(T|true|1)$/i.test(String(v ?? ""));
  const ELEC = ["input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power"];

  const inTemplate = new Set();
  records.forEach((r, i) => {
    if (Number(r.RECORD) === 39 || inTemplate.has(owners[i])) inTemplate.add(i);
  });

  const comps = new Map(), wires = [], labels = [], powerPorts = [], junctions = [], sheetSymbols = new Map();
  records.forEach((r, i) => {
    if (inTemplate.has(i)) return;
    const t = Number(r.RECORD);
    if (t === 1) {
      const partCount = Number(r.PARTCOUNT || 1), unit = Number(r.CURRENTPARTID || 1) || 1;
      comps.set(i, {
        ref:"", value:"", libRef:r.LIBREFERENCE || r.DESIGNITEMID || "", unit,
        parts:partCount > 2 ? partCount - 1 : 1, mode:Number(r.DISPLAYMODE || 0),
        modeCount:Number(r.DISPLAYMODECOUNT || 1), params:{}, pins:[],
      });
    }
  });

  records.forEach((r, i) => {
    if (inTemplate.has(i)) return;
    const t = Number(r.RECORD), owner = owners[i], c = comps.get(owner);
    if (t === 34 && c) { c.ref = r.TEXT || ""; return; }
    if (t === 41 && c) { if (r.NAME) c.params[r.NAME] = r.TEXT || ""; return; }
    if (t === 2 && !c) {
      issues.push(name + ": pin " + JSON.stringify(r.DESIGNATOR ?? "") + " (record " + i + ") has no component");
      return;
    }
    if (t === 2) {
      const ownerPart = Number(r.OWNERPARTID ?? -1), recMode = Number(r.OWNERPARTDISPLAYMODE || 0);
      const partMatch = c.parts <= 1 || ownerPart <= 0 || ownerPart === c.unit;
      const modeMatch = c.modeCount <= 1 ? recMode === 0 : recMode === c.mode;
      if (!partMatch || !modeMatch) return;
      const flags = Number(r.PINCONGLOMERATE || 0), rot = flags & 3, len = Number(r.PINLENGTH || 0) * 0.254;
      const dir = [[1, 0], [0, -1], [-1, 0], [0, 1]][rot];
      const [sx, sy] = pt(r);
      const swap = String(r.SWAPIDPIN ?? "").trim();
      c.pins.push({
        number:String(r.DESIGNATOR ?? ""),
        name:String(r.NAME ?? ""),
        // Altium writes no zeros, so a pin without a type is an input.
        electrical:ELEC[Number(r.ELECTRICAL ?? 0)] || "unspecified",
        swapGroup:swap && swap !== "0" ? swap : "",
        hidden:Boolean(flags & 4),
        x:r4(sx + len * dir[0]),
        y:r4(sy + len * dir[1]),
      });
      return;
    }
    if (c) return;
    if (t === 27) {
      const n = Number(r.LOCATIONCOUNT || 0), points = [];
      for (let k = 1; k <= n; k++) points.push([r4(mm(r, "X" + k)), r4(-mm(r, "Y" + k))]);
      if (points.length >= 2) wires.push({points});
    } else if (t === 29) {
      const [x, y] = pt(r); junctions.push({x, y});
    } else if (t === 25 && !truthy(r.ISHIDDEN) && r.TEXT) {
      const [x, y] = pt(r); labels.push({kind:"netlabel", text:r.TEXT, x, y, global:false});
    } else if (t === 17 && !truthy(r.ISHIDDEN) && r.TEXT) {
      const [x, y] = pt(r); powerPorts.push({text:r.TEXT, x, y, direction:Number(r.ORIENTATION || 0) % 4});
    } else if (t === 18) {
      const text = [r.NAME, r.TEXT].find(v => v && v.trim());
      if (text) {
        const [x, y] = pt(r), w = mm(r, "WIDTH"), end = Number(r.STYLE || 0) < 4 ? [r4(x + w), y] : [x, r4(y - w)];
        labels.push({kind:"port", text, x, y, endX:end[0], endY:end[1], global:false});
      }
    } else if (t === 15) {
      const [x, y] = pt(r);
      sheetSymbols.set(i, {x, y, w:mm(r, "XSIZE"), h:mm(r, "YSIZE"), name:"", file:"", entries:[]});
    } else if ((t === 16 || t === 32 || t === 33) && sheetSymbols.has(owner)) {
      const ss = sheetSymbols.get(owner);
      if (t === 32) ss.name = r.TEXT || "";
      else if (t === 33) ss.file = r.TEXT || "";
      else {
        const side = Number(r.SIDE || 0), off = Number(r.DISTANCEFROMTOP || 0) * 2.54 + Number(r.DISTANCEFROMTOP_FRAC1 || 0) * 0.00000254;
        const ex = side === 0 ? ss.x : side === 1 ? ss.x + ss.w : ss.x + off;
        const ey = side === 2 ? ss.y : side === 3 ? ss.y + ss.h : ss.y + off;
        ss.entries.push({name:r.NAME || "", x:r4(ex), y:r4(ey)});
      }
    }
  });

  const components = [];
  for (const c of comps.values()) {
    const param = name => {
      const key = Object.keys(c.params).find(k => k.toUpperCase() === name.toUpperCase());
      return key ? c.params[key] : undefined;
    };
    let val = param("Value") || param("Comment") || param("Part Number") || c.libRef;
    if (val.startsWith("=")) val = param(val.slice(1)) || param("Part Number") || c.libRef;
    components.push({ref:c.ref, value:val, unit:c.unit, parts:c.parts, pins:c.pins});
  }

  return {components, wires, labels, powerPorts, junctions, sheetSymbols:[...sheetSymbols.values()], issues};
}

// ------------------------------------------------------------------ KiCad .kicad_sch reader

const kPlain = K.plain;
// A pin name's overbar per character, as Altium and Waffle spell it (R\S\T\): KiCad's ~{RST}, and Altium's \RST,
// where one backslash at the start bars the whole name.
const overlined = s => s.replace(/[^\\]/gu, "$&\\");
const kPinName = s => K.unescape(s).replace(/~\{([^}]*)\}/g, (_, name) => overlined(name));
const barred = s => /^\\[^\\]/.test(s) ? overlined(s.replace(/\\/g, "")) : s;

// A library pin (Y up) placed by a symbol at (sx, sy), in the sheet's Y-down frame.
function kicadPinWorld(px, py, sx, sy, kaDeg, mirror) {
  const [dx, dy] = kicadPlace(px, py, kaDeg, mirror);
  return [r4(sx + dx), r4(sy + dy)];
}

function parseOneKicadSheet(text) {
  const root = K.parse(textOf(text));
  if (root[0] !== "kicad_sch") throw Error("not a KiCad schematic");
  const kids = (n, h) => n.filter(c => isL(c) && c[0] === h);
  const kid = (n, h) => kids(n, h)[0];
  const val = (n, h) => kid(n, h)?.[1];
  const hidden = n => n.includes("hide") || (kid(n, "hide")?.[1] === "yes") || (kid(n, "effects")?.includes("hide") || kid(kid(n, "effects") || [], "hide")?.[1] === "yes");

  const libs = new Map();
  for (const s of kids(kid(root, "lib_symbols") || [], "symbol")) libs.set(String(s[1]), s);
  const symInst = new Map();
  for (const p of kids(kid(root, "symbol_instances") || [], "path")) {
    const uuid = String(p[1]).split("/").filter(Boolean).pop();
    if (uuid) symInst.set(uuid.toLowerCase(), {reference:String(val(p, "reference") ?? ""), unit:Number(val(p, "unit") || 1)});
  }

  const sheetUuid = String(val(root, "uuid") || "");
  const components = [], wires = [], labels = [], powerPorts = [], junctions = [], sheetSymbols = [];

  const ELEC = {
    input:"input", bidirectional:"bidirectional", output:"output", open_collector:"open_collector",
    passive:"passive", tri_state:"tri_state", open_emitter:"open_emitter",
    power_in:"power", power_out:"power", unspecified:"unspecified", free:"unspecified", no_connect:"unspecified",
  };

  for (const node of root) {
    if (!isL(node)) continue;
    const head = node[0];
    if (head === "wire") {
      const pts = kids(kid(node, "pts") || [], "xy").map(p => [r4(+p[1]), r4(+p[2])]);
      if (pts.length >= 2) wires.push({points:pts});
    } else if (head === "junction") {
      const at = kid(node, "at");
      if (at) junctions.push({x:r4(+at[1]), y:r4(+at[2])});
    } else if (head === "label" || head === "global_label" || head === "hierarchical_label") {
      const at = kid(node, "at"), txt = kPlain(node[1]);
      if (at && txt) labels.push({kind:head === "hierarchical_label" ? "port" : "netlabel", text:txt, x:r4(+at[1]), y:r4(+at[2]), global:head === "global_label"});
    } else if (head === "sheet") {
      const at = kid(node, "at"), size = kid(node, "size");
      if (!at || !size) continue;
      const props = Object.fromEntries(kids(node, "property").map(p => [p[1], String(p[2] ?? "")]));
      const entries = kids(node, "pin").map(p => {
        const q = kid(p, "at");
        return {name:kPlain(p[1]), x:r4(+q[1]), y:r4(+q[2])};
      });
      sheetSymbols.push({name:props.Sheetname ?? props["Sheet name"] ?? "", file:props.Sheetfile ?? props["Sheet file"] ?? "", x:+at[1], y:+at[2], w:+size[1], h:+size[2], entries});
    } else if (head === "symbol") {
      const libId = String(val(node, "lib_name") ?? val(node, "lib_id") ?? "");
      const lib = libs.get(libId) || libs.get(String(val(node, "lib_id") ?? ""));
      if (!lib) continue;
      const at = kid(node, "at"), sx = Number(at?.[1] || 0), sy = Number(at?.[2] || 0), ka = Number(at?.[3] || 0);
      const mirror = val(node, "mirror");
      const unit = Math.max(1, Math.round(Number(val(node, "unit") || 1)));
      const convert = Number(val(node, "convert") ?? val(node, "body_style") ?? 1);
      const uuid = String(val(node, "uuid") || val(node, "tstamp") || "").toLowerCase();
      const props = Object.fromEntries(kids(node, "property").map(p => [p[1], String(p[2] ?? "")]));
      const libProps = Object.fromEntries(kids(lib, "property").map(p => [p[1], String(p[2] ?? "")]));

      let inst = symInst.get(uuid);
      if (!inst) {
        const paths = kids(kid(node, "instances") || [], "project").flatMap(pr => kids(pr, "path"));
        const own = paths.find(p => String(p[1]) === "/" + sheetUuid) || paths[0];
        if (own) inst = {reference:String(val(own, "reference") ?? ""), unit:Number(val(own, "unit") || 1)};
      }
      const ref = inst?.reference || props.Reference || libProps.Reference || "";
      const value = props.Value ?? libProps.Value ?? "";

      const sections = kids(lib, "symbol").map(s => {
        const m = /_(\d+)_(\d+)$/.exec(s[1] || "");
        return {s, unit:m ? +m[1] : 0, style:m ? +m[2] : 0};
      });
      const parts = Math.max(1, ...sections.map(x => x.unit));

      if (kid(lib, "power") || ref.startsWith("#PWR") || ref.startsWith("#FLG")) {
        if (/^PWR_FLAG$/i.test(value) || ref.startsWith("#FLG")) continue;
        const firstPin = sections.flatMap(x => kids(x.s, "pin"))[0];
        const pa = firstPin && kid(firstPin, "at");
        const [wx, wy] = pa ? kicadPinWorld(+pa[1], +pa[2], sx, sy, ka, mirror) : [r4(sx), r4(sy)];
        powerPorts.push({text:kPlain(value), x:wx, y:wy});
        continue;
      }

      const hasStyle1 = sections.some(x => x.style === 1);
      const pins = [];
      for (const sec of sections) {
        if (sec.unit > 0 && sec.unit !== unit) continue;
        if (sec.style > 0 && (sec.style === 2 && convert !== 2 && hasStyle1)) continue;
        if (sec.style > 0 && convert === 2 && sec.style === 1 && sections.some(x => x.style === 2)) continue;
        for (const p of kids(sec.s, "pin")) {
          const pa = kid(p, "at");
          const [wx, wy] = pa ? kicadPinWorld(+pa[1], +pa[2], sx, sy, ka, mirror) : [r4(sx), r4(sy)];
          const pName = kPinName(val(p, "name") ?? ""), pNum = String(val(p, "number") ?? ""), isHid = hidden(p);
          const rawType = String(p[1] || "");
          pins.push({
            number:pNum,
            name:pName === "~" ? "" : pName,
            electrical:ELEC[rawType] || "unspecified",
            swapGroup:"",
            hidden:isHid,
            x:wx, y:wy,
            ...(isHid && rawType === "power_in" && pName && pName !== "~" ? {implicitNet:pName} : {}),
          });
        }
      }
      components.push({ref, value, unit, parts, pins});
    }
  }
  return {components, wires, labels, powerPorts, junctions, sheetSymbols, issues:[]};
}

function readKicadSch(filesOrText) {
  const list = Array.isArray(filesOrText) ? filesOrText : [{name:"sheet.kicad_sch", text:filesOrText}];
  const sheets = list.map(f => ({name:f.name || "sheet.kicad_sch", ...parseOneKicadSheet(f.bytes ? textOf(f.bytes) : f.text ?? f)}));
  const sheetLinks = [];
  sheets.forEach((sh, from) => {
    for (const ss of sh.sheetSymbols) {
      const to = sheets.findIndex(o => o.name === ss.file || o.name.replace(/\.kicad_sch$/i, "") === ss.name);
      if (to >= 0) sheetLinks.push({from, to, symbolName:ss.name, file:ss.file});
    }
  });
  const nets = buildNets(sheets, {sheetLinks});
  return {
    format:"kicad-sch",
    sheets,
    components:sheets.flatMap(s => s.components),
    wires:sheets.flatMap(s => s.wires),
    labels:sheets.flatMap(s => s.labels),
    powerPorts:sheets.flatMap(s => s.powerPorts),
    junctions:sheets.flatMap(s => s.junctions),
    nets,
    issues:[],
  };
}

// ------------------------------------------------------------------ Eagle .sch reader

// Which way a placed supply symbol points: from its pin towards the middle of its artwork, after the
// instance's rotation and mirror. 0 right, 1 up, 2 left, 3 down on the sheet (Waffle's power-port
// directions); undefined for a symbol with no artwork.
function supplyDirection(sym, pin, at, r) {
  const pts = E.kids(sym, "wire").flatMap(w => [[E.mm(w.attrs.x1), E.mm(w.attrs.y1)], [E.mm(w.attrs.x2), E.mm(w.attrs.y2)]]);
  if (!pts.length) return undefined;
  const mid = [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
  const a = E.eaglePlace(at, r, [E.mm(pin.attrs.x), E.mm(pin.attrs.y)]), b = E.eaglePlace(at, r, mid);
  const dx = b[0] - a[0], dy = b[1] - a[1];
  if (Math.hypot(dx, dy) < 0.1) return undefined;
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 0 : 2) : (dy > 0 ? 1 : 3);
}

// A ground glyph is two or more horizontal bars on one side of the supply pin, each shorter than the
// one nearer the pin. Eagle draws it below its pin at R0 (the instance's rot turns it from there); a
// plain supply bar may point either way (VCC up, VEE or -12V down), so only the ground glyph is
// checked. Returns how far the bars sit above the pin when they do, else null.
function groundUpsideDown(sym, pinY) {
  const n = v => E.mm(v);
  const bars = E.kids(sym, "wire").map(w => ({y1:n(w.attrs.y1), y2:n(w.attrs.y2), w:Math.abs(n(w.attrs.x2) - n(w.attrs.x1))}))
    .filter(b => Math.abs(b.y1 - b.y2) < 1e-3 && b.w > 1e-3).map(b => ({d:b.y1 - pinY, w:b.w}));
  const ys = new Set(bars.map(b => Math.round(b.d * 1000)));
  if (ys.size < 2 || !(bars.every(b => b.d > 0.1) || bars.every(b => b.d < -0.1))) return null;
  const order = [...bars].sort((a, b) => Math.abs(a.d) - Math.abs(b.d));
  if (!order.every((b, i) => i === 0 || b.w < order[i - 1].w - 1e-3 || Math.abs(Math.abs(b.d) - Math.abs(order[i - 1].d)) < 1e-3)) return null;
  return order[0].d > 0 ? order.at(-1).d.toFixed(2) + " mm" : null;
}

function readEagleSch(bytesOrText) {
  const text = textOf(bytesOrText);
  const root = E.parse(text), sch = E.kid(E.kid(E.kid(root, "eagle"), "drawing"), "schematic");
  if (!sch) throw Error("not an Eagle schematic");
  const {kids, kid, rot} = E;
  const n = (v, d = 0) => { const x = E.mm(v); return Number.isFinite(x) ? x : d; };
  const yes = v => v === "yes";
  const pinLabel = s => String(s || "").replace(/@.*$/, "");
  const ELEC = {in:"input", io:"bidirectional", out:"output", oc:"open_collector", pas:"passive", hiz:"tri_state", pwr:"power", sup:"power", nc:"passive"};

  const libs = new Map(), issues = [];
  for (const lib of kids(kid(sch, "libraries"), "library")) {
    const symbols = new Map(), devicesets = new Map();
    for (const sym of kids(kid(lib, "symbols"), "symbol")) symbols.set(sym.attrs.name, sym);
    for (const ds of kids(kid(lib, "devicesets"), "deviceset")) {
      devicesets.set(ds.attrs.name, ds);
      for (const dev of kids(kid(ds, "devices"), "device")) {
        const seenPads = new Set();
        for (const c of kids(kid(dev, "connects"), "connect")) {
          for (const pad of String(c.attrs.pad || "").trim().split(/\s+/).filter(Boolean)) {
            if (seenPads.has(pad)) issues.push("duplicate <connect pad=\"" + pad + "\"/> in deviceset " + ds.attrs.name + " device " + (dev.attrs.name || "\"\""));
            seenPads.add(pad);
          }
        }
      }
    }
    libs.set(lib.attrs.name, {symbols, devicesets});
  }

  const partsMap = new Map();
  for (const p of kids(kid(sch, "parts"), "part")) partsMap.set(p.attrs.name, p);

  const sheets = [];
  for (const shEl of kids(kid(sch, "sheets"), "sheet")) {
    const components = [], wires = [], labels = [], powerPorts = [], junctions = [];
    const pinAtByKey = new Map();
    const supplyNet = new Map();

    for (const net of kids(kid(shEl, "nets"), "net")) {
      const netName = net.attrs.name || "";
      for (const seg of kids(net, "segment")) {
        for (const pr of kids(seg, "pinref")) {
          supplyNet.set(pr.attrs.part + "\0" + pr.attrs.gate + "\0" + pr.attrs.pin, netName);
        }
      }
    }

    for (const inst of kids(kid(shEl, "instances"), "instance")) {
      const a = inst.attrs, part = partsMap.get(a.part)?.attrs;
      if (!part) continue;
      const lib = libs.get(part.library), ds = lib?.devicesets.get(part.deviceset);
      const gateList = kids(kid(ds, "gates"), "gate"), gate = gateList.find(g => g.attrs.name === a.gate);
      const sym = lib?.symbols.get(gate?.attrs.symbol);
      if (!sym) continue;
      const dev = kids(kid(ds, "devices"), "device").find(d => (d.attrs.name || "") === (part.device || ""));
      const symPins = kids(sym, "pin");
      const r = rot(a.rot), at = [n(a.x), n(a.y)];
      const place = (px, py) => { const [ex, ey] = E.eaglePlace(at, r, [px, py]); return [r4(ex), r4(-ey)]; };

      const isSupply = !dev?.attrs.package && symPins.length > 0 && symPins.every(p => p.attrs.direction === "sup");
      if (isSupply) {
        const pin = symPins[0];
        const net = supplyNet.get(a.part + "\0" + a.gate + "\0" + pin.attrs.name) || pinLabel(pin.attrs.name);
        const [wx, wy] = place(n(pin.attrs.x), n(pin.attrs.y));
        powerPorts.push({text:net, x:wx, y:wy, direction:supplyDirection(sym, pin, at, r)});
        pinAtByKey.set(a.part + "\0" + a.gate + "\0" + pin.attrs.name, {x:wx, y:wy});
        const flipped = groundUpsideDown(sym, n(pin.attrs.y));
        if (flipped) issues.push("ground supply symbol " + sym.attrs.name + " (" + net + ") draws its bars " + flipped + " above its pin instead of below it");
        continue;
      }

      const connects = new Map();
      for (const c of kids(kid(dev, "connects"), "connect")) connects.set(c.attrs.gate + "\0" + c.attrs.pin, String(c.attrs.pad || "").trim().split(/\s+/).filter(Boolean));
      const unit = Math.max(1, gateList.findIndex(g => g.attrs.name === a.gate) + 1);
      const value = part.value ?? (yes(ds?.attrs.uservalue) ? "" : part.deviceset + (part.device || ""));
      const pins = [];
      for (const p of symPins) {
        const pads = connects.get(a.gate + "\0" + p.attrs.name) || [pinLabel(p.attrs.name)];
        const [wx, wy] = place(n(p.attrs.x), n(p.attrs.y));
        pinAtByKey.set(a.part + "\0" + a.gate + "\0" + p.attrs.name, {x:wx, y:wy, pads});
        for (const pad of pads) {
          const swap = String(p.attrs.swaplevel ?? "").trim();
          pins.push({
            number:String(pad),
            name:pinLabel(p.attrs.name),
            electrical:ELEC[p.attrs.direction || "io"] || "unspecified",
            swapGroup:swap && swap !== "0" ? swap : "",
            hidden:false,
            x:wx, y:wy,
            eagleNet:supplyNet.get(a.part + "\0" + a.gate + "\0" + p.attrs.name) || "",
            _rawPinKey:a.part + "\0" + a.gate + "\0" + p.attrs.name,
          });
        }
      }
      components.push({ref:a.part, value, unit, parts:gateList.length, pins});
    }

    for (const net of kids(kid(shEl, "nets"), "net")) {
      const netName = net.attrs.name || "";
      for (const seg of kids(net, "segment")) {
        for (const w of kids(seg, "wire")) {
          wires.push({points:[[r4(n(w.attrs.x1)), r4(-n(w.attrs.y1))], [r4(n(w.attrs.x2)), r4(-n(w.attrs.y2))]], net:netName});
        }
        for (const j of kids(seg, "junction")) {
          junctions.push({x:r4(n(j.attrs.x)), y:r4(-n(j.attrs.y))});
        }
        for (const l of kids(seg, "label")) {
          labels.push({kind:"netlabel", text:netName, x:r4(n(l.attrs.x)), y:r4(-n(l.attrs.y)), global:false});
        }
      }
    }
    sheets.push({components, wires, labels, powerPorts, junctions, globalNames:true, pinAtByKey});
  }

  // A <pinref> says which pins a segment connects, and Eagle draws that connection: a pin on a
  // wired segment sits on one of its wires, and pins of a wire-less segment touch each other. Check
  // every pinref names a placed part, gate and pin and lies where its segment says, so a pinref that
  // names the wrong pin is caught even when the geometry alone still connects. Then let only the pins
  // of wire-less segments connect by net name: a wired pin must connect through the wires, so a
  // dropped wire still breaks the net.
  const sheetEls = kids(kid(sch, "sheets"), "sheet");
  for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
    const shEl = sheetEls[sIdx], sh = sheets[sIdx];
    const wirelessPins = new Set();
    for (const net of kids(kid(shEl, "nets"), "net")) {
      for (const seg of kids(net, "segment")) {
        const segWires = kids(seg, "wire").map(w => [[n(w.attrs.x1), -n(w.attrs.y1)], [n(w.attrs.x2), -n(w.attrs.y2)]]);
        const placedRefs = [];
        for (const pr of kids(seg, "pinref")) {
          const {part:pn, gate:gn, pin:pinName} = pr.attrs, key = pn + "\0" + gn + "\0" + pinName;
          const where = "net " + (net.attrs.name || "") + ": <pinref part=\"" + pn + "\" gate=\"" + gn + "\" pin=\"" + pinName + "\">";
          const part = partsMap.get(pn)?.attrs, lib = part && libs.get(part.library), ds = lib?.devicesets.get(part.deviceset);
          const gate = kids(kid(ds, "gates"), "gate").find(g => g.attrs.name === gn), sym = gate && lib.symbols.get(gate.attrs.symbol);
          if (!part) { issues.push(where + " names no part"); continue; }
          if (!gate) { issues.push(where + " names no gate of " + part.deviceset); continue; }
          if (!sym || !kids(sym, "pin").some(p => p.attrs.name === pinName)) { issues.push(where + " names no pin of symbol " + (gate.attrs.symbol || "")); continue; }
          const at = sh.pinAtByKey.get(key);
          if (!at) { issues.push(where + " names a gate not placed on this sheet"); continue; }
          if (!segWires.length) { wirelessPins.add(key); placedRefs.push({where, at}); continue; }
          if (!segWires.some(([a, b]) => ptOnSeg([at.x, at.y], a, b))) issues.push(where + " pin at (" + at.x + ", " + at.y + ") is on none of the segment's wires");
        }
        if (placedRefs.length > 1) for (const p of placedRefs) {
          if (!placedRefs.some(q => q !== p && Math.hypot(q.at.x - p.at.x, q.at.y - p.at.y) <= 0.02)) issues.push(p.where + " touches no other pin of its wire-less segment");
        }
      }
    }
    for (const c of sh.components) for (const p of c.pins) {
      if (!wirelessPins.has(p._rawPinKey)) delete p.eagleNet;
      delete p._rawPinKey;
    }
    delete sh.pinAtByKey;
  }

  const nets = buildNets(sheets, {globalNetNames:true});
  return {
    format:"eagle-sch",
    sheets,
    components:sheets.flatMap(s => s.components),
    wires:sheets.flatMap(s => s.wires),
    labels:sheets.flatMap(s => s.labels),
    powerPorts:sheets.flatMap(s => s.powerPorts),
    junctions:sheets.flatMap(s => s.junctions),
    nets,
    issues,
  };
}

// ------------------------------------------------------------------ Waffle native schematic reader

function readWaffleSch(model) {
  const docs = (model.documents || []).filter(d => d.kind === "schematic");
  const defs = new Map((model.library || []).map(d => [d.id, d]));
  const ELEC = ["input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power"];

  const world = (local, part) => placeWorld(local, part).map(r4);

  const sheets = [];
  for (const doc of docs) {
    const components = [], wires = [], labels = [], powerPorts = [], junctions = [], sheetSymbols = [];
    for (const it of doc.items || []) {
      if (it.kind === "part") {
        const def = defs.get(it.def);
        if (!def?.symbol) continue;
        const unit = it.unit || it.part || 1, parts = def.symbol.parts || 1;
        const pins = [];
        for (const p of def.symbol.pins || []) {
          if (parts > 1 && p.part > 0 && p.part !== unit) continue;
          if (def.symbol.alternate && p.alt != null && !!p.alt !== !!it.alt) continue;
          const [wx, wy] = world([p.x, p.y], it);
          const swap = String(p.swapGroup ?? "").trim();
          pins.push({
            number:String(p.number ?? ""),
            name:String(p.name ?? ""),
            electrical:ELEC[p.electrical ?? 4] || "unspecified",
            swapGroup:swap && swap !== "0" ? swap : "",
            hidden:!!p.hidden,
            x:wx, y:wy,
          });
        }
        components.push({ref:it.ref || "", value:it.value ?? def.value ?? "", unit, parts, pins});
      } else if (it.kind === "wire") {
        const ps = (it.points || []).map(p => Array.isArray(p) ? [r4(p[0]), r4(p[1])] : [r4(p.x), r4(p.y)]);
        if (ps.length >= 2) wires.push({points:ps, net:it.net || ""});
      } else if (it.kind === "junction") {
        junctions.push({x:r4(it.x), y:r4(it.y)});
      } else if (it.kind === "power") {
        powerPorts.push({text:it.text || "", x:r4(it.x), y:r4(it.y), direction:Number.isInteger(it.direction) ? it.direction : undefined});
      } else if (it.kind === "netlabel") {
        if (it.schPaint?.type === "power") powerPorts.push({text:it.text || "", x:r4(it.x), y:r4(it.y), direction:Number.isInteger(it.schPaint.direction) ? it.schPaint.direction : undefined});
        else if (it.schPaint?.type === "port") labels.push({kind:"port", text:it.text || "", x:r4(it.x), y:r4(it.y), global:false});
        else labels.push({kind:"netlabel", text:it.text || "", x:r4(it.x), y:r4(it.y), global:false});
      } else if (it.kind === "offsheet") {
        labels.push({kind:"netlabel", text:it.text || "", x:r4(it.x), y:r4(it.y), global:true});
      } else if (it.kind === "port") {
        labels.push({kind:"port", text:it.text || "", x:r4(it.x), y:r4(it.y), global:false});
      } else if (it.kind === "sheetsymbol") {
        const entries = (it.entries || []).map(e => ({
          name:e.name || "",
          x:r4(e.side === "left" ? it.x : e.side === "right" ? it.x + it.w : it.x + e.offset),
          y:r4(e.side === "top" ? it.y : e.side === "bottom" ? it.y + it.h : it.y + e.offset),
        }));
        sheetSymbols.push({id:it.id, sheet:it.sheet, name:it.name || "", file:it.file || "", x:it.x, y:it.y, w:it.w, h:it.h, entries});
      }
    }
    sheets.push({docId:doc.id, name:doc.name || "", netScope:doc.netScope, components, wires, labels, powerPorts, junctions, sheetSymbols});
  }

  const globalNetNames = sheets.some(s => s.netScope !== "hierarchical") && !sheets.some(s => s.sheetSymbols.length);
  const sheetLinks = [];
  sheets.forEach((sh, from) => {
    for (const ss of sh.sheetSymbols) {
      const to = sheets.findIndex(o => o.docId === ss.sheet || o.name === ss.name || (ss.file && o.name === ss.file.replace(/\.[^.]+$/, "")));
      if (to >= 0) sheetLinks.push({from, to, symbolName:ss.name, file:ss.file});
    }
  });
  const nets = buildNets(sheets, {globalNetNames, sheetLinks});
  return {
    format:"waffle-sch",
    sheets,
    components:sheets.flatMap(s => s.components),
    wires:sheets.flatMap(s => s.wires),
    labels:sheets.flatMap(s => s.labels),
    powerPorts:sheets.flatMap(s => s.powerPorts),
    junctions:sheets.flatMap(s => s.junctions),
    nets,
    issues:[],
  };
}

// ------------------------------------------------------------------ comparison

const DIRECTION = ["right", "up", "left", "down"];

function compareSchematics(want, got, opts = {}) {
  const tolMm = opts.tolMm ?? 0.05;
  const checkElectrical = opts.checkElectrical !== false;
  const checkPinNames = opts.checkPinNames !== false;
  const checkHidden = opts.checkHidden !== false;
  const checkSwapGroup = opts.checkSwapGroup ?? ((want.format === "altium-sch" || want.format === "waffle-sch") && (got.format === "altium-sch" || got.format === "waffle-sch"));
  const allowSheetOffset = opts.allowSheetOffset ?? (got.format === "kicad-sch");

  // 1. Structural issues (e.g. duplicate Eagle <connect pad="..."/> or flipped supply symbol)
  const structure = {issues:got.issues || []};

  // 2. Components (keyed by REF#UNIT). A key used twice on one side is a mismatch of its own: only
  // one of the two could be compared. Unannotated references (empty, or "R?") are legitimately shared
  // and are compared once.
  const compResult = {missing:[], extra:[], wrongValue:[], duplicate:[], matched:0};
  const keyOf = c => c.ref.toUpperCase() + "#" + (c.unit || 1);
  const unannotated = c => !c.ref || c.ref.includes("?");
  const index = (list, side) => {
    const map = new Map();
    for (const c of list) {
      const k = keyOf(c);
      if (!map.has(k)) map.set(k, c);
      else if (!unannotated(c)) compResult.duplicate.push(side + " " + k);
    }
    return map;
  };
  const wComps = index(want.components, "want"), gComps = index(got.components, "got");

  const pinResult = {missing:[], extra:[], wrongName:[], wrongElectrical:[], wrongSwapGroup:[], wrongHidden:[], wrongPos:[], compared:0};

  // Estimate sheet-level translation if allowSheetOffset is true (KiCad shifts onto page),
  // ignoring touchedRefs so an intentionally moved component does not skew the sheet offset.
  let offset = [0, 0];
  if (allowSheetOffset) {
    const touched = opts.touchedRefs || new Set();
    const candidates = [];
    for (const [k, wc] of wComps) {
      if (touched.has(wc.ref.toUpperCase())) continue;
      const gc = gComps.get(k);
      if (gc && wc.pins.length && gc.pins.length) {
        const wp = wc.pins[0], gp = gc.pins.find(p => p.number === wp.number);
        if (gp) candidates.push([gp.x - wp.x, gp.y - wp.y]);
      }
    }
    if (candidates.length) {
      const xs = candidates.map(c => c[0]).sort((a, b) => a - b);
      const ys = candidates.map(c => c[1]).sort((a, b) => a - b);
      offset = [xs[Math.floor(xs.length / 2)], ys[Math.floor(ys.length / 2)]];
    }
  }

  for (const [k, wc] of wComps) {
    const gc = gComps.get(k);
    if (!gc) { compResult.missing.push(k); continue; }
    compResult.matched++;
    if (String(wc.value || "") !== String(gc.value || "")) {
      compResult.wrongValue.push(k + ": want " + JSON.stringify(wc.value) + ", got " + JSON.stringify(gc.value));
    }

    // Match pins by number (or number+pos if stacked)
    const gUsed = new Set();
    for (const wp of wc.pins) {
      let gp = gc.pins.find((p, idx) => !gUsed.has(idx) && p.number === wp.number && near(p.x - offset[0], wp.x, tolMm) && near(p.y - offset[1], wp.y, tolMm));
      if (!gp) gp = gc.pins.find((p, idx) => !gUsed.has(idx) && p.number === wp.number);
      if (!gp) { pinResult.missing.push(wc.ref + "." + wp.number); continue; }
      gUsed.add(gc.pins.indexOf(gp));
      pinResult.compared++;
      const label = wc.ref + "." + wp.number;
      if (checkPinNames && barred(wp.name || "") !== barred(gp.name || "")) {
        pinResult.wrongName.push(label + ": want " + JSON.stringify(wp.name) + ", got " + JSON.stringify(gp.name));
      }
      if (checkElectrical && wp.electrical !== gp.electrical) {
        // Eagle has no open_emitter (maps to passive).
        if (!(got.format === "eagle-sch" && wp.electrical === "open_emitter" && gp.electrical === "passive")) {
          pinResult.wrongElectrical.push(label + ": want " + wp.electrical + ", got " + gp.electrical);
        }
      }
      if (checkSwapGroup && (wp.swapGroup || "") !== (gp.swapGroup || "")) {
        pinResult.wrongSwapGroup.push(label + ": want " + JSON.stringify(wp.swapGroup) + ", got " + JSON.stringify(gp.swapGroup));
      }
      if (checkHidden && !!wp.hidden !== !!gp.hidden) {
        pinResult.wrongHidden.push(label + ": want hidden=" + !!wp.hidden + ", got " + !!gp.hidden);
      }
      if (!near(gp.x - offset[0], wp.x, tolMm) || !near(gp.y - offset[1], wp.y, tolMm)) {
        pinResult.wrongPos.push(label + ": want (" + wp.x + "," + wp.y + "), got (" + r4(gp.x - offset[0]) + "," + r4(gp.y - offset[1]) + ")");
      }
    }
    gc.pins.forEach((gp, idx) => {
      if (!gUsed.has(idx)) pinResult.extra.push(gc.ref + "." + gp.number);
    });
  }
  for (const k of gComps.keys()) if (!wComps.has(k)) compResult.extra.push(k);

  // 3. Power ports: matched by name and place. One drawn pointing another way (a supply bar turned
  // down, a ground turned up) is a mismatch when both sides say which way it points.
  const powerResult = {compared:0, wrongDirection:[]};
  const gUsedP = new Set();
  for (const wp of want.powerPorts || []) {
    const k = (got.powerPorts || []).findIndex((p, i) => !gUsedP.has(i) && p.text === wp.text && near(p.x - offset[0], wp.x, tolMm) && near(p.y - offset[1], wp.y, tolMm));
    if (k < 0) continue;
    gUsedP.add(k);
    const gp = got.powerPorts[k];
    if (wp.direction == null || gp.direction == null) continue;
    powerResult.compared++;
    if (wp.direction !== gp.direction) powerResult.wrongDirection.push(wp.text + " at (" + wp.x + "," + wp.y + "): want " + DIRECTION[wp.direction] + ", got " + DIRECTION[gp.direction]);
  }

  // 4. Nets (pin-set partition equivalence)
  const norm = map => {
    const out = new Map();
    for (const [name, set] of map) {
      if (!set.size) continue;
      const key = [...set].sort().join("\0");
      if (!out.has(key)) out.set(key, name);
    }
    return out;
  };
  const wn = norm(want.nets), gn = norm(got.nets);
  const netResult = {
    groups:wn.size,
    savedGroups:gn.size,
    missing:[...wn].filter(([k]) => !gn.has(k)).map(([k, n]) => (n.startsWith("__") ? "" : n + ": ") + k.replace(/\0/g, ", ")),
    extra:[...gn].filter(([k]) => !wn.has(k)).map(([k, n]) => (n.startsWith("__") ? "" : n + ": ") + k.replace(/\0/g, ", ")),
  };

  return {structure, components:compResult, pins:pinResult, power:powerResult, nets:netResult};
}

module.exports = {readAltiumSch, readKicadSch, readEagleSch, readWaffleSch, compareSchematics};
