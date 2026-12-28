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
    "assembly.dlg.release": "Release",
    "assembly.dlg.releases": "Releases",
    "assembly.dlg.compare": "Compare releases",
    "assembly.dlg.cancel": "Cancel",
    "assembly.dlg.close": "Close",
    "assembly.dlg.add": "Add",
    "assembly.dlg.save": "Save",
    "assembly.dlg.connect_btn": "Connect",
    "assembly.dlg.choose_folder": "Choose project folder…",
    "assembly.dlg.whole_product": "Whole product (nested)",
    "assembly.dlg.working": "Working design",
    "assembly.dlg.base": "Base design",
    "assembly.dlg.copies": "Copies",
    "assembly.dlg.supply": "Supply",
    "assembly.dlg.no_board_open": "Open a PCB document first to publish an interface.",
    "assembly.dlg.published": "Published interface {name}.",
    "assembly.dlg.release_first": "Release first",
    "assembly.dlg.checks": "Checks",
    "assembly.dlg.build": "Build",
    "assembly.dlg.whole": "Whole product",
    "assembly.dlg.ready": "Ready to release.",
    "assembly.dlg.release_done": "Released {name}.",
    "assembly.dlg.check_again": "Check again",
    "assembly.dlg.compare_btn": "Compare…"
  });

  const plural = (n, one, many) => I.plural(n, one, many);
  const revText = r => !r || r === "working" ? t("assembly.dlg.working") : "Rev " + (r.letter || "?");
  const small = (label, opts = {}) => K.button(label, {size: "sm", variant: "quiet", ...opts});
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, {numeric: true});
  const boardInterfaces = (tab, instId) => tab.state.boards.find(x => x.instance === instId)?.interfaces || [];
  const metaOf = (...kids) => {
    const list = kids.filter(Boolean);
    if (!list.length) return null;
    const span = K.el("span", "ui-row-meta");
    list.forEach((k, i) => { if (i) span.append(typeof k === "string" && typeof list[i - 1] === "string" ? " · " : " "); span.append(k); });
    return span;
  };

  // ------------------------------------------------------------------ Single-owner harness editor (editor-contract §7)
  function harness(initial, onChange) {
    const draft = initial ? JSON.parse(JSON.stringify(initial)) : {name: "Lead", parts: []};
    if (!Array.isArray(draft.parts)) draft.parts = [];
    const box = K.el("div", "asm-dlg-col");
    const nameField = K.field({value: draft.name || "Lead", label: "Harness name", onInput: v => { draft.name = v; onChange(draft); }});
    const lenField = K.field({type: "number", value: draft.length != null ? String(draft.length) : "", unit: "mm", label: "Lead length"});
    const lenIn = lenField.querySelector("input") || lenField; lenIn.step = "any"; lenIn.min = "0";
    lenIn.addEventListener("change", () => {
      const n = lenIn.value.trim() === "" ? undefined : Number(lenIn.value);
      if (n === undefined) delete draft.length; else if (Number.isFinite(n) && n > 0) draft.length = n;
      onChange(draft);
    });
    const partsBox = K.el("div", "asm-dlg-col");
    function paintParts() {
      partsBox.replaceChildren(...draft.parts.map((p, idx) => {
        const row = K.el("div", "asm-pair-row");
        row.append(
          K.field({value: p.comment || "", placeholder: "Comment (e.g. 1k)", label: "Part comment", onInput: v => { p.comment = v; onChange(draft); }}),
          K.field({value: p.mpn || "", placeholder: "MPN", label: "Part MPN", onInput: v => { p.mpn = v; onChange(draft); }}),
          K.stepper({value: p.quantity || 1, min: 1, max: 999, label: "Part quantity", onChange: v => { if (Number.isInteger(v) && v >= 1) { p.quantity = v; onChange(draft); } }}),
          K.iconButton("close", "Remove part", {size: "sm", run: () => { draft.parts.splice(idx, 1); paintParts(); onChange(draft); }})
        );
        return row;
      }));
    }
    paintParts();
    const addBtn = small("Add harness part", {run: () => { draft.parts.push({id: G.WaffleUUID.next(), comment: "", footprint: "", mpn: "", manufacturer: "", quantity: 1}); paintParts(); onChange(draft); }});
    box.append(K.section("Harness", {actions: [addBtn]}, K.propRow("Name", nameField), K.propRow("Length", lenField), partsBox));
    return {el: box, get: () => draft};
  }

  // ------------------------------------------------------------------ 1. Add Board / Sub-product
  async function addBoard(tab) {
    const {model} = tab.state, room = Math.max(1, S.LIMIT.instance - model.instances.size);
    const known = typeof tab.reader.projects === "function" ? (await tab.reader.projects().catch(() => { /* silent: probe */ return []; })) || [] : [];
    const draft = {project: known[0] || null, key: null, choices: null, name: "", pcb: null, revision: "working", variant: null, copies: 1, supply: "made", bought: {comment: "", mpn: "", manufacturer: ""}};
    const formBox = K.el("div", "asm-dlg-col"), previewBox = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(formBox, previewBox);

    async function inspectChosen(proj, fromChoose = false) {
      if (typeof tab.reader.offer === "function") {
        const offered = await tab.reader.offer(fromChoose ? {choose: true} : {project: proj}, {});
        if (!offered) return;
        draft.project = offered.project; draft.key = offered.key;
      } else {
        draft.project = proj;
        const src = [...model.sources.values()].find(s => s.project.id === proj?.id);
        draft.key = src ? G.WaffleAssemblyTree.keyOf(src) : null;
      }
      if (!draft.name && draft.project?.name) draft.name = draft.project.name;
      if (draft.key) {
        try {
          draft.choices = await tab.reader.ask("assembly.choices", {key: draft.key, revision: "working"}, {signal: tab.signal});
          const rels = (draft.choices.revisions || []).filter(r => r.status === "released");
          draft.revision = rels.length ? rels[rels.length - 1] : "working";
          draft.pcb = draft.choices.boards?.length ? draft.choices.boards[0].id : null;
        } catch { /* silent: probe */ draft.choices = null; }
      }
      paint();
    }

    function paint() {
      const projOpts = [["", "Select project…"], ...known.map(p => [p.id, p.name + (p.path ? " (" + p.path + ")" : "")])];
      const projSel = K.select(projOpts, {value: draft.project?.id || "", label: "Project", onChange: id => { const p = known.find(x => x.id === id); if (p) void inspectChosen(p, false); }});
      const boards = draft.choices?.boards || [], revs = draft.choices?.revisions || [], vars = draft.choices?.variants || [];
      const rows = [
        K.propRow("Project", K.fieldWith(projSel, K.button(t("assembly.dlg.choose_folder"), {size: "sm", run: () => void inspectChosen(null, true)}))),
        K.propRow("Name", K.field({value: draft.name, label: "Name", onInput: v => { draft.name = v; }})),
        K.propRow("Board", K.select([...boards.map(b => [b.id, b.name]), ["@product", t("assembly.dlg.whole_product")]], {value: draft.pcb ?? "@product", label: "Board or product", onChange: v => { draft.pcb = v === "@product" ? null : v; }})),
        K.propRow("Revision", K.select([...revs.map(r => [r.id, `Rev ${r.letter} (${r.status})`]), ["working", t("assembly.dlg.working")]], {value: draft.revision === "working" ? "working" : (draft.revision?.id || "working"), label: "Revision", onChange: id => { draft.revision = id === "working" ? "working" : revs.find(r => r.id === id) || "working"; }})),
        ...(vars.length ? [K.propRow("Variant", K.select([["", t("assembly.dlg.base")], ...vars.map(v => [v.id, v.name])], {value: draft.variant || "", label: "Variant", onChange: v => { draft.variant = v || null; }}))] : []),
        K.propRow(t("assembly.dlg.copies"), K.stepper({value: draft.copies, min: 1, max: room, label: t("assembly.dlg.copies"), onChange: v => { if (Number.isInteger(v) && v >= 1) draft.copies = Math.min(room, v); }})),
        K.propRow(t("assembly.dlg.supply"), K.segmented([["made", "Made"], ["bought", "Bought"], ["none", "Not supplied"]], {value: draft.supply, size: "sm", label: t("assembly.dlg.supply"), onChange: v => { draft.supply = v; paint(); }}))
      ];
      if (draft.supply === "bought") rows.push(
        K.propRow("Part number", K.field({value: draft.bought.mpn, label: "Part number", onInput: v => { draft.bought.mpn = v; }})),
        K.propRow("Manufacturer", K.field({value: draft.bought.manufacturer, label: "Manufacturer", onInput: v => { draft.bought.manufacturer = v; }}))
      );
      formBox.replaceChildren(K.section("Board to add", {}, ...rows));
      previewBox.replaceChildren();
      if (draft.project) Face.drawBoard(previewBox, {title: draft.name || draft.project.name, subtitle: (draft.pcb === null ? t("assembly.dlg.whole_product") : "PCB") + " · " + revText(draft.revision), size: [100, 56], contacts: []});
      else previewBox.append(K.statusLine("Choose a Waffle project to see its boards and revisions."));
    }
    paint();

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_board"), size: "large", labelWidth: 96, body: [wrap],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.add"), role: "primary", async run() {
          if (!draft.project?.id) throw Error("Choose a project first.");
          const base = (draft.name || draft.project.name || "Board").trim();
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
        }}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 2. Add Loose Part (W8)
  async function addPart(tab) {
    const draft = {name: "", quantity: 1, comment: "", footprint: "", mpn: "", manufacturer: "", installed: true, on: "", thickness: ""};
    const mates = [...tab.state.model.mates.values()].sort(byName);
    const body = K.section("Loose part", {},
      K.propRow("Name", K.field({value: "", label: "Name", onInput: v => { draft.name = v; }})),
      K.propRow("Quantity", K.stepper({value: 1, min: 1, max: Rows.LIMIT.quantity, label: "Quantity", onChange: v => { if (Number.isInteger(v) && v >= 1) draft.quantity = v; }})),
      K.propRow("Comment", K.field({value: "", label: "Comment", onInput: v => { draft.comment = v; }})),
      K.propRow("Part number", K.field({value: "", label: "Part number", onInput: v => { draft.mpn = v; }})),
      K.propRow("Manufacturer", K.field({value: "", label: "Manufacturer", onInput: v => { draft.manufacturer = v; }})),
      K.propRow("Installed in base", K.checkbox("Installed in base design", {checked: true, onChange: c => { draft.installed = c; }})),
      ...(mates.length ? [K.propRow("At connection", K.select([["", "None"], ...mates.map(m => [m.id, m.name])], {value: "", label: "At connection", onChange: v => { draft.on = v; }}))] : []),
      K.propRow("Thickness", K.field({type: "number", value: "", unit: "mm", label: "Thickness", onInput: v => { draft.thickness = v; }}))
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.add_part"), size: "medium", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.add"), role: "primary", async run() {
          if (!draft.name.trim()) throw Error("Enter a name for the part.");
          const thick = draft.thickness.trim() ? Number(draft.thickness) : undefined;
          changed = await tab.edit([{
            op: "add_part", name: draft.name.trim(), quantity: draft.quantity,
            part: {comment: draft.comment.trim() || draft.name.trim(), footprint: draft.footprint, mpn: draft.mpn.trim(), manufacturer: draft.manufacturer.trim()},
            ...(draft.installed ? {} : {installed: false}), ...(draft.on ? {on: draft.on} : {}),
            ...(Number.isFinite(thick) && thick > 0 ? {thickness: thick} : {})
          }]);
          return changed;
        }}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 3. Connect (Touching / Wires / Ribbon / FFC / Table)
  function renderConnectPreview(rightCol, tab, draft, faceRef) {
    faceRef.current?.close?.(); faceRef.current = null; rightCol.replaceChildren();
    const {model} = tab.state, contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    if (draft.kind === "touching" || draft.kind === "wires") {
      const fromC = contactsOf(draft.from), toC = contactsOf(draft.to);
      faceRef.current = Face.draw(rightCol, {
        sides: [
          {title: model.instances.get(draft.from[0])?.name || "From", up: "up", contacts: fromC.map(c => ({id: c.id, name: c.name, fitted: true}))},
          {title: model.instances.get(draft.to[0])?.name || "To", up: "down", contacts: toC.map(c => ({id: c.id, name: c.name, fitted: true}))}
        ],
        pairs: draft.pins.map(p => ({from: p.from, to: p.to, state: "joined", via: p.via ? draft.harness?.parts?.find(x => x.id === p.via)?.comment : undefined})),
        label: "Connector pairing preview"
      });
    } else {
      const plugs = draft.plugs.map((pl, i) => ({title: model.instances.get(pl.on[0])?.name || ("End " + (i + 1)), face: pl.face || "front"}));
      const ways = Math.min(20, Math.max(2, contactsOf(draft.plugs[0].on).length || 6));
      const wires = Array.from({length: ways}, (_, w) => ({wire: w + 1, state: "joined", ends: draft.plugs.map(pl => ({name: contactsOf(pl.on)[w]?.name || String(w + 1)}))}));
      faceRef.current = Face.drawStrip(rightCol, {title: draft.name || "Cable", kind: draft.kind, ways, plugs, wires, label: "Cable preview"});
    }
  }

  function buildMateSection(tab, instances, draft, {pairByName, paint, paintPreview, harnessRef}) {
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
    const fromC = contactsOf(draft.from), toC = contactsOf(draft.to);
    const viaOpts = [["", "Direct"], ...(draft.harness?.parts || []).map(p => [p.id, p.comment || p.mpn || "Part"])];
    const pinBox = K.el("div", "asm-dlg-col");
    draft.pins.slice(0, 40).forEach((p, idx) => {
      const row = K.el("div", "asm-pair-row");
      row.append(
        K.select(fromC.map(c => [c.id, c.name]), {value: p.from, label: "From contact", onChange: v => { p.from = v; paintPreview(); }}),
        K.select(toC.map(c => [c.id, c.name]), {value: p.to, label: "To contact", onChange: v => { p.to = v; paintPreview(); }}),
        draft.kind === "wires" ? K.select(viaOpts, {value: p.via || "", label: "Through part", onChange: v => { if (v) p.via = v; else delete p.via; paintPreview(); }}) : K.el("span"),
        K.iconButton("close", "Remove pair", {size: "sm", run: () => { draft.pins.splice(idx, 1); paint(); }})
      );
      pinBox.append(row);
    });
    if (fromC.length && toC.length) pinBox.append(small("Add pin pair", {run: () => { draft.pins.push({from: fromC[0].id, to: toC[0].id}); paint(); }}));
    const extra = [];
    if (draft.kind === "touching") {
      extra.push(K.propRow("Mounted board", K.select([["", "Neither"], ["from", "From part is To board"], ["to", "To part is From board"]], {value: draft.partIsBoard, label: "Mounted board", onChange: v => { draft.partIsBoard = v; }})));
    } else {
      harnessRef.current = harness(draft.harness, h => { draft.harness = h; paintPreview(); });
      extra.push(harnessRef.current.el);
    }
    return [
      K.section("Ends", {},
        K.propRow("From", K.fieldWith(K.select(instOpts, {value: draft.from[0], label: "From board", onChange: id => { draft.from = [id, firstFace(id)]; pairByName(); paint(); }}), K.select(faceOpts(draft.from[0]), {value: draft.from[1], label: "From connector", onChange: id => { draft.from[1] = id; pairByName(); paint(); }}))),
        K.propRow("To", K.fieldWith(K.select(instOpts, {value: draft.to[0], label: "To board", onChange: id => { draft.to = [id, firstFace(id)]; pairByName(); paint(); }}), K.select(faceOpts(draft.to[0]), {value: draft.to[1], label: "To connector", onChange: id => { draft.to[1] = id; pairByName(); paint(); }}))),
        K.propRow("Name", K.field({value: draft.name, placeholder: "Connection name", label: "Name", onInput: v => { draft.name = v; }})),
        ...extra),
      K.section("Pairs", {count: draft.pins.length, actions: [small("Pair by name", {run: () => { pairByName(); paint(); }}), small("Clear pins", {run: () => { draft.pins = []; paint(); }})]}, pinBox)
    ];
  }

  function buildCableSection(tab, instances, draft, {paint, paintPreview}) {
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
    const plugRows = draft.plugs.map((pl, idx) => {
      const row = K.el("div", "asm-dlg-col"), r1 = K.el("div", "asm-plug-row");
      r1.append(
        K.select(instOpts, {value: pl.on[0], label: "End " + (idx + 1) + " board", onChange: id => { pl.on = [id, firstFace(id)]; paint(); }}),
        K.select(faceOpts(pl.on[0]), {value: pl.on[1], label: "End " + (idx + 1) + " connector", onChange: id => { pl.on[1] = id; paint(); }}),
        draft.plugs.length > 2 ? K.iconButton("close", "Remove end", {size: "sm", run: () => { draft.plugs.splice(idx, 1); paint(); }}) : K.el("span")
      );
      row.append(r1);
      if (draft.kind !== "table") row.append(
        K.propRow("Face", K.segmented([["front", "This face"], ["back", "Other face"]], {value: pl.face || "front", size: "sm", label: "Face", onChange: v => { pl.face = v; paintPreview(); }})),
        ...(draft.kind === "ribbon" ? [K.propRow("Contact 1", K.segmented([["first", "Marked edge"], ["last", "Other edge"]], {value: pl.stripe || "first", size: "sm", label: "Contact 1", onChange: v => { pl.stripe = v; paintPreview(); }}))] : []),
        K.propRow("Along", K.field({type: "number", value: pl.along != null ? String(pl.along) : "", unit: "mm", label: "Along", onInput: v => { pl.along = v.trim() === "" ? undefined : Number(v); }}))
      );
      return row;
    });
    const addSocket = draft.kind !== "ffc" ? [small("Add socket", {run: () => { draft.plugs.push({id: G.WaffleUUID.next(), on: [instances[0].id, firstFace(instances[0].id)], face: "front", stripe: "first", along: (draft.plugs.at(-1)?.along ?? 0) + 60}); paint(); }})] : [];
    return [
      K.section("Cable", {},
        K.propRow("Name", K.field({value: draft.name, placeholder: "W1", label: "Run name", onInput: v => { draft.name = v; }})),
        K.propRow("Cable", K.field({value: draft.cableName, placeholder: "RC10-60", label: "Cable name", onInput: v => { draft.cableName = v; }})),
        K.propRow("Buy", K.segmented([["parts", "Parts"], ["drawing", "To drawing"], ["ready", "Ready"]], {value: draft.supply, size: "sm", label: "Supply", onChange: v => { draft.supply = v; }}))),
      K.section("Ends", {count: draft.plugs.length, actions: addSocket}, ...plugRows)
    ];
  }

  async function connect(tab, existingId = null) {
    const {model} = tab.state, instances = [...model.instances.values()].sort(byName);
    if (instances.length < 2) throw Error("Add at least two boards before connecting them.");
    const exMate = existingId ? model.mates.get(existingId) : null, exRun = existingId ? model.runs.get(existingId) : null, exCable = exRun ? model.cables.get(exRun.cable) : null;
    const firstFace = id => boardInterfaces(tab, id)[0]?.id || "", contactsOf = end => boardInterfaces(tab, end[0]).find(f => f.id === end[1])?.contacts || [];
    const draft = {
      kind: exRun ? (exCable?.kind || "ribbon") : exMate ? (exMate.harness ? "wires" : "touching") : "touching",
      name: exMate?.name || exRun?.name || "",
      from: exMate ? [...exMate.from] : [instances[0].id, firstFace(instances[0].id)],
      to: exMate ? [...exMate.to] : [instances[1].id, firstFace(instances[1].id)],
      pins: exMate ? exMate.pins.map(p => ({...p})) : [], partIsBoard: exMate?.partIsBoard || "",
      harness: exMate?.harness ? JSON.parse(JSON.stringify(exMate.harness)) : null,
      plugs: exRun ? exRun.plugs.map(p => ({...p, on: [...p.on]})) : [
        {id: G.WaffleUUID.next(), on: [instances[0].id, firstFace(instances[0].id)], face: "front", stripe: "first", along: 0},
        {id: G.WaffleUUID.next(), on: [instances[1].id, firstFace(instances[1].id)], face: "front", stripe: "first", along: 60}
      ],
      cableName: exCable?.name || "", supply: exCable?.supply || "parts",
      tableWires: exCable?.wires ? JSON.parse(JSON.stringify(exCable.wires)) : []
    };
    const pairByName = () => { const a = contactsOf(draft.from), byB = new Map(contactsOf(draft.to).map(c => [c.name.toLowerCase(), c])); draft.pins = a.filter(c => byB.has(c.name.toLowerCase())).map(c => ({from: c.id, to: byB.get(c.name.toLowerCase()).id})); };
    if (!exMate && !exRun && draft.from[1] && draft.to[1]) pairByName();

    const leftCol = K.el("div", "asm-dlg-col"), rightCol = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(leftCol, rightCol);
    const harnessRef = {current: null}, faceRef = {current: null};
    const paintPreview = () => renderConnectPreview(rightCol, tab, draft, faceRef);
    function paint() {
      leftCol.replaceChildren(K.propRow("Joined by", K.segmented([["touching", "Touching"], ["wires", "Wires"], ["ribbon", "Ribbon"], ["ffc", "FFC"], ["table", "Table"]], {
        value: draft.kind, size: "sm", label: "Connection kind",
        onChange: v => { draft.kind = v; if (v === "wires" && !draft.harness) draft.harness = {name: "Lead", parts: []}; paint(); }
      })));
      leftCol.append(...(draft.kind === "touching" || draft.kind === "wires" ? buildMateSection(tab, instances, draft, {pairByName, paint, paintPreview, harnessRef}) : buildCableSection(tab, instances, draft, {paint, paintPreview})));
      paintPreview();
    }
    paint();

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: existingId ? t("assembly.dlg.edit_connect") : t("assembly.dlg.connect"), size: "large", labelWidth: 96, body: [wrap],
      onClose() { faceRef.current?.close?.(); },
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: existingId ? t("assembly.dlg.save") : t("assembly.dlg.connect_btn"), role: "primary", async run() {
          const name = (draft.name || `${model.instances.get(draft.from[0])?.name || "Board"} to ${model.instances.get(draft.to[0])?.name || "Board"}`).trim();
          if (draft.kind === "touching" || draft.kind === "wires") {
            changed = await tab.edit([{op: "connect", ...(exMate && {id: exMate.id}), name, from: draft.from, to: draft.to, pins: draft.pins, ...(draft.kind === "wires" ? {harness: harnessRef.current ? harnessRef.current.get() : draft.harness} : {}), ...(draft.kind === "touching" && draft.partIsBoard ? {partIsBoard: draft.partIsBoard} : {})}]);
          } else {
            const ends = draft.plugs.map(pl => ({id: pl.id, ...(pl.along != null && Number.isFinite(pl.along) && {along: pl.along}), ...(draft.kind !== "table" && {face: pl.face || "front"}), ...(draft.kind === "ribbon" && {stripe: pl.stripe || "first"})}));
            const tableWires = draft.kind === "table" ? (draft.tableWires.length ? draft.tableWires : contactsOf(draft.plugs[0].on).map((_, idx) => Object.fromEntries(draft.plugs.map(pl => [pl.id, contactsOf(pl.on)[idx]?.name || String(idx + 1)])))) : undefined;
            changed = await tab.edit([{op: "connect_cable", ...(exRun && {id: exRun.id}), name, cable: {kind: draft.kind, name: (draft.cableName || name).trim(), supply: draft.supply, ends, ...(tableWires && {wires: tableWires})}, plugs: draft.plugs.map(pl => ({id: pl.id, on: pl.on}))}]);
          }
          return changed;
        }}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 4. Copy Pairing & W2 Joint Statement
  async function copyPairing(tab, mateId) {
    const {model} = tab.state, mate = model.mates.get(mateId) || [...model.mates.values()][0];
    if (!mate) throw Error("Choose a connection first.");
    const instances = [...model.instances.values()].sort(byName), firstFace = id => boardInterfaces(tab, id)[0]?.id || "";
    const targets = [{name: mate.name + " copy", from: [instances[0].id, firstFace(instances[0].id)], to: [instances[Math.min(1, instances.length - 1)].id, firstFace(instances[Math.min(1, instances.length - 1)].id)]}];
    const listBox = K.el("div", "asm-dlg-col");
    function paint() {
      const instOpts = instances.map(i => [i.id, i.name]), faceOpts = id => boardInterfaces(tab, id).map(f => [f.id, f.name]);
      listBox.replaceChildren(...targets.map((tg, idx) => {
        const row = K.el("div", "asm-dlg-col");
        row.append(
          K.propRow("Name", K.field({value: tg.name, label: "Name", onInput: v => { tg.name = v; }})),
          K.propRow("From", K.fieldWith(K.select(instOpts, {value: tg.from[0], label: "From board", onChange: id => { tg.from = [id, firstFace(id)]; paint(); }}), K.select(faceOpts(tg.from[0]), {value: tg.from[1], label: "From connector", onChange: id => { tg.from[1] = id; }}))),
          K.propRow("To", K.fieldWith(K.select(instOpts, {value: tg.to[0], label: "To board", onChange: id => { tg.to = [id, firstFace(id)]; paint(); }}), K.select(faceOpts(tg.to[0]), {value: tg.to[1], label: "To connector", onChange: id => { tg.to[1] = id; }})))
        );
        if (targets.length > 1) row.append(small("Remove target", {run: () => { targets.splice(idx, 1); paint(); }}));
        return row;
      }));
    }
    paint();
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.copy_pairing") + " · " + mate.name, size: "medium", labelWidth: 96,
      body: [K.section("Target connections", {actions: [small("Add target", {run: () => { targets.push({name: mate.name + " " + (targets.length + 2), from: [...targets[0].from], to: [...targets[0].to]}); paint(); }})]}, listBox)],
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: "Copy pairing", role: "primary", async run() { changed = await tab.edit([{op: "copy_pairing", mate: mate.id, to: targets}]); return changed; }}]
    });
    await dlg.done;
    return changed;
  }

  /** W2 joint statement: asks user explicitly for opening direction, mating distance, and play (never guesses silently). */
  async function jointStatement(tab, instId, faceId) {
    const face = boardInterfaces(tab, instId).find(f => f.id === faceId);
    const draft = {dir: "0,0,1", at: "0", nearer: "0.2", farther: "0.2", beside: "0.5", bend: "2"};
    const body = K.section(face?.name || "Connector", {note: "State where the mating partner arrives and how much play is allowed. Waffle asks and never guesses silently."},
      K.propRow("Opening direction", K.select([["0,0,1", "Away from top (+Z)"], ["0,0,-1", "Away from bottom (-Z)"], ["1,0,0", "Right (+X)"], ["-1,0,0", "Left (-X)"], ["0,1,0", "Up (+Y)"], ["0,-1,0", "Down (-Y)"]], {value: draft.dir, label: "Opening direction", onChange: v => { draft.dir = v; }})),
      K.propRow("Mating distance", K.field({type: "number", value: draft.at, unit: "mm", label: "Mating distance", onInput: v => { draft.at = v; }})),
      K.propRow("Play nearer", K.field({type: "number", value: draft.nearer, unit: "mm", label: "Play nearer", onInput: v => { draft.nearer = v; }})),
      K.propRow("Play farther", K.field({type: "number", value: draft.farther, unit: "mm", label: "Play farther", onInput: v => { draft.farther = v; }})),
      K.propRow("Play beside", K.field({type: "number", value: draft.beside, unit: "mm", label: "Play beside", onInput: v => { draft.beside = v; }})),
      K.propRow("Allowed bend", K.field({type: "number", value: draft.bend, unit: "°", label: "Allowed bend", onInput: v => { draft.bend = v; }}))
    );
    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.joint"), size: "small", labelWidth: 120, body: [body],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: t("assembly.dlg.save"), role: "primary", async run() {
          const dir = draft.dir.split(",").map(Number), dist = Number(draft.at);
          if (!Number.isFinite(dist)) throw Error("Enter a valid mating distance.");
          const play = {nearer: Math.max(0, Number(draft.nearer) || 0), farther: Math.max(0, Number(draft.farther) || 0), beside: Math.max(0, Number(draft.beside) || 0), bend: Math.max(0, Number(draft.bend) || 0)};
          changed = await tab.edit([{op: "set_connector", on: [instId, faceId], kind: "joint", opens: {at: [0, 0, 0], dir}, at: dist, play}]);
          return changed;
        }}
      ]
    });
    await dlg.done;
    return changed;
  }

  // ------------------------------------------------------------------ 5. Review Update
  async function reviewUpdate(tab, sourceId) {
    const {model, boards} = tab.state, src = model.sources.get(sourceId) || [...model.sources.values()][0];
    if (!src) throw Error("Choose a board to update.");
    const insts = [...model.instances.values()].filter(i => i.source === src.id).sort(byName);
    const key = boards.find(b => insts.some(i => i.id === b.instance))?.child || G.WaffleAssemblyTree.keyOf(src);
    const revs = (await tab.reader.ask("assembly.choices", {key}, {signal: tab.signal})).revisions || [];
    let targetRev = revs.filter(r => r.status === "released").at(-1) || "working";
    if (src.revision !== "working" && targetRev !== "working" && targetRev.id === src.revision.id) targetRev = "working";
    const pickedInstances = new Set(insts.map(i => i.id));
    const topBar = K.el("div", "ui-toolbar"), reviewGrid = K.el("div", "asm-review"), body = K.el("div", "asm-dlg-col");
    body.append(topBar, reviewGrid);
    let lastTry = null, dlg = null, changed = false;

    async function runTry() {
      const revArg = targetRev === "working" ? "working" : {id: targetRev.id, root: targetRev.root, letter: targetRev.letter};
      try { lastTry = await tab.reader.ask("assembly.try", {product: tab.given(), edits: [{op: "update_revision", source: src.id, revision: revArg}]}, {signal: tab.signal}); }
      catch (e) { /* silent: probe. Shown in the dialog danger notice below. */ lastTry = {error: e.message}; }
      paint();
    }
    async function applyUpdate(subset) {
      const revArg = targetRev === "working" ? "working" : {id: targetRev.id, root: targetRev.root, letter: targetRev.letter};
      changed = await tab.edit([{op: "update_revision", source: src.id, revision: revArg, ...(subset ? {instances: subset} : {})}]);
      return changed;
    }
    async function pickSubset() {
      const checks = insts.map(i => K.checkbox(i.name, {checked: pickedInstances.has(i.id), onChange: c => { if (c) pickedInstances.add(i.id); else pickedInstances.delete(i.id); }}));
      await G.WaffleShell.dialog({title: "Accept for selected boards", size: "small", body: [K.section("Boards", {}, ...checks)], actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: "Accept", role: "primary", run: () => applyUpdate([...pickedInstances])}]}).done;
      if (changed) dlg?.close();
      return false;
    }
    function paint() {
      const revSel = K.select([...revs.map(r => [r.id, `Rev ${r.letter} (${r.status})`]), ["working", t("assembly.dlg.working")]], {value: targetRev === "working" ? "working" : targetRev.id, label: "Change to", onChange: id => { targetRev = id === "working" ? "working" : revs.find(r => r.id === id) || "working"; void runTry(); }});
      topBar.replaceChildren(...K.toolbar([K.statusLine("Now " + revText(src.revision)), K.toolbarField("Change to", revSel)], {label: "Revision"}).childNodes);
      const leftFig = K.el("figure"), rightFig = K.el("figure"), summary = K.el("div");
      Face.drawBoard(leftFig, {title: src.name, subtitle: revText(src.revision) + " (used now)", size: [80, 56], contacts: []});
      Face.drawBoard(rightFig, {title: src.name, subtitle: revText(targetRev), size: [80, 56], contacts: []});
      if (!lastTry) summary.append(K.statusLine("Comparing revisions…"));
      else if (lastTry.error) summary.append(K.notice({tone: "danger", text: lastTry.error}));
      else {
        const changes = (lastTry.changes || []).map(c => K.row({title: (c.before?.from?.name || c.after?.from?.name || "Contact") + " → " + (c.before?.to?.name || c.after?.to?.name || ""), detail: `${c.before?.state || "none"} → ${c.after?.state || "none"}`}));
        const added = (lastTry.added || []).map(f => K.row({title: f.text, lead: K.dot("danger", {label: f.severity})}));
        const gone = (lastTry.gone || []).map(f => K.row({title: f.text, lead: K.dot("success", {label: "Resolved"})}));
        summary.append(
          K.section("Changed contacts", {count: changes.length}, changes.length ? K.list(changes, {role: "list", label: "Changed contacts"}) : K.statusLine("No contact changes.")),
          K.section("New problems", {count: added.length}, added.length ? K.list(added, {role: "list", label: "New problems"}) : K.statusLine("No new problems.")),
          ...(gone.length ? [K.section("Resolved problems", {count: gone.length}, K.list(gone, {role: "list", label: "Resolved problems"}))] : []),
          ...(lastTry.variants?.length ? [K.statusLine("Also differs in: " + lastTry.variants.map(v => v.name).join(", "))] : [])
        );
      }
      reviewGrid.replaceChildren(leftFig, rightFig, summary);
      if (dlg) {
        const isWorking = targetRev === "working" || targetRev.status !== "released";
        dlg.update({actions: [...(insts.length > 1 ? [{label: "Accept for…", role: "utility", run: pickSubset}] : []), {label: "Keep " + revText(src.revision), role: isWorking ? "primary" : "dismiss"}, {label: "Accept " + revText(targetRev), role: isWorking ? "secondary" : "primary", run: () => applyUpdate(null)}]});
      }
    }
    dlg = G.WaffleShell.dialog({
      title: `${t("assembly.dlg.review_update")} · ${src.name}${insts.length > 1 ? " × " + insts.length : ""}`,
      size: "large", labelWidth: 96, body: [body], status: K.statusLine("Only this product changes. No child project is written."),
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
    const picked = new Set(allContacts.filter(c => preSel.has(c.ownerId)).map((_, i) => i));
    if (!picked.size && allContacts.length <= 16) allContacts.forEach((_, i) => picked.add(i));
    const draft = {name: "J1", rows: allContacts.map((c, i) => ({checked: picked.has(i), name: c.ref ? (c.terminal ? `${c.ref}.${c.terminal}` : c.ref) : ("P" + (i + 1)), role: "", required: true, contact: c}))};
    const listWrap = K.el("div", "asm-contacts");
    listWrap.append(K.analysisTable(["Include", "Name", "Role", "Required", "Pad / Net"], draft.rows, r => {
      const tr = K.el("tr"), td1 = K.el("td"), td2 = K.el("td"), td3 = K.el("td"), td4 = K.el("td");
      td1.append(K.checkbox("", {checked: r.checked, label: "Include " + r.name, onChange: c => { r.checked = c; }}));
      td2.append(K.field({value: r.name, label: "Contact name", onInput: v => { r.name = v; }}));
      td3.append(K.field({value: r.role, placeholder: "signal / return / …", label: "Role", onInput: v => { r.role = v; }}));
      td4.append(K.checkbox("", {checked: r.required, label: "Required", onChange: c => { r.required = c; }}));
      tr.append(td1, td2, td3, td4, K.el("td", null, [r.contact.ref, r.contact.terminal, r.contact.net].filter(Boolean).join(" · ") || "Land"));
      return tr;
    }, {tableClass: "ui-table asm-table", empty: "No plated pads or lands found on this board."}));

    let changed = false;
    const dlg = G.WaffleShell.dialog({
      title: t("assembly.dlg.publish") + " · " + doc.name, size: "large", labelWidth: 120,
      body: [K.section("Connector", {}, K.propRow("Interface name", K.field({value: draft.name, label: "Interface name", onInput: v => { draft.name = v; }})), listWrap)],
      actions: [
        {label: t("assembly.dlg.cancel"), role: "dismiss"},
        {label: "Publish", role: "primary", run() {
          if (!now()) throw Error("The board changed. Open Publish interface again.");
          const chosen = draft.rows.filter(r => r.checked).map(r => ({name: r.name.trim() || "P", role: r.role.trim(), required: r.required, ownerId: r.contact.ownerId, ...(r.contact.terminal !== undefined && {terminal: r.contact.terminal}), ...(r.contact.land && {land: true})}));
          let keys = [];
          G.Waffle.editOrThrow(host, () => { keys = S.edit(host.project(), {op: "publish", name: draft.name.trim() || "Interface", pcb: doc.id, contacts: chosen}).keys; }, "Publish interface", () => [{fields: keys}]);
          host.info(t("assembly.dlg.published", {name: draft.name.trim() || "Interface"}));
          changed = true; return true;
        }}
      ]
    });
    await dlg.done;
    return changed;
  }

  async function contacts(tab, sourceId) {
    const {model, boards} = tab.state, instances = [...model.instances.values()].sort(byName);
    if (!instances.length) throw Error("Add a board first.");
    const src = model.sources.get(sourceId);
    if (!src || src.pcb === null) {
      const draft = {name: "Link", instance: instances[0].id, iface: boardInterfaces(tab, instances[0].id)[0]?.id || ""}, box = K.el("div", "asm-dlg-col");
      function paint() {
        const faces = boardInterfaces(tab, draft.instance); if (!faces.some(f => f.id === draft.iface)) draft.iface = faces[0]?.id || "";
        box.replaceChildren(
          K.propRow("Name", K.field({value: draft.name, label: "Published connector name", onInput: v => { draft.name = v; }})),
          K.propRow("Installed board", K.select(instances.map(i => [i.id, i.name]), {value: draft.instance, label: "Installed board", onChange: id => { draft.instance = id; paint(); }})),
          K.propRow("Connector", K.select(faces.map(f => [f.id, f.name]), {value: draft.iface, label: "Connector", onChange: id => { draft.iface = id; }}))
        );
      }
      paint();
      let changed = false;
      await G.WaffleShell.dialog({
        title: t("assembly.dlg.contacts"), size: "medium", labelWidth: 120,
        body: [K.section("Publish a connector of this product", {note: "Products that contain this product connect to this published connector."}, box)],
        actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: "Publish", role: "primary", async run() { if (!draft.iface) throw Error("Choose a connector."); changed = await tab.edit([{op: "publish", name: draft.name.trim() || "Link", on: [draft.instance, draft.iface]}]); return changed; }}]
      }).done;
      return changed;
    }
    const key = boards.find(b => model.instances.get(b.instance)?.source === src.id)?.child || G.WaffleAssemblyTree.keyOf(src);
    const list = await tab.reader.ask("assembly.contacts", {key, revision: src.revision, pcb: src.pcb, variant: null}, {signal: tab.signal});
    const rows = list.slice(0, 80).map((c, i) => ({checked: false, name: c.ref ? `${c.ref}.${c.terminal || i + 1}` : "P" + (i + 1), role: "", required: true, c}));
    const tbl = K.analysisTable(["Include", "Name", "Role", "Pad / Net"], rows, r => {
      const tr = K.el("tr"), td1 = K.el("td"), td2 = K.el("td"), td3 = K.el("td");
      td1.append(K.checkbox("", {checked: r.checked, label: r.name, onChange: c => { r.checked = c; }}));
      td2.append(K.field({value: r.name, label: "Name", onInput: v => { r.name = v; }}));
      td3.append(K.field({value: r.role, label: "Role", onInput: v => { r.role = v; }}));
      tr.append(td1, td2, td3, K.el("td", null, [r.c.ref, r.c.terminal, r.c.net].filter(Boolean).join(" · ")));
      return tr;
    }, {tableClass: "ui-table asm-table", empty: "No contacts found."});
    let ifaceName = "Edge", changed = false;
    await G.WaffleShell.dialog({
      title: t("assembly.dlg.contacts") + " · " + src.name, size: "large", labelWidth: 120,
      body: [K.section("Product-side contacts", {}, K.propRow("Interface name", K.field({value: ifaceName, label: "Interface name", onInput: v => { ifaceName = v; }})), tbl)],
      actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}, {label: t("assembly.dlg.save"), role: "primary", async run() {
        const picked = rows.filter(r => r.checked).map(r => ({name: r.name.trim() || "P", role: r.role.trim(), required: r.required, ownerId: r.c.ownerId, ...(r.c.terminal !== undefined && {terminal: r.c.terminal}), ...(r.c.land && {land: true})}));
        changed = await tab.edit([{op: "publish", name: ifaceName.trim() || "Edge", pcb: src.pcb, project: src.project.id, contacts: picked}]);
        return changed;
      }}]
    }).done;
    return changed;
  }

  async function locate(tab, sourceId) {
    const src = tab.state.model.sources.get(sourceId) || [...tab.state.model.sources.values()][0];
    if (!src) throw Error("Choose a board to locate.");
    if (typeof tab.reader.locate !== "function") { tab.host.info(t("assembly.dlg.locate") + ": open a saved project folder on desktop to choose another folder."); return false; }
    const nextPath = await tab.reader.locate(src);
    if (!nextPath) return false;
    if (nextPath !== src.project.path) await tab.edit([{op: "set", id: src.id, values: {project: {...src.project, path: nextPath}}}]);
    else await tab.refresh();
    return true;
  }

  // ------------------------------------------------------------------ 7. Release (ladder, builds, shared findings checks, draft waivers before freeze)
  const STEP_TEXT = {
    never: () => "Has no released revision. Release it in its own window.",
    changed: s => `Changed since Rev ${s.letter}. Release it in its own window.`,
    merged: s => `Rev ${s.letter} changed by a merge. Start a new revision.`,
    waits: s => `After ${(s.after || []).join(", ")}.`,
    unreleased: s => `Rev ${s.letter} is a draft, not released.`,
    unpinned: s => `Rev ${s.letter} does not pin ${(s.after || []).join(", ")}. It needs a new revision.`,
    unread: s => s.text || "Could not be read."
  };

  async function collectFitBuilds(tab, buildArg) {
    const builds = Array.isArray(buildArg) ? buildArg : [{variant: null, quantity: buildArg}];
    if (![...tab.state.model.instances.values()].some(i => i.pose)) return {fit: undefined, baseFit: undefined};
    const product = tab.given(), fit = [];
    for (const b of builds) fit.push(await tab.reader.ask("assembly.clearance", {product, variant: b.variant ?? null}, {signal: tab.signal}));
    const baseFit = builds.some(b => (b.variant ?? null) === null) ? undefined : await tab.reader.ask("assembly.clearance", {product, variant: null}, {signal: tab.signal});
    return {fit, baseFit};
  }

  function paintReleaseColumns(leftCol, rightCol, tab, ctx) {
    const {ladder, gateRows, reasons, vs, hasVs, counts, getIncludeBase, setIncludeBase, isDraft, freezeOpt, loadGate, updateFooter} = ctx;
    leftCol.replaceChildren(); rightCol.replaceChildren();
    const blockedSteps = ladder.steps || [];
    if (blockedSteps.length) {
      const sRows = blockedSteps.map(s => K.row({
        title: s.name, detail: (STEP_TEXT[s.state] || (() => s.state))(s),
        lead: K.dot(s.state === "waits" ? "warning" : "danger", {label: s.state}),
        actions: s.state === "unread" ? [small("Locate…", {run: () => tab.command("assembly-locate")})]
          : s.state !== "waits" ? [small("Open " + s.name, {run: () => tab.openChild({name: s.name, project: {id: s.project, path: s.path}})})] : [],
        reveal: false
      }));
      leftCol.append(K.section(t("assembly.dlg.release_first"), {count: sRows.length}, K.list(sRows, {role: "list", label: t("assembly.dlg.release_first")})));
    } else {
      const cRows = gateRows.map(g => {
        const box = K.el("div"), tone = g.status === "fail" ? "danger" : g.status === "warn" ? "warning" : "success";
        const detail = [g.summary, g.carried ? `Carried from ${g.carried.from}: ${g.carried.reason}` : "", g.variants?.length ? "Variants: " + g.variants.join(", ") : "", g.blocking_keys?.length > 1 ? plural(g.blocking_keys.length, "blocking finding") : ""].filter(Boolean).join(" · ");
        box.append(K.row({title: g.label, detail, lead: K.dot(tone, {label: g.status})}));
        if (g.status === "fail" && g.overridable !== false) {
          const rf = K.field({value: reasons.get(g.id) || "", placeholder: "Reason to pass / waive…", label: "Reason for " + g.label, onInput: v => { reasons.set(g.id, v); updateFooter(); }});
          const rWrap = K.el("div", "asm-reason"); rWrap.append(K.propRow("Reason", rf)); box.append(rWrap);
        }
        return box;
      });
      leftCol.append(K.section(t("assembly.dlg.checks"), {count: gateRows.length}, ...cRows));
    }

    const buildGrid = K.el("div", "asm-build-grid");
    if (hasVs) {
      for (const v of vs) buildGrid.append(K.el("span", null, v.name), K.stepper({value: counts.get(v.id) || 0, min: 0, max: Rows.LIMIT.quantity, label: v.name + " products", onChange: n => { counts.set(v.id, Math.max(0, n)); void loadGate(); }}));
      rightCol.append(K.section(t("assembly.dlg.build"), {}, buildGrid, K.checkbox("Also build the base design", {checked: getIncludeBase(), onChange: c => { setIncludeBase(c); if (c && !(counts.get(null) > 0)) counts.set(null, 1); void loadGate(); }})));
    } else {
      buildGrid.append(K.el("span", null, "Products"), K.stepper({value: counts.get(null) || 1, min: 1, max: Rows.LIMIT.quantity, label: "Products", onChange: n => { counts.set(null, Math.max(1, n)); void loadGate(); }}));
      rightCol.append(K.section(t("assembly.dlg.build"), {}, buildGrid));
    }
    if (isDraft) rightCol.append(K.section("Revision", {}, K.checkbox("Release revision " + freezeOpt.letter + " with this build", {checked: freezeOpt.on, onChange: c => { freezeOpt.on = c; }})));

    const allSteps = [...(ladder.used || []), ...(ladder.steps || [])];
    const tRows = allSteps.map(s => {
      const taken = (ladder.takes || []).find(tk => tk.source === s.source);
      const dotTone = ["used", "same", "bought", "none"].includes(s.state) ? "success" : s.state === "waits" || s.state === "obsolete" ? "warning" : "danger";
      return K.row({title: s.name, icon: "board", meta: metaOf(taken && K.badge("Takes Rev " + taken.revision.letter, "info"), s.letter ? "Rev " + s.letter : s.state, K.dot(dotTone, {label: s.state}))});
    });
    rightCol.append(K.section(t("assembly.dlg.whole"), {note: "Children are referenced, not included."}, tRows.length ? K.list(tRows, {role: "list", label: t("assembly.dlg.whole")}) : K.statusLine("No child projects.")));
  }

  async function executeReleaseBuild(tab, Rel, {bArg, gateRows, reasons, isDraft, freezeOpt, ladder, fitData}) {
    const host = tab.host, session = PS.capture(host, {revision: true});
    if (typeof host.requireProjectClosure === "function") await host.requireProjectClosure({purpose: "release"});
    if (!session()) throw Error("This product changed while preparing the release.");
    if (typeof tab.reader.models === "function") await tab.reader.models(tab.given(), {use: "release", options: {build: bArg}, signal: tab.signal});
    if (!session()) throw Error("This product changed while loading 3D models.");
    const date = new Date().toISOString(), overrides = [], keyReasons = new Map();
    for (const g of gateRows) {
      const reason = (reasons.get(g.id) || "").trim();
      if (g.status !== "fail" || !reason) continue;
      overrides.push({check: g.id, reason});
      if (g.blocking_keys?.length) for (const k of g.blocking_keys) keyReasons.set(k, reason);
    }
    // Apply takes + draft waivers BEFORE freeze() so Store.matchesDesign & designHash match 100% (findings.md §5).
    const draftCopy = G.Waffle.clone(host.project()), byKey = new Map();
    if (isDraft && keyReasons.size) {
      const builds = Array.isArray(bArg) ? bArg : [{variant: null, quantity: bArg}];
      const builtIds = new Set(builds.map(b => b.variant ?? null));
      const allVariantIds = G.Waffle.variants.list(draftCopy).map(v => v.id);
      const lists = [];
      for (const vid of [...new Set([...builds.map(b => b.variant ?? null), null])]) {
        const rep = await tab.reader.ask("assembly.report", {product: tab.given(), variant: vid}, {signal: tab.signal});
        lists.push([vid ?? "Base design", rep?.report?.findings || [], new Map()]);
      }
      for (const vid of allVariantIds) {
        if (builtIds.has(vid)) continue;
        const rep = await tab.reader.ask("assembly.report", {product: tab.given(), variant: vid}, {signal: tab.signal});
        const pinOnly = (rep?.report?.findings || []).filter(f => f.kind === "child-obsolete");
        if (pinOnly.length) lists.push([vid, pinOnly, new Map()]);
      }
      for (const f of [...(fitData.fit || []), ...(fitData.baseFit ? [fitData.baseFit] : [])]) {
        if (f?.findings?.length) lists.push(["fit", f.findings, new Map()]);
      }
      if (!session()) throw Error("This product changed while preparing waivers.");
      const merged = typeof Rel.mergeFindings === "function" ? Rel.mergeFindings(lists) : [];
      for (const {v} of merged) {
        if (!v) continue;
        let bucket = byKey.get(v.key);
        if (!bucket) byKey.set(v.key, bucket = []);
        bucket.push(v);
      }
    }
    let draftWaiversApplied = false;
    if (isDraft && keyReasons.size) {
      for (const [key, reason] of keyReasons) {
        for (const finding of byKey.get(key) || []) {
          if (finding && !finding.final && finding.places?.length && finding.places.every(p => G.WaffleWaivers.placed(draftCopy, p))) {
            G.WaffleWaivers.waive(draftCopy, finding, {holds: finding.measure ? "while-not-worse" : "until-changed", note: reason, date});
            draftWaiversApplied = true;
          }
        }
      }
    }
    let frozen = null;
    if (freezeOpt.on && isDraft) {
      const takes = ladder.takes || [];
      const pinnedCopy = takes.length && typeof Rel.pinned === "function" ? Rel.pinned(draftCopy, takes) : draftCopy;
      const override = {};
      if (draftWaiversApplied) override.waivers = draftCopy.waivers;
      for (const {source} of takes) {
        const rowKey = "assembly." + source;
        if (pinnedCopy[rowKey] !== undefined) override[rowKey] = pinnedCopy[rowKey];
      }
      const files = typeof host.designFiles === "function" ? await host.designFiles(override) : null;
      if (!session()) throw Error("This product changed before freezing.");
      frozen = Rel.freeze(draftCopy, takes, {letter: freezeOpt.letter, notes: freezeOpt.notes, ...(files && {files}), date});
    }
    const made = await tab.reader.ask("assembly.release", {
      product: G.WaffleRevisionRecord.withoutSnapshotData(draftCopy),
      options: {build: bArg, date, overrides, ...(fitData.fit && {fit: fitData.fit}), ...(fitData.baseFit && {baseFit: fitData.baseFit}), ...(frozen && {frozen}), ...(draftWaiversApplied && {waivers: draftCopy.waivers})}
    }, {signal: tab.signal});

    await Rel.finish(made, {
      unchanged: async () => session() && (await tab.reader.current()),
      async write(files) {
        if (typeof host.exportFile !== "function" || !files?.length) return;
        const Zip = await G.WaffleLazy.need("WaffleZip");
        await host.exportFile((made.name || "assembly-release") + ".zip", Zip.create(files.map(f => ({name: f.name, data: f.data}))), {manufacturing: true});
      },
      apply(edit) {
        let keys = [];
        const runEdit = () => {
          const mergedEdit = draftWaiversApplied && edit.waivers === undefined ? {...edit, waivers: draftCopy.waivers} : edit;
          keys = Rel.apply(host.project(), mergedEdit).keys;
        };
        G.WaffleRevisionRecord.allow(() => G.Waffle.editOrThrow(host, runEdit, "Release " + made.name, () => [{fields: keys}]), host.project());
      }
    });
    host.info(t("assembly.dlg.release_done", {name: made.name}));
    return true;
  }

  async function release(tab) {
    const Rel = await G.WaffleLazy.need("WaffleAssemblyRelease");
    const product0 = tab.host.project(), vs = G.Waffle.variants.list(product0), hasVs = vs.length > 0;
    await tab.refresh({compare: true});
    const ladder = await tab.ensure("before", {force: true}) || {steps: [], used: [], takes: [], ready: false};
    const counts = new Map();
    if (hasVs) {
      const cur = Array.isArray(tab.state.build) ? tab.state.build : vs.map(v => ({variant: v.id, quantity: 1}));
      for (const v of vs) counts.set(v.id, cur.find(b => b.variant === v.id)?.quantity ?? 1);
      counts.set(null, cur.find(b => b.variant === null)?.quantity ?? 0);
    } else counts.set(null, typeof tab.state.build === "number" ? tab.state.build : 1);

    let includeBase = hasVs && (counts.get(null) || 0) > 0, gateRows = [], fitData = {fit: undefined, baseFit: undefined}, dlg = null, released = false, checking = true;
    const reasons = new Map(), isDraft = !G.WaffleRevisionRecord.locked(product0);
    const freezeOpt = {on: !!isDraft, letter: product0.revision?.letter || "A", notes: ""};
    const currentBuildArg = () => hasVs ? [...vs.filter(v => (counts.get(v.id) || 0) > 0).map(v => ({variant: v.id, quantity: counts.get(v.id)})), ...(includeBase ? [{variant: null, quantity: Math.max(1, counts.get(null) || 1)}] : [])] : Math.max(1, counts.get(null) || 1);
    const leftCol = K.el("div", "asm-dlg-col"), rightCol = K.el("div", "asm-dlg-col"), wrap = K.el("div", "asm-dlg-two");
    wrap.append(leftCol, rightCol);

    function updateFooter() {
      if (!dlg) return;
      const steps = ladder.steps || [], unwaived = gateRows.filter(g => g.status === "fail" && !(g.overridable !== false && (reasons.get(g.id) || "").trim()));
      const firstActionable = steps.find(s => s.state !== "waits");
      const statusText = checking ? "Checking…" : steps.length ? `${plural(steps.length, "project")} to release first.` : unwaived.length ? `${plural(unwaived.length, "check")} blocking release.` : t("assembly.dlg.ready");
      dlg.update({
        status: K.statusLine(statusText),
        actions: [
          {label: t("assembly.dlg.cancel"), role: "dismiss"},
          steps.length && firstActionable
            ? {label: "Open " + firstActionable.name, role: "primary", run: () => { void tab.openChild({name: firstActionable.name, project: {id: firstActionable.project, path: firstActionable.path}}); return true; }}
            : {label: freezeOpt.on ? "Release Rev " + freezeOpt.letter : "Release", role: "primary", disabled: checking || unwaived.length > 0 || steps.length > 0, async run() { released = await executeReleaseBuild(tab, Rel, {bArg: currentBuildArg(), gateRows, reasons, isDraft, freezeOpt, ladder, fitData}); return released; }}
        ]
      });
    }
    async function loadGate() {
      const bArg = currentBuildArg();
      if (Array.isArray(bArg) && !bArg.length) { checking = false; gateRows = []; paint(); return; }
      checking = true; updateFooter();
      if (typeof tab.reader.models === "function") await tab.reader.models(tab.given(), {use: "release", options: {build: bArg}, signal: tab.signal});
      fitData = await collectFitBuilds(tab, bArg);
      gateRows = await tab.reader.ask("assembly.gate", {product: tab.given(), options: {build: bArg, ...(fitData.fit && {fit: fitData.fit}), ...(fitData.baseFit && {baseFit: fitData.baseFit})}}, {signal: tab.signal});
      checking = false;
      paint();
    }
    const paint = () => {
      paintReleaseColumns(leftCol, rightCol, tab, {ladder, gateRows, reasons, vs, hasVs, counts, getIncludeBase: () => includeBase, setIncludeBase: v => { includeBase = v; }, isDraft, freezeOpt, loadGate, updateFooter});
      updateFooter();
    };
    dlg = G.WaffleShell.dialog({title: `${t("assembly.dlg.release")} · ${product0.name || "Product"}`, size: "large", labelWidth: 96, body: [wrap], status: K.statusLine("Checking…"), actions: [{label: t("assembly.dlg.cancel"), role: "dismiss"}]});
    paint(); void loadGate();
    await dlg.done;
    return released;
  }

  // ------------------------------------------------------------------ 8. Releases & Compare Builds
  async function compareBuilds(tab, recA, recB) {
    const recs = (tab.host.project().releases || []).filter(r => r?.build?.format === "waffle-build-1");
    if (recs.length < 2) throw Error("At least two assembly releases are needed to compare.");
    let a = recA || recs[recs.length - 2], b = recB || recs[recs.length - 1], filterVar = "all";
    const outBox = K.el("div", "asm-dlg-col"), bar = K.el("div", "ui-toolbar");
    async function runCompare() {
      const res = await tab.reader.ask("assembly.compare", {before: a, after: b}, {signal: tab.signal});
      const opts = recs.map(r => [r.id, `${r.name} (${String(r.date || "").slice(0, 10)})`]), vNames = [...new Set((res.variants || []).map(v => v.name))];
      bar.replaceChildren(...K.toolbar([
        K.toolbarField("From", K.select(opts, {value: a.id, label: "From release", onChange: id => { a = recs.find(r => r.id === id) || a; void runCompare(); }})),
        K.toolbarField("To", K.select(opts, {value: b.id, label: "To release", onChange: id => { b = recs.find(r => r.id === id) || b; void runCompare(); }})),
        ...(vNames.length > 1 ? [K.segmented([["all", "All variants"], ...vNames.map(n => [n, n])], {value: filterVar, size: "sm", label: "Variant", onChange: v => { filterVar = v; void runCompare(); }})] : [])
      ], {label: "Compare"}).childNodes);
      const lines = (res.lines || []).filter(l => filterVar === "all" || !l.only || l.only.includes(filterVar));
      outBox.replaceChildren(
        K.section("Changed", {count: lines.length}, K.analysisTable(["Item", "Before", "After", "Where", "Variants"], lines, l => {
          const tr = K.el("tr");
          tr.append(K.el("td", null, l.title), K.el("td", null, l.before || "–"), K.el("td", null, l.after || "–"), K.el("td", null, l.places?.length > 1 ? plural(l.places.length, "place") : (l.places?.[0] || "")), K.el("td", null, l.only?.length ? "Only in " + l.only.join(", ") : "All"));
          return tr;
        }, {tableClass: "ui-table asm-table", empty: "No differences."})),
        K.section("Quantities", {}, K.analysisTable(["Variant", a.name, b.name], res.variants || [], v => {
          const tr = K.el("tr"); tr.append(K.el("td", null, v.name), K.el("td", "is-number", String(v.before ?? 0)), K.el("td", "is-number", String(v.after ?? 0))); return tr;
        }, {tableClass: "ui-table asm-table"}))
      );
    }
    const dlg = G.WaffleShell.dialog({title: `${t("assembly.dlg.compare")} · ${tab.host.project().name || "Product"}`, size: "large", labelWidth: 96, body: [bar, outBox], actions: [{label: t("assembly.dlg.close"), role: "dismiss"}]});
    void runCompare(); await dlg.done; return false;
  }

  async function releases(tab) {
    const recs = (tab.host.project().releases || []).filter(r => r?.build?.format === "waffle-build-1").slice().reverse(), msgBox = K.el("div");
    const tbl = K.analysisTable(["Release", "Date", "Variants", ""], recs, r => {
      const tr = K.el("tr"), acts = K.el("td"), btns = K.el("span", "ui-row-actions");
      if (recs.length >= 2) btns.append(small(t("assembly.dlg.compare_btn"), {run: () => void compareBuilds(tab, recs.find(x => x.id !== r.id), r)}));
      btns.append(small(t("assembly.dlg.check_again"), {run: async () => {
        const res = await tab.reader.ask("assembly.again", {product: tab.given(), record: r}, {signal: tab.signal});
        msgBox.replaceChildren(K.notice({tone: res.same ? "success" : "warning", text: res.same ? `${r.name} matches the current children.` : `${r.name} differs (${plural(res.lines.length, "change")}).`}));
      }}));
      acts.append(btns);
      tr.append(K.el("td", null, r.name), K.el("td", null, String(r.date || "").slice(0, 10)), K.el("td", null, (r.build.variants || []).map(v => `${v.name} × ${v.quantity}`).join(", ")), acts);
      return tr;
    }, {tableClass: "ui-table asm-table", empty: "No assembly releases recorded yet."});
    await G.WaffleShell.dialog({title: `${t("assembly.dlg.releases")} · ${tab.host.project().name || "Product"}`, size: "large", labelWidth: 96, body: [msgBox, K.section(t("assembly.dlg.releases"), {count: recs.length}, tbl)], actions: [{label: t("assembly.dlg.close"), role: "dismiss"}]}).done;
    return false;
  }

  G.WaffleNavCommon.ready(host => host.registerAction("publish-interface", () => publish(host).catch(error => host.info(error.message))));
  return Object.freeze({addBoard, addPart, connect, copyPairing, jointStatement, reviewUpdate, contacts, locate, release, releases, compareBuilds, publish, harness});
})();
