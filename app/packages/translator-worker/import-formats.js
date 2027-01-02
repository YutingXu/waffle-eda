"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleZip && typeof require === "function") require("../../shared/encoding-crypto/zip.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleSexpr && typeof require === "function") require("../../shared/parsers/sexpr.js");
if (!globalThis.WaffleImportScrub && typeof require === "function") require("./import-scrub.js");
if (!globalThis.WaffleKiCadRecords && typeof require === "function") require("../../shared/parsers/kicad-records.js");
// Shared dispatcher and importer helpers for the KiCad, Eagle, EasyEDA and OrCAD importers.
//
// WaffleImportFormats is the entry point the editor and the MCP server use:
//   handles(name)            -> true for an extension one of these importers reads
//   read(name, bytes)        -> {documents, library, notes} for one file
//   readSet([{name, bytes}]) -> one result per file, in order, after cross-file
//                               linking (KiCad project settings, sheet references)
// Everything is written from the publicly documented file formats.
globalThis.WaffleImportFormats = (() => {
  const EXT = /\.(kicad_pro|kicad_sch|kicad_pcb|kicad_dru|kicad_sym|kicad_mod|sch|brd|lbr|json|epro|esch|epcb|epro2|eprj3|esch2|epcb2|eprj|eprj2|dsn|olb|lst)$/i;
  const handles = name => EXT.test(String(name || ""));
  const utf8 = bytes => new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  const ext = name => (/\.([^.\\/]+)$/.exec(name || "")?.[1] || "").toLowerCase();
  const baseName = name => String(name || "").split(/[\\/]/).pop();
  const stem = name => baseName(name).replace(/\.[^.]+$/, "");

  // ------------------------------------------------------------ bytes (delegated to WaffleZip / WaffleBase64)
  const base64 = text => globalThis.WaffleBase64.decode(String(text || ""));
  const inflate = (data, expected, limit, exact) => globalThis.WaffleZip.inflate(data, expected, limit, exact);
  const inflateZlib = (b, limit, exact, label) => globalThis.WaffleZip.inflateZlib(b, limit, exact, label);
  const inflateStepBytes = (b, exact) => globalThis.WaffleZip.inflateStepBytes(b, exact);
  const stepBytes = asset => globalThis.WaffleZip.stepBytes(asset);
  const stepText = asset => globalThis.WaffleZip.stepText(asset);
  const stepZlib = bytes => globalThis.WaffleZip.stepZlib(bytes);
  const unzip = bytes => globalThis.WaffleZip.unzip(bytes);

  // ------------------------------------------------------------ geometry
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const P = p => [r6(p[0]), r6(p[1])];
  const circle3 = (a, b, c) => globalThis.WaffleGeometry.circle3(a, b, c);
  const through3 = (a, m, b) => globalThis.WaffleGeometry.through3(a, m, b);
  const arcFrom3 = (a, m, b) => globalThis.WaffleGeometry.arcFrom3(a, m, b);
  const chordCircle = (a, b, angle) => globalThis.WaffleGeometry.chordCircle(a, b, angle);
  const arcFromChord = (a, b, angle) => globalThis.WaffleGeometry.arcFromChord(a, b, angle);
  // Import-wide geometry budget: every generated or parsed point is spent from it, so a
  // small file cannot expand into gigabytes of arcs, polygons or zones.
  const BUDGET = 2000000, budget = {used: 0};
  function fatal(message) { const e = Error(message); e.fatal = true; return e; }
  // Library indexing reads many small files one by one: each starts with a full budget.
  const resetBudget = () => { budget.used = 0; };
  function spend(n) {
    budget.used += n;
    if (budget.used > BUDGET) throw fatal("The design has more geometry than Waffle imports at once (over " + BUDGET.toLocaleString("en") + " points in arcs, polygons and outlines).");
  }
  // Sampled to the chord tolerance with no angle floor. The 3600-segment cap (the Altium board
  // outline's) keeps that tolerance to r 13 m on a full circle; spend() bounds the whole file.
  function projectArc(c, r, start, sweep, tol = 0.005) {
    if (!(Number.isFinite(r) && Number.isFinite(start) && Number.isFinite(sweep))) return [P(c), P(c)];
    if (!globalThis.WaffleGeometryCurves && typeof require === "function") require("../../kernel/geometry/resolved-geometry-curves.js");
    const edge = {kind: "arc", center: c, radius: Math.abs(r), start: -start + (r < 0 ? 180 : 0), sweep: -sweep};
    const points = r ? WaffleGeometryCurves.project([edge], tol, {minSegments: 2, maxSegments: 3600, maxStep: r > tol ? 360 : 45}) : [c];
    if (points.length === 1) points.push(points[0], points[0]);
    spend(points.length);
    return points.map(P);
  }
  // Arc from a through m to b -> polyline (straight line when collinear).
  function arc3(a, m, b, tol) {
    const k = through3(a, m, b);
    if (!k) return [P(a), P(b)];
    const pts = projectArc(k.c, k.r, k.start, k.sweep, tol);
    pts[0] = P(a); pts[pts.length - 1] = P(b);
    return pts;
  }
  // Arc from a to b turning `angle` degrees counter-clockwise in Y-up axes
  // (Eagle "curve"), returned in the same axes.
  function arcByAngle(a, b, angle, tol) {
    const k = chordCircle(a, b, angle);
    if (!k) return [a, b];
    const pts = projectArc(k.c, k.r, k.start, angle, tol);
    pts[0] = a; pts[pts.length - 1] = b;
    return pts;
  }
  const circlePoints = (c, r, tol) => projectArc(c, r, 0, 360, tol);
  // Pad outlines centred on the origin: a rectangle with rounded corners of radius r
  // and/or chamfers of size c on the listed corners (tl, tr, br, bl; Y down).
  function padOutline(w, h, r = 0, c = 0, corners = ["tl", "tr", "br", "bl"]) {
    const x = w / 2, y = h / 2, out = [];
    r = Math.max(0, Math.min(r, x, y)); c = Math.max(0, Math.min(c, x * 2, y * 2));
    const spec = {tl: [-x, -y, 180], tr: [x, -y, 270], br: [x, y, 0], bl: [-x, y, 90]};
    for (const k of ["tl", "tr", "br", "bl"]) {
      const [cx, cy, a0] = spec[k], sx = Math.sign(cx), sy = Math.sign(cy);
      if (c > 0 && corners.includes(k)) {
        // Chamfer: the corner cut at 45 degrees, entering along the previous edge.
        const p1 = k === "tl" || k === "br" ? [cx, cy - sy * c] : [cx - sx * c, cy], p2 = k === "tl" || k === "br" ? [cx - sx * c, cy] : [cx, cy - sy * c];
        out.push(p1, p2);
      } else if (r > 0) out.push(...projectArc([cx - sx * r, cy - sy * r], r, a0, 90, Math.max(.002, r / 50)));
      else out.push([cx, cy]);
    }
    return out.map(P);
  }
  // Convex hull (monotone chain), counter-clockwise.
  function hull(points) {
    const p = points.map(P).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]), lo = [], hi = [];
    for (const q of p) { while (lo.length > 1 && cross(lo.at(-2), lo.at(-1), q) <= 0) lo.pop(); lo.push(q); }
    for (const q of p.reverse()) { while (hi.length > 1 && cross(hi.at(-2), hi.at(-1), q) <= 0) hi.pop(); hi.push(q); }
    return lo.slice(0, -1).concat(hi.slice(0, -1));
  }
  function area(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - a[1] * b[0]; }
    return s / 2;
  }
  // Board outline from edge primitives: [{kind:"line",a,b} | {kind:"arc",a,m,b} | {kind:"circle",c,r}]
  // in Waffle axes. Sets doc.outline (and doc.boardShape with true arcs and cutouts
  // when board-shape.js is loaded) and returns any warnings.
  function setOutline(doc, edges, observe) {
    if (!edges.length) return ["No board outline (edge cuts) was found."];
    const BS = globalThis.WaffleBoardShape, sources = globalThis.WaffleBoardShapeSources;
    if (BS && sources) {
      const input = [];
      edges.forEach((e, i) => {
        let seg;
        if (e.kind === "line") seg = BS.line(e.a, e.b);
        else if (e.kind === "arc") seg = BS.arcThrough(e.a, e.m, e.b);
        else if (e.kind === "circle") seg = BS.arc(e.c, e.r, 0, 0, true);
        else if (e.kind === "path") { for (let j = 1; j < e.points.length; j++) input.push({seg: BS.line(e.points[j - 1], e.points[j]), id: "e" + i + "/" + j}); return; }
        if (seg) input.push({seg, id: "e" + i});
      });
      try {
        let r = sources.fromSegments(input, {source: "import", collectSourceIds: !!observe});
        if (!r.shape && r.gaps?.some(g => g.distance <= 0.05)) {
          const bridged = sources.fromSegments(input, {source: "import", closeGaps: 0.05, collectSourceIds: !!observe});
          if (bridged.shape) r = bridged;
        }
        if (r.shape) {
          const flat = BS.flatten(r.shape);
          if (flat.outline.length >= 3) {
            doc.outline = flat.outline.map(P);
            doc.boardShape = r.shape;
            if (observe) edges.forEach((e, i) => {
              const count = e.kind === "path" ? e.points.length - 1 : 1;
              let kept = 0;
              for (let j = 1; j <= count; j++) if (r.sourceIds.has("e" + i + (e.kind === "path" ? "/" + j : ""))) kept++;
              if (kept === 0) observe(i, "dropped", "The primitive is outside the retained board outline or cutouts.");
              else if (kept < count || r.bridged) observe(i, "approximated", "The outline was partially traced or a gap was bridged.");
              else observe(i, "kept");
            });
            return r.warnings || [];
          }
        }
        if (r.warnings?.length) return [...r.warnings, ...fallback()];
      } catch (error) { /* silent: probe (reports warning and falls back to polyline outline) */ return ["The board outline could not be traced: " + error.message, ...fallback()]; }
    }
    return fallback();
    function fallback() {
      // Chaining of flattened primitives; the largest closed loop is the board. Path ends are
      // indexed in a 0.01 mm hash grid, so each step is O(1).
      if (edges.length > 200000) {
        if (observe) edges.forEach((_, i) => observe(i, "dropped", "The outline exceeds the tracing limit."));
        return ["The board outline has too many edges (" + edges.length + ") to trace; draw it as fewer primitives."];
      }
      const pathSources = observe && [];
      const paths = edges.map(e => e.kind === "line" ? [e.a, e.b] : e.kind === "arc" ? arc3(e.a, e.m, e.b) : e.kind === "path" ? e.points : circlePoints(e.c, e.r)).filter((p, i) => {
        if (p.length < 2) return false;
        if (pathSources) pathSources.push(i);
        return true;
      });
      const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 0.01, loops = [], used = new Uint8Array(paths.length), grid = new Map();
      const cell = (p, dx = 0, dy = 0) => (Math.round(p[0] / .01) + dx) + "," + (Math.round(p[1] / .01) + dy);
      paths.forEach((p, i) => { for (const e of [p[0], p.at(-1)]) { const k = cell(e); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); } });
      const nextAt = q => {
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++)
          for (const i of grid.get(cell(q, dx, dy)) || []) if (!used[i] && (near(q, paths[i][0]) || near(q, paths[i].at(-1)))) return i;
        return -1;
      };
      for (let s = 0; s < paths.length; s++) {
        if (used[s]) continue;
        used[s] = 1;
        const loop = paths[s].slice(), sources = observe ? [pathSources[s]] : null;
        for (;;) {
          if (loop.length > 2 && near(loop[0], loop.at(-1))) break;
          const i = nextAt(loop.at(-1));
          if (i < 0) break;
          used[i] = 1;
          if (sources) sources.push(pathSources[i]);
          const p = paths[i];
          for (const q of near(loop.at(-1), p[0]) ? p.slice(1) : p.slice(0, -1).reverse()) loop.push(q);
        }
        if (loop.length > 3 && near(loop[0], loop.at(-1))) loops.push({points: loop.slice(0, -1), sources});
      }
      if (!loops.length) {
        if (observe) edges.forEach((_, i) => observe(i, "dropped", "The board outline does not close."));
        return ["The board outline does not close."];
      }
      loops.sort((a, b) => Math.abs(area(b.points)) - Math.abs(area(a.points)));
      doc.outline = loops[0].points.map(P);
      if (observe) {
        const retained = new Set(loops[0].sources);
        edges.forEach((e, i) => {
          if (!retained.has(i)) observe(i, "dropped", "The fallback outline retains only the outer closed loop.");
          else if (e.kind === "arc" || e.kind === "circle") observe(i, "approximated", "Boundary curve was sampled into line segments.");
          else observe(i, "kept");
        });
      }
      const cutouts = loops.length - 1;
      return cutouts > 0 ? [cutouts + (cutouts === 1 ? " board cutout needs board-shape support and was" : " board cutouts need board-shape support and were") + " omitted."] : [];
    }
  }
  // Collects repeated notes as "message (n)".
  function notebook() {
    const counts = new Map();
    const add = (message, n = 1) => counts.set(message, (counts.get(message) || 0) + n);
    const list = () => [...counts].map(([m, n]) => n > 1 ? m + " (" + n + ")" : m);
    return {add, list};
  }
  // A board's own layers as native drawing layers: each one that is drawn on takes the next free layer from
  // Mechanical 2 to 12 and keeps its name. null when these are used up.
  function ownLayers(nameOf) {
    const keys = new Map();
    return {
      key(id) {
        if (!keys.has(id) && keys.size < 11) keys.set(id, "Mechanical " + (keys.size + 2));
        return keys.get(id) || null;
      },
      name(doc) { if (keys.size) doc.layerNames = Object.fromEntries([...keys].map(([id, key]) => [key, nameOf(id)])); }
    };
  }
  // The other way, for a writer: each mechanical layer the format has no layer for takes the next free one of `numbers`,
  // so two layers never merge while one is free; after that they share the last. `docs` name the layers.
  function spareLayers(numbers, docs) {
    const given = new Map(), held = new Set(), free = [...numbers], last = free.at(-1);
    const named = key => docs.map(d => d.layerNames?.[key]).find(Boolean);
    const rows = () => [...new Set(given.values())].map(n => [n, [...given.keys()].filter(key => given.get(key) === n)]);
    return {
      // The layer's number, or 0 for a key that is no mechanical layer.
      number(key) {
        if (!/^mechanical ?\d+$/i.test(key || "")) return 0;
        if (!given.has(key)) given.set(key, free.shift() ?? last);
        return given.get(key);
      },
      // Keeps the number a layer has in the file it came from, unless that number or the layer is taken.
      hold(key, number) {
        if (given.has(key) || [...given.values()].includes(number)) return;
        given.set(key, number); held.add(key);
        if (free.includes(number)) free.splice(free.indexOf(number), 1);
      },
      // Number to name, for the file's layer table.
      names: () => new Map(rows().map(([n, keys]) => [n, keys.map(k => named(k) || k).join(", ")])),
      // A sentence for each number taken: which layers went there.
      notes: tool => rows().filter(([, keys]) => !held.has(keys[0])).map(([n, keys]) => keys.map(k => k + (named(k) ? " \"" + named(k) + "\"" : "")).join(", ") +
        (keys.length > 1 ? " share " : " is on ") + tool + " layer " + n + " in the file.")
    };
  }
  // Symbol and footprint definitions shared by identical geometry.
  function definitions() {
    const byKey = new Map(), list = [];
    function add(def, key) {
      const k = key ?? JSON.stringify([def.name, def.symbol, def.footprint, def.footprintName, def.value, def.schDrawing]);
      const hit = byKey.get(k);
      if (hit) return hit;
      byKey.set(k, def); list.push(def); return def;
    }
    return {add, list};
  }
  // Version 1 Waffle rules from a default class and per-net class overrides.
  function rulesFrom(defaults, overrides) {
    const ok = v => typeof v === "number" && Number.isFinite(v) && v > 0 && v <= 1000;
    const pick = o => { const g = {}; for (const k of ["clearance", "trackWidth", "viaDrill"]) if (ok(o?.[k])) g[k] = r6(o[k]); return g; };
    const base = {clearance: .2, trackWidth: .25, viaDrill: .3, ...pick(defaults)};
    const nets = {};
    for (const [net, o] of Object.entries(overrides || {})) {
      const name = String(net).trim();
      if (!name || name.length > 512 || forbiddenKey(name)) continue;
      const g = pick(o);
      for (const k of Object.keys(g)) if (g[k] === base[k]) delete g[k];
      if (Object.keys(g).length) nets[name] = g;
    }
    return {format: "atrium-rules", version: 1, units: "mm", defaults: base, nets};
  }

  // Migrating a foreign default class supplies dimensions for missing fields.
  // Remember which dimensions the source supplied, before the native rule book is built.
  const classDefaults = new WeakMap();
  function classRuleEvidence(set,defaults) {
    const R=globalThis.WaffleRules;
    if(!R)return [];
    const keys={clearance:["clearance","gap"],width:["trackWidth","min"],viaStyle:["viaDrill","holeMin"]};
    return R.migrate(set).list.filter(r=>keys[r.type] && R.kit.allScope(r.scope)).map(r=>{
      const [key,field]=keys[r.type],n=defaults?.[key];
      return {id:r.id,type:r.type,priority:r.priority,field,value:r[field],explicit:Number.isFinite(n) && n>0 && n<=1000};
    }).filter(r=>r.value!=null);
  }
  function setClassRules(doc,defaults,overrides,audit,set=rulesFrom(defaults,overrides)) {
    doc.rules=set;
    if(audit && globalThis.WaffleRules)classDefaults.set(doc,classRuleEvidence(doc.rules,defaults));
  }

  // Rules an importer sets in place of Waffle's stock ones: until someone edits them, no export counts them as the design's.
  function importerRules(doc, rules) {
    classDefaults.set(doc, [...(classDefaults.get(doc) || []), ...rules.map(rule => ({id: rule.id, type: rule.type, explicit: false, baseline: {...rule}}))]);
  }
  const sourceClassDefaults = doc => classDefaults.get(doc);

  // ------------------------------------------------------------ hostile-input guards
  // Dictionaries keyed by file content: no prototype, so "__proto__" or "constructor"
  // can neither reach Object.prototype nor read inherited members.
  const dict = (init) => Object.assign(Object.create(null), init || {});
  // Stores value under a content-supplied key on a model object; refuses prototype-pollution keys.
  const forbiddenKey = k => k === "__proto__" || k === "constructor" || k === "prototype";
  const put = (o, k, v) => { if (typeof k === "symbol") return false; const key = String(k); if (forbiddenKey(key)) return false; o[key] = v; return true; };
  // Glob (* and ?) match delegated to single owner WaffleKiCadRecords.wildcard.
  const wildcard = (pattern, text, cost) => globalThis.WaffleKiCadRecords.wildcard(pattern, text, cost);
  const scrub = (result, fidelity) => globalThis.WaffleImportScrub.scrub(result, fidelity);

  // Runs one object's import; a missing or malformed required value skips that object
  // with a note instead of failing the file. Budget and size errors
  // still stop the import.
  function guard(notes, fn) {
    try { return fn(); }
    catch (error) {
      if (error?.fatal || error instanceof RangeError) throw error;
      notes.add("Objects with missing or malformed required values were skipped");
      return undefined;
    }
  }
  // The first object that makes a project invalid, as a sentence, or null.
  function explain(project) {
    const A = globalThis.Waffle;
    if (!A?.validate) return null;
    const ok = p => { try { A.validate(p); return true; } catch { /* silent: probe (validation probe) */ return false; } };
    const base = {...project, documents: []};
    for (const def of project.library || []) if (!ok({...base, library: [def], documents: [A.sheet("schematic", "x")]})) return "Library entry " + JSON.stringify(String(def.name || def.id)) + " is invalid.";
    for (const doc of project.documents || []) {
      if (ok({...project, documents: [doc]})) continue;
      if (!ok({...project, documents: [{...doc, items: []}]})) return "Document " + JSON.stringify(String(doc.name)) + " has invalid settings.";
      for (const item of doc.items.slice(0, 20000)) if (!ok({...project, documents: [{...doc, items: [item]}]}))
        return "Document " + JSON.stringify(String(doc.name)) + ": " + item.kind + " " + JSON.stringify(String(item.ref || item.text || item.id)) + " is invalid.";
      return "Document " + JSON.stringify(String(doc.name)) + " is invalid.";
    }
    return null;
  }

  // ------------------------------------------------------------ dispatch
  function importerFor(name, bytes, format) {
    const e = ext(name), head = new TextDecoder("utf-8").decode(bytes.subarray(0, 4096)).replace(/^\uFEFF/, "").trimStart();
    const K = globalThis.WaffleKiCadImport, E = globalThis.WaffleEagleImport, Y = globalThis.WaffleEasyEDAImport;
    const missing = n => { throw Error(n + " import is not available in this build."); };
    if (bytes.length >= 16 && new TextDecoder("latin1").decode(bytes.subarray(0, 16)) === "SQLite format 3\0")
      throw Error("EasyEDA Pro .eprj and .eprj2 projects (SQLite databases) are not supported. In EasyEDA Pro, use File → Save As (or Export) to write an .epro or .epro2 project, then open that.");
    if (format === "easyeda") return Y || missing("EasyEDA");
    if (format === "eagle" && e !== "sch" && e !== "brd" && e !== "lbr") return E || missing("Eagle");
    if (format === "kicad") {
      if (e === "kicad_sym" || e === "kicad_mod") return globalThis.WaffleLibraryImportKiCad || missing("KiCad library");
      return K || missing("KiCad");
    }
    if (format === "orcad") return globalThis.WaffleOrcadImport || missing("OrCAD");
    if (e === "kicad_pro" || e === "kicad_sch" || e === "kicad_pcb" || e === "kicad_dru") return K || missing("KiCad");
    // KiCad symbol and footprint libraries: paired into components across the chosen files (library-import-kicad.js).
    if (e === "kicad_sym" || e === "kicad_mod") return globalThis.WaffleLibraryImportKiCad || missing("KiCad library");
    if (e === "sch" || e === "brd" || e === "lbr") {
      if (/^<\?xml|^<!DOCTYPE eagle|^<eagle/i.test(head) || /<eagle[\s>]/i.test(head)) return E || missing("Eagle");
      if (e !== "lbr" && /^\(kicad_(sch|pcb)/.test(head)) return K || missing("KiCad");
      if (e !== "lbr" && /^EESchema|^PCBNEW/.test(head)) throw Error("Legacy KiCad 4/5 files are not supported. Open and save them in KiCad 6 or later.");
      if (bytes[0] === 0x10 || bytes[0] === 0x00) throw Error("Binary Eagle files (before version 6) are not supported. Open and save them in Eagle 6 or later.");
      throw Error(`Unrecognised .${e} file. Waffle reads Eagle 6+ XML designs.`);
    }
    if (e === "json" || /^(epro2?|esch2?|epcb2?|eprj[23]?)$/.test(e)) return Y || missing("EasyEDA");
    if (e === "dsn" || e === "olb") return globalThis.WaffleOrcadImport || missing("OrCAD");
    if (e === "lst") {
      if (globalThis.WaffleOrcadCis?.isVariantsLst?.(bytes)) return globalThis.WaffleOrcadImport || missing("OrCAD");
      throw Error("This is not an OrCAD Capture variant list (.lst).");
    }
    throw Error("Unsupported file type ." + e + ".");
  }
  function read(name, bytes) {
    const [result] = readSet([{name, bytes}]);
    return result;
  }
  const MAX_FILE = 256 * 1024 * 1024, MAX_SET = 1024 * 1024 * 1024;
  function readSet(files, options = {}) {
    const results = [], hooks = [], together = files?.slice?.();
    budget.used = 0;
    if (!Array.isArray(files) || files.length > 500) throw Error("Choose at most 500 files to import at once.");
    let total = 0;
    const normalized = files.map(f => {
      const bytes = f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes);
      total += bytes.length;
      if (bytes.length > MAX_FILE) throw Error(baseName(f.name) + " — the file is larger than 256 MB.");
      if (total > MAX_SET) throw Error("The selected files are larger than 1 GB in total.");
      return bytes;
    });
    const formatError = error => error instanceof RangeError ? "the file is malformed or too complex (" + error.message + ")" :
      error instanceof TypeError ? "the file is damaged: a required value is missing or malformed" : error?.message || String(error);
    for (const [index, f] of files.entries()) {
      options.progress?.({done: index, total: files.length, name: baseName(f.name)});
      const fidelity = options.fidelityFor?.(f) || options.fidelity, bytes = normalized[index];
      const format = options.formatFor?.(f);
      if (format === "altium" || !format && !handles(f.name)) {
        if (!globalThis.WaffleAltiumIO) throw Error("Unsupported file type.");
        try { results.push(WaffleAltiumIO.read(f.name, bytes, {...options.readingFor?.(f), fidelity})); }
        catch (error) { throw Error(baseName(f.name) + " — " + (error instanceof RangeError || error instanceof TypeError ? "the file is damaged or too complex to read" : error?.message || String(error))); }
        continue;
      }
      const importer = importerFor(f.name, bytes, format);
      try {
        const r = importer.read(baseName(f.name), bytes, {utf8, unzip, base64, fidelity, file: f, files: together, scrub: false});
        results.push(scrub(r, fidelity));
        if ("link" in importer && !hooks.includes(importer)) hooks.push(importer);
      } catch (error) {
        // Stack overflows and allocation failures from hostile input become ordinary errors.
        throw Error(baseName(f.name) + " — " + formatError(error));
      }
    }
    for (const h of hooks) {
      try { h.link(results, files, options); }
      catch (error) { throw error instanceof RangeError || error instanceof TypeError ? Error(formatError(error)) : error; }
    }
    options.progress?.({done: files.length, total: files.length, name: ""});
    const docs = results.flatMap(r => r.documents || []), libs = results.flatMap(r => r.library || []);
    if (!docs.length && !libs.length && !results.some(r=>r.pairing?.skipped)) {
      if (files.some(f => ext(f.name)==="kicad_dru")) throw Error("Select the .kicad_dru with its matching .kicad_pcb board.");
      if (files.some(f => ext(f.name)==="lst")) throw Error("Open Variants.lst together with its OrCAD .DSN schematic to import assembly variants.");
      if (results.some(r => r.kicadProject)) throw Error("Select the .kicad_pro together with its .kicad_sch and .kicad_pcb files.");
      if (results.some(r => r.easyedaProject)) throw Error("Select the .eprj3 together with the .esch2 and .epcb2 files in its sch and pcb folders, or open the project as an .epro2.");
      throw Error("No supported documents were found.");
    }
    return results;
  }
  const decodeText = bytes => globalThis.WaffleZip.decodeText(bytes);
  return {handles, read, readSet, decodeText, base64, inflate, inflateZlib, inflateStepBytes, stepBytes, stepText, stepZlib, unzip, utf8, stem, baseName, dict, forbiddenKey, put, wildcard, scrub, fatal, spend, resetBudget, explain, guard,
    geom: {circle3, through3, arcPoints: projectArc, arc3, arcFrom3, arcFromChord, chordCircle, arcByAngle, circlePoints, area, setOutline, padOutline, hull, P, r6}, notebook, ownLayers, spareLayers, definitions, rulesFrom, setClassRules, classRuleEvidence, importerRules, sourceClassDefaults};
})();
