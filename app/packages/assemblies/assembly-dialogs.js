"use strict";
// All dialogs of the Assembly tab, plus Publish Interface (works from any board without opening the tab).
// Every edit goes through tab.edit (or one Waffle.editOrThrow in publish), so each dialog is 1 undo step.
//   addBoard(tab)  addPart(tab)  connect(tab, id?)  copyPairing(tab, mateId)  reviewUpdate(tab, sourceId)
//   contacts(tab, sourceId)  jointStatement(tab, instId, faceId)  locate(tab, sourceId)  release(tab)
//   releases(tab)  compareBuilds(tab, a, b)  publish(host)
globalThis.WaffleAssemblyDialogs = (() => {
  const G = globalThis, K = G.WaffleUIKit, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows;
  const Face = G.WaffleAssemblyFace, PS = G.WaffleProjectSession, I = G.WaffleI18n;
  const t = G.WaffleI18n.define({
    "assembly.dlg.add_board": "Add board or product",
    "assembly.dlg.add_part": "Add loose part",
    "assembly.dlg.connect": "Connect boards",
    "assembly.dlg.edit_connect": "Edit connection",
    "assembly.dlg.copy_pairing": "Copy pairing to other boards",
    "assembly.dlg.review_update": "Review update",
    "assembly.dlg.contacts": "Contacts and interfaces",
    "assembly.dlg.publish": "Publish interface",
    "assembly.dlg.joint": "Connector joint statement",
    "assembly.dlg.locate": "Locate board",
    "assembly.dlg.cancel": "Cancel",
    "assembly.dlg.add": "Add",
    "assembly.dlg.save": "Save",
    "assembly.dlg.connect_btn": "Connect",
    "assembly.dlg.choose_folder": "Choose folder…",
    "assembly.dlg.whole_product": "Whole product (nested)",
    "assembly.dlg.working": "Working design",
    "assembly.dlg.base": "Base design",
    "assembly.dlg.copies": "Copies",
    "assembly.dlg.supply": "Supply",
    "assembly.dlg.no_board_open": "Open a PCB document first to publish an interface.",
    "assembly.dlg.published": "Published interface {name}.",
    "assembly.dlg.harness": "Harness",
    "assembly.dlg.harness_name": "Harness name",
    "assembly.dlg.lead_length": "Lead length",
    "assembly.dlg.name": "Name",
    "assembly.dlg.length": "Length",
    "assembly.dlg.comment_ph": "Comment (e.g. 1k)",
    "assembly.dlg.part_comment": "Part comment",
    "assembly.dlg.mpn": "Part number",
    "assembly.dlg.mpn_short": "MPN",
    "assembly.dlg.part_mpn": "Part MPN",
    "assembly.dlg.part_qty": "Part quantity",
    "assembly.dlg.remove_part": "Remove part",
    "assembly.dlg.add_harness_part": "Add harness part",
    "assembly.dlg.select_project": "Select project…",
    "assembly.dlg.project": "Project",
    "assembly.dlg.board": "Board",
    "assembly.dlg.board_or_product": "Board or product",
    "assembly.dlg.revision": "Revision",
    "assembly.dlg.rev_status": "Rev {letter} ({status})",
    "assembly.dlg.rev_label": "Rev {letter}",
    "assembly.dlg.variant": "Variant",
    "assembly.dlg.made": "Made",
    "assembly.dlg.bought": "Bought",
    "assembly.dlg.not_supplied": "Not supplied",
    "assembly.dlg.manufacturer": "Manufacturer",
    "assembly.dlg.board_to_add": "Board to add",
    "assembly.dlg.pcb": "PCB",
    "assembly.dlg.choose_project_hint": "Choose a Waffle project to see its boards and revisions.",
    "assembly.dlg.choose_project_err": "Choose a project first.",
    "assembly.dlg.loose_part": "Loose part",
    "assembly.dlg.quantity": "Quantity",
    "assembly.dlg.comment": "Comment",
    "assembly.dlg.installed_base": "Installed in base",
    "assembly.dlg.installed_base_cb": "Installed in base design",
    "assembly.dlg.at_connection": "At connection",
    "assembly.dlg.none": "None",
    "assembly.dlg.thickness": "Thickness",
    "assembly.dlg.enter_part_name": "Enter a name for the part.",
    "assembly.dlg.from": "From",
    "assembly.dlg.to": "To",
    "assembly.dlg.end_n": "End {n}",
    "assembly.dlg.cable": "Cable",
    "assembly.dlg.direct": "Direct",
    "assembly.dlg.from_contact": "From contact",
    "assembly.dlg.to_contact": "To contact",
    "assembly.dlg.through_part": "Through part",
    "assembly.dlg.remove_pair": "Remove pair",
    "assembly.dlg.add_pin_pair": "Add pin pair",
    "assembly.dlg.mounted_board": "Mounted board",
    "assembly.dlg.neither": "Neither",
    "assembly.dlg.from_is_to": "From part is To board",
    "assembly.dlg.to_is_from": "To part is From board",
    "assembly.dlg.ends": "Ends",
    "assembly.dlg.from_board": "From board",
    "assembly.dlg.from_conn": "From connector",
    "assembly.dlg.to_board": "To board",
    "assembly.dlg.to_conn": "To connector",
    "assembly.dlg.conn_name": "Connection name",
    "assembly.dlg.pairs": "Pairs",
    "assembly.dlg.pair_by_name": "Pair by name",
    "assembly.dlg.pair_by_pos": "By position",
    "assembly.dlg.clear_pins": "Clear pins",
    "assembly.dlg.end_board": "End {n} board",
    "assembly.dlg.end_conn": "End {n} connector",
    "assembly.dlg.remove_end": "Remove end",
    "assembly.dlg.socket": "Socket",
    "assembly.dlg.side": "Side",
    "assembly.dlg.this_face": "This face",
    "assembly.dlg.other_face": "Other face",
    "assembly.dlg.contact_1": "Pin 1",
    "assembly.dlg.marked_edge": "Marked edge",
    "assembly.dlg.other_edge": "Other edge",
    "assembly.dlg.distance": "Distance",
    "assembly.dlg.add_socket": "Add socket",
    "assembly.dlg.preview_ok": "Wiring matches across all connected pins.",
    "assembly.dlg.preview_unavailable": "Cable preview is not available for these connectors.",
    "assembly.dlg.search_pads": "Search pads",
    "assembly.dlg.all_components": "All components",
    "assembly.dlg.select_all": "Select all",
    "assembly.dlg.select_none": "Select none",
    "assembly.dlg.pub_conn_dlg": "Publish a connector",
    "assembly.dlg.run_name": "Run name",
    "assembly.dlg.cable_name": "Cable name",
    "assembly.dlg.buy": "Buy",
    "assembly.dlg.parts": "Parts",
    "assembly.dlg.to_drawing": "To drawing",
    "assembly.dlg.ready_made": "Ready",
    "assembly.dlg.wires": "Wires",
    "assembly.dlg.add_wire": "Add wire",
    "assembly.dlg.clear_wires": "Clear",
    "assembly.dlg.remove_wire": "Remove wire",
    "assembly.dlg.not_connected": "Not connected",
    "assembly.dlg.wire_contact": "Wire {w} end {e} contact",
    "assembly.dlg.joined_by": "Joined by",
    "assembly.dlg.conn_kind": "Connection kind",
    "assembly.dlg.touching": "Touching",
    "assembly.dlg.ribbon": "Ribbon",
    "assembly.dlg.ffc": "FFC",
    "assembly.dlg.table": "Table",
    "assembly.dlg.need_two_boards": "Add at least two boards before connecting them.",
    "assembly.dlg.preview_pair": "Connector pairing preview",
    "assembly.dlg.preview_cable": "Cable preview",
    "assembly.dlg.choose_conn_first": "Choose a connection first.",
    "assembly.dlg.target_conns": "Target connections",
    "assembly.dlg.target_n": "Target {n}",
    "assembly.dlg.choose_target_err": "Select at least one target connection.",
    "assembly.dlg.add_target": "Add target",
    "assembly.dlg.remove_target": "Remove target",
    "assembly.dlg.copy_pairing_btn": "Copy pairing",
    "assembly.dlg.connector": "Connector",
    "assembly.dlg.joint_note": "State where the mating partner arrives and how much play is allowed. Waffle asks and never guesses silently.",
    "assembly.dlg.opening_dir": "Opening direction",
    "assembly.dlg.dir_top": "Away from top (+Z)",
    "assembly.dlg.dir_bot": "Away from bottom (-Z)",
    "assembly.dlg.dir_right": "Right (+X)",
    "assembly.dlg.dir_left": "Left (-X)",
    "assembly.dlg.dir_up": "Up (+Y)",
    "assembly.dlg.dir_down": "Down (-Y)",
    "assembly.dlg.mating_dist": "Mating distance",
    "assembly.dlg.play_nearer": "Play nearer",
    "assembly.dlg.play_farther": "Play farther",
    "assembly.dlg.play_beside": "Play beside",
    "assembly.dlg.allowed_bend": "Allowed bend",
    "assembly.dlg.valid_dist": "Enter a valid mating distance.",
    "assembly.dlg.choose_board_update": "Choose a board to update.",
    "assembly.dlg.accept_selected": "Accept for selected boards",
    "assembly.dlg.boards": "Boards",
    "assembly.dlg.accept": "Accept",
    "assembly.dlg.now_rev": "Now {rev}",
    "assembly.dlg.change_to": "Change to",
    "assembly.dlg.used_now": "{rev} (used now)",
    "assembly.dlg.comparing": "Comparing revisions…",
    "assembly.dlg.changed_contacts": "Changed contacts",
    "assembly.dlg.no_contact_changes": "No contact changes.",
    "assembly.dlg.new_problems": "New problems",
    "assembly.dlg.no_new_problems": "No new problems.",
    "assembly.dlg.resolved_problems": "Resolved problems",
    "assembly.dlg.also_differs": "Also differs in: {list}",
    "assembly.dlg.accept_for": "Accept for…",
    "assembly.dlg.keep_rev": "Keep {rev}",
    "assembly.dlg.accept_rev": "Accept {rev}",
    "assembly.dlg.only_this_changes": "Only this product changes. No child project is written.",
    "assembly.dlg.col_include": "Include",
    "assembly.dlg.col_role": "Role",
    "assembly.dlg.col_required": "Required",
    "assembly.dlg.col_pad_net": "Pad / Net",
    "assembly.dlg.no_pads": "No plated pads or lands found on this board.",
    "assembly.dlg.iface_name": "Interface name",
    "assembly.dlg.publish_btn": "Publish",
    "assembly.dlg.board_changed": "The board changed. Open Publish interface again.",
    "assembly.dlg.add_board_first": "Add a board first.",
    "assembly.dlg.pub_conn_title": "Publish a connector of this product",
    "assembly.dlg.pub_conn_note": "Products that contain this product connect to this published connector.",
    "assembly.dlg.pub_conn_label": "Published connector name",
    "assembly.dlg.installed_board": "Installed board",
    "assembly.dlg.choose_conn_err": "Choose a connector.",
    "assembly.dlg.product_contacts": "Product-side contacts",
    "assembly.dlg.no_contacts": "No contacts found.",
    "assembly.dlg.choose_locate": "Choose a board to locate.",
    "assembly.dlg.locate_desktop": "open a saved project folder on desktop to choose another folder."
  });

  const plural = (n, one, many) => I.plural(n, one, many);
  const revText = r => !r || r === "working" ? t("assembly.dlg.working") : t("assembly.dlg.rev_label", {letter: r.letter || "?"});
  const small = (label, opts = {}) => K.button(label, {size: "sm", variant: "quiet", ...opts});
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, {numeric: true});
  const boardInterfaces = (tab, instId) =>
    tab.state.boards.find(x => x.instance === instId)?.interfaces
    || tab.state.report?.modules?.find(m => m.instance === instId)?.interfaces
    || [];
  const metaOf = (...kids) => {
    const list = kids.filter(Boolean);
    if (!list.length) return null;
    const span = K.el("span", "ui-row-meta");
    list.forEach((k, i) => { if (i) span.append(typeof k === "string" && typeof list[i - 1] === "string" ? " · " : " "); span.append(k); });
    return span;
  };

  async function runChecked(d, fn) {
    const report = msg => d?.update?.({status: K.statusLine(msg, {tone: "danger"})});
    try {
      return await fn();
    } catch (err) {
      if (err?.name === "AbortError") return false;
      report(err?.message || String(err));
      return false;
    }
  }

  // ------------------------------------------------------------------ Single-owner harness editor (editor-contract §7)
  function harness(initial, onChange) {
    const draft = initial ? JSON.parse(JSON.stringify(initial)) : {name: "Lead", parts: []};
    if (!Array.isArray(draft.parts)) draft.parts = [];
    const box = K.el("div", "asm-dlg-col");
    const nameField = K.field({value: draft.name || "Lead", label: t("assembly.dlg.harness_name"), onInput: v => { draft.name = v; onChange(draft); }});
    const lenField = K.field({type: "number", value: draft.length != null ? String(draft.length) : "", unit: "mm", label: t("assembly.dlg.lead_length")});
    const lenIn = lenField.querySelector("input") || lenField; lenIn.step = "any"; lenIn.min = "0";
    lenIn.addEventListener("change", () => {
      const n = lenIn.value.trim() === "" ? undefined : Number(lenIn.value);
      if (n === undefined) delete draft.length; else if (Number.isFinite(n) && n > 0) draft.length = n;
      onChange(draft);
    });
    const partsBox = K.el("div", "asm-dlg-col");
    function paintParts() {
      K.keepFocus(partsBox, () => {
        partsBox.replaceChildren(...draft.parts.map((p, idx) => {
          const row = K.el("div", "asm-pair-row");
          row.dataset.key = "hp:" + p.id;
          const qty = K.stepper({value: p.quantity || 1, min: 1, max: 999, label: t("assembly.dlg.part_qty"), onChange: v => {
            const n = Number(v);
            if (Number.isInteger(n) && n >= 1) { p.quantity = n; onChange(draft); }
          }});
          row.append(
            K.field({value: p.comment || "", placeholder: t("assembly.dlg.comment_ph"), label: t("assembly.dlg.part_comment"), onInput: v => { p.comment = v; onChange(draft); }}),
            K.field({value: p.mpn || "", placeholder: t("assembly.dlg.mpn_short"), label: t("assembly.dlg.part_mpn"), onInput: v => { p.mpn = v; onChange(draft); }}),
            qty,
            K.iconButton("close", t("assembly.dlg.remove_part"), {size: "sm", run: () => { draft.parts.splice(idx, 1); paintParts(); onChange(draft); }})
          );
          return row;
        }));
      });
    }
    paintParts();
    const addBtn = small(t("assembly.dlg.add_harness_part"), {run: () => { draft.parts.push({id: G.WaffleUUID.next(), comment: "", footprint: "", mpn: "", manufacturer: "", quantity: 1}); paintParts(); onChange(draft); }});
    box.append(K.section(t("assembly.dlg.harness"), {actions: [addBtn]}, K.propRow(t("assembly.dlg.name"), nameField), K.propRow(t("assembly.dlg.length"), lenField), partsBox));
    return {el: box, get: () => draft};
  }

  async function probeBoardContacts(tab, key, revision, pcb) {
    if (!key || !pcb) return [];
    try {
      const list = await tab.reader.ask("assembly.contacts", {key, revision, pcb, variant: null}, {signal: tab.signal});
      return Array.isArray(list) ? list.map((c, i) => ({id: c.ownerId + ":" + (c.terminal ?? i), name: c.ref ? `${c.ref}.${c.terminal || i + 1}` : "P" + (i + 1), at: c.at, fitted: c.fitted !== false})) : [];
    } catch { /* silent: probe */ return []; }
  }

  // ------------------------------------------------------------------ 1. Add Board / Sub-product
  function paintAddBoardPreview(previewBox, draft) {
    previewBox.replaceChildren();
    if (draft.project) {
      const boardObj = draft.pcb === null ? null : draft.choices?.boards?.find(b => b.id === draft.pcb);
      const boardName = draft.pcb === null ? t("assembly.dlg.whole_product") : (boardObj?.name || t("assembly.dlg.pcb"));
      Face.drawBoard(previewBox, {
        title: draft.name || draft.project.name,
        subtitle: boardName + " · " + revText(draft.revision),
        size: boardObj?.size || [100, 60],
        outline: boardObj?.outline || null,
        contacts: draft.contacts
      });
    } else previewBox.append(K.statusLine(t("assembly.dlg.choose_project_hint")));
  }

  function paintAddBoardForm(formBox, previewBox, {tab, known, draft, room, inspectChosen, loadRevisionChoices, bumpSeq, paint}) {
    K.keepFocus(formBox, () => {
      const projOpts = [["", t("assembly.dlg.select_project")], ...known.map(p => [p.id, p.name + (p.path ? " (" + p.path + ")" : "")])];
      const projSel = K.select(projOpts, {value: draft.project?.id || "", label: t("assembly.dlg.project"), onChange: id => { const p = known.find(x => x.id === id); if (p) void inspectChosen(p, false); }});
      projSel.dataset.key = "add-project";
      const nameField = K.field({value: draft.name, label: t("assembly.dlg.name"), onInput: v => { draft.name = v; draft.nameEdited = v.trim().length > 0; paintAddBoardPreview(previewBox, draft); }});
      nameField.dataset.key = "add-name";
      const boards = draft.choices?.boards || [], revs = draft.choices?.revisions || [], vars = draft.choices?.variants || [];
      const boardSel = K.select([...boards.map(b => [b.id, b.name]), ["@product", t("assembly.dlg.whole_product")]], {
        value: draft.pcb ?? "@product", label: t("assembly.dlg.board_or_product"),
        onChange: v => {
          draft.pcb = v === "@product" ? null : v;
          const seq = bumpSeq();
          if (draft.pcb && draft.key) void probeBoardContacts(tab, draft.key, draft.revision, draft.pcb).then(c => { if (seq === bumpSeq(0) && !tab.signal.aborted) { draft.contacts = c; paintAddBoardPreview(previewBox, draft); } });
          else { draft.contacts = []; paintAddBoardPreview(previewBox, draft); }
        }
      });
      boardSel.dataset.key = "add-board";
      const revSel = K.select([...revs.map(r => [r.id, t("assembly.dlg.rev_status", {letter: r.letter, status: r.status})]), ["working", t("assembly.dlg.working")]], {
        value: draft.revision === "working" ? "working" : (draft.revision?.id || "working"), label: t("assembly.dlg.revision"),
        onChange: id => {
          draft.revision = id === "working" ? "working" : revs.find(r => r.id === id) || "working";
          void loadRevisionChoices(draft.revision, bumpSeq());
        }
      });
      revSel.dataset.key = "add-rev";
      const copiesStep = K.stepper({value: draft.copies, min: 1, max: room, label: t("assembly.dlg.copies"), onChange: v => {
        const n = Number(v);
        if (Number.isInteger(n) && n >= 1) draft.copies = Math.min(room, n);
      }});
      if (copiesStep.input) copiesStep.input.dataset.key = "add-copies";
      const supplySeg = K.segmented([["made", t("assembly.dlg.made")], ["bought", t("assembly.dlg.bought")], ["none", t("assembly.dlg.not_supplied")]], {
        value: draft.supply, size: "sm", label: t("assembly.dlg.supply"), onChange: v => { draft.supply = v; paint(); }
      });
      supplySeg.dataset.key = "add-supply";
      const rows = [
        K.propRow(t("assembly.dlg.project"), projSel),
        K.propRow(t("assembly.dlg.name"), nameField),
        K.propRow(t("assembly.dlg.board"), boardSel),
        K.propRow(t("assembly.dlg.revision"), revSel),
        ...(vars.length ? [K.propRow(t("assembly.dlg.variant"), K.select([["", t("assembly.dlg.base")], ...vars.map(v => [v.id, v.name])], {value: draft.variant || "", label: t("assembly.dlg.variant"), onChange: v => { draft.variant = v || null; }}))] : []),
        K.propRow(t("assembly.dlg.copies"), copiesStep),
        K.propRow(t("assembly.dlg.supply"), supplySeg)
      ];
      if (draft.supply === "bought") rows.push(
        K.propRow(t("assembly.dlg.mpn"), K.field({value: draft.bought.mpn, label: t("assembly.dlg.mpn"), onInput: v => { draft.bought.mpn = v; }})),
        K.propRow(t("assembly.dlg.manufacturer"), K.field({value: draft.bought.manufacturer, label: t("assembly.dlg.manufacturer"), onInput: v => { draft.bought.manufacturer = v; }}))
      );
      formBox.replaceChildren(K.section(t("assembly.dlg.board_to_add"), {actions: [small(t("assembly.dlg.choose_folder"), {run: () => void inspectChosen(null, true)})]}, ...rows));
    });
    paintAddBoardPreview(previewBox, draft);
  }

  async function addBoard(tab) {
    const {model} = tab.state, room = Math.max(1, S.LIMIT.instance - model.instances.size);
    const known = typeof tab.reader.projects === "function" ? [...((await tab.reader.projects().catch(() => { /* silent: probe */ return []; })) || [])] : [];
    const draft = {project: known[0] || null, key: null, workingKey: null, choices: null, contacts: [], name: "", nameEdited: false, pcb: null, revision: "working", variant: null, copies: 1, supply: "made", bought: {comment: "", mpn: "", manufacturer: ""}};
    const formBox = K.el("div", "asm-dlg-col"), previewBox = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(formBox, previewBox);
    let inspectSeq = 0;
    const bumpSeq = (d = 1) => (inspectSeq += d);

    async function loadRevisionChoices(rev, seq) {
      if (!draft.project) return;
      const isWorking = rev === "working", keepProduct = draft.pcb === null && draft.choices != null;
      let key = isWorking ? draft.workingKey : null;
      if (!isWorking && typeof tab.reader.offer === "function") {
        try {
          const offered = await tab.reader.offer({project: draft.project}, {revision: rev, signal: tab.signal});
          if (seq !== inspectSeq || tab.signal.aborted) return;
          key = offered?.key || draft.workingKey;
        } catch { /* silent: probe */ key = draft.workingKey; }
      }
      if (!key) key = draft.key;
      if (!key) return;
      draft.key = key;
      try {
        const nextChoices = await tab.reader.ask("assembly.choices", {key, revision: isWorking ? "working" : rev}, {signal: tab.signal});
        if (seq !== inspectSeq || tab.signal.aborted) return;
        draft.choices = nextChoices;
        const bIds = (nextChoices.boards || []).map(b => b.id);
        if (!keepProduct && (draft.pcb === null || !bIds.includes(draft.pcb))) draft.pcb = bIds.length ? bIds[0] : null;
        const vIds = (nextChoices.variants || []).map(v => v.id);
        if (draft.variant && !vIds.includes(draft.variant)) draft.variant = null;
        draft.contacts = draft.pcb ? await probeBoardContacts(tab, key, isWorking ? "working" : rev, draft.pcb) : [];
      } catch { /* silent: probe */ draft.contacts = []; }
      if (seq === inspectSeq && !tab.signal.aborted) paint();
    }

    async function inspectChosen(proj, fromChoose = false) {
      const seq = bumpSeq();
      if (typeof tab.reader.offer === "function") {
        let offered;
        try { offered = await tab.reader.offer(fromChoose ? {choose: true} : {project: proj}, {revision: "working", signal: tab.signal}); }
        catch { /* silent: probe */ return; }
        if (!offered || seq !== inspectSeq || tab.signal.aborted) return;
        draft.project = offered.project; draft.key = offered.key; draft.workingKey = offered.key;
        if (!known.some(p => p.id === offered.project.id)) known.push(offered.project);
      } else {
        draft.project = proj;
        const src = [...model.sources.values()].find(s => s.project.id === proj?.id);
        draft.key = draft.workingKey = src ? G.WaffleAssemblyTree.keyOf(src) : null;
      }
      if (!draft.nameEdited && draft.project?.name) draft.name = draft.project.name;
      draft.pcb = null; draft.variant = null; draft.contacts = [];
      if (draft.workingKey) {
        try {
          const workingChoices = await tab.reader.ask("assembly.choices", {key: draft.workingKey, revision: "working"}, {signal: tab.signal});
          if (seq !== inspectSeq || tab.signal.aborted) return;
          draft.choices = workingChoices;
          const rels = (workingChoices.revisions || []).filter(r => r.status === "released");
          draft.revision = rels.length ? rels[rels.length - 1] : "working";
          draft.pcb = workingChoices.boards?.length ? workingChoices.boards[0].id : null;
          if (draft.revision !== "working") {
            await loadRevisionChoices(draft.revision, seq);
            return;
          }
          draft.contacts = draft.pcb ? await probeBoardContacts(tab, draft.workingKey, "working", draft.pcb) : [];
        } catch { /* silent: probe */ draft.choices = null; }
      }
      if (seq === inspectSeq && !tab.signal.aborted) paint();
    }

    const paint = () => paintAddBoardForm(formBox, previewBox, {tab, known, draft, room, inspectChosen, loadRevisionChoices, bumpSeq, paint});
    paint();
    if (draft.project) void inspectChosen(draft.project, false);

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_board"), size: "large", labelWidth: 96, body: [wrap],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.add"), role: "primary", run: d => runChecked(d, async () => {
          if (!draft.project?.id) throw Error(t("assembly.dlg.choose_project_err"));
          const base = (draft.name || draft.project.name || t("assembly.dlg.board")).trim();
          const rev = draft.revision === "working" ? "working" : {id: draft.revision.id, root: draft.revision.root, letter: draft.revision.letter};
          const edits = Array.from({length: draft.copies}, (_, k) => ({
            op: "add_board", name: draft.copies > 1 ? `${base} ${k + 1}` : base,
            project: {id: draft.project.id, name: draft.project.name, path: draft.project.path || ""},
            pcb: draft.pcb, revision: rev, variant: draft.variant,
            ...(draft.supply !== "made" && {supply: draft.supply}),
            ...(draft.supply === "bought" && (draft.bought.mpn || draft.bought.manufacturer) && {bought: {...draft.bought}})
          }));
          changed = await tab.edit(edits);
          return changed;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 2. Add Loose Part (W8)
  async function addPart(tab) {
    const draft = {name: "", quantity: 1, comment: "", footprint: "", mpn: "", manufacturer: "", installed: true, on: "", thickness: ""};
    const mates = [...tab.state.model.mates.values()].sort(byName);
    const body = K.section(t("assembly.dlg.loose_part"), {},
      K.propRow(t("assembly.dlg.name"), K.field({value: "", label: t("assembly.dlg.name"), onInput: v => { draft.name = v; }})),
      K.propRow(t("assembly.dlg.quantity"), K.stepper({value: 1, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.dlg.quantity"), onChange: v => {
        const n = Number(v);
        if (Number.isInteger(n) && n >= 1) draft.quantity = n;
      }})),
      K.propRow(t("assembly.dlg.comment"), K.field({value: "", label: t("assembly.dlg.comment"), onInput: v => { draft.comment = v; }})),
      K.propRow(t("assembly.dlg.mpn"), K.field({value: "", label: t("assembly.dlg.mpn"), onInput: v => { draft.mpn = v; }})),
      K.propRow(t("assembly.dlg.manufacturer"), K.field({value: "", label: t("assembly.dlg.manufacturer"), onInput: v => { draft.manufacturer = v; }})),
      K.propRow(t("assembly.dlg.installed_base"), K.checkbox(t("assembly.dlg.installed_base_cb"), {checked: true, onChange: c => { draft.installed = c; }})),
      ...(mates.length ? [K.propRow(t("assembly.dlg.at_connection"), K.select([["", t("assembly.dlg.none")], ...mates.map(m => [m.id, m.name])], {value: "", label: t("assembly.dlg.at_connection"), onChange: v => { draft.on = v; }}))] : []),
      K.propRow(t("assembly.dlg.thickness"), K.field({type: "number", value: "", unit: "mm", label: t("assembly.dlg.thickness"), onInput: v => { draft.thickness = v; }}))
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_part"), size: "medium", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.add"), role: "primary", run: d => runChecked(d, async () => {
          if (!draft.name.trim()) throw Error(t("assembly.dlg.enter_part_name"));
          const thick = draft.thickness.trim() ? Number(draft.thickness) : undefined;
          changed = await tab.edit([{
            op: "add_part", name: draft.name.trim(), quantity: draft.quantity,
            part: {comment: draft.comment.trim() || draft.name.trim(), footprint: draft.footprint, mpn: draft.mpn.trim(), manufacturer: draft.manufacturer.trim()},
            ...(draft.installed ? {} : {installed: false}), ...(draft.on ? {on: draft.on} : {}),
            ...(Number.isFinite(thick) && thick > 0 ? {thickness: thick} : {})
          }]);
          return changed;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 3. Connect (Touching / Wires / Ribbon / FFC / Table)
  function seedTableWires(tab, plugs) {
    const contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const lists = plugs.map(pl => contactsOf(pl.on));
    const minLen = lists.length ? Math.min(...lists.map(l => l.length)) : 0;
    if (!minLen) return [];
    const byNameMaps = lists.slice(1).map(l => new Map(l.map(c => [c.name.toLowerCase(), c.name])));
    const named = [];
    for (const c of lists[0]) {
      if (byNameMaps.every(m => m.has(c.name.toLowerCase()))) {
        const w = {[plugs[0].id]: c.name};
        for (let i = 1; i < plugs.length; i++) w[plugs[i].id] = byNameMaps[i - 1].get(c.name.toLowerCase());
        named.push(w);
      }
    }
    if (named.length) return named;
    return Array.from({length: minLen}, (_, idx) => Object.fromEntries(plugs.map((pl, i) => [pl.id, lists[i][idx].name])));
  }

  function connectContactLabel(c) {
    const extra = [c.net, c.role].filter(Boolean).join(" · ");
    return extra ? `${c.name} (${extra})` : c.name;
  }

  function renderConnectPreview(rightCol, tab, draft, faceRef, previewCtl) {
    const seq = ++previewCtl.seq;
    const {model} = tab.state, contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    if (draft.kind === "touching" || draft.kind === "wires") {
      faceRef.current?.close?.(); faceRef.current = null; rightCol.replaceChildren();
      const fromC = contactsOf(draft.from), toC = contactsOf(draft.to);
      faceRef.current = Face.draw(rightCol, {
        sides: [
          {title: model.instances.get(draft.from[0])?.name || t("assembly.dlg.from"), up: "up", contacts: fromC.map(c => ({id: c.id, name: c.name, fitted: true, net: c.net}))},
          {title: model.instances.get(draft.to[0])?.name || t("assembly.dlg.to"), up: "down", contacts: toC.map(c => ({id: c.id, name: c.name, fitted: true, net: c.net}))}
        ],
        pairs: draft.pins.map(p => ({from: p.from, to: p.to, state: "joined", via: p.via ? draft.harness?.parts?.find(x => x.id === p.via)?.comment : undefined})),
        label: t("assembly.dlg.preview_pair")
      });
      return;
    }
    const plugs = draft.plugs.map((pl, i) => ({title: model.instances.get(pl.on[0])?.name || t("assembly.dlg.end_n", {n: i + 1}), face: draft.kind === "table" ? "" : (pl.face || "front")}));
    const paintStrip = (wires, ways, findings = []) => {
      faceRef.current?.close?.(); faceRef.current = null; rightCol.replaceChildren();
      const faultWires = new Set();
      for (const f of findings) {
        if (f.kind === "cable-wiring" || f.kind === "supply" || f.kind === "role-mismatch" || f.kind === "cable-changed") {
          for (const v of f.values || []) if (Number.isInteger(v)) faultWires.add(v);
        }
      }
      const badFindings = findings.filter(f => /^(?:error|fatal|warning)$/i.test(f.severity || "") && ["cable-wiring", "supply", "role-mismatch", "cable-changed", "cable-unknown", "cable-plug", "contact-open"].includes(f.kind));
      const drawnWires = wires.map((w, idx) => {
        const nets = (w.ends || []).map(e => e?.net).filter(Boolean);
        const netClash = nets.length >= 2 && new Set(nets).size > 1;
        const isFault = w.state === "open" || faultWires.has(w.wire ?? idx + 1) || (netClash && badFindings.length > 0);
        return {wire: w.wire ?? idx + 1, ends: w.ends || [], state: isFault ? "fault" : (w.state || "joined"), fault: isFault};
      });
      faceRef.current = Face.drawStrip(rightCol, {title: draft.name || t("assembly.dlg.cable"), kind: draft.kind, ways: Math.max(1, ways, drawnWires.length), plugs, wires: drawnWires, label: t("assembly.dlg.preview_cable")});
      if (badFindings.length) rightCol.append(K.notice({tone: badFindings.some(f => /^(?:error|fatal)$/i.test(f.severity || "")) ? "danger" : "warning", text: badFindings[0].text}));
      else if (drawnWires.length && drawnWires.every(w => w.state === "joined")) rightCol.append(K.statusLine(t("assembly.dlg.preview_ok"), {tone: "success"}));
    };

    // Evaluate real cable wiring through the worker (WaffleAssemblyCable) without clearing the current preview while pending.
    const previewEdits = buildConnectEdits(tab, model, draft, previewCtl.ex);
    const previewVariant = previewCtl.ex?.exRun?.choices?.[tab.state.variant?.id]?.cable ? null : (tab.state.variant?.id ?? null);
    if (typeof tab.reader?.ask === "function" && draft.plugs.every(pl => pl.on[0] && pl.on[1])) {
      void tab.reader.ask("assembly.preview", {product: tab.given(), variant: previewVariant, edits: previewEdits}, {signal: tab.signal}).then(res => {
        if (seq !== previewCtl.seq || tab.signal.aborted) return;
        if (Array.isArray(res?.wires) && res.wires.length) {
          paintStrip(res.wires, res.wires.length, res.findings || []);
        } else {
          const fallbackWays = draft.kind === "table" ? Math.max(1, (draft.tableWires || []).length) : Math.max(2, contactsOf(draft.plugs[0].on).length || 6);
          const fallbackWires = draft.kind === "table"
            ? (draft.tableWires || []).map((w, idx) => ({wire: idx + 1, state: "joined", ends: draft.plugs.map(pl => { const c = contactsOf(pl.on).find(x => x.name === w[pl.id]); return {name: w[pl.id] || "–", net: c?.net || ""}; })}))
            : Array.from({length: fallbackWays}, (_, w) => ({wire: w + 1, state: "unknown", ends: draft.plugs.map(pl => { const cs = contactsOf(pl.on), idx = pl.stripe === "last" ? cs.length - 1 - w : w, c = cs[idx]; return {name: c?.name || String(idx + 1), net: c?.net || ""}; })}));
          paintStrip(fallbackWires, fallbackWays, res?.findings || []);
        }
      }, err => {
        if (seq !== previewCtl.seq || tab.signal.aborted || err?.name === "AbortError") return;
        faceRef.current?.close?.(); faceRef.current = null; rightCol.replaceChildren();
        rightCol.append(K.notice({tone: "warning", text: err?.message || t("assembly.dlg.preview_unavailable")}));
      });
      return;
    }
    const ways = draft.kind === "table" ? Math.max(1, (draft.tableWires || []).length) : Math.max(2, contactsOf(draft.plugs[0].on).length || 6);
    const wires = draft.kind === "table"
      ? (draft.tableWires || []).map((w, idx) => ({wire: idx + 1, state: "joined", ends: draft.plugs.map(pl => ({name: w[pl.id] || "–"}))}))
      : Array.from({length: ways}, (_, w) => ({wire: w + 1, state: "joined", ends: draft.plugs.map(pl => { const cs = contactsOf(pl.on), idx = pl.stripe === "last" ? cs.length - 1 - w : w; return {name: cs[idx]?.name || String(idx + 1)}; })}));
    paintStrip(wires, ways, []);
  }

  function buildMateSection(tab, instances, draft, {pairByName, pairByPos, paint, paintPreview, harnessRef}) {
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
    const fromC = contactsOf(draft.from), toC = contactsOf(draft.to);
    const viaOptions = () => [["", t("assembly.dlg.direct")], ...(draft.harness?.parts || []).map(p => [p.id, p.comment || p.mpn || t("assembly.dlg.parts")])];
    const viaSelects = [];
    const refreshViaSelects = () => {
      const opts = viaOptions(), valid = new Set(opts.map(o => o[0]));
      for (const {sel, pin} of viaSelects) {
        if (pin.via && !valid.has(pin.via)) delete pin.via;
        sel.replaceChildren(...opts.map(([v, label]) => {
          const opt = K.el("option", null, label);
          opt.value = v;
          return opt;
        }));
        sel.value = pin.via || "";
      }
    };
    const pinBox = K.el("div", "asm-pin-scroll");
    draft.pins.forEach((p, idx) => {
      const row = K.el("div", "asm-pair-row");
      let viaCtrl = K.el("span");
      if (draft.kind === "wires") {
        const sel = K.select(viaOptions(), {value: p.via || "", label: t("assembly.dlg.through_part"), onChange: v => { if (v) p.via = v; else delete p.via; paintPreview(); }});
        viaSelects.push({sel, pin: p});
        viaCtrl = sel;
      }
      row.append(
        K.select(fromC.map(c => [c.id, connectContactLabel(c)]), {value: p.from, label: t("assembly.dlg.from_contact"), onChange: v => { p.from = v; paintPreview(); }}),
        K.select(toC.map(c => [c.id, connectContactLabel(c)]), {value: p.to, label: t("assembly.dlg.to_contact"), onChange: v => { p.to = v; paintPreview(); }}),
        viaCtrl,
        K.iconButton("close", t("assembly.dlg.remove_pair"), {size: "sm", run: () => { draft.pins.splice(idx, 1); paint(); }})
      );
      pinBox.append(row);
    });
    if (fromC.length && toC.length) pinBox.append(small(t("assembly.dlg.add_pin_pair"), {run: () => { draft.pins.push({from: fromC[0].id, to: toC[0].id}); paint(); }}));
    const extra = [];
    if (draft.kind === "touching") {
      extra.push(K.propRow(t("assembly.dlg.mounted_board"), K.select([["", t("assembly.dlg.neither")], ["from", t("assembly.dlg.from_is_to")], ["to", t("assembly.dlg.to_is_from")]], {value: draft.partIsBoard, label: t("assembly.dlg.mounted_board"), onChange: v => { draft.partIsBoard = v; }})));
    } else {
      harnessRef.current = harness(draft.harness, h => { draft.harness = h; refreshViaSelects(); paintPreview(); });
      extra.push(harnessRef.current.el);
    }
    return [
      K.section(t("assembly.dlg.ends"), {},
        K.propRow(t("assembly.dlg.from"), K.fieldWith(K.select(instOpts, {value: draft.from[0], label: t("assembly.dlg.from_board"), onChange: id => { draft.from = [id, firstFace(id)]; pairByName(); paint(); }}), K.select(faceOpts(draft.from[0]), {value: draft.from[1], label: t("assembly.dlg.from_conn"), onChange: id => { draft.from[1] = id; pairByName(); paint(); }}))),
        K.propRow(t("assembly.dlg.to"), K.fieldWith(K.select(instOpts, {value: draft.to[0], label: t("assembly.dlg.to_board"), onChange: id => { draft.to = [id, firstFace(id)]; pairByName(); paint(); }}), K.select(faceOpts(draft.to[0]), {value: draft.to[1], label: t("assembly.dlg.to_conn"), onChange: id => { draft.to[1] = id; pairByName(); paint(); }}))),
        K.propRow(t("assembly.dlg.name"), K.field({value: draft.name, placeholder: t("assembly.dlg.conn_name"), label: t("assembly.dlg.name"), onInput: v => { draft.name = v; }})),
        ...extra),
      K.section(t("assembly.dlg.pairs"), {count: draft.pins.length, actions: [small(t("assembly.dlg.pair_by_name"), {run: () => { pairByName(); paint(); }}), small(t("assembly.dlg.pair_by_pos"), {run: () => { pairByPos(); paint(); }}), small(t("assembly.dlg.clear_pins"), {run: () => { draft.pins = []; paint(); }})]}, pinBox)
    ];
  }

  function buildTableWiresSection(tab, draft, {paint, paintPreview}) {
    const contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const wireBox = K.el("div", "asm-pin-scroll");
    draft.tableWires.forEach((w, idx) => {
      const row = K.el("div", "asm-wire-row");
      draft.plugs.forEach((pl, pIdx) => {
        const opts = [["", t("assembly.dlg.not_connected")], ...contactsOf(pl.on).map(c => [c.name, connectContactLabel(c)])];
        if (w[pl.id] && !opts.some(o => o[0] === w[pl.id])) opts.push([w[pl.id], w[pl.id]]);
        row.append(K.select(opts, {value: w[pl.id] || "", label: t("assembly.dlg.wire_contact", {w: idx + 1, e: pIdx + 1}), onChange: v => {
          if (v) w[pl.id] = v; else delete w[pl.id];
          paintPreview();
        }}));
      });
      row.append(K.iconButton("close", t("assembly.dlg.remove_wire"), {size: "sm", run: () => { draft.tableWires.splice(idx, 1); paint(); }}));
      wireBox.append(row);
    });
    const addWire = () => {
      const w = {};
      draft.plugs.forEach(pl => {
        const list = contactsOf(pl.on);
        const used = new Set(draft.tableWires.map(x => x[pl.id]).filter(Boolean));
        const next = list.find(c => !used.has(c.name)) || list[0];
        if (next) w[pl.id] = next.name;
      });
      draft.tableWires.push(w);
      paint();
    };
    return K.section(t("assembly.dlg.wires"), {
      count: draft.tableWires.length,
      actions: [
        small(t("assembly.dlg.pair_by_name"), {run: () => { draft.tableWires = seedTableWires(tab, draft.plugs); paint(); }}),
        small(t("assembly.dlg.add_wire"), {run: addWire}),
        small(t("assembly.dlg.clear_wires"), {run: () => { draft.tableWires = []; paint(); }})
      ]
    }, wireBox);
  }

  function buildCableSection(tab, instances, draft, {paint, paintPreview}) {
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
    const twoEnds = draft.plugs.length === 2;
    const plugRows = draft.plugs.map((pl, idx) => {
      const r1 = K.el("div", "asm-plug-row");
      r1.append(
        K.select(instOpts, {value: pl.on[0], label: t("assembly.dlg.end_board", {n: idx + 1}), onChange: id => { pl.on = [id, firstFace(id)]; if (draft.kind === "table") draft.tableWires = seedTableWires(tab, draft.plugs); paint(); }}),
        K.select(faceOpts(pl.on[0]), {value: pl.on[1], label: t("assembly.dlg.end_conn", {n: idx + 1}), onChange: id => { pl.on[1] = id; if (draft.kind === "table") draft.tableWires = seedTableWires(tab, draft.plugs); paint(); }}),
        draft.plugs.length > 2 ? K.iconButton("close", t("assembly.dlg.remove_end"), {size: "sm", run: () => { draft.plugs.splice(idx, 1); draft.activePlug = Math.min(draft.activePlug, draft.plugs.length - 1); paint(); }}) : K.el("span")
      );
      return r1;
    });
    const endControls = [...plugRows];
    if (draft.kind !== "table") {
      if (twoEnds) {
        const lenVal = draft.plugs[0].along != null && draft.plugs[1].along != null ? Math.abs(draft.plugs[1].along - draft.plugs[0].along) : "";
        const lenField = K.field({type: "number", value: lenVal !== "" ? String(lenVal) : "", unit: "mm", label: t("assembly.dlg.length"), onInput: v => {
          const n = v.trim() === "" ? undefined : Number(v);
          if (n === undefined) { draft.plugs[0].along = undefined; draft.plugs[1].along = undefined; }
          else if (Number.isFinite(n) && n >= 0) { draft.plugs[0].along = 0; draft.plugs[1].along = n; }
        }});
        endControls.push(K.propRow(t("assembly.dlg.length"), lenField));
      }
      const activeIdx = Math.max(0, Math.min(draft.activePlug || 0, draft.plugs.length - 1));
      const activePl = draft.plugs[activeIdx];
      const sockOpts = draft.plugs.map((pl, i) => [String(i), tab.state.model.instances.get(pl.on[0])?.name || t("assembly.dlg.end_n", {n: i + 1})]);
      endControls.push(
        K.propRow(t("assembly.dlg.socket"), K.segmented(sockOpts, {value: String(activeIdx), size: "sm", label: t("assembly.dlg.socket"), onChange: v => { draft.activePlug = Number(v); paint(); }})),
        K.propRow(t("assembly.dlg.side"), K.segmented([["front", t("assembly.dlg.this_face")], ["back", t("assembly.dlg.other_face")]], {value: activePl.face || "front", size: "sm", label: t("assembly.dlg.side"), onChange: v => { activePl.face = v; paintPreview(); }})),
        ...(draft.kind === "ribbon" ? [K.propRow(t("assembly.dlg.contact_1"), K.segmented([["first", t("assembly.dlg.marked_edge")], ["last", t("assembly.dlg.other_edge")]], {value: activePl.stripe || "first", size: "sm", label: t("assembly.dlg.contact_1"), onChange: v => { activePl.stripe = v; paintPreview(); }}))] : []),
        ...(!twoEnds ? [K.propRow(t("assembly.dlg.distance"), K.field({type: "number", value: activePl.along != null ? String(activePl.along) : "", unit: "mm", label: t("assembly.dlg.distance"), onInput: v => { activePl.along = v.trim() === "" ? undefined : Number(v); }}))] : [])
      );
    }
    const addSocket = draft.kind !== "ffc" ? [small(t("assembly.dlg.add_socket"), {run: () => { draft.plugs.push({id: G.WaffleUUID.next(), on: [instances[0].id, firstFace(instances[0].id)], face: "front", stripe: "first", along: (draft.plugs.at(-1)?.along ?? 0) + 60}); draft.activePlug = draft.plugs.length - 1; paint(); }})] : [];
    const sections = [
      K.section(t("assembly.dlg.cable"), {},
        K.propRow(t("assembly.dlg.name"), K.field({value: draft.name, placeholder: "W1", label: t("assembly.dlg.run_name"), onInput: v => { draft.name = v; }})),
        K.propRow(t("assembly.dlg.cable"), K.field({value: draft.cableName, placeholder: "RC10-60", label: t("assembly.dlg.cable_name"), onInput: v => { draft.cableName = v; }})),
        K.propRow(t("assembly.dlg.buy"), K.segmented([["parts", t("assembly.dlg.parts")], ["drawing", t("assembly.dlg.to_drawing")], ["ready", t("assembly.dlg.ready_made")]], {value: draft.supply, size: "sm", label: t("assembly.dlg.supply"), onChange: v => { draft.supply = v; }}))),
      K.section(t("assembly.dlg.ends"), {count: draft.plugs.length, actions: addSocket}, ...endControls)
    ];
    if (draft.kind === "table") sections.push(buildTableWiresSection(tab, draft, {paint, paintPreview}));
    return sections;
  }

  function buildConnectEdits(tab, model, draft, {exMate, exRun, exCable, harnessRef}) {
    const isCable = draft.kind !== "touching" && draft.kind !== "wires";
    const fallbackA = isCable ? draft.plugs[0]?.on?.[0] : draft.from[0];
    const fallbackB = isCable ? draft.plugs[1]?.on?.[0] : draft.to[0];
    const name = (draft.name || `${model.instances.get(fallbackA)?.name || t("assembly.dlg.board")} to ${model.instances.get(fallbackB)?.name || t("assembly.dlg.board")}`).trim();
    if (!isCable) {
      const mateOp = {op: "connect", ...(exMate && {id: exMate.id}), name, from: draft.from, to: draft.to, pins: draft.pins, ...(draft.kind === "wires" ? {harness: harnessRef.current ? harnessRef.current.get() : draft.harness} : {}), ...(draft.kind === "touching" && draft.partIsBoard ? {partIsBoard: draft.partIsBoard} : {})};
      return exRun ? [{op: "remove", id: exRun.id}, mateOp] : [mateOp];
    }
    const ends = draft.plugs.map(pl => ({id: pl.id, ...(pl.along != null && Number.isFinite(pl.along) && {along: pl.along}), ...(draft.kind !== "table" && {face: pl.face || "front"}), ...(draft.kind === "ribbon" && {stripe: pl.stripe || "first"})}));
    const cleanedWires = draft.kind === "table"
      ? (draft.tableWires.length ? draft.tableWires : seedTableWires(tab, draft.plugs))
          .map(w => Object.fromEntries(draft.plugs.filter(pl => w[pl.id]).map(pl => [pl.id, w[pl.id]])))
          .filter(w => Object.keys(w).length >= 2)
      : undefined;
    const plugs = draft.plugs.map(pl => ({id: pl.id, on: pl.on}));
    if (exRun && exCable && exCable.kind === draft.kind) {
      return [
        {op: "set_cable", id: exCable.id, values: {name: (draft.cableName || name).trim(), supply: draft.supply, ends, ...(cleanedWires ? {wires: cleanedWires} : {})}},
        {op: "connect_cable", id: exRun.id, name, cable: exCable.id, plugs}
      ];
    }
    const cableOp = {op: "connect_cable", name, cable: {kind: draft.kind, name: (draft.cableName || name).trim(), supply: draft.supply, ends, ...(cleanedWires && {wires: cleanedWires})}, plugs};
    return exRun ? [{op: "remove", id: exRun.id}, cableOp] : exMate ? [{op: "remove", id: exMate.id}, cableOp] : [cableOp];
  }

  async function connect(tab, existingId = null) {
    const {model} = tab.state, instances = [...model.instances.values()].sort(byName);
    if (instances.length < 2) throw Error(t("assembly.dlg.need_two_boards"));
    const exMate = existingId ? model.mates.get(existingId) : null, exRun = existingId ? model.runs.get(existingId) : null, exCable = exRun ? model.cables.get(exRun.cable) : null;
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const draft = {
      kind: exRun ? (exCable?.kind || "ribbon") : exMate ? (exMate.harness ? "wires" : "touching") : "touching",
      name: exMate?.name || exRun?.name || "",
      from: exMate ? [...exMate.from] : [instances[0].id, firstFace(instances[0].id)],
      to: exMate ? [...exMate.to] : [instances[1].id, firstFace(instances[1].id)],
      pins: exMate ? exMate.pins.map(p => ({...p})) : [], partIsBoard: exMate?.partIsBoard || "",
      harness: exMate?.harness ? JSON.parse(JSON.stringify(exMate.harness)) : null,
      activePlug: 0,
      plugs: exRun ? exRun.plugs.map(p => {
        const end = exCable?.ends?.find(e => e.id === p.id);
        return {...p, on: [...p.on], ...(end?.along !== undefined && {along: end.along}), face: end?.face || "front", stripe: end?.stripe || "first"};
      }) : [
        {id: G.WaffleUUID.next(), on: [instances[0].id, firstFace(instances[0].id)], face: "front", stripe: "first", along: 0},
        {id: G.WaffleUUID.next(), on: [instances[1].id, firstFace(instances[1].id)], face: "front", stripe: "first", along: 60}
      ],
      cableName: exCable?.name || "", supply: exCable?.supply || "parts",
      tableWires: exCable?.wires ? JSON.parse(JSON.stringify(exCable.wires)) : []
    };
    const pairByName = () => { const a = contactsOf(draft.from), byB = new Map(contactsOf(draft.to).map(c => [c.name.toLowerCase(), c])); draft.pins = a.filter(c => byB.has(c.name.toLowerCase())).map(c => ({from: c.id, to: byB.get(c.name.toLowerCase()).id})); };
    const pairByPos = () => { const a = contactsOf(draft.from), b = contactsOf(draft.to), n = Math.min(a.length, b.length); draft.pins = Array.from({length: n}, (_, i) => ({from: a[i].id, to: b[i].id})); };
    if (!exMate && !exRun && draft.from[1] && draft.to[1]) pairByName();

    const leftCol = K.el("div", "asm-dlg-col"), rightCol = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(leftCol, rightCol);
    const harnessRef = {current: null}, faceRef = {current: null}, previewCtl = {seq: 0, ex: {exMate, exRun, exCable, harnessRef}};
    const paintPreview = () => renderConnectPreview(rightCol, tab, draft, faceRef, previewCtl);
    function paint() {
      K.keepFocus(leftCol, () => {
        const kindSeg = K.segmented([["touching", t("assembly.dlg.touching")], ["wires", t("assembly.dlg.wires")], ["ribbon", t("assembly.dlg.ribbon")], ["ffc", t("assembly.dlg.ffc")], ["table", t("assembly.dlg.table")]], {
          value: draft.kind, size: "sm", label: t("assembly.dlg.conn_kind"),
          onChange: v => {
            draft.kind = v;
            if (v === "wires" && !draft.harness) draft.harness = {name: "Lead", parts: []};
            if (v === "table" && !draft.tableWires.length) draft.tableWires = seedTableWires(tab, draft.plugs);
            paint();
          }
        });
        kindSeg.dataset.key = "conn-kind";
        leftCol.replaceChildren(K.propRow(t("assembly.dlg.joined_by"), kindSeg));
        leftCol.append(...(draft.kind === "touching" || draft.kind === "wires" ? buildMateSection(tab, instances, draft, {pairByName, pairByPos, paint, paintPreview, harnessRef}) : buildCableSection(tab, instances, draft, {paint, paintPreview})));
      });
      paintPreview();
    }
    paint();

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: existingId ? t("assembly.dlg.edit_connect") : t("assembly.dlg.connect"), size: "large", labelWidth: 96, body: [wrap],
      onClose() { previewCtl.seq++; faceRef.current?.close?.(); },
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: existingId ? t("assembly.dlg.save") : t("assembly.dlg.connect_btn"), role: "primary", run: d => runChecked(d, async () => {
          changed = await tab.edit(buildConnectEdits(tab, model, draft, {exMate, exRun, exCable, harnessRef}));
          return changed;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 4. Copy Pairing & W2 Joint Statement
  async function copyPairing(tab, mateId) {
    const {model} = tab.state, mate = model.mates.get(mateId) || [...model.mates.values()][0];
    if (!mate) throw Error(t("assembly.dlg.choose_conn_first"));
    const instances = [...model.instances.values()].sort(byName), firstFace = id => boardInterfaces(tab, id)[0]?.id || "";
    const fromInst = model.instances.get(mate.from[0]), toInst = model.instances.get(mate.to[0]);
    const pairedIds = new Set([...model.mates.values()].flatMap(m => [m.from[0], m.to[0]]));
    const usedEnds = new Set([
      ...[...model.mates.values()].flatMap(m => [m.from, m.to]),
      ...[...model.runs.values()].flatMap(r => (r.plugs || []).map(p => p.on))
    ].map(e => `${e[0]}:${e[1]}`));
    const unusedFacesOn = (instId, refFaceId) => {
      const faces = boardInterfaces(tab, instId), refCount = faces.find(f => f.id === refFaceId)?.contacts?.length ?? -1;
      const unused = faces.filter(f => !usedEnds.has(`${instId}:${f.id}`));
      const sameCount = refCount >= 0 ? unused.filter(f => (f.contacts?.length ?? -1) === refCount) : [];
      return (sameCount.length ? sameCount : unused).slice().sort(byName);
    };
    const sameTo = toInst ? instances.filter(i => i.id !== toInst.id && i.id !== fromInst?.id && i.source === toInst.source && !pairedIds.has(i.id)) : [];
    const sameFrom = fromInst ? instances.filter(i => i.id !== fromInst.id && i.id !== toInst?.id && i.source === fromInst.source && !pairedIds.has(i.id)) : [];
    const freeFrom = unusedFacesOn(mate.from[0], mate.from[1]), freeTo = unusedFacesOn(mate.to[0], mate.to[1]);
    const targets = sameTo.length
      ? sameTo.map((sib, idx) => ({name: `${mate.name} (${sib.name})`, from: [mate.from[0], freeFrom[idx]?.id || mate.from[1]], to: [sib.id, boardInterfaces(tab, sib.id).some(f => f.id === mate.to[1]) ? mate.to[1] : firstFace(sib.id)], enabled: idx < 4}))
      : sameFrom.length
        ? sameFrom.map((sib, idx) => ({name: `${mate.name} (${sib.name})`, from: [sib.id, boardInterfaces(tab, sib.id).some(f => f.id === mate.from[1]) ? mate.from[1] : firstFace(sib.id)], to: [mate.to[0], freeTo[idx]?.id || mate.to[1]], enabled: idx < 4}))
        : [{name: mate.name + " copy", from: [instances[0].id, freeFrom[0]?.id || firstFace(instances[0].id)], to: [instances[Math.min(1, instances.length - 1)].id, firstFace(instances[Math.min(1, instances.length - 1)].id)], enabled: true}];
    const listBox = K.el("div", "asm-dlg-col");
    function paint() {
      K.keepFocus(listBox, () => {
        const instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
        listBox.replaceChildren(...targets.map((tg, idx) => {
          const row = K.el("div", "asm-dlg-col");
          row.dataset.key = "cp:" + idx;
          const incCb = K.checkbox(t("assembly.dlg.col_include"), {checked: tg.enabled !== false, onChange: c => { tg.enabled = c; }});
          const headCtrl = targets.length > 1 ? K.fieldWith(incCb, K.iconButton("close", t("assembly.dlg.remove_target"), {size: "sm", run: () => { targets.splice(idx, 1); paint(); }})) : incCb;
          row.append(
            K.propRow(t("assembly.dlg.target_n", {n: idx + 1}), headCtrl),
            K.propRow(t("assembly.dlg.name"), K.field({value: tg.name, label: t("assembly.dlg.name"), onInput: v => { tg.name = v; }})),
            K.propRow(t("assembly.dlg.from"), K.fieldWith(K.select(instOpts, {value: tg.from[0], label: t("assembly.dlg.from_board"), onChange: id => { tg.from = [id, firstFace(id)]; paint(); }}), K.select(faceOpts(tg.from[0]), {value: tg.from[1], label: t("assembly.dlg.from_conn"), onChange: id => { tg.from[1] = id; }}))),
            K.propRow(t("assembly.dlg.to"), K.fieldWith(K.select(instOpts, {value: tg.to[0], label: t("assembly.dlg.to_board"), onChange: id => { tg.to = [id, firstFace(id)]; paint(); }}), K.select(faceOpts(tg.to[0]), {value: tg.to[1], label: t("assembly.dlg.to_conn"), onChange: id => { tg.to[1] = id; }})))
          );
          return row;
        }));
      });
    }
    paint();
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.copy_pairing") + " · " + mate.name, size: "medium", labelWidth: 96,
      body: [K.section(t("assembly.dlg.target_conns"), {actions: [small(t("assembly.dlg.add_target"), {run: () => {
        const pickedFrom = new Set(targets.map(tg => `${tg.from[0]}:${tg.from[1]}`));
        const nextFrom = freeFrom.find(f => !pickedFrom.has(`${mate.from[0]}:${f.id}`));
        targets.push({name: mate.name + " " + (targets.length + 2), from: nextFrom ? [mate.from[0], nextFrom.id] : [...targets[0].from], to: [...targets[0].to], enabled: true});
        paint();
      }})]}, listBox)],
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.copy_pairing_btn"), role: "primary", run: d => runChecked(d, async () => {
        const chosen = targets.filter(tg => tg.enabled !== false);
        if (!chosen.length) throw Error(t("assembly.dlg.choose_target_err"));
        changed = await tab.edit([{op: "copy_pairing", mate: mate.id, to: chosen.map(({name, from, to}) => ({name, from, to}))}]);
        return changed;
      })}]
    });
    await dlg.done;
    return changed;
  }

  /** W2 joint statement: hydrates from stored statement (or worker proposal), asks user explicitly before saving. */
  async function jointStatement(tab, instId, faceId) {
    const board = tab.state.boards.find(b => b.instance === instId);
    const face = boardInterfaces(tab, instId).find(f => f.id === faceId);
    let stored = board?.joints?.[faceId] || null;
    if (!stored && typeof tab.reader?.ask === "function") {
      try {
        const prop = await tab.reader.ask("assembly.proposeJoint", {product: tab.given(), variant: tab.state.variant?.id ?? null, end: [instId, faceId]}, {signal: tab.signal});
        if (Array.isArray(prop?.states)) stored = {opens: prop.states[0], at: prop.states[1], play: prop.states[2]};
      } catch { /* silent: probe */ }
    }
    const knownDirs = ["0,0,1", "0,0,-1", "1,0,0", "-1,0,0", "0,1,0", "0,-1,0"];
    const dirKey = Array.isArray(stored?.opens?.dir) ? stored.opens.dir.map(v => Math.abs(v) > 0.5 ? Math.sign(v) : 0).join(",") : "0,0,1";
    const draft = {
      dir: knownDirs.includes(dirKey) ? dirKey : "0,0,1",
      openAt: Array.isArray(stored?.opens?.at) ? stored.opens.at : [0, 0, 0],
      at: stored?.at != null && Number.isFinite(stored.at) ? String(stored.at) : "0",
      nearer: stored?.play?.nearer != null ? String(stored.play.nearer) : "0.2",
      farther: stored?.play?.farther != null ? String(stored.play.farther) : "0.2",
      beside: stored?.play?.beside != null ? String(stored.play.beside) : "0.5",
      bend: stored?.play?.bend != null ? String(stored.play.bend) : "2"
    };
    const body = K.section(face?.name || t("assembly.dlg.connector"), {note: t("assembly.dlg.joint_note")},
      K.propRow(t("assembly.dlg.opening_dir"), K.select([["0,0,1", t("assembly.dlg.dir_top")], ["0,0,-1", t("assembly.dlg.dir_bot")], ["1,0,0", t("assembly.dlg.dir_right")], ["-1,0,0", t("assembly.dlg.dir_left")], ["0,1,0", t("assembly.dlg.dir_up")], ["0,-1,0", t("assembly.dlg.dir_down")]], {value: draft.dir, label: t("assembly.dlg.opening_dir"), onChange: v => { draft.dir = v; }})),
      K.propRow(t("assembly.dlg.mating_dist"), K.field({type: "number", value: draft.at, unit: "mm", label: t("assembly.dlg.mating_dist"), onInput: v => { draft.at = v; }})),
      K.propRow(t("assembly.dlg.play_nearer"), K.field({type: "number", value: draft.nearer, unit: "mm", label: t("assembly.dlg.play_nearer"), onInput: v => { draft.nearer = v; }})),
      K.propRow(t("assembly.dlg.play_farther"), K.field({type: "number", value: draft.farther, unit: "mm", label: t("assembly.dlg.play_farther"), onInput: v => { draft.farther = v; }})),
      K.propRow(t("assembly.dlg.play_beside"), K.field({type: "number", value: draft.beside, unit: "mm", label: t("assembly.dlg.play_beside"), onInput: v => { draft.beside = v; }})),
      K.propRow(t("assembly.dlg.allowed_bend"), K.field({type: "number", value: draft.bend, unit: "°", label: t("assembly.dlg.allowed_bend"), onInput: v => { draft.bend = v; }}))
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.joint"), size: "small", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.save"), role: "primary", run: d => runChecked(d, async () => {
          const dir = draft.dir.split(",").map(Number), dist = Number(draft.at);
          if (!Number.isFinite(dist)) throw Error(t("assembly.dlg.valid_dist"));
          const play = {nearer: Math.max(0, Number(draft.nearer) || 0), farther: Math.max(0, Number(draft.farther) || 0), beside: Math.max(0, Number(draft.beside) || 0), bend: Math.max(0, Number(draft.bend) || 0)};
          changed = await tab.edit([{op: "set_connector", on: [instId, faceId], kind: "joint", opens: {at: draft.openAt, dir}, at: dist, play}]);
          return changed;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 5. Review Update
  async function reviewUpdate(tab, sourceId) {
    const {model, boards} = tab.state, src = model.sources.get(sourceId) || [...model.sources.values()][0];
    if (!src) throw Error(t("assembly.dlg.choose_board_update"));
    const insts = [...model.instances.values()].filter(i => i.source === src.id).sort(byName);
    const key = boards.find(b => insts.some(i => i.id === b.instance))?.child || G.WaffleAssemblyTree.keyOf(src);
    const revs = (await tab.reader.ask("assembly.choices", {key}, {signal: tab.signal})).revisions || [];
    let targetRev = revs.filter(r => r.status === "released").at(-1) || "working";
    if (src.revision !== "working" && targetRev !== "working" && targetRev.id === src.revision.id) targetRev = "working";
    const pickedInstances = new Set(insts.map(i => i.id));
    const topBar = K.el("div", "ui-toolbar"), reviewGrid = K.el("div", "asm-review"), body = K.el("div", "asm-dlg-col");
    body.append(topBar, reviewGrid);
    let lastTry = null, dlg = null, changed = false, trySeq = 0;
    let curContacts = [], nextContacts = [];

    async function runTry() {
      const seq = ++trySeq;
      const revArg = targetRev === "working" ? "working" : {id: targetRev.id, root: targetRev.root, letter: targetRev.letter};
      lastTry = null; paint();
      try {
        const product = tab.given();
        const specRow = product["assembly." + src.id];
        if (specRow && typeof tab.reader.load === "function") {
          const specProduct = {...product, ["assembly." + src.id]: {...specRow, revision: revArg}};
          await tab.reader.load(specProduct, {speculative: true, signal: tab.signal});
        }
        if (seq !== trySeq || tab.signal.aborted) return;
        const targetKey = G.WaffleAssemblyTree.keyOf({project: src.project, revision: revArg});
        const [res, cCur, cNext] = await Promise.all([
          tab.reader.ask("assembly.try", {product, edits: [{op: "update_revision", source: src.id, revision: revArg}]}, {signal: tab.signal}),
          src.pcb ? probeBoardContacts(tab, key, src.revision, src.pcb) : Promise.resolve([]),
          src.pcb ? probeBoardContacts(tab, targetKey, revArg, src.pcb) : Promise.resolve([])
        ]);
        if (seq !== trySeq || tab.signal.aborted) return;
        lastTry = res; curContacts = cCur; nextContacts = cNext;
      } catch (e) { /* silent: probe. Shown in the dialog danger notice below. */
        if (seq !== trySeq || tab.signal.aborted) return;
        lastTry = {error: e.message};
      }
      paint();
    }
    async function applyUpdate(subset) {
      const revArg = targetRev === "working" ? "working" : {id: targetRev.id, root: targetRev.root, letter: targetRev.letter};
      changed = await tab.edit([{op: "update_revision", source: src.id, revision: revArg, ...(subset ? {instances: subset} : {})}]);
      return changed;
    }
    async function pickSubset() {
      const checks = insts.map(i => K.checkbox(i.name, {checked: pickedInstances.has(i.id), onChange: c => { if (c) pickedInstances.add(i.id); else pickedInstances.delete(i.id); }}));
      await G.WaffleShell.dialog({title: t("assembly.dlg.accept_selected"), size: "small", body: [K.section(t("assembly.dlg.boards"), {}, ...checks)], actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.accept"), role: "primary", run: d => runChecked(d, () => applyUpdate([...pickedInstances]))}]}).done;
      if (changed) dlg?.close();
      return false;
    }
    function paint() {
      K.keepFocus(topBar, () => {
        const revSel = K.select([...revs.map(r => [r.id, t("assembly.dlg.rev_status", {letter: r.letter, status: r.status})]), ["working", t("assembly.dlg.working")]], {value: targetRev === "working" ? "working" : targetRev.id, label: t("assembly.dlg.change_to"), onChange: id => { targetRev = id === "working" ? "working" : revs.find(r => r.id === id) || "working"; void runTry(); }});
        revSel.dataset.key = "review-rev";
        topBar.replaceChildren(...K.toolbar([K.statusLine(t("assembly.dlg.now_rev", {rev: revText(src.revision)})), K.toolbarField(t("assembly.dlg.change_to"), revSel)], {label: t("assembly.dlg.revision")}).childNodes);
      });
      const changedIds = new Set();
      for (const c of lastTry?.changes || []) {
        for (const side of [c.before?.from, c.before?.to, c.after?.from, c.after?.to]) {
          if (side?.object) changedIds.add(side.object + ":" + (side.terminal ?? ""));
          if (side?.name) changedIds.add(side.name);
        }
      }
      for (const f of lastTry?.added || []) for (const e of f.ends || []) {
        if (e?.object) changedIds.add(e.object + ":" + (e.terminal ?? ""));
        if (e?.name) changedIds.add(e.name);
      }
      const curBoard = boards.find(b => insts.some(i => i.id === b.instance));
      const boardSize = curBoard?.size || [80, 56], boardOutline = curBoard?.outline || null;
      const leftFig = K.el("figure"), rightFig = K.el("figure"), summary = K.el("div");
      Face.drawBoard(leftFig, {title: src.name, subtitle: t("assembly.dlg.used_now", {rev: revText(src.revision)}), size: boardSize, outline: boardOutline, contacts: curContacts, highlights: [...changedIds]});
      Face.drawBoard(rightFig, {title: src.name, subtitle: revText(targetRev), size: boardSize, outline: boardOutline, contacts: nextContacts, highlights: [...changedIds]});
      if (!lastTry) summary.append(K.statusLine(t("assembly.dlg.comparing")));
      else if (lastTry.error) summary.append(K.notice({tone: "danger", text: lastTry.error}));
      else {
        const diffDetail = c => {
          const parts = [];
          const bf = c.before?.from, af = c.after?.from, bt = c.before?.to, at = c.after?.to;
          if (bf?.role !== af?.role) parts.push(`${bf?.role || "none"} → ${af?.role || "none"}`);
          else if (bt?.role !== at?.role) parts.push(`${bt?.role || "none"} → ${at?.role || "none"}`);
          if (bf?.net !== af?.net) parts.push(`${bf?.net || "none"} → ${af?.net || "none"}`);
          else if (bt?.net !== at?.net) parts.push(`${bt?.net || "none"} → ${at?.net || "none"}`);
          if (!parts.length || c.before?.state !== c.after?.state) parts.push(`${c.before?.state || "none"} → ${c.after?.state || "none"}`);
          return parts.join(" · ");
        };
        const changes = (lastTry.changes || []).map(c => K.row({role: "listitem", title: (c.before?.from?.name || c.after?.from?.name || t("assembly.dlg.connector")) + " → " + (c.before?.to?.name || c.after?.to?.name || ""), detail: diffDetail(c)}));
        const added = (lastTry.added || []).map(f => K.row({role: "listitem", title: f.text, lead: K.dot("danger", {label: f.severity})}));
        const gone = (lastTry.gone || []).map(f => K.row({role: "listitem", title: f.text, lead: K.dot("success", {label: t("assembly.dlg.resolved_problems")})}));
        summary.append(
          K.section(t("assembly.dlg.changed_contacts"), {count: changes.length}, changes.length ? K.list(changes, {role: "list", label: t("assembly.dlg.changed_contacts")}) : K.statusLine(t("assembly.dlg.no_contact_changes"))),
          K.section(t("assembly.dlg.new_problems"), {count: added.length}, added.length ? K.list(added, {role: "list", label: t("assembly.dlg.new_problems")}) : K.statusLine(t("assembly.dlg.no_new_problems"))),
          ...(gone.length ? [K.section(t("assembly.dlg.resolved_problems"), {count: gone.length}, K.list(gone, {role: "list", label: t("assembly.dlg.resolved_problems")}))] : []),
          ...(lastTry.variants?.length ? [K.statusLine(t("assembly.dlg.also_differs", {list: lastTry.variants.map(v => v.name).join(", ")}))] : [])
        );
      }
      reviewGrid.replaceChildren(leftFig, rightFig, summary);
      if (dlg) {
        const isWorking = targetRev === "working" || targetRev.status !== "released";
        dlg.update({actions: [
          ...(insts.length > 1 ? [{label: t("assembly.dlg.accept_for"), role: "utility", run: pickSubset}] : []),
          isWorking
            ? {label: t("assembly.dlg.accept_rev", {rev: revText(targetRev)}), role: "alternative", run: d => runChecked(d, () => applyUpdate(null))}
            : {label: t("assembly.dlg.keep_rev", {rev: revText(src.revision)}), role: "dismiss"},
          isWorking
            ? {label: t("assembly.dlg.keep_rev", {rev: revText(src.revision)}), role: "primary dismiss"}
            : {label: t("assembly.dlg.accept_rev", {rev: revText(targetRev)}), role: "primary", run: d => runChecked(d, () => applyUpdate(null))}
        ]});
      }
    }
    dlg = G.WaffleShell.dialog({
      title: `${t("assembly.dlg.review_update")} · ${src.name}${insts.length > 1 ? " × " + insts.length : ""}`,
      size: "large", labelWidth: 96, body: [body], status: K.statusLine(t("assembly.dlg.only_this_changes")),
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}]
    });
    void runTry();
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 6. Publish Interface & Contacts & Locate
  async function publish(host = G.WaffleNavHost) {
    const doc = host.doc?.();
    if (!doc || doc.kind !== "pcb") { host.info(t("assembly.dlg.no_board_open")); return false; }
    const now = PS.capture(host, {document: true}), allContacts = S.contacts(host.project(), doc.id, null);
    const preSel = new Set((typeof host.selectedItems === "function" ? host.selectedItems() : []).map(i => i?.id).filter(Boolean));
    // Preserve original allContacts indices when seeding picked from preSel!
    const picked = new Set();
    let defaultRef = "";
    allContacts.forEach((c, i) => {
      if (preSel.has(c.ownerId)) {
        picked.add(i);
        if (!defaultRef && c.ref) defaultRef = c.ref;
      }
    });
    if (!picked.size && allContacts.length <= 16) allContacts.forEach((_, i) => picked.add(i));
    const draft = {
      name: defaultRef || "J1",
      rows: allContacts.map((c, i) => ({
        checked: picked.has(i),
        ref: c.ref || "",
        name: c.ref ? (c.terminal ? `${c.ref}.${c.terminal}` : c.ref) : ("P" + (i + 1)),
        role: "", required: true, contact: c
      })).sort((a, b) => String(a.ref).localeCompare(String(b.ref), undefined, {numeric: true}) || String(a.name).localeCompare(String(b.name), undefined, {numeric: true}))
    };
    const compRefs = [...new Set(draft.rows.map(r => r.ref).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
    let query = "", compFilter = defaultRef && compRefs.includes(defaultRef) ? defaultRef : "";
    const filterBar = K.el("div", "ui-toolbar"), listWrap = K.el("div", "asm-contacts");
    const visibleRows = () => {
      const q = query.trim().toLowerCase();
      return draft.rows.filter(r => (!compFilter || r.ref === compFilter) && (!q || `${r.name} ${r.ref} ${r.contact.terminal || ""} ${r.contact.net || ""}`.toLowerCase().includes(q)));
    };
    function paintRows() {
      const shown = visibleRows();
      listWrap.replaceChildren(K.analysisTable([t("assembly.dlg.col_include"), t("assembly.dlg.name"), t("assembly.dlg.col_role"), t("assembly.dlg.col_required"), t("assembly.dlg.col_pad_net")], shown, r => {
        const tr = K.el("tr"), td1 = K.el("td"), td2 = K.el("td"), td3 = K.el("td"), td4 = K.el("td");
        td1.append(K.checkbox("", {checked: r.checked, label: t("assembly.dlg.col_include") + " " + r.name, onChange: c => { r.checked = c; }}));
        td2.append(K.field({value: r.name, label: t("assembly.dlg.name"), onInput: v => { r.name = v; }}));
        td3.append(K.field({value: r.role, placeholder: "signal / return / …", label: t("assembly.dlg.col_role"), onInput: v => { r.role = v; }}));
        td4.append(K.checkbox("", {checked: r.required, label: t("assembly.dlg.col_required"), onChange: c => { r.required = c; }}));
        tr.append(td1, td2, td3, td4, K.el("td", null, [r.contact.ref, r.contact.terminal, r.contact.net].filter(Boolean).join(" · ") || "Land"));
        return tr;
      }, {tableClass: "ui-table asm-table", empty: t("assembly.dlg.no_pads")}));
    }
    const searchBox = K.search({placeholder: t("assembly.dlg.search_pads"), label: t("assembly.dlg.search_pads"), onInput: v => { query = String(v?.target?.value ?? v ?? ""); paintRows(); }});
    searchBox.classList.add("asm-find");
    const compSel = compRefs.length > 1 ? K.select([["", t("assembly.dlg.all_components")], ...compRefs.map(r => [r, r])], {value: compFilter, label: t("assembly.dlg.connector"), onChange: v => { compFilter = v; paintRows(); }}) : null;
    filterBar.append(...K.toolbar([
      searchBox, ...(compSel ? [compSel] : []), "->",
      small(t("assembly.dlg.select_all"), {run: () => { for (const r of visibleRows()) r.checked = true; paintRows(); }}),
      small(t("assembly.dlg.select_none"), {run: () => { for (const r of visibleRows()) r.checked = false; paintRows(); }})
    ], {label: t("assembly.dlg.search_pads")}).childNodes);
    paintRows();

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.publish") + " · " + doc.name, size: "large", labelWidth: 120,
      body: [K.section(t("assembly.dlg.connector"), {}, K.propRow(t("assembly.dlg.iface_name"), K.field({value: draft.name, label: t("assembly.dlg.iface_name"), onInput: v => { draft.name = v; }})), filterBar, listWrap)],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.publish_btn"), role: "primary", run: d => runChecked(d, () => {
          if (!now()) throw Error(t("assembly.dlg.board_changed"));
          const chosen = draft.rows.filter(r => r.checked).map(r => ({name: r.name.trim() || "P", role: r.role.trim(), required: r.required, ownerId: r.contact.ownerId, ...(r.contact.terminal !== undefined && {terminal: r.contact.terminal}), ...(r.contact.land && {land: true})}));
          let keys = [];
          G.Waffle.editOrThrow(host, () => { keys = S.edit(host.project(), {op: "publish", name: draft.name.trim() || "Interface", pcb: doc.id, contacts: chosen}).keys; }, "Publish interface", () => [{fields: keys}]);
          host.info(t("assembly.dlg.published", {name: draft.name.trim() || "Interface"}));
          changed = true; return true;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  async function contacts(tab, sourceId) {
    const {model, boards} = tab.state, instances = [...model.instances.values()].sort(byName);
    if (!instances.length) throw Error(t("assembly.dlg.add_board_first"));
    const src = model.sources.get(sourceId);
    if (!src || src.pcb === null) {
      const chosen = tab.state.chosen;
      const chosenInst = chosen?.kind === "instance" ? instances.find(i => i.id === String(chosen.id).split("/")[0])
        : chosen?.kind === "source" ? instances.find(i => i.source === chosen.id) : null;
      const startInst = chosenInst?.id || instances[0].id;
      const draft = {name: "Link", instance: startInst, iface: boardInterfaces(tab, startInst)[0]?.id || ""}, box = K.el("div", "asm-dlg-col");
      function paint() {
        K.keepFocus(box, () => {
          const faces = boardInterfaces(tab, draft.instance); if (!faces.some(f => f.id === draft.iface)) draft.iface = faces[0]?.id || "";
          box.replaceChildren(
            K.propRow(t("assembly.dlg.name"), K.field({value: draft.name, label: t("assembly.dlg.pub_conn_label"), onInput: v => { draft.name = v; }})),
            K.propRow(t("assembly.dlg.installed_board"), K.select(instances.map(i => [i.id, i.name]), {value: draft.instance, label: t("assembly.dlg.installed_board"), onChange: id => { draft.instance = id; paint(); }})),
            K.propRow(t("assembly.dlg.connector"), K.select(faces.map(f => [f.id, f.name]), {value: draft.iface, label: t("assembly.dlg.connector"), onChange: id => { draft.iface = id; }}))
          );
        });
      }
      paint();
      let changed = false;
      await G.WaffleShell.dialog({
        title: `${t("assembly.dlg.pub_conn_dlg")} · ${tab.host.project().name || "Product"}`, size: "medium", labelWidth: 120,
        body: [K.section(t("assembly.dlg.pub_conn_title"), {note: t("assembly.dlg.pub_conn_note")}, box)],
        actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.publish_btn"), role: "primary", run: d => runChecked(d, async () => { if (!draft.iface) throw Error(t("assembly.dlg.choose_conn_err")); changed = await tab.edit([{op: "publish", name: draft.name.trim() || "Link", on: [draft.instance, draft.iface]}]); return changed; })}]
      }).done;
      return changed;
    }
    const key = boards.find(b => model.instances.get(b.instance)?.source === src.id)?.child || G.WaffleAssemblyTree.keyOf(src);
    const list = await tab.reader.ask("assembly.contacts", {key, revision: src.revision, pcb: src.pcb, variant: null}, {signal: tab.signal});
    const rows = list.slice(0, 80).map((c, i) => ({checked: false, name: c.ref ? `${c.ref}.${c.terminal || i + 1}` : "P" + (i + 1), role: "", required: true, c}));
    const tbl = K.analysisTable([t("assembly.dlg.col_include"), t("assembly.dlg.name"), t("assembly.dlg.col_role"), t("assembly.dlg.col_pad_net")], rows, r => {
      const tr = K.el("tr"), td1 = K.el("td"), td2 = K.el("td"), td3 = K.el("td");
      td1.append(K.checkbox("", {checked: r.checked, label: r.name, onChange: c => { r.checked = c; }}));
      td2.append(K.field({value: r.name, label: t("assembly.dlg.name"), onInput: v => { r.name = v; }}));
      td3.append(K.field({value: r.role, label: t("assembly.dlg.col_role"), onInput: v => { r.role = v; }}));
      tr.append(td1, td2, td3, K.el("td", null, [r.c.ref, r.c.terminal, r.c.net].filter(Boolean).join(" · ")));
      return tr;
    }, {tableClass: "ui-table asm-table", empty: t("assembly.dlg.no_contacts")});
    let ifaceName = "Edge", changed = false;
    await G.WaffleShell.dialog({
      title: t("assembly.dlg.contacts") + " · " + src.name, size: "large", labelWidth: 120,
      body: [K.section(t("assembly.dlg.product_contacts"), {}, K.propRow(t("assembly.dlg.iface_name"), K.field({value: ifaceName, label: t("assembly.dlg.iface_name"), onInput: v => { ifaceName = v; }})), tbl)],
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.save"), role: "primary", run: d => runChecked(d, async () => {
        const picked = rows.filter(r => r.checked).map(r => ({name: r.name.trim() || "P", role: r.role.trim(), required: r.required, ownerId: r.c.ownerId, ...(r.c.terminal !== undefined && {terminal: r.c.terminal}), ...(r.c.land && {land: true})}));
        changed = await tab.edit([{op: "publish", name: ifaceName.trim() || "Edge", pcb: src.pcb, project: src.project.id, contacts: picked}]);
        return changed;
      })}]
    }).done;
    return changed;
  }

  async function locate(tab, sourceId) {
    const src = tab.state.model.sources.get(sourceId) || [...tab.state.model.sources.values()][0];
    if (!src) throw Error(t("assembly.dlg.choose_locate"));
    if (typeof tab.reader.locate !== "function") { tab.host.info(t("assembly.dlg.locate") + ": " + t("assembly.dlg.locate_desktop")); return false; }
    const nextPath = await tab.reader.locate(src);
    if (!nextPath) return false;
    if (nextPath !== src.project.path) await tab.edit([{op: "set", id: src.id, values: {project: {...src.project, path: nextPath}}}]);
    else await tab.refresh();
    return true;
  }

  // ------------------------------------------------------------------ 7. Release, Build Numbers, Releases & Compare Builds (assembly-release-dialog.js)
  const relMod = () => G.WaffleAssemblyReleaseDialog;
  const changeBuildNumbers = tab => relMod().changeBuildNumbers(tab);
  const release = tab => relMod().release(tab);
  const releases = tab => relMod().releases(tab);
  const compareBuilds = (tab, a, b) => relMod().compareBuilds(tab, a, b);

  G.WaffleNavCommon.ready(host => host.registerAction("publish-interface", () => publish(host).catch(error => host.info(error.message))));
  return Object.freeze({addBoard, addPart, connect, copyPairing, jointStatement, reviewUpdate, contacts, locate, changeBuildNumbers, release, releases, compareBuilds, publish, harness});
})();
