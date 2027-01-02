"use strict";
// Library panel actions for folder libraries and library imports (library-sources.js):
//   addFolder(ctx, o)      Add library folder…: a folder you choose (File System Access in Chromium; a folder
//                          snapshot elsewhere, read again with Rescan). Waffle only reads it.
//   importFiles(ctx, o)    Import library files…: KiCad .kicad_sym/.kicad_mod and Altium SchLib/PcbLib, paired
//                          into complete components inside the chosen files, reviewed before they join the project.
//   getKiCad(ctx, o)       Get KiCad libraries…: on request only, downloads the official kicad-symbols and
//                          kicad-footprints archives into this app's storage (outside every project and repository).
//   folderDetail(ctx, host, lib, o), restore()
//   writableFolders() -> [[id, name]] and openFolder(id, {create, signal}) -> library: the folders to save components to
//   componentTable(headings, rows, cells, onChange) -> {table, chosen()}: components with a box to tick for each
// No hover pop-ups (its dialogs opt out of cut-text tooltips). Its dialogs are WaffleShell.dialog builds.
globalThis.WaffleLibrarySourcesUI = (() => {
  const S = () => globalThis.WaffleLibrarySources, L = () => globalThis.WaffleLibrary;
  const ui = () => globalThis.WaffleLibraryPanelUI.ui;
  const quiet = d => { d.dataset.noCutTooltip = ""; return d; };
  const failed = (K, text) => K.statusLine(text, {tone: "danger"});
  const n = (k, one, many = one + "s") => k.toLocaleString("en") + " " + (k === 1 ? one : many);
  // The official KiCad libraries (CC-BY-SA 4.0 with the KiCad libraries exception), as GitLab archives.
  // The request carries no cookies, no referrer and no custom headers.
  const KICAD = Object.freeze({id: "kicad-official", name: "KiCad libraries", root: "gitlab.com/kicad/libraries", licence: "CC-BY-SA-4.0 WITH KiCad-libraries-exception",
    licenceUrl: "https://www.kicad.org/libraries/license/",
    archives: {symbols: "https://gitlab.com/api/v4/projects/kicad%2Flibraries%2Fkicad-symbols/repository/archive.zip?sha=master",
      footprints: "https://gitlab.com/api/v4/projects/kicad%2Flibraries%2Fkicad-footprints/repository/archive.zip?sha=master"}, maxBytes: 512 << 20});
  const status = (ctx, text) => ctx?.info?.(text);
  // Plain counts for people; the read/parsed/timing detail stays in lib.stats for tests and MCP.
  const summary = (lib, stats) => n(lib.defs.length, "component") + (stats ? " from " + n(stats.listed, "file") + (stats.read ? "" : " · no changes") : "");

  // ------------------------------------------------------------------ folders
  // Source names are available synchronously. Only a selected source or a project link
  // needs its persisted catalogue. A directory listing is reserved for Add and Rescan.
  function restore(ids = []) {
    for (const id of new Set(ids)) S().openMetadata(id)?.catch(() => {});
  }
  const pickFolder = () => ui().pickFiles({directory: true});
  async function chooseFolder(writable = false) {
    const host = globalThis.WaffleHost;
    if (host?.chooseLibraryFolder) {
      const picked = await host.chooseLibraryFolder(writable ? "write" : "read");
      if (!picked) return null;
      const {grant, name} = picked, id = S().hid("native-folder", grant);
      return {rec: {id, name, kind: "native", root: name, grant, writable}, provider: S().providers.nativeFolder(grant, writable)};
    }
    if (typeof globalThis.showDirectoryPicker === "function") {
      const handle = await showDirectoryPicker({id: "atrium-library", mode: writable ? "readwrite" : "read"});
      const id = S().hid("directory", handle.name, Date.now());
      await S().db.set("handles", id, handle);
      return {rec: {id, name: handle.name, kind: "directory", root: handle.name, writable}, provider: S().providers.directoryHandle(handle)};
    }
    if (writable) throw Error("Saving to a folder is unavailable here.");
    const files = await pickFolder();
    if (!files?.length) return null;
    const top = String(files[0].webkitRelativePath || files[0].name).split("/")[0] || "Library folder";
    return {rec: {id: S().hid("files", top, Date.now()), name: top, kind: "files", root: top}, provider: S().providers.fileList(files)};
  }
  async function addFolder(ctx, o = {}) {
    try {
      const picked = await chooseFolder();
      if (!picked) return null;
      S().addFolder(picked.rec);
      return await scanWithProgress(ctx, picked.rec, picked.provider, o);
    } catch (e) { if (e?.name !== "AbortError") status(ctx, e.message); return null; }
  }
  async function scanWithProgress(ctx, rec, provider, o = {}) {
    try {
      const scan = S().scan(rec, {provider});
      o.started?.(S().library(rec.id)?.id || rec.libraryId || rec.id);
      const r = await scan;
      if (!r) { status(ctx, rec.name + ": nothing to index."); return null; }
      status(ctx, rec.name + ": " + summary(r.library, r.stats) + (r.library.report.errors.length ? " · " + n(r.library.report.errors.length, "file") + " could not be read" : ""));
      o.done?.(r.library.id);
      return r.library;
    } catch (e) {
      status(ctx, e?.name === "AbortError" ? "Library indexing stopped." : rec.name + " — " + e.message);
      return null;
    }
  }
  function sourceNotice(host, lib, focusStop = false) {
    const k = globalThis.WaffleUIKit, scan = lib.scan;
    if (scan && k) {
      const label = scan.phase === "list" ? "Reading library folder…" : scan.phase === "prepare" ? "Preparing component search…" :
        "Indexing " + lib.name + "… " + scan.done.toLocaleString("en") + " of " + scan.total.toLocaleString("en") + (scan.total === 1 ? " file" : " files");
      const stop = k.button("Stop indexing", {size: "sm", run: () => S().cancelScan(lib.folder)});
      host.append(k.notice({tone: "info", live: true, text: label, actions: [stop]}));
      if (scan.total && scan.phase === "read") {
        host.append(k.progress({value: scan.done, max: scan.total, label: "Library indexing progress"}));
      }
      if (focusStop) stop.focus();
    } else if (lib.scanError && k) {
      host.append(k.notice({tone: "danger", live: true, text: lib.scanError}));
    }
    if (lib.folder === KICAD.id) host.append(kiCadCredit());
    host.hidden = !host.children.length;
  }
  function kiCadCredit() {
    const el = ui().el, line = el("p", null, "lib-credit");
    const link = el("a", "CC-BY-SA 4.0 with the KiCad libraries exception");
    link.href = KICAD.licenceUrl; link.target = "_blank"; link.rel = "noopener noreferrer";
    link.onclick = e => {
      if (globalThis.WaffleHost?.openKiCadLicence) {
        e.preventDefault();
        globalThis.WaffleHost.openKiCadLicence();
      }
    };
    line.append(el("span", "KiCad library contributors · "), link);
    return line;
  }
  async function rescan(ctx, lib, o = {}) {
    const rec = S().folders().find(f => f.id === lib.folder);
    if (!rec) return null;
    if (rec.kind === "files") {
      const files = await pickFolder();
      if (!files?.length) return null;
      return scanWithProgress(ctx, rec, S().providers.fileList(files), o);
    }
    if (rec.kind === "directory") {
      const h = await S().db.get("handles", rec.id);
      if (h?.requestPermission && (await h.requestPermission({mode: "read"})) !== "granted") { status(ctx, "Waffle may not read " + rec.name + "."); return null; }
      if (h) return scanWithProgress(ctx, rec, null, o);
    }
    return scanWithProgress(ctx, rec, null, o);
  }
  function folderDetail(ctx, host, lib, o = {}) {
    const k = globalThis.WaffleUIKit, el = ui().el, rec = S().folders().find(f => f.id === lib.folder), r = lib.report || {};
    const box = el("div", null, "lib-folder");
    const rows = [];
    // A path or a count stays on one line (its full text in the tooltip); a summary or a sentence wraps.
    const add = (caption, v, clip = false) => { if (v !== "" && v != null) rows.push(k ? k.propRow(caption, String(v), {clip}) : el("p", caption + ": " + v)); };
    add("Folder", rec?.root || lib.path || "—", true);
    add("Components", lib.defs.length.toLocaleString("en"), true);
    if (r.paired || r.symbolOnly || r.footprintOnly) add("Paired", n(r.paired || 0, "symbol") + " with footprints · " + (r.symbolOnly || 0) + " symbol only · " + n(r.footprintOnly || 0, "footprint") + " only");
    if (lib.stats) add("Last scan", summary(lib, lib.stats));
    if (lib.offline) add("Files", "Not read in this session. Rescan to read the folder again.");
    box.append(k ? k.section("Folder", {quiet: true}, ...rows) : (() => { const d = el("div"); d.append(...rows); return d; })());
    if (lib.attribution && !lib.scan) {
      const licences = el("details"); licences.append(el("summary", "Downloaded licence notices", "ui-disclosure-marker"));
      for (const [kind, a] of Object.entries(lib.attribution)) {
        licences.append(el("strong", "KiCad " + kind), el("pre", a.licenceText));
      }
      box.append(licences);
    }
    const reportList = (summaryText, items, format) => {
      if (!items?.length || lib.scan) return;
      const d = el("details"); d.append(el("summary", summaryText, "ui-disclosure-marker"));
      const ul = el("ul"); for (const x of items.slice(0, 50)) ul.append(el("li", format(x)));
      d.append(ul); box.append(d);
    };
    reportList("Library table entries outside this folder or missing", r.tableMissing, x => x.table + " · " + x.nickname);
    reportList(n(r.errors?.length || 0, "file") + " could not be read", r.errors, x => x.file + " — " + x.message);
    reportList(n(r.unmatched?.length || 0, "symbol") + (r.unmatched?.length === 1 ? " names a footprint" : " name footprints") + " not in this folder", r.unmatched, x => x.symbol + " → " + x.footprint);
    const acts = el("div", null, "lib-detail-actions");
    const miniBtn = (label, run) => k ? k.button(label, {size: "sm", run}) : ui().button(label, run, "lib-mini");
    if (!lib.scan) acts.append(
      miniBtn(rec?.kind === "zip" ? "Download again…" : "Rescan", () => (rec?.kind === "zip" ? getKiCad(ctx, o) : rescan(ctx, lib, o))),
      miniBtn("Remove folder", () => S().removeFolder(lib.folder).then(() => { status(ctx, lib.name + " removed from the Library panel. Its files were not touched."); o.done?.(null); }))
    );
    box.append(acts);
    host.append(box);
  }

  // ------------------------------------------------------------------ saving to a folder
  // My library: Documents/Waffle/Libraries/My library, which the desktop app makes when something is first saved there.
  const PERSONAL = "personal-library", ANOTHER = "@new";
  const canSave = () => !!(globalThis.WaffleHost?.chooseLibraryFolder || globalThis.showDirectoryPicker);
  function writableFolders() {
    const rows = S().folders().filter(f => f.id !== PERSONAL && (f.writable || f.kind === "directory")).map(f => [f.id, f.name]);
    if (globalThis.WaffleHost?.personalLibraryFolder) rows.unshift([PERSONAL, "My library"]);
    return [...rows, [ANOTHER, "Choose a folder…"]];
  }
  // The library of a folder that Waffle may write to, read from its files. Null when nothing was chosen, or when My
  // library is not there yet and create is not set.
  async function openFolder(id, {create = false, signal} = {}) {
    let rec = S().folders().find(f => f.id === id), provider;
    if (id === ANOTHER) {
      const picked = await chooseFolder(true);
      if (!picked) return null;
      ({rec, provider} = picked); S().addFolder(rec);
    } else if (id === PERSONAL) {
      const mine = await WaffleHost.personalLibraryFolder(create);
      if (!mine) return null;
      if (rec?.grant !== mine.grant) S().addFolder(rec = {id, name: mine.name, kind: "native", root: mine.root, grant: mine.grant, writable: true});
    } else if (rec.kind === "directory") {
      const handle = await S().db.get("handles", rec.id);
      if (!handle || (handle.requestPermission && await handle.requestPermission({mode: "readwrite"}) !== "granted")) {
        throw Error("Choose a folder Waffle may write to.");
      }
      if (!rec.writable) S().addFolder(rec = {...rec, writable: true});
      provider = S().providers.directoryHandle(handle);
    }
    signal?.throwIfAborted();
    // The folder may have changed since it was read. A scan reads only the files that did.
    return (await S().scan(rec, {provider, signal})).library;
  }
  function saveToFolder(ctx, def, done) {
    const K = WaffleUIKit, held = WaffleLibraryPanelUI.holdProject(ctx, project => project.library.find(d => d.id === def.id));
    const select = K.select(writableFolders(), {label: "Library"});
    let d;
    const current = () => d.open && held();
    d = quiet(WaffleShell.dialog({title: "Save to folder", labelWidth: 120, body: [K.propRow("Library", select)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Save", role: "primary", run: async (_, signal) => {
        try {
          const lib = await openFolder(select.value, {create: true, signal});
          if (!lib || !d.open) return false;
          if (!current()) throw Error("The project changed. Reopen Save to folder from the current component.");
          const saved = await S().save(lib, def, ctx.currentProject ? ctx.currentProject() : ctx.project, current);
          status(ctx, def.name + " saved in " + lib.name + " · revision " + saved.rev + (saved.note ? ". " + saved.note : "")); done?.();
        } catch (e) { if (e?.name !== "AbortError") d.update({status: failed(K, e.message)}); return false; }
      }}]}));
    return d;
  }
  // A table of components to add, with a box to tick for each and one for all. rows: [{def, label, checked, disabled}];
  // cells(row): the cells after the box, the last its status. onChange(rows): after a tick, the rows it changed.
  let tables = 0;
  function componentTable(headings, rows, cells, onChange) {
    const K = WaffleUIKit, el = ui().el, boxes = [], all = el("input"), id = "lib-components-" + ++tables + "-", free = () => boxes.filter(([box]) => !box.disabled);
    const cell = box => { const label = el("label", null, "ui-check-cell"); box.type = "checkbox"; label.append(box); return label; };
    const master = () => { const open = free(), n = open.filter(([box]) => box.checked).length; all.disabled = !open.length; all.checked = n > 0 && n === open.length; all.indeterminate = n > 0 && n < open.length; };
    const table = K.analysisTable(["", ...headings], rows, row => {
      const box = el("input"), tr = el("tr"), first = el("td");
      box.checked = !!row.checked; box.disabled = !!row.disabled; box.setAttribute("aria-label", "Add " + (row.label || row.def.name));
      box.onchange = () => { row.checked = box.checked; master(); onChange([row]); };
      first.append(cell(box)); tr.append(first, ...cells(row)); tr.lastChild.id = id + boxes.length; box.setAttribute("aria-describedby", tr.lastChild.id);
      boxes.push([box, row]);
      return tr;
    }).firstElementChild;
    table.classList.add("ui-table", "lib-components");
    all.setAttribute("aria-label", "Add all components"); table.querySelector("th").append(cell(all)); master();
    all.onchange = () => { const open = free(); for (const [box, row] of open) row.checked = box.checked = all.checked; onChange(open.map(([, row]) => row)); };
    return {table, chosen: () => boxes.filter(([box]) => box.checked && !box.disabled).map(([, row]) => row.def)};
  }
  // The status of a component, one badge, and after it the first reason; its tooltip has them all.
  function statusCell([word, tone], reasons, detail = reasons.join(". ")) {
    const td = ui().el("td", null, "lib-status"), more = reasons.length - 1;
    td.append(WaffleUIKit.badge(word, tone), reasons.length ? " " + reasons[0] + (more ? ", and " + more.toLocaleString("en") + " more" : "") : "");
    if (detail && detail !== reasons[0]) td.title = detail;
    return td;
  }

  async function modelFolders() {
    const M = WaffleKiCadModels;
    const K = WaffleUIKit, project = WaffleNavHost.project(), variable = K.field({label: "Path variable", placeholder: "Optional"}), folders = K.section("Folders", {quiet: true});
    variable.spellcheck = false;
    // A folder that works until Waffle closes but could not be stored shows, with the reason.
    const change = async (work, focus) => {
      let status = null;
      try { await work(); } catch (e) { if (e?.name !== "AbortError") status = failed(K, e.message); }
      render(focus); d.update({status});
    };
    // A removed folder leaves the focus in the list: on the first row left, or on the variable when none is left.
    const render = focus => {
      const rows = [...M.list()].map(([key, f]) => {
        const [first, owner] = key.split(":"), name = key === "*" ? "All versions" : !owner ? key : first + (owner === project?.id ? " (this project)" : " (another project)");
        return K.row({title: name, meta: f.name, role: "listitem", reveal: false, actions: [K.iconButton("delete", "Remove " + name, {size: "sm", run: () => change(() => M.remove(key), true)})]});
      });
      folders.hidden = !rows.length;
      folders.querySelector(":scope > .ui-list")?.remove();
      if (rows.length) folders.append(K.list(rows, {role: "list", label: "Folders"}));
      if (focus) (folders.querySelector(".ui-row-actions button") || variable).focus();
    };
    const d = quiet(WaffleShell.dialog({scope: "app", title: "KiCad 3D model folders", labelWidth: 120,
      body: [WaffleNavCommon.el("p", "Choose the folder that contains the KiCad .3dshapes folders. Leave the variable blank to use it for all versions. The 3D view, 3D clearance checks and exports read the models of KiCad parts from it."),
        K.propRow("Path variable", variable, {help: "For example, KICAD10_3DMODEL_DIR. Enter KIPRJMOD to choose the folder of this project's KiCad files."}), folders],
      actions: [{label: "Close", role: "dismiss"}, {label: "Choose folder…", role: "primary", run: async () => {
        await change(() => M.choose(variable.value.trim().toUpperCase() || "*", project?.id)); return false;
      }}]}));
    render();
    return d;
  }

  // ------------------------------------------------------------------ import (pairing review)
  const pickFiles = accept => ui().pickFiles({accept});
  // Files [{name, path?, bytes}] -> {library, report} with KiCad and Altium pairs each inside their own files.
  async function pairFiles(files, project) {
    const groups = {kicad: [], altium: [], eagle: [], orcad: []};
    for (const f of files) {
      const name = String(f.name);
      if (/\.kicad_(sym|mod)$/i.test(name)) groups.kicad.push(f);
      else if (/\.(schlib|pcblib|intlib)$/i.test(name)) groups.altium.push(f);
      else if (/\.lbr$/i.test(name)) groups.eagle.push(f);
      else if (/\.olb$/i.test(name)) groups.orcad.push(f);
    }
    const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
    const projection = globalThis.WaffleTranslatorProvenance || await WaffleLazy.need("WaffleTranslatorProvenance");
    const existing = projection.toLegacy({documents:[],library:project.library.map(d => ({id:d.id,...(d.source ? {source:d.source} : {})}))},
      globalThis.WaffleImportReports?.provenance()).library;
    const out = {library:[],translations:[],componentFamilies:[],report:{components:0,paired:0,symbolOnly:0,footprintOnly:0,mismatches:[],unmatched:[],ambiguous:[],notes:[]}};
    for (const [translator,group] of Object.entries(groups)) {
      if (!group.length) continue;
      // Full desktop paths are used only to look up installation-held licence notices.
      // The decoder receives the selected bytes and portable relative names.
      const exact = group.map(f => ({name:f.name,bytes:f.bytes,again:f.again,...(f.path && !/^(?:[\\/]|[a-z]:)/i.test(f.path) ? {path:f.path} : {})}));
      const result = await client.import(exact,{translator,role:"library",existing});
      const summary = result.provenance.pairing;
      if (!summary) throw Error("The library import did not return its pairing report.");
      if (translator === "kicad") {
        const credits = new Map();
        for (const [i,f] of group.entries()) {
          const path = String(f.path || f.name).replace(/\\/g,"/"), dir = path.slice(0,path.lastIndexOf("/"));
          const kind = /\.kicad_sym$/i.test(f.name) ? "symbols" : "footprints";
          const credit = S().installationCredit(dir,f.name,kind);
          if (credit) credits.set(result.provenance.files[i].sha256,credit);
        }
        for (const row of result.provenance.fields || []) if (row.type === "library" && row.values.source) {
          const src = row.values.source, fp = src.kind === "kicad-footprint" ? src : src.footprint;
          row.values.source = L().portableSource({source:src},{symbols:credits.get(src.sha256),footprints:credits.get(fp?.sha256)});
        }
      }
      out.library.push(...result.model.library);
      if (result.model.componentFamilies?.length) out.componentFamilies.push(...result.model.componentFamilies);
      out.translations.push(result);
      for (const k of ["components","paired","symbolOnly","footprintOnly"]) out.report[k] += summary[k] || 0;
      for (const k of ["mismatches","unmatched","ambiguous","notes"]) out.report[k].push(...(summary[k] || []));
    }
    return out;
  }
  // Imported components are matched to those the project has.
  const components = project => project.library.map(d => d.id);
  async function importFiles(ctx, o = {}) {
    const owner = ctx.currentProject ? ctx.currentProject() : ctx.project, current = WaffleLibraryPanelUI.holdProject(ctx, components);
    const picked = o.files || await pickFiles(".kicad_sym,.kicad_mod,.SchLib,.schlib,.PcbLib,.pcblib,.IntLib,.intlib,.lbr,.LBR,.olb,.OLB");
    if (!picked?.length) return null;
    const files = [], client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
    for (const f of picked) files.push({...await client.open(f), path: f.webkitRelativePath || f.path || f.name});
    let result;
    try { result = await pairFiles(files, owner); } catch (e) { status(ctx, e.message); return null; }
    if (!current()) { status(ctx, "The project changed. Reopen Import library files."); return null; }
    return review(ctx, result, o);
  }
  // The pairing report as a table; nothing joins the project until Add. The footprints no symbol found are a warning
  // (report.unmatched); the importers' other notes are plain lines, apart from what the table, the status
  // line and the intro already say.
  function review(ctx, {library, componentFamilies = [], report, translations = []}, o = {}) {
    const K = WaffleUIKit, el = ui().el;
    const current = WaffleLibraryPanelUI.holdProject(ctx), unchanged = WaffleLibraryPanelUI.holdProject(ctx, components);
    const unmatched = report.unmatched || [];
    const missing = unmatched.length ? [K.notice({tone: "warning", title: n(unmatched.length, "footprint") + (unmatched.length === 1 ? " is" : " are") + " not in the selected files.", details: unmatched.map(u => u.symbol + " → " + u.footprint)})] : [];
    const notes = report.notes.filter(t => !/^Paired \d|^Footprints not in the selected |^Pins and pads that do not match: /.test(t)).map(t => el("p", t));
    const mismatch = new Map(report.mismatches.map(m => [m.name, m]));
    const lacks = def => [...(def.symbol ? [] : ["No symbol"]), ...(def.footprint ? [] : [def.footprintName ? "Footprint not found" : "No footprint"]), ...(mismatch.has(def.name) ? WaffleLibraryPairing.mismatches(mismatch.get(def.name)) : [])];
    const incomplete = library.filter(def => lacks(def).length).length, complete = library.length - incomplete;
    const {table, chosen: ticked} = componentTable(["Component", "Symbol", "Footprint", "Pins / pads", "Status"], library.slice(0, 2000).map(def => ({def, checked: true})), ({def}) => {
      const why = lacks(def), pins = def.symbol?.pins?.length || 0, pads = def.footprint?.pads?.length || 0;
      const fit = el("td", (pins || "–") + " / " + (pads || "–"), "is-number");
      return [el("td", def.name), el("td", def.symbol ? "Yes" : "—"), el("td", def.footprint?.name || def.footprintName || "—"), fit, statusCell(why.length ? ["Incomplete", "warning"] : ["Complete", "success"], why)];
    }, () => { add.button.textContent = "Add " + n(chosen().length, "component"); add.button.disabled = !chosen().length; });
    table.querySelector("th:nth-child(5)").classList.add("is-number");
    const more = library.length > 2000 ? [el("p", (library.length - 2000) + " more are added with the first 2,000.")] : [];
    const chosen = () => [...ticked(), ...library.slice(2000)];
    const add = {label: "Add " + n(library.length, "component"), role: "primary", disabled: !library.length, run: async () => {
      const defs = chosen(), project = ctx.currentProject ? ctx.currentProject() : ctx.project;
      try {
        if (!unchanged()) throw Error("The project changed. Reopen Import library files.");
        Waffle.editOrThrow(ctx, () => {
          const kept = new Set();
          for (const def of defs) { project.library.push(def); globalThis.WaffleLibraryStore?.hoist(project, def); kept.add(def.id); }
          if (componentFamilies.length && globalThis.WaffleComponentFamilies) {
            for (const fam of componentFamilies) {
              const members = fam.members.filter(m => kept.has(m.defId));
              if (members.length > 1) WaffleComponentFamilies.create(project, fam.name, members);
            }
          }
        }, undefined, [{library: defs}, {fields: ["blobs", "componentFamilies"]}]);   // the new definitions, their 3D models stored once and their families
        status(ctx, n(defs.length, "component") + " added to the project library as drafts.");
        d.close(); o.done?.("project");
        const h = globalThis.WaffleNavHost, session = h?.fileSession?.(), selected = new Set(defs.map(def => def.id));
        for (const result of translations) if (result.model.library.some(def => selected.has(def.id))) {
          if (session !== h?.fileSession?.() || !current()) break;
          const original = result.provenance;
          const provenance = {...original,fields:original.fields.filter(row => row.type === "library" && selected.has(row.id)),
            files:original.files.map(f => ({...f,library:f.library.filter(id => selected.has(id))}))};
          if (original.bodies) provenance.bodies = original.bodies.filter(row => row.type === "library" && selected.has(row.id));
          const total = result.model.library.length, added = result.model.library.filter(def => selected.has(def.id)).length;
          const report = added === total ? result.report : {...result.report,notes:[...result.report.notes,"Added " + added + " of " + total + " translated library entries from this selection."]};
          await h?.showImportReport?.({...result,provenance,report},[],original.files.map(f => f.name));
        }
      } catch (e) { status(ctx, e.message); return false; }
    }};
    const d = WaffleShell.dialog({title: "Import library components", size: "large",
      body: [el("p", "Every component starts as a draft."), ...missing, ...notes, table, ...more],
      status: [n(library.length, "component"), ...(incomplete ? [incomplete.toLocaleString("en") + " incomplete"] : []), ...(complete ? [complete.toLocaleString("en") + " complete"] : [])].join(" · "),
      actions: [{label: "Cancel", role: "dismiss"}, add]});
    return d;
  }

  // ------------------------------------------------------------------ KiCad download (explicit request only)
  async function download(url, onProgress, signal) {
    const res = await fetch(url, {credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "follow", signal});
    if (!res.ok) throw Error("The download failed (HTTP " + res.status + ").");
    const total = +res.headers.get("content-length") || 0;
    if (total > KICAD.maxBytes) throw Error("The archive is larger than expected.");
    if (!res.body?.getReader) { const b = new Uint8Array(await res.arrayBuffer()); if (b.length > KICAD.maxBytes) throw Error("The archive is larger than expected."); return b; }
    const reader = res.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      got += value.length;
      if (got > KICAD.maxBytes) { reader.cancel(); throw Error("The archive is larger than expected."); }
      parts.push(value); onProgress?.(got, total);
    }
    const out = new Uint8Array(got);
    let at = 0; for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  function getKiCad(ctx, o = {}) {
    const K = WaffleUIKit, el = ui().el;
    const d = quiet(WaffleShell.dialog({scope: "app", title: "Get KiCad libraries",
      body: [el("p", "Waffle can download the official KiCad symbol and footprint libraries (kicad-symbols and kicad-footprints, about 60 MB) from gitlab.com and show them as a folder library in the Library panel."),
        kiCadCredit(), el("p", "You can use the libraries in your designs without licensing the design files under CC-BY-SA. The licence and attribution apply when you share the library parts themselves."),
        el("p", "Waffle stores the downloads and their licence notices outside your projects. The download sends no account or project information.")],
      // The download stops with Cancel or Escape; once the archives are in, indexing goes on after the dialog closes.
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Download", role: "primary", run: async (_, signal) => {
        let indexing = false;
        try {
          const zips = {};
          for (const [key, url] of Object.entries(KICAD.archives)) {
            zips[key] = await download(url, (got, total) => { d.update({status: "Downloading kicad-" + key + "… " + (got / 1e6).toFixed(1) + (total ? " of " + (total / 1e6).toFixed(1) : "") + " MB"}); }, signal);
          }
          const blobs = Object.fromEntries(Object.entries(zips).map(([k, b]) => [k, new Blob([b], {type: "application/zip"})]));
          const rec = {id: KICAD.id, name: KICAD.name, kind: "zip", root: KICAD.root, libraryId: KICAD.id};
          const provider = S().providers.archiveProvider(blobs);
          S().addFolder(rec);
          const scan = S().scan(rec, {provider});
          o.started?.(rec.id);
          indexing = true; d.close();
          const r = await scan;
          const kept = await S().db.set("archives", KICAD.id, {blobs, notices: r.library.attribution});
          status(ctx, KICAD.name + ": " + summary(r.library, r.stats) + (kept ? "" : " · available for this session"));
          o.done?.(r.library.id);
        } catch (e) {
          if (indexing) { status(ctx, e?.name === "AbortError" ? "Library indexing stopped." : e.message); return; }
          if (e?.name !== "AbortError") d.update({status: failed(K, e.message)});
          return false;
        }
      }}]}));
    return d;
  }
  return Object.freeze({KICAD, restore, addFolder, rescan, folderDetail, sourceNotice, canSave, writableFolders, openFolder, componentTable, statusCell, saveToFolder, modelFolders, importFiles, pairFiles, review, getKiCad, download});
})();
