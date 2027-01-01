"use strict";
// Add components of an imported project to a library… (command library-harvest): every component of the project, as its
// original files have it (library-harvest.js), reviewed and then saved as separate files in a library folder. The project
// itself is only read.
globalThis.WaffleLibraryHarvestUI = (() => {
  const F = () => WaffleLibrarySourcesUI, S = () => WaffleLibrarySources, el = (...a) => WaffleNavCommon.el(...a);
  const TITLE = "Add components to a library", TRANSLATORS = new Set(["altium"]);
  // The import in front, or the project's last one.
  function source(host) {
    const R = globalThis.WaffleImportReports;
    return [R?.recent(host.currentId()), ...(R?.retained() || []).reverse()].find(e => e?.adopted && TRANSLATORS.has(e.report?.translator) && (e.index || e.provenance?.files?.length));
  }
  // A pad 0 without a pin is a mounting or shield pad, as Altium numbers it.
  const problems = row => row.missing ? [row.missing === "footprint" ? "No footprint" : "No symbol"] :
    row.noPad.length || row.noPin.some(number => number !== "0") ? WaffleLibraryPairing.mismatches(row) : [];
  // A component of the library that somebody has taken further than a draft goes back to one.
  const approved = ({there} = {}) => there?.state && there.state !== "draft" ? there.state : there?.verified ? "verified" : "";
  // One badge says what a component is to the library in the list; the reasons after it say why. In the order of the list.
  const STATUS = [["Cannot be added", "danger"], ["Could not be read", "danger"], ["Different", "warning"], ["Similar", "warning"], ["Incomplete", "warning"], ["Complete", "success"], ["In the library"]];
  const rank = (row, at) => at?.state === "same" ? 6 : row.refused.length ? 0 : at?.state === "unread" ? 1 : at?.state === "different" ? 2 : at?.like ? 3 : row.problems.length ? 4 : 5;
  const reasons = (row, at) => [...(at?.state !== "same" ? row.refused : []), ...(at?.message ? ["Its file in the library is damaged"] : []),
    ...(approved(at) ? [approved(at).replace(/^./, c => c.toUpperCase()) + " there; goes back to draft"] : []), ...row.problems, ...WaffleLibraryHarvest.remarks(row, at)];
  async function open(host) {
    const entry = source(host), K = WaffleUIKit;
    if (!entry) {
      const load = K.button("Import Altium project or document…", {run: () => { none.close(); host.act("import-altium"); }});
      const none = WaffleShell.dialog({title: TITLE, body: [K.empty({title: "No Altium project", text: "Import an Altium project to add its components to a library.", actions: [load]})], actions: [{label: "Close", role: "dismiss"}]});
      return none;
    }
    if (!F().canSave()) { host.info("Library folders are unavailable here. Use the desktop app, or a browser that can open folders."); return null; }
    const stop = new AbortController(), {signal} = stop;
    const d = WaffleShell.dialog({title: TITLE, size: "large", height: 640, labelWidth: 120, onClose: () => stop.abort(), body: []});
    (async function read() {
      d.update({body: [K.progress({label: "Reading the components from the original files"})], actions: [{label: "Cancel", role: "dismiss"}]});
      try {
        const files = await WaffleProjectArchiveUI.importedFiles(entry, {host, signal});
        const harvest = await WaffleTranslatorClient.import(files, {translator: entry.report.translator, role: "harvest", signal});
        if (d.open) review(host, d, harvest, signal);
      } catch (e) {
        if (d.open) d.update({body: [K.notice({tone: "danger", live: true, title: "The components could not be read.", text: e.message, actions: [K.button("Try again", {size: "sm", run: read})]})], actions: [{label: "Close", role: "primary"}]});
      }
    })();
    return d;
  }
  function review(host, d, {model, provenance: {pairing, absent = []}}, signal) {
    // My library where the app has one; else nothing, until a folder is chosen.
    const K = WaffleUIKit, folders = F().writableFolders(), personal = !!globalThis.WaffleHost?.personalLibraryFolder, first = personal ? folders[0][0] : "";
    // What a library would refuse is said here, not after Add.
    const refusal = def => [...new Set(WaffleLibrary.validateDef(def, {footprintWarnings: false}).errors.map(text => text.replace(/\.$/, "")))];
    const rows = model.library.map((def, i) => ({def, ...pairing.rows[i], label: def.name + ", " + pairing.rows[i].refs[0], refused: refusal(def), problems: problems(pairing.rows[i])}));
    let lib = null, states = null, table, turn = 0, failures = null;
    const select = K.select(personal ? folders : [["", "Choose a library"], ...folders], {label: "Library", onChange: pick});
    const add = {label: "Add components", role: "primary", run: save};
    // A tick is for what the library in the list has.
    const untick = () => { for (const row of rows) row.touched = false; };
    const stateOf = row => states?.get(row.def.id);
    function paint(message) {
      select.disabled = false;
      for (const row of rows) {
        const state = stateOf(row)?.state;
        row.disabled = !state || row.refused.length > 0 || state === "same" || state === "unread";
        if (!row.touched) row.checked = !row.disabled && state === "new" && !row.problems.length && !stateOf(row).like;
      }
      if (states || !table) rows.sort((a, b) => rank(a, stateOf(a)) - rank(b, stateOf(b)));
      table = F().componentTable(["Component", "Parts", "Value", "Footprint", "Status"], rows, row => {
        const many = row.refs.length > 3, parts = el("td", many ? row.refs[0] + " and " + (row.refs.length - 1).toLocaleString("en") + " more" : row.refs.join(", ")), at = stateOf(row), why = reasons(row, at);
        if (many) parts.title = row.refs.join(", ");
        return [el("td", row.def.name), parts, el("td", row.def.value || "—"), el("td", row.def.footprintName || "—"), F().statusCell(STATUS[rank(row, at)], why, at?.message && [at.message, ...why.slice(1)].join(". "))];
      }, changed => { for (const row of changed) row.touched = true; button(); d.update({status: summary()}); });
      table.table.classList.add("lib-harvest");
      const some = (list, text) => [...list.slice(0, 8).map(text), ...(list.length > 8 ? ["And " + (list.length - 8).toLocaleString("en") + " more"] : [])];
      // One notice at a time; what just failed comes first.
      const notice = failures ? K.notice({tone: "danger", live: true, title: WaffleI18n.plural(failures.length, "component") + (failures.length === 1 ? " was" : " were") + " not added.", items: some(failures, f => f.name + ": " + f.message)}) :
        absent.length ? K.notice({tone: "warning", title: WaffleI18n.plural(absent.length, "file") + " of the project " + (absent.length === 1 ? "was" : "were") + " not imported.", text: "Parts drawn only there are missing or incomplete: " + some(absent, f => f).join(", ") + "."}) : null;
      d.update({body: [K.propRow("Library", select), el("p", "Each component is saved as a draft with its symbol, footprint and 3D models. One that differs from the library's becomes a new revision there. The project does not change."),
        ...(notice ? [notice] : []),
        table.table], actions: [{label: "Cancel", role: "dismiss"}, add], status: message ?? summary()});
      button();
    }
    function summary() {
      if (!select.value) return "Choose a library to add components to.";
      if (states && !table.chosen().length && rows.some(row => !row.disabled)) return "Tick the components to add.";
      const counts = STATUS.map(([word], at) => [word, rows.filter(row => rank(row, stateOf(row)) === at).length]).filter(([, n]) => n);
      return [WaffleI18n.plural(rows.length, "component"), ...counts.map(([word, n]) => n.toLocaleString("en") + " " + word.toLowerCase())].join(" · ");
    }
    function button() {
      const chosen = table.chosen().length;
      add.button.textContent = chosen ? "Add " + WaffleI18n.plural(chosen, "component") : "Add components"; add.button.disabled = !states || !chosen;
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
