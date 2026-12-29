"use strict";
// The multichannel commands of the editor: the Multichannel dialog (Project › Multichannel…), Update board from
// channels, and Copy room formats (Design › Rooms). The channels, the board sync and the layout replication live in
// multichannel.js (WaffleMultichannel); this module is the UI: app/lazy.js loads it on demand after WaffleMultichannel.
//   WaffleMultichannelUI.install(host)
globalThis.WaffleMultichannelUI = (() => {
  const A = () => globalThis.Waffle, H = () => globalThis.WaffleHierarchy, R = () => globalThis.WaffleRooms;
  const {NAMING, settings, store, decorate, channels, inlineChannels, syncPlan, applySync, renameChannels, syncSummary, detectTurn, replicatePlan,
    applyReplicate, replicateSummary, replicateIssues, isPart, plural, referenceGuess, idleWhy, sameChannelGroup, TURNS} = globalThis.WaffleMultichannel;

  // ------------------------------------------------------------------ dialogs
  let HOST = null;
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  const boardOf = () => {
    const h = HOST, p = h.project(), d = h.doc();
    return globalThis.Waffle.currentBoard(p, d);
  };
  /** Brings the board in line with the channels; throws the reason when it cannot. */
  function runSync() {
    const h = HOST, p = h.project(), board = boardOf();
    if (!board) throw Error("Add a board layout first.");
    const plan = syncPlan(p, board.id, h.defs());
    if (!plan.channels) return plan;
    if (plan.add.length || plan.update.length || plan.rooms.length || plan.renames.length) {
      if (h.doc().id !== board.id) h.selectDocument(board.id);
      const touched = [];
      A().editOrThrow(h, () => applySync(h.project(), plan, touched), undefined, () => touched);
    }
    return plan;
  }
  function syncCommand() {
    try {
      const plan = runSync();
      HOST.info(plan.channels ? syncSummary(plan) + (plan.issues.length ? " " + plan.issues[0] : "") : plan.issues[0]);
    } catch (e) {HOST.info(e.message);}
  }
  // A plain dialog: Channel naming (its Template and Number width when they apply) with the scope note as its help,
  // the naming preview, what the last button did (up to four buttons leave the footer no room for it), and the channels
  // as a table under a quiet Channels head.
  async function openManager() {
    const h = HOST, p = h.project();
    let isCurrent = WaffleProjectSession.capture(h, {document:true, object:false});
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!isCurrent()) return;
    const cfg = settings(p), state = {...cfg};
    const naming = K.select(Object.entries(NAMING), {value:cfg.naming, label:"Channel naming"});
    const template = K.field({value:cfg.template, label:"Naming template"}); template.spellcheck = false;
    const digits = K.select([1, 2, 3, 4].map(n => [n, n + " digit" + (n > 1 ? "s" : "")]), {value:cfg.digits});
    const namingRow = K.propRow("Channel naming", naming, {help:"Net labels inside a channel are local to it; ports and power ports are shared."});
    const tRow = K.propRow("Template", template, {help:"Template tokens: {ref}, {prefix}, {num}, {num0}, {gate}, {ch}, {path}, {n}, {alpha}."});
    const dRow = K.propRow("Number width", digits);
    const form = el("div"), preview = el("p"), roomsNote = el("p", "Design › Update PCB document creates a room for each channel.");
    form.append(namingRow, tRow, dRow);
    const channelsBody = el("div"), answer = el("div");
    answer.hidden = true; answer.setAttribute("role", "status");
    function notify(o) {answer.replaceChildren(K.notice(o)); answer.hidden = false; answer.scrollIntoView({block:"nearest"});}
    function current() {return {...h.project(), multichannel:{naming:state.naming, template:state.template, digits:state.digits}};}
    function paint() {
      let list = [], insts = [];
      const cp = current();
      try {insts = decorate(cp, H().instances(cp).instances); list = channels(cp, insts);} catch (e) {notify({tone:"danger", text:e.message});}
      const inlineList = inlineChannels(cp);
      const inlineOnly = !list.length && inlineList.length > 0;
      form.hidden = inlineOnly;
      tRow.hidden = inlineOnly || state.naming !== "custom";
      dRow.hidden = inlineOnly || state.naming !== "index";
      // Channels repeated on a sheet get their rooms from the ECO, not from this dialog.
      roomsNote.hidden = !inlineOnly;
      const first = insts.find(i => i.suffix && i.doc.items.some(isPart));
      const sample = first ? first.doc.items.find(isPart) : null;
      preview.textContent = sample
        ? sample.ref + " → " + insts.filter(i => i.doc === first.doc).slice(0, 4).map(i => i.designator(sample)).join(", ") + (insts.filter(i => i.doc === first.doc).length > 4 ? ", …" : "")
        : inlineOnly ? plural(inlineList.length, "channel") + " active (" + inlineList.slice(0, 4).map(x => x.channel.label).join(", ") + (inlineList.length > 4 ? ", …" : "") + ")." : "";
      preview.hidden = !preview.textContent;
      applyNaming.button.hidden = syncBoard.button.hidden = inlineOnly;
      const board = boardOf();
      if (!list.length && !inlineList.length) {channelsBody.replaceChildren(K.empty({text:"This project has no channels. Give a sheet symbol a Repeat(CH,1,4) designator, point several sheet symbols at one sheet, or use Edit › Repeat as channels."})); return;}
      const table = el("table", null, "ui-table"), head = el("tr"), body = el("tbody"), thead = el("thead");
      for (const [t, cls] of [["Channel"], ["Sheet"], ["Parts", "is-number"], ["On board", "is-number"], ["Room"]]) head.append(el("th", t, cls));
      thead.append(head); table.append(thead, body); table.setAttribute("aria-label", "Channels");
      const row = (label, sheet, parts, id) => {
        const placed = board ? board.items.filter(i => isPart(i) && i.channel === id).length : 0, room = board ? R().list(board).find(r => r.channel === id) : null;
        const tr = el("tr");
        tr.append(el("td", label), el("td", sheet), el("td", String(parts), "is-number"), el("td", board ? placed + " / " + parts : "—", "is-number"), el("td", room ? room.name : "—"));
        body.append(tr);
      };
      for (const c of list) row(c.label, c.sheetName, insts.filter(i => i.channelScope === c.id).reduce((n, i) => n + i.doc.items.filter(isPart).length, 0), c.id);
      for (const {channel: ch, doc: sdoc} of inlineList) {
        const memberIds = new Set(Object.values(ch.members || {}));
        row(ch.role === "master" ? ch.label + " (Master)" : ch.role === "unlinked" ? ch.label + " (Unlinked)" : ch.label, sdoc.name,
          sdoc.items.filter(i => isPart(i) && memberIds.has(i.id)).length, ch.id);
      }
      channelsBody.replaceChildren(table);
    }
    naming.onchange = () => {state.naming = naming.value; paint();};
    template.oninput = () => {if (/\{(ref|num|num0)\}/.test(template.value)) {state.template = template.value; paint();}};
    digits.onchange = () => {state.digits = +digits.value; paint();};
    // Says what a button did, or why it could not.
    const press = work => {
      try {const said = work(); paint(); notify(said);}
      catch (e) {paint(); notify({tone:"danger", text:e.message});}
    };
    const applyNaming = {label:"Apply naming", run:() => {
      if (!isCurrent()) return;
      const touched = [{fields:["multichannel"]}];
      press(() => {
        A().editOrThrow(h, () => {store(h.project(), state); renameChannels(h.project(), "*", touched);}, undefined, () => touched);
        return {tone:"success", text:"Channel naming saved; board designators follow it."};
      });
      return false;
    }};
    const syncBoard = {label:"Update board from channels", role:"primary", run:() => {
      if (!isCurrent()) return;
      press(() => {
        if (JSON.stringify(settings(h.project())) !== JSON.stringify({...settings(h.project()), ...state})) A().editOrThrow(h, () => store(h.project(), state), undefined, [{fields:["multichannel"]}]);
        try {
          const plan = runSync();
          if (!plan.channels) return {tone:"warning", text:"This project has no channels to update the board from."};
          return {tone:plan.issues.length ? "warning" : "success", text:syncSummary(plan), items:plan.issues.slice(0, 3)};
        } finally {isCurrent = WaffleProjectSession.capture(h, {document:true, object:false});} // Sync can select this project's board. Subsequent actions belong to it.
      });
      return false;
    }};
    const board = boardOf(), actions = [applyNaming, {label:"Close", role:"dismiss"}, syncBoard];
    if (board && R().list(board).length) actions.unshift({label:"Copy room formats…", role:"utility", run:() => {
      queueMicrotask(async () => {if (!isCurrent()) return; await h.selectDocument(board.id); h.act("room-replicate");});
    }});
    const d = WaffleShell.dialog({title:"Multichannel", labelWidth:120, body:[form, preview, roomsNote, answer, K.section("Channels", {quiet:true}, channelsBody)], actions});
    paint();
    return d;
  }
  async function openReplicate() {
    const h = HOST, board = h.doc();
    const rooms = R().list(board);
    if (!rooms.length) {h.info("This board has no rooms. Use Design → Update board from channels to create channel rooms."); return;}
    const current = WaffleProjectSession.capture(h, {document:true, object:false}), K = await WaffleLazy.need("WaffleUIKit");
    if (!current()) return;
    const picked = R().roomFor(board, {selection: h.selection()}), copper = R().roomCopper(board), idle = idleWhy(h.project());
    const reference = K.select(rooms.map(r => [r.id, r.name + " (" + WaffleI18n.plural(R().members(board, r).length, "part") + ", " + copper.get(r).owned.length + " copper)"]),
      {value:(picked || referenceGuess(board, rooms.filter(r => r.channel && !idle(r))) || rooms[0]).id, onChange:() => {targets(); report.hidden = true;}});
    const option = (label, disabled) => {const row = K.checkbox(label, {checked:true, disabled}); return {row, input:row.querySelector("input")};};
    const placement = option("Component placement (turned and mirrored per room)", true), routing = option("Routing: tracks, vias and polygon pours"),
      replace = option("Replace existing routing in the target rooms"), locked = option("Skip locked rooms, components and copper"), shape = option("Room shape");
    const applyTo = el("div"), report = el("div"); report.setAttribute("role", "status"); report.hidden = true;
    let boxes = [];
    // One row per room: whether to copy to it, its rotation and mirror, preset from its outline (detectTurn).
    function targets() {
      const rooms = R().list(h.doc()), ref = rooms.find(r => r.id === reference.value), body = el("tbody");
      boxes = [];
      for (const r of rooms) {
        if (r === ref) continue;
        const same = sameChannelGroup(ref, r), why = idle(r), seen = detectTurn(ref, r) || TURNS[0], tr = el("tr"), cells = ["td", "td", "td"].map(tag => el(tag));
        const use = K.checkbox(r.name + (r.locked ? " (locked)" : "") + (why ? " (" + why + ")" : same ? "" : " · another sheet"), {checked:same && !why});
        const rot = K.select([0, 90, 180, 270].map(a => [a, a + "°"]), {value:seen.rotation, label:"Rotation of " + r.name});
        const turned = K.checkbox("Mirror", {checked:seen.mirror}), mir = turned.querySelector("input"); mir.setAttribute("aria-label", "Mirror " + r.name);
        [use, rot, turned].forEach((node, n) => cells[n].append(node)); tr.append(...cells); body.append(tr);
        boxes.push({c:use.querySelector("input"), room:r.id, rot, mir, seen});
      }
      const table = el("table", null, "ui-table"), head = el("tr"), thead = el("thead");
      for (const title of ["Room", "Rotation", "Mirror"]) head.append(el("th", title));
      thead.append(head); table.append(thead, body); table.setAttribute("aria-label", "Rooms to copy to");
      applyTo.replaceChildren(boxes.length ? table : K.empty({text:"No other rooms."}));
    }
    // A turn the user left as detected stays the engine's to detect, so the report says where it came from.
    const options = () => {const on = boxes.filter(b => b.c.checked); return {reference:reference.value, targets:on.map(b => b.room),
      transforms:Object.fromEntries(on.filter(b => +b.rot.value !== b.seen.rotation || b.mir.checked !== b.seen.mirror).map(b => [b.room, {rotation:+b.rot.value, mirror:b.mir.checked}])),
      routing:routing.input.checked, replaceRouting:replace.input.checked, skipLocked:locked.input.checked, copyShape:shape.input.checked};};
    function notify(notice) {report.replaceChildren(K.notice(notice)); report.hidden = false; report.scrollIntoView({block:"nearest"});}
    function show(plan, done) {
      const issues = replicateIssues(plan);
      notify({tone:issues.length ? "warning" : done ? "success" : "info", text:(done ? "" : "Preview: ") + replicateSummary(plan), items:issues});
    }
    function plan() {
      const o = options(); if (!o.targets.length) {notify({tone:"warning", text:"Choose at least one target room."}); return null;}
      try {return replicatePlan(h.project(), board.id, h.defs(), o);} catch (e) {notify({tone:"danger", text:e.message}); return null;}
    }
    targets();
    return WaffleShell.dialog({title:"Copy room formats", frame:"banded", labelWidth:120, initialFocus:reference,
      body:[K.propRow("Reference room", reference), K.section("Apply to", {}, applyTo),
        K.section("Copy", {}, ...[placement, routing, replace, locked, shape].map(o => o.row)), report],
      actions:[
        {label:"Preview", role:"utility", run:() => {const p = plan(); if (p) show(p, false); return false;}},
        {label:"Close", role:"dismiss"},
        {label:"Apply", role:"primary", run:() => {
          const p = plan(); if (!p) return false;
          const touched = [];
          h.edit(() => applyReplicate(h.project(), p, h.defs(), touched), undefined, () => touched);
          show(p, true); h.info(replicateSummary(p));
          return false;
        }}]});
  }
  // A window waits for the library: a second command meanwhile, or while it is open, opens no second one.
  const single = open => {
    let opening = false, shown = null;
    return async () => {
      if (opening || shown?.open) return;
      opening = true;
      try {shown = await open();} catch (e) {HOST.info(e.message);} finally {opening = false;}
    };
  };
  const ACTIONS = {"multichannel":single(openManager), "mc-sync":syncCommand, "room-replicate":single(openReplicate)};
  function install(host) {
    HOST = host;
    for (const [a, f] of Object.entries(ACTIONS)) host.registerAction(a, () => {f();});
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once:true});

  return Object.freeze({install});
})();
