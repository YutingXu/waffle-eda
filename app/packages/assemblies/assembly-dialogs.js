"use strict";
// All dialogs of the Assembly tab, plus Publish Interface (works from any board without opening the tab).
// Every edit goes through tab.apply (or one Waffle.editOrThrow in publish), so each dialog is 1 undo step.
//   addBoard(tab)  addPart(tab)  connect(tab, id?)  copyPairing(tab, mateId)  reviewUpdate(tab, sourceId)
//   contacts(tab, sourceId)  jointStatement(tab, instId, faceId)  locate(tab, sourceId)  release(tab)
//   releases(tab)  compareBuilds(tab, a, b)  publish(host)
globalThis.WaffleAssemblyDialogs = (() => {
  const G = globalThis, K = G.WaffleUIKit, S = G.WaffleAssembly, Rows = G.WaffleAssemblyRows;
  const Face = G.WaffleAssemblyFace, PS = G.WaffleProjectSession, {small, byName, numbers, showError, runChecked} = G.WaffleAssemblyForm, {canon} = G.WaffleRevisionStore;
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
    "assembly.dlg.select_project": "Select project",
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
    "assembly.dlg.reading": "Reading the project…",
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
    "assembly.dlg.from_is_to": "The “From” part is the “To” board",
    "assembly.dlg.to_is_from": "The “To” part is the “From” board",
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
    "assembly.dlg.choose_ends": "Choose a connector on both boards.",
    "assembly.dlg.no_connectors": "No published connectors",
    "assembly.dlg.publish_contacts": "Publish contacts…",
    "assembly.dlg.plugged_nowhere": "Plugged nowhere",
    "assembly.dlg.no_pairs": "No contacts are paired, so nothing is joined.",
    "assembly.dlg.need_wire": "Add at least one wire.",
    "assembly.dlg.lone_wire": "Fewer than two contacts are joined by wire {n}.",
    "assembly.dlg.changed": "{name} changed while this window was open. Open it again.",
    "assembly.dlg.ends_dropped": "Only the first two ends are kept.",
    "assembly.dlg.variant_cable": "This changes the cable of {name} only. The kind, the name and the boards are the same in every variant.",
    "assembly.dlg.variant_lead": "This changes the lead of {name} only. The kind, the name, the boards and the pairs are the same in every variant.",
    "assembly.dlg.variant_cable_all": "This changes the cable everywhere it is used.",
    "assembly.dlg.use_in": "{name} in {variant}",
    "assembly.dlg.change_for": "Change",
    "assembly.dlg.change_own": "This connection",
    "assembly.dlg.change_variant": "{name} only",
    "assembly.dlg.change_all": "Everywhere",
    "assembly.dlg.used_by": "Used by {list}.",
    "assembly.dlg.nothing": "none",
    "assembly.dlg.wire_change": "{run}, wire {n}: {ends}",
    "assembly.dlg.target_conns": "Target connections",
    "assembly.dlg.target_n": "Target {n}",
    "assembly.dlg.choose_target_err": "Select at least one target connection.",
    "assembly.dlg.add_target": "Add target",
    "assembly.dlg.remove_target": "Remove target",
    "assembly.dlg.copy_pairing_btn": "Copy pairing",
    "assembly.dlg.connector": "Connector",
    "assembly.dlg.joint_note": "State where the mating partner arrives and how much play is allowed. Waffle asks and never guesses silently.",
    "assembly.dlg.joint_shared": "It also holds in the base design and in every variant whose revision has the same connector.",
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
    "assembly.dlg.choose_board_update": "Choose a board to update.",
    "assembly.dlg.accept_selected": "Accept for selected boards",
    "assembly.dlg.boards": "Boards",
    "assembly.dlg.variants_follow": "Variants without a revision of their own follow the base design.",
    "assembly.dlg.accept": "Accept",
    "assembly.dlg.pick_boards": "Select at least one board.",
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
    "assembly.dlg.col_pad_net": "Pad / net",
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
    "assembly.dlg.pick_contacts": "Include at least one contact.",
    "assembly.dlg.choose_locate": "Choose a board to locate.",
    "assembly.dlg.locate_desktop": "open a saved project folder on desktop to choose another folder."
  });

  const revText = r => !r || r === "working" ? t("assembly.dlg.working") : t("assembly.dlg.rev_label", {letter: r.letter || "?"});
  const boardInterfaces = (tab, instId) =>
    tab.state.boards.find(x => x.instance === instId)?.interfaces
    || tab.state.report?.modules?.find(m => m.instance === instId)?.interfaces
    || [];
  const LEAST = 0.001; // mm, for what must be longer than nothing
  // The installed boards by name, as the active variant has them.
  const boardsOf = ({state: {model, variant}}) => [...model.instances.values()].map(i => Rows.settled(i, variant?.id ?? null)).sort(byName);

  // ------------------------------------------------------------------ Single-owner harness editor (editor-contract §7)
  // keeps(id): the pairs go through this part, so it stays.
  function harness(initial, fields, onChange, keeps = () => false) {
    const draft = initial ? JSON.parse(JSON.stringify(initial)) : {name: "Lead", parts: []};
    if (!Array.isArray(draft.parts)) draft.parts = [];
    const box = K.el("div", "asm-dlg-col");
    const nameField = K.field({value: draft.name || "Lead", label: t("assembly.dlg.harness_name"), onInput: v => { draft.name = v; onChange(draft); }});
    const lenField = fields.field({value: draft.length, unit: "mm", label: t("assembly.dlg.lead_length"), min: LEAST, max: Rows.LIMIT.quantity, optional: true}, n => {
      if (n === undefined) delete draft.length; else draft.length = n;
      onChange(draft);
    });
    const partsBox = K.el("div", "asm-dlg-col");
    function paintParts() {
      K.keepFocus(partsBox, () => {
        partsBox.replaceChildren(...draft.parts.map((p, idx) => {
          const row = K.el("div", "asm-pair-row");
          row.dataset.key = "hp:" + p.id;
          const qty = fields.field({stepper: true, value: p.quantity || 1, min: 1, max: 999, label: t("assembly.dlg.part_qty")}, n => { p.quantity = n; onChange(draft); });
          row.append(
            K.field({value: p.comment || "", placeholder: t("assembly.dlg.comment_ph"), label: t("assembly.dlg.part_comment"), onInput: v => { p.comment = v; onChange(draft); }}),
            K.field({value: p.mpn || "", placeholder: t("assembly.dlg.mpn_short"), label: t("assembly.dlg.part_mpn"), onInput: v => { p.mpn = v; onChange(draft); }}),
            qty,
            K.iconButton("close", t("assembly.dlg.remove_part"), {size: "sm", disabled: keeps(p.id), run: () => { draft.parts.splice(idx, 1); paintParts(); onChange(draft); }})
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

  const contactsFor = list => list.map((c, i) => ({id: c.ownerId + ":" + (c.terminal ?? i), name: c.ref ? `${c.ref}.${c.terminal || i + 1}` : "P" + (i + 1), at: c.at, fitted: c.fitted !== false}));

  // ------------------------------------------------------------------ 1. Add Board / Sub-product
  function paintAddBoardPreview(previewBox, draft) {
    previewBox.replaceChildren();
    if (draft.choices) {
      const boardObj = draft.pcb === null ? null : draft.choices?.boards?.find(b => b.id === draft.pcb);
      const boardName = draft.pcb === null ? t("assembly.dlg.whole_product") : (boardObj?.name || t("assembly.dlg.pcb"));
      Face.drawBoard(previewBox, {
        title: draft.name || draft.project.name,
        subtitle: boardName + " · " + revText(draft.revision),
        size: boardObj?.size || [100, 60],
        outline: boardObj?.outline || null,
        contacts: draft.contacts
      });
    } else if (!draft.project) previewBox.append(K.statusLine(t("assembly.dlg.choose_project_hint")));
  }

  async function addBoard(tab) {
    const {model} = tab.state, {reader, signal} = tab, room = Math.max(1, S.LIMIT.instance - model.instances.size), known = [...await reader.projects()];
    // What is read of the project that is chosen. Without its choices nothing can be added.
    const none = {project: null, workingKey: null, revisions: [], key: null, choices: null, contacts: [], pcb: null, revision: "working", variant: null};
    const draft = {...none, name: "", nameEdited: false, copies: 1, supply: "made", bought: {comment: "", mpn: "", manufacturer: ""}};
    const formBox = K.el("div", "asm-dlg-col"), previewBox = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two"), fields = numbers();
    wrap.append(formBox, previewBox);
    let asked = 0, dlg = null, changed = false;

    async function designOf(key, revision, {pcb, variant}) {
      const choices = await reader.ask("assembly.choices", {key, revision}, {signal}), {boards = [], variants = []} = choices;
      const board = boards.some(b => b.id === pcb) ? pcb : pcb === null ? null : boards[0]?.id ?? null;
      const contacts = board === null ? [] : contactsFor(await reader.ask("assembly.contacts", {key, revision, pcb: board, variant: null}, {signal}));
      return {key, revision, choices, pcb: board, variant: variants.some(v => v.id === variant) ? variant : null, contacts};
    }
    // Reads what was chosen. Nothing of the choice before it can be added meanwhile, or when it cannot be read. read(here) -> its part of the
    // draft, or null when nothing was chosen after all.
    async function choose(chosen, read) {
      const seq = ++asked, before = Object.fromEntries(["name", ...Object.keys(none)].map(k => [k, draft[k]])), here = () => seq === asked && dlg.open && !signal.aborted;
      Object.assign(draft, {choices: null, contacts: []}, chosen);
      show(K.statusLine(t("assembly.dlg.reading")));
      try {
        const found = await read(here);
        if (!here()) return;
        Object.assign(draft, found ?? before);
        if (!found && before.project && !before.choices) return pickProject({project: before.project});
      } catch (error) {
        if (!here()) return;
        paint();
        dlg.update({actions: actions()});
        return showError(dlg, error);
      }
      show(null);
    }
    // given: what the reader offers, {project} or {choose: true}.
    const pickProject = given => choose(given.project ? {...none, project: given.project, ...(!draft.nameEdited && {name: given.project.name})} : {}, async here => {
      const found = await reader.offer(given, {revision: "working", signal});
      if (!found) return null;
      const {project, key} = found, read = await designOf(key, "working", {}), released = (read.choices.revisions || []).filter(r => r.status === "released").at(-1);
      if (!here()) return null;
      if (!known.some(p => p.id === project.id)) known.push(project);
      Object.assign(draft, {project, workingKey: key, revisions: read.choices.revisions || [], revision: released ?? "working", pcb: read.pcb});
      if (!draft.nameEdited) draft.name = project.name;
      return released ? pinned(released) : read;
    });
    const pinned = async revision => {
      if (revision === "working") return designOf(draft.workingKey, revision, draft);
      return designOf((await reader.offer({project: draft.project}, {revision, signal})).key, revision, draft);
    };

    function paint() {
      const {choices, revisions} = draft, boards = choices?.boards || [], vars = choices?.variants || [], late = !choices;
      const keyed = (key, el) => { el.dataset.key = key; return el; };
      K.keepFocus(formBox, () => {
        const rows = [
          K.propRow(t("assembly.dlg.project"), keyed("add-project", K.select([["", t("assembly.dlg.select_project")], ...known.map(p => [p.id, p.name + (p.path ? " (" + p.path + ")" : "")])], {
            value: draft.project?.id || "", label: t("assembly.dlg.project"), onChange: id => { const project = known.find(p => p.id === id); if (project) void pickProject({project}); else { asked++; Object.assign(draft, none); show(null); } }}))),
          K.propRow(t("assembly.dlg.name"), keyed("add-name", K.field({value: draft.name, label: t("assembly.dlg.name"), onInput: v => { draft.name = v; draft.nameEdited = !!v.trim(); paintAddBoardPreview(previewBox, draft); }}))),
          K.propRow(t("assembly.dlg.board"), keyed("add-board", K.select([...boards.map(b => [b.id, b.name]), ["@product", t("assembly.dlg.whole_product")]], {
            value: draft.pcb ?? "@product", label: t("assembly.dlg.board_or_product"), disabled: late, onChange: v => { const pcb = v === "@product" ? null : v; void choose({pcb}, () => designOf(draft.key, draft.revision, draft)); }}))),
          K.propRow(t("assembly.dlg.revision"), keyed("add-rev", K.select([...revisions.map(r => [r.id, t("assembly.dlg.rev_status", {letter: r.letter, status: r.status})]), ["working", t("assembly.dlg.working")]], {
            value: draft.revision === "working" ? "working" : draft.revision.id, label: t("assembly.dlg.revision"), disabled: !draft.workingKey, onChange: id => { const revision = revisions.find(r => r.id === id) ?? "working"; void choose({revision}, () => pinned(revision)); }}))),
          ...(vars.length ? [K.propRow(t("assembly.dlg.variant"), keyed("add-variant", K.select([["", t("assembly.dlg.base")], ...vars.map(v => [v.id, v.name])], {value: draft.variant || "", label: t("assembly.dlg.variant"), onChange: v => { draft.variant = v || null; }})))] : []),
          K.propRow(t("assembly.dlg.copies"), fields.field({stepper: true, key: "add-copies", value: draft.copies, min: 1, max: room, label: t("assembly.dlg.copies")}, n => { draft.copies = n; })),
          K.propRow(t("assembly.dlg.supply"), keyed("add-supply", K.segmented([["made", t("assembly.dlg.made")], ["bought", t("assembly.dlg.bought")], ["none", t("assembly.dlg.not_supplied")]], {
            value: draft.supply, size: "sm", label: t("assembly.dlg.supply"), onChange: v => { draft.supply = v; paint(); }})))
        ];
        if (draft.supply === "bought") rows.push(
          K.propRow(t("assembly.dlg.mpn"), K.field({value: draft.bought.mpn, label: t("assembly.dlg.mpn"), onInput: v => { draft.bought.mpn = v; }})),
          K.propRow(t("assembly.dlg.manufacturer"), K.field({value: draft.bought.manufacturer, label: t("assembly.dlg.manufacturer"), onInput: v => { draft.bought.manufacturer = v; }}))
        );
        formBox.replaceChildren(K.section(t("assembly.dlg.board_to_add"), {actions: [keyed("add-folder", small(t("assembly.dlg.choose_folder"), {run: () => void pickProject({choose: true})}))]}, ...rows));
      });
      paintAddBoardPreview(previewBox, draft);
    }
    const actions = () => [
      {label: t("assembly.dlg.cancel"), role: "dismiss"},
      {label: t("assembly.dlg.add"), role: "primary", disabled: !draft.choices, run: d => runChecked(d, async () => {
        const base = (draft.name || draft.project.name || t("assembly.dlg.board")).trim(), {id, root, letter} = draft.revision;
        changed = await tab.apply(Array.from({length: draft.copies}, (_, k) => ({
          op: "add_board", name: draft.copies > 1 ? `${base} ${k + 1}` : base,
          project: {id: draft.project.id, name: draft.project.name, path: draft.project.path || ""},
          pcb: draft.pcb, revision: draft.revision === "working" ? "working" : {id, root, letter}, variant: draft.variant,
          ...(draft.supply !== "made" && {supply: draft.supply}),
          ...(draft.supply === "bought" && (draft.bought.mpn || draft.bought.manufacturer) && {bought: {...draft.bought}})
        })));
        return changed;
      }, fields)}
    ];
    const show = status => { paint(); dlg.update({status, actions: actions()}); };

    paint();
    dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_board"), size: "large", labelWidth: 96, body: [wrap], actions: actions(),
      initialFocus: formBox.querySelector(known.length ? "[data-key=add-project]" : "[data-key=add-folder]")
    });
    if (known.length) void pickProject({project: known[0]});
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 2. Add Loose Part (W8)
  async function addPart(tab) {
    const draft = {name: "", quantity: 1, comment: "", footprint: "", mpn: "", manufacturer: "", installed: true, on: "", thickness: undefined};
    const mates = [...tab.state.model.mates.values(), ...tab.state.model.runs.values()].sort(byName), fields = numbers();
    const body = K.section(t("assembly.dlg.loose_part"), {},
      K.propRow(t("assembly.dlg.name"), K.field({value: "", label: t("assembly.dlg.name"), onInput: v => { draft.name = v; }})),
      K.propRow(t("assembly.dlg.quantity"), fields.field({stepper: true, value: 1, min: 1, max: Rows.LIMIT.quantity, label: t("assembly.dlg.quantity")}, n => { draft.quantity = n; })),
      K.propRow(t("assembly.dlg.comment"), K.field({value: "", label: t("assembly.dlg.comment"), onInput: v => { draft.comment = v; }})),
      K.propRow(t("assembly.dlg.mpn"), K.field({value: "", label: t("assembly.dlg.mpn"), onInput: v => { draft.mpn = v; }})),
      K.propRow(t("assembly.dlg.manufacturer"), K.field({value: "", label: t("assembly.dlg.manufacturer"), onInput: v => { draft.manufacturer = v; }})),
      K.propRow(t("assembly.dlg.installed_base"), K.checkbox(t("assembly.dlg.installed_base_cb"), {checked: true, onChange: c => { draft.installed = c; }})),
      ...(mates.length ? [K.propRow(t("assembly.dlg.at_connection"), K.select([["", t("assembly.dlg.none")], ...mates.map(m => [m.id, m.name])], {value: "", label: t("assembly.dlg.at_connection"), onChange: v => { draft.on = v; }}))] : []),
      K.propRow(t("assembly.dlg.thickness"), fields.field({unit: "mm", label: t("assembly.dlg.thickness"), min: LEAST, max: Rows.LIMIT.quantity, optional: true}, n => { draft.thickness = n; }))
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_part"), size: "medium", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.add"), role: "primary", run: d => runChecked(d, async () => {
          if (!draft.name.trim()) throw Error(t("assembly.dlg.enter_part_name"));
          changed = await tab.apply([{
            op: "add_part", name: draft.name.trim(), quantity: draft.quantity,
            part: {comment: draft.comment.trim() || draft.name.trim(), footprint: draft.footprint, mpn: draft.mpn.trim(), manufacturer: draft.manufacturer.trim()},
            ...(draft.installed ? {} : {installed: false}), ...(draft.on ? {on: draft.on} : {}),
            ...(draft.thickness !== undefined && {thickness: draft.thickness})
          }]);
          return changed;
        }, fields)}
      ]
    });
    await dlg.done;
    return changed;
  }

  // Saving writes back what the dialog read, so it is refused once that is another, or another variant is active. read(project): all that the
  // dialog decides by, also what it only shows. (See WaffleProjectSession.holdValue.)
  function held(tab, name, read) {
    const same = PS.holdValue(() => { const p = tab.host.project(); return [G.Waffle.variants.current(p)?.id, read(p)]; });
    return () => { if (!same()) throw Error(t("assembly.dlg.changed", {name})); };
  }

  // ------------------------------------------------------------------ 3. Connect (Touching / Wires / Ribbon / FFC / Table)
  function connectContactLabel(c) {
    const extra = [c.net, c.role].filter(Boolean).join(" · ");
    return extra ? `${c.name} (${extra})` : c.name;
  }

  const isMate = kind => kind === "touching" || kind === "wires";
  // The lead between the boards, while they are joined by one. The draft keeps it when another kind is looked at.
  const leadOf = draft => draft.kind === "wires" ? draft.harness : undefined;
  // [instance, interface] -> its contacts, and the pairs between ends whose contacts have the same names, as one list of names for each wire.
  const contactsAt = (tab, [inst, face] = []) => boardInterfaces(tab, inst).find(f => f.id === face)?.contacts || [];
  function pairsByName(tab, ends) {
    const lists = ends.map(on => new Map(contactsAt(tab, on).map(c => [c.name.toLowerCase(), c.name])));
    return [...lists[0]].filter(([key]) => lists.every(l => l.has(key))).map(([key]) => lists.map(l => l.get(key)));
  }
  function pairsByPlace(tab, ends) {
    const lists = ends.map(on => contactsAt(tab, on));
    return Array.from({length: Math.min(...lists.map(l => l.length))}, (_, i) => lists.map(l => l[i].name));
  }
  const endsOf = draft => isMate(draft.kind) ? [draft.from, draft.to] : draft.plugs.map(p => p.on);
  const wiresFrom = (draft, pairs) => pairs.map(names => Object.fromEntries(draft.plugs.flatMap((p, i) => names[i] ? [[p.end.id, names[i]]] : []))).filter(w => Object.keys(w).length);
  // Pairs of names as pins. A pin that was there keeps the harness part that it goes through.
  function pinsFrom(tab, draft, pairs) {
    const [a, b] = [draft.from, draft.to].map(on => new Map(contactsAt(tab, on).map(c => [c.name, c.id])));
    return pairs.map(([x, y]) => ({from: a.get(x), to: b.get(y)})).filter(p => p.from && p.to).map(p => draft.pins.find(q => q.from === p.from && q.to === p.to) ?? p);
  }
  // The same pairs go on when the boards are joined in another way. Pairs of a flat cable are where its wires lead (draft.led).
  function pairsNow(tab, draft) {
    if (isMate(draft.kind)) {
      const [a, b] = [draft.from, draft.to].map(on => new Map(contactsAt(tab, on).map(c => [c.id, c.name])));
      return draft.pins.map(p => [a.get(p.from), b.get(p.to)]);
    }
    return draft.kind === "table" ? draft.wires.map(w => draft.plugs.map(p => w[p.end.id])) : draft.led;
  }
  function joinBy(tab, draft, kind) {
    const pairs = pairsNow(tab, draft), was = draft.kind;
    if (isMate(was) && !isMate(kind)) [draft.from, draft.to].forEach((on, i) => { draft.plugs[i].on = [...on]; });
    if (!isMate(was) && isMate(kind)) {
      [draft.from, draft.to] = draft.plugs.slice(0, 2).map(p => [...p.on]);
      draft.pins = pinsFrom(tab, draft, pairs ?? pairsByName(tab, endsOf({...draft, kind})));
    }
    draft.kind = kind;
    if (kind === "wires") draft.harness ??= {name: "Lead", parts: []};
    if (kind === "table") draft.wires = wiresFrom(draft, pairs ?? pairsByName(tab, endsOf(draft)));
    else if (!isMate(kind)) draft.led = pairs;
  }

  function renderConnectPreview(rightCol, tab, draft, faceRef, previewCtl) {
    const seq = ++previewCtl.seq, {model} = tab.state, clear = () => { faceRef.current?.close?.(); faceRef.current = null; rightCol.replaceChildren(); };
    if (endsOf(draft).some(([inst, face]) => !face && (inst || isMate(draft.kind)))) { clear(); rightCol.append(K.statusLine(t("assembly.dlg.choose_ends"))); return; }
    if (isMate(draft.kind)) {
      clear();
      const side = (on, up, title) => ({title: model.instances.get(on[0])?.name || title, up, contacts: contactsAt(tab, on).map(c => ({id: c.id, name: c.name, fitted: true, net: c.net}))});
      faceRef.current = Face.draw(rightCol, {
        sides: [side(draft.from, "up", t("assembly.dlg.from")), side(draft.to, "down", t("assembly.dlg.to"))],
        pairs: draft.pins.map(p => ({from: p.from, to: p.to, state: "joined", via: leadOf(draft)?.parts.find(x => x.id === p.via)?.comment})),
        label: t("assembly.dlg.preview_pair")
      });
      return;
    }
    if (draft.kind === "table" && !draft.wires.some(w => Object.keys(w).length)) { clear(); rightCol.append(K.statusLine(t("assembly.dlg.need_wire"))); return; }
    const notices = findings => {
      const bad = findings.filter(f => /^(?:error|fatal|warning)$/i.test(f.severity || "") && ["cable-wiring", "supply", "role-mismatch", "cable-changed", "cable-unknown", "cable-plug", "contact-open"].includes(f.kind));
      return bad.length ? [K.notice({tone: bad.some(f => /^(?:error|fatal)$/i.test(f.severity || "")) ? "danger" : "warning", text: bad[0].text})] : [];
    };
    // The wires as the worker has them. What was drawn before stays until they are there.
    void tab.reader.ask("assembly.preview", {product: tab.given(), variant: draft.variant?.id ?? null, edits: buildConnectEdits(tab, draft)}, {signal: tab.signal}).then(({wires = [], cables = [], findings = []}) => {
      if (seq !== previewCtl.seq || tab.signal.aborted) return;
      const order = (cables[0]?.plugs || []).map(p => p.end), told = notices(findings), faults = new Set();
      for (const f of findings) if (["cable-wiring", "supply", "role-mismatch", "cable-changed"].includes(f.kind)) for (const v of f.values || []) if (Number.isInteger(v)) faults.add(v);
      const drawn = wires.map(w => {
        const ends = draft.plugs.map(p => w.ends[order.indexOf(p.end.id)] ?? null), nets = new Set(ends.map(e => e?.net).filter(Boolean));
        const fault = w.state === "open" || faults.has(w.wire) || nets.size > 1 && told.length > 0;
        return {wire: w.wire, ends, state: fault ? "fault" : w.state, fault};
      });
      if (draft.kind !== "table") draft.led = drawn.length ? drawn.map(w => draft.plugs.map((p, i) => contactsAt(tab, p.on).find(c => c.id === (w.ends[i]?.as ?? w.ends[i])?.contact)?.name)) : null;
      clear();
      if (drawn.length) faceRef.current = Face.drawStrip(rightCol, {
        title: draft.name || t("assembly.dlg.cable"), kind: draft.kind, ways: drawn.length, wires: drawn, label: t("assembly.dlg.preview_cable"),
        plugs: draft.plugs.map((p, i) => ({title: model.instances.get(p.on[0])?.name || t("assembly.dlg.end_n", {n: i + 1}), face: draft.kind === "table" ? "" : p.end.face || "front"}))
      });
      if (told.length) rightCol.append(...told);
      else if (!drawn.length) rightCol.append(K.notice({tone: "warning", text: t("assembly.dlg.preview_unavailable")}));
      else if (drawn.every(w => w.state === "joined")) rightCol.append(K.statusLine(t("assembly.dlg.preview_ok"), {tone: "success"}));
    }, error => {
      if (seq !== previewCtl.seq || tab.signal.aborted || error?.name === "AbortError") return;
      clear();
      rightCol.append(K.notice({tone: "warning", text: error.message}));
    });
  }

  // The board and the connector of one end. A board without a published connector leads to where one is published.
  function endPicker(tab, instances, [inst, face], {boardLabel, connLabel, contacts, onChange}) {
    const faces = boardInterfaces(tab, inst), product = tab.state.model.sources.get(tab.state.model.instances.get(inst)?.source)?.pcb === null;
    const board = K.select([...(inst ? [] : [["", t("assembly.dlg.plugged_nowhere")]]), ...instances.map(i => [i.id, i.name])], {value: inst, label: boardLabel, onChange: id => onChange([id, boardInterfaces(tab, id)[0]?.id || ""])});
    return [board, faces.length ? K.select(faces.map(f => [f.id, f.name]), {value: face, label: connLabel, onChange: id => onChange([inst, id])})
      : inst && !product ? small(t("assembly.dlg.publish_contacts"), {run: () => contacts(inst)})
      : K.select([["", inst ? t("assembly.dlg.no_connectors") : ""]], {value: "", label: connLabel, disabled: true})];
  }

  function buildMateSection(tab, instances, draft, {contacts, fields, pair, paint, paintPreview}) {
    const fromC = contactsAt(tab, draft.from), toC = contactsAt(tab, draft.to);
    const viaOptions = () => [["", t("assembly.dlg.direct")], ...(draft.harness?.parts || []).filter(p => !draft.only || draft.row.harness?.parts.some(q => q.id === p.id)).map(p => [p.id, p.comment || p.mpn || t("assembly.dlg.parts")])]; // the pairs are those of every variant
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
      extra.push(harness(draft.harness, fields, h => { draft.harness = h; refreshViaSelects(); paintPreview(); }, id => draft.only && draft.pins.some(p => p.via === id)).el);
    }
    const end = (key, boardLabel, connLabel) => K.fieldWith(...endPicker(tab, instances, draft[key], {boardLabel, connLabel, contacts, onChange: on => { draft[key] = on; pair(pairsByName); paint(); }}));
    return [
      K.section(t("assembly.dlg.ends"), {},
        K.propRow(t("assembly.dlg.from"), end("from", t("assembly.dlg.from_board"), t("assembly.dlg.from_conn"))),
        K.propRow(t("assembly.dlg.to"), end("to", t("assembly.dlg.to_board"), t("assembly.dlg.to_conn"))),
        K.propRow(t("assembly.dlg.name"), K.field({value: draft.name, placeholder: t("assembly.dlg.conn_name"), label: t("assembly.dlg.name"), onInput: v => { draft.name = v; }})),
        ...extra),
      K.section(t("assembly.dlg.pairs"), {count: draft.pins.length, actions: [
        small(t("assembly.dlg.pair_by_name"), {run: () => { pair(pairsByName); paint(); }}),
        small(t("assembly.dlg.pair_by_pos"), {run: () => { pair(pairsByPlace); paint(); }}),
        small(t("assembly.dlg.clear_pins"), {run: () => { draft.pins = []; paint(); }})
      ]}, ...(fromC.length && toC.length && !draft.pins.length ? [K.notice({tone: "warning", text: t("assembly.dlg.no_pairs")})] : []), pinBox)
    ];
  }

  function buildTableWiresSection(tab, draft, {paint, paintPreview}) {
    const lists = draft.plugs.map(p => contactsAt(tab, p.on)), wireBox = K.el("div", "asm-pin-scroll");
    draft.wires.forEach((w, idx) => {
      const row = K.el("div", "asm-wire-row");
      draft.plugs.forEach(({end}, k) => {
        const opts = [["", t("assembly.dlg.not_connected")], ...lists[k].map(c => [c.name, connectContactLabel(c)])];
        if (w[end.id] && !opts.some(o => o[0] === w[end.id])) opts.push([w[end.id], w[end.id]]);
        row.append(K.select(opts, {value: w[end.id] || "", label: t("assembly.dlg.wire_contact", {w: idx + 1, e: k + 1}), onChange: v => {
          if (v) w[end.id] = v; else delete w[end.id];
          paintPreview();
        }}));
      });
      row.append(K.iconButton("close", t("assembly.dlg.remove_wire"), {size: "sm", run: () => { draft.wires.splice(idx, 1); paint(); }}));
      wireBox.append(row);
    });
    const seed = how => () => { draft.wires = wiresFrom(draft, how(tab, endsOf(draft))); paint(); };
    const addWire = () => {
      draft.wires.push(Object.fromEntries(draft.plugs.flatMap(({end}, k) => {
        const used = new Set(draft.wires.map(w => w[end.id])), next = lists[k].find(c => !used.has(c.name));
        return next ? [[end.id, next.name]] : [];
      })));
      paint();
    };
    return K.section(t("assembly.dlg.wires"), {
      count: draft.wires.length,
      actions: [
        small(t("assembly.dlg.pair_by_name"), {run: seed(pairsByName)}),
        small(t("assembly.dlg.pair_by_pos"), {run: seed(pairsByPlace)}),
        small(t("assembly.dlg.add_wire"), {run: addWire}),
        small(t("assembly.dlg.clear_wires"), {run: () => { draft.wires = []; paint(); }})
      ]
    }, wireBox);
  }

  function buildCableSection(tab, instances, draft, {contacts, fields, paint, paintPreview}) {
    const {plugs, others} = draft, [first, second] = plugs.map(p => p.end), two = plugs.length === 2;
    const plugRows = plugs.map((plug, idx) => {
      const r1 = K.el("div", "asm-plug-row");
      r1.append(...endPicker(tab, instances, plug.on, {boardLabel: t("assembly.dlg.end_board", {n: idx + 1}), connLabel: t("assembly.dlg.end_conn", {n: idx + 1}), contacts, onChange: on => {
        plug.on = on;
        if (draft.kind === "table") draft.wires = wiresFrom(draft, pairsByName(tab, endsOf(draft)));
        paint();
      }}), plugs.length > 2 && !draft.only ? K.iconButton("close", t("assembly.dlg.remove_end"), {size: "sm", run: () => { plugs.splice(idx, 1); for (const w of draft.wires) delete w[plug.end.id]; draft.activePlug = Math.min(draft.activePlug, plugs.length - 1); paint(); }}) : K.el("span"));
      return r1;
    });
    const endControls = [...plugRows];
    if (draft.kind !== "table") {
      const active = plugs[draft.activePlug].end, far = Rows.LIMIT.coord;
      if (two) {
        const length = () => first.along !== undefined && second.along !== undefined ? Math.abs(second.along - first.along) : undefined;
        endControls.push(K.propRow(t("assembly.dlg.length"), fields.field({value: length(), unit: "mm", label: t("assembly.dlg.length"), min: 0, max: far, optional: true}, n => {
          if (n === length()) return;
          if (n === undefined) { delete first.along; delete second.along; }
          else if ((first.along ?? 0) > (second.along ?? Infinity)) first.along = second.along + n;
          else { first.along ??= 0; second.along = first.along + n; }
        })));
      }
      endControls.push(
        K.propRow(t("assembly.dlg.socket"), K.segmented(plugs.map((p, i) => [String(i), tab.state.model.instances.get(p.on[0])?.name || t("assembly.dlg.end_n", {n: i + 1})]), {value: String(draft.activePlug), size: "sm", label: t("assembly.dlg.socket"), onChange: v => { draft.activePlug = Number(v); paint(); }})),
        K.propRow(t("assembly.dlg.side"), K.segmented([["front", t("assembly.dlg.this_face")], ["back", t("assembly.dlg.other_face")]], {value: active.face || "front", size: "sm", label: t("assembly.dlg.side"), onChange: v => { active.face = v; paintPreview(); }})),
        ...(draft.kind === "ribbon" ? [K.propRow(t("assembly.dlg.contact_1"), K.segmented([["first", t("assembly.dlg.marked_edge")], ["last", t("assembly.dlg.other_edge")]], {value: active.stripe || "first", size: "sm", label: t("assembly.dlg.contact_1"), onChange: v => { active.stripe = v; paintPreview(); }}))] : []),
        ...(!two ? [K.propRow(t("assembly.dlg.distance"), fields.field({value: active.along, unit: "mm", label: t("assembly.dlg.distance"), min: -far, max: far, optional: true}, n => { if (n === undefined) delete active.along; else active.along = n; }))] : [])
      );
    }
    const addSocket = draft.kind !== "ffc" && !draft.only ? [small(t("assembly.dlg.add_socket"), {run: () => {
      const [{id}] = instances;
      plugs.push({on: [id, boardInterfaces(tab, id)[0]?.id || ""], end: {id: G.WaffleUUID.next(), face: "front", stripe: "first", along: (plugs.at(-1).end.along ?? 0) + 60}});
      draft.activePlug = plugs.length - 1; paint();
    }})] : [];
    // Several connections may use one cable: a change is for this one, unless all are meant. Another kind is always another cable.
    const shared = !others.length || draft.kind !== draft.cable.kind ? [] : [
      K.propRow(t("assembly.dlg.change_for"), K.segmented([["own", draft.only ? t("assembly.dlg.change_variant", {name: draft.variant.name}) : t("assembly.dlg.change_own")], ["all", t("assembly.dlg.change_all")]], {value: draft.own ? "own" : "all", size: "sm", label: t("assembly.dlg.change_for"), onChange: v => { draft.own = v === "own"; paint(); }})),
      K.statusLine(t("assembly.dlg.used_by", {list: [draft.here, ...others].join(", ")}))
    ];
    const sections = [
      K.section(t("assembly.dlg.cable"), {},
        K.propRow(t("assembly.dlg.name"), K.field({value: draft.name, placeholder: "W1", label: t("assembly.dlg.run_name"), onInput: v => { draft.name = v; }})),
        K.propRow(t("assembly.dlg.cable"), K.field({value: draft.cableName, placeholder: "RC10-60", label: t("assembly.dlg.cable_name"), onInput: v => { draft.cableName = v; }})),
        K.propRow(t("assembly.dlg.buy"), K.segmented([["parts", t("assembly.dlg.parts")], ["drawing", t("assembly.dlg.to_drawing")], ["ready", t("assembly.dlg.ready_made")]], {value: draft.supply, size: "sm", label: t("assembly.dlg.supply"), onChange: v => { draft.supply = v; }})),
        ...shared),
      K.section(t("assembly.dlg.ends"), {count: plugs.length, actions: addSocket}, ...endControls)
    ];
    if (draft.kind === "table") sections.push(buildTableWiresSection(tab, draft, {paint, paintPreview}));
    return sections;
  }

  // The edits that make the product as the dialog says. row: the connection or the installed cable that is changed, which stays the same row.
  function buildConnectEdits(tab, draft) {
    const {model} = tab.state, {variant, row, cable, kind, plugs} = draft, id = row ? {id: row.id} : {};
    const name = draft.name.trim() || endsOf(draft).slice(0, 2).map(on => model.instances.get(on[0])?.name || t("assembly.dlg.board")).join(" to ");
    const forVariant = values => ({op: "choose", id: row.id, variant: variant.id, values});
    if (isMate(kind)) {
      const lead = leadOf(draft), joined = {op: "connect", ...id, name, from: draft.from, to: draft.to, pins: lead ? draft.pins : draft.pins.map(({via, ...pin}) => pin),
        ...(lead && {harness: draft.only ? row.harness : lead}), ...(kind === "touching" && draft.partIsBoard && {partIsBoard: draft.partIsBoard})};
      return draft.only && canon(lead) !== canon(Rows.settled(row, variant.id).harness) ? [joined, forVariant({harness: lead})] : [joined];
    }
    const ends = plugs.map(({end: {face, stripe, clamp, ...end}}) => ({...end, ...(kind !== "table" && face && {face}), ...(kind === "ribbon" && {...(stripe && {stripe}), ...(clamp !== undefined && {clamp})})}));
    const given = {
      name: draft.cableName.trim() || name, supply: draft.supply, ends,
      ...(kind === "table" && {wires: draft.wires.map(w => Object.fromEntries(ends.filter(e => w[e.id]).map(e => [e.id, w[e.id]])))})
    };
    const run = {op: "connect_cable", ...id, name, plugs: plugs.filter(p => p.on[0]).map(({on, end}) => ({id: end.id, on}))};
    // A new cable takes a name that no other has. That of the cable it replaces is free when nothing else uses that one.
    const names = new Set([...model.cables.values()].filter(c => c !== cable || draft.others.length).map(c => c.name)), wanted = given.name;
    const made = fields => { for (let n = 2; names.has(fields.name); n++) fields.name = wanted.slice(0, 150) + " " + n; return fields; };
    if (cable?.kind !== kind) return [{...run, cable: made({kind, ...given})}];
    const changed = Object.fromEntries(Object.entries(given).filter(([k, v]) => canon(v) !== canon(cable[k])));
    if (!Object.keys(changed).length) return [run];
    if (!draft.own) return [{op: "set_cable", id: cable.id, values: changed}, run];
    const {id: _id, type: _type, format: _format, ...same} = cable, own = made({...same, ...given});
    return draft.only ? [run, forVariant({cable: own})] : [{...run, cable: own}];
  }

  // What the dialog cannot make a connection of, before the edit is asked for.
  function checkEnds(tab, draft) {
    const ends = endsOf(draft).filter(on => isMate(draft.kind) || on[0]);
    if (ends.some(on => !on[1]) || ends.length < 2 && !draft.row) throw Error(t("assembly.dlg.choose_ends"));
    if (draft.kind !== "table") return;
    if (!draft.wires.length) throw Error(t("assembly.dlg.need_wire"));
    const lone = draft.wires.findIndex(w => Object.keys(w).length < 2);
    if (lone >= 0) throw Error(t("assembly.dlg.lone_wire", {n: lone + 1}));
  }

  // id: the connection or the installed cable to change. A cable is shown as the active variant has it.
  async function connect(tab, id = null) {
    const {model, variant} = tab.state, instances = boardsOf(tab);
    if (instances.length < 2) throw Error(t("assembly.dlg.need_two_boards"));
    const row = id === null ? null : model.mates.get(id) ?? model.runs.get(id);
    if (row === undefined) throw Error(t("assembly.dlg.choose_conn_first"));
    const at = variant?.id ?? null, mate = row?.type === "mate" ? Rows.settled(row, at) : null, run = row?.type === "run" ? row : null, cable = run && model.cables.get(Rows.settled(run, at).cable) || null;
    // The other places that use the cable, for which a change of it counts too.
    const uses = p => cable ? Rows.elsewhere(S.read(p), cable.id, run.id, at, G.Waffle.variants.list(p).map(v => v.id)) : [];
    const variants = tab.state.productVariants, nameIn = (r, v) => v === null ? r.name : t("assembly.dlg.use_in", {name: r.name, variant: variants.find(x => x.id === v).name});
    const start = k => [instances[k].id, boardInterfaces(tab, instances[k].id)[0]?.id || ""], fresh = k => ({on: start(k), end: {id: G.WaffleUUID.next(), face: "front", stripe: "first", along: k * 60}});
    const plugs = cable ? cable.ends.map(end => ({on: [...(run.plugs.find(p => p.id === end.id)?.on ?? ["", ""])], end: {...end}})) : run ? run.plugs.map(p => ({on: [...p.on], end: {id: p.id}})) : [];
    while (plugs.length < 2) plugs.push(fresh(plugs.length));
    const draft = {
      row, cable, variant,
      // With a variant active the cable or the lead is changed for that variant only.
      only: at !== null && !!(cable || mate?.harness),
      others: uses(tab.host.project()).map(u => nameIn(u.row, u.variant)), here: row && nameIn(row, at),
      kind: run ? cable?.kind || "ribbon" : mate?.harness ? "wires" : "touching", name: row?.name || "",
      from: mate ? [...mate.from] : start(0), to: mate ? [...mate.to] : start(1), pins: mate ? mate.pins.map(p => ({...p})) : [], partIsBoard: mate?.partIsBoard || "",
      harness: mate?.harness ? G.Waffle.clone(mate.harness) : null,
      activePlug: 0, plugs, cableName: cable?.name || "", supply: cable?.supply || "parts", wires: cable?.wires ? G.Waffle.clone(cable.wires) : [], led: null
    };
    draft.own = draft.others.length > 0;
    const unchanged = held(tab, row?.name, p => row && [p["assembly." + row.id], p["assembly." + cable?.id], uses(p).map(u => [u.row.id, u.variant])]);
    const pair = how => { draft.pins = pinsFrom(tab, draft, how(tab, [draft.from, draft.to])); };
    if (!row) pair(pairsByName);

    const leftCol = K.el("div", "asm-dlg-col"), rightCol = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two"), fields = numbers();
    wrap.append(leftCol, rightCol);
    const faceRef = {current: null}, previewCtl = {seq: 0};
    let changed = false, dlg = null, dropped = 0;
    const paintPreview = () => renderConnectPreview(rightCol, tab, draft, faceRef, previewCtl);
    // Leaves this dialog for the one in which the contacts of a board are published.
    const publishOn = inst => { dlg.close(); tab.command("assembly-contacts", instances.find(i => i.id === inst)?.source); };
    const KINDS = [["touching", t("assembly.dlg.touching")], ["wires", t("assembly.dlg.wires")], ["ribbon", t("assembly.dlg.ribbon")], ["ffc", t("assembly.dlg.ffc")], ["table", t("assembly.dlg.table")]];
    function paint() {
      K.keepFocus(leftCol, () => {
        const kinds = draft.only ? KINDS.find(([k]) => k === draft.kind)[1] : K.segmented(KINDS, {value: draft.kind, size: "sm", label: t("assembly.dlg.conn_kind"), onChange: kind => {
          dropped = !isMate(draft.kind) && isMate(kind) ? draft.plugs.length - 2 : isMate(kind) ? dropped : 0;
          joinBy(tab, draft, kind);
          paint();
        }});
        if (kinds.dataset) kinds.dataset.key = "conn-kind";
        const parts = {contacts: publishOn, fields, pair, paint, paintPreview};
        leftCol.replaceChildren(K.propRow(t("assembly.dlg.joined_by"), kinds),
          ...(draft.only ? [K.notice({tone: "info", text: t(mate ? "assembly.dlg.variant_lead" : draft.own || !draft.others.length ? "assembly.dlg.variant_cable" : "assembly.dlg.variant_cable_all", {name: variant.name})})] : []),
          ...(dropped > 0 ? [K.notice({tone: "warning", text: t("assembly.dlg.ends_dropped")})] : []),
          ...(isMate(draft.kind) ? buildMateSection : buildCableSection)(tab, instances, draft, parts));
      });
      paintPreview();
    }
    paint();
    dlg = G.WaffleShell.dialog({
      title: row ? t("assembly.dlg.edit_connect") : t("assembly.dlg.connect"), size: "large", labelWidth: 96, body: [wrap],
      onClose() { previewCtl.seq++; faceRef.current?.close?.(); },
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: row ? t("assembly.dlg.save") : t("assembly.dlg.connect_btn"), role: "primary", run: d => runChecked(d, async () => {
          unchanged();
          checkEnds(tab, draft);
          changed = await tab.apply(buildConnectEdits(tab, draft));
          return changed;
        }, fields)}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 4. Copy Pairing & W2 Joint Statement
  async function copyPairing(tab, mateId) {
    const {model} = tab.state, mate = model.mates.get(mateId);
    if (!mate) throw Error(t("assembly.dlg.choose_conn_first"));
    const instances = boardsOf(tab), firstFace = id => boardInterfaces(tab, id)[0]?.id || "";
    const [fromInst, toInst] = [mate.from, mate.to].map(([id]) => instances.find(i => i.id === id));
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
        changed = await tab.apply([{op: "copy_pairing", mate: mate.id, to: chosen.map(({name, from, to}) => ({name, from, to}))}]);
        return changed;
      })}]
    });
    await dlg.done;
    return changed;
  }

  /** W2 joint statement: hydrates from stored statement (or worker proposal), asks user explicitly before saving. */
  async function jointStatement(tab, instId, faceId) {
    const board = tab.state.boards.find(b => b.instance === instId);
    const face = boardInterfaces(tab, instId).find(f => f.id === faceId), {source} = boardsOf(tab).find(i => i.id === instId), {project, pcb} = tab.state.model.sources.get(source);
    const unchanged = held(tab, face?.name || t("assembly.dlg.connector"), p => [p["assembly." + instId]?.source, p["assembly." + instId]?.choices?.[tab.state.variant?.id]?.source, p["assembly." + source], Object.entries(p).filter(([k, row]) => k.startsWith("interface.") && row?.project === project.id && row.pcb === pcb)]);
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
      at: stored?.at ?? 0, play: {nearer: 0.2, farther: 0.2, beside: 0.5, bend: 2, ...stored?.play}
    };
    const fields = numbers(), play = (key, label, unit = "mm", max = Rows.LIMIT.quantity) => K.propRow(label, fields.field({value: draft.play[key], unit, label, min: 0, max}, n => { draft.play[key] = n; }));
    const body = K.section(face?.name || t("assembly.dlg.connector"), {note: t("assembly.dlg.joint_note") + (tab.state.productVariants?.length ? " " + t("assembly.dlg.joint_shared") : "")},
      K.propRow(t("assembly.dlg.opening_dir"), K.select([["0,0,1", t("assembly.dlg.dir_top")], ["0,0,-1", t("assembly.dlg.dir_bot")], ["1,0,0", t("assembly.dlg.dir_right")], ["-1,0,0", t("assembly.dlg.dir_left")], ["0,1,0", t("assembly.dlg.dir_up")], ["0,-1,0", t("assembly.dlg.dir_down")]], {value: draft.dir, label: t("assembly.dlg.opening_dir"), onChange: v => { draft.dir = v; }})),
      K.propRow(t("assembly.dlg.mating_dist"), fields.field({value: draft.at, unit: "mm", label: t("assembly.dlg.mating_dist"), min: -Rows.LIMIT.coord, max: Rows.LIMIT.coord}, n => { draft.at = n; })),
      play("nearer", t("assembly.dlg.play_nearer")), play("farther", t("assembly.dlg.play_farther")), play("beside", t("assembly.dlg.play_beside")),
      play("bend", t("assembly.dlg.allowed_bend"), "°", 180)
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.joint"), size: "small", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.save"), role: "primary", run: d => runChecked(d, async () => {
          unchanged();
          changed = await tab.apply([{op: "set_connector", on: [instId, faceId], kind: "joint", opens: {at: draft.openAt, dir: draft.dir.split(",").map(Number)}, at: draft.at, play: draft.play}]);
          return changed;
        }, fields)}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 5. Review Update
  async function reviewUpdate(tab, sourceId) {
    const {model, boards} = tab.state, src = model.sources.get(sourceId);
    if (!src) throw Error(t("assembly.dlg.choose_board_update"));
    const insts = boardsOf(tab).filter(i => i.source === src.id);
    // What the comparison is made of, in the base design and in each variant. A name or a position is not.
    const compared = row => [["", row], ...Object.entries(row.choices ?? {})].flatMap(([v, c]) => ["source", "variant", "installed", "empty"].filter(k => c[k] !== undefined).map(k => [row.id, v, k, c[k]]));
    const unchanged = held(tab, src.name, p => [p["assembly." + src.id], ...new Set(Rows.users(S.read(p), src.id).map(u => u.row))].flatMap((row, i) => i ? compared(row) : [row]));
    const key = boards.find(b => insts.some(i => i.id === b.instance))?.child || G.WaffleAssemblyTree.keyOf(src);
    const revs = (await tab.reader.ask("assembly.choices", {key}, {signal: tab.signal})).revisions || [];
    let targetRev = revs.filter(r => r.status === "released").at(-1) || "working";
    if (src.revision !== "working" && targetRev !== "working" && targetRev.id === src.revision.id) targetRev = "working";
    const pickedInstances = new Set(insts.map(i => i.id));
    const topBar = K.el("div", "ui-toolbar"), reviewGrid = K.el("div", "asm-review"), body = K.el("div", "asm-dlg-col");
    body.append(topBar, reviewGrid);
    let lastTry = null, dlg = null, changed = false, trySeq = 0;
    let curContacts = [], nextContacts = [];

    // A revision without this board has no pads to draw, and the problems beside the picture say so.
    const padsOf = async (from, revision) => src.pcb === null ? []
      : contactsFor(await tab.reader.ask("assembly.contacts", {key: from, revision, pcb: src.pcb, variant: null}, {signal: tab.signal}).catch(() => [])); // silent: probe
    // A pair of contacts, or one wire of a cable with all its ends.
    const endsOf = row => row ? row.ends || [row.from, row.to] : [];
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
          tab.reader.ask("assembly.try", {product, variant: tab.state.variant?.id ?? null, edits: [{op: "update_revision", source: src.id, revision: revArg}]}, {signal: tab.signal}),
          padsOf(key, src.revision), padsOf(targetKey, revArg)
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
      unchanged();
      const revArg = targetRev === "working" ? "working" : {id: targetRev.id, root: targetRev.root, letter: targetRev.letter};
      changed = await tab.apply([{op: "update_revision", source: src.id, revision: revArg, ...(subset ? {instances: subset} : {})}]);
      return changed;
    }
    async function pickSubset() {
      const {productVariants, variant} = tab.state, note = productVariants?.length && insts.some(i => model.instances.get(i.id).choices?.[variant?.id]?.source === undefined) ? t("assembly.dlg.variants_follow") : undefined;
      const checks = insts.map(i => K.checkbox(i.name, {checked: pickedInstances.has(i.id), onChange: c => { if (c) pickedInstances.add(i.id); else pickedInstances.delete(i.id); }}));
      await G.WaffleShell.dialog({title: t("assembly.dlg.accept_selected"), size: "small", body: [K.section(t("assembly.dlg.boards"), {note}, ...checks)], actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.accept"), role: "primary", run: d => runChecked(d, () => {
        if (!pickedInstances.size) throw Error(t("assembly.dlg.pick_boards"));
        return applyUpdate([...pickedInstances]);
      })}]}).done;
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
        for (const side of [...endsOf(c.before), ...endsOf(c.after)]) {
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
          const was = endsOf(c.before), is = endsOf(c.after), none = t("assembly.dlg.nothing"), parts = new Set(), say = (a, b) => { if ((a || "") !== (b || "")) parts.add(`${a || none} → ${b || none}`); };
          for (let i = 0; i < Math.max(was.length, is.length); i++) for (const k of ["role", "net"]) say(was[i]?.[k], is[i]?.[k]);
          say(c.before?.state, c.after?.state);
          return [...parts].join(" · ");
        };
        const titleOf = c => {
          const names = endsOf(c.before ?? c.after).map(e => e?.name || t("assembly.dlg.nothing")).join(" → ");
          return c.run ? t("assembly.dlg.wire_change", {run: model.runs.get(c.run)?.name || t("assembly.dlg.cable"), n: c.wire, ends: names}) : names;
        };
        const changes = (lastTry.changes || []).map(c => K.row({role: "listitem", title: titleOf(c), detail: diffDetail(c)}));
        const added = (lastTry.added || []).map(f => K.row({role: "listitem", title: f.text, lead: K.dot("danger", {label: f.severity})}));
        const gone = (lastTry.gone || []).map(f => K.row({role: "listitem", title: f.text, lead: K.dot("success", {label: t("assembly.dlg.resolved_problems")})}));
        summary.append(
          K.section(t("assembly.dlg.changed_contacts"), {count: changes.length}, changes.length ? K.list(changes, {role: "list", label: t("assembly.dlg.changed_contacts")}) : K.statusLine(t("assembly.dlg.no_contact_changes"))),
          K.section(t("assembly.dlg.new_problems"), {count: added.length}, added.length ? K.list(added, {role: "list", label: t("assembly.dlg.new_problems")}) : K.statusLine(t("assembly.dlg.no_new_problems"))),
          ...(gone.length ? [K.section(t("assembly.dlg.resolved_problems"), {count: gone.length}, K.list(gone, {role: "list", label: t("assembly.dlg.resolved_problems")}))] : []),
          ...(lastTry.variants?.length ? [K.statusLine(t("assembly.dlg.also_differs", {list: lastTry.variants.map(v => v.name).join(", ")}))] : []),
          ...(lastTry.notes || []).map(text => K.notice({tone: "info", text}))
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
  /** The pads of a board from which contacts are published: a search, one component at a time, and a name, a role and whether it is needed for
   *  each. picked(contact): included at first, or all of a board with few pads. -> {els, take()}, where take gives the contacts or throws without one. */
  function padPicker(list, {picked = () => false, ref = ""} = {}) {
    const any = list.some(picked), num = (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true});
    const rows = list.map((c, i) => ({checked: any ? picked(c) : list.length <= 16, ref: c.ref || "", name: c.ref ? (c.terminal ? `${c.ref}.${c.terminal}` : c.ref) : "P" + (i + 1), role: "", required: true, contact: c}))
      .sort((a, b) => num(a.ref, b.ref) || num(a.name, b.name));
    const refs = [...new Set(rows.map(r => r.ref).filter(Boolean))], bar = K.el("div", "ui-toolbar"), box = K.el("div", "asm-contacts");
    let query = "", only = refs.includes(ref) ? ref : "";
    const shown = () => {
      const q = query.trim().toLowerCase();
      return rows.filter(r => (!only || r.ref === only) && (!q || `${r.name} ${r.ref} ${r.contact.terminal || ""} ${r.contact.net || ""}`.toLowerCase().includes(q)));
    };
    function paint() {
      box.replaceChildren(K.analysisTable([t("assembly.dlg.col_include"), t("assembly.dlg.name"), t("assembly.dlg.col_role"), t("assembly.dlg.col_required"), t("assembly.dlg.col_pad_net")], shown(), r => {
        const tr = K.el("tr"), cell = child => { const td = K.el("td"); td.append(child); return td; };
        tr.append(
          cell(K.checkbox(t("assembly.dlg.col_include") + " " + r.name, {checked: r.checked, hideLabel: true, onChange: c => { r.checked = c; }})),
          cell(K.field({value: r.name, label: t("assembly.dlg.name"), onInput: v => { r.name = v; }})),
          cell(K.field({value: r.role, placeholder: "signal / return / …", label: t("assembly.dlg.col_role"), onInput: v => { r.role = v; }})),
          cell(K.checkbox(t("assembly.dlg.col_required") + " " + r.name, {checked: r.required, hideLabel: true, onChange: c => { r.required = c; }})),
          K.el("td", null, [r.contact.ref, r.contact.terminal, r.contact.net].filter(Boolean).join(" · ") || "Land"));
        return tr;
      }, {tableClass: "ui-table asm-table", empty: t("assembly.dlg.no_pads")}));
    }
    const search = K.search({placeholder: t("assembly.dlg.search_pads"), label: t("assembly.dlg.search_pads"), onInput: v => { query = String(v?.target?.value ?? v ?? ""); paint(); }});
    search.classList.add("asm-find");
    const mark = on => () => { for (const r of shown()) r.checked = on; paint(); };
    bar.append(...K.toolbar([
      search, ...(refs.length > 1 ? [K.select([["", t("assembly.dlg.all_components")], ...refs.map(r => [r, r])], {value: only, label: t("assembly.dlg.connector"), onChange: v => { only = v; paint(); }})] : []), "->",
      small(t("assembly.dlg.select_all"), {run: mark(true)}), small(t("assembly.dlg.select_none"), {run: mark(false)})
    ], {label: t("assembly.dlg.search_pads")}).childNodes);
    paint();
    return {els: [bar, box], take() {
      const chosen = rows.filter(r => r.checked);
      if (!chosen.length) throw Error(t("assembly.dlg.pick_contacts"));
      return chosen.map(({name, role, required, contact: {ownerId, terminal, land}}) => ({name: name.trim() || "P", role: role.trim(), required, ownerId, ...(terminal !== undefined && {terminal}), ...(land && {land: true})}));
    }};
  }

  async function publish(host = G.WaffleNavHost) {
    const doc = host.doc?.();
    if (!doc || doc.kind !== "pcb") { host.info(t("assembly.dlg.no_board_open")); return false; }
    const now = PS.capture(host, {document: true, object: false}), all = S.contacts(host.project(), doc.id, null);
    const chosen = new Set((typeof host.selectedItems === "function" ? host.selectedItems() : []).map(i => i?.id).filter(Boolean));
    const ref = all.find(c => c.ref && chosen.has(c.ownerId))?.ref || "", pads = padPicker(all, {picked: c => chosen.has(c.ownerId), ref});
    const draft = {name: ref || "J1"};
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.publish") + " · " + doc.name, size: "large", labelWidth: 120,
      body: [K.section(t("assembly.dlg.connector"), {}, K.propRow(t("assembly.dlg.iface_name"), K.field({value: draft.name, label: t("assembly.dlg.iface_name"), onInput: v => { draft.name = v; }})), ...pads.els)],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.publish_btn"), role: "primary", run: d => runChecked(d, () => {
          if (!now()) throw Error(t("assembly.dlg.board_changed"));
          const contacts = pads.take();
          let keys = [];
          G.Waffle.editOrThrow(host, () => { keys = S.edit(host.project(), {op: "publish", name: draft.name.trim() || "Interface", pcb: doc.id, contacts}).keys; }, "Publish interface", () => [{fields: keys}]);
          host.info(t("assembly.dlg.published", {name: draft.name.trim() || "Interface"}));
          changed = true; return true;
        })}
      ]
    });
    await dlg.done;
    return changed;
  }

  async function contacts(tab, sourceId) {
    const {model, boards} = tab.state, instances = boardsOf(tab);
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
        actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.publish_btn"), role: "primary", run: d => runChecked(d, async () => { if (!draft.iface) throw Error(t("assembly.dlg.choose_conn_err")); changed = await tab.apply([{op: "publish", name: draft.name.trim() || "Link", on: [draft.instance, draft.iface]}]); return changed; })}]
      }).done;
      return changed;
    }
    const key = boards.find(b => instances.some(i => i.id === b.instance && i.source === src.id))?.child || G.WaffleAssemblyTree.keyOf(src), unchanged = held(tab, src.name, p => p["assembly." + src.id]);
    const pads = padPicker(await tab.reader.ask("assembly.contacts", {key, revision: src.revision, pcb: src.pcb, variant: null}, {signal: tab.signal}));
    let ifaceName = "Edge", changed = false;
    await G.WaffleShell.dialog({
      title: t("assembly.dlg.contacts") + " · " + src.name, size: "large", labelWidth: 120,
      body: [K.section(t("assembly.dlg.product_contacts"), {}, K.propRow(t("assembly.dlg.iface_name"), K.field({value: ifaceName, label: t("assembly.dlg.iface_name"), onInput: v => { ifaceName = v; }})), ...pads.els)],
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.save"), role: "primary", run: d => runChecked(d, async () => {
        unchanged();
        changed = await tab.apply([{op: "publish", name: ifaceName.trim() || "Edge", pcb: src.pcb, project: src.project.id, contacts: pads.take()}]);
        return changed;
      })}]
    }).done;
    return changed;
  }

  async function locate(tab, sourceId) {
    const own = tab.state.model.sources.get(sourceId), src = own ?? tab.state.missing.find(m => m.source === sourceId)?.child; // or one of a product inside, whose row is not ours
    if (!src) throw Error(t("assembly.dlg.choose_locate"));
    if (typeof tab.reader.locate !== "function") { tab.host.info(t("assembly.dlg.locate") + ": " + t("assembly.dlg.locate_desktop")); return false; }
    const nextPath = await tab.reader.locate(src);
    if (!nextPath) return false;
    if (own && nextPath !== src.project.path) await tab.apply([{op: "set", id: src.id, values: {project: {...src.project, path: nextPath}}}]);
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
