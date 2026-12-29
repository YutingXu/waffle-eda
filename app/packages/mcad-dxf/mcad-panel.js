"use strict";
// The MCAD panel and menu actions (docs/mcad.md). Lazy (WaffleLazy "WaffleMCADPanel"); the
// exchange itself is DOM-free in mcad.js, mcad-idx.js, mcad-idf.js and mcad-step.js.
//
// Actions (File › Import / Export, Window › Panels › MCAD):
//   export-idx-baseline   IDX Baseline…        the board as an IDX SendInformation file (records the baseline)
//   export-idx-changes    IDX Changes…         SendChanges since the baseline
//   export-idx-response   IDX Response…        accepted / rejected answers, one file for each received file with a decision not sent yet
//   export-idf            IDF 3.0…             .emn and .emp
//   import-idx            MCAD Changes (IDX)…  .idx / .xml (IDX), .emn (IDF): incoming proposals
//   import-enclosure      Enclosure (STEP)…    a reference body in the 3D view, clearance-checked
//   import-step-outline   Board Outline (STEP)… a board edited in MCAD: outline, cutouts, holes as proposals
//   mcad-panel            the panel: pending proposals with Accept / Reject (each one undo step), a canvas
//                         preview on hover, Review in the diff view, the enclosure and its clearance
// Imported files are untrusted: size caps before reading, the safe XML reader, the bounded STEP
// reader; referenced 3D models are never fetched.
globalThis.WaffleMCADPanel = (() => {
  const G = globalThis, MC = () => G.WaffleMCAD, ST = () => G.WaffleMCADStep;
  const t = G.WaffleI18n?.define({ "mcad.export.closed_outline": "Define a closed board outline before exporting to MCAD." }); // i18n-ignore: explicit key
  const MAX_XML = 64 * 1048576, MAX_STEP = 32 * 1048576;
  let host = null, panel = null, ui = null, hover = null, paintTimer = 0, read = null;
  const hasDOM = () => !!G.document?.createElement;
  G.WaffleI18n?.scope?.(".panel-mcad", ["mcad"]); // scripts/i18n-extract.py extracts this file's literals under "mcad"
  const el = (tag, cls, text) => WaffleNavCommon.classedElement(document, tag, cls, text);
  const btn = (text, cls, fn, title, variant = "") => {
    const b = el("button", cls, text); b.type = "button";
    if (b.classList.contains("mcad-btn")) { b.classList.add("ui-button"); b.dataset.size = "sm"; if (variant) b.dataset.variant = variant; } if (title) b.title = title;
    b.addEventListener("click", e => { e.stopPropagation(); fn(e); });
    return b;
  };
  const dot = tone => { const d = el("span", "ui-dot"); d.setAttribute("aria-hidden", "true"); if (tone) d.dataset.tone = tone; return d; };
  const measure = (input, unit) => { const w = el("span", "ui-field-measure"); w.append(input, el("span", "ui-field-unit", unit)); return w; };
  const propRow = (caption, control) => { const r = el("label", "ui-prop-row"); r.append(el("span", null, caption), control); return r; };
  const say = m => host?.info?.(m);
  const board = () => {
    const p = host.project(), d = host.doc?.();
    if (d?.kind === "pcb") return MC().pcbOf(p, d);
    const b = G.Waffle.currentBoard(p);
    if (!b) throw Error("Open a board layout first.");
    host.selectDocument?.(b.id);
    return b;
  };
  const capture = (revision = true) => G.WaffleProjectSession.capture(host, {document: true, revision});
  function target() {
    const d = board(), project = host.project(), current = capture();
    return {board: d, project, current: () => current() && project.documents.includes(d)};
  }
  // An export's board, held through a change of tab. here(): its project and draft are still in front.
  function source() {
    const PS = G.WaffleProjectSession, d = board(), project = host.project(), previous = MC().peek(d)?.baseline, current = PS.capture(host, {revision: true});
    const check = G.WaffleProjectSession.exportCheck(() => current() && project.documents.includes(d) && MC().peek(d)?.baseline === previous);
    return {board: d, project, previous, check, here: PS.capture(host, {object: false})};
  }
  const nowISO = () => new Date().toISOString().slice(0, 19);
  const plural = (n, w) => globalThis.WaffleI18n?.plural?.(n, w) ?? n + " " + (n === 1 ? w : w + "s");
  const motion = () => G.WaffleMotion;
  // The files chosen, [{name, bytes}]; null when none was. multiple: more than one can be.
  async function readFile(exts, cap, what, multiple = false) {
    const pick = G.WaffleIO?.pickFile;
    if (!pick) throw Error("This needs a file chooser. From MCP, use import_mcad_changes.");
    const files = [].concat(await pick(exts, {multiple}) || []), out = [];
    for (const f of files) {
      if (f.size > cap) throw Error("The " + what + " is larger than " + Math.round(cap / 1048576) + " MB.");
      const file = f.arrayBuffer ? await (await translator()).open(f) : {bytes: new TextEncoder().encode(await f.text())};
      if (file.bytes.byteLength > cap) throw Error("The " + what + " is larger than " + Math.round(cap / 1048576) + " MB.");
      out.push({...file, name: String(f.name || what)});
    }
    return out.length ? out : null;
  }

  // ---------------------------------------------------------------- exports
  // A short dialog when an export has nothing to send yet, with the step that would help: Cancel, and that step as
  // the primary (the focus starts on Cancel); a lone Close when there is no step.
  function notice(title, text, action, label) {
    const current = capture();
    const actions = action ? [{label: "Cancel", role: "dismiss", focus: true}, {label, role: "primary", run: d => { d.close(); if (current()) run(action); }}] : [{label: "Close", role: "primary"}];
    return G.WaffleShell.dialog({title, body: [el("p", null, text)], actions});
  }
  const translator = () => G.WaffleLazy.need("WaffleTranslatorClient");
  async function exchange(id, {project, board: d, check}, options) {
    const client = await translator();
    check();
    const provenance = G.WaffleImportReports?.provenance();
    const r = await client.export(id, project, {documentId:d.id, ...options, provenance});
    check();
    return {...r.files[0], ...r.details, files:r.files};
  }
  // An edit of the board's MCAD exchange record (doc.mcad) and nothing else, for the undo journal.
  const record = d => [{doc: d, items: [], fields: ["mcad"]}];
  // What accepting proposals changes, from the results MC().accept returns: the exchange record, the
  // object each result names, the board's shape for an outline and what a component's new place changed.
  function accepted(d, results) {
    const items = [], fields = ["mcad"], placed = [];
    for (const r of results) {
      for (const k of ["added", "changed", "removed"]) if (r?.[k]) items.push(...[].concat(r[k]));
      if (r?.outline) fields.push("outline", "boardShape");
      if (r?.placed) placed.push(r.placed);
    }
    return [{doc: d, items, fields}, ...placed];
  }
  // The last baseline or change set sent of each board. Undo and redo bring the design back, not what MCAD was sent:
  // keepSent() puts this record back over an older one (editor.js undo) and returns what it changed.
  const sent = new Map(), sentKey = d => (host.projectEpoch?.() ?? "") + "/" + d.id, stamp = b => b ? b.seq + " " + b.at : "";
  function setSent(d, baseline) {
    const older = sent.get(sentKey(d))?.older || new Set();
    older.add(stamp(MC().peek(d)?.baseline));
    sent.set(sentKey(d), {older, baseline: G.Waffle.clone(baseline)});
    MC().store(d).baseline = baseline;
  }
  function keepSent(project) {
    const kept = [];
    for (const d of project.documents) {
      const last = sent.get(sentKey(d)), now = last && stamp(MC().peek(d)?.baseline);
      if (!last || now === stamp(last.baseline) || !last.older.has(now)) continue;
      MC().store(d).baseline = G.Waffle.clone(last.baseline);
      kept.push(...record(d));
    }
    return kept;
  }
  const exportBaseline = () => exportIDX("baseline");
  const exportChanges = () => exportIDX("changes");
  async function exportIDX(mode) {
    const selected = source(), {board: d, previous, check} = selected;
    const changes = mode === "changes";
    if (changes && !previous) { notice("Export IDX changes", "Changes are sent relative to an IDX baseline, and this board has none yet. Export the baseline first and send it to MCAD.", exportBaseline, "Export baseline…"); return; }
    const r = await exchange("idx", selected, {date:nowISO(), mode, captureBaseline:true});
    if (changes && !r.stats.added && !r.stats.changed && !r.stats.removed) { notice("Export IDX changes", "Nothing changed since the last IDX baseline or change set.", null); return; }
    if (r.problems.length) say("IDX check: " + r.problems[0].message);
    if (!await host.exportFile(r.name, r.text)) return;
    check(); // an edit during the save: this file's baseline is not the board's
    if (host.edit(() => setSent(d, r.baseline), changes ? "Export IDX changes" : "Export IDX baseline", record(d), {documents: [d.id]}) === false) return say(host.lastInfo());
    if (changes) say("Exported " + r.name + " · " + r.stats.changed + " changed, " + r.stats.added + " added, " + r.stats.removed + " removed.");
    else say("Exported " + r.name + " · " + plural(r.stats.parts, "component") + ", " + plural(r.stats.holes, "hole") + ", " + plural(r.stats.keepouts, "keep-out") + ". Later changes go out with File › Export › IDX changes….");
    schedule();
  }
  async function exportResponse() {
    const selected = source(), {board: d, check} = selected;
    if (!MC().decisions(d).length) {
      notice("Export IDX response", "A response answers a file received from MCAD. Import its changes, accept or reject them in the MCAD panel, then export the response.", importChanges, "Import MCAD changes…");
      return;
    }
    // One response for each file with a decision not sent yet; with none left, the last one again.
    const waiting = MC().unanswered(d), done = [];
    for (const batch of waiting.length ? waiting : [undefined]) {
      const r = await exchange("idx", selected, {date:nowISO(), mode:"response", batch});
      if (!await host.exportFile(r.name, r.text)) break;
      done.push(r);
    }
    if (!done.length) return;
    if (waiting.length) {
      check(); // a decision made during the save is in none of these files
      if (host.edit(() => MC().answered(d, done.map(r => r.stats.batch)), "Export IDX response", record(d), {documents: [d.id]}) === false) return say(host.lastInfo());
    }
    if (selected.here()) say("Exported " + done.map(r => r.name + " · " + r.stats.accepted + " accepted, " + r.stats.rejected + " rejected" + (r.stats.file ? " (answers " + r.stats.file + ")" : "")).join("; ") + ".");
  }
  async function exportIDF() {
    const selected = source(), r = await exchange("idf", selected, {date:new Date().toISOString()});
    // The two files are one export. Once saving starts, finish the same translated pair.
    const [emn, emp] = r.files;
    if (!await host.exportFile(emn.name, emn.text)) return;
    if (!await host.exportFile(emp.name, emp.text) || !selected.here()) return;
    say("Exported " + emn.name + " and " + emp.name + " · " + plural(r.stats.parts, "component") + ", " + plural(r.stats.packages, "package") + ".");
  }

  // ---------------------------------------------------------------- imports
  function receive(design, file, source) {
    const p = host.project(), d = board();
    let r = null;
    if (host.edit(() => { r = MC().receive(p, d, design, {file, at: nowISO(), source}); }, "Receive MCAD changes (" + file + ")", record(d)) === false) { say(host.lastInfo()); return null; }
    const n = r.proposals.filter(x => x.status === "pending").length;
    toggle(true);
    if (design.kind === "response") say(file + ": MCAD answered " + design.responses.filter(x => x.accepted).length + " accepted, " + design.responses.filter(x => !x.accepted).length + " rejected." + (r.refused.length ? " " + labelOf(r.refused[0]) + (r.refused.length > 1 ? " The others are in the MCAD panel." : "") : ""));
    else say(file + ": " + (n ? plural(n, "proposal") + " to review in the MCAD panel" : "the board already matches") + ".");
    return r;
  }
  async function importFile(selected, files, options) {
    if (!files || !selected.current()) return null;
    if (options) say("Reading " + (options.mode ? "" : "the enclosure ") + files[0].name + "…");
    const client = await translator();
    if (!selected.current()) return null;
    const result = await client.import(files, options);
    return adoptTranslation(result, files, {target:selected});
  }
  async function importChanges() {
    return importFile(target(), await readFile([".idx", ".xml", ".emn", ".idf", ".brd", ".emp"], MAX_XML, "MCAD file", true));
  }
  async function importStepOutline() {
    return importFile(target(), await readFile([".step", ".stp"], MAX_STEP, "STEP file"), {translator:"step", mode:"outline"});
  }
  async function adoptTranslation(result, files, options = {}) {
    const owner = options.target;
    if (owner && (owner.current?.() === false || host.project() !== owner.project || host.doc() !== owner.board || !owner.project.documents.includes(owner.board))) return null;
    const d = board(), source = result.provenance.files[0], {design, mesh} = result.provenance.mechanical, name = source.name;
    let value;
    if (design) value = receive(design, name, result.report.translator);
    else if (mesh) {
      const txt = new TextDecoder().decode(source.bytes), prev = MC().peek(d)?.enclosure;
      const enc = ST().enclosure(mesh, {name, digest:ST().digest(txt), offset:prev?.offset, rz:prev?.rz});
      if (!prev) ST().place(enc, {offset:ST().originOffset(host.project(), d, enc)});
      enc.bytes = source.bytes.byteLength;
      if (host.edit(() => {
        MC().store(d).enclosure = {name, digest:enc.digest, bytes:enc.bytes, offset:enc.offset, rz:enc.rz, gap:prev?.gap ?? 1};
      }, "Import enclosure " + name, record(d)) === false) { say(host.lastInfo()); return null; }
      result.provenance.enclosure = {documentId:d.id, digest:enc.digest, file:source.path || name};
      ST().attach(d, enc);
      refresh3D(d);
      toggle(true);
      runClearance();
      say("Enclosure " + name + " · " + plural(enc.triangles, "triangle") + (!prev && enc.offset.some(v => v) ? " · placed from the board's origin" : "") + ".");
      value = enc;
    } else throw Error("The translation contains no mechanical reference or proposals.");
    if (value) await host.showImportReport(result, [d.id], result.provenance.files.map(f => f.name));
    return value;
  }
  async function importEnclosure() {
    return importFile(target(), await readFile([".step", ".stp"], MAX_STEP, "enclosure STEP"), {translator:"step"});
  }
  // The board's saved enclosure, from the STEP file kept with the project. lost: the boards whose project has no such file.
  const lost = new WeakMap();
  async function loadEnclosure() {
    const {board: d, current} = target(), {name, digest} = MC().peek(d).enclosure;
    say("Reading the enclosure " + name + "…");
    const enc = await G.WaffleMCADEnclosure.restore(d);
    if (!enc) lost.set(d, digest);
    if (!current()) return;
    if (enc) runClearance();
    say("Enclosure " + name + (enc ? " · " + plural(enc.triangles, "triangle") : ": its STEP file is not in this project. Import it again") + ".");
    schedule();
  }

  // ---------------------------------------------------------------- enclosure clearance
  // place() replaces the matrix, including when current() applies an undone placement.
  const checks = new WeakMap();
  const authoredRevision = () => G.WaffleProjectSession.authoredRevision(host);
  const gapOf = d => +(MC().peek(d)?.enclosure?.gap ?? 1);
  function clearance(d = host?.doc?.()) {
    const check = checks.get(d);
    if (!check) return null;
    if (check.matrix === ST().current(d)?.matrix && check.gap === gapOf(d) && check.revision === authoredRevision()) return check.result;
    checks.delete(d);
    return null;
  }
  function runClearance(d = board()) {
    const enc = ST()?.current(d);
    let result = null;
    if (enc) {
      const gap = gapOf(d), {modelMesh, reading} = G.WafflePartModels.meshes(host.project(), d, host.folderProject?.(), G.WaffleSTEPImport, G.WaffleSTEPJobs);
      if (reading) {   // the parts' own shapes come from the project folder: no answer before they are there
        checks.delete(d);
        // The answer is for this board, whatever tab is in front by then.
        const current = G.WaffleProjectSession.capture(host);
        reading.then(() => { if (current() && host.project().documents.includes(d) && !checks.has(d)) runClearance(d); });
        say("Reading the 3D models of the parts before the clearance check…");
        schedule();
        return null;
      }
      try { result = {doc: d.id, ...ST().clearance(host.project(), d, enc, {gap, modelMesh})}; }
      catch (e) { result = {doc: d.id, error: e.message, findings: [], incomplete: [], ruled: [], stats: {}}; }
      result.flagged = new Set(result.findings.flatMap(f => f.id || []));
      checks.set(d, {matrix: enc.matrix, gap, revision: authoredRevision(), result});
    } else checks.delete(d);
    refresh3D(d, true);
    host.invalidate?.();
    schedule();
    return result;
  }
  // What a clearance result comes to. A rule may hold components to another gap or exempt them, and the flat board may touch.
  function verdict({findings, incomplete, ruled, gap}) {
    const by = Waffle.units.format(gap, host.units?.());
    if (findings.length) return plural(findings.length, "clearance problem") + " with the enclosure (" + by + ")";
    if (incomplete.length) return "No clearance problem found, but not everything was checked";
    return (ruled.length ? "All but the components listed" : "All components") + " clear the enclosure by " + by + (ruled.some(x => x.board && x.gap == null) ? "" : ", and the board does not go into it");
  }
  function refresh3D(d, colorsOnly) {
    for (const v of G.Waffle3D?.viewers?.values?.() || []) {
      if (v.closed || v.doc?.() !== d) continue;
      if (colorsOnly) v.recolor(); else v.refold();
    }
  }

  // ---------------------------------------------------------------- decisions
  function decide(x, ok, current) {
    if (!current()) return schedule();
    const p = host.project(), d = board(), id = x.id;
    if (MC().find(d, id) !== x || x.status !== "pending") return schedule();
    const recheck = clearance(d);
    try {
      // Rejecting writes the exchange record alone; accepting also changes what its result names.
      let r = null;
      Waffle.editOrThrow(host, () => { r = ok ? MC().accept(p, d, id) : MC().reject(p, d, id); }, (ok ? "Accept" : "Reject") + " MCAD change: " + labelOf(x), () => ok ? accepted(d, [r]) : record(d));
      if (recheck) runClearance();
    } catch (e) { say(e.message); }
    hover = null; host.invalidate?.(); schedule();
  }
  function decideAll(ok) {
    if (!ui.current?.()) return schedule();
    const p = host.project(), d = board(), list = MC().pending(d);
    if (!list.length) return;
    const recheck = clearance(d), errors = [];
    let results = [];
    if (host.edit(() => {
      if (ok) ({results} = MC().acceptAll(p, d, list.map(x => x.id), (e, id) => errors.push(labelOf(list.find(x => x.id === id)) + ": " + e.message), true));
      else for (const x of list) MC().reject(p, d, x.id);
    }, (ok ? "Accept " : "Reject ") + plural(list.length, "MCAD change"), () => ok ? accepted(d, results) : record(d)) === false) return say(host.lastInfo());
    say((ok ? "Accepted " : "Rejected ") + plural(list.length - errors.length, "MCAD change") + (errors.length ? " · " + errors[0] : "") + ". File › Export › IDX response… sends the answer.");
    if (recheck) runClearance();
    schedule();
  }
  async function review() {
    if (!ui.current?.()) return schedule();
    const {project: p, board: d, current} = target(), pv = MC().preview(p, d);
    if (!G.WaffleGit) await G.WaffleLazy.need("WaffleGitPicker");
    if (!current()) return;
    await G.WaffleGit.compare({project: p, label: "Working design"}, {project: pv.project, label: "With MCAD proposals"}, {
      doc: d.id, active: current
    });
  }

  // ---------------------------------------------------------------- canvas preview
  function colour(name, fb) { try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb; } catch { return fb; } }
  function boxOf(d, id) { try { const it = d.items.find(i => i.id === id); return it ? G.WaffleNavCommon?.itemBox?.(d, host.defs?.(), it) : null; } catch { return null; } }
  function render(d) {
    if (!d || d.kind !== "pcb") return null;
    const list = hover && MC().peek(d)?.inbox?.includes(hover) ? [hover] : [];
    const marks = clearance(d)?.findings || [];
    if (!list.length && !marks.length) return null;
    const acc = colour("--accent", "#3794ff"), warn = colour("--warning", "#cca700"), bad = colour("--error", "#f0706a"), ok = colour("--success", "#89d185");
    return {overlay: (ctx, {scale}) => {
      const px = 1 / (scale || 1), poly = (P, close = true) => { ctx.beginPath(); P.forEach((q, i) => i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1])); if (close) ctx.closePath(); };
      ctx.save(); ctx.lineWidth = 1.5 * px;
      for (const x of list) {
        const a = x.after, b = x.before;
        ctx.setLineDash([4 * px, 3 * px]);
        if (x.kind === "place" && b && a) {
          const box = boxOf(d, x.key);
          ctx.strokeStyle = warn;
          if (box) { ctx.strokeRect(box[0], box[1], box[2] - box[0], box[3] - box[1]); const w = box[2] - box[0], h = box[3] - box[1], dx = a.x - b.x, dy = a.y - b.y;
            ctx.setLineDash([]); ctx.strokeStyle = acc; ctx.save(); ctx.translate(box[0] + dx + w / 2, box[1] + dy + h / 2); ctx.rotate((a.angle - b.angle) * Math.PI / 180); ctx.strokeRect(-w / 2, -h / 2, w, h); ctx.restore(); }
          ctx.setLineDash([]); ctx.strokeStyle = acc; ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(a.x, a.y); ctx.stroke();
        } else if (x.kind === "outline" && a) {
          ctx.strokeStyle = acc; poly(a.outline); ctx.stroke(); for (const c of a.cutouts || []) { poly(c); ctx.stroke(); }
        } else if ((x.kind === "hole-add" || x.kind === "hole-change") && a) {
          ctx.strokeStyle = x.kind === "hole-add" ? ok : acc;
          if (a.slot) poly(G.WaffleBoardShape.flattenContour(MC().slotContour(a.slot[0], a.slot[1], a.d), .01));
          else { ctx.beginPath(); ctx.arc(a.x, a.y, a.d / 2, 0, 2 * Math.PI); }
          ctx.stroke();
        } else if ((x.kind === "keepout-add" || x.kind === "keepout-change") && a) {
          ctx.strokeStyle = x.kind === "keepout-add" ? ok : acc; ctx.fillStyle = ctx.strokeStyle;
          for (const area of MC().areasOf(a)) { poly(area.points); ctx.globalAlpha = .12; ctx.fill(); ctx.globalAlpha = 1; ctx.stroke(); }
        } else if (b && (x.kind === "hole-remove" || x.kind === "keepout-remove")) {
          ctx.strokeStyle = bad;
          if (b.points) for (const area of MC().areasOf(b).slice(1)) { poly(area.points); ctx.stroke(); }
          if (b.points) poly(b.points);
          else if (b.slot) poly(G.WaffleBoardShape.flattenContour(MC().slotContour(b.slot[0], b.slot[1], b.d), .01));
          else { ctx.beginPath(); ctx.arc(b.x, b.y, b.d / 2, 0, 2 * Math.PI); }
          ctx.stroke();
        }
      }
      ctx.setLineDash([]); ctx.strokeStyle = bad;
      for (const f of marks) { const box = boxOf(d, f.id); if (box) { const m = 0.6; ctx.strokeRect(box[0] - m, box[1] - m, box[2] - box[0] + 2 * m, box[3] - box[1] + 2 * m); } }
      ctx.restore();
    }};
  }
  function locate(x) {
    const a = x.after || x.before;
    if (!a) return;
    const pts = a.outline || a.points && MC().areasOf(a).flatMap(area => area.points) || (a.slot ? a.slot : [[a.x - (a.d || 2), a.y - (a.d || 2)], [a.x + (a.d || 2), a.y + (a.d || 2)]]);
    const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]), m = a.slot ? (a.d || 0) / 2 + 2 : 2;
    host.zoomTo?.([Math.min(...xs) - m, Math.min(...ys) - m, Math.max(...xs) + m, Math.max(...ys) + m]);
    if (x.key && x.kind === "place") host.select?.([x.key]);
    if (x.status === "pending") run(() => sayAffected(x));
  }
  // What a component's or a hole's proposed place touches, in the status line.
  async function sayAffected(x) {
    const {project, board: d, current} = target();
    await G.WaffleLazy.need("WaffleRules");
    if (!current()) return;
    const [hit] = MC().affected(project, d, [x]), few = list => list.slice(0, 6).join(", ") + (list.length > 6 ? " and " + (list.length - 6) + " more" : "");
    if (hit) say(labelOf(x) + " · " + (hit.nets.length ? "nets " + few(hit.nets) : "no nets") + " · " + (hit.near.length ? "too close there to " + few(hit.near.map(n => (n.net || "copper without a net") + " (" + Waffle.units.format(n.distance, host.units?.()) + ")")) :
      "no other copper too close there") + ". Poured copper is not counted.");
  }

  // ---------------------------------------------------------------- panel
  function build() {
    if (!hasDOM()) return false;
    const side = document.getElementById("properties") || document.body;
    panel = el("section", "panel panel-mcad"); panel.hidden = true; panel.setAttribute("aria-labelledby", "mcad-heading");
    const head = el("header", "pane-heading"), h2 = el("h2", null, "MCAD"); h2.id = "mcad-heading";
    const close = btn("×", "ui-close mcad-close", () => toggle(false), "Close MCAD"); close.setAttribute("aria-label", "Close MCAD");
    head.append(h2, close);
    const status = el("p", "mcad-status"); status.setAttribute("role", "status");
    const tools = el("div", "mcad-tools");
    tools.append(btn("Import…", "mcad-btn", () => run(importChanges), "Import MCAD changes (IDX, or IDF: choose the .emn and .emp files together to compare component heights)"), btn("Baseline", "mcad-btn", () => run(exportBaseline), "Export an IDX baseline"),
      btn("Changes", "mcad-btn", () => run(exportChanges), "Export IDX changes since the baseline"), btn("Respond", "mcad-btn", () => run(exportResponse), "Export an IDX response to each received file with decisions not sent yet"));
    const list = el("div", "mcad-list pane-scroll"); list.setAttribute("role", "list"); list.setAttribute("aria-label", "Incoming MCAD proposals");
    const bulk = el("div", "mcad-bulk");
    bulk.append(btn("Accept All", "mcad-btn mcad-accept", () => decideAll(true), "", "primary"), btn("Reject All", "mcad-btn", () => decideAll(false)), btn("Review…", "mcad-btn", () => run(review), "Compare the board with every pending proposal applied (Review Changes)", "quiet"));
    const decided = el("details", "ui-section mcad-decided"), decHead = el("summary", "ui-section-head"), decTitle = el("h3", "ui-section-title", "Decided");
    decHead.append(decTitle); decided.append(decHead);
    const decidedList = el("div", "mcad-list"); decided.append(decidedList);
    const encBox = el("div", "mcad-enclosure");
    panel.append(head, status, tools, list, bulk, decided, encBox);
    side.append(panel);
    ui = {status, list, bulk, decided, decTitle, decidedList, encBox, keys: G.WaffleEditorKeys.handsBack(encBox)};
    const spec = {id: "mcad", title: "MCAD", element: panel, area: "right", action: "mcad-panel"};
    if (G.WaffleDock?.register) G.WaffleDock.register(spec); else (G.WaffleDockPending ||= []).push(spec);
    return true;
  }
  const KIND = {place: "Component", outline: "Board", "hole-add": "Hole", "hole-change": "Hole", "hole-remove": "Hole", "keepout-add": "Keep-out", "keepout-change": "Keep-out", "keepout-remove": "Keep-out", info: "Note"};
  const labelOf = x => Waffle.units.told(x, "label", host.units?.());
  const STATUS_TONE = {pending: "accent", accepted: "success", rejected: "danger", info: ""};
  function row(x, live, stale) {
    const current = ui.current, edited = [stale?.has(x.id) ? "Changed here since the import" : live && x.unsent && "Changed here since the last export", live && x.outdated && "MCAD worked on an older version", live && x.board && "Made for the board " + x.board].filter(Boolean).join(" · ");
    const r = el("div", "ui-row mcad-row is-" + x.status); r.setAttribute("role", "listitem"); r.title = labelOf(x) + (x.ident?.number ? " · " + (x.ident.scope ? x.ident.scope + " " : "") + x.ident.number : "") + (edited && " · " + edited);
    const text = el("span", "ui-row-text mcad-text");
    text.append(el("span", "ui-row-title mcad-label", labelOf(x)), el("span", "ui-row-detail mcad-meta", [KIND[x.kind] || x.kind, x.source?.toUpperCase(), edited, x.status !== "pending" ? x.status : "", x.comment || ""].filter(Boolean).join(" · ")));
    r.append(dot(STATUS_TONE[x.status] ?? ""), text);
    if (live) {
      function choose(ok) {
        if (!current()) return schedule();
        const active = capture();
        fade(r, () => decide(x, ok, active));
      }
      const actions = el("span", "ui-row-actions mcad-row-actions");
      actions.append(btn("Accept", "mcad-btn mcad-accept", () => choose(true), "Apply this change (one undo step)", "secondary"), btn("Reject", "mcad-btn", () => choose(false), "Keep the board as it is; the response says rejected", "quiet"));
      r.append(actions);
      r.onpointerenter = () => { hover = x; host.invalidate?.(); };
      r.onpointerleave = () => { if (hover === x) { hover = null; host.invalidate?.(); } };
    }
    r.onclick = () => current() && locate(x);
    return r;
  }
  // Accepted or rejected rows fade out with the motion system's timing before the list repaints.
  function fade(r, then) {
    const Mo = motion();
    if (!Mo?.animate || !Mo.enabled?.()) { then(); return; }
    r.style.pointerEvents = "none";
    let once = false;
    const go = () => { if (!once) { once = true; then(); } };
    Mo.animate({duration: "fast", ease: "accelerate", step: k => { r.style.opacity = String(1 - k); }, done: go});
    setTimeout(go, Mo.duration("fast") + 40); // the decision never waits on a frame that does not come (hidden page)
  }
  const units = () => { const U = Waffle.units, unit = U.normal(host.units?.()); return {U, unit, len: mm => U.format(mm, unit)}; };
  // Outline and keep-outs from a section or a horizontal face. What Derive is asked for is stored nowhere, so the row stays
  // the same one over every redraw of an enclosure, with what Numeric fields shows beside its number.
  function deriveRow(d, enc, e) {
    const {U, unit, len} = units();
    if (ui.derive?.digest !== e.digest || ui.derive.unit !== unit || !ui.derive.current()) {
      const row = el("div", "mcad-derive"), mode = el("select", "ui-field"), level = el("select", "ui-field"), inset = el("input", "ui-field"), {current} = ui;
      mode.setAttribute("aria-label", "Derive from"); mode.add(new Option("Section", "section")); mode.add(new Option("Face", "face"));
      level.setAttribute("aria-label", "Height");
      inset.type = "number"; inset.dataset.numericUnit = unit; inset.step = unit === "mm" ? "0.1" : "any"; inset.value = String(U.value(.5, unit)); inset.setAttribute("aria-label", "Inset");
      const insetWith = el("span", "ui-field-with");
      insetWith.append(measure(inset, unit), btn("Derive", "mcad-btn", () => run(async () => {
        const fields = G.WaffleNumericFields;
        if (fields && !await fields.flush(ui.encBox)) return; // the field says what is wrong with its text
        const now = current() && MC().peek(d)?.enclosure, shape = now && ST().current(d);
        if (!shape || now.digest !== e.digest) return schedule();
        deriveRow(d, shape, now); // a height as it is now, when the enclosure was moved just before
        const [zs, up] = level.value.split("|"), m = mode.value;
        const des = ST().derive(host.project(), d, shape, {mode: m, z: zs === "auto" ? undefined : +zs, up: up === "1", inset: U.toMm(+inset.value || 0, unit)});
        receive(des, now.name + " (" + (m === "face" ? "face" : "section") + ")", "enclosure");
      }), "Propose a board outline and keep-outs from the enclosure at that height"));
      row.append(propRow("Derive from", mode), propRow("Height", level), propRow("Inset", insetWith));
      ui.derive = {digest: e.digest, unit, current, row, level, lift: e.offset?.[2] || 0};
    }
    // The heights move with the enclosure, and the chosen face with them.
    const {level, row} = ui.derive, lift = e.offset?.[2] || 0, [z, up] = level.value.split("|"), moved = lift - ui.derive.lift;
    level.replaceChildren();
    for (const lv of ST().levels(enc).slice(0, 24)) level.add(new Option("z " + len(lv.z) + " · " + (lv.up ? "up" : "down") + " · " + U.sentence([U.area(lv.area)], unit), lv.z + "|" + (lv.up ? 1 : 0)));
    level.add(new Option("Section " + len(.5) + " above the board", "auto|1"));
    level.value = [...level.options].map(o => o.value).find(v => { const at = v.split("|"); return at[1] === up && Math.abs(at[0] - z - moved) < .002; }) || "auto|1";
    ui.derive.lift = lift;
    return row;
  }
  function drawEnclosure() {
    const box = ui.encBox, d = shown();
    if (!d) return box.replaceChildren();
    const current = ui.current, e = MC().peek(d)?.enclosure, enc = ST()?.current(d), {U, unit, len} = units();
    box.replaceChildren(el("h3", "mcad-sub", "Enclosure"));
    if (!e) { box.append(el("p", "mcad-note", "No enclosure. File › Import › Enclosure (STEP)… shows one in the 3D view and checks clearance.")); box.append(btn("Import Enclosure…", "mcad-btn", () => current() && run(() => importEnclosure()))); return; }
    box.append(el("p", "mcad-note", e.name + (enc ? " · " + plural(enc.triangles, "triangle") : lost.get(d) === e.digest ? " · its STEP file is not in this project" : " · not loaded")));
    if (!enc) run(async () => { if (await G.WaffleMCADEnclosure.once(d)) schedule(); });
    if (!enc) box.append(lost.get(d) === e.digest ? btn("Import Enclosure…", "mcad-btn", () => current() && run(() => importEnclosure())) : btn("Load", "mcad-btn", () => current() && run(loadEnclosure)));
    const num = (label, key, idx, step, wide = false) => {
      const l = el("label", "ui-prop-row mcad-field" + (wide ? " mcad-field-wide" : "")), i = el("input", "ui-field"), angle = key === "rz"; i.type = "number"; i.dataset.numericUnit = angle ? "deg" : unit; i.step = angle || unit === "mm" ? String(step) : "any";
      const cur = idx == null ? e[key] ?? (key === "gap" ? 1 : 0) : (e[key] || [0, 0, 0])[idx];
      i.value = String(angle ? cur : U.value(cur, unit)); i.setAttribute("aria-label", label);
      i.onchange = () => {
        const v = angle ? +i.value : U.toMm(+i.value, unit); if (!Number.isFinite(v)) return;
        const m = MC().peek(d)?.enclosure;
        if (!current() || !m || m.digest !== e.digest) return schedule();
        if (host.edit(() => {
          if (idx == null) m[key] = v;
          else { m[key] = (m[key] || [0, 0, 0]).slice(); m[key][idx] = v; }
        }, "Place enclosure", record(d)) === false) { schedule(); return say(host.lastInfo()); }
        if (ST().current(d)) { if (key !== "gap") refresh3D(d); runClearance(); }
      };
      l.append(el("span", null, label), measure(i, angle ? "°" : unit)); return l;
    };
    const grid = el("div", "mcad-grid");
    grid.append(num("X", "offset", 0, 0.1), num("Y", "offset", 1, 0.1), num("Z", "offset", 2, 0.1), num("Turn", "rz", null, 1), num("Clearance", "gap", null, 0.1, true));
    box.append(grid);
    if (enc) {
      box.append(btn("Check Clearance", "mcad-btn", () => current() && runClearance()));
      const clear = clearance(d);
      if (clear) {
        if (clear.error) box.append(el("p", "mcad-note is-bad", clear.error));
        else {
          const bad = clear.findings, open = clear.incomplete, ruled = clear.ruled;
          box.append(el("p", "mcad-note" + (bad.length ? " is-bad" : ""), verdict(clear) + " · " + clear.stats.ms + " ms"));
          const l = el("div", "mcad-list"), row = (f, tone, text) => {
            const r = el("div", "ui-row mcad-row" + tone); r.append(dot(tone ? "danger" : ""), el("span", "ui-row-title mcad-label", f.ref + " · " + text));
            if (f.id) r.onclick = () => current() && clearance(d) === clear && host.select?.([f.id]);
            l.append(r);
          };
          for (const f of bad.slice(0, 50)) row(f, " is-bad", (f.kind === "collision" ? "collides" : len(f.distance)) + (f.folded ? " (folded)" : ""));
          for (const f of open.slice(0, 50)) row(f, "", "not checked in full: " + f.reason);
          for (const f of ruled.slice(0, 50)) row(f, "", f.gap == null ? "exempt from the enclosure check by a rule" : "held to " + len(f.gap) + " by a rule");
          box.append(l);
        }
      }
      box.append(deriveRow(d, enc, e));
    }
  }
  // The exchange status and the proposals under a later edit, measured over the whole board: once for each revision of it.
  function measured(d) {
    if (read?.current()) return read;
    read = {current: capture()};
    try { read.stale = MC().changedHere(host.project(), d); read.status = MC().status(host.project(), d); }
    catch (e) { read.problem = e.message; }
    return read;
  }
  // The board whose exchange is shown, if one is in front.
  const shown = () => { const d = host.doc(); return d?.kind === "pcb" ? d : null; };
  function drawProposals() {
    const d = shown(), inbox = d && MC().peek(d)?.inbox || [], live = inbox.filter(x => x.status === "pending"), {stale} = d ? measured(d) : {};
    ui.list.replaceChildren(...(live.length ? live.map(x => row(x, true, stale)) : d ? [el("p", "mcad-note", "No pending MCAD proposals. Import an IDX or IDF file from MCAD, or derive the outline from an enclosure.")] : []));
    ui.bulk.hidden = !live.length;
  }
  function paint() {
    clearTimeout(paintTimer); paintTimer = 0;
    if (!panel || panel.hidden || !host) return;
    // A delayed repaint must not select a board after the user switched to a sheet.
    const d = shown(), K = G.WaffleUIKit, subject = () => [[shown()?.id, MC().peek(shown())?.enclosure?.digest].join(), host.project(), shown()];
    ui.current = d && capture(false);
    if (d) {
      const {status: s, problem} = measured(d), ch = s?.changes_since_baseline, done = (MC().peek(d)?.inbox || []).filter(x => x.status !== "pending").slice(-200).reverse();
      ui.status.textContent = problem || (s.baseline ? "Baseline " + s.baseline.sequence + (s.baseline.at ? " · " + s.baseline.at.replace("T", " ") : "") + (ch ? " · " + (ch.added + ch.changed + ch.removed) + " changed since" : "") : "No IDX baseline yet") +
        " · " + plural(s.inbox.pending, "pending proposal");
      ui.decTitle.textContent = "Decided and notes (" + done.length + ")";
      ui.decidedList.replaceChildren(...done.map(x => row(x, false)));
      ui.decided.hidden = !done.length;
    } else { ui.status.textContent = "Open a board layout to exchange it with MCAD."; ui.decided.hidden = true; }
    K.redraw(ui.list, drawProposals, subject, {keep: () => false}); // after Accept the keys are the drawing's
    K.redraw(ui.encBox, drawEnclosure, subject, {keep: ui.keys});
  }
  function schedule() { if (!panel || panel.hidden || paintTimer) return; paintTimer = setTimeout(paint, 60); }
  function toggle(show) {
    if (!panel && !build()) return false;
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    if (on) document.body.classList.remove("hide-right");
    G.WaffleNavCommon?.setChecked?.("mcad-panel", on);
    if (on) {
      // A stored enclosure loads with the panel.
      try {
        const d = board();
        if (MC().peek(d)?.enclosure && !ST().current(d) && !lost.has(d)) run(loadEnclosure);
      } catch (e) { host.info(e.message); }
      paint();
    } else { hover = null; host?.invalidate?.(); }
    return on;
  }
  const run = fn => G.WaffleProjectSession.attempt(host, fn, e => say(e.code === "mcad-outline-required" && t ? t("mcad.export.closed_outline") : e.message));

  function attach(h) {
    host = h;
    const reg = (id, fn) => h.registerAction?.(id, () => run(fn));
    reg("export-idx-baseline", exportBaseline); reg("export-idx-changes", exportChanges); reg("export-idx-response", exportResponse); reg("export-idf", exportIDF);
    reg("import-idx", importChanges); reg("import-enclosure", () => importEnclosure()); reg("import-step-outline", importStepOutline);
    h.registerAction?.("mcad-panel", () => toggle());
    h.addRenderer?.(render);
    h.on?.("change", schedule); h.on?.("document", schedule);
  }
  if (hasDOM()) G.WaffleNavCommon?.ready?.(attach);
  return Object.freeze({attach, toggle, keepSent, isOpen: () => !!panel && !panel.hidden, clearance, runClearance, verdict, receive, adoptTranslation, importEnclosure});
})();
