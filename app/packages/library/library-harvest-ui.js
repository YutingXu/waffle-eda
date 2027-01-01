"use strict";
// Add components of an imported project to a library… (command library-harvest): every component of the project, as its
// original files have it (library-harvest.js), reviewed and then saved as separate files in a library folder. The project
// itself is only read.
globalThis.WaffleLibraryHarvestUI = (() => {
  const F = () => WaffleLibrarySourcesUI, S = () => WaffleLibrarySources, el = (...a) => WaffleNavCommon.el(...a);
  const TRANSLATORS = new Set(["altium"]);
  // The import in front, or the project's last one.
  function source(host) {
    const R = globalThis.WaffleImportReports;
    return [R?.recent(host.currentId()), ...(R?.retained() || []).reverse()].find(e => e?.adopted && TRANSLATORS.has(e.report?.translator) && (e.index || e.provenance?.files?.length));
  }
  // A pad 0 without a pin is a mounting or shield pad, as Altium numbers it.
  const problem = row => row.missing === "footprint" ? "No footprint" : row.missing ? "No symbol" :
    row.noPad.length || row.noPin.some(number => number !== "0") ? F().mismatchText(row).replace(/^./, c => c.toUpperCase()) : "";
  // A component of the library that somebody has taken further than a draft goes back to one.
  const approved = ({there} = {}) => there?.state && there.state !== "draft" ? there.state : there?.verified ? "verified" : "";
  const notes = (row, state) => [row.problem, approved(state) && approved(state).replace(/^./, c => c.toUpperCase()) + " there, becomes a draft again", WaffleLibraryHarvest.remarks(row, state)]
    .filter(Boolean).join(". ");
  async function open(host) {
    const entry = source(host);
    if (!entry) { host.info("This project has no Altium files to take components from. Import an Altium project first."); return null; }
    if (!F().canSave()) { host.info("Library folders are unavailable here. Use the desktop app, or a browser that can open folders."); return null; }
    const K = WaffleUIKit, stop = new AbortController(), {signal} = stop;
    const d = WaffleShell.dialog({title: "Add components to a library", size: "large", labelWidth: 120, onClose: () => stop.abort(),
      body: [K.progress({label: "Reading the components from the original files"})], actions: [{label: "Cancel", role: "dismiss"}]});
    d.dataset.noCutTooltip = "";
    let read;
    try {
      const files = await WaffleProjectArchiveUI.importedFiles(entry, {host, signal});
      read = await WaffleTranslatorClient.import(files, {translator: entry.report.translator, role: "harvest", signal});
    } catch (e) { if (d.open) d.update({body: [K.notice({tone: "danger", text: e.message})]}); return d; }
    if (d.open) review(host, d, read, signal);
    return d;
  }
  function review(host, d, {model, provenance: {pairing, notes: absent}}, signal) {
    // My library where the app has one; else nothing, until a folder is chosen.
    const K = WaffleUIKit, folders = F().writableFolders(), personal = !!globalThis.WaffleHost?.personalLibraryFolder, first = personal ? folders[0][0] : "";
    // What a library would refuse is said here, not after Add.
    const refusal = def => WaffleLibrary.validateDef(def, {footprintWarnings: false}).errors[0]?.replace(/\.$/, "");
    const rows = model.library.map((def, i) => ({def, ...pairing.rows[i], refused: refusal(def)})).map(row => ({...row, problem: [problem(row), row.refused && "Cannot be added: " + row.refused].filter(Boolean).join(". ")})).sort((a, b) => !!b.problem - !!a.problem);
    let lib = null, states = null, table, turn = 0, failures = null;
    const select = K.select(personal ? folders : [["", "Choose a library…"], ...folders], {label: "Library", onChange: pick});
    const add = {label: "Add components", role: "primary", run: save};
    // A tick is for what the library in the list has.
    const untick = () => { for (const row of rows) row.touched = false; };
    const stateOf = row => states?.get(row.def.id);
    function paint(message) {
      select.disabled = false;
      for (const row of rows) {
        const state = stateOf(row)?.state;
        row.disabled = !state || !!row.refused || state === "same" || state === "unread";
        if (!row.touched) row.checked = state === "new" && !row.problem && !stateOf(row).like;
      }
      table = F().componentTable(["Component", "Check", "Value", "Footprint", "Parts"], rows, row => {
        const parts = el("td", row.refs.slice(0, 3).join(", ") + (row.refs.length > 3 ? " and " + (row.refs.length - 3).toLocaleString("en") + " more" : "")), check = el("td"), at = stateOf(row), state = at?.state;
        if (state === "same") check.append(K.badge("In the library"));
        else if (state === "different") check.append(K.badge("Different in the library", "warning"));
        else if (at?.like) check.append(K.badge("Similar in the library", "warning"));
        else if (state === "unread") check.append(K.badge("Could not be read", "warning"));
        check.append(check.childElementCount ? " " : "", notes(row, at) || (check.childElementCount ? "" : "Complete"));
        if (row.problem || state === "unread" || at?.like || approved(at)) check.classList.add("lib-warning");
        return [el("td", row.def.name), check, el("td", row.def.value || "—"), el("td", row.def.footprintName || "—"), parts];
      }, row => { row.touched = true; button(); });
      const unread = rows.flatMap(row => stateOf(row)?.message ? [{name: row.def.name, message: stateOf(row).message}] : []);
      const named = list => list.slice(0, 8).map(f => f.name + ": " + f.message).join(" ") + (list.length > 8 ? " …" : "");
      const different = rows.filter(row => stateOf(row)?.state === "different").length;
      d.update({body: [K.propRow("Library", select), el("p", "Each component is saved as a draft with its symbol, footprint and 3D models. The project does not change."),
        ...(failures ? [K.notice({tone: "danger", live: true, title: WaffleI18n.plural(failures.length, "component") + " not added.", text: named(failures)})] : []),
        ...(unread.length ? [K.notice({tone: "warning", title: WaffleI18n.plural(unread.length, "component") + " in the library could not be read.", text: named(unread)})] : []),
        ...(absent.length ? [K.notice({tone: "warning", title: "The project names files that were not imported. Their parts are missing here, or incomplete.", text: absent.slice(0, 8).join(". ") + (absent.length > 8 ? " …" : "")})] : []),
        ...(different ? [K.notice({tone: "warning", text: WaffleI18n.plural(different, "component") + " already in the library with other contents. Adding one saves it there as a new revision."})] : []),
        table.table], actions: [{label: "Cancel", role: "dismiss"}, add], status: message ?? summary()});
      button();
    }
    function summary() {
      const check = rows.filter(row => row.problem).length, same = rows.filter(row => stateOf(row)?.state === "same").length;
      return [WaffleI18n.plural(rows.length, "component"), check && check.toLocaleString("en") + " to check", same && same.toLocaleString("en") + " in the library already"].filter(Boolean).join(" · ");
    }
    function button() {
      const chosen = table.chosen().length;
      add.button.textContent = "Add " + WaffleI18n.plural(chosen, "component"); add.button.disabled = !states || !chosen;
    }
    function report(e) {
      if (d.open) paint(e?.name === "AbortError" ? undefined : K.statusLine(e.message, {tone: "danger"}));
    }
    // What the library in the list has of these. My library may not be there yet: everything is new to it.
    async function pick(id) {
      const mine = ++turn; lib = states = null; untick(); paint(id ? "Reading the library…" : undefined);
      if (!id) return;
      try {
        const opened = await F().openFolder(id, {signal});
        if (mine !== turn || !d.open) return;
        if (!opened && id !== first) { select.value = first; return pick(first); }
        if (opened) {
          if (![...select.options].some(o => o.value === opened.folder)) select.add(new Option(opened.name, opened.folder), select.options.length - 1);
          select.value = opened.folder;
        }
        const found = await compared(opened);
        if (mine !== turn || !d.open) return;
        lib = opened; states = found; paint();
      } catch (e) { if (mine === turn) report(e); }
    }
    const compared = opened => WaffleLibraryHarvest.compare(model.library, pairing.rows, async id => opened && S().held(opened, id) ? S().load(opened, id) : null);
    async function save() {
      const chosen = table.chosen(), from = document.activeElement, heard = new Set(), cancel = new AbortController(), line = K.statusLine("");
      signal.addEventListener("abort", () => cancel.abort(), {once: true});
      // The list and the ticks stay as they are until this is done.
      select.disabled = table.table.inert = true;
      const done = (async () => {
        if (!lib) {
          const made = await F().openFolder(select.value, {create: true, signal: cancel.signal}), found = await compared(made);
          lib = made; states = found;
          if (chosen.some(def => found.get(def.id).state !== "new")) { untick(); throw Error("The library changed since this window opened. Review the components again."); }
        }
        return S().saveAll(lib, chosen.map(def => ({...def, id: states.get(def.id).id})), model, {signal: cancel.signal, progress: (at, total) => heard.forEach(f => f({done: at, total}))});
      })();
      d.update({status: line});
      K.jobProgress(line, {done, subscribe: f => { heard.add(f); f({done: 0, total: chosen.length}); }, cancel: () => cancel.abort()}, () => "Adding components", from);
      let saved;
      try { saved = await done; } catch (e) { report(e); return false; }
      const added = saved.filter(row => !row.error).length, name = lib.name, note = saved.find(row => row.note)?.note;
      const refused = saved.flatMap((row, i) => row.error ? [{name: chosen[i].name, message: row.error.message}] : []);
      host.info(WaffleI18n.plural(added, "component") + " added to " + name + " as drafts." + (refused.length ? " " + WaffleI18n.plural(refused.length, "component") + " could not be added." : "") + (note ? " " + note : ""));
      if (!d.open) return true;
      if (refused.length || saved.length < chosen.length) {
        failures = refused.length ? refused : null;
        await pick(lib.folder); return false;
      }
      WaffleLibraryDockUI.openWorkspace(null, S().library(lib.folder));
    }
    pick(select.value);
  }
  WaffleNavCommon.ready(host => host.registerAction("library-harvest", () => open(host).catch(e => host.info(e.message))));
  return Object.freeze({open, source});
})();
