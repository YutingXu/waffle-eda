"use strict";
// Support placement user interface: the Place decoupling, Place terminations and Place support components card with its
// preview on the board, and the Placement role section of a part in Properties. The engine is WaffleSupportPlace
// (support-placement.js), which the MCP server loads without this file; app/lazy.js loads this file after it.
globalThis.WaffleSupportPlaceUI = (() => {
  const {KINDS, LABEL, SYNC, associate, propose, apply, explain, setOverride, setPrefs, prefsOf, isGround} = globalThis.WaffleSupportPlace;

  // ------------------------------------------------------------------ editor UI (browser)
  let H = null, card = null, session = null;
  const hasDOM = () => typeof document !== "undefined" && !!document.createElement;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const css = (name, fallback) => { try { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; } catch { return fallback; } };
  function overlay(ctx, info) {
    if (!session || H.doc()?.id !== session.cmd.doc.id) return;
    const px = 1 / info.scale, accent = css("--accent", "#2f81f7"), line = globalThis.WafflePCBAppearance.system.connection, warn = css("--warning", "#d29922");
    ctx.save(); ctx.lineWidth = 1.4 * px; ctx.lineCap = "round";
    for (const m of session.proposal.moves) {
      const on = session.on.has(m.id), active = session.focus === m.id;
      const b = m.box, from = H.project().documents.find(d => d.id === session.cmd.doc.id)?.items.find(i => i.id === m.id);
      ctx.globalAlpha = on ? 1 : 0.35;
      // Ghost of the new position.
      ctx.setLineDash([]); ctx.fillStyle = accent; ctx.globalAlpha = (on ? 0.16 : 0.06) * (active ? 2 : 1); ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      ctx.globalAlpha = on ? 1 : 0.35; ctx.strokeStyle = m.far ? warn : accent; ctx.lineWidth = (active ? 2.4 : 1.4) * px; ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      // Dashed travel from the current position.
      if (from) { ctx.setLineDash([4 * px, 3 * px]); ctx.strokeStyle = line; ctx.lineWidth = px; ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo((b[0] + b[2]) / 2, (b[1] + b[3]) / 2); ctx.stroke(); }
      // Arrow from the support part to its target pin.
      if (m.near && m.anchor) {
        ctx.setLineDash([]); ctx.strokeStyle = m.far ? warn : accent; ctx.lineWidth = (active ? 2.2 : 1.5) * px;
        const [x0, y0] = m.near, [x1, y1] = m.anchor, L = Math.hypot(x1 - x0, y1 - y0) || 1, ux = (x1 - x0) / L, uy = (y1 - y0) / L, h = Math.min(0.6, L / 2.5);
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.moveTo(x1, y1); ctx.lineTo(x1 - ux * h - uy * h * 0.6, y1 - uy * h + ux * h * 0.6);
        ctx.moveTo(x1, y1); ctx.lineTo(x1 - ux * h + uy * h * 0.6, y1 - uy * h - ux * h * 0.6); ctx.stroke();
      }
      if (m.via && session.vias) { ctx.beginPath(); ctx.arc(m.via.at[0], m.via.at[1], m.via.diameter / 2, 0, Math.PI * 2); ctx.strokeStyle = line; ctx.stroke(); }
    }
    // Labels in screen space.
    ctx.setTransform(info.dpr, 0, 0, info.dpr, 0, 0); ctx.globalAlpha = 1; ctx.setLineDash([]);
    ctx.font = "600 10px ui-sans-serif, system-ui, sans-serif"; ctx.textBaseline = "bottom";
    for (const m of session.proposal.moves) {
      if (!session.on.has(m.id)) continue;
      const s = info.worldToScreen([m.box[0], m.box[1]]);
      ctx.fillStyle = m.far ? warn : accent; ctx.fillText(m.ref, s[0], s[1] - 2);
    }
    ctx.restore();
  }
  function closeCard(instant = false) {
    const restoreFocus = card?.contains(document.activeElement);
    if (card) {
      const old = card;
      card = null;
      const surface = globalThis.WaffleSurfaceMotion;
      if (surface) surface.popover(old, false, {instant, done:() => old.remove()});
      else old.remove();
    }
    session = null; H?.redraw?.();
    if (restoreFocus) H?.canvas?.()?.focus({preventScroll: true});
  }
  function scopeIds(board) {
    const sel = new Set(H.selection());
    return board.items.filter(i => i.kind === "part" && sel.has(i.id)).map(i => i.id);
  }
  const TITLES = {decoupling: "Place decoupling", terminations: "Place terminations", support: "Place support components"};
  // The card places on the board it opened on, in its project and draft (cmd), and closes when that is gone.
  // keep: the parts and the ticks of a card whose board changed underneath.
  async function open(set, keep = null) {
    const board = H.doc();
    if (!board || board.kind !== "pcb") { H.info("Open a board layout to place support components."); return; }
    const cmd = WaffleProjectSession.command(H);
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!cmd.isCurrent()) return;
    const switching = !!card;
    closeCard(true);
    const ids = keep?.ids || scopeIds(board), project = cmd.project;
    let prop;
    try { prop = propose(project, board, {set, ids}); } catch (e) { H.info(e.message); return; }
    const what = set === "decoupling" ? "decoupling capacitors" : set === "terminations" ? "series terminations" : "support components";
    if (!prop.moves.length) {
      const why = prop.skipped.length ? " " + prop.skipped.length + " " + (prop.skipped.length === 1 ? "is" : "are") + " locked or routed." : "";
      H.info("No " + what + " to place" + (ids.length ? " for the selection" : " outside the board") + "." + why + (ids.length ? "" : " Select parts to re-place placed ones."));
      return;
    }
    session = {set, cmd, proposal: prop, on: new Set(prop.moves.map(m => m.id).filter(id => !keep?.off.has(id))), focus: null, vias: !!prop.prefs.vias, ids};
    const P = prop.prefs;
    const refresh = patch => {
      try { if (cmd.edit(() => setPrefs(cmd.doc, patch), undefined, SYNC(cmd.doc)) === false) return; } catch (e) { H.info(e.message); }
      const keep = session; open(set).then(() => { if (!session && keep) H.info("Nothing left to place with these settings."); });
    };
    const opts = [];
    const select = (label, value, options, onchange) => opts.push(K.propRow(label, K.select(options, {value, onChange: onchange})));
    if (set !== "terminations") select("Side", P.side, [["same", "Same side as the IC"], ["opposite", "Opposite side, behind the pin"]], v => refresh({side: v}));
    if (set !== "decoupling") select("Terminations", P.termination, [["source", "At the driver (source)"], ["receiver", "At the receiver"]], v => refresh({termination: v}));
    const U = Waffle.units, unit = H.units();
    const dist = K.field({type: "number", value: String(U.value(P.maxDistance, unit)), unit}), dIn = dist.querySelector("input");
    dIn.min = String(U.value(.5, unit)); dIn.max = String(U.value(50, unit)); dIn.step = unit === "mil" ? "any" : "0.5"; dIn.dataset.numericUnit = unit;
    dIn.onchange = () => refresh({maxDistance: U.toMm(+dIn.value, unit)});
    opts.push(K.propRow("Max distance", dist));
    const flag = (label, on, title, fn) => { const row = K.checkbox(label, {checked: on, onChange: fn}); row.title = title; opts.push(row); };
    if (set === "support") flag("Snap connectors to the board edge", !!P.connectors, "Connectors move to the nearest board edge.", v => refresh({connectors: v}));
    if (set !== "terminations") flag("Add ground vias", session.vias, "Adds the suggested ground via beside each decoupling capacitor.", v => { session.vias = v; H.redraw(); });
    // The parts: a row each, ticked to place it; hovering one marks it on the board, a press zooms to it.
    const list = el("div", null, "spc-list");
    for (const m of prop.moves) {
      const distance = el("span", m.distance == null ? "edge" : Waffle.units.readout(m.distance, H.units(), 1), "ui-row-meta" + (m.far ? " spc-far" : ""));
      if (m.far) distance.title = "Farther than " + Waffle.units.format(P.maxDistance, H.units()) + ": the area next to the pin is taken.";
      const row = K.checkbox(m.ref, {checked: session.on.has(m.id), detail: m.text || LABEL[m.kind], meta: distance, onChange: on => {
        if (on) session.on.add(m.id); else session.on.delete(m.id);
        row.classList.toggle("spc-off", !on); count(); H.redraw();
      }});
      row.classList.toggle("spc-off", !session.on.has(m.id));
      row.querySelector("input").setAttribute("aria-label", "Place " + m.ref);
      row.onmouseenter = row.onfocusin = () => { session.focus = m.id; H.redraw(); };
      // As on 0.8: ticking the box itself does not move the view; a press on the row's words or distance zooms.
      row.onclick = e => { if (e.target?.tagName === "INPUT") return; session.focus = m.id; H.zoomTo?.([m.box[0] - 6, m.box[1] - 6, m.box[2] + 6, m.box[3] + 6]); H.redraw(); };
      list.append(row);
    }
    const body = [el("p", "Each part goes next to the pin it serves. Arrows point from the part to its pin. Untick a row to leave that part where it is."), ...opts, list];
    if (prop.notes.length) { const notes = el("ul", null, "spc-notes"); for (const n of [...prop.notes.keys()].slice(0, 6)) notes.append(el("li", U.told(prop.notes, n, unit))); body.push(notes); }
    const status = K.statusLine(""), statusText = status.querySelector(".ui-status-text");
    const ok = K.button("Place", {variant: "primary", run: () => {
      const s = session; if (!s) return;
      let r = null;
      try { if (s.cmd.edit(() => { r = apply(s.cmd.project, s.cmd.doc, s.proposal, {ids: [...s.on], vias: s.vias}); }, undefined, () => [r.touched]) === false) return; }
      catch (e) { H.info(e.message); return; }
      closeCard();
      H.info(r.moved + " part" + (r.moved === 1 ? "" : "s") + " placed next to their pins" + (r.vias ? ", " + r.vias + " ground via" + (r.vias === 1 ? "" : "s") + " added" : "") + ". Undo reverts all of them.");
    }});
    const count = () => { const n = session?.on.size || 0; statusText.textContent = n + " of " + prop.moves.length + " selected"; ok.disabled = !n; ok.textContent = n ? "Place " + n : "Place"; };
    // The × and Escape leave the parts where they are; an outside press does not close the card.
    card = K.popover({title: TITLES[set], badge: K.badge(ids.length ? "Selection" : "Unplaced"), body, actions: [ok], status, labelWidth: 120, onClose: () => closeCard()});
    card.classList.add("spc-card"); card.dataset.anchor = "right";
    (document.querySelector("#editor-panes") || document.body).append(card);
    count(); H.redraw();
    const all = prop.moves.map(m => m.box).reduce((a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]);
    // Fit the moves into the canvas left of the card.
    const z = [all[0] - 5, all[1] - 5, all[2] + 5, all[3] + 5], cr = H.canvas?.()?.getBoundingClientRect?.(), kr = card.getBoundingClientRect();
    const f = cr?.width ? Math.max(0.3, Math.min(1, (kr.left - cr.left - 12) / cr.width)) : 1;
    if (f < 0.9) { const w = Math.max(z[2] - z[0], (z[3] - z[1]) * cr.width * f / Math.max(1, cr.height)); z[0] = (z[0] + z[2]) / 2 - w / 2; z[2] = z[0] + w / f; }
    H.zoomTo?.(z);
    globalThis.WaffleSurfaceMotion?.popover(card, true, {instant:switching});
    if (!keep) ok.focus({preventScroll: true});
  }
  // The board came back as a new object (a workspace window's refresh): places other than the ones shown are shown anew.
  function follow() {
    const {set, ids, on, proposal, cmd} = session;
    let next;
    try { next = propose(cmd.project, cmd.doc, {set, ids}); } catch (e) { H.info(e.message); closeCard(); return; }
    if (JSON.stringify(next.moves) !== JSON.stringify(proposal.moves)) open(set, {ids, off: new Set(proposal.moves.map(m => m.id).filter(id => !on.has(id)))});
  }
  // Properties panel: the association of the selected part, and a way to change it.
  // The roles follow the parts (what each is, its nets, value and link), the schematic, the library and the
  // board's own overrides, and not where a part stands. They are worked out once, and again only after an
  // edit that the change summary (edit-summary.js) shows to have changed one of those: a part that only
  // moved or turned, or a definition whose lifecycle changed, leaves them standing. Without the
  // summary, any revision works them out again.
  const PLACED = new Set(["x", "y", "angle"]);
  function placedOnly(a, b) {
    for (const k in a) if (!(k in b)) return false;
    for (const k in b) {
      if (!(k in a)) return false;
      const u = a[k], v = b[k];
      if (u === v || PLACED.has(k) && typeof u === "number" && typeof v === "number") continue;
      if (!(u && v && typeof u === "object" && typeof v === "object" && JSON.stringify(u) === JSON.stringify(v))) return false;
    }
    return true;
  }
  // A definition's fields the roles never read: its lifecycle and catalogue data. A library edit that
  // changed only these (the journal names the definitions, with each one as it was) leaves them standing.
  const NOT_ROLES = new Set(["state", "lifecycle", "verified", "releaseNote", "parameters", "description", "datasheet", "manufacturer", "mpn", "suppliers", "notes"]);
  const canonical = v => Array.isArray(v) ? "[" + v.map(canonical).join(",") + "]" : v && typeof v === "object" ?
    "{" + Object.keys(v).filter(k => v[k] !== undefined && typeof v[k] !== "function").sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}" : JSON.stringify(v) ?? "null";
  const roleFields = d => { const o = {}; for (const k of Object.keys(d || {})) if (!NOT_ROLES.has(k)) o[k] = d[k]; return canonical(o); };
  function definitionsStand(definitions) {
    if (!definitions) return false;
    for (const [def, was] of definitions) {
      if (typeof was !== "string") return false;
      let old; try { old = JSON.parse(was); } catch { return false; }
      if (roleFields(old) !== roleFields(def)) return false;
    }
    return true;
  }
  // Kept under the board they are of, weakly: a closed project is not held by them.
  const rolesOf = new WeakMap();
  function rolesStand(board, project) {
    const E = globalThis.WaffleEditSummary, c = rolesOf.get(board);
    if (!c || c.project !== project) return false;
    if (!E || !c.cursor) return !c.cursor && c.rev === H.revision?.();
    const S = E.of(board, c.cursor, {project, defs: H.defs?.()}), o = S?.outside;
    if (!o || o.project || o.parameters || o.documents || o.keys.size || o.library && !definitionsStand(o.definitionsBefore)) return false;
    for (const x of S.objects.values()) {
      if (x.was?.kind !== "part" && x.now?.kind !== "part") continue;
      if (!x.was || !x.now || !placedOnly(x.was.item, x.now.item)) return false;
    }
    c.cursor = S.cursor;
    return true;
  }
  let worked = 0;
  function roleOf(board, id) {
    const project = H.project();
    if (!rolesStand(board, project)) {
      worked++;
      let a = null; try { a = associate(project, board, {termination: prefsOf(board).termination}); } catch { a = {roles: [], model: null}; }
      const cursor = globalThis.WaffleEditSummary?.cursor?.(board, {project, defs: H.defs?.()});
      rolesOf.set(board, {rev: H.revision?.(), project, a, by: new Map(a.roles.map(r => [r.id, r])), cursor: cursor?.stamp ? cursor : null});
    }
    return rolesOf.get(board);
  }
  // The section is built once for a panel and shows the part selected then. A form that serves another part
  // (Properties in editor.js, showForm) gives it that part: the texts, the role and the pin are set again, the
  // rows a part does not have are taken out, and the pins on offer are made again only when they differ
  // (parts on the same nets share them). A part without a role has no section.
  function roleSection(panel, item) {
    const board = H.doc(), anchor = panel.lastChild;
    let s = null, explained, reason, kindSel, pinSel, roleRow, pinRow, place, cands = [], pins = null, offered = null, shownKey = null;
    const idle = () => !cands.length || !kindSel.value || kindSel.value === "none" || kindSel.value === "connector";
    // The pins on offer. A select that cannot be opened (the role is automatic, or needs no pin) holds only
    // the pin it shows, in one option of its own; it is given them all when a role that takes a pin enables it.
    const only = new Option("", "");
    function offer(value, first) {
      if (!pinSel.disabled) {
        if (offered !== pins) { pinSel.replaceChildren(...pins.options.map(([label, v]) => new Option(label, v))); offered = pins; }
        if (first) pinSel.selectedIndex = pinSel.options.length ? 0 : -1; else pinSel.value = value;
        return;
      }
      const at = first ? pins.options[0] : pins.options.find(o => o[1] === value);
      offered = null;
      if (!at) { if (pinSel.firstChild) pinSel.replaceChildren(); return; }
      if (only.text !== at[0]) only.text = at[0];
      if (only.value !== at[1]) only.value = at[1];
      if (pinSel.firstChild !== only || pinSel.childNodes.length !== 1) pinSel.replaceChildren(only);
      pinSel.selectedIndex = 0;
    }
    function build() {
      s = H.ui.section(document.createDocumentFragment(), "Placement role");
      s.classList.add("spc-section");
      explained = el("p", "", "spc-explain"); reason = el("p", "", "spc-reason");
      kindSel = el("select"); pinSel = el("select");
      kindSel.add(new Option("Automatic", ""));
      for (const k of KINDS) kindSel.add(new Option(LABEL[k], k));
      kindSel.add(new Option("None (never place)", "none"));
      const save = () => {
        const k = kindSel.value, [ref, pin] = (pinSel.value || "").split("\u0000");
        const v = !k ? null : k === "none" || k === "connector" ? {kind: k} : ref ? {kind: k, ref, pin} : null;
        if (k && k !== "none" && k !== "connector" && !ref) { H.info("Choose the pin this part serves."); return; }
        H.edit(() => setOverride(board, item.id, v), undefined, SYNC(board));
      };
      kindSel.onchange = () => {
        const shown = pinSel.value;
        pinSel.disabled = idle();
        offer(shown, false);
        if (!kindSel.value || kindSel.value === "none" || kindSel.value === "connector" || pinSel.value) save();
      };
      pinSel.onchange = save;
      kindSel.setAttribute("aria-label", "Placement role"); pinSel.setAttribute("aria-label", "Target pin");
      const row = (label, ctl) => { const l = el("label", null, "ui-prop-row"); ctl.classList.add("ui-field"); l.append(el("span", label), ctl); return l; };
      roleRow = row("Role", kindSel); pinRow = row("Serves", pinSel);
      place = H.ui.button("Place next to its pin", () => { H.select([item.id], item.id); open("support"); });
      s.append(explained, roleRow);
    }
    // What the section shows of a part is worked out once for the roles it stands on (kept with them, c.view).
    function viewOf(c) {
      let v = c.view?.get(item.id);
      if (v !== undefined) return v;
      const r = c.by.get(item.id), part = c.a.model?.byId.get(item.id);
      if (!part || !(r || part.pads.length === 2 || part.type === "crystal" || part.type === "connector")) v = null;
      else {
        const o = board.sync?.support?.[item.id];
        // Role and target pin. Candidates: pins of ICs on this part's nets, kept with the roles for the parts on the same nets.
        const nets = []; for (const p of part.pads) if (p.net && !isGround(p.net) && !nets.includes(p.net)) nets.push(p.net);
        const key = nets.join("\u0001") + (part.type === "ic" || part.type === "crystal" ? "\u0002" + item.id : "");
        let pins = (c.pins ||= new Map()).get(key);
        if (!pins) {
          pins = {cands: [], options: []};
          for (const n of nets) for (const e of c.a.model.nets.get(n) || []) if (e.part !== part && (e.part.type === "ic" || e.part.type === "crystal")) pins.cands.push(e);
          for (const e of pins.cands) pins.options.push([e.part.ref + " pin " + e.pad.number + (e.pad.name && e.pad.name !== e.pad.number ? " " + e.pad.name : "") + " · " + e.pad.net, e.part.ref + "\u0000" + e.pad.number]);
          c.pins.set(key, pins);
        }
        v = {r, o, pins, text: r ? explain(r) : o?.kind === "none" ? "No placement role (turned off by hand)." : "No support role detected.",
          auto: "Automatic" + (r && !o ? " (" + LABEL[r.kind] + ")" : ""),
          cur: o?.ref ? o.ref + "\u0000" + o.pin : r?.target ? r.target.ref + "\u0000" + r.target.pin : ""};
      }
      (c.view ||= new Map()).set(item.id, v);
      return v;
    }
    function show() {
      const v = viewOf(roleOf(board, item.id));
      if (!v) { s?.remove(); return; }
      const {r, o, text, auto, cur} = v;
      if (!s) build();
      if (s.parentNode !== panel) { if (anchor?.parentNode === panel) anchor.after(s); else panel.append(s); }
      if (explained.textContent !== text) explained.textContent = text;
      const why = r?.reason ? Waffle.units.told(r, "reason", H.units()) : "";
      if (why) { if (reason.textContent !== why) reason.textContent = why; if (!reason.parentNode) explained.after(reason); }
      else if (reason.parentNode) reason.remove();
      pins = v.pins;
      cands = pins.cands;
      if (kindSel.options[0].text !== auto) kindSel.options[0].text = auto;
      // Shown again for the same part and the same stored role and pin (a Properties refresh owed to the selection
      // can run on the first input of a pick), the selects keep what is being picked instead of going back.
      const key = item.id + "\u0000" + (o?.kind || "") + "\u0000" + cur, same = key === shownKey;
      shownKey = key;
      if (!same) kindSel.value = o?.kind || "";
      pinSel.disabled = idle();
      const picking = same && !pinSel.disabled && pinSel.value;
      offer(picking ? pinSel.value : cur, !picking && !cur);
      if (cands.length) { if (!pinRow.parentNode) roleRow.after(pinRow); } else if (pinRow.parentNode) pinRow.remove();
      if (r && r.kind !== "connector") { if (!place.parentNode) (pinRow.parentNode ? pinRow : roleRow).after(place); } else if (place.parentNode) place.remove();
    }
    show();
    H.ui.rebinds?.({free: "*", to(next) { item = next; try { show(); } catch (e) { s?.remove(); globalThis.console?.error?.(e); } }});
  }
  // Called by the editor while it builds Properties for one part of a board, after everything else in the panel.
  function inspect(panel, item) {
    if (!H || !panel || H.doc()?.kind !== "pcb" || item?.kind !== "part" || panel.querySelector(".spc-section")) return;
    try { roleSection(panel, item); } catch (e) { globalThis.console?.error?.(e); }
  }
  function install(host) {
    H = host;
    host.registerAction("place-decoupling", () => open("decoupling"));
    host.registerAction("place-terminations", () => open("terminations"));
    host.registerAction("place-support", () => open("support"));
    if (install.done) return;
    install.done = true;
    host.addRenderer(d => session && d?.id === session.cmd.doc.id ? {overlay} : null);
    // (The roles are kept by board, in a WeakMap: a replaced project takes its own with it.)
    const held = () => { if (session && !session.cmd.isCurrent()) closeCard(); return !!session; };
    host.on("document", held); host.on("change", held);
    host.on("replace", detail => { if (held() && detail?.sameProject) follow(); });
    // The panel built before this module arrived shows a part: its role joins it now.
    const panel = document.getElementById("inspector"), sel = host.doc()?.kind === "pcb" ? host.selection() : [];
    if (panel?.childElementCount && sel.length === 1) inspect(panel, host.selectedItems ? host.selectedItems()[0] : host.doc().items.find(i => i.id === sel[0]));
  }
  if (hasDOM() && globalThis.WaffleNavCommon?.ready) WaffleNavCommon.ready(install);

  return {open: (h, set) => { if (h && !H) install(h); open(set || "support"); }, close: closeCard, session: () => session, inspect,
    // (how often Properties worked the roles out, for tests)
    roleStats: () => ({worked})};
})();
