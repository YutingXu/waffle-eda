"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Bill of Materials: an Altium-style grouped BOM grid with CSV, Excel, HTML and
// printed / PDF output (print-report.js). DOM-free: the dialog is bom-ui.js (WaffleBOMUI).
globalThis.WaffleBOM = (() => {
  // ---------------------------------------------------------------- ordering
  const tokens = s => String(s ?? "").match(/\d+|\D+/g) || [];
  function naturalCompare(a, b) { return compareTokens(tokens(a), tokens(b), a, b); }
  // naturalCompare for one sort over many values: each value is split into tokens once.
  function naturalComparer() {
    const memo = new Map(), tok = v => { const k = String(v ?? ""); let t = memo.get(k); if (!t) memo.set(k, t = tokens(k)); return t; };
    return (a, b) => compareTokens(tok(a), tok(b), a, b);
  }
  function compareTokens(x, y, a, b) {
    for (let i = 0; i < Math.min(x.length, y.length); i++) {
      const p = x[i], q = y[i], pd = /^\d/.test(p), qd = /^\d/.test(q);
      if (pd && qd) {
        const m = p.replace(/^0+(?=\d)/, ""), n = q.replace(/^0+(?=\d)/, "");
        if (m.length !== n.length) return m.length - n.length;
        if (m !== n) return m < n ? -1 : 1;
        if (p.length !== q.length) return p.length - q.length;
      } else if (pd !== qd) return pd ? -1 : 1;
      else {
        const m = p.toLowerCase(), n = q.toLowerCase();
        if (m !== n) return m < n ? -1 : 1;
      }
    }
    if (x.length !== y.length) return x.length - y.length;
    const s = String(a ?? ""), t = String(b ?? "");
    return s < t ? -1 : s > t ? 1 : 0;
  }
  // "C1, C3-C5": runs of at least `minRun` consecutive numbers share a range.
  function compress(refs, minRun = 3) {
    return compressSorted([...new Set([...refs].map(r => String(r ?? "").trim()).filter(Boolean))].sort(naturalCompare), minRun);
  }
  function compressGroup(refs, minRun) {
    if (refs.length === 1) return String(refs[0] ?? "").trim();
    // Collection trims designators, and the group already sorts its parts by ref.
    if (refs.some(ref => typeof ref !== "string" || ref.trim() !== ref)) return compress(refs, minRun);
    return compressSorted([...new Set(refs.filter(Boolean))], minRun);
  }
  function compressSorted(list, minRun) {
    if (list.length < 2) return list[0] || "";
    const split = r => /^(.*?)(0|[1-9]\d*)$/.exec(r);
    const out = [];
    for (let i = 0; i < list.length;) {
      const m = split(list[i]);
      let j = i;
      const base = m ? BigInt(m[2]) : 0n;
      while (m && j + 1 < list.length) {
        const n = split(list[j + 1]);
        if (!n || n[1] !== m[1] || BigInt(n[2]) !== base + BigInt(j + 1 - i)) break;
        j++;
      }
      if (j - i + 1 >= Math.max(2, minRun)) { out.push(list[i] + "-" + list[j]); i = j + 1; }
      else { out.push(list[i]); i++; }
    }
    return out.join(", ");
  }

  // ------------------------------------------------------------- collection
  const {clean, upper, paramKey, parameters, fieldOf, FIELD_KEYS, fallbackParameters, falsy, doNotPopulate, notInBOM, isDnp, samePart, notFittedParts} = globalThis.Waffle.partParameters;
  // Parameters shown through dedicated columns or used only for exclusion.
  const reserved = new Set(["COMMENT", "DESCRIPTION", "DESIGNATOR", "FOOTPRINT", "LIBREF", "LIB REF", "LIBREFERENCE"]);
  const powerName = /^(gnd[a-z0-9]*|[adp]gnd|earth|chassis|ground|v(cc|dd|ee|ss|bat|bus|in|out|ref)[a-z0-9_]*|v[+-]|[+-]?\d+(\.\d+)?v\d*|[+-]?\d+v\d+)$/i;
  function graphicFootprint(item, def, mate) {
    const fp = globalThis.Waffle?.resolveFootprint?.(def, item) || def?.footprint;
    if (!fp || !Array.isArray(fp.pads)) return false;
    if (fp.pads.some(p => p && p.kind !== "via" && !p.thermalVia)) return false;
    if (def?.symbol?.pins?.length || mate?.def?.symbol?.pins?.length) return false;
    return true;
  }
  function virtualSymbol(item, def, hasFootprint, mate) {
    if (item?.virtual === true || item?.power === true || def?.virtual === true || def?.power === true) return true;
    const pairedMate = mate && samePart(item, mate.item) ? mate : null;
    if (pairedMate && (pairedMate.item?.virtual === true || pairedMate.item?.power === true || pairedMate.def?.virtual === true || pairedMate.def?.power === true)) return true;
    const ref = clean(item?.ref);
    if (/^#/.test(ref) || /\*{2,}/.test(ref)) return true; // KiCad-style #PWR, #FLG, G***, REF**
    if (hasFootprint) return graphicFootprint(item, def, mate);
    const symPins = def?.symbol?.pins?.length ? def.symbol.pins : pairedMate?.def?.symbol?.pins;
    if (symPins?.length && symPins.every(p => p.electrical === 7)) return true; // Altium power pins
    const pins = def?.symbol?.pins || [];
    if (!pins.length) return true; // graphic-only symbol
    if (/\b(power|virtual|graphic|logo|title|frame|flag)\b/i.test(clean(def?.category))) return true;
    return pins.length <= 1 && [def?.name, item?.value].some(n => powerName.test(clean(n)));
  }
  const FIELD_LABEL = {mpn: "Manufacturer Part Number", manufacturer: "Manufacturer", supplier: "Supplier", supplierPn: "Supplier Part Number", description: "Description"};
  const querySources = new WeakMap();
  const previousMismatchOrder = Symbol("previousMismatchOrder");
  function reuseMismatchOrder(rows, previous) {
    if (rows.length < 2 || rows.length !== previous?.length) return null;
    const byKind = new Map();
    for (const row of rows) {
      let group = byKind.get(row.kind);
      if (!group) { group = new Map(); byKind.set(row.kind, group); }
      if (group.has(row.ref)) return null;
      group.set(row.ref, row);
    }
    const ordered = [];
    for (const old of previous) {
      const group = byKind.get(old.kind), row = group?.get(old.ref);
      if (!row) return null;
      ordered.push(row);
      group.set(old.ref, null);
    }
    return ordered;
  }
  const ownDescription = item => {
    const p = item?.parameters;
    if (!p || typeof p !== "object") return "";
    for (const k of Object.keys(p)) if (paramKey(k) === "DESCRIPTION") return clean(p[k]);
    return "";
  };
  function describe(item, def, doc, read, alternateDescription) {
    const params = read(item, def);
    return {
      id: item.id, docId: doc.id, docName: doc.name, side: doc.kind, at: [item.x, item.y],
      ...(item.mcInstance ? {instanceId:item.mcInstance.id} : {}),
      ref: clean(item.ref), comment: clean(item.value), def,
      description: alternateDescription?.(item, params) ?? (ownDescription(item) || clean(def?.description) || params.DESCRIPTION || ""),
      libRef: clean(def?.libRef ?? (doc.kind === "schematic" ? def?.name : "")) || params.LIBREF || params["LIB REF"] || "",
      footprint: doc.kind === "pcb"
        ? clean(globalThis.Waffle?.resolveFootprint?.(def, item)?.name || item.footprintName || def?.footprint?.name || def?.name)
        : clean(globalThis.Waffle?.resolveFootprint?.(def, item)?.name || item.footprintName || def?.footprintName || def?.footprint?.name || params.FOOTPRINT),
      params, item, mate: null
    };
  }
  const sameText = (a, b) => upper(a) === upper(b);
  // options.board lists that board's parts (Waffle.coverage). Without it a report groups the whole project, and
  // options.pair names the board it is compared with (Waffle.boardSelection's default when omitted).
  function pick(project, options = {}) {
    const hasParts = d => d.items.some(i => i.kind === "part");
    const ref = options.board ?? options.pair;
    const board = ref == null ? Waffle.boardSelection(project, {}).board || null : Waffle.findDocument(project, ref, "pcb");
    if (ref != null && !board) throw Error("The project has no board " + ref + ".");
    const covered = Waffle.coverage(project, options.board == null ? null : board);
    const sheets = project.documents.filter(d => d.kind === "schematic" && covered.hasDocument(d));
    let source = options.source === "pcb" || options.source === "schematic" ? options.source : null;
    if (!source) source = sheets.some(hasParts) || !board ? "schematic" : "pcb";
    if (source === "pcb" && !board) source = "schematic";
    return {sheets, board, source, covered};
  }
  // Gather included and excluded components plus schematic/board differences.
  // Assembly variants (app/variants.js): options.variant names one (id or name; null or "" for the
  // base design); without it the project's active variant applies. Parts then carry the variant's
  // fitted state, alternate part, comment and parameters, while e.item stays the live part so
  // edits made from the BOM land on the design.
  function variantFor(project, options) {
    const v = Waffle.variants.outputVariant(project, options.variant);
    return v ? {variant: v, project: globalThis.WaffleVariants.apply(project, v.id)} : null;
  }
  function collect(project, options = {}) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("manufacturing", "compute");
    return span ? span.run(collectParts, project, options) : collectParts(project, options);
  }
  function collectParts(project, options = {}) {
    const live = project, applied = variantFor(project, options);
    if (applied) project = applied.project;
    const selected = project.variantApplied;
    const variant = selected ? {id: selected.id, name: selected.name} : null;
    const defs = new Map((project.library || []).map(d => [d.id, d]));
    const {sheets, board, source, covered} = pick(project, options);
    const parts = (d, list) => {
      if (!d) return [];
      const masked = d.kind === "schematic" ? globalThis.WaffleSchObjects?.maskedIds?.(d, defs) : null;
      return (list || d.items).filter(i => i.kind === "part" && !masked?.has(i.id));
    };
    const appliedParams = globalThis.WaffleVariants?.appliedParameters(project, defs);
    const alternateDescription = globalThis.WaffleVariants?.appliedDescription(project, defs);
    const read = appliedParams || parameters;
    const sch = [], notes = [], multichannel = globalThis.WaffleMultichannel;
    const hierarchy = sheets.length ? globalThis.WaffleHierarchy?.instancesCached?.(project) : null;
    const channelLimit = hierarchy?.issues?.find(issue => issue.kind === "channelLimit");
    if (channelLimit) throw Error(channelLimit.text);
    const entry = (item, doc) => {
      const def = defs.get(item.def), e = describe(item, def, doc, read, alternateDescription);
      e.primaryDef = def?.mirrorOf ? defs.get(def.mirrorOf) || def : def;
      return e;
    };
    const expected = board && sheets.length ? Waffle.boardExpects(project, board) : null;
    const scope = expected && expected.sheets.size !== sheets.length ? expected.sheets : null;
    for (const sheet of sheets) {
      if (source === "pcb" && scope && !scope.has(sheet.id)) continue;
      for (const item of parts(sheet, multichannel?.sheetParts(project, sheet, hierarchy))) if (covered.hasPart(item)) sch.push(entry(item, sheet));
    }
    const brd = parts(board).map(item => entry(item, board));
    const duplicates = [], paired = brd.length && sch.length;
    // Schematic reports still group the whole project. Only in-scope sheets
    // can supply a board mate or participate in its mismatch checks.
    const local = source === "schematic" && scope ? e => scope.has(e.docId) : null;
    const index = (list, inScope) => {
      const byLink = new Map(), byRef = new Map(), unique = [];
      for (const e of list) {
        const link = e.item.link;
        // An unannotated gate still belongs to its link, even without a usable ref.
        if (link && (!inScope || inScope(e))) {
          const first = byLink.get(link);
          if (!first) byLink.set(link, e);
          else {
            e.gates = first.gates ??= [first];
            e.gates.push(e);
          }
        }
        const ref = upper(e.ref);
        if (ref && !ref.includes("?")) {
          const first = byRef.get(ref);
          if (first) {
            first.instances.push(e);
            duplicates.push([first, e]);
            continue;
          }
          byRef.set(ref, e);
          e.instances = [e];
        }
        unique.push(e);
      }
      if (inScope) for (const [ref, first] of byRef) {
        const match = first.instances.find(inScope);
        if (match) byRef.set(ref, match);
        else byRef.delete(ref);
      }
      const mate = e => (e.item.link && byLink.get(e.item.link)) || byRef.get(upper(e.ref)) || null;
      return {byRef, mate, unique};
    };
    const sheetIndex = index(sch, local), boardIndex = index(brd);
    if (paired) {
      for (const e of sch) {
        if (local && !local(e)) continue;
        const mate = boardIndex.mate(e);
        e.mate = mate;
        if (!e.footprint && mate) e.footprint = mate.footprint;
      }
      for (const e of brd) {
        const mate = sheetIndex.mate(e);
        e.mate = mate;
        if (!mate) continue;
        e.description = e.description || mate.description;
        e.libRef = e.libRef || mate.libRef;
        e.params = appliedParams ? appliedParams(e.item, e.def, mate.params, e.params) : fallbackParameters(e.params, mate.params);
      }
    }
    const notFitted = notFittedParts(project, defs);
    function classify(e) {
      const footprint = Boolean(e.footprint);
      if (notInBOM(e.item, e.def, e.params)) return "Not in BOM";
      if (e.mate && samePart(e.item, e.mate.item) && notInBOM(e.mate.item, e.mate.def, e.mate.params)) return "Not in BOM";
      if (virtualSymbol(e.item, e.def, footprint || Boolean(e.mate), e.mate)) return "Power or virtual symbol";
      if (notFitted(e.item)) return "Do not populate";
      // Expanded channels and reference-only matches can inherit parameters outside their link.
      if ((e.item.mcInstance || (e.mate && !samePart(e.item, e.mate.item))) &&
          doNotPopulate(e.item, e.comment, e.params)) return "Do not populate";
      if (!footprint) return "No footprint";
      return null;
    }
    // Compare only after any missing schematic footprints came from the board.
    for (const [first, e] of duplicates) {
      if (!sameText(first.comment, e.comment) || !sameText(first.footprint, e.footprint)) {
        first.duplicate = true;
        notes.push(e.ref + " is used more than once with a different comment or footprint (" + first.docName + ", " + e.docName + ").");
      }
    }
    const chosen = source === "pcb" ? boardIndex.unique : sheetIndex.unique;
    const included = [], excluded = [], dnp = [];
    // Only schematic rows are classified again for the board mismatch checks.
    const reasons = source === "schematic" && board ? new Map() : null;
    const PC = globalThis.WafflePartChoices, SOURCING = ["mpn", "manufacturer", "supplier", "supplierPn"];
    const activeVar = applied?.variant || Waffle.variants.find(project, selected);
    const isSourcingKey = k => { const nk = paramKey(k); return SOURCING.some(f => FIELD_KEYS[f].test(nk)); };
    for (const e of chosen) {
      Object.assign(e, fieldOf(e.params));
      const varEntry = globalThis.WaffleVariants?.partEntry(activeVar, e.item);
      // A fitted replacement owns purchasing, even when the PCB keeps its original copper.
      const alternate = varEntry?.fitted !== false && varEntry?.alternate?.def;
      const choices = PC ? PC.resolve(alternate ? null : e.item, alternate ? defs.get(alternate) : e.def, e.params) : [];
      e.partChoices = choices;
      const top = PC ? PC.primary(choices) : null;
      const varOverrides = !!(varEntry && varEntry.fitted !== false && (varEntry.alternate || (varEntry.params && Object.keys(varEntry.params).some(isSourcingKey))));
      const hasItemChoices = Array.isArray(e.item?.partChoices) && e.item.partChoices.length > 0;
      if (top) {
        const preferItemChoices = hasItemChoices && !varOverrides;
        for (const f of SOURCING) if (top[f] && (preferItemChoices || !e[f])) e[f] = top[f];
      } else if (choices.length > 0 && !varOverrides && choices.some(c => !c.derived)) {
        // Explicit stored partChoices exist and every choice is marked do-not-use: suppress stale fallback MPN/supplier fields,
        // while keeping explicit instance-level parameter overrides when only def.partChoices is all do-not-use.
        const ownFields = !hasItemChoices && e.item?.parameters ? fieldOf(parameters(e.item, null)) : null;
        for (const f of SOURCING) if (hasItemChoices || !ownFields?.[f]) e[f] = "";
      }
      const reason = classify(e);
      if (reason) excluded.push({ref: e.ref, reason, comment: e.comment, id: e.id, docId: e.docId, docName: e.docName, at: e.at});
      else included.push(e);
      if (reason === "Do not populate") { e.dnp = true; dnp.push(e); }
      reasons?.set(e, reason);
    }
    const unannotated = included.filter(e => !e.ref || e.ref.includes("?")).length;
    if (unannotated) notes.push(unannotated + " component" + (unannotated === 1 ? " is" : "s are") + " not annotated.");
    // Differences between the board and the parts it expects (Waffle.boardExpects: the sheets it implements,
    // less the parts another board shares), matched by designator.
    let mismatches = [];
    if (expected) {
      const left = sheetIndex.byRef, right = boardIndex.byRef;
      const add = (kind, s, b) => mismatches.push({ref: (s || b).ref, kind,
        schematic: s ? (kind === "footprint" ? s.footprint : s.comment) : "", board: b ? (kind === "footprint" ? b.footprint : b.comment) : "",
        schematicId: s?.id || null, boardId: b?.id || null});
      for (const [ref, s] of left) {
        const reason = reasons?.has(s) ? reasons.get(s) : classify(s);
        if (!expected.expects(s.item) || (reason && reason !== "Do not populate")) {
          left.delete(ref);
          continue;
        }
        const b = right.get(ref);
        if (!b) { add("schematic-only", s, null); continue; }
        if (!sameText(s.comment, b.comment)) add("comment", s, b);
        const sf = clean(globalThis.Waffle?.resolveFootprint?.(s.def, s.item)?.name || s.item?.footprintName || s.def?.footprintName || s.def?.footprint?.name || s.params.FOOTPRINT);
        if (sf && !sameText(sf, b.footprint)) add("footprint", {...s, footprint: sf}, b);
      }
      for (const [ref, b] of right) if (!left.has(ref)) {
        const br = classify(b);
        if (!br || br === "Do not populate") add("board-only", null, b);
      }
      // An unchanged set of unique (ref, kind) keys already has the right order.
      // Use fresh rows for their values and sort normally when the keys change or tie.
      const ordered = reuseMismatchOrder(mismatches, options[previousMismatchOrder]);
      if (ordered) mismatches = ordered;
      else mismatches.sort((a, b) => naturalCompare(a.ref, b.ref) || a.kind.localeCompare(b.kind));
    }
    const paramNames = new Set();
    for (const e of included) for (const k of Object.keys(e.params)) if (!reserved.has(k)) paramNames.add(k);
    if (applied) {
      // apply() shares definitions, but edits must address the live placements.
      const originals = new Map();
      for (const doc of live.documents) {
        if (doc.kind !== "schematic" && doc.id !== board?.id) continue;
        const items = new Map();
        for (const item of doc.items) if (item.kind === "part") items.set(item.id, item);
        originals.set(doc.id, items);
      }
      for (const entries of [sch, brd]) for (const e of entries) {
        const item = originals.get(e.docId).get(e.id) || e.item;
        // Keep the occurrence link when editing a synchronized channel in a variant.
        e.item = e.item.mcInstance && e.mate && samePart(e.item, e.mate.item)
          ? multichannel.virtual(item, e.item.mcInstance, live) : item;
      }
    }
    const result = {source, variant, board: board ? {id: board.id, name: board.name} : null, sheets: sheets.map(s => ({id: s.id, name: s.name})),
      parts: included, excluded, dnp, mismatches, notes, params: [...paramNames].sort(naturalCompare)};
    querySources.set(result,{project,defs});
    return result;
  }

  // One list over the boards of a panel, from the list of each. A designator is that of its board (`scope`), so R1 of
  // two boards is not one part used twice.
  function combine(lists) {
    const first = lists[0], all = key => lists.flatMap(c => c[key].map(e => ({...e, scope: c.board.id})));
    const result = {...first, board: {...first.board, name: lists.map(c => c.board.name).join(", ")},
      sheets: [...new Map(lists.flatMap(c => c.sheets).map(s => [s.id, s])).values()],
      parts: all("parts"), excluded: all("excluded"), dnp: all("dnp"), mismatches: all("mismatches"),
      notes: lists.flatMap(c => c.notes), params: [...new Set(lists.flatMap(c => c.params))].sort(naturalCompare)};
    querySources.set(result, {...querySources.get(first)});
    return result;
  }
  const refKey = e => upper(e.ref) + (e.scope ? "\0" + e.scope : "");

  // ---------------------------------------------------------------- columns
  const titleCase = s => s.toLowerCase().replace(/(^|[\s/(-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  // group:false columns can't be grouped; editable ones are written back to the parts. label is the column's name on
  // screen; header, where it differs, is the name every export writes (CSV, XLSX, HTML, print, output jobs, MCP), so a
  // file's header row stays the format it has always been.
  const builtins = [
    {key: "line", label: "Line #", numeric: true, group: false},
    {key: "status", label: "Status", group: false},
    {key: "comment", label: "Comment", editable: true},
    {key: "description", label: "Description", editable: true},
    {key: "designator", label: "Designator", group: false},
    {key: "footprint", label: "Footprint"},
    {key: "libref", label: "LibRef"},
    {key: "quantity", label: "Quantity", numeric: true, group: false},
    {key: "manufacturer", label: "Manufacturer", editable: true},
    {key: "mpn", label: "Manufacturer part number", header: "Manufacturer Part Number", editable: true},
    {key: "partChoices", label: "Part choices", header: "Part Choices", group: false},
    {key: "alternates", label: "Alternates", group: false},
    {key: "supplier", label: "Supplier", editable: true},
    {key: "supplierPn", label: "Supplier part number", header: "Supplier Part Number", editable: true},
    {key: "stock", label: "Stock", numeric: true, group: false},
    {key: "price", label: "Unit price", header: "Unit Price", numeric: true, group: false},
    {key: "lifecycle", label: "Lifecycle", group: false},
    {key: "dnp", label: "DNP", editable: true},
    {key: "document", label: "Document"}
  ];
  const defaultColumns = ["line", "comment", "description", "designator", "footprint", "libref", "quantity"];
  const defaultGroups = ["comment", "footprint", "mpn"];
  // The grid's default columns, plus Supplier Part Number (LCSC #) when the project's parts have
  // such a parameter (the starter library's "LCSC #"), so a JLC order shows what is missing.
  function gridDefaults(project) {
    const has = (project?.library || []).some(d => d?.parameters && Object.keys(d.parameters).some(k => FIELD_KEYS.supplierPn.test(paramKey(k))));
    return has ? [...defaultColumns, "supplierPn"] : defaultColumns.slice();
  }
  function columns(collected) {
    const out = builtins.map(c => ({group: true, numeric: false, editable: false, ...c}));
    for (const name of collected?.params || []) out.push({key: "p:" + name, label: titleCase(name), group: true, numeric: false, editable: true, param: name});
    return out;
  }
  // Supplier data (stock, price, lifecycle) comes from the caller, keyed by upper-case MPN.
  const solutionFor = (e, settings) => e.mpn && settings?.solutions ? (settings.solutions.get ? settings.solutions.get(upper(e.mpn)) : settings.solutions[upper(e.mpn)]) : null;
  function field(e, key, settings) {
    if (key === "comment") return e.comment;
    if (key === "description") return e.description;
    if (key === "footprint") return e.footprint;
    if (key === "libref") return e.libRef;
    if (key === "designator") return e.ref;
    if (key === "manufacturer" || key === "mpn" || key === "supplierPn") return e[key] || "";
    if (key === "partChoices") return globalThis.WafflePartChoices ? WafflePartChoices.formatSummary(e.partChoices) : "";
    if (key === "alternates") return globalThis.WafflePartChoices ? WafflePartChoices.formatAlternates(e.partChoices) : "";
    if (key === "supplier") return e.supplier || solutionFor(e, settings)?.supplier || "";
    if (key === "dnp") return e.dnp ? "DNP" : "";
    if (key === "stock") { const s = solutionFor(e, settings); return s && Number.isFinite(s.stock) ? s.stock : ""; }
    if (key === "price") { const s = solutionFor(e, settings); return s && Number.isFinite(s.unit) ? s.unit : ""; }
    if (key === "lifecycle") return solutionFor(e, settings)?.lifecycle || "";
    if (key === "document") {
      if (!e.instances) return String(e.docName ?? "");
      if (e.instances.length <= 1) return String(e.instances[0]?.docName ?? "");
      return [...new Set(e.instances.map(i => i.docName))].join(", ");
    }
    if (key.startsWith("p:")) return e.params[key.slice(2)] ?? "";
    return "";
  }
  const STATUS_TEXT = {dnp: "DNP", placeholder: "Placeholder", "missing-mpn": "No MPN", unbalanced: "Unbalanced", duplicate: "Duplicate", mismatch: "Board differs",
    "out-of-stock": "Out of stock", eol: "EOL", nrnd: "NRND", obsolete: "Obsolete", deprecated: "Deprecated"};
  const sortList = sort => (Array.isArray(sort) ? sort : sort ? [sort] : []).filter(s => s && typeof s.key === "string").map(s => ({key: s.key, dir: s.dir < 0 ? -1 : 1}));
  // Group included parts and compute every column value and status per line.
  function build(collected, settings = {}, all) {
    const span = globalThis.WaffleDiagnostics?.performance?.begin("manufacturing", "build");
    return span ? span.run(groupRows, collected, settings, all) : groupRows(collected, settings, all);
  }
  const balanceKeys = ["comment", "footprint", "mpn", "manufacturer"];
  function groupRows(collected, settings, all = columns(collected)) {
    const known = new Set(all.filter(c => c.group).map(c => c.key));
    const groupBy = (settings.groupBy ?? defaultGroups).filter(k => known.has(k));
    const groupedKeys = new Set(groupBy);
    const parts = settings.showDnp ? [...collected.parts, ...(collected.dnp || [])] : collected.parts;
    const groups = new Map(), refCount = new Map();
    for (const e of parts) {
      const ref = refKey(e);
      if (e.ref && !ref.includes("?")) refCount.set(ref, (refCount.get(ref) || 0) + 1);
      // Ungrouped rows are individual occurrences, even on repeated sheets.
      // Grouped DNP parts never share a line with fitted ones.
      const key = !groupBy.length ? e : (e.dnp ? "D" : "F") + JSON.stringify(groupBy.map(k => field(e, k, settings))) +
        // Generic parts (generic-parts.js): their ratings (def.generic.fields) are part of the line.
        (Array.isArray(e.def?.generic?.fields) ? JSON.stringify(e.def.generic.fields.map(k => e.params[paramKey(k)] ?? "")) : "");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    const differs = new Set((collected.mismatches || []).map(refKey));
    const boards = Math.max(1, settings.boards || 1);
    const rows = [], natural = naturalComparer(), minRun = settings.minRun ?? 3;
    const byPartRef = (a, b) => natural(a.ref, b.ref);
    const checkedKeys = balanceKeys.filter(key => !groupedKeys.has(key));
    const {solutions} = settings;
    const seen = new Set();
    for (const list of groups.values()) {
      if (list.length > 1) list.sort(byPartRef);
      const firstPart = list[0], refs = list.map(p => p.ref);
      const values = Object.create(null);
      for (const c of all) {
        const {key} = c;
        if (key === "line" || key === "status") continue;
        if (key === "quantity") values.quantity = list.length;
        else if (key === "designator") values.designator = compressGroup(refs, minRun);
        else if (list.length === 1 || groupedKeys.has(key)) {
          const value = field(firstPart, key, settings);
          values[key] = c.numeric ? value ?? "" : String(value ?? "");
        } else {
          seen.clear();
          for (const p of list) {
            const value = field(p, key, settings);
            if (value !== "" && value != null) seen.add(value);
          }
          if (c.numeric && seen.size === 1) values[key] = seen.values().next().value;
          else values[key] = seen.size ? [...seen].join(", ") : "";
        }
      }
      const dnp = Boolean(firstPart.dnp), status = [];
      if (dnp) status.push("dnp");
      // A placeholder (generic-parts role "placeholder") still has to be resolved to a real component: its own status, not No MPN.
      const placeholder = !dnp && list.some(p => p.def?.generic?.role === "placeholder");
      if (placeholder) status.push("placeholder");
      if (!dnp && !placeholder && !list.some(p => p.mpn || p.supplierPn)) status.push("missing-mpn");
      if (list.length > 1 && checkedKeys.some(k => {
        const first = upper(field(firstPart, k, settings));
        return list.some((p, i) => i > 0 && upper(field(p, k, settings)) !== first);
      })) status.push("unbalanced");
      if (list.some(p => p.duplicate || refCount.get(refKey(p)) > 1)) status.push("duplicate");
      if (differs.size && list.some(p => differs.has(refKey(p)))) status.push("mismatch");
      if (solutions) {
        const sol = list.map(p => solutionFor(p, settings)).filter(Boolean);
        if (!dnp && sol.some(x => Number.isFinite(x.stock) && x.stock < list.length * boards)) status.push("out-of-stock");
        for (const life of ["eol", "nrnd", "obsolete"]) if (sol.some(x => x.lifecycle === life)) status.push(life);
      }
      if (!dnp) {
        const lifeOf = d => globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(d) : String(d?.state || "").trim().toLowerCase();
        if (list.some(p => lifeOf(p.primaryDef || p.def) === "obsolete") && !status.includes("obsolete")) status.push("obsolete");
        else if (list.some(p => lifeOf(p.primaryDef || p.def) === "deprecated") && !status.includes("deprecated")) status.push("deprecated");
      }
      values.status = status.map(s => STATUS_TEXT[s]).join(", ");
      rows.push({parts: list, refs, first: refs[0] || "", values, status, dnp});
    }
    const sorts = sortList(settings.sort ?? {key: "designator", dir: 1}).map(s => ({...s, column: all.find(c => c.key === s.key)})).filter(s => s.column);
    const byRef = (a, b) => natural(a.first, b.first);
    rows.sort((a, b) => {
      for (const {column, dir} of sorts) {
        let r = 0;
        if (column.key === "line" || column.key === "designator") r = byRef(a, b);
        else {
          const x = a.values[column.key], y = b.values[column.key];
          if (column.numeric && typeof x === "number" && typeof y === "number") r = x - y;
          else r = (x === "" || x == null) - (y === "" || y == null) || natural(x, y); // blanks last
        }
        if (r) return r * dir;
      }
      return byRef(a, b);
    });
    rows.forEach((row, i) => { row.line = i + 1; row.values.line = i + 1; });
    return rows;
  }
  // Search box and per-column filters. "=text" matches exactly, "!text" excludes.
  const lowerText = value => String(value ?? "").toLowerCase();
  const columnText = (row, key) => lowerText(key === "designator" ? row.refs.join(" ") + " " + row.values.designator : row.values[key]);

  // Each dialog owns the index for its current grouped, sorted rows and visible columns.
  // Keep searches complete while warming. Only a finished index can narrow the candidates.
  function prepareSearch(rows, keys, scheduler = globalThis.WaffleKernelHost?.get?.("idle")) {
    const index = {records:new Map(), grams:new Map(), keys:new Set([...keys, "designator"]), ready:false};
    function* prepare() {
      for (const row of rows) {
        const fields = Object.create(null), text = row.refs.map(lowerText);
        for (const key of keys) {
          fields[key] = lowerText(row.values[key]);
          if (fields[key]) text.push(fields[key]);
        }
        // Column filters also match individual refs omitted by a compressed range.
        fields.designator = columnText(row, "designator");
        index.records.set(row, {fields, text});
        for (const value of new Set([...text, fields.designator])) {
          for (let start = 0; start < value.length - 2; start += 512) {
            const end = Math.min(start + 512, value.length - 2);
            for (let i = start; i < end; i++) {
              const gram = value.slice(i, i + 3);
              let lines = index.grams.get(gram);
              if (!lines) index.grams.set(gram, lines = []);
              if (lines.at(-1) !== row) lines.push(row);
            }
            yield;
          }
        }
        yield;
      }
      index.ready = true;
    }
    const work = prepare();
    let handle = null, nextTask = 0;
    function schedule() { handle = scheduler.idle(warm); }
    function warm(deadline) {
      handle = null;
      const until = performance.now() + 3;
      do { if (work.next().done) return; } while (deadline.timeRemaining() > 1 && performance.now() < until);
      // WebKit's idle pump can drain newly enqueued callbacks in the same task.
      // Let pending input run between slices on that host as well.
      if (scheduler.native === false) nextTask = setTimeout(schedule, 0);
      else schedule();
    }
    if (scheduler && rows.length) schedule();
    return {
      filter: (settings, matches) => filterRows(rows, settings, keys, matches, index),
      cancel() { clearTimeout(nextTask); if (handle !== null) scheduler.cancel(handle); handle = null; work.return(); }
    };
  }
  const queryKey = (documentId,instanceId,id) => JSON.stringify([documentId,instanceId ?? "",id]);
  function queryScopes(collected) {
    const scopes = new Map();
    for (const part of [...collected.parts,...collected.dnp]) for (const member of part.instances || [part]) {
      const {docId:documentId,instanceId} = member;
      const key = queryKey(documentId,instanceId,"");
      let scope = scopes.get(key);
      if (!scope) scopes.set(key, scope = {documentId,instanceId,bomDnp:new Set()});
      // The collected row already accounts for linked gates, fallback fields and the selected variant.
      if (part.dnp) scope.bomDnp.add(member.id);
    }
    return [...scopes.values()];
  }
  function localQueryMatches(snapshot, source, strict = false) {
    if (!source?.trim()) return null;
    const project = querySources.get(snapshot)?.project;
    const qf = globalThis.WaffleQueryFilter?.compile(source, project, null, {domain:"parts", strict});
    if (strict && qf?.mode !== "query") throw Error("Invalid BOM query: " + (qf?.error || source));
    if (!qf || (qf.mode !== "query" && qf.mode !== "error")) return null;
    const ids = new Set();
    for (const part of [...(snapshot?.parts || []), ...(snapshot?.dnp || [])]) {
      for (const member of part.instances || [part]) {
        if (qf.matchesPart(member) || (part.ref && qf.matchesPart(part.ref))) {
          ids.add(queryKey(member.docId, member.instanceId, member.id));
        }
      }
    }
    return ids;
  }
  // Synchronous reports use the same applied project, occurrence and population
  // as the indexed editor query. Never turn a failed query into an empty text search.
  function reportMatches(collected, raw) {
    const source = String(raw || "").trim();
    if (!source) return null;
    if (!globalThis.WaffleQueryFilter && typeof require === "function") require("../query/query-filter.js");
    const filter = globalThis.WaffleQueryFilter, D = globalThis.WaffleDesignQuery;
    if (!filter) throw Error("The BOM query filter is unavailable.");
    if (!filter.looksLikeQuery(source)) return null;
    const query = globalThis.WaffleQuery, exchange = globalThis.WaffleQueryExchange;
    if (!query || !D || !exchange) throw Error("The design query engine is unavailable for this BOM view.");
    const expression = filter.stripExplicitPrefix(source);
    if (!exchange.nativeInput(expression)) return localQueryMatches(collected, source, true);
    const snapshot = querySources.get(collected);
    if (!snapshot) throw Error("The bill of materials source is unavailable.");
    const {project} = snapshot, matches = new Set();
    const scopes = snapshot.scopes ??= queryScopes(collected);
    if (!scopes.length) scopes.push({documentId:collected.source === "pcb" ? collected.board?.id : collected.sheets[0]?.id});
    for (const scope of scopes) {
      const doc = project.documents.find(d => d.id === scope.documentId);
      const match = query.matcher(expression, D.context(project, doc, {...scope, defs:snapshot.defs}));
      for (const item of doc?.items || []) if (item.kind === "part" && match(item))
        matches.add(queryKey(doc.id, scope.instanceId, item.id));
      if (match.missing()) throw Error("A measurement required by the BOM query is unavailable.");
    }
    return matches;
  }
  async function queryMatches(service, collected, source, options) {
    const snapshot = querySources.get(collected);
    if (!snapshot) throw Error("The bill of materials source is unavailable.");
    const matches = new Set();
    snapshot.scopes ??= queryScopes(collected);
    for (const scope of snapshot.scopes) {
      const result = await service.selection(source,{...options,project:snapshot.project,...scope});
      if (!result.complete) throw Error(result.diagnostic?.message || "The design query could not finish.");
      for (const row of result.rows) matches.add(queryKey(row.documentId,row.instanceId,row.id));
    }
    return matches;
  }
  function filterRows(rows, settings = {}, keys, matches, index) {
    const q = matches ? "" : lowerText(settings.query || "").trim();
    const filters = [];
    for (const [key, raw] of Object.entries(settings.filters || {})) {
      const term = lowerText(raw).trim();
      if (!term) continue;
      const op = term[0] === "!" || term[0] === "=" ? term[0] : "";
      filters.push({key, op, needle:term.slice(op.length)});
    }
    if (!q && !filters.length && !matches) return rows;
    let candidates = rows;
    if (index?.ready) {
      // Posting lists preserve line order. A match must contain every trigram
      // in a positive term. Check the actual fields below, including for short terms.
      const terms = [q, ...filters.filter(f => f.op !== "!" && index.keys.has(f.key)).map(f => f.needle)];
      for (const term of terms) for (let i = 0; i < term.length - 2; i++) {
        const lines = index.grams.get(term.slice(i, i + 3));
        if (!lines) return [];
        if (lines.length < candidates.length) candidates = lines;
      }
    }
    return candidates.filter(row => {
      const record = index?.records.get(row);
      for (const {key, op, needle} of filters) {
        const value = record?.fields[key] ?? columnText(row, key);
        if (op === "!") { if (needle ? value.includes(needle) : !value) return false; }
        else if (op === "=" ? value !== needle : !value.includes(needle)) return false;
      }
      if (matches && !row.parts.some(part => (part.instances || [part]).some(member =>
        matches.has(queryKey(member.docId,member.instanceId,member.id))))) return false;
      if (!q) return true;
      if (record) return record.text.some(value => value.includes(q));
      if (row.refs.some(r => r.toLowerCase().includes(q))) return true;
      return (keys || Object.keys(row.values)).some(k => lowerText(row.values[k]).includes(q));
    });
  }

  // Optimiser hints (WaffleBOMOptimiser.hints) per grid line: a line shows every hint about any of
  // its parts, so a merge marks each line it involves however the grid is grouped. Map row -> hints.
  function rowHints(rows, hints) {
    const out = new Map();
    if (!hints?.byPart?.size) return out;
    for (const row of rows) {
      let seen = null;
      for (const p of row.parts) {
        const hs = hints.byPart.get(p.id);
        if (hs) { if (!seen) seen = new Set(hs); else for (const h of hs) seen.add(h); }
      }
      if (seen) out.set(row, [...seen]);
    }
    return out;
  }

  // ------------------------------------------------------------------ views
  // Named views live in the project (project.bomViews) so exports and
  // automation reproduce what the editor shows.
  const strs = (v, n = 200) => Array.isArray(v) ? [...new Set(v.filter(x => typeof x === "string" && x.length <= 300))].slice(0, n) : null;
  function normaliseView(v) {
    if (!v || typeof v !== "object") throw Error("A BOM view must be an object.");
    const name = clean(v.name).slice(0, 80);
    if (!name) throw Error("Give the view a name.");
    const out = {name};
    const columns = strs(v.columns); if (columns?.length) out.columns = columns;
    const order = strs(v.order, 400); if (order?.length) out.order = order;
    const groupBy = strs(v.groupBy, 16); if (groupBy) out.groupBy = groupBy;
    const sort = sortList(v.sort).slice(0, 4); if (sort.length) out.sort = sort;
    if (v.widths && typeof v.widths === "object") {
      out.widths = {};
      for (const [k, w] of Object.entries(v.widths)) if (k.length <= 300 && Number.isFinite(w)) out.widths[k] = Math.max(32, Math.min(1200, Math.round(w)));
    }
    if (Number.isInteger(v.pinned) && v.pinned >= 0) out.pinned = Math.min(v.pinned, 8);
    if (v.filters && typeof v.filters === "object") {
      out.filters = {};
      for (const [k, f] of Object.entries(v.filters)) if (k.length <= 300 && typeof f === "string" && f.trim()) out.filters[k] = f.slice(0, 200);
    }
    if (typeof v.query === "string" && v.query.trim()) out.query = v.query.slice(0, 200);
    if (typeof v.showDnp === "boolean") out.showDnp = v.showDnp;
    if (v.source === "pcb" || v.source === "schematic") out.source = v.source;
    if (typeof v.variant === "string" && v.variant.length <= 300) out.variant = v.variant; // variant id; "" is the base design
    // Forward compatibility: a source and fields a newer Waffle wrote are kept as they are (an unknown
    // source reads as the default here).
    if (typeof v.source === "string" && !out.source && /^[a-z][\w-]{0,31}$/.test(v.source)) out.source = v.source;
    for (const k of Object.keys(v)) if (!VIEW_KEYS.includes(k) && k !== "__proto__") out[k] = JSON.parse(JSON.stringify(v[k] ?? null));
    return out;
  }
  const VIEW_KEYS = ["name", "columns", "order", "groupBy", "sort", "widths", "pinned", "filters", "query", "showDnp", "source", "variant"];
  const views = project => Array.isArray(project?.bomViews) ? project.bomViews.filter(v => v && typeof v === "object" && typeof v.name === "string") : [];
  const findView = (project, name) => views(project).find(v => sameText(v.name, name)) || null;
  function saveView(project, view) {
    const v = normaliseView(view);
    if (!Array.isArray(project.bomViews)) project.bomViews = [];
    const i = project.bomViews.findIndex(x => sameText(x?.name, v.name));
    // Saving over a stored view keeps the fields this build doesn't know (written by a newer Waffle).
    const old = i >= 0 && project.bomViews[i] && typeof project.bomViews[i] === "object" ? project.bomViews[i] : null;
    if (old) for (const k of Object.keys(old)) if (!VIEW_KEYS.includes(k) && !(k in v) && k !== "__proto__") v[k] = old[k];
    if (old && typeof old.source === "string" && !["pcb", "schematic"].includes(old.source) && view.source == null) v.source = old.source;
    if (i >= 0) project.bomViews[i] = v; else project.bomViews.push(v);
    return v;
  }
  function deleteView(project, name) {
    const before = views(project).length;
    if (Array.isArray(project.bomViews)) project.bomViews = project.bomViews.filter(v => !sameText(v?.name, name));
    if (Array.isArray(project.bomViews) && !project.bomViews.length) delete project.bomViews;
    return before !== views(project).length;
  }
  // The variant the grid shows: the one with this ID, "" for the base design, or the active one when none is chosen.
  // lost: says which variant is gone. An output refuses a removed ID. The grid shows the active selection and says so.
  function viewVariant(project, id) {
    if (id === "") return {id, lost: ""};
    const V = globalThis.Waffle.variants, pinned = V.find(project, {id});
    return {id: (pinned || V.current(project))?.id ?? "", lost: id != null ? pinned ? "" : "The variant chosen here no longer exists." : V.lost(project) ? "The active assembly variant no longer exists." : ""};
  }
  // Settings for a report: the named view (settings.view), then explicit settings.
  // Views pin variant IDs only ("" is the base design). A pin to a removed variant refuses, as an output's pin does.
  function viewSettings(project, settings = {}) {
    const name = settings.view;
    if (name == null || name === "") return settings;
    const v = typeof name === "object" ? normaliseView(name) : findView(project, name);
    if (!v) throw Error("There is no BOM view called " + name + ". Views: " + (views(project).map(x => x.name).join(", ") || "none") + ".");
    const out = {...v};
    if (typeof v.variant === "string") out.variant = v.variant && {id: v.variant};
    for (const [k, x] of Object.entries(settings)) if (x !== undefined && k !== "view") out[k] = x;
    return out;
  }

  // Loads what report(project, settings) needs beyond this module: the query filter, for a view with a query.
  // Returns undefined when the report can run at once.
  function prepare(project, settings = {}) {
    if (globalThis.WaffleQueryFilter || !viewSettings(project, settings).query) return undefined;
    return globalThis.WaffleLazy?.need?.("WaffleQueryFilter");
  }

  // ---------------------------------------------------------------- editing
  const editableKey = key => key.startsWith("p:") || builtins.some(c => c.key === key && c.editable);
  const own = (o, k) => o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
  function paramSpelling(item, def, key) {
    const test = key.startsWith("p:") ? k => paramKey(k) === key.slice(2) : key === "description" ? k => paramKey(k) === "DESCRIPTION" : k => FIELD_KEYS[key].test(paramKey(k));
    for (const src of [item?.parameters, def?.parameters]) if (src && typeof src === "object") for (const k of Object.keys(src)) if (test(k)) return k;
    return null;
  }
  const dnpValue = value => value !== "" && !falsy(value) && !/^fitted$/i.test(value);
  const SOURCING_KEYS = new Set(["mpn", "manufacturer", "supplier", "supplierPn"]);
  const normMpnKey = v => clean(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const choicePairKey = (mpn, manufacturer) => normMpnKey(mpn) + "|" + clean(manufacturer || "").toUpperCase();
  function primaryChoiceIndex(raw) {
    if (!Array.isArray(raw) || !raw.length) return -1;
    const tagged = raw.map((e, i) => {
      const r = e?.rank == null ? i + 1 : Number(e.rank);
      const rank = Number.isFinite(r) ? r : i + 1;
      const status = e?.status == null || e.status === "" ? (rank === 1 ? "preferred" : "alternate") : String(e.status).trim().toLowerCase();
      return {i, rank, status};
    });
    tagged.sort((a, b) => (a.rank - b.rank) || (a.i - b.i));
    const hit = tagged.find(x => x.status !== "do-not-use");
    return hit ? hit.i : -1;
  }
  function setChoiceFields(entry, edits) {
    const copy = {...entry};
    let changed = false;
    for (const k of SOURCING_KEYS) {
      if (!own(edits, k)) continue;
      const before = own(copy, k) ? copy[k] : undefined;
      const after = edits[k] || undefined;
      if (before === after) continue;
      changed = true;
      if (after === undefined) delete copy[k];
      else copy[k] = after;
    }
    return {copy, changed};
  }
  function applyPartChoicesBatch(raw, edits) {
    if (!Array.isArray(raw) || !raw.length) return {changed: false, next: raw};
    const idx = primaryChoiceIndex(raw);
    if (idx >= 0) {
      if (own(edits, "mpn") && !edits.mpn) {
        const rest = raw.filter((_, i) => i !== idx).map((c, i) => ({...c, rank: i + 1}));
        return {changed: true, next: rest.length ? rest : undefined};
      }
      if (own(edits, "mpn") || own(edits, "manufacturer")) {
        const nextMpn = own(edits, "mpn") ? edits.mpn : raw[idx].mpn;
        const nextMfr = own(edits, "manufacturer") ? edits.manufacturer : (raw[idx].manufacturer || "");
        const targetKey = choicePairKey(nextMpn, nextMfr);
        const dup = raw.findIndex((c, i) => i !== idx && choicePairKey(c.mpn, c.manufacturer) === targetKey);
        if (dup >= 0) {
          const base = {...raw[dup], status: raw[dup].status === "do-not-use" ? "preferred" : raw[dup].status};
          const {copy: promoted} = setChoiceFields(base, edits);
          const next = [promoted, ...raw.filter((_, i) => i !== dup).map(c => ({...c}))].map((c, i) => ({...c, rank: i + 1}));
          return {changed: true, next};
        }
      }
      const {copy, changed} = setChoiceFields(raw[idx], edits);
      if (!changed) return {changed: false, next: raw};
      return {changed: true, next: raw.map((c, i) => i === idx ? copy : {...c})};
    }
    // All stored choices are do-not-use: editing MPN to a non-empty value promotes a matching entry or prepends a new preferred choice.
    if (own(edits, "mpn") && edits.mpn) {
      const hasMfr = own(edits, "manufacturer");
      const exactKey = choicePairKey(edits.mpn, hasMfr ? edits.manufacturer : "");
      let match = raw.findIndex(c => choicePairKey(c.mpn, c.manufacturer) === exactKey);
      if (match < 0 && !hasMfr) {
        const nk = normMpnKey(edits.mpn);
        match = raw.findIndex(c => normMpnKey(c.mpn) === nk);
      }
      let next;
      if (match >= 0) {
        const {copy: promoted} = setChoiceFields({...raw[match], status: "preferred"}, edits);
        next = [promoted, ...raw.filter((_, i) => i !== match).map(c => ({...c}))].map((c, i) => ({...c, rank: i + 1}));
      } else {
        const {copy: fresh} = setChoiceFields({id: "pc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8), mpn: edits.mpn, rank: 1, status: "preferred"}, edits);
        next = [fresh, ...raw.map(c => ({...c}))].map((c, i) => ({...c, rank: i + 1}));
      }
      return {changed: true, next};
    }
    return {changed: false, next: raw};
  }
  function planPartChoicesEdit(target, key, value, out) {
    const raw = target?.item?.partChoices;
    if (!Array.isArray(raw) || !raw.length || !SOURCING_KEYS.has(key)) return;
    if (!applyPartChoicesBatch(raw, {[key]: value}).changed) return;
    out.push({doc: target.docId, id: target.item.id, ref: target.ref, path: ["partChoices", "primary", key], before: raw, after: value});
  }
  // Changes that set column `key` to `text` on every part (and its board copy).
  function planEdit(parts, key, text) {
    if (!editableKey(key)) throw Error("This column can't be edited.");
    const value = clean(text), out = [], edited = new Set();
    const set = (target, path, after) => {
      const [k, sub] = path;
      const has = sub == null ? own(target.item, k) : own(target.item.parameters, sub);
      const before = has ? (sub == null ? target.item[k] : target.item.parameters[sub]) : undefined;
      if (before === after || (before === undefined && after === "" && sub != null)) return;
      out.push({doc: target.docId, id: target.item.id, ref: target.ref, path, before, after});
    };
    for (const e of parts) {
      const targets = [e, ...(e.mate ? [e.mate] : [])];
      if (key === "comment") { for (const t of targets) if (clean(t.item.value) !== value) set(t, ["value"], value); continue; }
      if (key === "dnp") {
        for (const t of targets) {
          if (edited.has(t.id)) continue;
          for (const gate of t.gates || [t]) {
            edited.add(gate.id);
            set(gate, ["dnp"], dnpValue(value));
          }
        }
        continue;
      }
      const label = key.startsWith("p:") ? titleCase(key.slice(2)) : FIELD_LABEL[key];
      const spelling = paramSpelling(e.item, e.def, key) || label;
      set(e, ["parameters", spelling], value);
      planPartChoicesEdit(e, key, value, out);
      if (e.mate) {
        const m = paramSpelling(e.mate.item, null, key);
        if (m) set(e.mate, ["parameters", m], value);
        planPartChoicesEdit(e.mate, key, value, out);
      }
    }
    return out;
  }
  // Apply planned changes; refuses everything if any part changed meanwhile.
  // What a list of [item, change] pairs changed, as the undo journal's hints: the parts, by document.
  function partsTouched(project, plan, touched) {
    if (!touched) return;
    const by = new Map();
    for (const [item, c] of plan) { if (!by.has(c.doc)) by.set(c.doc, new Set()); by.get(c.doc).add(item); }
    for (const d of project.documents) if (by.has(d.id)) touched.push({doc: d, items: [...by.get(d.id)]});
  }
  // touched (optional): a list that receives what the call changed (partsTouched).
  function applyChanges(project, changes, touched) {
    const items = new Map(), docs = new Set(changes.map(c => c.doc));
    for (const d of project.documents) if (docs.has(d.id)) for (const i of d.items) items.set(d.id + "\u0001" + i.id, i);
    const plan = changes.map(c => {
      const item = items.get(c.doc + "\u0001" + c.id);
      if (!item) throw Error(c.ref + " is no longer in the design.");
      const [k, sub, field] = c.path;
      let cur;
      if (k === "partChoices" && sub === "primary" && field != null) {
        cur = own(item, "partChoices") ? item.partChoices : undefined;
      } else if (k === "partChoices" && field != null) {
        cur = Array.isArray(item.partChoices) && sub >= 0 && sub < item.partChoices.length && own(item.partChoices[sub], field) ? item.partChoices[sub][field] : undefined;
      } else {
        cur = sub == null ? (own(item, k) ? item[k] : undefined) : (own(item.parameters, sub) ? item.parameters[sub] : undefined);
      }
      if (cur !== c.before) throw Error(c.ref + " changed. Reopen the bill of materials.");
      return [item, c];
    });
    const pcBatches = new Map();
    for (const [item, c] of plan) {
      const [k, sub, field] = c.path;
      if (k === "partChoices" && sub === "primary" && field != null) {
        let edits = pcBatches.get(item);
        if (!edits) pcBatches.set(item, edits = {});
        edits[field] = c.after;
      } else if (k === "partChoices" && field != null) {
        if (!Array.isArray(item.partChoices) || sub < 0 || sub >= item.partChoices.length) continue;
        item.partChoices = item.partChoices.map((x, i) => {
          if (i !== sub) return x;
          const copy = {...x};
          if (c.after === "" || c.after === undefined) delete copy[field];
          else copy[field] = c.after;
          return copy;
        });
      } else if (sub == null) {
        if (c.after === undefined) delete item[k];
        else item[k] = Array.isArray(c.after) ? c.after.map(x => (x && typeof x === "object" ? {...x} : x)) : c.after;
      } else {
        if (!item.parameters || typeof item.parameters !== "object") item.parameters = {};
        item.parameters[sub] = c.after;
      }
    }
    for (const [item, edits] of pcBatches) {
      const res = applyPartChoicesBatch(item.partChoices, edits);
      if (!res.changed) continue;
      if (res.next === undefined) delete item.partChoices;
      else item.partChoices = res.next;
    }
    partsTouched(project, plan, touched);
    return plan.length;
  }
  // Tab-separated text for the clipboard (Excel-compatible quoting).
  function tsv(matrix) {
    return matrix.map(row => row.map(v => {
      let s = String(v ?? "");
      // Pasting into a spreadsheet must never create a formula.
      if (/^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s)) s = "'" + s;
      return /[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    }).join("\t")).join("\n");
  }

  // ------------------------------------------------------------------ report
  const pad2 = n => String(n).padStart(2, "0");
  const isoDate = d => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  function prepareReport(project, settings = {}, collected, matches) {
    settings = viewSettings(project, settings);
    collected = collected || collect(project, settings);
    const all = columns(collected), byKey = new Map(all.map(c => [c.key, c]));
    const visible = (settings.columns ?? defaultColumns).map(k => byKey.get(k)).filter(Boolean);
    if (matches === undefined) matches = reportMatches(collected, settings.query);
    const rows = filterRows(build(collected, settings, all), settings, visible.map(c => c.key), matches);
    const now = settings.now ? new Date(settings.now) : new Date();
    const source = collected.source === "pcb" ? "Board · " + (collected.board?.name || "") :
      "Schematic · " + collected.sheets.length + " sheet" + (collected.sheets.length === 1 ? "" : "s");
    const report = {
      title: "Bill of materials", project: clean(project.name) || "Untitled", source, view: typeof settings.view === "string" ? settings.view : settings.name,
      ...(collected.variant ? {variant: collected.variant.name} : {}),
      date: settings.date || isoDate(now), created: settings.created || now.toISOString().replace(/\.\d+Z$/, "Z"),
      totalParts: collected.parts.length, lineCount: rows.length, excluded: collected.excluded.length,
      titleBlock: settings.titleBlock !== false,
      columns: visible.map(c => ({key: c.key, label: c.header || c.label, numeric: c.numeric})),
      rows: rows.map(r => visible.map(c => r.values[c.key] ?? ""))
    };
    return {report, rows};
  }
  function report(project, settings, collected, matches) {
    return prepareReport(project, settings, collected, matches).report;
  }
  function meta(r) {
    return [["Project", r.project], ["Source", r.source], ...(r.variant ? [["Variant", r.variant]] : []), ["Date", r.date], ["Total parts", r.totalParts], ["Excluded", r.excluded]];
  }

  // --------------------------------------------------------------------- CSV
  function csvCell(value, guard = true) {
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
    let s = String(value ?? "");
    // Keep spreadsheet applications from evaluating text as a formula.
    if (guard && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s)) s = "'" + s;
    return /[",\r\n]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function csv(r, options = {}) {
    const lines = [];
    const line = cells => lines.push(cells.map(c => csvCell(c, options.guard !== false)).join(","));
    if (r.titleBlock) { line([r.title]); for (const m of meta(r)) line(m); line([]); }
    line(r.columns.map(c => c.label));
    for (const row of r.rows) line(row);
    return (options.bom === false ? "" : "﻿") + lines.join("\r\n") + "\r\n";
  }

  // -------------------------------------------------------------------- XLSX
  function xml(s) {
    return String(s ?? "")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
      .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g, "$1")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function colName(n) { let s = ""; for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; }
  const SHEET = "Bill of materials";
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  function xlsxFiles(r) {
    // Styles: 0 normal, 1 header (bold, rule below), 2 title, 3 bold label.
    const rows = [], width = r.columns.map(c => Math.max(6, c.label.length));
    let y = 0, measure = false;
    function cell(x, value, style) {
      const ref = colName(x) + y, s = style ? ' s="' + style + '"' : "";
      if (typeof value === "number" && Number.isFinite(value)) return '<c r="' + ref + '"' + s + "><v>" + value + "</v></c>";
      const text = String(value ?? "").slice(0, 32767);
      if (!text && !style) return "";
      if (measure && x < width.length) width[x] = Math.max(width[x], Math.min(60, text.length));
      return '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + xml(text) + "</t></is></c>";
    }
    const row = (cells, style, labelStyle) => { y++; rows.push('<row r="' + y + '">' + cells.map((v, x) => cell(x, v, x === 0 && labelStyle ? labelStyle : style)).join("") + "</row>"); };
    if (r.titleBlock) {
      row([r.title], 2);
      for (const m of meta(r)) { row(m, 0, 3); if (width.length) width[0] = Math.max(width[0], m[0].length); }
      y++;
    }
    measure = true;
    row(r.columns.map(c => c.label), 1);
    const headerRow = y;
    for (const values of r.rows) row(values, 0);
    const last = colName(Math.max(0, r.columns.length - 1)), lastRow = Math.max(y, headerRow);
    const range = "$A$" + headerRow + ":$" + last + "$" + lastRow;
    const quoted = "'" + SHEET.replace(/'/g, "''") + "'";
    const sheet = head + '<worksheet xmlns="' + NS + '" xmlns:r="' + REL + '">' +
      '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
      '<dimension ref="A1:' + last + lastRow + '"/>' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="' + headerRow + '" topLeftCell="A' + (headerRow + 1) + '" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15"/>' +
      (r.columns.length ? "<cols>" + width.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (w + 2) + '" customWidth="1"/>').join("") + "</cols>" : "") +
      "<sheetData>" + rows.join("") + "</sheetData>" +
      (r.columns.length ? '<autoFilter ref="A' + headerRow + ":" + last + lastRow + '"/>' : "") +
      '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
      '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
      "</worksheet>";
    const workbook = head + '<workbook xmlns="' + NS + '" xmlns:r="' + REL + '">' +
      '<bookViews><workbookView/></bookViews><sheets><sheet name="' + xml(SHEET) + '" sheetId="1" r:id="rId1"/></sheets>' +
      (r.columns.length ? "<definedNames>" +
        '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">' + xml(quoted + "!" + range) + "</definedName>" +
        '<definedName name="_xlnm.Print_Titles" localSheetId="0">' + xml(quoted + "!$" + headerRow + ":$" + headerRow) + "</definedName>" +
        "</definedNames>" : "") + "</workbook>";
    const font = (extra, size) => "<font>" + extra + '<sz val="' + size + '"/><name val="Calibri"/><family val="2"/></font>';
    const styles = head + '<styleSheet xmlns="' + NS + '">' +
      '<fonts count="3">' + font("", 11) + font("<b/>", 11) + font("<b/>", 14) + "</fonts>" +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border><left/><right/><top/><bottom style="thin"><color auto="1"/></bottom><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1"/>' +
      '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
    const core = head + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
      'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      "<dc:title>" + xml(r.project + " · " + r.title) + "</dc:title><dc:creator>Waffle</dc:creator>" +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + xml(r.created) + "</dcterms:created></cp:coreProperties>";
    const types = head + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>';
    const rels = head + '<Relationships xmlns="' + PKG + '">' +
      '<Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="xl/workbook.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';
    const bookRels = head + '<Relationships xmlns="' + PKG + '">' +
      '<Relationship Id="rId1" Type="' + REL + '/worksheet" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="rId2" Type="' + REL + '/styles" Target="styles.xml"/></Relationships>';
    return [
      {name: "[Content_Types].xml", data: types}, {name: "_rels/.rels", data: rels},
      {name: "docProps/core.xml", data: core}, {name: "xl/workbook.xml", data: workbook},
      {name: "xl/_rels/workbook.xml.rels", data: bookRels}, {name: "xl/styles.xml", data: styles},
      {name: "xl/worksheets/sheet1.xml", data: sheet}
    ];
  }
  function xlsx(r) {
    if (!globalThis.WaffleZip?.create) throw Error("Excel export is unavailable in this build.");
    const date = new Date(r.created);
    return WaffleZip.create(xlsxFiles(r), Number.isFinite(date.getTime()) ? {date} : {});
  }

  // -------------------------------------------------------------------- HTML
  function html(r) {
    const e = s => xml(s);
    const cls = c => c.numeric ? ' class="num"' : "";
    return "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>" + e(r.project + " · " + r.title) + "</title>\n" +
      "<style>:root{color-scheme:light}body{font:12px/1.4 -apple-system,system-ui,\"Segoe UI\",sans-serif;color:#1d2321;margin:24px}" +
      "h1{font-size:18px;margin:0 0 6px}dl{display:grid;grid-template-columns:max-content auto;gap:2px 14px;margin:0 0 16px;color:#4b5552}" +
      "dt{font-weight:600}dd{margin:0}table{border-collapse:collapse;width:100%}th,td{border:1px solid #c8cfcc;padding:3px 6px;text-align:left;vertical-align:top}" +
      "th{background:#eceff0;font-weight:600}tbody tr:nth-child(even){background:#f7f8f8}.num{text-align:right;font-variant-numeric:tabular-nums}" +
      "@page{size:landscape;margin:12mm}@media print{body{margin:0}thead{display:table-header-group}tr{break-inside:avoid}}</style></head><body>\n" +
      "<h1>" + e(r.title) + "</h1>\n" +
      (r.titleBlock ? "<dl>" + meta(r).map(([k, v]) => "<dt>" + e(k) + "</dt><dd>" + e(v) + "</dd>").join("") + "</dl>\n" : "") +
      "<table><thead><tr>" + r.columns.map(c => "<th" + cls(c) + ">" + e(c.label) + "</th>").join("") + "</tr></thead>\n<tbody>\n" +
      r.rows.map(row => "<tr>" + row.map((v, i) => "<td" + cls(r.columns[i]) + ">" + e(v) + "</td>").join("") + "</tr>").join("\n") +
      "\n</tbody></table>\n</body></html>\n";
  }

  // The report for printing (print-report.js): title, project · variant · date, the title block, one table.
  function printable(r, base = r.project) {
    return {title: r.title, name: fileName(base, "pdf"),
      subtitle: [r.project, r.variant ? "Variant " + r.variant : "", r.view ? "View " + r.view : "", r.date].filter(Boolean).join(" · "),
      meta: r.titleBlock ? meta(r).filter(([k]) => k !== "Project" && k !== "Date" && k !== "Variant") : [],
      sections: [{columns: r.columns.map(c => ({label: c.label, numeric: !!c.numeric})), rows: r.rows, empty: "No lines."}]};
  }
  function fileName(project, ext) {
    return (clean(project).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || "Project") + "-BOM." + ext;
  }

  // Headless entry points for the optimiser (app/bom-optimiser.js), kept here so
  // automation needs only WaffleBOM. Both are DOM-free.
  function optimiser() {
    if (!globalThis.WaffleBOMOptimiser) throw Error("The BOM optimiser is unavailable in this build.");
    return WaffleBOMOptimiser;
  }
  const optimise = (project, options = {}) => optimiser().analyse(project, options);
  const applyOptimisation = (project, analysis, ids) => optimiser().apply(project, analysis, ids);

  WaffleKernelHost.when("model", W => W.registerValidator("bom", {
    project(p, {normalize}) { if (normalize && p.bomViews != null) p.bomViews.forEach(v => normaliseView(v)); }
  }), "validator:bom");
  // The dialog (bom-ui.js) also uses localQueryMatches, viewVariant, gridDefaults, sortList, dnpValue and previousMismatchOrder.
  return {collect, combine, isDnp, optimise, applyOptimisation, columns, build, filterRows, prepareSearch, queryMatches, localQueryMatches, rowHints, prepare, prepareReport, report, views, findView, saveView, deleteView, normaliseView, viewSettings,
    viewVariant, gridDefaults, sortList, editable: editableKey, planEdit, applyChanges, dnpValue, tsv, field, statusText: STATUS_TEXT, compress, naturalCompare, csv, csvCell, xml, xlsxFiles, xlsx, html, printable, fileName,
    previousMismatchOrder, defaults: {columns: defaultColumns, groupBy: defaultGroups}};
})();
