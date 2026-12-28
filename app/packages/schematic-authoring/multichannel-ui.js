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
  function button(parent, text, fn, primary) {const b = el("button", text); b.type = "button"; b.onclick = fn; if (primary) b.classList.add("is-primary"); parent.append(b); return b;}
  // The dialogs' stylesheet loads with the first dialog, not at startup.
  function stylesheet() {
    if (document.querySelector('link[href="packages/schematic-authoring/multichannel.css"]')) return;
    const l = el("link"); l.rel = "stylesheet"; l.href = "packages/schematic-authoring/multichannel.css"; document.head.append(l);
  }
  function dialog(title, cls) {
    stylesheet();
    document.querySelectorAll("dialog.mc-dialog").forEach(d => d.close());
    const d = el("dialog", null, "work-dialog mc-dialog " + (cls || "")), h = el("h2", title);
    h.id = "mc-title-" + A().id(); d.setAttribute("aria-labelledby", h.id); d.append(h);
    document.body.append(d); d.addEventListener("close", () => d.remove(), {once:true});
    return d;
  }
  function check(parent, text, on, disabled) {
    const l = el("label", null, "mc-check"), c = el("input"); c.type = "checkbox"; c.checked = !!on; c.disabled = !!disabled;
    l.append(c, el("span", text)); parent.append(l); return c;
  }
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
    let said;
    try {
      const plan = runSync();
      said = plan.channels ? syncSummary(plan) + (plan.issues.length ? " " + plan.issues[0] : "") : plan.issues[0];
    } catch (e) {said = e.message;}
    HOST.info(said);
  }
  // A plain dialog: Channel naming (its Template and Number width when they apply) with the scope note as its help,
  // the naming preview, the channels as a table under a quiet Channels head, and what the last button did: up to four
  // buttons leave the footer no room for it.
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
    function say(o) {answer.replaceChildren(K.notice(o)); answer.hidden = false;}
    function current() {return {...h.project(), multichannel:{naming:state.naming, template:state.template, digits:state.digits}};}
    function paint() {
      let list = [], insts = [];
      const cp = current();
      try {insts = decorate(cp, H().instances(cp).instances); list = channels(cp, insts);} catch (e) {say({tone:"danger", text:e.message});}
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
      thead.append(head); table.append(thead, body);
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
      let said;
      try {said = work();} catch (e) {said = {tone:"danger", text:e.message};}
      paint(); say(said);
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
    const d = WaffleShell.dialog({title:"Multichannel", labelWidth:120, body:[form, preview, roomsNote, K.section("Channels", {quiet:true}, channelsBody), answer], actions});
    paint();
    return d;
  }
  function openReplicate() {
    const h = HOST, board = h.doc();
    const current = WaffleProjectSession.capture(h, {document:true, object:false});
    const rooms = R().list(board);
    if (!rooms.length) {h.info("This board has no rooms. Use Design → Update board from channels to create channel rooms."); return;}
    const d = dialog("Copy room formats", "mc-replicate");
    const picked = R().roomFor(board, {selection: h.selection()});
    const form = el("div", null, "work-form mc-form"), refSel = el("select"); refSel.setAttribute("aria-label", "Reference room");
    const copper = R().roomCopper(board);
    for (const r of rooms) refSel.add(new Option(r.name + " (" + WaffleI18n.plural(R().members(board, r).length, "part") + ", " + copper.get(r).owned.length + " copper)", r.id));
    const idle = idleWhy(h.project());
    refSel.value = (picked || referenceGuess(board, rooms.filter(r => r.channel && !idle(r))) || rooms[0]).id;
    const l = el("label"); l.append(el("span", "Reference room"), refSel); form.append(l); d.append(form);
    const targetsBox = el("fieldset", null, "mc-targets"); targetsBox.append(el("legend", "Apply to")); d.append(targetsBox);
    const opts = el("fieldset", null, "mc-options"); opts.append(el("legend", "Copy"));
    check(opts, "Component placement (turned and mirrored per room)", true, true);
    const routing = check(opts, "Routing: tracks, vias and polygon pours", true);
    const replace = check(opts, "Replace existing routing in the target rooms", true);
    const locked = check(opts, "Skip locked rooms, components and copper", true);
    const shape = check(opts, "Room shape", true);
    d.append(opts);
    const report = el("div", null, "mc-report"); report.setAttribute("role", "status"); d.append(report);
    let boxes = [];
    // One row per room: whether to copy to it, its rotation and mirror, preset from its outline (detectTurn).
    function targets() {
      targetsBox.querySelectorAll(":scope > :not(legend)").forEach(n => n.remove()); boxes = [];
      const rooms = R().list(h.doc()), ref = rooms.find(r => r.id === refSel.value);
      for (const r of rooms) {
        if (r === ref) continue;
        const same = sameChannelGroup(ref, r), why = idle(r);
        const c = check(targetsBox, r.name + (r.locked ? " (locked)" : "") + (why ? " (" + why + ")" : same ? "" : " · another sheet"), same && !why);
        const seen = detectTurn(ref, r) || TURNS[0], rot = el("select"); rot.setAttribute("aria-label", "Rotation of " + r.name);
        for (const a of [0, 90, 180, 270]) rot.add(new Option(a + "°", a));
        rot.value = String(seen.rotation); targetsBox.append(rot);
        const mir = check(targetsBox, "Mirror", seen.mirror); mir.setAttribute("aria-label", "Mirror " + r.name);
        c.dataset.room = r.id; boxes.push({c, rot, mir, seen});
      }
      if (!boxes.length) targetsBox.append(el("p", "No other rooms.", "work-note"));
    }
    // A turn the user left as detected stays the engine's to detect, so the report says where it came from.
    const options = () => {const on = boxes.filter(b => b.c.checked); return {reference:refSel.value, targets:on.map(b => b.c.dataset.room),
      transforms:Object.fromEntries(on.filter(b => +b.rot.value !== b.seen.rotation || b.mir.checked !== b.seen.mirror).map(b => [b.c.dataset.room, {rotation:+b.rot.value, mirror:b.mir.checked}])),
      routing:routing.checked, replaceRouting:replace.checked, skipLocked:locked.checked, copyShape:shape.checked};};
    function show(plan, done) {
      report.replaceChildren(el("p", (done ? "" : "Preview: ") + replicateSummary(plan)));
      const issues = replicateIssues(plan);
      if (issues.length) {const ul = el("ul"); for (const t of issues) ul.append(el("li", t)); report.append(ul);}
    }
    function plan() {
      if (!current()) {d.close(); return null;}
      const o = options(); if (!o.targets.length) {report.replaceChildren(el("p", "Choose at least one target room.")); return null;}
      try {return replicatePlan(h.project(), board.id, h.defs(), o);} catch (e) {report.replaceChildren(el("p", e.message)); return null;}
    }
    refSel.onchange = () => {targets(); report.replaceChildren();};
    const actions = el("div", null, "work-actions");
    button(actions, "Close", () => d.close());
    button(actions, "Preview", () => {const p = plan(); if (p) show(p, false);});
    button(actions, "Apply", () => {
      const p = plan(); if (!p) return;
      const touched = [];
      h.edit(() => applyReplicate(h.project(), p, h.defs(), touched), undefined, () => touched);
      show(p, true); h.info(replicateSummary(p));
    }, true);
    d.append(actions);
    globalThis.WaffleShell?.adoptDialog?.(d, {title:d.firstElementChild, body:[form,targetsBox,opts,report], actions});
    targets(); d.showModal();
  }
  const ACTIONS = {"multichannel":() => openManager(), "mc-sync":() => syncCommand(), "room-replicate":() => openReplicate()};
  function install(host) {
    HOST = host;
    for (const [a, f] of Object.entries(ACTIONS)) host.registerAction(a, () => {try {f();} catch (e) {host.info(e.message);}});
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once:true});

  return Object.freeze({install});
})();
