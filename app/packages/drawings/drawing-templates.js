"use strict";
// WaffleDrawingTemplates: reusable drawing sheet templates (ISO A4/A3, ANSI A/B/C,
// Fabrication, Assembly, and user/project custom templates) plus Title Block layout
// definitions, custom fields, and live special token resolution (=Title, =Revision,
// =Date, =Sheet, =BoardThickness, =LayerCount, etc.). DOM-free.
globalThis.WaffleDrawingTemplates = (() => {
  const TEMPLATE_VERSION = 1;
  const STORAGE_KEY = "waffle.drawingTemplates.v1";
  const MAX_TEMPLATE_BYTES = 512 * 1024;
  const VIEW_TYPES = new Set(["board", "assembly", "isometric", "drill-table", "layer-stack", "stackup-legend", "impedance-table", "bom", "notes", "revisions", "section", "detail"]);
  const PRESETS = new Set(["empty", "full", "fabrication", "fabrication-full", "assembly"]);
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const fin = v => typeof v === "number" && Number.isFinite(v);
  const clamp = (v, lo, hi, d) => fin(+v) && v !== null && v !== "" ? Math.min(hi, Math.max(lo, +v)) : d;
  const r4 = v => Math.round(v * 1e4) / 1e4 + 0;
  const text = (v, n = 256) => str(v) ? v.slice(0, n) : "";
  const clone = v => v === undefined ? v : JSON.parse(JSON.stringify(v));
  const newId = () => globalThis.Waffle?.id?.() || ("t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
  const utf8Bytes = s => {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; }
      else n += 3;
    }
    return n;
  };
  const OZ = 0.035;

  // ------------------------------------------------------------------ special tokens
  const TOKENS = Object.freeze([
    {token: "=Title", label: "Title", desc: "Drawing title or document name"},
    {token: "=DocumentNumber", label: "Drawing No.", desc: "Drawing / document number"},
    {token: "=Revision", label: "Revision", desc: "Current revision letter"},
    {token: "=Date", label: "Date", desc: "Revision or current date (YYYY-MM-DD)"},
    {token: "=DrawnBy", label: "Author", desc: "Drawn by / author"},
    {token: "=CheckedBy", label: "Checked by", desc: "Checker name"},
    {token: "=ApprovedBy", label: "Approved by", desc: "Approver name"},
    {token: "=Company", label: "Company", desc: "Company name"},
    {token: "=Scale", label: "Scale", desc: "Primary board view scale"},
    {token: "=Sheet", label: "Sheet", desc: "Sheet number of total (e.g. 1 of 2)"},
    {token: "=SheetNumber", label: "Sheet #", desc: "Current sheet index"},
    {token: "=SheetCount", label: "Sheet total", desc: "Total number of sheets"},
    {token: "=SheetName", label: "Sheet name", desc: "Name of current sheet"},
    {token: "=Size", label: "Sheet size", desc: "Paper size (e.g. A3, ANSI B)"},
    {token: "=Project", label: "Project", desc: "Project name"},
    {token: "=Board", label: "Board", desc: "PCB layout name"},
    {token: "=BoardThickness", label: "Thickness", desc: "Total stackup thickness (mm)"},
    {token: "=LayerCount", label: "Layers", desc: "Copper layer count"},
    {token: "=CopperWeight", label: "Copper oz", desc: "Outer copper weight"},
    {token: "=BoardSize", label: "Board size", desc: "Board outline W × H (mm)"},
    {token: "=HoleCount", label: "Holes", desc: "Total drill count"},
    {token: "=Variant", label: "Variant", desc: "Active assembly variant"},
    {token: "=Units", label: "Units", desc: "Drawing units (mm)"}
  ]);

  // Resolve =TokenName, ="Token Name", ='Token Name', and ${TokenName} expressions
  // against a case-insensitive map. Requires a leading boundary before `=` (matching
  // sch-appearance.js) so URLs (?date=Date) and equations (R=scale) are never corrupted.
  // Recursion/cycle safe via maxDepth and active token set.
  function resolveTokens(raw, tokenMap, maxDepth = 4) {
    if (!str(raw) || !raw) return "";
    if (!tokenMap || (!raw.includes("=") && !raw.includes("${"))) return raw;
    const lookup = k => {
      const low = k.trim().toLowerCase();
      return Object.prototype.hasOwnProperty.call(tokenMap, low) ? tokenMap[low] : undefined;
    };
    const expand = (input, depth, seen) => {
      if (depth >= maxDepth) return input;
      const replaceOne = (match, lead, name) => {
        const low = String(name ?? "").trim().toLowerCase();
        if (!low || seen.has(low)) return match;
        const val = lookup(low);
        if (val === undefined) return match;
        const nextSeen = new Set(seen);
        nextSeen.add(low);
        return lead + expand(String(val), depth + 1, nextSeen);
      };
      let out = input.replace(/\$\{([A-Za-z_][^}]*)\}/g, (match, name) => replaceOne(match, "", name));
      out = out.replace(/(^|[\s([{,;:/])=(?:"([^"]+)"|'([^']+)'|([A-Za-z_][A-Za-z0-9_]*))/g,
        (match, lead, dq, sq, bare) => replaceOne(match, lead, dq ?? sq ?? bare));
      return out;
    };
    return expand(raw, 0, new Set());
  }

  function buildTokenMap(ctx, sheetIndex, baseFields) {
    const map = {};
    const put = (k, v) => { if (v !== undefined && v !== null) map[k.toLowerCase()] = String(v); };
    const {project, doc, drawing} = ctx || {};
    const sheets = drawing?.sheets || [];
    const sheet = sheets[sheetIndex] || sheets[0] || {};
    const f = baseFields || {};

    // Project and drawing custom parameters first (lowest priority for built-ins)
    const P = project?.parameters;
    if (Array.isArray(P)) {
      for (const p of P) if (p && str(p.name)) put(p.name, p.value ?? "");
    } else if (plain(P)) {
      for (const [k, v] of Object.entries(P)) put(k, v ?? "");
    }
    if (plain(drawing?.parameters)) {
      for (const [k, v] of Object.entries(drawing.parameters)) put(k, v ?? "");
    }

    // Standard fields
    put("Title", f.title || doc?.name || "");
    put("DocumentNumber", f.number || "");
    put("DrawingNumber", f.number || "");
    put("Revision", f.revision || "");
    put("Rev", f.revision || "");
    put("RevisionStatus", f.revisionStatus || "");
    put("Date", f.date || "");
    put("DrawnBy", f.drawn || "");
    put("Author", f.drawn || "");
    put("CheckedBy", f.checked || "");
    put("ApprovedBy", f.approved || "");
    put("Company", f.company || "");
    put("CompanyName", f.company || "");
    put("Scale", f.scale || "NTS");
    put("Sheet", f.sheet || ((sheetIndex + 1) + " of " + Math.max(1, sheets.length)));
    put("SheetNumber", String(sheetIndex + 1));
    put("SheetCount", String(Math.max(1, sheets.length)));
    put("SheetTotal", String(Math.max(1, sheets.length)));
    put("SheetName", sheet.name || ("Sheet " + (sheetIndex + 1)));
    put("Size", f.size || sheet.size || "A3");
    put("SheetSize", f.size || sheet.size || "A3");
    put("Project", f.project || project?.name || "");
    put("ProjectName", f.project || project?.name || "");
    put("Board", f.board || "");
    put("BoardName", f.board || "");
    put("Variant", f.variant || "");
    put("Units", f.units || "mm");

    // Live board / stackup derived tokens
    let thickness = null, several = null, cuCount = null, outerOz = "", boardSize = "", holeCount = "";
    try {
      const board = ctx?.boardDoc?.();
      if (board) {
        let G = null;
        try { G = ctx.geometry?.({}); } catch { G = null; }
        if (G?.stacks?.length > 1) several = [...new Set(G.stacks.map(s => s.thickness.toFixed(3)))].join(" / ");
        const stack = G?.stack || globalThis.WaffleStackup?.get?.(board) || null;
        if (stack?.layers?.length) {
          const cu = stack.layers.filter(l => l.type === "Signal" || l.type === "Plane");
          cuCount = cu.length;
          thickness = G?.thickness != null ? G.thickness : stack.layers.reduce((s, l) => s + (fin(l.thickness) ? l.thickness : 0), 0);
          if (cu[0]?.thickness > 0) {
            if (globalThis.WaffleDrawingFab?.fmtOz) outerOz = globalThis.WaffleDrawingFab.fmtOz(cu[0].thickness);
            else {
              const oz = globalThis.WaffleStackup?.weight ? globalThis.WaffleStackup.weight(cu[0].thickness) : cu[0].thickness / OZ;
              outerOz = (Math.abs(oz - Math.round(oz * 4) / 4) < 0.04 ? +(Math.round(oz * 4) / 4).toFixed(2) : +oz.toFixed(2)) + " oz";
            }
          }
        }
        if (G?.extents?.length === 4) {
          boardSize = (G.extents[2] - G.extents[0]).toFixed(1) + " × " + (G.extents[3] - G.extents[1]).toFixed(1) + " mm";
        }
        if (G?.holes) holeCount = String(G.holes.length);
      }
    } catch { /* board optional */ }

    put("BoardThickness", several ? several + " mm" : thickness != null ? thickness.toFixed(3) + " mm" : "");
    put("LayerCount", cuCount != null ? String(cuCount) : "");
    put("CopperWeight", outerOz);
    put("BoardSize", boardSize);
    put("HoleCount", holeCount);
    return map;
  }

  // ------------------------------------------------------------------ title block schema & layout
  const TITLE_BLOCK_STYLES = Object.freeze([
    {id: "waffle", label: "Standard (Waffle)", w: 180, h: 36},
    {id: "iso", label: "ISO 7200", w: 180, h: 36},
    {id: "ansi", label: "ANSI Y14.1", w: 177.8, h: 38.1}
  ]);
  const STYLE_IDS = new Set(TITLE_BLOCK_STYLES.map(s => s.id));
  const FIELD_KEYS = Object.freeze(["company", "title", "number", "revision", "drawn", "checked", "approved", "date", "size", "scale", "sheet", "project", "board", "variant", "units"]);

  function normalizeTitleBlock(raw) {
    if (!plain(raw)) return null;
    const out = {};
    if (str(raw.style) && STYLE_IDS.has(raw.style)) out.style = raw.style;
    if (plain(raw.fields)) {
      const f = {};
      for (const k of FIELD_KEYS) {
        if (str(raw.fields[k]) && raw.fields[k].trim()) f[k] = raw.fields[k].slice(0, 256);
      }
      if (Object.keys(f).length) out.fields = f;
    }
    if (Array.isArray(raw.customFields)) {
      const seen = new Set();
      const cf = raw.customFields.slice(0, 16).filter(plain).map((c, i) => {
        let id = str(c.id) && c.id.trim() ? c.id.trim().slice(0, 48) : "";
        if (!id || seen.has(id)) {
          let n = i + 1;
          id = "cf" + n;
          while (seen.has(id)) id = "cf" + (++n);
        }
        seen.add(id);
        return {id, label: text(c.label, 48).trim() || ("Field " + (i + 1)), value: text(c.value, 256)};
      });
      if (cf.length) out.customFields = cf;
    }
    // Reset to defaults (waffle style with no field overrides or custom fields) normalizes to null.
    if (!out.fields && !out.customFields && (!out.style || out.style === "waffle")) return null;
    return Object.keys(out).length ? out : null;
  }

  const FIELD_TOKEN_ALIASES = Object.freeze({
    title: ["title"],
    number: ["documentnumber", "drawingnumber"],
    revision: ["revision", "rev"],
    date: ["date"],
    drawn: ["drawnby", "author"],
    checked: ["checkedby"],
    approved: ["approvedby"],
    company: ["company", "companyname"],
    scale: ["scale"],
    sheet: ["sheet"],
    size: ["size", "sheetsize"],
    project: ["project", "projectname"],
    board: ["board", "boardname"],
    variant: ["variant"],
    units: ["units"]
  });

  // Resolves title block fields & custom fields with live token expansion.
  function resolveTitleBlock(ctx, sheetIndex, baseFields) {
    const tb = normalizeTitleBlock(ctx?.drawing?.titleBlock) || {};
    const style = tb.style || "waffle";
    const baseTokens = buildTokenMap(ctx, sheetIndex, baseFields);
    const rawFields = tb.fields || {};
    const fields = {...baseFields};
    for (const k of FIELD_KEYS) {
      const src = rawFields[k] !== undefined ? rawFields[k] : baseFields[k];
      fields[k] = resolveTokens(String(src ?? ""), baseTokens);
    }
    // Feed resolved title-block fields into token lookup so custom fields and downstream
    // consumers see overrides made in tb.fields (e.g. =Company or =Title).
    const tokens = {...baseTokens};
    for (const k of FIELD_KEYS) {
      if (fields[k] !== undefined && fields[k] !== null) {
        for (const alias of FIELD_TOKEN_ALIASES[k] || []) tokens[alias] = String(fields[k]);
      }
    }
    const customFields = (tb.customFields || []).map(c => ({
      id: c.id,
      label: resolveTokens(c.label, tokens),
      rawValue: c.value,
      value: resolveTokens(c.value, tokens)
    }));
    const meta = TITLE_BLOCK_STYLES.find(s => s.id === style) || TITLE_BLOCK_STYLES[0];
    const extraRows = Math.ceil(customFields.length / 4);
    const extraH = extraRows * 8;
    return {style, fields, rawFields, customFields, tokens, w: meta.w, h: meta.h + extraH, baseH: meta.h, extraH};
  }

  // Returns the geometric grid rows for painting any title block style (plus optional custom fields strip).
  function titleBlockRows(resolved, textSize = 2.5) {
    const f = resolved.fields, w = resolved.w;
    let baseRows;
    if (resolved.style === "iso") {
      // ISO 7200 layout (180 × 36 mm)
      baseRows = [
        [0, 12, [[0, 62, "Legal owner / company", f.company, 3.2, true], [62, 78, "Title", f.title, 3.8, true], [140, 40, "Doc. Type", "FAB / ASM", textSize]]],
        [12, 8, [[0, 62, "Identification No.", f.number, 3, true], [62, 24, "Rev.", f.revision, 3, true], [86, 36, "Date of issue", f.date, textSize], [122, 26, "Scale", f.scale, textSize], [148, 32, "Sheet", f.sheet, textSize]]],
        [20, 8, [[0, 45, "Created by", f.drawn, textSize], [45, 45, "Checked by", f.checked, textSize], [90, 45, "Approved by", f.approved, textSize], [135, 22, "Size", f.size, textSize], [157, 23, "Units", f.units, textSize]]],
        [28, 8, [[0, 60, "Project", f.project, textSize], [60, 65, "Board", f.board, textSize], [125, 55, "Variant", f.variant, textSize]]]
      ];
    } else if (resolved.style === "ansi") {
      // ANSI Y14.1 layout (177.8 × 38.1 mm)
      baseRows = [
        [0, 12.7, [[0, 63.5, "COMPANY", f.company, 3.2, true], [63.5, 114.3, "TITLE", f.title, 3.8, true]]],
        [12.7, 8.4, [[0, 20, "SIZE", f.size, 3, true], [20, 88.8, "DWG. NO.", f.number, 3, true], [108.8, 22, "REV", f.revision, 3, true], [130.8, 47, "SCALE", f.scale, textSize]]],
        [21.1, 8.5, [[0, 44.5, "DRAWN", f.drawn, textSize], [44.5, 44.5, "CHECKED", f.checked, textSize], [89, 44.5, "APPROVED", f.approved, textSize], [133.5, 44.3, "DATE", f.date, textSize]]],
        [29.6, 8.5, [[0, 58, "PROJECT", f.project, textSize], [58, 52, "BOARD", f.board, textSize], [110, 38, "SHEET", f.sheet, textSize], [148, 29.8, "UNITS", f.units, textSize]]]
      ];
    } else {
      // Standard Waffle layout (180 × 36 mm) — matches original frameAndTitle byte-for-byte when extraH === 0
      baseRows = [
        [0, 12, [[0, 60, "Company", f.company, 3.2, true], [60, 120, "Title", f.title, 4, true]]],
        [12, 8, [[0, 45, "Drawn", f.drawn, textSize], [45, 45, "Checked", f.checked, textSize], [90, 45, "Approved", f.approved, textSize], [135, 45, "Date", f.date, textSize]]],
        [20, 8, [[0, 70, "Drawing number", f.number, 3, true], [70, 18, f.revisionStatus ? "Rev · " + f.revisionStatus : "Rev", f.revision, 3, true], [88, 22, "Size", f.size, textSize], [110, 34, "Scale", f.scale, textSize], [144, 36, "Sheet", f.sheet, textSize]]],
        [28, 8, [[0, 60, "Project", f.project, textSize], [60, 50, "Board", f.board, textSize], [110, 45, "Variant", f.variant, textSize], [155, 25, "Units", f.units, textSize]]]
      ];
    }

    const custom = resolved.customFields || [];
    if (!custom.length) return baseRows;

    // Prepend custom field rows above the standard rows
    const topRows = [];
    for (let r = 0; r < custom.length; r += 4) {
      const slice = custom.slice(r, r + 4);
      const cw = w / slice.length;
      const cells = slice.map((c, i) => [i * cw, cw, c.label, c.value, textSize, false]);
      topRows.push([(r / 4) * 8, 8, cells]);
    }
    const shift = topRows.length * 8;
    return [...topRows, ...baseRows.map(([y, hh, cells]) => [y + shift, hh, cells])];
  }

  // ------------------------------------------------------------------ built-in drawing templates
  const FAB_NOTES = Object.freeze([
    "Board material, copper weights, and finished thickness: see the graphical stackup legend.",
    "All dimensions are in millimetres. Hole sizes are finished plated/unplated sizes.",
    "Drill symbols match the drill table. Layer pairs, slots, and back-drills are specified separately.",
    "Controlled-impedance traces shall meet targets and tolerances per the impedance table.",
    "Fabricate per IPC-6012 Class 2 unless otherwise specified. Remove burrs and sharp edges."
  ]);
  // The last note on a flex or rigid-flex board, whose standard is another one.
  const FLEX_NOTE = "Fabricate per IPC-6013 Class 2 unless otherwise specified. Remove burrs and sharp edges.";

  const BUILTIN_TEMPLATES = Object.freeze([
    {
      version: TEMPLATE_VERSION, id: "iso-a4-land", name: "ISO A4 Landscape", builtin: true,
      description: "ISO A4 landscape sheet (297 × 210 mm) with ISO 7200 title block.",
      size: "A4", orientation: "landscape",
      titleBlock: {style: "iso", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "iso-a4-port", name: "ISO A4 Portrait", builtin: true,
      description: "ISO A4 portrait sheet (210 × 297 mm) with ISO 7200 title block.",
      size: "A4", orientation: "portrait",
      titleBlock: {style: "iso", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "iso-a3-land", name: "ISO A3 Landscape", builtin: true,
      description: "ISO A3 landscape sheet (420 × 297 mm) with standard title block.",
      size: "A3", orientation: "landscape",
      titleBlock: {style: "waffle", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "ansi-a-land", name: "ANSI A Landscape", builtin: true,
      description: "ANSI A landscape sheet (11 × 8.5 in) with ANSI Y14.1 title block.",
      size: "ANSI A", orientation: "landscape",
      titleBlock: {style: "ansi", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "ansi-b-land", name: "ANSI B Landscape", builtin: true,
      description: "ANSI B landscape sheet (17 × 11 in) with ANSI Y14.1 title block.",
      size: "ANSI B", orientation: "landscape",
      titleBlock: {style: "ansi", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "ansi-c-land", name: "ANSI C Landscape", builtin: true,
      description: "ANSI C landscape sheet (22 × 17 in) with ANSI Y14.1 title block.",
      size: "ANSI C", orientation: "landscape",
      titleBlock: {style: "ansi", fields: {title: "=Title", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"}},
      preset: "empty"
    },
    {
      version: TEMPLATE_VERSION, id: "fabrication", name: "Fabrication Drawing", builtin: true,
      description: "Complete PCB fabrication sheet: board view, drill table (pairs/back-drills/slots), graphical stackup legend, impedance table, notes and revisions.",
      size: "A3", orientation: "landscape",
      titleBlock: {
        style: "waffle",
        fields: {title: "=Title — Fabrication", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"},
        customFields: [
          {id: "cf-layers", label: "Layers", value: "=LayerCount"},
          {id: "cf-thick", label: "Board thickness", value: "=BoardThickness"},
          {id: "cf-cu", label: "Outer copper", value: "=CopperWeight"},
          {id: "cf-holes", label: "Total holes", value: "=HoleCount"}
        ]
      },
      notes: [...FAB_NOTES],
      preset: "fabrication-full"
    },
    {
      version: TEMPLATE_VERSION, id: "assembly", name: "Assembly Drawing", builtin: true,
      description: "PCB assembly sheet: top and bottom assembly views, bill of materials, and 3D isometric view.",
      size: "A3", orientation: "landscape",
      titleBlock: {
        style: "waffle",
        fields: {title: "=Title — Assembly", number: "=DocumentNumber", revision: "=Revision", date: "=Date", sheet: "=Sheet"},
        customFields: [
          {id: "cf-variant", label: "Assembly variant", value: "=Variant"},
          {id: "cf-size", label: "Board outline", value: "=BoardSize"}
        ]
      },
      preset: "assembly"
    }
  ]);

  // On-screen names of the built-in templates, in Waffle's sentence case. The stored names stay as they are: a new
  // drawing takes its template's name, and a template exported as JSON carries its name and description.
  const BUILTIN_LABELS = Object.freeze({
    "iso-a4-land": ["ISO A4 landscape"], "iso-a4-port": ["ISO A4 portrait"], "iso-a3-land": ["ISO A3 landscape"],
    "ansi-a-land": ["ANSI A landscape"], "ansi-b-land": ["ANSI B landscape"], "ansi-c-land": ["ANSI C landscape"],
    "fabrication": ["Fabrication drawing"],
    "assembly": ["Assembly drawing", "PCB assembly sheet: top and bottom assembly views, bill of materials, and 3D isometric view."]
  });
  const labelOf = tpl => {
    const [name, description] = (tpl.builtin && BUILTIN_LABELS[tpl.id]) || [];
    return {name: name || tpl.name, description: description || tpl.description || ""};
  };

  // ------------------------------------------------------------------ custom template storage & CRUD
  function validSize(s) {
    const sizes = globalThis.WaffleDrawingViews?.SIZES;
    return sizes ? !!sizes[s] : ["A4", "A3", "A2", "A1", "A0", "ANSI A", "ANSI B", "ANSI C", "ANSI D", "ANSI E"].includes(s);
  }

  function sanitizeOptions(raw) {
    if (!plain(raw)) return undefined;
    const out = {};
    for (const [k, v] of Object.entries(raw).slice(0, 16)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v === "boolean" || fin(v) || str(v) || Array.isArray(v)) out[k] = clone(v);
    }
    return Object.keys(out).length ? out : undefined;
  }

  function normalizeTemplate(raw) {
    if (!plain(raw)) throw Error("Template must be a JSON object.");
    if (raw.version != null && raw.version !== TEMPLATE_VERSION) throw Error("Unsupported drawing template version.");
    const name = text(raw.name, 80).trim();
    if (!name) throw Error("A drawing template needs a name.");
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "template";
    const id = text(raw.id, 64).trim() || ("tpl-" + slug + "-" + newId()).slice(0, 64);
    const out = {
      version: TEMPLATE_VERSION,
      id,
      name,
      description: text(raw.description, 240).trim(),
      builtin: false,
      size: validSize(raw.size) ? raw.size : "A3",
      orientation: raw.orientation === "portrait" ? "portrait" : "landscape"
    };
    const tb = normalizeTitleBlock(raw.titleBlock);
    if (tb) out.titleBlock = tb;
    if (plain(raw.parameters)) {
      const params = {};
      for (const [k, v] of Object.entries(raw.parameters).slice(0, 32)) {
        if (/^[A-Za-z_][\w]{0,63}$/.test(k) && str(v) && v.trim()) params[k] = v.slice(0, 256);
      }
      if (Object.keys(params).length) out.parameters = params;
    }
    if (Array.isArray(raw.notes)) {
      const notes = raw.notes.slice(0, 50).map(n => str(n) ? n.slice(0, 2000) : plain(n) && str(n.text) ? n.text.slice(0, 2000) : "").filter(s => s.trim());
      if (notes.length) out.notes = notes;
    }
    const allowedViews = globalThis.WaffleDrawingViews?.VIEW_TYPES || VIEW_TYPES;
    if (Array.isArray(raw.views)) {
      const views = raw.views.slice(0, 40).filter(plain).map(v => {
        const type = text(v.type, 40).trim();
        if (!allowedViews.has(type)) return null;
        const opts = sanitizeOptions(v.options);
        return {
          type,
          x: r4(clamp(v.x, -5000, 5000, 20)),
          y: r4(clamp(v.y, -5000, 5000, 20)),
          scale: r4(fin(+v.scale) && +v.scale > 0 ? clamp(v.scale, 0.01, 100, 1) : 1),
          ...(v.side === "Bottom" ? {side: "Bottom"} : v.side === "Top" ? {side: "Top"} : {}),
          ...(str(v.title) && v.title.trim() ? {title: v.title.slice(0, 120)} : {}),
          ...(opts ? {options: opts} : {})
        };
      }).filter(Boolean);
      if (views.length) out.views = views;
    }
    if (str(raw.preset) && PRESETS.has(raw.preset.trim())) out.preset = raw.preset.trim();
    return out;
  }

  function validateTemplate(raw) {
    normalizeTemplate(raw);
    return true;
  }

  function loadUserTemplates() {
    try {
      const raw = globalThis.localStorage?.getItem?.(STORAGE_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.map(t => { try { return normalizeTemplate(t); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  function saveUserTemplates(list) {
    try {
      if (!globalThis.localStorage?.setItem) return false;
      globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
      return true;
    } catch { return false; }
  }

  function listTemplates(project) {
    const out = BUILTIN_TEMPLATES.map(t => clone(t));
    const seen = new Set(out.map(t => t.id));
    for (const raw of Array.isArray(project?.drawingTemplates) ? project.drawingTemplates : []) {
      try {
        const t = normalizeTemplate(raw);
        if (!seen.has(t.id)) { t.scope = "project"; out.push(t); seen.add(t.id); }
      } catch { /* skip malformed */ }
    }
    for (const t of loadUserTemplates()) {
      if (!seen.has(t.id)) { t.scope = "user"; out.push(t); seen.add(t.id); }
    }
    return out;
  }

  function getTemplate(project, idOrObj) {
    if (plain(idOrObj)) return idOrObj.builtin ? clone(idOrObj) : normalizeTemplate(idOrObj);
    if (!str(idOrObj)) return null;
    return listTemplates(project).find(t => t.id === idOrObj || t.name.toLowerCase() === idOrObj.toLowerCase()) || null;
  }

  function saveTemplate(project, raw, {scope = "project"} = {}) {
    const tpl = normalizeTemplate(raw);
    if (BUILTIN_TEMPLATES.some(b => b.id === tpl.id)) {
      tpl.id = ("custom-" + tpl.id + "-" + newId()).slice(0, 64);
    }
    if (scope === "user") {
      const list = loadUserTemplates().filter(t => t.id !== tpl.id);
      list.push(tpl);
      if (!saveUserTemplates(list)) throw Error("Could not save user template to browser storage.");
      return {...tpl, scope: "user"};
    }
    if (!project) throw Error("Project is required to save a project template.");
    if (!Array.isArray(project.drawingTemplates)) project.drawingTemplates = [];
    project.drawingTemplates = project.drawingTemplates.filter(t => t?.id !== tpl.id);
    project.drawingTemplates.push(tpl);
    return {...tpl, scope: "project"};
  }

  function deleteTemplate(project, id, opts = {}) {
    if (BUILTIN_TEMPLATES.some(b => b.id === id)) throw Error("Built-in templates cannot be deleted.");
    const scope = opts?.scope;
    let removed = false;
    if ((!scope || scope === "project") && Array.isArray(project?.drawingTemplates)) {
      const before = project.drawingTemplates.length;
      project.drawingTemplates = project.drawingTemplates.filter(t => t?.id !== id);
      if (project.drawingTemplates.length !== before) removed = true;
    }
    if (!scope || scope === "user") {
      const user = loadUserTemplates();
      const filtered = user.filter(t => t.id !== id);
      if (filtered.length !== user.length) {
        if (!saveUserTemplates(filtered)) {
          if (scope === "user") throw Error("Could not delete user template from browser storage.");
          return removed;
        }
        removed = true;
      }
    }
    return removed;
  }

  // Captures a reusable template from an existing drawing document and sheet.
  function captureTemplate(project, doc, opts = {}) {
    const D = doc?.drawing;
    if (!D) throw Error("Open a drawing document to capture a template.");
    const idx = fin(opts.sheetIndex) ? Math.max(0, Math.min((D.sheets?.length || 1) - 1, opts.sheetIndex)) : 0;
    const sheet = (D.sheets || [])[idx] || {size: "A3", orientation: "landscape"};
    const sheetViews = (D.views || []).filter(v => v.sheet === sheet.id && v.type !== "section" && v.type !== "detail");
    return normalizeTemplate({
      version: TEMPLATE_VERSION,
      id: opts.id,
      name: opts.name || (doc.name + " template"),
      description: opts.description || ("Captured from " + doc.name + " (" + sheet.size + " " + sheet.orientation + ")."),
      size: sheet.size,
      orientation: sheet.orientation,
      titleBlock: D.titleBlock ? clone(D.titleBlock) : {style: "waffle"},
      parameters: plain(D.parameters) ? clone(D.parameters) : undefined,
      notes: (D.notes || []).map(n => n.text),
      views: sheetViews.map(v => ({
        type: v.type, x: v.x, y: v.y, scale: v.scale,
        ...(v.side ? {side: v.side} : {}),
        ...(v.title ? {title: v.title} : {}),
        ...(plain(v.options) && Object.keys(v.options).length ? {options: clone(v.options)} : {})
      }))
    });
  }

  const exportTemplateJSON = tpl => JSON.stringify(normalizeTemplate(tpl), null, 2);
  function importTemplateJSON(raw) {
    if (typeof raw === "string" && utf8Bytes(raw) > MAX_TEMPLATE_BYTES) {
      throw Error("Drawing template JSON exceeds the 512 KB size limit.");
    }
    let parsed;
    try { parsed = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { throw Error("Invalid JSON for drawing template."); }
    return normalizeTemplate(parsed);
  }

  return Object.freeze({
    TEMPLATE_VERSION, STORAGE_KEY, MAX_TEMPLATE_BYTES, TOKENS, TITLE_BLOCK_STYLES, FIELD_KEYS, BUILTIN_TEMPLATES, FAB_NOTES, FLEX_NOTE,
    resolveTokens, buildTokenMap, normalizeTitleBlock, resolveTitleBlock, titleBlockRows,
    normalizeTemplate, validateTemplate, listTemplates, getTemplate, saveTemplate, deleteTemplate,
    captureTemplate, exportTemplateJSON, importTemplateJSON, labelOf
  });
})();
