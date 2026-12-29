"use strict";
if (!globalThis.WaffleJobs && typeof require === "function") require("../../kernel/jobs/jobs.js");
// The work of the Assembly tab as background jobs (WaffleJobs). One worker holds the boards of a product (children, the
// Map of assembly.js) for as long as the tab is open, and each work is the function that MCP calls directly, so the
// editor and an agent give the same answer. The page holds no design of a child, only what a work returns.
//
//   on the page     given(project) -> the rows of a product, and the parts drawn in it, as `product` of a work.
//                   assembly-source.js has the session that asks for the works
//   in the worker   take(part), needs(work) -> module lists, compute(work, input, tell)
//
// Every input has load, a text that names one read of the children: assembly.begin starts it, assembly.child and
// assembly.missing fill it. A work for another load fails with code "not-loaded": the worker was lost, or a job was
// cancelled. The page then reads the children again, once (assembly-source.js).
// What a work refuses comes back as an answer and is thrown on the page: a worker that throws is not kept, and the
// children would go with it. WORKS below has the inputs and answers.
globalThis.WaffleAssemblyJobs = (() => {
  const G = globalThis, J = G.WaffleJobs;
  const fail = (message, code) => { throw Object.assign(Error(message), code && {code}); };

  // ------------------------------------------------------------------ in the worker
  let load = null, children = new Map(), enclosureDocs = new Map();
  const S = () => G.WaffleAssembly, brief = v => v && {id: v.id, name: v.name};
  // Loaded by the worker for the works that need them (needs), and never on the page.
  const fit = () => G.WaffleAssemblyFit ?? fail("The assembly's worker has no placement module."), step = () => G.WaffleAssemblyStep ?? fail("The assembly's worker has no STEP module."), builds = () => G.WaffleAssemblyBuild ?? fail("The assembly's worker has no release module."), release = () => G.WaffleAssemblyRelease ?? fail("The assembly's worker has no release module.");
  const childOf = key => { const child = children.get(key); return child?.owner ? child : fail(child?.text || "This board has not been read."); };
  const tree = () => G.WaffleAssemblyTree, design = ({key, revision}) => S().designAt(children, childOf(key), revision);
  const asBytes = value => {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (typeof value === "string") return G.WaffleBase64.decode(value);
    return fail("Expected binary bytes.");
  };
  function decodeImports(items, notes) {
    const I = G.WaffleImportSidecars;
    if (!items?.length || !I) return undefined;
    const bindings = [], unreadable = [];
    for (const item of items) {
      if (!item.bytes) { notes.push("The import record " + item.path + " could not be read."); continue; }
      const raw = asBytes(item.bytes);
      try { bindings.push(I.parse(raw, {kind: "importIndex", id: item.id, path: item.path})); }
      catch (error) { /* silent: probe. Recorded as unreadable note below. */
        const lost = I.unreadable(raw, item, error);
        unreadable.push(lost);
        notes.push(I.unreadableNote(lost).text);
      }
    }
    const groups = [...bindings.map(I.restore).map(I.exportProvenance), ...unreadable.map(I.unreadableGroup)];
    notes.push(...I.exportNotes(groups, null));
    return I.manufacturingProvenance(groups);
  }
  // A child as one read of its folder gave it -> {owner, saved?, compared?, uncompared?, provenance?, notes?} (assembly-tree.js).
  // One that is decoded already (owner present) stays as it is.
  function decode(read) {
    if (read.owner) return read;
    if (!read.manifestBytes) fail("Missing child manifest bytes.");
    const M = G.WaffleFormat2Model, Store = G.WaffleRevisionStore;
    const manifestBytes = asBytes(read.manifestBytes), manifestPath = read.manifestPath || "project.waffle";
    const root = M.parse(manifestBytes, {kind: "project"}), mf = M.manifest(root);
    const revisionStore = {}, failedPacks = new Map();
    for (const pack of read.packs || []) {
      const ref = mf.revisionPacks.find(p => p.sha256 === pack.sha256);
      if (!ref) continue;
      try {
        if (!pack.bytes) throw Error(pack.reason || "missing");
        Object.assign(revisionStore, M.revisionPackChunks(asBytes(pack.bytes), ref));
      } catch { /* silent: probe. checkSnapshots marks affected revisions unavailable. */
        failedPacks.set(pack.sha256, typeof pack.reason === "string" ? pack.reason : pack.bytes ? "damaged" : "missing");
      }
    }
    let savedProject = null, uncompared = read.uncompared || null;
    if (read.files) {
      const map = new Map([[manifestPath, manifestBytes]]);
      for (const file of read.files) if (file?.bytes) map.set(file.path, asBytes(file.bytes));
      try {
        savedProject = M.projectOfFiles(map, manifestPath);
        if (mf.releases?.length) savedProject.releaseDescriptors = M.releaseDescriptors(mf.releases);
      } catch (error) {
        if (read.working) throw error;
        uncompared = "Its saved design cannot be read. " + error.message;
      }
    }
    const owner = read.working ? savedProject : {...mf.project};
    if (!read.working && mf.releases?.length) owner.releaseDescriptors = M.releaseDescriptors(mf.releases);
    owner.revisionStore = revisionStore;
    const missingAssets = read.missingAssets?.length ? new Set(read.missingAssets) : undefined;
    Store.checkSnapshots(owner, owner.revisionStore, {packsOf: mf.revisionPacksOf, failed: failedPacks, missingAssets});
    const notes = [...(read.notes || [])];
    const provenance = decodeImports(read.imports, notes);
    if (savedProject && G.WaffleLayers?.unknownNotes) notes.push(...G.WaffleLayers.unknownNotes(savedProject));
    return {
      owner,
      ...(read.path !== undefined && {path: read.path}),
      ...(read.working && {working: true}),
      ...(read.compared && {compared: true, ...(uncompared ? {uncompared} : savedProject ? {saved: savedProject} : {})}),
      ...(provenance && {provenance}),
      ...(notes.length && {notes})
    };
  }
  /** What STEP models and enclosures the children only refer to, for clearance/3D (use: "shape"), whole-product STEP (use: "step") or release (use: "release").
   *  Returns {models: [{key, child, sha256, byteLength, shape?, text?}], enclosures: [{key, child, pcb, digest}], docs: Map}.
   *  Shared owner called by both mcp/assembly.js and the worker work assembly.wanted. */
  function wantedModels(product, kids, {use = "shape", release: forRelease = use === "release", variant, build, ...options} = {}) {
    const PM = G.WafflePartModels ?? fail("The assembly's worker has no part-models module.");
    const MCAD = G.WaffleMCAD, MS = G.WaffleMCADStep, D = forRelease ? release() : null, forStep = use === "step";
    const files = new Map(), enclosures = new Map(), docs = new Map();
    const {product: p, children: active} = forRelease ? D.taken(product, kids) : {product, children: kids};
    const own = key => kids.has(key) ? key : [...kids].find(([, child]) => child === active.get(key))?.[0] ?? key;
    const ask = (key, {sha256, byteLength}, kind) => {
      const id = key + " " + sha256 + "/" + byteLength;
      files.set(id, {...(files.get(id) || {key, child: key, sha256, byteLength}), [kind]: true});
    };
    const variants = forRelease
      ? [...new Set([...D.builds(p, build).map(b => b.id), null])]
      : variant !== undefined ? [variant] : [null, ...G.Waffle.variants.list(p).map(v => v.id)];
    for (const v of variants) {
      const {selected, flat: {model}} = S().select(p, active, {variant: v});
      for (const {path, project, board} of selected) {
        const inst = model.instances.get(path[0]);
        if (!inst) continue;
        const {source, pose} = inst, key = own(model.sources.get(source).key);
        const doc = project.documents.find(d => d.id === board), enc = MCAD?.peek(doc)?.enclosure;
        if (pose) {
          if (forStep) {
            for (const {slot} of PM.files(project, [doc])) if (slot?.model?.sha256) ask(key, slot.model, "text");
          } else {
            for (const ref of PM.wanted(project, [doc])) if (ref.sha256) ask(key, ref, "shape");
          }
        }
        if ((pose || forRelease) && enc?.digest && typeof enc.text !== "string" && typeof MS?.current?.(doc)?.text !== "string") {
          const row = {key, child: key, pcb: board, digest: enc.digest}, at = [key, board, enc.digest].join(" ");
          enclosures.set(at, row);
          let set = docs.get(at);
          if (!set) docs.set(at, set = new Set());
          set.add(doc);
        }
      }
    }
    if (forRelease) for (const {child, sha256, byteLength, shape, text} of D.models(product, kids, {build, ...options})) {
      if (shape) ask(child, {sha256, byteLength}, "shape");
      if (text) ask(child, {sha256, byteLength}, "text");
    }
    return {models: [...files.values()], enclosures: [...enclosures.values()], docs};
  }
  function probeEnclosureImports(probeImports) {
    const I = G.WaffleImportSidecars, MCAD = G.WaffleMCAD;
    if (!I || !MCAD) return [];
    const out = [];
    for (const {ref, bytes, digests} of probeImports) {
      let entry;
      try { entry = I.restore(I.parse(asBytes(bytes), ref)); }
      catch { continue; } // silent: probe. The clearance names an enclosure that was not read.
      const {provenance: from, index: {inputs}} = entry;
      for (const digest of digests || []) {
        const file = MCAD.enclosureFile(from, digest), input = file && inputs[from.files.indexOf(file)];
        if (input) out.push({digest, kind: "source", path: I.logical(input.sha256), sha256: input.sha256, byteLength: input.byteLength, bindingPath: ref.path, inputId: input.id});
      }
    }
    return out;
  }
  function attachEnclosures(items, docsMap, {onAttach} = {}) {
    const MS = G.WaffleMCADStep, MCAD = G.WaffleMCAD, SF = G.WaffleSourceFile;
    let attached = 0;
    if (!MS || !MCAD) return attached;
    for (const item of items || []) {
      if (!item?.bytes) continue;
      const raw = asBytes(item.bytes);
      if (item.byteLength !== undefined && raw.length !== item.byteLength) continue;
      if (item.sha256 && SF && SF.sha256(raw) !== item.sha256) continue;
      const step = new TextDecoder("utf-8", {fatal: false, ignoreBOM: true}).decode(raw);
      if (MS.digest(step) !== item.digest) continue;
      const docs = docsMap.get([item.key ?? item.child, item.pcb, item.digest].join(" ")) ?? [];
      for (const doc of docs) try {
        onAttach?.(doc);
        MS.attach(doc, MS.enclosure(step, MCAD.peek(doc).enclosure));
        attached++;
      } catch { /* silent: probe. Unreadable enclosure stays unread so clearance reports it. */ }
    }
    return attached;
  }
  function applyFiles({files, enclosures, probeImports}) {
    if (probeImports) return {sources: probeEnclosureImports(probeImports)};
    const PM = G.WafflePartModels ?? fail("The assembly's worker has no part-models module.");
    const SI = G.WaffleSTEPImport, F2M = G.WaffleFormat2Models, SF = G.WaffleSourceFile;
    let learned = 0, kept = 0;
    const failed = [];
    for (const item of files || []) {
      const {sha256, byteLength, shape, text, stored} = item, key = sha256 + "/" + byteLength;
      if (!item.bytes) { failed.push(key); continue; }
      let raw;
      try {
        const buf = asBytes(item.bytes);
        if (stored) {
          if (!F2M) fail("The assembly's worker has no model decoder.");
          raw = F2M.decode(buf, {sha256, byteLength});
        } else {
          if (buf.length !== byteLength || SF.sha256(buf) !== sha256) fail("Model digest mismatch.");
          raw = buf;
        }
      } catch { /* silent: probe. Unreadable or damaged model stays unread so clearance/release reports it. */
        failed.push(key);
        continue;
      }
      if (shape && SI) {
        const decoded = new TextDecoder("utf-8", {fatal: false, ignoreBOM: true}).decode(raw).replace(/\0/g, " ");
        PM.learn([{key, text: decoded}], SI);
        learned++;
      }
      if (text) {
        PM.keep([{key, bytes: raw}]);
        kept++;
      }
    }
    const attached = attachEnclosures(enclosures, enclosureDocs);
    return {learned, kept, attached, failed};
  }

  function boardSizeOf(doc) {
    const pts = [];
    if (Array.isArray(doc?.outline) && doc.outline.length >= 3) {
      for (const p of doc.outline) if (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])) pts.push([p[0], p[1]]);
    }
    if (pts.length < 3) {
      for (const item of doc?.items || []) {
        if (Number.isFinite(item?.x) && Number.isFinite(item?.y)) pts.push([item.x, item.y]);
        else if (Array.isArray(item?.at) && Number.isFinite(item.at[0]) && Number.isFinite(item.at[1])) pts.push([item.at[0], item.at[1]]);
      }
    }
    if (!pts.length) return {minX: 0, minY: 0, w: 60, h: 40, outline: null};
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (y < minY) minY = y;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y;
    }
    const pad = Array.isArray(doc?.outline) && doc.outline.length >= 3 ? 0 : 6;
    minX -= pad; minY -= pad; maxX += pad; maxY += pad;
    const w = Math.max(8, Math.round((maxX - minX) * 100) / 100), h = Math.max(8, Math.round((maxY - minY) * 100) / 100);
    const outline = Array.isArray(doc?.outline) && doc.outline.length >= 3
      ? doc.outline.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1])).slice(0, 64)
        .map(([x, y]) => [Math.round((x - minX) * 100) / 100, Math.round((y - minY) * 100) / 100])
      : null;
    return {minX, minY, w, h, outline};
  }
  function boardGeom(project, pcbId, interfaces, contactsView, stated) {
    const doc = project?.documents?.find(d => d.kind === "pcb" && d.id === pcbId);
    const {minX, minY, w, h, outline} = boardSizeOf(doc);
    const mask = doc?.stackup?.layers?.find?.(l => l?.type === "Solder Mask" && l.color)?.color || null;
    const connectors = [];
    for (const f of interfaces || []) {
      const pads = [];
      for (const c of f.contacts || []) {
        const hits = contactsView?.of?.(c.ownerId) || [];
        const match = c.terminal !== undefined ? hits.find(p => p.terminal === c.terminal) : hits[0];
        if (match && Array.isArray(match.at) && Number.isFinite(match.at[0]) && Number.isFinite(match.at[1])) {
          pads.push([Math.round((match.at[0] - minX) * 100) / 100, Math.round((match.at[1] - minY) * 100) / 100]);
        }
      }
      if (!pads.length) { connectors.push({id: f.id, name: f.name, at: [w / 2, h], pads: []}); continue; }
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [px, py] of pads) { if (px < x0) x0 = px; if (py < y0) y0 = py; if (px > x1) x1 = px; if (py > y1) y1 = py; }
      connectors.push({id: f.id, name: f.name, at: [Math.round(((x0 + x1) / 2) * 100) / 100, Math.round(((y0 + y1) / 2) * 100) / 100], box: [x0, y0, x1, y1], pads: pads.slice(0, 48)});
    }
    // What was said of a connector counts for the part as this revision has it, and for no other. The first that counts is the one (statedJointPart of assembly-fit.js).
    const joints = {}, Cable = G.WaffleAssemblyCable;
    for (const {face, statement: {kind, part}} of stated || []) {
      const about = kind === "joint" && contactsView.part(part), said = about && Cable.statementFor(stated.filter(s => s.face === face), kind, part, Cable.seenOf(about)).statement;
      if (said) { const [opens, at, play] = said.states; joints[face] ??= {opens, at, play}; }
    }
    return {size: [w, h], outline, mask, connectors, joints};
  }
  function reportLinks(view, report) {
    const out = [];
    for (const m of view.mates.values()) {
      const mRows = (report?.rows || []).filter(r => r.mate === m.id);
      const open = mRows.some(r => r.state === "open"), unk = mRows.some(r => r.state === "unknown");
      out.push({kind: "mate", id: m.id, name: m.name, ends: [m.from, m.to], style: m.harness ? "harness" : "direct", via: m.harness?.name || "", pins: m.pins.length, state: open ? "open" : unk ? "unknown" : "joined", fault: open, internal: m.id.includes("/")});
    }
    for (const run of view.runs.values()) {
      const c = view.cables.get(run.cable), wires = (report?.wires || []).filter(w => w.run === run.id);
      const open = wires.some(w => w.state === "open"), unk = wires.some(w => w.state === "unknown");
      out.push({kind: "run", id: run.id, name: run.name, ends: run.plugs.map(p => p.on), style: c?.kind || "ribbon", ways: c?.ways || 0, state: open ? "open" : unk ? "unknown" : "joined", fault: open, internal: run.id.includes("/")});
    }
    for (const l of view.loose || []) {
      if (l.type === "run") {
        const c = view.cables.get(l.row?.cable);
        out.push({kind: "run", id: l.path, name: l.name, ends: (l.row?.plugs || []).map(p => p.on), style: c?.kind || "ribbon", ways: c?.ways || 0, state: "open", fault: true, loose: true, because: l.because, internal: l.path.includes("/")});
      }
    }
    return out;
  }

  const WORKS = {
    // ---- the children
    "assembly.begin": input => {
      if (Array.isArray(input.keep) && load !== null) {
        const keep = new Set(input.keep), next = tree().beside(children, []);
        for (const k of [...next.keys()]) if (!keep.has(k)) next.delete(k);
        children = next;
      } else {
        children = new Map();
        enclosureDocs = new Map();
        G.WafflePartModels?.clear?.();
      }
      load = input.load;
      return {};
    },
    // {product, compare} -> {needs: [{key, project: {id, name, path}, revision, above, also?}], active: [key]}: what must still be read of the tree. Read, and ask again until it is empty.
    // compare: also what assembly.ladder compares, the saved design and the newest released revision of each child, which then has compared: true
    "assembly.needs": ({product, compare}) => {
      const needs = tree().needs(product, children, {work: compare});
      const active = new Set(needs.map(n => n.key));
      for (const variant of [null, ...G.Waffle.variants.list(product).map(v => v.id)]) {
        const f = tree().flat(product, children, {variant, all: true});
        for (const s of f.model.sources.values()) if (s.key) active.add(s.key);
        for (const p of f.model.places.values()) if (p.key) active.add(p.key);
      }
      return {needs, active: [...active]};
    },
    // {keys: of the children (assembly-tree.js keyOf), …} -> {id, name}
    "assembly.child": ({keys, ...read}) => { const child = decode(read); hold(keys, child); return brief(child.owner); },
    "assembly.missing": ({keys, reason, text}) => { hold(keys, {missing: reason, text}); return {}; },
    // {key, revision?} -> what a dialog offers of a child: its revisions, and the boards and variants of one that was read
    "assembly.choices": input => {
      const owner = childOf(input.key).owner, d = input.revision && design(input);
      return {...brief(owner), revisions: (owner.revisions || []).map(({id, root, letter, status, released, date}) => ({id, root, letter, status, released, date})),
        ...(d && {boards: d.documents.filter(b => b.kind === "pcb").map(b => { const g = boardSizeOf(b); return {...brief(b), size: [g.w, g.h], outline: g.outline}; }), variants: G.Waffle.variants.list(d).map(brief)})};
    },
    // {key, revision, pcb, variant} -> the contacts a board can publish (WaffleAssembly.contacts), also for the connector face
    "assembly.contacts": input => S().contacts(design(input), input.pcb, input.variant),
    // ---- the rows
    // variant, everywhere: of the product, null for the base design
    // {product, variant} -> {report, links, missing: with child: {name, project, revision, key} (also of a product inside), boards: [{instance: path, child: key, revision, variant, interfaces, size, outline, mask, connectors, joints}]}
    "assembly.report": ({product, variant}) => {
      const view = S().open(product, children, {variant}), {selected, missing, flat: {model}} = view;
      const report = S().report(product, children, {variant}, view);
      return {report, links: reportLinks(view, report), missing: missing.map(m => { const {name, project, revision, key} = view.sources.get(m.source); return {...m, child: {name, project, revision, key}}; }), boards: [...selected.values()].map(s => {
        const inst = model.instances.get(s.path[0]), srcStated = inst ? view.faces.get(inst.source)?.stated : null;
        const geom = boardGeom(s.project, s.board, s.interfaces, s.contacts, srcStated);
        return {instance: s.path[0], child: model.places.get(s.path[0]).key, pcb: s.board,
          revision: s.revision && {id: s.revision.id, root: s.revision.root, letter: s.revision.letter}, variant: brief(s.variant), interfaces: s.interfaces, ...geom};
      })};
    },
    // {product, variant, edits} -> live preview of speculative connection/cable edits through real WaffleAssembly + WaffleAssemblyCable
    "assembly.preview": ({product, variant, edits}) => {
      const next = {...product};
      const made = (edits || []).map(e => S().edit(next, e, children, variant));
      const report = S().report(next, children, {variant: variant ?? null});
      const runIds = new Set(), mateIds = new Set(), cableIds = new Set();
      for (const k of made.flatMap(m => m.keys || [])) {
        const id = k.replace(/^assembly\./, ""), row = next[k];
        if (!row) continue;
        if (row.type === "run") runIds.add(id);
        else if (row.type === "mate") mateIds.add(id);
        else if (row.type === "cable") cableIds.add(id);
      }
      for (const e of edits || []) {
        if (e?.op === "connect_cable" && e.id) runIds.add(e.id);
        else if (e?.op === "connect" && e.id) mateIds.add(e.id);
        else if (e?.op === "set_cable" && e.id) cableIds.add(e.id);
        if (e?.op !== "remove" && typeof e?.cable === "string") cableIds.add(e.cable);
      }
      if (!runIds.size && cableIds.size) {
        for (const c of report.cables || []) if (cableIds.has(c.cable)) runIds.add(c.run);
      }
      const wires = (report.wires || []).filter(w => runIds.has(w.run));
      const rows = (report.rows || []).filter(r => mateIds.has(r.mate));
      const cables = (report.cables || []).filter(c => runIds.has(c.run));
      const findings = (report.findings || []).filter(f =>
        runIds.has(f.meta?.run) || mateIds.has(f.meta?.mate) ||
        (!f.meta?.run && !(f.ends || []).some(e => e?.run) && cableIds.has(f.meta?.cable)) ||
        (f.ends || []).some(e => runIds.has(e?.run) || mateIds.has(e?.mate))
      );
      return {wires, rows, cables, findings};
    },
    // {product, all} -> what each variant has of its own (WaffleAssemblyTree.table)
    "assembly.variants": ({product, all}) => tree().table(product, children, {all}),
    // {product, variant, path, object?} -> {steps}: why something is not there, what can be changed here first
    "assembly.why": ({product, variant, path, object}) => ({steps: tree().why(product, children, {variant, path, object})}),
    // {product} -> what must be released first, and what the release takes up
    "assembly.ladder": ({product}) => tree().ladder(product, children),
    // {product, variant: the shown one, edits: [the edits of WaffleAssembly.edit]} -> {label, rows: {row key: row | null}}, which the page applies as one step
    "assembly.edit": ({product, variant, edits}) => {
      const next = {...product}, made = edits.map(e => S().edit(next, e, children, variant));
      return {label: made.length === 1 ? made[0].label : "change assembly", rows: Object.fromEntries(made.flatMap(m => m.keys).map(k => [k, next[k] ?? null])), notes: made.flatMap(m => m.notes ?? [])};
    },
    // {product, variant, edits} -> {complete, changes, added, gone, variants, notes?}: what these edits would change as the product is shown, and in the
    // base design and each variant in which that is something else. Review Update shows it.
    "assembly.try": ({product, variant, edits}) => S().attempt(product, children, next => edits.map(e => S().edit(next, e, children, variant)), variant),
    // ---- the STEP files a child only refers to
    // {product, use: "shape" | "step" | "release", variant?, options?} -> {models: [{key, child, sha256, byteLength, shape?, text?}], enclosures: [{key, child, pcb, digest}]}
    "assembly.wanted": ({product, use = "shape", variant, options = {}}) => {
      const {models, enclosures, docs} = wantedModels(product, children, {use, ...(variant !== undefined && {variant}), ...options});
      enclosureDocs = docs;
      return {models, enclosures};
    },
    // {files?: [{sha256, byteLength, bytes, stored?, shape?, text?}], enclosures?: [{key, pcb, digest, bytes, sha256?, byteLength?}], probeImports?: [...]}
    "assembly.files": input => applyFiles(input),
    // ---- where the boards stand
    "assembly.poses": ({product, variant}) => fit().poses(product, children, {variant}),
    // -> the edit that puts the board there
    "assembly.seat": ({product, variant, mate, instance, height}) => fit().seating(product, children, mate, {instance, height, variant}),
    "assembly.proposeJoint": ({product, variant, end}) => fit().proposeJoint(product, children, end, {variant}),
    "assembly.clearance": ({product, variant}) => fit().clearance(product, children, {variant}),
    // {product, child, pcb, variant: of that board}
    "assembly.meshes": ({product, child, pcb, variant}) => fit().meshes(product, children, {child, pcb, variant}),
    // {product, variant} -> tessellated flat/table cables and placed W8 loose parts
    "assembly.cableMeshes": ({product, variant}) => fit().cableMeshes(product, children, {variant}),
    // {product, variant, options} -> {name, data, stats, notes}, whole-product AP214 STEP assembly
    "assembly.step": ({product, variant, options}, tell) => step().export(product, children, {variant, ...options}, tell),
    // ---- what is built. build: a number, or [{variant, quantity}] (assembly-release.js)
    "assembly.quantities": ({product, build}) => release().quantities(product, children, build),
    "assembly.plan": ({product, build, options}) => release().plan(product, children, build, options),
    "assembly.tables": ({product, build, date}) => release().tables(product, children, {build, date}),
    // {product, cable, build, date} -> {name, html}, the page of one cable
    "assembly.cableSheet": ({product, cable, build, date}) => release().cableSheet(product, children, {cable, build, date}),
    "assembly.gate": ({product, options}) => release().gate(product, children, options),
    "assembly.release": ({product, options}, tell) => release().release(product, children, options, tell),
    // {before, after}: two records -> what differs, down the tree
    "assembly.compare": ({before, after}) => builds().compare(before, after),
    // {product: at the revision of the record, record} -> whether the same is made of the children again
    "assembly.again": ({product, record}) => builds().again(product, children, record)
  };
  function hold(keys, child) { children = tree().beside(children, keys.map(key => [key, child])); }
  // The module lists (translator-worker-modules.js) a work needs beside this file's own.
  const FIT = ["assembly.poses", "assembly.seat", "assembly.proposeJoint", "assembly.clearance", "assembly.meshes", "assembly.cableMeshes", "assembly.files"], STEP_WORK = ["assembly.step"], BUILD = ["assembly.quantities", "assembly.plan", "assembly.tables", "assembly.cableSheet", "assembly.gate", "assembly.release", "assembly.compare", "assembly.again"];
  const needs = (work, input) => work === "assembly.wanted" ? [input?.use === "release" ? "assembly-release" : "assembly-fit"]
    : FIT.includes(work) ? ["assembly-fit"] : STEP_WORK.includes(work) ? ["assembly-step"] : BUILD.includes(work) ? ["assembly-release"] : [];
  function take({language, messages}) {
    if (language !== "en") { G.WaffleI18n.add(language, messages || {}); G.WaffleI18n.setLocale(language); }
  }
  function compute(work, input, tell) {
    try {
      if (work !== "assembly.begin" && input.load !== load) fail("The boards of this product are not in the background worker.", "not-loaded");
      return {value: WORKS[work](input, tell)};
    } catch (error) {
      if (error instanceof RangeError) throw error;   // out of memory: this worker goes
      return {refused: {message: error.message, ...(error.code && {code: error.code}), ...(error.gates && {gates: error.gates})}};
    }
  }

  // ------------------------------------------------------------------ on the page
  const worker = Object.freeze({file: "packages/translator-worker/import-worker.js",
    source: () => (G.WaffleEngine?.workerSource?.() || "") + "\n" + G.WaffleImportWorkerSource});
  const names = {"assembly.child": "reading of the boards", "assembly.release": "release", "assembly.clearance": "clearance check", "assembly.files": "reading of the 3D models", "assembly.step": "STEP export"};
  for (const id of Object.keys(WORKS)) {
    J.work({id, owner: "assembly", compute: (input, tell) => compute(id, input, tell)});
    J.kind({id, owner: "assembly", name: names[id] || "assembly report", record: "manufacturing", worker, run: function* (input) { return yield {work: id, input}; }});
  }
  const ROW = /^(?:assembly|interface)\./;
  const ercRulesOf = project => {
    const list = Array.isArray(project?.rules?.list) ? project.rules.list.filter(r => r?.type === "ercPinMatrix") : [];
    return list.length ? {format: project.rules.format, version: project.rules.version, units: project.rules.units, list} : null;
  };
  /** What the works read of the open product: its rows, ERC pin-matrix rules, legacy ERC settings, waivers, variants, releases, revisions,
   *  and that it draws parts of its own, which quantities says. */
  const given = project => {
    const rules = ercRulesOf(project);
    return {id: project.id, name: project.name, library: [],
      ...(rules && {rules}), ...(project.erc && {erc: project.erc}), ...(project.waivers && {waivers: project.waivers}),
      ...(project.variants?.length && {variants: project.variants.map(({id, name, parts}) => ({id, name, ...(parts && Object.keys(parts).length && {parts: {drawn: {}}})}))}),
      ...(project.releases?.length && {releases: project.releases.map(r => ({name: r?.name, date: r?.date}))}), ...(project.revision && {revision: project.revision}), ...(project.revisions?.length && {revisions: project.revisions.map(({id, letter, root, status}) => ({id, letter, root, status}))}), ...Object.fromEntries(Object.entries(project).filter(([key]) => ROW.test(key))),
      documents: project.documents.map(({id, name, kind, items}) => ({id, name, kind, items: (items || []).filter(i => i.kind === "part").map(({id, kind}) => ({id, kind}))}))};
  };
  return Object.freeze({given, take, needs, compute, wantedModels, probeEnclosureImports, attachEnclosures});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleAssemblyJobs;
