"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");

// Output job sets, the engine behind File › Release… (release-ui.js draws the page, release.js
// adds pre-flight gates, versioned packages and the release history). Modelled on Altium's OutJob
// and KiCad's jobsets: a named, ordered list of outputs with their options, run in one go into a
// named folder or one ZIP, with a manifest of SHA-256 checksums. Job sets live in the project as
// `project.outputJobs`.
//
// Job set (version 2; version 1 sets are read unchanged and produce the same files):
//   {name, description?, board?: PCB document id (default: first layout), panel?: panel document id,
//    revision?: text for {rev} (default: project.revision, else the project/board "Revision" parameter, else "1"),
//    folder: "{project}-{rev}-{date}"   output folder template ("" = none),
//    zip: false, zipName?: "{folder}.zip", stopOnFailure: false,
//    package: {mode: "folder"|"zip"|"vendor", vendor?: "JLCPCB"|"PCBWay"}   (v2; zip mirrors mode "zip"),
//    variants?: "active" (default) | "base" | "all" | [variant names or IDs], variantIds?: true for pinned IDs,
//    gates?: {drc, erc, bom, variants, git: false to leave a pre-flight check out} (v2),
//    from?: the preset a saved set was forked from (v2),
//    outputs: [{id, kind, enabled, label?, folder?: sub-folder template, options: {...}}]}
// "vendor" packages lay Gerber (zipped), BOM, pick-and-place and order notes out flat as the board
// house's upload form expects; it fills in only options and folders a set leaves unset.
// Template fields: {project} {board} {rev} {date} (YYYY-MM-DD) {time} (HHMM) {job} {folder}, and
// {stem}: the fabrication file stem, as File › Fabrication outputs names files (the project name
// slugified, plus the board name when the project has several boards: "Sensor-interface").
// Gerber, drill, readme, pick-and-place and assembly files start with {stem}; vendor layouts use it too.
//
// Output kinds and options (all optional), grouped by destination (GROUPS):
// Fabrication
//   gerber    Gerber X2 + Excellon (WaffleFabOutputs options: units, format, origin,
//             layers, profileWidth, maskExpansion, pasteExpansion, tentVias, overrideExpansions,
//             drillUnits, drillFormat, drillOrigin, x3) plus profileOnly (false), drill (true), readme (true),
//             pack ("" or a zip name template, e.g. "{stem}-Gerber.zip")
//   ipc2581   IPC-2581 rev C (default) / rev B: specRevision C|B, units mm|in, impedance (opt-in Specs)
//   ipc356    IPC-D-356A bare-board test netlist: units mm|in, origin, tentVias, includeUnplated,
//             includeBuriedVias, name
//   notes     board-house order notes (panel.js)
// Assembly
//   bom       view (saved BOM view), format csv|xlsx|html, style default|jlc|pcbway, source, name
//   pnp       pick and place: units mm|mil, style altium|jlc, origin, name
//   assembly  assembly drawings: top, bottom
// Documentation
//   pdf       schematic and board PDF (print.js), when loaded (options passed through)
//   drawing   drawing documents as vector PDF (drawing.js): drawings (names, comma separated;
//             empty: every drawing the job covers), paper (tile larger sheets at 1:1), name
//   step      3D model: format step|glb, components, copper, silkscreen, vias, generated
//   kicad     .kicad_pcb (and .kicad_sch for every sheet with sheets: true)
// Reports
//   drc / erc reports; failOver: fail the output when violations exceed it
//             (null = never); erc level Error|Warning; format html|json
//   bomcost   BOM cost: boards (quantity built), format csv|html; unit prices from the parts'
//             "Unit Price" / "Price" / "Cost" parameters
//   readme    README with the job summary and SHA-256 of every file, plus SHA256SUMS
// Any output's options may carry `variant` (variants.js): id or name, "" for the base design.
//
// run(project, jobSetNameOrDefinition, {date, revision, files}) is DOM-free and
// synchronous: -> {files: [{name, data}], report}. `files` false leaves data
// out (report only). session() makes one output at a time, for those that only a page can make (PDF).
if (!globalThis.WaffleSHA256) {
  if (typeof importScripts === "function") importScripts("../../shared/encoding-crypto/sha256.js");
  else if (typeof require === "function") require("../../shared/encoding-crypto/sha256.js");
}
globalThis.WaffleOutputJobs = (() => {
  const VERSION = 2, MAX_SETS = 100, MAX_OUTPUTS = 64;
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  const fail = m => { throw Error(m); };
  // Plain English, not WaffleI18n.plural: summaries go into the README and reports, and release-preview.js reads their numbers.
  const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const odbAvailable = opts => opts?.odbEnabled === true || (opts?.odbEnabled !== false && (globalThis.WafflePrefs ?? globalThis.WafflePref)?.get("butter.odb") !== false);

  // ---------------------------------------------------------------- catalogue
  // fields: [key, label, type, values|default, hint, input attributes]
  const yes = [true, false];
  const ORIGINS = [["auto", "Board origin, else lower-left"], ["outline", "Board lower-left corner"], ["absolute", "Design origin"]];
  const KINDS = Object.freeze({
    odb: {label:"ODB++ Design 8.1", folder:"ODB++", fields:[
      ["units","Units","select",[["mm","Millimetres"],["in","Inches"]]],
      ["origin","Origin","select",ORIGINS], ["omitUnconnectedMidLayerPads","Omit isolated inner-layer pads","bool",false],
      ["name","File name","text","","Template ending in .tgz"]]},
    gerber: {label: "Gerber and drill", folder: "Gerber", fields: [
      ["units", "Units", "select", [["mm", "Millimetres"], ["in", "Inches"]]], ["format", "Format", "select", [["", "Default (4:6, or 2:6 in inches)"], ["4:6", "4:6"], ["3:6", "3:6"], ["2:6", "2:6 (inch)"],
        ["4:4", "4:4 (metric, legacy)"], ["4:3", "4:3 (metric, legacy)"], ["2:5", "2:5 (inch, legacy)"], ["2:4", "2:4 (inch, legacy)"]]],
      ["origin", "Origin", "select", ORIGINS],
      ["profileWidth", "Profile stroke width (mm)", "number", .1, "Width of the line along the board edge and cutouts.", {step: "any", min: "0"}],
      ["profileOnly", "Plot the board profile only", "bool", false],
      ["omitUnconnectedMidLayerPads", "Omit isolated inner-layer pads", "bool", false],
      ["tentVias", "Tent vias", "bool", true], ["maskExpansion", "Mask expansion (mm)", "number", .1016], ["pasteExpansion", "Paste expansion (mm)", "number", 0],
      ["overrideExpansions", "Override rule expansions", "bool", false],
      ["x3", "Component files (Gerber X3)", "bool", false, "The place, rotation, pins and part number of every fitted component, one file per side, and a job file."],
      ["drill", "Drill files", "bool", true],
      ["drillUnits", "Drill units", "select", [["mm", "Millimetres"], ["in", "Inches"]]],
      ["drillOrigin", "NC drill origin", "select", [["shared", "Use shared origin"], ...ORIGINS]], ["readme", "Fabrication readme", "bool", true],
      ["pack", "Zip Gerber and drill as", "text", "", "Empty: separate files. Example: {stem}-Gerber.zip"]]},
    pnp: {label: "Pick and place", folder: "Assembly", fields: [
      ["style", "Layout", "select", [["altium", "Altium-style CSV"], ["jlc", "JLCPCB CPL format"], ["macrofab", "MacroFab CSV"], ["eurocircuits", "Eurocircuits CPL"]]],
      ["units", "Units", "select", [["mm", "Millimetres"], ["mil", "Mils"]]],
      ["origin", "Origin", "select", ORIGINS],
      ["centroid", "Centroid", "select", [["pad-bbox", "Pad extents (IPC-7351)"], ["pad-mean", "Pad centre mean"], ["pad-area", "Pad area weighted"], ["origin", "Footprint origin"]]],
      ["padFilter", "Pads used", "select", [["electrical", "Electrical pads (SMD + plated THT)"], ["smd", "Prefer SMD pads"], ["all", "All pads (including mechanical)"]]],
      ["assembler", "Assembler offsets", "select", [["none", "None (footprint orientation)"], ["jlcpcb", "JLCPCB SMT"], ["pcbway", "PCBWay SMT"], ["macrofab", "MacroFab (IPC-7351B)"], ["eurocircuits", "Eurocircuits (IPC-7351B)"], ["ipc-7351", "Generic IPC-7351B"], ["custom", "Custom"]]],
      ["bottomConvention", "Bottom-side rotation", "select", [["", "From assembler profile"], ["top-view", "Top-view CCW"], ["bottom-view-mirror", "Bottom-view CCW (180° − top-view)"], ["top-view-add180", "Top-view + 180°"]]],
      ["rotationOverrides", "Part overrides", "text", "", "e.g. U1:+90, SOT-23*:+180, fp:0603:centroid=origin"],
      ["provenance", "Include provenance columns", "bool", false, "Adds centroid delta and rotation offset columns to the CSV"],
      ["name", "File name", "text", "", "Template; empty uses the default name"]]},
    assembly: {label: "Assembly drawings", folder: "Assembly", fields: [["top", "Top drawing", "bool", true], ["bottom", "Bottom drawing", "bool", true]]},
    bom: {label: "Bill of materials", folder: "BOM", fields: [
      ["view", "Saved BOM view", "view", ""], ["format", "Format", "select", [["csv", "CSV"], ["xlsx", "Excel (.xlsx)"], ["html", "HTML"]]],
      ["style", "Column layout", "select", [["default", "From the view"], ["jlc", "JLCPCB (LCSC Part #)"], ["pcbway", "PCBWay template"]]],
      ["source", "Source", "select", [["", "Automatic"], ["pcb", "Board"], ["schematic", "Schematic"]]], ["name", "File name", "text", "", "Template; empty uses the default name"]]},
    step: {label: "3D model (STEP / glTF)", folder: "3D", fields: [
      ["format", "Format", "select", [["step", "STEP AP214"], ["glb", "Binary glTF (.glb)"]]], ["components", "Components", "bool", true],
      ["copper", "Copper", "bool", false], ["silkscreen", "Silkscreen", "bool", false], ["vias", "Drill vias", "bool", true]]},
    kicad: {label: "KiCad export", folder: "KiCad", fields: [["sheets", "Schematic sheets", "bool", true]]},
    ipc2581: {label: "IPC-2581", folder: "IPC-2581", fields: [
      ["specRevision", "Revision", "select", [["C", "Revision C (IPC-2581C)"], ["B", "Revision B (IPC-2581B)"]]],
      ["units", "Units", "select", [["mm", "Millimetres"], ["in", "Inches"]]],
      ["impedance", "Impedance specs", "bool", false, "Tags controlled-impedance tracks with impedance specs"]]},
    ipc356: {label: "IPC-D-356A test netlist", folder: "Test", fields: [
      ["units", "Units", "select", [["mm", "Millimetres (0.001 mm)"], ["in", "Inches (0.0001 in)"]]],
      ["origin", "Origin", "select", ORIGINS],
      ["tentVias", "Tent vias", "bool", true],
      ["includeUnplated", "Include unplated holes (367)", "bool", true],
      ["includeBuriedVias", "Include buried vias (307)", "bool", true],
      ["name", "File name", "text", "", "Template; empty uses {stem}.d356"]]},
    pdf: {label: "PDF documents", folder: "PDF", needs: "WafflePDF", fields: [
      ["paper", "Paper", "select", [["A4", "A4"], ["A3", "A3"], ["Letter", "Letter"], ["Tabloid", "Tabloid"]]], ["color", "Colour", "select", [["color", "Colour"], ["grey", "Greyscale"], ["mono", "Monochrome"]]],
      ["infiniteLayout", "Infinite sheet layout", "select", [["", "Fit whole drawing on one page"], ["frames", "One page per frame"], ["tile", "Tile at chosen scale"]]],
      ["infiniteScale", "Tile scale (1 = 1:1)", "ratio", 1, "Adjacent pages overlap by 6 mm."],
      ["viewerLayers", "Viewer layers", "bool", true], ["properties", "Part property notes", "bool", true],
      ["searchable", "Searchable text", "bool", true], ["attachments", "Attach BOM and netlist", "bool", true],
      ["notFitted", "Cross out not-fitted parts", "bool", true],
      ["name", "File name", "text", "", "Template; empty uses {project}.pdf"]]},
    drc: {label: "Design rule check report", folder: "Reports", fields: [
      ["failOver", "Fail above (violations)", "count", 0, "Empty: report only"], ["format", "Format", "select", [["html", "HTML"], ["json", "JSON"]]]]},
    erc: {label: "Electrical rule check report", folder: "Reports", fields: [
      ["failOver", "Fail above (messages)", "count", 0, "Empty: report only"], ["level", "Count", "select", [["Error", "Errors and fatal"], ["Warning", "Warnings and above"]]],
      ["format", "Format", "select", [["html", "HTML"], ["json", "JSON"]]]]},
    drawing: {label: "Drawings (PDF)", folder: "Drawings", needs: "WaffleDrawing", fields: [
      ["drawings", "Drawings", "text", "", "Names, comma separated; empty: every drawing"],
      ["paper", "Tile onto", "select", [["", "Sheet size (1:1)"], ["A4", "A4 at 1:1"], ["A3", "A3 at 1:1"], ["Letter", "Letter at 1:1"]]],
      ["name", "File name", "text", "", "Template; empty uses {project}-Drawings.pdf"]]},
    notes: {label: "Order notes", folder: "", needs: "WafflePanel", fields: [
      ["vendor", "Fab", "select", [["", "From the fab profile"], ["JLCPCB", "JLCPCB"], ["PCBWay", "PCBWay"]]], ["name", "File name", "text", "", "Template; empty uses {stem}-Order-Notes.txt"]]},
    bomcost: {label: "BOM cost", folder: "Reports", fields: [
      ["boards", "Boards built", "count", 1, "Quantity the cost is worked out for; of a panel, the number of panels"], ["format", "Format", "select", [["html", "HTML"], ["csv", "CSV"]]],
      ["currency", "Currency", "text", "", "Shown beside prices, e.g. USD"]]},
    readme: {label: "README and checksums", folder: "", fields: [["sums", "SHA256SUMS file", "bool", true]]}
  });
  const ORDER = Object.keys(KINDS);
  // Release page groups: where the files are going.
  const GROUPS = Object.freeze([
    {id: "fabrication", label: "Fabrication", hint: "What the board house makes the bare board from.", kinds: ["gerber", "ipc2581", "ipc356", "odb", "notes"]},
    {id: "assembly", label: "Assembly", hint: "What the assembler places parts from.", kinds: ["bom", "pnp", "assembly"]},
    {id: "documentation", label: "Documentation", hint: "For people: schematics, drawings and 3D.", kinds: ["pdf", "drawing", "step", "kicad"]},
    {id: "reports", label: "Reports", hint: "Checks and the paper trail.", kinds: ["drc", "erc", "bomcost", "readme"]}]);
  const groupOf = kind => GROUPS.find(g => g.kinds.includes(kind))?.id || "documentation";
  // Options a newly added output starts with: the catalogue defaults that matter (DRC/ERC gates fail above 0).
  const defaultsOf = kind => Object.fromEntries((KINDS[kind]?.fields || []).filter(f => f[2] === "count" && f[3] != null).map(f => [f[0], f[3]]));

  // ---------------------------------------------------------------- validation
  const id = () => globalThis.Waffle.id();
  function cleanValue(v, depth) {
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (str(v)) return v.slice(0, 500);
    if (Array.isArray(v) && depth < 3) return v.slice(0, 200).map(x => cleanValue(x, depth + 1));
    if (plain(v) && depth < 3) {
      const out = {};
      for (const [k, x] of Object.entries(v).slice(0, 100)) if (k.length <= 64 && k !== "__proto__") { const c = cleanValue(x, depth + 1); if (c !== undefined) out[k] = c; }
      return out;
    }
    return undefined;
  }
  function documentRef(key, ref) {
    if (ref !== undefined && (!str(ref) || !ref.trim())) fail("The output job " + key + " must be a non-empty string.");
    return ref;
  }
  // Older jobs stored both names and generated IDs as strings. A deleted UUID
  // must never become a name. The kernel treats {id} as an exact reference.
  function variantRef(ref, pinned = false) {
    return str(ref) && (pinned || WaffleUUID.isV7(ref)) ? {id:ref} : ref;
  }
  function outputVariant(project, ref) {
    return Waffle.variants.outputVariant(project, variantRef(ref))?.id ?? null;
  }
  function packageVariant(project, ref, pinned = false) {
    const selector = variantRef(ref, pinned);
    if (selector == null || selector === "") return null;
    if (str(selector)) {
      // A legacy name must never select an unrelated imported ID with the same spelling.
      if (selector.toLowerCase() === "base") return Waffle.variants.byName(project, selector);
      return Waffle.variants.named(project, selector);
    }
    return Waffle.variants.current(project, selector);
  }
  // A cleaned copy of a job set; throws on what cannot be repaired.
  function normalise(raw) {
    if (!plain(raw)) fail("An output job set must be an object.");
    const name = str(raw.name) ? raw.name.trim() : "";
    if (!name || name.length > 80) fail("Each output job set needs a name of up to 80 characters.");
    if (!Array.isArray(raw.outputs)) fail(name + ": outputs must be a list.");
    if (raw.outputs.length > MAX_OUTPUTS) fail(name + ": a job set holds at most " + MAX_OUTPUTS + " outputs.");
    // Forward compatibility: a newer set keeps its version, and fields, gates and output fields this
    // build doesn't know are copied through unchanged (an edit in the release UI keeps them).
    const out = {name, version: Number.isInteger(raw.version) && raw.version > VERSION ? raw.version : VERSION, folder: str(raw.folder) ? raw.folder.slice(0, 200) : "{project}-{rev}-{date}", zip: raw.zip === true, outputs: []};
    for (const k of ["description", "zipName", "revision", "fabProfile"]) if (str(raw[k]) && raw[k].trim()) out[k] = raw[k].slice(0, k === "description" ? 1000 : 200);
    for (const k of ["board", "panel"]) if (raw[k] !== undefined) out[k] = documentRef(k, raw[k]);
    if (raw.stopOnFailure === true) out.stopOnFailure = true;
    // v2: the package (folder, one zip, or a board house's upload layout) is the one place
    // that says where files go; `zip` stays in step so a v1 reader runs the set the same way.
    out.package = packageOf(raw);
    out.zip = out.package.mode === "zip";
    if (str(raw.from) && raw.from.trim()) out.from = raw.from.slice(0, 80);
    if (raw.variants === "base" || raw.variants === "all") out.variants = raw.variants;
    else if (Array.isArray(raw.variants)) {
      if (!raw.variants.length || raw.variants.length > Waffle.variants.LIMIT.variants + 1 ||
          raw.variants.some(x => x !== null && !str(x))) fail(name + ": choose assembly variants or the base design.");
      out.variants = raw.variants.map(x => x === "" ? null : x);
      if (raw.variantIds === true) out.variantIds = true;
    } else if (raw.variants !== undefined && raw.variants !== "active") fail(name + ": choose assembly variants or the base design.");
    if (plain(raw.gates)) { const g = {}; for (const k of GATES) if (raw.gates[k] === false || (k === "placeholders" && raw.gates[k] === "block")) g[k] = raw.gates[k]; keepUnknown(g, raw.gates, GATES); if (Object.keys(g).length) out.gates = g; }
    const ids = new Set();
    for (const o of raw.outputs) {
      if (!plain(o) || !str(o.kind) || !/^[a-z0-9-]{1,32}$/.test(o.kind)) fail(name + ": each output needs a kind.");
      let oid = str(o.id) && /^[\w-]{1,40}$/.test(o.id) ? o.id : id();
      while (ids.has(oid)) oid = id();
      ids.add(oid);
      const c = {id: oid, kind: o.kind, enabled: o.enabled !== false, options: plain(o.options) ? cleanValue(o.options, 0) : {}};
      // One convention had two names (pick-and-place.js bottomConventionOf).
      if (c.options.bottomConvention === "bottom-view-x") c.options.bottomConvention = "bottom-view-mirror";
      const variant = o.options?.variant;
      if (variant === null || variant === "") c.options.variant = variant;
      else if (variant !== undefined) {
        const key = plain(variant) ? variant.id : variant;
        if (!str(key) || !key.trim() || key.length > Waffle.variants.LIMIT.key) fail(name + ": invalid output variant.");
        c.options.variant = plain(variant) ? {id:key} : key;
      }
      // Release gates: failOver must be a whole number (numeric strings are coerced); empty or
      // null means report only. Anything else is an error, never a silently passing gate.
      if ((o.kind === "drc" || o.kind === "erc") && "failOver" in c.options) {
        const v = c.options.failOver;
        if (v === null || v === "" || (str(v) && !v.trim())) c.options.failOver = null;
        else if (typeof v === "number" && Number.isInteger(v) && v >= 0) c.options.failOver = v;
        else if (str(v) && /^\s*\d+\s*$/.test(v)) c.options.failOver = Number(v);
        else fail(name + ": " + o.kind.toUpperCase() + " failOver must be a whole number of at least 0, or empty to only report.");
      }
      if (str(o.label) && o.label.trim()) c.label = o.label.slice(0, 80);
      if (str(o.folder)) c.folder = o.folder.slice(0, 200);
      out.outputs.push(keepUnknown(c, o, OUTPUT_KEYS));
    }
    return keepUnknown(out, raw, SET_KEYS);
  }
  const SET_KEYS = ["name", "version", "folder", "zip", "outputs", "description", "zipName", "revision", "board", "fabProfile", "panel", "stopOnFailure", "package", "from", "variants", "variantIds", "gates"];
  const OUTPUT_KEYS = ["id", "kind", "enabled", "options", "label", "folder"];
  function keepUnknown(o, raw, known) {
    for (const k of Object.keys(raw)) if (!known.includes(k) && !Object.hasOwn(o, k) && k !== "__proto__") o[k] = JSON.parse(JSON.stringify(raw[k] ?? null));
    return o;
  }
  // The package a set writes. v1 sets (no `package`) are read from zip and, for sets made from a
  // board-house preset (fab profile plus flat Gerber/BOM/pick-and-place), as that vendor's bundle.
  const GATES = ["drc", "erc", "bom", "variants", "git", "dfm", "placeholders"]; // dfm: fab-presets (dfm.js); placeholders: false, or "block" to fail on any unresolved placeholder
  const VENDORS = ["JLCPCB", "PCBWay"];
  function packageOf(raw) {
    const p = plain(raw.package) ? raw.package : null;
    if (p && (p.mode === "folder" || p.mode === "zip")) return {mode: p.mode};
    if (p && p.mode === "vendor") { const v = VENDORS.find(x => same(x, p.vendor)) || layout(raw.fabProfile)?.vendor || "JLCPCB"; return {mode: "vendor", vendor: v}; }
    if (raw.zip === true) return {mode: "zip"};
    const v = str(raw.fabProfile) ? layout(raw.fabProfile)?.vendor : null, outs = Array.isArray(raw.outputs) ? raw.outputs : [];
    const flat = outs.filter(o => plain(o) && ["gerber", "bom", "pnp"].includes(o.kind));
    if (v && VENDORS.includes(v) && flat.length && flat.every(o => o.folder === "")) return {mode: "vendor", vendor: v};
    return {mode: "folder"};
  }
  // A v1 (or any) job set as a v2 one, without changing what it writes.
  const migrate = raw => normalise(raw);
  const list = project => Array.isArray(project?.outputJobs) ? project.outputJobs.filter(j => plain(j) && str(j.name)) : [];
  const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  const find = (project, name) => list(project).find(j => same(j.name, name)) || null;
  function save(project, set) {
    if (Array.isArray(set?.outputs)) for (const out of set.outputs) {
      if (out?.kind !== "pdf" || !plain(out.options)) continue;
      const lenient = !!(project.atriumCompat?.newer || project.atriumCompat?.readOnly);
      const o = out.options;
      const valid = globalThis.Waffle?.validInfinitePdfOptions?.(o,lenient) ??
        ((o.infiniteLayout === undefined || ["fit","frames","tile"].includes(o.infiniteLayout) || lenient && str(o.infiniteLayout) && o.infiniteLayout.length<=64) &&
         (o.infiniteScale === undefined || Number.isFinite(o.infiniteScale) && o.infiniteScale>0));
      if (!valid) fail("A PDF output needs a supported infinite sheet layout and a positive tile scale.");
    }
    const v = normalise(set);
    // Legacy arrays name packages. Only the picker knows that an imported
    // ID is intentional. Saving a job must not reinterpret a deleted name.
    for (const {options} of v.outputs) if (str(options.variant) && Waffle.variants.find(project, {id:options.variant}))
      options.variant = {id:options.variant};
    if (!Array.isArray(project.outputJobs)) project.outputJobs = [];
    const i = project.outputJobs.findIndex(j => same(j?.name, v.name));
    if (i >= 0) project.outputJobs[i] = v;
    else { if (project.outputJobs.length >= MAX_SETS) fail("A project holds at most " + MAX_SETS + " output job sets."); project.outputJobs.push(v); }
    return v;
  }
  function remove(project, name) {
    const before = list(project).length;
    if (Array.isArray(project.outputJobs)) project.outputJobs = project.outputJobs.filter(j => !same(j?.name, name));
    if (Array.isArray(project.outputJobs) && !project.outputJobs.length) delete project.outputJobs;
    return before !== list(project).length;
  }

  // ---------------------------------------------------------------- presets
  // Board-house layouts come from fab-profiles.js (approximate, like the profiles).
  const FALLBACK_LAYOUTS = {
    JLCPCB: {gerberZip: "{stem}-Gerber.zip", pnp: {style: "jlc", name: "CPL-{stem}.csv"}, bom: {style: "jlc", format: "csv", name: "BOM-{stem}.csv"}, notes: []},
    PCBWay: {gerberZip: "{stem}-Gerber.zip", pnp: {style: "altium", name: "{stem}-PickPlace.csv"}, bom: {style: "pcbway", format: "csv", name: "{stem}-BOM.csv"}, notes: []}
  };
  const layout = vendor => globalThis.WaffleFabProfiles?.outputLayout?.(vendor) || FALLBACK_LAYOUTS[vendor];
  const o = (kind, options = {}, extra = {}) => ({id: kind + (extra.n || ""), kind, enabled: true, options, ...extra});
  const vendorWords = vendor => "The files " + vendor + " asks for, laid out flat for its upload form. " + (layout(vendor).notes || []).join(" ");
  const orderName = vendor => vendor + " order";
  function vendorSet(vendor, more) {
    const L = layout(vendor);
    return {name: orderName(vendor), preset: true, package: {mode: "vendor", vendor}, description: vendorWords(vendor),
      folder: "{project}-{rev}-" + vendor + "-{date}", zip: false, outputs: [
        o("drc", {failOver: 0, format: "html"}),
        o("gerber", {units: L.gerberUnits || "mm", drillUnits: L.drillUnits || "mm", readme: false, pack: L.gerberZip, ...(L.x2 != null ? {x2: L.x2} : {})}, {folder: ""}),
        o("bom", {style: L.bom.style, format: L.bom.format, source: "pcb", name: L.bom.name}, {folder: ""}),
        o("pnp", {style: L.pnp.style, units: "mm", name: L.pnp.name}, {folder: ""}),
        ...more,
        o("notes", {vendor}, {folder: ""}),
        o("readme")]};
  }
  // Release presets, in the order the Release page lists them. Each is a template: running it
  // changes nothing; editing one and saving makes a project job set ("from" names the preset).
  const PRESETS = () => [
    vendorSet("JLCPCB", []),
    vendorSet("PCBWay", [o("assembly", {top: true, bottom: true}, {folder: ""})]),
    {name: "Generic fab + assembly", description: "Gerber X2, drill, IPC-2581, BOM, pick and place and assembly drawings for any board house, with the DRC and ERC gates.",
      folder: "{project}-{rev}-{date}", package: {mode: "zip"}, outputs: [
        o("erc", {failOver: 0, level: "Error"}), o("drc", {failOver: 0}), o("gerber"), o("ipc2581"),
        o("bom", {format: "csv"}), o("pnp"), o("assembly"), o("readme")]},
    // The generic set, but a release: every placeholder must be resolved (other sets only warn about them).
    {name: "Release (placeholders resolved)", description: "The generic fabrication and assembly outputs with the DRC and ERC gates, refusing to release while any placeholder is unresolved.",
      folder: "{project}-{rev}-{date}", package: {mode: "zip"}, gates: {placeholders: "block"}, outputs: [
        o("erc", {failOver: 0, level: "Error"}), o("drc", {failOver: 0}), o("gerber"), o("ipc2581"),
        o("bom", {format: "csv"}), o("pnp"), o("assembly"), o("readme")]},
    {name: "Documentation only", description: "For review and archive: schematic and board PDF, drawings, a 3D model, the BOM and the check reports (reports never fail).",
      folder: "{project}-{rev}-docs-{date}", package: {mode: "folder"}, outputs: [
        o("pdf"), o("drawing"), o("step", {format: "step"}), o("bom", {format: "html"}), o("erc", {failOver: null}), o("drc", {failOver: null}), o("readme")]},
    {name: "Everything", description: "Every output Waffle makes: fabrication, assembly, documentation, KiCad, BOM cost and every report, in one ZIP.",
      folder: "{project}-{rev}-{date}", package: {mode: "zip"}, outputs: [
        o("erc", {failOver: 0, level: "Error"}), o("drc", {failOver: 0}),
        o("gerber"), o("ipc2581"), o("bom", {format: "xlsx"}, {label: "BOM (Excel)"}), o("bom", {format: "csv"}, {n: "-csv", label: "BOM (CSV)"}), o("pnp"), o("assembly"),
        o("pdf"), o("drawing"), o("step", {format: "step"}), o("kicad"), o("bomcost", {boards: 1}), o("readme")]}
  ].map(s => ({...normalise(s), preset: true}));
  // v1 preset names. Still resolvable by name (MCP run_output_job, scripts), not listed.
  const LEGACY = () => [
    {name: "Full release", preset: true, description: "Everything for a release: fabrication, assembly, BOM, 3D, IPC-2581, KiCad, documents and checks, in one ZIP.",
      folder: "{project}-{rev}-{date}", zip: true, stopOnFailure: false, outputs: [
        o("erc", {failOver: 0, level: "Error"}), o("drc", {failOver: 0}),
        o("gerber"), o("pnp"), o("assembly"), o("bom", {format: "xlsx"}, {label: "BOM (Excel)"}), o("bom", {format: "csv"}, {n: "-csv", label: "BOM (CSV)"}),
        o("step", {format: "step"}), o("ipc2581"), o("kicad"), o("pdf"), o("readme")]},
    {name: "Review pack", preset: true, description: "For design review: documents, assembly drawings, BOM, a 3D model and the check reports (never fails).",
      folder: "{project}-{rev}-review-{date}", zip: true, outputs: [
        o("pdf"), o("assembly"), o("bom", {format: "html"}), o("step", {format: "glb"}), o("erc", {failOver: null}), o("drc", {failOver: null}), o("readme")]}
  ].map(s => ({...normalise(s), preset: true, legacy: true}));
  function presets(opts={}) {
    const list=PRESETS();
    if (odbAvailable(opts))
      list.push({...normalise({name:"ODB++ fabrication", description:"ODB++ Design 8.1 with the manufacturing readme.",
        folder:"{project}-{rev}-fab-{date}",outputs:[o("odb"),o("readme")]}),preset:true});
    return opts.legacy?[...list,...LEGACY()]:list;
  }
  function resolve(project, ref, opts={}) {
    if (plain(ref)) return normalise(ref);
    const name = String(ref ?? "");
    const all = presets({...opts,legacy:true}), own = find(project, name), s = own || all.find(p => same(p.name, name) || same(p.name, name + " order"));
    if (!s) fail("There is no output job set called " + name + ". Job sets: " + [...list(project).map(j => j.name), ...presets(opts).map(p => p.name + " (preset)")].join(", ") + ".");
    return own ? normalise(s) : {...normalise(s), preset: true};
  }

  // ---------------------------------------------------------------- helpers
  const pad2 = n => String(n).padStart(2, "0");
  const dateText = d => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  const safe = s => String(s ?? "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, " ").trim();
  function expand(template, vars) {
    return String(template ?? "").replace(/\{(\w+)\}/g, (m, k) => Object.prototype.hasOwnProperty.call(vars, k) ? safe(vars[k]) : m);
  }
  // A relative path of safe segments ("a/b/c.txt"), never escaping the folder.
  function joinPath(...parts) {
    const segs = [];
    for (const p of parts) for (const s of String(p ?? "").split(/[\\/]+/)) {
      // No hidden or dot-led segments (".git", ".ssh"): they become "_git", "_ssh".
      const t = safe(s).replace(/^\.+$/, "").replace(/^\.+/, "_");
      if (t) segs.push(t);
    }
    return segs.join("/");
  }
  const utf8 = s => globalThis.WaffleZip?.utf8 ? WaffleZip.utf8(s) : new TextEncoder().encode(s);
  const bytesOf = d => d instanceof Uint8Array ? d : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : utf8(String(d ?? ""));

  function sha256(input) {
    const data = bytesOf(input);
    // Hash the visible bytes, independent of a typed-array subclass's subarray implementation.
    return globalThis.WaffleSHA256.bytes(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }

  // ---------------------------------------------------------------- generators
  // Each returns {files: [{name, data}], warnings, summary, status?, message?}.
  const need = (name, what) => globalThis[name] || fail(what + " is not available in this build.");
  const FAB_KEYS = ["units", "format", "origin", "layers", "profileWidth", "maskExpansion", "pasteExpansion", "tentVias", "overrideExpansions", "drillUnits", "drillFormat", "drillOrigin", "omitUnconnectedMidLayerPads", "coverlayMask"];
  function fabOptions(ctx, opt, extra) {
    const out = {date: ctx.date, fileStem: ctx.vars.stem, ...extra};
    for (const k of FAB_KEYS) if (opt[k] !== undefined && opt[k] !== null && opt[k] !== "") out[k] = opt[k];
    return out;
  }
  function collectBOM(ctx, project, options) {
    const B = globalThis.WaffleBOM;
    if (project !== ctx.project || options.source !== "pcb" || (options.board ?? options.pair) !== ctx.board?.id) return B.collect(project, options);
    return ctx.pcbBOM ??= B.collect(project, options);
  }
  // The parts a BOM lists. A panel has those of each of its boards, from the board layouts unless a view says otherwise.
  function listedBOM(ctx, options) {
    if (ctx.panel) options.source ??= "pcb";
    if (!ctx.panel || ctx.sourceBoards.length < 2) return collectBOM(ctx, ctx.project, options);
    return WaffleBOM.combine(ctx.sourceBoards.map(b => collectBOM(ctx, ctx.project, {...options, board: b.id})));
  }
  // The documents and parts a job covers: its named board's (Waffle.coverage), else the whole project's.
  const covered = ctx => ctx.covered ??= Waffle.coverage(ctx.project, ctx.namedBoard ? ctx.board : null);
  const documentsOf = (ctx, kind) => ctx.project.documents.filter(d => d.kind === kind && covered(ctx).hasDocument(d));
  // The board a BOM lists when the job names one, else the board the project's BOM is compared with.
  const bomBoard = ctx => ({[ctx.namedBoard ? "board" : "pair"]: ctx.board?.id});
  function bomInput(ctx, opt) {
    const style = opt.style === "jlc" || opt.style === "pcbway" ? opt.style : "default";
    // Explicit base still overrides a view when forOutput reused the original project.
    const settings = {...bomBoard(ctx), variant: opt.variant};
    if (opt.view) settings.view = opt.view;
    if (opt.source) settings.source = opt.source;
    else if (style !== "default") settings.source = "pcb";
    const layout = {jlc: [["comment", "Comment"], ["designator", "Designator"], ["footprint", "Footprint"], ["supplierPn", "LCSC Part #"]],
      pcbway: [["designator", "Designator"], ["quantity", "Qty"], ["manufacturer", "Manufacturer"], ["mpn", "Mfg Part #"], ["comment", "Description / Value"], ["footprint", "Package/Footprint"]]}[style];
    if (layout) { settings.columns = layout.map(c => c[0]); settings.titleBlock = false; settings.showDnp = false; }
    const merged = WaffleBOM.viewSettings(ctx.project, settings);
    const collected = listedBOM(ctx, merged);
    // The optional supplier column also participates in a saved view's text filter.
    if (style === "jlc" && collected.params?.includes("JLC PART TYPE")) {
      merged.columns = [...merged.columns, "p:JLC PART TYPE"];
      layout.push(["p:JLC PART TYPE", "Basic/Extended Part"]);
    }
    if (ctx.date) merged.now = ctx.date.toISOString();
    const {rows, report} = WaffleBOM.prepareReport(ctx.project, merged, collected);
    let warnings = [];
    if (ctx.panel) {
      const panel = WafflePanel.panelBom(ctx.project, ctx.panel, report, rows, ctx.board);
      warnings = panel.warnings;
      report.totalParts = collected.parts.reduce((n, p) => n + (panel.boards.get(p.scope || ctx.board.id)?.length || 0), 0);
    }
    return {style, layout, collected, rows, report, warnings};
  }
  // Check each enabled BOM, including output-specific population and view overrides.
  // Without a BOM file, keep the package-level completeness check and history.
  function* releaseBOMs(project, set, variant, selected = selection(project, set)) {
    const outputs = vendorFill(set).outputs.filter(o => o.kind === "bom" && o.enabled);
    const ctx = {project, ...selected, namedBoard: set.board != null};
    let last;
    if (!outputs.length) outputs.push({options: {}});
    for (const out of outputs) {
      const options = {variant, ...out.options}, scoped = variantContext(ctx, options);
      // CSV and Excel often share a view. Keep only the previous input for
      // this check, while still reporting each output under its own label.
      const {style, view, source, variant:choice} = options;
      if (last?.scoped !== scoped || last.style !== style || last.view !== view || last.source !== source || last.choice !== choice)
        last = {scoped, style, view, source, choice, input: bomInput(scoped, options)};
      yield {...last.input, label: outputs.length > 1 ? out.label || out.id : ""};
    }
  }
  // Keep the compact release record tied to the exact rows that were rendered.
  function bomSnapshot(rows) {
    const result = [];
    for (const {refs, partRefs, parts, dnp} of rows) {
      // A saved view can group different parts by footprint alone. Never assign
      // the first MPN to its neighbours.
      const first = parts[0];
      const record = (part, ids) => [ids.join(","), part.comment, part.footprint, part.mpn || "", dnp ? 1 : 0];
      if (parts.every(p => p.comment === first.comment && p.footprint === first.footprint && p.mpn === first.mpn))
        result.push(record(first, refs));
      else parts.forEach((part, i) => result.push(record(part, partRefs?.[i] ?? [refs[i]])));
      if (result.length > 2000) return null;
    }
    return result;
  }
  function preparation(ctx) {
    const F = need("WaffleFabOutputs", "Fabrication output");
    return ctx.preparation ??= F.createPreparation();
  }
  function panelPreparation(ctx) {
    need("WafflePanel", "Panelization");
    return preparation(ctx).panelInputs(ctx.project, ctx.panel.id, {date:ctx.date, provenance:ctx.provenance});
  }
  function fabModel(ctx, omitUnconnectedMidLayerPads = false) {
    const prep = preparation(ctx), options = {omitUnconnectedMidLayerPads, provenance:ctx.provenance};
    if (ctx.panel) {
      need("WafflePanel", "Panelization");
      return prep.panel(ctx.project, ctx.panel.id, {...options,date:ctx.date}).fm;
    }
    return prep.board(ctx.project, ctx.board, {
      ...options, collectBOM: globalThis.WaffleBOM && ((project, settings) => collectBOM(ctx, project, settings))
    }).fm;
  }
  const after = (r, fn) => r && typeof r.then === "function" ? {pending:r.then(fn)} : fn(r);
  // The findings per rule a job's DRC reports list; 0 without one.
  const REPORT_LIMIT = 2000;
  const drcReportLimit = set => set.outputs.reduce((most, o) => o.enabled !== false && o.kind === "drc" ? Math.max(most, Number(o.options?.limit ?? REPORT_LIMIT) || 0) : most, 0);
  // The Output Jobs DRC report, once the rule modules are loaded. ctx.ruleChecks(project, board): the check a release
  // already made of exactly this project and board (WaffleRules.reportInput raw), if any (release.js).
  function drcReport(R, ctx, opt) {
    const doc = ctx.board, prepared = R.reportInput(doc, {project: ctx.project, limit: opt.limit ?? REPORT_LIMIT, cache: ctx, kept: ctx.ruleChecks?.(ctx.project, doc)});
    const {result, waived, warnings} = prepared, W = globalThis.WaffleDRCWaivers;
    const name = safe(doc.name) + " DRC." + (opt.format === "json" ? "json" : "html");
    let data;
    if (opt.format !== "json" && globalThis.WaffleDRC?.report) {
      data = WaffleDRC.report(result, {board: doc.name, project: ctx.project.name, rules: R.effective?.(doc, ctx.project) || null, date: ctx.date});
      if (waived.length && W.reportSection) data = data.replace("</body></html>", W.reportSection(waived) + "</body></html>");
    } else data = JSON.stringify({board: doc.name, total: result.total, ...(!R.fullyChecked(result) && {complete: false}), rules: result.rules, notes: result.notes,
      ...(result.unassessed?.length && {unassessed: result.unassessed.map(({said, ...u}) => u)}),
      violations: result.violations.map(v => ({type: v.type, rule: v.ruleName, title: v.title, at: v.at || null})),
      waived: waived.map(({violation: v, waiver: w}) => ({type: v.type, rule: v.ruleName, title: v.title, at: v.at || null, waiver_id: w.id, note: w.note || ""}))}, null, 2) + "\n";
    return threshold({files: [{name, data}], warnings: [...warnings, ...(result.unassessed || []).map(u => doc.name + ": " + u.text)], summary: count(result.total, "violation") + (waived.length ? " (" + waived.length + " waived)" : "") + ", " + count(result.rules.length, "rule")},
      result.total, opt.failOver, ["rule violation", "rule violations"]);
  }
  const jobFiles = r => r.files.map(f => ({name:f.name, data:f.text ?? f.bytes}));
  function fabFiles(ctx, opt, kinds, extra, finish) {
    const options = fabOptions(ctx, opt, extra);
    if (ctx.translate) return after(ctx.translate(ctx.project, {...options, date:ctx.date.toISOString(),
      documentId:ctx.board.id, panelId:ctx.panel?.id, include:kinds, profileOnly:opt.profileOnly === true}), r =>
      finish({files:jobFiles(r), warnings:r.details.warnings, parts:r.details.files.find(f => f.kind === "pnp")?.stats.components}));
    const F = WaffleFabOutputs, model = fabModel(ctx,options.omitUnconnectedMidLayerPads === true);
    const writers = preparation(ctx), plan = F.filterPlan(F.plan(model,options,undefined,writers), f => kinds.includes(f.kind) && (opt.profileOnly !== true || f.layer?.key === "outline"));
    const extraWarnings = [], files = plan.files.map(f => { const r = F.generate(model,plan,f,writers); if (r.warnings?.length) extraWarnings.push(...r.warnings); return {name:f.name, data:r.content}; });
    return finish({files, warnings:[...new Set([...F.warnings(model), ...(plan.extraWarnings || []), ...extraWarnings])], parts:WafflePickAndPlace.fittedPlacements(model).length});
  }
  const translatedBy = (translator, generate) => Object.assign(generate, {translator});
  const stepFormat = opt => opt.format === "glb" ? "glb" : "step";
  const GEN = {
    odb: translatedBy("odb", (ctx,opt) => {
      const o={date:ctx.date.toISOString(),units:opt.units,origin:opt.origin,variant:opt.variant,omitUnconnectedMidLayerPads:opt.omitUnconnectedMidLayerPads,
        documentId:ctx.board.id,panelId:ctx.panel?.id,odbEnabled:true};
      const named=opt.name ? safe(expand(opt.name,ctx.vars)) : null;
      if (named && !/\.tgz$/i.test(named)) fail("Name the ODB++ output with a .tgz extension.");
      const done=(files,stats,warnings)=>({
        files:named?files.map(f=>({...f,name:named})):files,warnings,
        summary:"Design 8.1 · "+count(stats.layers,"layer")+" · "+count(Object.keys(stats.steps).length,"step")
      });
      if (ctx.translate) return after(ctx.translate(ctx.project,o),r=>done(jobFiles(r),r.details.stats,r.details.warnings));
      const ODB=need("WaffleODB","ODB++ Design export");
      const source=ctx.provenance, sourced=source && !(Array.isArray(source) && !source.length);
      const effective=ctx.panel || sourced ? ctx : variantContext(ctx,opt);
      const model=ctx.panel || sourced ? undefined : fabModel(effective,o.omitUnconnectedMidLayerPads===true);
      const prepared=sourced ? undefined : {writers:preparation(effective)};
      if (prepared && ctx.panel) prepared.panel = () => {
        const V = globalThis.WaffleVariants, variant = opt.variant;
        if (variant === undefined || V && (variant === null || typeof variant === "string") &&
            V.current(ctx.project,variant)?.id === V.current(ctx.project)?.id) return panelPreparation(ctx);
      };
      const result=ODB.build(ctx.project,ctx.board.id,{...o,model,provenance:source},prepared);
      return done([{name:result.name,data:result.bytes}],result.stats,result.warnings);
    }),
    gerber: translatedBy("fabrication", (ctx, opt) => {
      const kinds = ["gerber"];
      if (opt.profileOnly !== true) {
        if (opt.drill !== false) kinds.push("drill", "drillmap", "drillreport");
        if (opt.readme !== false) kinds.push("readme");
      }
      // Component files are nothing but attributes, so a set without them (RS-274X alone) cannot have them.
      const x3 = opt.x3 === true && opt.x2 !== false && opt.profileOnly !== true;
      if (x3) kinds.push("components");
      return fabFiles(ctx, opt, kinds, {pnp:false, assemblyTop:false, assemblyBottom:false, readme:kinds.includes("readme"), x3, revision:ctx.vars.rev}, r => {
        if (opt.x3 === true && opt.x2 === false) r.warnings = [...r.warnings, "The component files were left out: this output writes Gerber without attributes, and they hold nothing else."];
        if (opt.x2 === false) r.files = r.files.map(f => /\.G[A-Z0-9]+$/i.test(f.name) ? {...f, data:stripX2(f.data)} : f);
        const layers = r.files.filter(f => /\.G[A-Z0-9]+$/i.test(f.name) && !/\.(GD1|GBR|GBRJOB)$/i.test(f.name)).length;
        const drills = r.files.filter(f => /\.TXT$/.test(f.name)).length;
        if (opt.pack) {
          const zipName = expand(opt.pack, ctx.vars) || "Gerber.zip";
          return {files:[{name:zipName, data:WaffleZip.create(r.files, {date:ctx.date})}], warnings:r.warnings,
            summary:count(layers, "layer") + ", " + count(drills, "drill file") + " in " + zipName};
        }
        return {files:r.files, warnings:r.warnings, summary:count(layers, "Gerber layer") + ", " + count(drills, "drill file")};
      });
    }),
    pnp: translatedBy("fabrication", (ctx, opt) => {
      const style = ["altium", "jlc", "macrofab", "eurocircuits"].includes(opt.style) ? opt.style : "altium";
      const fabProfile = ctx.fabProfile || ctx.vendor && globalThis.WaffleFabProfiles?.ofHouse(ctx.board, ctx.vendor, new Map((ctx.project.library || []).map(d => [d.id, d])))?.id;
      const o = {
        pnp: true,
        pnpUnits: opt.units === "mil" ? "mil" : "mm",
        pnpStyle: style,
        ...(opt.centroid ? {pnpCentroid: opt.centroid} : {}),
        ...(opt.padFilter ? {pnpPadFilter: opt.padFilter} : {}),
        ...(opt.assembler ? {pnpAssembler: opt.assembler} : {}),
        ...(opt.bottomConvention ? {pnpBottomConvention: opt.bottomConvention} : {}),
        ...(opt.direction ? {pnpDirection: opt.direction} : {}),
        ...(opt.angleRange ? {pnpAngleRange: opt.angleRange} : {}),
        ...(opt.rotationOverrides != null ? {pnpRotationOverrides: opt.rotationOverrides} : {}),
        ...(typeof opt.provenance === "boolean" ? {pnpProvenance: opt.provenance} : {}),
        ...(fabProfile ? {fabProfile} : {}),
        readme: false, assemblyTop: false, assemblyBottom: false
      };
      return fabFiles(ctx, {origin:opt.origin}, ["pnp"], o, r => {
        if (opt.name) r.files.forEach(f => { f.name = expand(opt.name, ctx.vars); });
        return {files:r.files, warnings:r.warnings.filter(w => /pick and place|Do-not-populate/i.test(w)), summary:count(r.parts, "placement")};
      });
    }),
    assembly: translatedBy("fabrication", (ctx, opt) => {
      return fabFiles(ctx, {}, ["assembly"], {pnp:false, readme:false, assemblyTop:opt.top !== false, assemblyBottom:opt.bottom !== false}, r =>
        ({files:r.files, warnings:[], summary:count(r.files.length, "drawing")}));
    }),
    bom(ctx, opt) {
      const B = need("WaffleBOM", "The bill of materials"), format = ["csv", "xlsx", "html"].includes(opt.format) ? opt.format : "csv";
      const {style, layout, collected, report: r, rows, warnings} = bomInput(ctx, opt);
      for (const m of collected.mismatches) if (m.kind === "footprint")
        warnings.push(m.ref + " uses footprint " + m.schematic + " on the schematic and " + m.board + " on the PCB.");
      if (layout) {
        r.columns.forEach((c, i) => { c.label = layout[i]?.[1] ?? c.label; });
        if (style === "jlc") {
          // fab-presets: designators joined by "," without spaces, as JLCPCB's sample BOM (R5,R6).
          for (const row of r.rows) if (typeof row[1] === "string") row[1] = row[1].replace(/,\s+/g, ",");
          // JLCPCB assembles by LCSC code (C + digits); another supplier's part number in that column doesn't count.
          const missing = r.rows.filter(row => !/^C\d{3,10}$/i.test(String(row[3] ?? "").trim()));
          if (missing.length) warnings.push(missing.length + " of " + r.rows.length + " BOM line" + (r.rows.length === 1 ? "" : "s") + " have no LCSC part number, so JLCPCB cannot assemble them: " +
            missing.slice(0, 12).map(row => (row[1] || "?") + (row[0] ? " (" + row[0] + ")" : "")).join("; ") + (missing.length > 12 ? "; and " + (missing.length - 12) + " more" : "") +
            ". Starter parts are generic: fill in \"LCSC #\", or use BOM › Optimise › Suppliers and Assign part numbers.");
        }
      }
      const data = format === "xlsx" ? B.xlsx(r) : format === "html" ? B.html(r) : B.csv(r, {bom: style === "default"});
      const name = opt.name ? expand(opt.name, ctx.vars).replace(/\.(csv|xlsx|html)$/i, "") + "." + format : B.fileName(ctx.project.name, format);
      return {files: [{name, data}], warnings, bom: bomSnapshot(rows), summary: count(r.lineCount, "line") + ", " + count(r.totalParts, "part") + (opt.view ? " (view " + opt.view + ")" : "")};
    },
    step: translatedBy(stepFormat, (ctx, opt) => {
      const S = need("WaffleSTEP", "3D export"), o = {format: stepFormat(opt), timestamp: ctx.date.toISOString().slice(0, 19)};
      for (const [k, v] of Object.entries({components: "components", copper: "copper", silkscreen: "silk", vias: "vias", generated: "generated", boardColor: "boardColor", minHole: "minHole"}))
        if (opt[k] !== undefined && opt[k] !== null) o[v] = opt[k];
      if (ctx.translate) return after(ctx.translate(ctx.project, {...o, documentId:ctx.board.id, panelId:ctx.panel?.id}), r =>
        ({files:jobFiles(r), warnings:r.details.notes, summary:(o.format === "glb" ? "glTF" : "STEP") + ", " + count(r.details.stats.parts, "component")}));
      const r = ctx.panel ? need("WafflePanel", "Panelization").step(ctx.project, ctx.panel, o) : S.build(ctx.project, ctx.board, o);
      return {files: [{name: r.name, data: r.data}], warnings: r.notes || [], summary: (o.format === "glb" ? "glTF" : "STEP") + ", " + count(r.stats?.parts ?? 0, "component")};
    }),
    kicad: translatedBy("kicad", (ctx, opt) => {
      const files = [], warnings = ctx.panel ? ["The KiCad files hold the board " + ctx.board.name + ", not the panel " + ctx.panel.name + "."] : [], sheets = opt.sheets === false ? [] : documentsOf(ctx, "schematic");
      if (ctx.translate) {
        const docs = [ctx.board, ...sheets];
        // Output jobs publish the primary board and sheet documents with their established names.
        const take = (r, doc) => {
          const primary = jobFiles(r).find(file => file.name === r.details.name);
          if (!primary) fail("The KiCad document writer returned no primary file.");
          while (files.some(old => old.name === primary.name)) {
            if (doc.kind !== "schematic") fail("Two KiCad documents share the name " + primary.name + ".");
            primary.name = primary.name.replace(/(\.kicad_sch)$/i, "_" + doc.id + "$1");
          }
          files.push(primary);
          warnings.push(...(r.details.diagnostics || []).map(m => doc.kind === "schematic" ? doc.name + ": " + m : m));
        };
        const finish = () => ({files, warnings:[...new Set(warnings)], summary:count(files.length, "file")});
        let pending;
        for (const doc of docs) {
          const write = () => {
            const r = ctx.translate(ctx.project, {scope:"document", documentId:doc.id, primaryOnly:true});
            return r?.then ? r.then(value => take(value, doc)) : take(r, doc);
          };
          pending = pending ? pending.then(write) : write();
        }
        return pending ? {pending:pending.then(finish)} : finish();
      }
      const K = need("WaffleKiCad", "KiCad export"), b = K.exportBoard(ctx.project, ctx.board.id);
      files.push({name: b.name, data: b.content}); warnings.push(...(b.diagnostics || []));
      const S = globalThis.WaffleKiCadSchematic, plan = S && sheets.length ? S.exportPlan(ctx.project) : null;
      if (S) for (const d of sheets) {
        const s = S.exportSheet(ctx.project, d.id, undefined, undefined, undefined, plan);
        let name = s.name;
        while (files.some(f => f.name === name)) name = name.replace(/(\.kicad_sch)$/, "_" + d.id + "$1");
        files.push({name, data: s.content}); warnings.push(...(s.diagnostics || []).map(m => d.name + ": " + m));
      }
      return {files, warnings: [...new Set(warnings)], summary: count(files.length, "file")};
    }),
    ipc2581: translatedBy("ipc2581", (ctx, opt) => {
      const X = need("WaffleIPC2581", "IPC-2581 export");
      const o = {date:ctx.date.toISOString(), units:opt.units, impedance:opt.impedance === true, specRevision:opt.specRevision === "B" ? "B" : "C", revision:ctx.vars.rev};
      if (ctx.translate) return after(ctx.translate(ctx.project, {...o, documentId:ctx.board.id, panelId:ctx.panel?.id}), r => {
        const {stats, warnings, revision, check} = r.details;
        return {files:jobFiles(r), warnings:[...new Set([...warnings, ...check.warnings])],
          summary:"rev " + revision + ": " + count(stats.components, "component") + ", " + count(stats.pads, "pad") + ", " + count(stats.holes, "hole") + ", structural check passed"};
      });
      const r = X.build(ctx.project, ctx.board, {...o, model:fabModel(ctx), date:ctx.date});
      const c = X.check(r.content);
      const warnings = [...new Set(r.warnings)];
      if (!c.ok) return {files: [{name: r.name, data: r.content}], warnings, status: "error", message: "The IPC-2581 file failed the structural check: " + c.errors.slice(0, 3).join("; "), summary: "structural check failed"};
      return {files: [{name: r.name, data: r.content}], warnings: [...warnings, ...c.warnings],
        summary: "rev " + r.revision + ": " + count(r.stats.components, "component") + ", " + count(r.stats.pads, "pad") + ", " + count(r.stats.holes, "hole") + ", structural check passed"};
    }),
    ipc356: translatedBy("ipc356", (ctx, opt) => {
      const X = need("WaffleIPC356", "IPC-D-356 export");
      const o = {date:ctx.date.toISOString(), units:opt.units === "in" ? "in" : "mm", origin:opt.origin,
        tentVias:opt.tentVias, includeUnplated:opt.includeUnplated !== false,
        includeBuriedVias:opt.includeBuriedVias !== false, fileStem:ctx.vars.stem};
      const named = opt.name ? safe(expand(opt.name, ctx.vars)) : null;
      const rename = files => named ? files.map(f => ({...f, name: named})) : files;
      if (ctx.translate) return after(ctx.translate(ctx.project, {...o, documentId:ctx.board.id, panelId:ctx.panel?.id}), r => {
        const {stats, warnings, check} = r.details;
        return {files:rename(jobFiles(r)), warnings:[...new Set([...warnings, ...check.warnings])],
          summary:count(stats.records, "test point") + ", " + count(stats.nets, "net") + ", format check passed"};
      });
      const r = X.build(ctx.project, ctx.board, {...o, model:fabModel(ctx), date:ctx.date});
      const c = X.check(r.content);
      const warnings = [...new Set([...r.warnings, ...c.warnings])];
      if (!c.ok) return {files: rename([{name: r.name, data: r.content}]), warnings, status: "error", message: "The IPC-D-356A file failed validation: " + c.errors.slice(0, 3).join("; "), summary: "validation failed"};
      return {files: rename([{name: r.name, data: r.content}]), warnings,
        summary: count(r.stats.records, "test point") + ", " + count(r.stats.nets, "net") + ", format check passed"};
    }),
    pdf(ctx, opt) {
      // print.js: schematic sheets and board layer sets drawn by the editor's renderer.
      const Pr = globalThis.WafflePrint;
      if (!Pr) return {files: [], warnings: [], status: "skipped", message: "PDF output needs the print module.", summary: "skipped"};
      const base = opt.name ? expand(opt.name, ctx.vars).replace(/\.pdf$/i, "") : safe(ctx.vars.project);
      const finish = r => {
        const items = (Array.isArray(r) ? r : [r]).filter(Boolean).map((x, i) => x instanceof Uint8Array || str(x)
          ? {name: base + (i ? "-" + (i + 1) : "") + ".pdf", data: x} : {name: x.name || base + ".pdf", data: x.data ?? x.bytes ?? x.content, warnings: x.notes || x.warnings});
        return {files: items.map(x => ({name: x.name, data: x.data})), warnings: items.flatMap(x => x.warnings || []), summary: count(items.length, "PDF file")};
      };
      const o = {attachments:!!(ctx.preparePDF || globalThis.WaffleNetlistText), ...opt, date: ctx.date, title: ctx.project.name, board: covered(ctx).board?.id, signal: ctx.signal};
      if (ctx.namedBoard) o.documents = ctx.project.documents.filter(covered(ctx).hasDocument).map(d => d.id);
      delete o.name;
      const r = ctx.preparePDF ? Pr.preparePDF(ctx.project,o,ctx.pdfProviders) : Pr.exportPDF(ctx.project,o);
      return r && typeof r.then === "function" ? {pending: r.then(finish)} : finish(r);
    },
    drawing(ctx, opt) {
      const DR = globalThis.WaffleDrawing;
      if (!DR) return {files: [], warnings: [], status: "skipped", message: "Drawing output needs the drawing module.", summary: "skipped"};
      let want = str(opt.drawings) ? opt.drawings.split(",").map(s => s.trim()).filter(Boolean) : Array.isArray(opt.drawings) ? opt.drawings : [];
      if (!ctx.project.documents.some(d => d.kind === "drawing")) return {files: [], warnings: [], status: "skipped", message: "The project has no drawings.", summary: "skipped"};
      if (!want.length) want = documentsOf(ctx, "drawing").map(d => d.id);
      if (!want.length) return {files: [], warnings: [], status: "skipped", message: "No drawing shows " + ctx.board.name + ".", summary: "skipped"};
      const r = DR.build(ctx.project, {documents: want, paper: opt.paper || undefined, date: ctx.date, board: covered(ctx).board?.id});
      const base = opt.name ? expand(opt.name, ctx.vars).replace(/\.pdf$/i, "") : safe(ctx.vars.project) + "-Drawings";
      return {files: [{name: base + ".pdf", data: r.bytes()}], warnings: r.notes, summary: count(r.pages.length, "page") + ", embedded font"};
    },
    notes(ctx, opt) {
      const PN = need("WafflePanel", "Order notes"), vendor = opt.vendor || (ctx.fabProfile && layout(ctx.fabProfile)?.vendor) || "";
      const r = PN.orderNotes(ctx.project, ctx.panel || ctx.board, {board: ctx.namedBoard ? ctx.board.id : undefined, date: ctx.date, vendor, fabProfile: ctx.fabProfile || undefined});
      const name = expand(opt.name || layout(vendor)?.orderNotes || "{stem}-Order-Notes.txt", ctx.vars);
      return {files: [{name, data: r.text}], warnings: [], summary: count(r.facts.layers, "layer") + ", min track " + (r.facts.minTrack ?? "n/a") + " mm" + (ctx.panel ? ", panel " + ctx.panel.name : "")};
    },
    drc(ctx, opt) {
      const R = need("WaffleRules", "Design rules"), doc = ctx.board;
      // In the editor, load the optional modules the board's rules are checked with first.
      return after(globalThis.WaffleDRC?.prepare?.(R.stored(doc, ctx.project) || R.defaults(), doc), () => drcReport(R, ctx, opt));
    },
    erc(ctx, opt) {
      const ERC = need("WaffleERC", "The electrical rules check");
      const r = ERC.run(ctx.project, {board: covered(ctx).board?.id, ...(ctx.calculationSnapshot && {calculationSnapshot: ctx.calculationSnapshot})});
      const levels = opt.level === "Warning" ? ["Fatal", "Error", "Warning"] : ["Fatal", "Error"];
      const counted = r.messages.filter(m => m.check !== "summary" && levels.includes(m.class));
      const name = safe(ctx.project.name) + " ERC." + (opt.format === "json" ? "json" : "html");
      const rows = r.messages.filter(m => m.check !== "summary");
      const data = opt.format === "json" ? JSON.stringify({passed: r.passed, complete:r.complete, diagnostics:r.diagnostics, summary: r.summary, counts: r.counts,
        messages: rows.map(m => ({class: m.class, check: m.check, text: m.text, document: m.documentId ?? null}))}, null, 2) + "\n"
        : htmlReport("Electrical rule check", ctx, r.summary || "", ["Class", "Check", "Message"], rows.map(m => [m.class, m.check, m.text]));
      return threshold({files: [{name, data}], warnings: [], summary: (opt.level === "Warning" ? count(counted.length, "warning or error", "warnings or errors") : count(counted.length, "error")) + ", " + count(rows.length, "message")}, counted.length, opt.failOver, ["ERC message", "ERC messages"]);
    }
  };
  // BOM cost: one line per BOM row, priced from the parts' own parameters. Lines with no price are
  // listed and warned about, never priced as zero silently.
  const PRICE_KEYS = ["UNIT PRICE", "UNITPRICE", "PRICE", "COST", "UNIT COST"];
  const priceOf = p => { for (const k of PRICE_KEYS) { const v = parseFloat(String(p.params?.[k] ?? "").replace(/[^\d.eE+-]/g, "")); if (Number.isFinite(v) && v >= 0) return v; } return null; };
  GEN.bomcost = (ctx, opt) => {
    const B = need("WaffleBOM", "The bill of materials"), boards = Math.max(1, Math.min(1e6, Number.isInteger(opt.boards) ? opt.boards : 1));
    const rows = B.build(listedBOM(ctx, {source: opt.source || undefined, ...bomBoard(ctx)}), {}).filter(r => !r.dnp), what = ctx.panel ? "panel" : "board";
    if (ctx.panel) need("WafflePanel", "Panelization").panelRows(ctx.project, ctx.panel, rows, ctx.board);
    const cur = str(opt.currency) ? opt.currency.trim().slice(0, 8) : "", money = v => v == null ? "" : (Math.round(v * 10000) / 10000).toFixed(v < 1 ? 4 : 2);
    let total = 0, priced = 0;
    const lines = rows.map(r => {
      const unit = r.parts.map(priceOf).find(v => v != null) ?? null, qty = r.refs.length * boards, ext = unit == null ? null : unit * qty;
      if (ext != null) { total += ext; priced++; }
      return [r.refs.join(" "), r.values.comment ?? "", r.parts.find(p => p.mpn)?.mpn || "", r.refs.length, qty, money(unit), money(ext)];
    });
    const missing = rows.length - priced, warnings = missing ? [missing + " of " + rows.length + " BOM line" + (rows.length === 1 ? "" : "s") + " have no unit price (add a \"Unit Price\" parameter, or use BOM › Optimise)."] : [];
    const head = ["Designators", "Comment", "MPN", "Per " + what, "Quantity", "Unit price" + (cur ? " (" + cur + ")" : ""), "Extended" + (cur ? " (" + cur + ")" : "")];
    const summary = (priced ? "total " + money(total) + (cur ? " " + cur : "") + " for " + count(boards, what) : "no prices") + ", " + priced + "/" + count(rows.length, "line") + " priced";
    const name = safe(ctx.project.name) + " BOM cost." + (opt.format === "csv" ? "csv" : "html");
    const data = opt.format === "csv" ? [head, ...lines, ["Total", "", "", "", "", "", money(total)]].map(r => r.map(c => B.csvCell ? B.csvCell(c) : String(c)).join(",")).join("\r\n") + "\r\n"
      : htmlReport("BOM cost", ctx, summary, head, [...lines, ["Total", "", "", "", "", "", money(total)]]);
    return {files: [{name, data}], warnings, summary};
  };
  function threshold(res, count, limit, what) {
    if (limit == null || limit === "") return res;
    const n = typeof limit === "number" ? limit : str(limit) && /^\s*\d+\s*$/.test(limit) ? Number(limit) : NaN;
    if (!Number.isFinite(n) || n < 0) { res.status = "failed"; res.message = "The gate threshold " + JSON.stringify(limit) + " is not a whole number."; }
    else if (count > n) { res.status = "failed"; res.message = count + " " + (count === 1 ? what[0] : what[1]) + " (more than " + n + ")."; }
    return res;
  }
  const escHTML = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"})[c]);
  function htmlReport(title, ctx, summary, head, rows) {
    return "<!doctype html><html lang=en><head><meta charset=utf-8><title>" + escHTML(title + " · " + ctx.project.name) + "</title><style>:root{color-scheme:light dark}" +
      "body{margin:24px;font:13px/1.45 system-ui,sans-serif}table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #8884;padding:4px 8px;text-align:left;vertical-align:top}</style></head><body>" +
      "<h1>" + escHTML(title) + "</h1><p>" + escHTML(ctx.project.name + " · " + ctx.date.toISOString().slice(0, 19).replace("T", " ") + " UTC · " + summary) + "</p><table><thead><tr>" +
      head.map(h => "<th>" + escHTML(h) + "</th>").join("") + "</tr></thead><tbody>" + rows.map(r => "<tr>" + r.map(v => "<td>" + escHTML(v) + "</td>").join("") + "</tr>").join("") + "</tbody></table></body></html>\n";
  }

  // ---------------------------------------------------------------- runner
  // A panel has one primary board for board-specific outputs, but every occupied
  // source must be checked and settled. The panel owner decides which cells count.
  function selection(project, set, opts = {}) {
    documentRef("board", set.board);
    documentRef("panel", opts.panel ?? set.panel);
    return Waffle.boardSelection(project, set, globalThis.WafflePanel?.sourceBoards, opts);
  }
  function revisionOf(project, set = {}, opts = {}, board = selection(project, set, opts).board) {
    const param = o => o?.parameters && (o.parameters.Revision ?? o.parameters.REVISION ?? o.parameters.Rev);
    return String(opts.revision ?? set.revision ?? globalThis.WaffleRevisionRecord.working(project)?.letter.trim() ?? param(project) ?? param(board) ?? "1");
  }
  function context(project, set, opts) {
    const selected = selection(project, set, opts), {board, panel} = selected;
    const date = opts.date instanceof Date ? opts.date : opts.date ? new Date(opts.date) : new Date();
    if (!Number.isFinite(date.getTime())) fail("Use an ISO 8601 date such as 2026-01-31T12:00:00Z.");
    const rev = revisionOf(project, set, opts, board);
    const vars = {project: project.name || "Project", board: board?.name || "Board", rev, date: dateText(date), time: pad2(date.getHours()) + pad2(date.getMinutes()), job: set.name};
    // The fab dialog's file stem (fab-outputs.js defaultStem): project name slugified, + board when there are several.
    const F = globalThis.WaffleFabOutputs;
    vars.stem = F?.defaultStem && board ? F.defaultStem(project, board) : vars.board;
    vars.folder = joinPath(expand(set.folder, vars));
    if (panel) vars.panel = panel.name;
    return {project, ...selected, namedBoard: set.board != null, fabProfile: set.fabProfile || null, vendor: set.package?.mode === "vendor" ? set.package.vendor : null, date, vars, connections: null,
      calculationSnapshot: opts.calculationSnapshot, ruleChecks: opts.ruleChecks, preparePDF: opts.preparePDF, pdfProviders: opts.pdfProviders, signal: opts.signal,
      odbEnabled:odbAvailable(opts), provenance:opts.provenance,

      ...(opts.translate ? {translate:(id, p, o) => opts.translate(id, p, {...o, provenance:opts.provenance})} : {})};
  }
  const BOARD_KINDS = new Set(["gerber", "pnp", "assembly", "step", "kicad", "ipc2581", "ipc356", "odb", "drc", "notes"]);
  // RS-274X without X2: drop the %TF/%TA/%TO/%TD attribute commands, each on its own line (fab-presets).
  function stripX2(data) {
    const s = typeof data === "string" ? data : new TextDecoder().decode(data), out = s.replace(/^%T[FAOD][^\n]*\n/gm, "");
    return typeof data === "string" ? out : new TextEncoder().encode(out);
  }
  // What a board house's layout says of each kind of output.
  function vendorOptions(vendor) {
    const L = layout(vendor);
    return L && {gerber: {pack: L.gerberZip, readme: false, units: L.gerberUnits, drillUnits: L.drillUnits, coverlayMask: L.coverlayMask, x2: L.x2 /* fab-presets */}, bom: {style: L.bom.style, format: L.bom.format, source: "pcb", name: L.bom.name},
      pnp: {style: L.pnp.style, name: L.pnp.name}, notes: {vendor}, odb:{name:L.odbName||"{stem}-ODB.tgz",units:L.gerberUnits}};
  }
  // The set packed another way. For another board house (vendor; without one, the house it has), what it holds as the
  // first house wants it becomes what the other wants. The user's own choices stay, a house Waffle has no layout for among them.
  function repack(set, mode, vendor) {
    const was = set.package?.vendor || set.outputs.find(o => o.kind === "notes")?.options.vendor;
    const next = {...set, package: packageOf({package: {mode, vendor: vendor || was}}), zip: mode === "zip"}, to = next.package.vendor;
    if (!to || was === to || !layout(was)) return next;
    const before = vendorOptions(was), after = vendorOptions(to);
    for (const k of ["fabProfile", "fabPreset"]) if (layout(set[k])?.vendor === was) delete next[k];
    if (set.preset && !set.from && set.name === orderName(was)) next.name = orderName(to); // a saved copy of a preset has from
    if (set.description === vendorWords(was)) next.description = vendorWords(to);
    next.folder = set.folder.replaceAll(was, to);
    next.outputs = set.outputs.map(out => {
      const options = {...out.options};
      for (const [k, v] of Object.entries(before[out.kind] || {})) if (v !== undefined && options[k] === v) {
        if (after[out.kind][k] === undefined) delete options[k]; else options[k] = after[out.kind][k];
      }
      return {...out, options};
    });
    return next;
  }
  // A vendor package fills in the board house's layout where the set leaves an option or folder unset.
  function vendorFill(set) {
    const fill = set.package?.mode === "vendor" && vendorOptions(set.package.vendor);
    if (!fill) return set;
    return {...set, outputs: set.outputs.map(out => {
      const f = fill[out.kind];
      if (!f) return out;
      const options = {...out.options};
      for (const [k, v] of Object.entries(f)) if (v !== undefined && (options[k] === undefined || options[k] === "")) options[k] = v;
      return {...out, folder: out.folder ?? "", options};
    })};
  }
  // The DFM gate checks the mask and legend films selected by each Gerber
  // output. Use the runner's board selection and the writer's option defaults.
  function gerberMaskContext(project, set, opts = {}) {
    const resolved = vendorFill(set), selected = resolved.outputs.filter(out => out.enabled !== false && out.kind === "gerber");
    if (!selected.length) return null;
    const ctx = context(project, resolved, opts);
    return ctx.board && {board: ctx.board, panel: ctx.panel, sourceBoards: ctx.sourceBoards, multiple: selected.length > 1, settle: () => gerberMaskPolicies(ctx, selected)};
  }
  function gerberMaskPolicies(ctx, selected) {
    const F = need("WaffleFabOutputs", "Fabrication output");
    const policies = new Map(), labels = selected.map(out => out.label || out.id);
    selected.forEach((out, i) => {
      if (out.options?.profileOnly === true) return;
      const {maskExpansion, tentVias, overrideExpansions, layers} = F.settle(fabOptions(ctx, out.options || {}, {}));
      const faces = {Top: Boolean(layers.GTS ?? true), Bottom: Boolean(layers.GBS ?? true)};
      if (!faces.Top && !faces.Bottom) return;
      const silk = {top: Boolean(layers.GTO ?? true), bottom: Boolean(layers.GBO ?? true)};
      const key = JSON.stringify([maskExpansion, !!tentVias, !!overrideExpansions, faces, silk]);
      if (!policies.has(key)) policies.set(key, {maskExpansion, tentVias, overrideExpansions, faces, silk, outputs: []});
      const label = labels[i];
      policies.get(key).outputs.push(labels.indexOf(label) === labels.lastIndexOf(label) ? label : label + " (" + out.id + ")");
    });
    return [...policies.values()];
  }
  function begin(project, ref, opts) {
    const set = vendorFill(resolve(project, ref, opts)), ctx = context(project, set, opts);
    // Keep exact references until execution. Direct and worker outputs then share a scalar ID.
    for (const {enabled, options} of set.outputs) if (enabled && options.variant !== undefined)
      options.variant = outputVariant(project, options.variant);
    // README steps run last wherever they sit, so the manifest lists every file.
    const steps = set.outputs.map(out => ({out, label: out.label || KINDS[out.kind]?.label || out.kind})).sort((a, b) => (a.out.kind === "readme") - (b.out.kind === "readme"));
    return {set, ctx, steps, entries: [], report: {job: set.name, preset: !!set.preset, board: ctx.board?.name || null, board_id: ctx.board?.id || null, panel: ctx.panel?.name || null, date: ctx.date.toISOString(),
      revision: ctx.vars.rev, folder: ctx.vars.folder, zip: null, ok: true, failed: [], outputs: [], warnings: [], ms: 0}};
  }
  // What an output asks for: its own variant, else the one its BOM view pins. undefined follows the active variant.
  const variantAsked = (project, opt) => opt.variant !== undefined || !opt.view ? opt.variant :
    globalThis.WaffleBOM?.viewSettings(project, {view: opt.view}).variant;
  function settleStep(run, step, res, ms, err) {
    const {out, label} = step, kind = KINDS[out.kind];
    const row = {id: out.id, kind: out.kind, label, status: "ok", files: [], warnings: [], summary: "", message: "", ms};
    if (out.enabled && out.options.variant !== undefined) row.variantId = out.options.variant;
    if (err) { row.status = "error"; row.message = err.message || String(err); }
    else {
      const lost = res.files?.length && kind && out.kind !== "readme" && variantAsked(run.ctx.project, out.options) === undefined && Waffle.variants.lost(run.ctx.project);
      row.warnings = [...(lost ? [lost] : []), ...(res.warnings || [])];
      row.status = res.status || (row.warnings.length ? "warning" : "ok");
      if (out.kind === "bom" && res.bom !== undefined) (run.boms ??= new Map()).set(out.id, res.bom);
      if (res.translationReports?.length) row.translationReports = res.translationReports;
      row.summary = res.summary || ""; row.message = res.message || "";
      const sub = out.folder != null ? expand(out.folder, run.ctx.vars) : kind?.folder || "";
      for (const f of res.files || []) {
        const path = joinPath(sub, f.name), data = f.data;
        if (run.entries.some(e => e.path === path)) { row.warnings.push("Two outputs wrote " + path + "; the later one was kept."); run.entries = run.entries.filter(e => e.path !== path); }
        run.entries.push({path, data, output: out.id});
        row.files.push(path);
      }
    }
    if (row.status === "failed" || row.status === "error") { run.report.ok = false; run.report.failed.push(out.id); }
    run.report.outputs.push(row);
    return row;
  }
  function skip(run, step, why) { return settleStep(run, step, {status: "skipped", message: why, summary: "skipped"}, 0); }
  // Assembly variants (variants.js): the one place that settles which design an output reads. Every generator gets
  // a context whose project already is that variant's, so none has to ask which variant is active.
  function variantContext(ctx, opt) {
    const V = globalThis.WaffleVariants, key = outputVariant(ctx.project, variantAsked(ctx.project, opt));
    if (!V) return ctx;
    if (!ctx.variantContexts) ctx.variantContexts = new Map();
    if (!ctx.variantContexts.has(key)) {
      const project = V.forOutput(ctx.project, key);
      ctx.variantContexts.set(key, project === ctx.project ? ctx : {...ctx, project,
        ...selection(project, {board:ctx.board?.id, panel:ctx.panel?.id}),
        covered:null, pcbBOM:null, preparation:null, connections:null, variantContexts:null});
    }
    const scoped = ctx.variantContexts.get(key);
    if (scoped !== ctx) {
      if (scoped.panel?.id !== ctx.panel?.id) Object.assign(scoped, selection(scoped.project, {board:ctx.board?.id, panel:ctx.panel?.id}));
      Object.assign(scoped, {date:ctx.date, provenance:ctx.provenance});
    }
    return scoped;
  }
  // One step: generator result, or {pending} for asynchronous outputs.
  function produce(run, step) {
    const {out} = step;
    if (!out.enabled) return {skip: "Disabled."};
    if (out.kind === "odb" && !run.ctx.odbEnabled) return {skip:"ODB++ output is disabled."};
    // The README still runs, so the folder says what failed.
    if (out.kind === "readme") return {readme: true};
    if (run.report.failed.length && run.set.stopOnFailure) return {skip: "Not run: an earlier output failed."};
    const gen = GEN[out.kind];
    if (!gen) return {skip: "Unknown output kind " + out.kind + " (from a newer Waffle?)."};
    if (BOARD_KINDS.has(out.kind) && !run.ctx.board) return {skip: "The project has no PCB layout."};
    const made = run.made?.(out, run.set);
    if (made) return {res: made};
    const ctx = out.kind==="odb" ? run.ctx : variantContext(run.ctx,out.options||{});
    return {res:ctx.translate ? translatedOutput(ctx, out, ctx.translate) : gen(ctx, out.options || {})};
  }
  // The bytes written are the bytes hashed: text is encoded once (lone surrogates become U+FFFD).
  function digestOf(e) {
    if (!e.sha) { if (typeof e.data === "string") e.data = utf8(e.data); e.sha = sha256(e.data); }
    return e.sha;
  }
  function manifest(run, out) {
    const opt = out.options || {}, lines = [], rows = run.entries.map(e => ({path: e.path, bytes: bytesOf(e.data), sha: digestOf(e), output: e.output}));
    const ctx = run.ctx, rep = run.report;
    lines.push(ctx.vars.job + " — " + ctx.vars.project, "",
      "Board:     " + (ctx.board?.name || "none"), "Revision:  " + ctx.vars.rev, "Date:      " + rep.date, "Generator: Waffle output job set" + (rep.preset ? " (preset)" : ""), "",
      "Outputs:");
    for (const r of rep.outputs) lines.push("  [" + r.status.toUpperCase() + "] " + r.label + (r.summary ? " — " + r.summary : "") + (r.message ? " — " + r.message : ""));
    const warn = rep.outputs.flatMap(r => r.warnings.map(w => r.label + ": " + w));
    if (warn.length) { lines.push("", "Warnings:"); for (const w of warn) lines.push("  - " + w); }
    lines.push("", "Files (SHA-256, bytes, path):");
    const sums = rows;
    for (const r of sums) lines.push("  " + r.sha + "  " + String(r.bytes.length).padStart(9) + "  " + r.path);
    lines.push("", "Check with: shasum -a 256 -c SHA256SUMS (macOS) or sha256sum -c SHA256SUMS (Linux), from this folder.", "");
    const files = [{name: "README.txt", data: lines.join("\n")}];
    if (opt.sums !== false) files.push({name: "SHA256SUMS", data: sums.map(r => r.sha + "  " + r.path).join("\n") + "\n"});
    return {files, warnings: [], summary: count(sums.length, "file") + " listed with SHA-256"};
  }
  function finish(run, opts, started) {
    const {ctx, set, report} = run;
    // File sizes and checksums for the report.
    // Hashed once per entry (README already did it); a host that hashes the written files
    // itself (MCP, Python hashlib) passes reportHashes: false and fills them in.
    const sized = new Map(run.entries.map(e => [e.path, {bytes: bytesOf(e.data).length, ...(e.sha || opts.reportHashes !== false ? {sha256: digestOf(e)} : {})}]));
    for (const r of report.outputs) r.files = r.files.map(p => ({name: p, ...sized.get(p)}));
    report.warnings = report.outputs.flatMap(r => r.warnings.map(w => r.label + ": " + w));
    let files = run.entries.map(e => ({name: joinPath(ctx.vars.folder, e.path), data: e.data}));
    if (set.zip) {
      if (!globalThis.WaffleZip) fail("ZIP support is unavailable in this build.");
      const name = joinPath(expand(set.zipName || "{folder}.zip", ctx.vars) || "outputs.zip");
      const data = WaffleZip.create(files, {date: ctx.date});
      report.zip = {name, bytes: data.length, sha256: sha256(data)};
      files = [{name, data}];
    }
    report.ms = Math.round(Date.now() - started);
    return {files: opts.files === false ? files.map(f => ({name: f.name})) : files, report, ...(run.boms ? {boms: run.boms} : {})};
  }
  function make(r, step) {
    const t0 = Date.now(), ms = () => Date.now() - t0;
    let p;
    try { p = produce(r, step); } catch (e) { return settleStep(r, step, null, ms(), e); }
    if (p.skip) return skip(r, step, p.skip);
    if (p.readme) return settleStep(r, step, manifest(r, step.out), ms());
    if (p.res.pending) { p.res.pending.catch(() => {}); return settleStep(r, step, null, ms(), Error("This output runs asynchronously; only the editor can make it.")); }
    return settleStep(r, step, p.res, ms());
  }
  // opts.made(out, set): the result, or the thrown error, of an output made before the run (a PDF, which the page
  // draws); undefined for every other. opts.tell({index, total, label, id}): before each output
  // that is on. opts.each({..., row, files}): after it, with its line of the report and its files.
  function run(project, ref, opts = {}) {
    const started = Date.now(), r = begin(project, ref, opts);
    r.made = opts.made;
    const total = r.steps.filter(s => s.out.enabled).length;
    let index = 0;
    for (const step of r.steps) {
      if (!step.out.enabled) { make(r, step); continue; }   // only its line in the report
      const id = step.out.id, at = {index: index++, total, label: step.label, id};
      opts.tell?.(at);
      const row = make(r, step);
      opts.each?.({...at, row, files: r.entries.filter(e => e.output === id).map(e => ({name: e.path, data: e.data}))});
    }
    return finish(r, opts, started);
  }
  // Outputs that plot the board's copper pours.
  const COPPER_KINDS = new Set(["gerber", "ipc2581", "odb", "step", "pdf", "drawing", "assembly"]);
  // Before any file is made, the board's copper pours settle to the exact fill (polygon-pour.js settle:
  // in the editor it waits for the live repour or runs Repour All with its progress display). Elsewhere
  // it resolves at once and the fabrication analysis fills out-of-date pours on a copy, so no output
  // ever plots stale copper or leaves it out. A cancel (opts.signal) during the fill rejects with an
  // AbortError: no file has been made. progress({phase: "pours", done, total}).
  // A job without copper, and the checks (opts.dueOnly), wait for a refill that is due or running all the same, since the
  // background worker reads the design; they start no Repour All.
  async function settle(project, ref, opts = {}, progress) {
    const P = globalThis.WafflePolygonPour;
    if (!P?.settle) return null;
    const set = resolve(project, ref, opts);
    const plots = set.outputs.some(o => o.enabled && COPPER_KINDS.has(o.kind) && (o.kind !== "odb" || odbAvailable(opts)));
    const {sourceBoards} = selection(project, set, opts);
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    let result = null;
    for (const board of sourceBoards) {
      result = await P.settle(board, defs, {project, signal: opts.signal, dueOnly: !plots || !!opts.dueOnly, landing: opts.landing,
        onProgress: p => progress?.({phase: "pours", done: p.done, total: p.total, label: "Copper pours"})});
    }
    return result;
  }
  function measuredBuild(work) {
    const timing = globalThis.WaffleDiagnostics?.performance?.begin("manufacturing", "build");
    let outcome = "failed";
    try { const result = work(); if (result.report.ok) outcome = "completed"; return result; }
    finally { timing?.end(outcome); }
  }
  function outputTranslator(out) {
    const id = GEN[out.kind]?.translator;
    return typeof id === "function" ? id(out.options || {}) : id;
  }
  function translatorNeeds(job, opts = {}) {
    const ids = new Set();
    for (const out of job.outputs) {
      if (!out.enabled || out.kind === "odb" && !odbAvailable(opts)) continue;
      const id = outputTranslator(out);
      if (id) ids.add(id);
    }
    return [...ids];
  }
  function translatedOutput(ctx, out, translate) {
    const id = outputTranslator(out), generate = GEN[out.kind];
    if (!id) return generate(ctx, out.options || {});
    const reports = [];
    const capture = r => { reports.push(r.report); return r; };
    const send = (model, options) => {
      const r = translate(id, model, options);
      return r?.then ? r.then(capture) : capture(r);
    };
    const res = generate({...ctx, translate:send}, out.options || {});
    const finish = r => reports.length ? {...r, translationReports:reports} : r;
    return res.pending ? {pending:res.pending.then(finish)} : finish(res);
  }
  // One output at a time on a shared context, reusing the fabrication model.
  function session(project, ref, opts = {}) {
    const r = begin(project, ref, {...opts,preparePDF:true});
    return {ctx: r.ctx, set: r.set, async generate(out) {
      const p = produce(r, {out, label: out.label || KINDS[out.kind]?.label || out.kind});
      if (p.skip || p.readme) return {files: [], warnings: [], status: "skipped", message: p.skip || "README runs with the whole job.", summary: "skipped"};
      return p.res.pending ? await p.res.pending : p.res;
    }};
  }
  // The planned layout without generating anything (for previews and MCP plan).
  function describe(project, ref, opts = {}) {
    const set = resolve(project, ref, opts), ctx = context(project, set, opts);
    return {name: set.name, folder: ctx.vars.folder, zip: set.zip ? joinPath(expand(set.zipName || "{folder}.zip", ctx.vars)) : null, board: ctx.board?.name || null,
      outputs: set.outputs.map(o => ({id: o.id, kind: o.kind, label: o.label || KINDS[o.kind]?.label || o.kind, enabled: o.enabled,
        folder: o.folder != null ? expand(o.folder, ctx.vars) : KINDS[o.kind]?.folder ?? "", available: o.kind==="odb" ? ctx.odbEnabled : !KINDS[o.kind]?.needs || !!globalThis[KINDS[o.kind].needs]}))};
  }

  // ---------------------------------------------------------------- Release page
  // File › Release… (the "output-jobs" action) opens the Release page (release-ui.js), which
  // loads with release.js and release-preview.js on first use (lazy.js).
  async function open(ctx, options) {
    const UI = globalThis.WaffleReleaseUI || (globalThis.WaffleLazy ? await WaffleLazy.need("WaffleReleaseUI") : null);
    if (ctx?.isCurrent?.() === false) return null;
    if (!UI) { ctx?.info?.("The Release page is not available in this build."); return null; }
    return UI.open(ctx, options);
  }

  WaffleKernelHost.when("model", W => W.registerValidator("outputJobs", {
    project(p, {normalize}) { if (normalize && p.outputJobs != null) p.outputJobs.forEach(j => normalise(j)); }
  }), "validator:outputJobs");
  return Object.freeze({VERSION, KINDS, ORDER, GROUPS, GATES, VENDORS, odbAvailable, variantRef, packageVariant, groupOf, defaultsOf, normalise, migrate, packageOf, repack, list, find, save, remove, presets, resolve,
    expand, joinPath, safe, dateText, sha256, utf8, bytesOf,
    run:(project,ref,opts={})=>measuredBuild(()=>run(project,ref,opts)),
    selection, revisionOf, releaseBOMs, bomSnapshot, drcReportLimit, settle, session, translatedOutput, translatorNeeds, describe, layout, open, gerberMaskContext});
})();
