"use strict";
// Census of Altium schematic SchDoc files (tests/e2e/census.cjs defines the contract).
//
// census() reads binary MS-CFB SchDoc files via altium-oracle.cjs's independent compound-file
// reader and ASCII SchDoc files directly as pipe-delimited records, with zero app/ code.
// account() checks every source object and field against the imported Waffle schematic model,
// the Import Report (via census-report.cjs), or declared OUTSIDE reasons.

const O = require("./altium-oracle.cjs");
const {references} = require("./census-report.cjs");

const FIXTURES = [
  {id:"altium-sch-pidp11", files:["tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.SchDoc"]},
  {id:"altium-sch-terminal-drag", files:["tests/fixtures/altium/terminal-drag/Terminal drag.SchDoc"]},
  {id:"altium-sch-frames", files:[
    "tests/fixtures/altium/notebook-outputs/frames/Assembly.SchDoc",
    "tests/fixtures/altium/notebook-outputs/frames/Control.SchDoc",
    "tests/fixtures/altium/notebook-outputs/frames/Input.SchDoc",
  ]},
];

// ------------------------------------------------------------------ independent reader

const {u8s, isCfb, altiumFrames, altiumProps, altiumBinaryPin, altiumOwners, placeWorld:world, placeLocal:toLocal} = require("./sch-shared.cjs");

const RECORD_KIND = {
  1:"Component (RECORD=1)",
  2:"Pin (RECORD=2)",
  4:"Text (RECORD=4)",
  5:"Bezier (RECORD=5)",
  6:"Polyline (RECORD=6)",
  7:"Polygon (RECORD=7)",
  8:"Ellipse (RECORD=8)",
  10:"RoundRect (RECORD=10)",
  11:"EllipticalArc (RECORD=11)",
  12:"Arc (RECORD=12)",
  13:"Line (RECORD=13)",
  14:"Rectangle (RECORD=14)",
  15:"SheetSymbol (RECORD=15)",
  16:"SheetEntry (RECORD=16)",
  17:"PowerPort (RECORD=17)",
  18:"Port (RECORD=18)",
  22:"NoERC (RECORD=22)",
  25:"NetLabel (RECORD=25)",
  26:"Bus (RECORD=26)",
  27:"Wire (RECORD=27)",
  28:"TextFrame (RECORD=28)",
  29:"Junction (RECORD=29)",
  30:"Image (RECORD=30)",
  31:"SheetSettings (RECORD=31)",
  32:"SheetName (RECORD=32)",
  33:"SheetFilename (RECORD=33)",
  34:"Designator (RECORD=34)",
  37:"BusEntry (RECORD=37)",
  39:"SheetTemplate (RECORD=39)",
  41:"Parameter (RECORD=41)",
  43:"ParameterSet (RECORD=43)",
  44:"ImplementationList (RECORD=44)",
  45:"Implementation (RECORD=45)",
  46:"ImplementationMap (RECORD=46)",
  47:"MapDefinition (RECORD=47)",
  48:"ParameterMap (RECORD=48)",
  209:"Note (RECORD=209)",
  211:"CompileMask (RECORD=211)",
  226:"Hyperlink (RECORD=226)",
};

function kindOf(fields) {
  if (fields.HEADER !== undefined && fields.RECORD === undefined) return "FileHeader";
  const rec = Number(fields.RECORD);
  return RECORD_KIND[rec] || ("Record (RECORD=" + (fields.RECORD ?? "?") + ")");
}

// Records of one stream. A frame cut short by the end of the stream becomes a record of its own
// kind, which nothing in the model can hold, so the census fails on it instead of stopping quietly.
function readStreamRecords(bytes) {
  const {frames, truncated} = altiumFrames(bytes), out = [];
  for (const {flag, payload} of frames) {
    if (flag === 0) { const {fields, utf8} = altiumProps(payload); out.push({fields, utf8, binary:false}); }
    else out.push({fields:(payload[0] === 2 ? altiumBinaryPin(payload) : null) || {RECORD:"binary:" + payload[0]}, utf8:{}, binary:true});
  }
  if (truncated) out.push({fields:{RECORD:"truncated", OFFSET:String(truncated.offset), LENGTH:String(truncated.length), AVAILABLE:String(truncated.available)}, utf8:{}, binary:false, truncated:true});
  return out;
}

function census(files) {
  const entries = [];
  for (const file of files) {
    if (!/\.schdoc$/i.test(file.name)) continue;
    const bytes = u8s(file.bytes);
    const streams = new Map();
    let section = "ASCII record", rawRecs = [];
    if (isCfb(bytes)) {
      const cfb = O.compoundFile(bytes);
      for (const [k, data] of cfb) streams.set(k, data);
      const fh = streams.get("fileheader");
      if (!fh) throw Error(file.name + ": missing FileHeader stream");
      section = "FileHeader";
      rawRecs = readStreamRecords(fh);
      if (rawRecs.length && rawRecs[0].fields.HEADER !== undefined) {
        const hdr = rawRecs.shift();
        entries.push({kind:"FileHeader", id:file.name + ":FileHeader#HDR", fields:hdr.fields,
          extra:{file:file.name, section, index:-1, recordNo:-1, owner:-1, ownerRecord:null, template:false}});
      }
    } else {
      for (const line of O.splitAsciiLines(O.stripBom(bytes))) {
        const {fields, utf8} = altiumProps(line);
        if (!Object.keys(fields).length) continue;
        if (fields.HEADER !== undefined && fields.RECORD === undefined) {
          entries.push({kind:"FileHeader", id:file.name + ":ASCII#HDR", fields,
            extra:{file:file.name, section, index:-1, recordNo:-1, owner:-1, ownerRecord:null, template:false}});
          continue;
        }
        if (fields.RECORD !== undefined) rawRecs.push({fields, utf8, binary:false});
      }
    }

    pushRecords(entries, file.name, section, rawRecs);

    for (const [k, data] of streams) {
      if (k === "fileheader") continue;
      if (k === "additional") {
        // Newer Altium versions write some records here instead of in FileHeader. They are audited
        // like FileHeader's records (owner indexes count within this stream).
        const extra = readStreamRecords(data);
        if (extra.length && extra[0].fields.HEADER !== undefined && extra[0].fields.RECORD === undefined) {
          entries.push({kind:"FileHeader", id:file.name + ":Additional#HDR", fields:extra.shift().fields,
            extra:{file:file.name, section:"Additional", index:-1, recordNo:-1, owner:-1, ownerRecord:null, template:false}});
        }
        pushRecords(entries, file.name, "Additional", extra);
      } else {
        entries.push({kind:"Stream/" + k, id:file.name + ":" + k, fields:{BYTES:String(data.length)},
          extra:{file:file.name, section:k, index:-1}});
      }
    }
  }
  return entries;
}

function pushRecords(entries, file, section, rawRecs) {
  const records = rawRecs.map(r => r.fields);
  const owners = altiumOwners(records, rawRecs.map(r => r.binary));
  const inTemplate = new Array(records.length).fill(false);
  for (let i = 0; i < records.length; i++) {
    const owner = owners[i];
    if (Number(records[i].RECORD) === 39 || (owner >= 0 && owner < i && inTemplate[owner])) inTemplate[i] = true;
  }
  rawRecs.forEach(({fields, utf8, binary, truncated}, idx) => {
    const recNo = Number(fields.RECORD), owner = owners[idx];
    const ownerFields = owner >= 0 && owner < records.length ? records[owner] : null;
    entries.push({
      kind:truncated ? "Truncated frame" : kindOf(fields),
      id:file + ":" + section + "#" + idx,
      fields,
      extra:{
        file, section, index:idx, recordNo:recNo, owner, ownerFields, ownerRecord:ownerFields ? Number(ownerFields.RECORD) : null,
        template:inTemplate[idx], binary, utf8Decoded:utf8, allRecords:records,
      },
    });
  });
}

// ------------------------------------------------------------------ accounting helpers

const mm = (f, key) => {
  const w = Number(f[key] ?? 0), fr = Number(f[key + "_FRAC"] ?? 0);
  return w * 0.254 + fr * 0.00000254;
};
const pt = (f, stem = "LOCATION") => [mm(f, stem + ".X"), -mm(f, stem + ".Y")];
const near = (a, b, t = 2e-3) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= t;
const samePt = (a, b, t = 2e-3) => !!a && !!b && near(a[0], b[0], t) && near(a[1], b[1], t);
const truthy = v => /^(T|true|1)$/i.test(String(v ?? ""));
const falsy = v => v == null || v === "" || /^(F|false|0)$/i.test(String(v));
const num = (v, d = 0) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const textVal = (e, key) => e.extra.utf8Decoded?.[key] ?? e.fields[key] ?? "";
const mod360 = a => ((a % 360) + 360) % 360;
const sameAngle = (a, b, t = 1e-2) => { const d = Math.abs(mod360(a) - mod360(b)); return d < t || 360 - d < t; };

function graphicMatches(rec, f, shape, part, e = null) {
  const mapPt = p => (part ? toLocal(p, part) : p);
  if (rec === 4) {
    const p = mapPt(pt(f));
    return shape.kind === "text" && shape.text === (e ? textVal(e, "TEXT") : f.TEXT) && samePt([shape.x, shape.y], p);
  }
  if (rec === 13) {
    const a = mapPt(pt(f)), b = mapPt(pt(f, "CORNER"));
    return shape.kind === "path" && shape.points?.length === 2 &&
      ((samePt(shape.points[0], a) && samePt(shape.points[1], b)) || (samePt(shape.points[0], b) && samePt(shape.points[1], a)));
  }
  if (rec === 14 || rec === 10) {
    const a = pt(f), b = pt(f, "CORNER");
    const corners = [a, [b[0], a[1]], b, [a[0], b[1]]].map(mapPt);
    const pts = shape.points?.slice(0, 4);
    if (shape.kind !== "path" || pts?.length !== 4) return false;
    return [0, 1, 2, 3].some(o =>
      corners.every((c, k) => samePt(pts[(k + o) % 4], c)) ||
      corners.every((c, k) => samePt(pts[(o - k + 4) % 4], c)));
  }
  if (rec === 6 || rec === 7) {
    const pts = wireVertices(f).map(mapPt);
    return shape.kind === "path" && shape.points?.length >= pts.length && pts.every((p, k) => samePt(shape.points[k], p));
  }
  if (rec === 8 || rec === 11 || rec === 12) {
    const c = mapPt(pt(f)), rx = mm(f, "RADIUS"), ry = (rec === 8 || rec === 11) ? (mm(f, "SECONDARYRADIUS") || rx) : rx;
    if (shape.kind === "circle") return samePt([shape.x, shape.y], c) && near(shape.r, rx);
    if (shape.arc) return samePt([shape.arc.x ?? shape.arc.c?.[0], shape.arc.y ?? shape.arc.c?.[1]], c) && near(shape.arc.r, rx);
    if (shape.ellipse && shape.points?.length >= 4) {
      const xs = shape.points.map(p => p[0]), ys = shape.points.map(p => p[1]);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
      return samePt([cx, cy], c, 2e-2) && Math.abs((Math.max(...xs) - Math.min(...xs)) / 2 - rx) <= 0.1 && Math.abs((Math.max(...ys) - Math.min(...ys)) / 2 - ry) <= 0.1;
    }
    return false;
  }
  if (rec === 5) {
    const pts = wireVertices(f).map(mapPt);
    return shape.kind === "path" && pts.length >= 2 && shape.points?.length >= 2 &&
      samePt(shape.points[0], pts[0]) && samePt(shape.points.at(-1), pts.at(-1));
  }
  return false;
}

function pinEndpoint(f) {
  const start = pt(f);
  const flags = num(f.PINCONGLOMERATE), rot = flags & 3, len = mm({X:f.PINLENGTH, X_FRAC:0}, "X");
  const dir = [[1, 0], [0, -1], [-1, 0], [0, 1]][rot];
  return {start, end:[start[0] + len * dir[0], start[1] + len * dir[1]], len, flags, rot};
}

function wireVertices(f) {
  const count = num(f.LOCATIONCOUNT, 0), pts = [];
  for (let i = 1; i <= count; i++) pts.push([mm(f, "X" + i), -mm(f, "Y" + i)]);
  return pts;
}

function indexContext(entries, imported, files) {
  const model = imported.model, report = imported.report || {}, prov = imported.provenance || {};
  const docs = (model.documents || []).filter(d => d.kind === "schematic");
  const defs = new Map((model.library || []).map(d => [d.id, d]));
  const docSource = new Map((prov.fields || []).filter(f => f.type === "document").map(f => [f.id, f.values || {}]));
  const itemSource = new Map((prov.fields || []).filter(f => f.type === "item").map(f => [f.id, f.values || {}]));
  const docForFile = file => docs.find(d => (d.sourceName || docSource.get(d.id)?.sourceName) === file)
    || docs.find(d => d.name === file.replace(/\.schdoc$/i, "")) || docs[0];

  const status = new Map();
  for (const k of report.kinds || []) for (const r of references(k)) {
    status.set((r.file + "\0" + r.object).toLowerCase(), {kind:k.kind, status:r.status, reason:r.reason || ""});
  }
  const byFileRecord = new Map();
  for (const d of docs) {
    const fn = d.sourceName || docSource.get(d.id)?.sourceName || (d.name + ".SchDoc");
    for (const it of d.items || []) {
      const ss = it.schSource || itemSource.get(it.id)?.schSource;
      if (ss?.record != null) byFileRecord.set(fn + "\0" + ss.record + "\0" + (ss.role || it.kind), it);
      if (ss?.record != null && !byFileRecord.has(fn + "\0" + ss.record)) byFileRecord.set(fn + "\0" + ss.record, it);
    }
  }
  const notes = [...new Set([...(report.notes || []), ...(model.importNotes || []), ...docs.flatMap(d => d.notes || [])])];
  const sheets = new Map();
  for (const e of entries) {
    if (!sheets.has(e.extra.file)) sheets.set(e.extra.file, []);
    sheets.get(e.extra.file).push(e);
  }
  return {model, report, docs, defs, docSource, itemSource, status, byFileRecord, notes, docForFile, claimed:new Set(), sheets, pins:new Map(), files};
}

function reportOf(M, e) {
  const obj = e.extra.section + "#" + e.extra.index;
  return M.status.get((e.extra.file + "\0" + obj).toLowerCase()) || null;
}

// A dropped or inapplicable record explains its absence and all of its fields. An approximated
// record explains an absent object (or a missing field) only when its reason matches the specific
// approximation expected for that record kind or field.
function objectReason(e) {
  const rec = e.extra.recordNo;
  if (rec === 41 && (e.extra.ownerRecord == null || e.extra.ownerRecord === 31)) {
    return /^Sheet parameter used for resolving template text\.$/i;
  }
  if (rec === 43) {
    return /^The directive is on pin .+; a wire or net label of its net .+ carries it\.$/i;
  }
  if (rec === 30) {
    return /^The selected project files do not include the referenced image\.$/i;
  }
  return null;
}

const excuses = (rep, reason) => !!rep && (
  rep.status === "dropped" ||
  rep.status === "notApplicable" ||
  (rep.status === "approximated" && !!reason && reason.test(rep.reason || ""))
);

function normField(kind, name) {
  if (/^%UTF8%/.test(name)) return "%UTF8%<field>";
  if (/^(X|Y)\d+$/.test(name)) return name[0] + "<n>";
  if (/^(X|Y)\d+_FRAC$/.test(name)) return name[0] + "<n>_FRAC";
  if (/^(FONTNAME|SIZE|BOLD|ITALIC|UNDERLINE|ROTATION|PINDEFINEDFUNCTION)\d+$/.test(name)) return name.replace(/\d+$/, "<n>");
  if (/^(MODELDATAFILE|MODELDATAFILEENTITY|MODELDATAFILEKIND)\d+$/.test(name)) return name.replace(/\d+$/, "<n>");
  if (/^DESIMP\d+$/.test(name)) return "DESIMP<n>";
  return name;
}

// ------------------------------------------------------------------ outside reasons

const BOOKKEEPING = "Altium file/record bookkeeping (record index, sheet order or header weight), not design data.";
const IDENTITY = "Altium record GUID/UniqueID; Waffle assigns native IDs and keeps source identity in provenance.";
const COSMETIC = "Display/cosmetic rendering property (color, pen width, font slot or border styling).";
const UTF8_SHADOW = "UTF-8 companion encoding of the adjacent Windows-1252 text field.";
const LIB_LINK = "Source library path/vault binding; the placed component carries its embedded symbol geometry directly.";
const VAULT = "Identity of the part, its symbol or the sheet template in an Altium vault or Workspace; the file carries their content.";
const EDITOR_UI = "Altium schematic editor/compiler UI state (grid display, read-only state, cursor/ERC suppression flags).";

const COMMON_OUTSIDE = {
  RECORD:BOOKKEEPING, INDEXINSHEET:BOOKKEEPING, OWNERINDEX:BOOKKEEPING, OWNERPARTID:BOOKKEEPING,
  OWNERPARTDISPLAYMODE:BOOKKEEPING, UNIQUEID:IDENTITY, COLOR:COSMETIC, AREACOLOR:COSMETIC,
  LINEWIDTH:COSMETIC, FONTID:COSMETIC, ISSOLID:COSMETIC, ISNOTACCESIBLE:EDITOR_UI,
  READONLYSTATE:EDITOR_UI, "%UTF8%<field>":UTF8_SHADOW,
};

// ------------------------------------------------------------------ locating and field rules

function claim(M, list, test) {
  for (const x of list) if (!M.claimed.has(x) && test(x)) { M.claimed.add(x); return x; }
  return null;
}

function onSegment(p, a, b) {
  const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2)) : 0;
  return Math.hypot(p[0] - a[0] - t * (b[0] - a[0]), p[1] - a[1] - t * (b[1] - a[1])) < 1e-3;
}

// The pins of a sheet's parts, where they end on the sheet.
function pinEnds(M, doc) {
  if (!M.pins.has(doc)) M.pins.set(doc, doc.items.filter(i => i.kind === "part")
    .flatMap(part => (M.defs.get(part.def)?.symbol?.pins || []).map(pin => world([pin.x, pin.y], part))));
  return M.pins.get(doc);
}

// How many ends of a source wire run on to a pin in the model, or null where its path differs. The importer
// joins an end drawn at most 0.8 mil from a pin to it, by one more point.
const WIRE_REACH = 0.8 * 0.0254 + 1e-6;
function wireRunOn(M, doc, f, wire) {
  const pts = wireVertices(f), got = wire?.points || [], more = got.length - pts.length;
  if (more < 0 || more > 2 || pts.length < 2) return null;
  const reaches = (from, to) => Math.hypot(from[0] - to[0], from[1] - to[1]) <= WIRE_REACH && pinEnds(M, doc).some(p => samePt(p, to, 1e-4));
  for (const first of more === 1 ? [0, 1] : [more / 2])
    if (pts.every((p, i) => samePt(p, got[first + i], more ? 1e-4 : undefined)) &&
        (!first || reaches(got[1], got[0])) && (more === first || reaches(got.at(-2), got.at(-1)))) return more;
  return null;
}
// The sheet's notes say how many wire ends were joined so.
function wireNoteRight(M, e) {
  const doc = M.docForFile(e.extra.file), said = (doc.notes || []).map(n => /^(\d+) wire ends? up to 0\.8 mil from a pin (?:was|were) extended to it\.$/.exec(n)).find(Boolean);
  const joined = M.sheets.get(e.extra.file).filter(w => w.extra.recordNo === 27 && !w.extra.template)
    .reduce((n, w) => n + (wireRunOn(M, doc, w.fields, M.byFileRecord.get(w.extra.file + "\0" + w.extra.index)) || 0), 0);
  return joined === Number(said?.[1] || 0);
}

// A net name as the source spells it. Names that differ only in letter case get one spelling for the project: the
// source's own is then kept with the item's source record, and the notes list it.
const SPELLING_NOTE = /^Altium joins net names that differ only in letter case/;
function sameNetName(M, item, source) {
  if (item.text === source) return true;
  const spelling = (item.schSource || M.itemSource.get(item.id)?.schSource)?.spelling;
  return source.toLowerCase() === item.text?.toLowerCase() && spelling?.[source] === item.text &&
    M.notes.some(n => SPELLING_NOTE.test(n) && n.split(/[·;]/).some(row => {
      const [from, to] = row.trim().replace(/\.$/, "").split(" → ");
      return to === item.text && from.split(", ").includes(source);
    }));
}

// The model of a component (RECORD=45, at this index of its file) in the library.
function locateModel(M, e, index, compByFileIdx) {
  const records = e.extra.allRecords, f = records[index], owner = index === e.extra.index ? e.extra.owner : num(f.OWNERINDEX, -1);
  const comp = Number(records[owner]?.RECORD) === 44 ? num(records[owner].OWNERINDEX, -1) : owner;
  const part = Number(records[comp]?.RECORD) === 1 ? compByFileIdx.get(e.extra.file + "\0" + comp) : null;
  const def = part && M.defs.get(part.def);
  if (!def) return null;
  const type = (f.MODELTYPE || "PCBLIB").toUpperCase();
  if (type === "PCBLIB") {
    if (!f.MODELNAME) return null;
    if (def.footprintName === f.MODELNAME) return def;
    return (def.footprintModels || []).find(m => m.name === f.MODELNAME) || null;
  }
  return (def.models || []).find(m => m.type === type && m.name === (f.MODELNAME || "")) || null;
}

// How a text of a component (its designator or a parameter) is drawn.
function componentPaint(e, part) {
  const paint = part.schPaint || {}, name = textVal(e, "NAME");
  if (e.extra.recordNo === 34) return paint.ref;
  return paint.parameters?.[name] || (/^(VALUE|COMMENT)$/i.test(name) ? paint.value : undefined);
}

function locateRecord(M, e, compByFileIdx, sheetSymByFileIdx) {
  const f = e.fields, rec = e.extra.recordNo, doc = M.docForFile(e.extra.file);
  if (!doc) return null;
  if (e.kind === "FileHeader" || rec === 31 || e.kind.startsWith("Stream/")) return doc;
  if (e.extra.template) return null;

  const direct = M.byFileRecord.get(e.extra.file + "\0" + e.extra.index);
  if (rec === 1) {
    if (direct && direct.kind === "part") return direct;
    const p = pt(f);
    return claim(M, doc.items.filter(i => i.kind === "part"), i => samePt([i.x, i.y], p) && (M.defs.get(i.def)?.name === (f.LIBREFERENCE || f.DESIGNITEMID)));
  }
  if (rec === 2) {
    const part = compByFileIdx.get(e.extra.file + "\0" + e.extra.owner);
    if (!part) return null;
    const def = M.defs.get(part.def);
    if (!def?.symbol?.pins) return null;
    const ep = pinEndpoint(f), numStr = String(f.DESIGNATOR ?? "");
    return def.symbol.pins.find(p => String(p.number ?? "") === numStr && samePt(world([p.x, p.y], part), ep.end, 5e-3))
      || def.symbol.pins.find(p => samePt(world([p.x, p.y], part), ep.end, 5e-3)) || null;
  }
  if (rec === 34) {
    const part = compByFileIdx.get(e.extra.file + "\0" + e.extra.owner);
    return part || null;
  }
  if (rec === 41) {
    if (e.extra.ownerRecord === 1) return compByFileIdx.get(e.extra.file + "\0" + e.extra.owner) || null;
    if (e.extra.ownerRecord === 43) {
      const ownerRec = e.extra.ownerFields;
      if (ownerRec) {
        const p = pt(ownerRec);
        return doc.items.find(i => i.kind === "wire" && i.points?.some((q, k) => k > 0 && onSegment(p, i.points[k - 1], q)))
          || doc.items.find(i => i.kind === "netlabel" && samePt([i.x, i.y], p)) || null;
      }
      return null;
    }
    // A model's parameters hang under its ParameterMap. Those of a footprint are not kept.
    if (e.extra.ownerRecord === 48) {
      const model = locateModel(M, e, num(e.extra.ownerFields.OWNERINDEX, -1), compByFileIdx);
      return model?.type ? model : null;
    }
    return null;
  }
  if (rec === 27) {
    if (direct && direct.kind === "wire") return direct;
    const pts = wireVertices(f);
    return claim(M, doc.items.filter(i => i.kind === "wire"), i => i.points?.length === pts.length && pts.every((p, k) => samePt(p, i.points[k])));
  }
  if (rec === 26) {
    if (direct && direct.kind === "bus") return direct;
    const pts = wireVertices(f);
    return claim(M, doc.items.filter(i => i.kind === "bus"), i => i.points?.length === pts.length && pts.every((p, k) => samePt(p, i.points[k])));
  }
  if (rec === 29) {
    if (direct && direct.kind === "junction") return direct;
    const p = pt(f);
    return claim(M, doc.items.filter(i => i.kind === "junction"), i => samePt([i.x, i.y], p));
  }
  if (rec === 22) {
    if (direct && direct.kind === "noerc") return direct;
    const p = pt(f);
    return claim(M, doc.items.filter(i => i.kind === "noerc"), i => samePt([i.x, i.y], p));
  }
  if (rec === 25 || rec === 17) {
    if (direct && direct.kind === "netlabel") return direct;
    const p = pt(f), txt = textVal(e, "TEXT");
    return claim(M, doc.items.filter(i => i.kind === "netlabel"), i => samePt([i.x, i.y], p) && i.text === txt);
  }
  if (rec === 18) {
    const portLabel = M.byFileRecord.get(e.extra.file + "\0" + e.extra.index + "\0portLabel");
    if (portLabel) return portLabel;
    const p = pt(f), txt = textVal(e, "NAME") || textVal(e, "TEXT");
    return claim(M, doc.items.filter(i => i.kind === "netlabel"), i => i.text === txt && (samePt([i.x, i.y], p) || i.schPaint?.type === "port"));
  }
  if (rec === 15) {
    if (direct && direct.kind === "sheetsymbol") return direct;
    const p = pt(f);
    return claim(M, doc.items.filter(i => i.kind === "sheetsymbol"), i => samePt([i.x, i.y], p));
  }
  if (rec === 16 || rec === 32 || rec === 33) {
    const sym = sheetSymByFileIdx.get(e.extra.file + "\0" + e.extra.owner) || M.byFileRecord.get(e.extra.file + "\0" + e.extra.owner);
    if (!sym || sym.kind !== "sheetsymbol") return null;
    if (rec === 32 || rec === 33) return sym;
    return (sym.entries || []).find(en => en.name === (f.NAME || "")) || null;
  }
  if ([4, 5, 6, 7, 8, 10, 11, 12, 13, 14].includes(rec)) {
    if (e.extra.ownerRecord === 1) {
      const part = compByFileIdx.get(e.extra.file + "\0" + e.extra.owner);
      const def = part && M.defs.get(part.def);
      if (!def?.symbol?.shapes) return null;
      const sh = def.symbol.shapes.find(s => graphicMatches(rec, f, s, part, e));
      return sh ? {part, def, shape:sh} : null;
    }
    if (direct) return direct;
    const p = pt(f);
    if (rec === 4) return claim(M, doc.items.filter(i => i.kind === "label"), i => samePt([i.x, i.y], p) && i.text === textVal(e, "TEXT"));
    return claim(M, doc.items.filter(i => i.kind === "graphic"), i => graphicMatches(rec, f, {...i, kind:"path"}, null));
  }
  if (rec === 28 || rec === 209) {
    if (direct && direct.kind === "textframe") return direct;
    const a = pt(f), b = pt(f, "CORNER"), x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
    return claim(M, doc.items.filter(i => i.kind === "textframe"), i => samePt([i.x, i.y], [x, y]));
  }
  if (rec === 43) {
    const p = pt(f);
    return doc.items.find(i => i.kind === "wire" && i.points?.some((q, k) => k > 0 && onSegment(p, i.points[k - 1], q)))
      || doc.items.find(i => i.kind === "netlabel" && samePt([i.x, i.y], p)) || null;
  }
  if (rec === 45) {
    return locateModel(M, e, e.extra.index, compByFileIdx);
  }
  if (rec === 211) return direct?.kind === "compilemask" ? direct : null;
  return null;
}

// Altium's sheet styles in 10 mil units: A4 to A0, A to E, Letter, Legal, Tabloid, OrCAD A to E.
const SHEET_STYLES = [[1150,760],[1550,1110],[2230,1570],[3150,2230],[4460,3150],[950,750],[1500,950],[2000,1500],[3200,2000],
  [4200,3200],[1100,850],[1400,850],[1700,1100],[990,790],[1540,990],[2060,1560],[3260,2060],[4280,3280]];
const customSheet = f => truthy(f.USECUSTOMSHEET) && mm(f, "CUSTOMX") > 0 && mm(f, "CUSTOMY") > 0;
function sheetSize(f) {
  const size = customSheet(f) ? [mm(f, "CUSTOMX"), mm(f, "CUSTOMY")] : (SHEET_STYLES[num(f.SHEETSTYLE)] || SHEET_STYLES[0]).map(v => v * 0.254);
  return num(f.WORKSPACEORIENTATION) === 1 && size[0] > size[1] ? size.reverse() : size;
}

// The Waffle angle (Y down) of a component's frame. Altium turns the symbol ORIENTATION quarter
// turns counterclockwise and then mirrors it left to right, as real sheets show: a mirrored part at
// ORIENTATION 1 or 3 lands on its library symbol (and on its wires) only in that order. Waffle
// reflects local X first and then turns, so a mirrored part's turn runs the other way.
function componentAngle(f) {
  const o = ((num(f.ORIENTATION, 0) % 4) + 4) % 4;
  return (truthy(f.ISMIRRORED) ? o : (4 - o) % 4) * 90;
}

const COMP_KINDS = [null, "mechanical", "graphical", "netTie", "netTieNoBom", "standardNoBom", "jumper"];
const ELEC_NAMES = {0:0, 1:1, 2:2, 3:3, 4:4, 5:5, 6:6, 7:7};
const SHEET_ENTRY_SIDES = ["left", "right", "top", "bottom"];
const SHEET_ENTRY_IO = ["unspecified", "output", "input", "bidirectional"];

function checkField(M, e, target, normName) {
  const f = e.fields, rec = e.extra.recordNo;
  const val = f[normName] ?? (normName.endsWith("<n>") ? null : f[normName]);

  if (Object.hasOwn(COMMON_OUTSIDE, normName)) return {outside:COMMON_OUTSIDE[normName]};
  if (/^X<n>(_FRAC)?$|^Y<n>(_FRAC)?$/.test(normName)) {
    if (rec === 27 || rec === 26) {
      const more = wireRunOn(M, M.docForFile(e.extra.file), f, target);
      if (more === null || rec === 26 && more) return {lost:"wire/bus vertex differs"};
      return !more || wireNoteRight(M, e) ? {held:true} : {lost:"the sheet's notes do not count the wire ends joined to a pin"};
    }
    if ([6, 7].includes(rec)) {
      const pts = wireVertices(f);
      const shape = target?.shape || (target?.points ? {kind:"path", points:target.points} : null);
      if (!shape) return {lost:"polyline/polygon shape missing"};
      const mapped = target?.part ? pts.map(p => toLocal(p, target.part)) : pts;
      return shape.points?.length >= mapped.length && mapped.every((p, i) => samePt(p, shape.points[i])) ? {held:true} : {lost:"polyline/polygon vertex differs"};
    }
  }
  if (normName === "LOCATIONCOUNT" && [6, 7, 26, 27].includes(rec)) {
    const shape = target?.shape || (target?.points ? {kind:"path", points:target.points} : null);
    const count = num(f.LOCATIONCOUNT, 0);
    if (rec === 27) return shape?.points && wireRunOn(M, M.docForFile(e.extra.file), f, shape) !== null ? {held:true} : {lost:"vertex count differs"};
    return shape?.points && (shape.points.length === count || (rec === 7 && shape.points.length === count + 1)) ? {held:true} : {lost:"vertex count differs"};
  }

  if (e.kind === "FileHeader") {
    if (normName === "HEADER" || normName === "MINORVERSION" || normName === "WEIGHT") return {outside:"Altium FileHeader stream metadata."};
  }
  if (e.kind.startsWith("Stream/")) {
    if (normName === "BYTES") return {outside:"Auxiliary compound-file stream (Storage holds embedded image data); the Image records that use it are audited one by one."};
  }

  if (rec === 31) {
    if (/^(FONTIDCOUNT|FONTNAME<n>|SIZE<n>|BOLD<n>|ITALIC<n>|UNDERLINE<n>|SYSTEMFONT|DISPLAY_UNIT|USEMBCS|ISBOC|BORDERON|SHEETNUMBERSPACESIZE|SHOWTEMPLATEGRAPHICS|TEMPLATEFILENAME|CUSTOMXZONES|CUSTOMYZONES)$/.test(normName))
      return {outside:"Sheet template/display/font table preference, held on schDrawing when appearance is enabled."};
    // The snap, visible and electrical (hotspot) grids: an on/off flag and a size in DXP units with _FRAC.
    const grid = /^(SNAPGRID|VISIBLEGRID|HOTSPOTGRID)(ON|SIZE|SIZE_FRAC)$/.exec(normName);
    if (grid) {
      const [size, on] = {SNAPGRID:[target.grid, target.snapGridOn], VISIBLEGRID:[target.schDrawing?.grid, target.schDrawing?.showGrid],
        HOTSPOTGRID:[target.electricalGrid, target.electricalGridOn]}[grid[1]];
      const what = grid[1].toLowerCase().replace("grid", " grid");
      if (grid[2] === "ON") return (on !== false) === /^(T|true|1)$/i.test(f[normName]) ? {held:true} : {lost:what + " on/off"};
      return near(size, mm(f, grid[1] + "SIZE")) ? {held:true} : {lost:what + " size"};
    }
    if (/^CUSTOM(X|Y|MARGINWIDTH)(_FRAC)?$/.test(normName) && !customSheet(f)) return {outside:"Size of a custom sheet, on a sheet of a standard size."};
    if (/^CUSTOMMARGINWIDTH/.test(normName)) return near(mm(f, "CUSTOMMARGINWIDTH"), 5.08) ? {held:true} : {reason:/margin width of the sheet is not kept/};
    if (/^(SHEETSTYLE|USECUSTOMSHEET|CUSTOM[XY](_FRAC)?|WORKSPACEORIENTATION)$/.test(normName)) {
      const [w, h] = sheetSize(f), paper = target.schDrawing;
      return near(paper?.width, w) && near(paper?.height, h) ? {held:true} : {lost:"sheet size " + paper?.width + " × " + paper?.height + ", not " + w + " × " + h};
    }
    if (normName === "TITLEBLOCKON") return falsy(f.TITLEBLOCKON) ? {outside:"The sheet has no standard title block."} : {reason:/standard title block is not drawn/};
    // A font slot has a turn of its own, which the texts that use it repeat.
    if (normName === "ROTATION<n>") {
      const turn = t => f["ROTATION" + t.fields.FONTID];
      const odd = M.sheets.get(e.extra.file).find(t => turn(t) != null && num(turn(t)) % 180 !== (num(t.fields.ORIENTATION) % 2) * 90);
      return odd ? {lost:"font turned another way than its text " + odd.id} : {outside:"Turn of a font slot; each text that uses it has the same turn in its ORIENTATION."};
    }
    if (normName === "FILEVERSIONINFO") return {outside:"Altium's messages to its older versions about the features this file uses, compressed."};
    if (/^TEMPLATE(VAULT|ITEM|REVISION)(GUID|HRID)$/.test(normName)) return {outside:VAULT};
  }

  if (rec === 1) {
    const def = M.defs.get(target.def);
    if (normName === "LIBREFERENCE" || normName === "DESIGNITEMID") return def?.name === (f.LIBREFERENCE || f.DESIGNITEMID) ? {held:true} : {lost:"component definition name"};
    if (normName === "COMPONENTDESCRIPTION") return (def?.description || "") === (f.COMPONENTDESCRIPTION || "") ? {held:true} : {lost:"component description"};
    // ORIENTATION and ISMIRRORED are left out when they are 0 and F, so the always-present X also
    // checks the frame they default to.
    if (normName === "LOCATION.X" || normName === "LOCATION.X_FRAC") {
      if (!near(target.x, mm(f, "LOCATION.X"))) return {lost:"component X"};
      return sameAngle(target.angle || 0, componentAngle(f)) && !!target.mirror === truthy(f.ISMIRRORED) ? {held:true} : {lost:"component frame (orientation or mirror)"};
    }
    if (normName === "LOCATION.Y" || normName === "LOCATION.Y_FRAC") return near(target.y, -mm(f, "LOCATION.Y")) ? {held:true} : {lost:"component Y"};
    if (normName === "ORIENTATION") return sameAngle(target.angle || 0, componentAngle(f)) ? {held:true} : {lost:"component orientation"};
    if (normName === "PARTCOUNT") {
      const pc = num(f.PARTCOUNT, 1);
      if (pc <= 2) return !def?.symbol?.parts || def.symbol.parts <= 1 ? {held:true} : {lost:"part count"};
      return def?.symbol?.parts === pc - 1 || target.schPaint?.designatorUnit != null ? {held:true} : {lost:"multi-part count"};
    }
    if (normName === "CURRENTPARTID") {
      const pc = num(f.PARTCOUNT, 1), cur = num(f.CURRENTPARTID, 1);
      if (pc <= 2) return cur <= 1 ? {held:true} : {outside:"Single-part Altium component active part id."};
      return target.schPaint?.designatorUnit === cur || (target.unit || 1) === cur ? {held:true} : {lost:"current part ID"};
    }
    if (normName === "DISPLAYMODECOUNT") {
      const count = num(f.DISPLAYMODECOUNT, 1);
      if (count <= 1) return {held:true};
      const hasModes = Array.isArray(def?.symbol?.displayModes) ? def.symbol.displayModes.length >= count : (count === 2 && !!def?.symbol?.alternate);
      return hasModes ? {held:true} : {lost:"display mode count"};
    }
    if (normName === "DISPLAYMODE") {
      const actualMode = Number.isInteger(target.displayMode) ? target.displayMode : (target.alt ? 1 : 0);
      return actualMode === num(f.DISPLAYMODE, 0) ? {held:true} : {lost:"display mode"};
    }
    if (/^COMPONENTKIND(VERSION[23])?$/.test(normName)) return def?.componentKind === (COMP_KINDS[num(f.COMPONENTKINDVERSION3 ?? f.COMPONENTKINDVERSION2 ?? f.COMPONENTKIND, 0)] ?? undefined) ? {held:true} : {lost:"component kind"};
    if (normName === "ISMIRRORED") {
      if (falsy(f.ISMIRRORED)) return !target.mirror ? {held:true} : {lost:"unexpected mirror"};
      return target.mirror ? {held:true} : {lost:"ISMIRRORED=T not imported onto component"};
    }
    if (["LIBRARYPATH", "SOURCELIBRARYNAME", "TARGETFILENAME", "SHEETPARTFILENAME"].includes(normName)) return {outside:LIB_LINK};
    if (/^(SYMBOL)?(VAULT|ITEM|REVISION)GUID$/.test(normName)) return {outside:VAULT};
    if (["NOTUSEDBTABLENAME", "PARTIDLOCKED", "ALLPINCOUNT"].includes(normName)) return {outside:BOOKKEEPING};
  }

  if (rec === 2) {
    if (normName === "DESIGNATOR") return String(target.number ?? "") === String(f.DESIGNATOR ?? "") ? {held:true} : {lost:"pin number"};
    if (normName === "NAME") return (target.name || "") === (f.NAME || "") ? {held:true} : {lost:"pin name"};
    if (normName === "ELECTRICAL") return target.electrical === ELEC_NAMES[num(f.ELECTRICAL, 4)] ? {held:true} : {lost:"pin electrical type"};
    if (normName === "PINCONGLOMERATE") {
      const flags = num(f.PINCONGLOMERATE, 0), hidden = !!(flags & 4);
      return !!target.hidden === hidden ? {held:true} : {lost:"pin hidden flag"};
    }
    if (normName === "PINLENGTH" || normName === "LOCATION.X" || normName === "LOCATION.Y" || normName === "LOCATION.X_FRAC" || normName === "LOCATION.Y_FRAC") {
      // locateRecord already matched the pin endpoint's world position.
      return target ? {held:true} : {lost:"pin endpoint"};
    }
    if (normName === "SWAPIDPIN") {
      const s = String(f.SWAPIDPIN ?? "").trim();
      return (!s || s === "0") ? (!target.swapGroup ? {held:true} : {lost:"unexpected swapGroup"}) : (target.swapGroup === s ? {held:true} : {lost:"pin swapGroup"});
    }
    if (normName === "SWAPIDPART") {
      // GROUP¦&¦SEQUENCE: the pin's part-swap group and its place in that group's pin order ("¦"
      // stands in for "|", the record separator; the Windows-1252 twin of the %UTF8% text may carry
      // another stand-in byte like "Ž" 0x8E, and binary SchLib pins use "|"). An empty or "0" group
      // ("¦&¦", "¦&¦1", "0¦&¦") puts the pin in no part swap.
      const [group = "", sequence = ""] = String(textVal(e, "SWAPIDPART")).split(/[\u00a6\u017d|]&[\u00a6\u017d|]/).map(t => t.trim());
      if (!group || group === "0") {
        if (target.partSwapGroup) return {lost:"unexpected partSwapGroup " + JSON.stringify(target.partSwapGroup)};
        return {outside:"Empty or zero Altium part-swap group: the pin takes part in no part swap, so a sequence number orders nothing."};
      }
      if (target.partSwapGroup !== group) return {lost:"pin partSwapGroup (want " + JSON.stringify(group) + ", got " + JSON.stringify(target.partSwapGroup || "") + ")"};
      if (sequence && (target.partSwapSeq || "") !== sequence) return {lost:"pin partSwapSeq (want " + JSON.stringify(sequence) + ", got " + JSON.stringify(target.partSwapSeq || "") + ")"};
      if (!sequence && target.partSwapSeq) return {lost:"unexpected pin partSwapSeq " + JSON.stringify(target.partSwapSeq)};
      return {held:true};
    }
    if (/^PINDEFINEDFUNCTION(SCOUNT|<n>)$/.test(normName)) {
      const all = Object.keys(f).filter(k => /^PINDEFINEDFUNCTION\d+$/.test(k)).map(k => f[k]);
      return all.every(name => (target.name || "").split("/").includes(name)) ? {held:true} : {reason:/functions that its name leaves out are not kept/};
    }
    const symbol = ["INNER", "INNEREDGE", "OUTER", "OUTEREDGE"].some(k => num(f["SYMBOL_" + k]) > 0);
    if (/^SYMBOL_/.test(normName)) return symbol ? {reason:/symbol \(a dot, a clock\) is not drawn/} : {outside:"The pin has no symbol (a dot, a clock) for this to draw."};
    // The font and place that the pin's name or number has of its own: bit 0 of the conglomerate is for the place, bit 4 for the font.
    const own = /^(?:PIN)?(NAME|DESIGNATOR)_(POSITIONCONGLOMERATE|CUSTOM(?:FONTID|COLOR|POSITION_MARGIN(?:_FRAC)?))$/.exec(normName);
    if (own) {
      const name = own[1] === "NAME", flags = num(f.PINCONGLOMERATE), use = num(f["PIN" + own[1] + "_POSITIONCONGLOMERATE"]);
      if (flags & 4 || !(flags & (name ? 8 : 16))) return {outside:"Look of a pin text that the sheet does not show."};
      if (own[2] === "CUSTOMCOLOR") return {reason:/colour of the pin's own text is not kept/};
      const part = M.parts.get(e.extra.file + "\0" + e.extra.owner), start = toLocal(pt(f), part), pin = M.defs.get(part.def)?.schDrawing?.pins?.find(p => samePt(p.start, start) && (name ? p.name === (f.NAME || "") : p.number === String(f.DESIGNATOR ?? "")));
      if (!pin) return {lost:"drawn pin text"};
      if (own[2] !== "POSITIONCONGLOMERATE" && !(use & (own[2] === "CUSTOMFONTID" ? 16 : 1))) return {outside:"A font or place of its own that the pin text does not use."};
      const sheet = M.sheets.get(e.extra.file).find(s => s.extra.recordNo === 31).fields, slot = f[own[1] + "_CUSTOMFONTID"], font = name ? pin.nameFont : pin.numberFont;
      const fontRight = !(use & 16) ? !font : !!font && font.family === sheet["FONTNAME" + slot] && near(font.size, num(sheet["SIZE" + slot]) * 0.2032) &&
        ["BOLD", "ITALIC", "UNDERLINE"].every(k => !!font[k.toLowerCase()] === truthy(sheet[k + slot]));
      const margin = name ? pin.nameMargin : pin.numberMargin, key = own[1] + "_CUSTOMPOSITION_MARGIN";
      const placeRight = !(use & 1) ? margin === undefined : near(margin, mm(f, key) * (name ? -1 : 1));
      if (use & ~17) return {lost:"pin text turned or placed in a way that is not read"};
      if (own[2] !== "CUSTOMFONTID" && !placeRight) return {lost:"place of the pin text"};
      if (/^CUSTOMPOSITION/.test(own[2]) || fontRight) return {held:true};
      return {lost:"font of the pin text"};
    }
    if (["FORMALTYPE", "DESCRIPTION", "PINPROPAGATIONDELAY"].includes(normName)) return {outside:"Altium formal pin metadata/propagation delay outside Waffle symbol pin schema."};
  }

  if ((rec === 34 || rec === 41 && e.extra.ownerRecord === 1) && ["ORIENTATION", "JUSTIFICATION", "SHOWNAME"].includes(normName)) {
    if (truthy(f.ISHIDDEN)) return {outside:"Look of a hidden text."};
    const paint = componentPaint(e, target), just = num(f.JUSTIFICATION);
    if (normName === "SHOWNAME") return (paint?.caption === textVal(e, "NAME")) === truthy(f.SHOWNAME) ? {held:true} : {lost:"parameter name beside its value"};
    if (normName === "ORIENTATION") return paint && sameAngle(paint.angle + (target.angle || 0), -90 * num(f.ORIENTATION)) ? {held:true} : {lost:"text angle"};
    return paint?.align === ["left", "center", "right"][just % 3] && paint.baseline === ["bottom", "middle", "top"][Math.floor(just / 3)] ? {held:true} : {lost:"text justification"};
  }
  if (rec === 34) {
    if (normName === "TEXT") return target.ref === textVal(e, "TEXT") ? {held:true} : {lost:"component ref"};
    if (normName === "NAME") return {outside:"Altium designator field key ('Designator')."};
    if (normName === "ISHIDDEN") return (target.showRef === false) === truthy(f.ISHIDDEN) ? {held:true} : {lost:"designator visibility"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) {
      return target.refAt && samePt(world(target.refAt, target), pt(f), 5e-3) ? {held:true} : {lost:"designator position"};
    }
    if (normName === "ISMIRRORED") return {outside:COSMETIC};
  }

  if (rec === 41) {
    if (e.extra.ownerRecord === 1) {
      const pName = textVal(e, "NAME"), pVal = textVal(e, "TEXT"), def = M.defs.get(target.def);
      if (normName === "NAME") {
        const up = pName.toUpperCase();
        if (up === "VALUE" || up === "COMMENT") return {held:true};
        return def?.parameters && Object.hasOwn(def.parameters, pName) ? {held:true} : {lost:"parameter name " + pName};
      }
      if (normName === "TEXT") {
        const up = pName.toUpperCase();
        if (up === "VALUE" || up === "COMMENT") return target.value === pVal || def?.parameters?.[pName] === pVal ? {held:true} : {lost:"component value"};
        return def?.parameters?.[pName] === pVal ? {held:true} : {lost:"parameter value " + pName};
      }
      if (normName === "ISHIDDEN") return {outside:"Parameter visibility flag."};
      if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC", "ISMIRRORED"].includes(normName)) return {outside:COSMETIC};
    }
    if (e.extra.ownerRecord === 43) {
      const pName = textVal(e, "NAME").toUpperCase(), pVal = textVal(e, "TEXT").trim();
      if (normName === "NAME" || normName === "TEXT") {
        if (pName === "CLASSNAME") return String(target.netClass || "").split(",").includes(pVal) ? {held:true} : {lost:"directive ClassName"};
        if (pName === "DIFFERENTIALPAIR") return (target.signal || target.diffPair) ? {held:true} : {lost:"directive DifferentialPair"};
        if (pName === "DIFFERENTIALPAIRCLASSNAME") return (target.tags || []).includes(pVal) ? {held:true} : {lost:"directive DifferentialPairClassName"};
      }
      if (["ISHIDDEN", "LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) return {outside:COSMETIC};
      if (["ORIENTATION", "JUSTIFICATION", "ISMIRRORED", "SHOWNAME"].includes(normName) && truthy(f.ISHIDDEN)) return {outside:"Look of a hidden text."};
    }
    if (e.extra.ownerRecord === 48) {
      const name = textVal(e, "NAME");
      if (normName === "NAME") return Object.hasOwn(target.parameters || {}, name) ? {held:true} : {lost:"model parameter " + name};
      if (normName === "TEXT") return target.parameters?.[name] === textVal(e, "TEXT") ? {held:true} : {lost:"model parameter value " + name};
    }
  }

  if (rec === 29 || rec === 22) {
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) {
      return samePt([target.x, target.y], pt(f)) ? {held:true} : {lost:"point position"};
    }
    if (["ORIENTATION", "SYMBOL", "ISACTIVE", "SUPPRESSALL"].includes(normName)) return {outside:EDITOR_UI};
  }

  if (rec === 25 || rec === 17) {
    if (normName === "TEXT") return sameNetName(M, target, textVal(e, "TEXT")) ? {held:true} : {lost:"net/power text"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) {
      return samePt([target.x, target.y], pt(f)) ? {held:true} : {lost:"label/power position"};
    }
    if (normName === "JUSTIFICATION" || normName === "ORIENTATION") {
      if (rec === 17 && normName === "ORIENTATION") return target.schPaint?.direction === num(f.ORIENTATION, 0) ? {held:true} : {lost:"power orientation"};
      return {outside:COSMETIC};
    }
    if (rec === 17 && normName === "STYLE") return target.schPaint?.style === num(f.STYLE, 0) ? {held:true} : {lost:"power style"};
    if (rec === 17 && normName === "ISCROSSSHEETCONNECTOR") return !!target.schPaint?.offSheet === truthy(f.ISCROSSSHEETCONNECTOR) ? {held:true} : {lost:"off-sheet connector"};
    if (rec === 17 && normName === "SHOWNETNAME") return !!target.schPaint?.showName === truthy(f.SHOWNETNAME) ? {held:true} : {lost:"power showName"};
  }

  if (rec === 18) {
    if (normName === "NAME" || normName === "TEXT") return sameNetName(M, target, textVal(e, "NAME") || textVal(e, "TEXT")) ? {held:true} : {lost:"port name"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) {
      const off = target.schPaint?.offset || [0, 0];
      return samePt(pt(f), [target.x + off[0], target.y + off[1]]) ? {held:true} : {lost:"port location"};
    }
    if (normName === "WIDTH" || normName === "WIDTH_FRAC") return target.schPaint ? (near(target.schPaint.width, mm(f, "WIDTH")) ? {held:true} : {lost:"port width"}) : {reason:/Port represented by a net label/i};
    if (normName === "HEIGHT" || normName === "HEIGHT_FRAC") return target.schPaint ? (near(target.schPaint.height, mm(f, "HEIGHT") || 2.54) ? {held:true} : {lost:"port height"}) : {reason:/Port represented by a net label/i};
    if (normName === "STYLE") return target.schPaint ? (target.schPaint.style === num(f.STYLE, 0) ? {held:true} : {lost:"port style"}) : {reason:/Port represented by a net label/i};
    if (normName === "BORDERWIDTH") return num(f.BORDERWIDTH) ? {reason:/border width is not kept/} : {outside:COSMETIC};
    if (["ALIGNMENT", "TEXTCOLOR", "IOTYPE", "HARNESSTYPE"].includes(normName))
      return {reason:/Port represented by a net label|Harness name retained/i};
  }

  if (rec === 15) {
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) return samePt([target.x, target.y], pt(f)) ? {held:true} : {lost:"sheet symbol origin"};
    if (normName === "XSIZE" || normName === "XSIZE_FRAC") return near(target.w, mm(f, "XSIZE")) ? {held:true} : {lost:"sheet symbol width"};
    if (normName === "YSIZE" || normName === "YSIZE_FRAC") return near(target.h, mm(f, "YSIZE")) ? {held:true} : {lost:"sheet symbol height"};
  }
  if (rec === 16) {
    if (normName === "NAME") return target.name === (f.NAME || "") ? {held:true} : {lost:"sheet entry name"};
    if (normName === "SIDE") return target.side === (SHEET_ENTRY_SIDES[num(f.SIDE, 0)] || "left") ? {held:true} : {lost:"sheet entry side"};
    if (normName === "IOTYPE") return target.io === (SHEET_ENTRY_IO[num(f.IOTYPE, 0)] || "unspecified") ? {held:true} : {lost:"sheet entry IO"};
    // (Older Waffle exports counted ten times larger parts and marked their entries so: sch-import.js entryProps.)
    const part = f.ISNOTACCESIBLE === "T" && f.TEXTSTYLE === undefined ? 0.0000254 : 0.00000254;
    if (normName === "DISTANCEFROMTOP" || normName === "DISTANCEFROMTOP_FRAC1") return near(target.offset, num(f.DISTANCEFROMTOP, 0) * 2.54 + num(f.DISTANCEFROMTOP_FRAC1, 0) * part) ? {held:true} : {lost:"sheet entry offset"};
    if (["STYLE", "TEXTCOLOR", "ARROWKIND", "HARNESSTYPE"].includes(normName)) return {outside:COSMETIC};
  }
  if (rec === 32) {
    if (normName === "TEXT") return target.name === textVal(e, "TEXT") ? {held:true} : {lost:"sheet name"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC", "ISHIDDEN", "JUSTIFICATION"].includes(normName)) return {outside:COSMETIC};
  }
  if (rec === 33) {
    if (normName === "TEXT") return target.file === textVal(e, "TEXT") ? {held:true} : {lost:"sheet filename"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC", "ISHIDDEN", "JUSTIFICATION"].includes(normName)) return {outside:COSMETIC};
  }

  if (rec === 4) {
    const obj = target?.shape && target?.part ? target.shape : target;
    if (normName === "TEXT") return obj.text === textVal(e, "TEXT") ? {held:true} : {lost:"text"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) {
      const pos = target?.shape && target?.part ? world([obj.x, obj.y], target.part) : [obj.x, obj.y];
      return samePt(pos, pt(f)) ? {held:true} : {lost:"text position"};
    }
    if (["JUSTIFICATION", "ORIENTATION", "ISHIDDEN"].includes(normName)) return {outside:COSMETIC};
    // A component's text is mirrored with its component.
    if (normName === "ISMIRRORED") return target.part && !!target.part.mirror === truthy(f.ISMIRRORED) ? {held:true} : {lost:"mirrored text"};
  }

  if ([5, 6, 7, 8, 10, 11, 12, 13, 14].includes(rec)) {
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC", "CORNER.X", "CORNER.Y", "CORNER.X_FRAC", "CORNER.Y_FRAC", "RADIUS", "RADIUS_FRAC", "SECONDARYRADIUS", "SECONDARYRADIUS_FRAC", "STARTANGLE", "ENDANGLE"].includes(normName)) {
      const shape = target?.shape || (target?.kind === "graphic" ? {...target, kind:"path"} : null);
      return shape && graphicMatches(rec, f, shape, target?.part || null) ? {held:true} : {lost:"graphic geometry"};
    }
    if (rec === 10 && ["CORNERXRADIUS", "CORNERYRADIUS", "CORNERXRADIUS_FRAC", "CORNERYRADIUS_FRAC"].includes(normName)) {
      return {reason:/Rounded rectangles use square corners/i};
    }
  }

  if (normName === "TRANSPARENT" && [7, 8, 10, 14].includes(rec))
    return truthy(f.TRANSPARENT) && truthy(f.ISSOLID) ? {reason:/transparent fill is drawn solid/} : {outside:"The shape has no fill to see through, or an opaque one, as Waffle draws it."};
  if (rec === 211) {
    if (/^(LOCATION|CORNER)\.[XY](_FRAC)?$/.test(normName)) {
      const a = pt(f), b = pt(f, "CORNER");
      return samePt([target.x, target.y], [Math.min(a[0], b[0]), Math.min(a[1], b[1])]) && near(target.w, Math.abs(b[0] - a[0])) && near(target.h, Math.abs(b[1] - a[1])) &&
        (target.enabled === false) === truthy(f.COLLAPSED) ? {held:true} : {lost:"compile mask bounds or state"};
    }
    if (normName === "COLLAPSED") return (target.enabled === false) === truthy(f.COLLAPSED) ? {held:true} : {lost:"compile mask state"};
  }

  if (rec === 28 || rec === 209) {
    if (normName === "TEXT") return target.text === textVal(e, "TEXT").replace(/~1/g, "\n") ? {held:true} : {lost:"note text"};
    if (normName === "SHOWBORDER") return !!target.border === truthy(f.SHOWBORDER) ? {held:true} : {lost:"note border"};
    if (["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC", "CORNER.X", "CORNER.Y", "CORNER.X_FRAC", "CORNER.Y_FRAC"].includes(normName)) {
      const a = pt(f), b = pt(f, "CORNER"), x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
      return samePt([target.x, target.y], [x, y]) && near(target.w, Math.abs(b[0] - a[0])) && near(target.h, Math.abs(b[1] - a[1])) ? {held:true} : {lost:"note bounds"};
    }
    if (["ALIGNMENT", "WORDWRAP", "CLIPTORECT", "TEXTMARGIN", "AUTHOR"].includes(normName)) return {outside:COSMETIC};
  }

  if (rec === 43 && normName === "ORIENTATION") return {outside:"Side on which the directive's symbol is drawn; its wire or net label carries the directive here."};
  if (rec === 43 && normName === "NAME") return {outside:"Altium directive label; directive parameters are audited on RECORD=41."};
  if (rec === 43 && ["LOCATION.X", "LOCATION.Y", "LOCATION.X_FRAC", "LOCATION.Y_FRAC"].includes(normName)) return {held:true};

  if (rec === 45) {
    if (normName === "MODELNAME") return (target.footprintName ?? target.name) === (f.MODELNAME || "") ? {held:true} : {lost:"model name"};
    if (normName === "MODELTYPE" && target.type) return target.type === (f.MODELTYPE || "PCBLIB").toUpperCase() ? {held:true} : {lost:"model type"};
    if (["MODELTYPE", "DESCRIPTION", "USECOMPONENTLIBRARY", "DATAFILECOUNT", "MODELDATAFILE<n>", "MODELDATAFILEENTITY<n>", "MODELDATAFILEKIND<n>", "ISCURRENT", "DATALINKSLOCKED", "DATABASEDATALINKSLOCKED", "INTEGRATEDMODEL", "DATABASEMODEL", "MODELVAULTGUID", "MODELITEMGUID", "MODELREVISIONGUID"].includes(normName))
      return {outside:"Altium model implementation metadata; footprint association is checked on MODELNAME."};
  }

  return null;
}

function account(entries, imported, files) {
  const M = indexContext(entries, imported, files);
  // First pass: locate components and sheet symbols so child records can resolve their owner.
  const compByFileIdx = M.parts = new Map(), sheetSymByFileIdx = new Map();
  const targetOf = new Map(), statusOf = new Map(), rows = new Map();
  const row = id => rows.get(id) || rows.set(id, {id, source:0, held:0, reported:0, outside:0, lost:0, unmapped:0, unplaced:0, detail:[]}).get(id);

  const ordered = [
    ...entries.filter(e => e.extra.recordNo === 1 || e.extra.recordNo === 15),
    ...entries.filter(e => e.extra.recordNo !== 1 && e.extra.recordNo !== 15),
  ];

  for (const e of ordered) {
    const r = row(e.kind);
    r.source++;
    let s, t = null;
    const rep = reportOf(M, e);
    if (e.extra.template) {
      s = "outside";
    } else if (e.kind === "FileHeader" || e.kind.startsWith("Stream/")) {
      t = locateRecord(M, e, compByFileIdx, sheetSymByFileIdx);
      s = "outside";
    } else {
      t = locateRecord(M, e, compByFileIdx, sheetSymByFileIdx);
      if (t) {
        s = "held";
        if (e.extra.recordNo === 1) compByFileIdx.set(e.extra.file + "\0" + e.extra.index, t);
        if (e.extra.recordNo === 15) sheetSymByFileIdx.set(e.extra.file + "\0" + e.extra.index, t);
      } else if (excuses(rep, objectReason(e))) {
        s = "reported";
      } else {
        s = "lost";
      }
    }
    if (t) targetOf.set(e, t);
    statusOf.set(e, s);
    r[s]++;
    if (s === "lost" && r.detail.length < 6) {
      r.detail.push(e.id + " (RECORD=" + e.fields.RECORD + "): " +
        (rep?.status === "approximated"
          ? "not found in model (approximation reason did not excuse absence: " + JSON.stringify(rep.reason || "") + ")"
          : "not found in model and not reported"));
    }
  }

  for (const e of entries) {
    const s = statusOf.get(e), t = targetOf.get(e), rep = reportOf(M, e);
    for (const [rawName, value] of Object.entries(e.fields)) {
      const name = normField(e.kind, rawName), r = row(e.kind + "." + name);
      r.source++;
      let how;
      if (s === "outside") how = "outside";
      else {
        const res = t ? checkField(M, e, t, name) : (Object.hasOwn(COMMON_OUTSIDE, name) ? {outside:COMMON_OUTSIDE[name]} : null);
        const repMatch = excuses(rep, res?.reason);
        if (res?.outside) how = "outside";
        else if (res?.held) how = "held";
        else if (s === "reported" || repMatch) how = "reported";
        else if (s === "lost") how = "unplaced";
        else if (!res) how = "unmapped";
        else how = "lost";
      }
      r[how]++;
      if ((how === "lost" || how === "unmapped") && r.detail.length < 6) {
        const res = t ? checkField(M, e, t, name) : null;
        r.detail.push(e.id + "." + rawName + " = " + JSON.stringify(value) + (res?.lost ? " (" + res.lost + ")" : how === "unmapped" ? " (unmapped)" : ""));
      }
    }
  }

  return [...rows.values()].map(r => ({
    id:r.id,
    pass:r.lost + r.unmapped === 0,
    gating:true,
    metric:{source:r.source, held:r.held, reported:r.reported, outside:r.outside, lost:r.lost, unmapped:r.unmapped, unplaced:r.unplaced},
    detail:r.detail,
  }));
}

module.exports = {FIXTURES, census, account};
