"use strict";
// The Comments panel, its composer and the comment pins' pointer handling on the canvas. The stored model, the pins'
// drawing and the headless entry point are review-comments.js (WaffleReviewComments); the MCP server loads only that.
// Comment text, authors and labels are untrusted: see "Security" there.
globalThis.WaffleReviewCommentsUI = (() => {
  const {MAX_TEXT, MAX_AUTHOR, PIN_HEAD, PIN_REACH, clean, line, segments, orderedThreads, matchesThread, thread, add, reply, setStatus, remove, locate, candidates,
    itemBox, pinsFor, motionOK, themed, drawTarget, drawPins} = globalThis.WaffleReviewComments;

  // ------------------------------------------------------------------ panel
  const PREF_AUTHOR = "review.author", PREF_NAME = "collab.displayName", FILTER_KEY = "atrium.comments.v1";
  let host = null, panel = null, ui = null, selected = null, visible = true, filter = {status: "open", scope: "doc", query: ""};
  // What each edit of this panel writes, for the undo journal: the project's comment store, never a document.
  const REVIEW = Object.freeze([Object.freeze({fields: Object.freeze(["review"])})]);
  const REVIEW_SCOPE = Object.freeze({documents: Object.freeze([]), items: Object.freeze([])});
  let changeTimer = 0, filterFrame = 0;
  try { Object.assign(filter, JSON.parse(localStorage.getItem(FILTER_KEY) || "{}")); } catch {}
  if (!["open", "resolved", "all"].includes(filter.status)) filter.status = "open";
  if (!["doc", "all"].includes(filter.scope)) filter.scope = "doc";
  filter.query = "";
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const btn = (text, fn, cls, label) => {
    const b = el("button", text, cls); b.type = "button";
    b.classList.add("ui-button");
    if (cls === "is-primary") b.dataset.variant = "primary";
    b.onclick = fn;
    if (label) b.setAttribute("aria-label", label);
    return b;
  };
  // The author is the user's one identity: Preferences › Collaboration › display name. A name typed
  // per comment in earlier versions (review.author) still counts until a display name is set.
  function author() {
    let v = "";
    try {
      const P = globalThis.WafflePref;
      v = line(P?.get?.(PREF_NAME, "") || "", MAX_AUTHOR) || P?.get?.(PREF_AUTHOR, "") || localStorage.getItem("atrium." + PREF_AUTHOR) || "";
    } catch {}
    return line(v, MAX_AUTHOR) || "Reviewer";
  }
  function setAuthor(v) {
    const s = line(v, MAX_AUTHOR);
    try { if (globalThis.WafflePref?.set) WafflePref.set(PREF_AUTHOR, s); else localStorage.setItem("atrium." + PREF_AUTHOR, s); } catch {}
  }
  // Comment text into a node: plain text runs and mention spans/buttons, textContent only.
  function textNode(text, cls, doc) {
    const p = el("p", null, cls);
    const M = globalThis.WaffleMentions;
    for (const s of segments(text)) {
      if (!s.mention) { p.append(document.createTextNode(s.text)); continue; }
      const target = M?.resolveTarget?.(host?.project?.(), doc || host?.doc?.(), s.mention);
      if (target) {
        const b = el("button", s.text, "ui-mention rc-mention");
        b.type = "button";
        b.onclick = () => M.jump(host, target);
        p.append(b);
      } else {
        p.append(el("span", s.text, "ui-mention rc-mention"));
      }
    }
    return p;
  }
  function when(iso) {
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "";
    const s = (Date.now() - d.getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    return d.toISOString().slice(0, 10);
  }
  function saveFilter() { try { localStorage.setItem(FILTER_KEY, JSON.stringify({status: filter.status, scope: filter.scope})); } catch {} }
  // Two toolbar rows: the add modes and the ⋯ menu (the canvas pins, an immediate setting), then the filters, which
  // wrap in a narrow dock. The empty state sits at the top of the list; the open count is the panel's foot line.
  function build() {
    const nav = document.getElementById("navigator"), K = globalThis.WaffleUIKit;
    if (!nav) return false;
    panel = el("section", null, "panel ui-dock-panel"); panel.dataset.dock = "comments"; panel.setAttribute("aria-labelledby", "rc-heading"); panel.hidden = true;
    const head = el("header", null, "pane-heading"), h2 = el("h2", "Comments"); h2.id = "rc-heading";
    const close = el("button", "×", "ui-close ui-dock-close"); close.type = "button"; close.onclick = () => toggle(false);
    close.title = "Close Comments"; close.setAttribute("aria-label", "Close Comments");
    head.append(h2, close);
    const addPoint = K.button("Add comment", {variant: "quiet", run: () => startAdd(false)});
    const addArea = K.button("Area", {variant: "quiet", title: "Drag out an area to comment on", run: () => startAdd(true)});
    addArea.setAttribute("aria-label", "Add a comment on an area");
    const more = globalThis.WaffleNavCommon.actionMenu(K.iconButton("more", "More comment options"), () => [{label: "Show pins on the canvas", checked: visible, run: () => setVisible(!visible)}]);
    more.dataset.menuIndicator = "custom"; // the ⋯ is its own indicator
    const status = el("select", null, "ui-field"); status.setAttribute("aria-label", "Show comments");
    for (const [v, t] of [["open", "Open"], ["resolved", "Resolved"], ["all", "All"]]) status.add(new Option(t, v));
    status.value = filter.status; status.onchange = () => { filter.status = status.value; saveFilter(); paint(); host?.invalidate?.(); };
    const scope = el("select", null, "ui-field"); scope.setAttribute("aria-label", "Documents");
    for (const [v, t] of [["doc", "This document"], ["all", "All documents"]]) scope.add(new Option(t, v));
    scope.value = filter.scope; scope.onchange = () => { filter.scope = scope.value; saveFilter(); paint(); };
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Search comments"; search.setAttribute("aria-label", "Search comments");
    search.oninput = e => { if (!e.isComposing) filterSoon(search.value); };
    search.addEventListener("compositionend", () => filterSoon(search.value));
    search.onkeydown = e => e.stopPropagation();
    const list = el("div", null, "ui-dock-list pane-scroll"); list.setAttribute("role", "list"); list.setAttribute("aria-label", "Comment threads");
    const empty = el("div"), count = el("p", null, "ui-dock-foot"); count.setAttribute("role", "status");
    empty.hidden = count.hidden = true;
    panel.append(head, K.toolbar([addPoint, addArea, "->", more], {label: "Comments"}), K.toolbar([WaffleUI.searchField(search), status, scope], {label: "Filter comments", wrap: true}), empty, list, count);
    nav.append(panel);
    ui = {count, list, empty, status, scope, search};
    return true;
  }
  function docName(id) { return host?.docById?.(id)?.name || host?.project?.().documents.find(d => d.id === id)?.name || "Document"; }
  function filterSoon(query) {
    filter.query = query;
    if (!filterFrame) filterFrame = requestAnimationFrame(() => { filterFrame = 0; paint(); });
  }
  // A reply being written stays with its thread: when the box is left, the list is drawn again or another thread is chosen.
  const replies = new Map();
  let mentionCleanups = [];
  function clearMentions() { while (mentionCleanups.length) try { mentionCleanups.pop()(); } catch {} }
  function paint() {
    if (filterFrame) { cancelAnimationFrame(filterFrame); filterFrame = 0; }
    if (changeTimer) { clearTimeout(changeTimer); changeTimer = 0; }
    if (panel && !panel.hidden && host) globalThis.WaffleUIKit.redraw(ui.list, showThreads, () => [selected, host.project()]);
  }
  function showThreads() {
    clearMentions();
    const doc = filter.scope === "doc" ? host.currentId?.() : null, query = line(filter.query, 200).toLowerCase();
    const groups = new Map(), cmd = WaffleProjectSession.command(host, {live: true});
    let openCount = 0;
    for (const t of orderedThreads(host.project())) {
      if (t.status === "open") openCount++;
      if (!matchesThread(t, doc, filter.status, query)) continue;
      let group = groups.get(t.doc);
      if (!group) {
        group = el("div", null, "rc-group"); group.setAttribute("role", "group");
        const heading = el("h3", docName(t.doc)); group.setAttribute("aria-label", heading.textContent); group.append(heading);
        groups.set(t.doc, group);
      }
      group.append(card(t, cmd));
    }
    ui.count.textContent = openCount ? openCount + " open" : ""; ui.count.hidden = !openCount;
    ui.list.replaceChildren(...groups.values());
    ui.empty.hidden = !!groups.size;
    ui.empty.replaceChildren(globalThis.WaffleUIKit.empty(filter.query ? {title: "No comments match."} : filter.status === "resolved" ? {title: "No resolved comments."} :
      {title: "No comments yet", text: "Choose Add comment, then click a part, net, track or point on the canvas."}));
  }
  // A card acts on its thread in the project and draft it was painted for (cmd, which follows Undo).
  function card(t, cmd) {
    const c = el("article", null, "rc-thread"); c.setAttribute("role", "listitem"); c.dataset.status = t.status;
    if (t.id === selected) c.setAttribute("aria-selected", "true");
    const top = el("button", null, "rc-head"); top.type = "button";
    top.setAttribute("aria-label", "Comment " + t.number + " on " + (t.anchor.label || t.anchor.kind) + " by " + t.author + (t.status === "resolved" ? ", resolved" : ""));
    top.append(el("span", t.status === "resolved" ? "✓" : String(t.number), "rc-pin"), el("span", t.anchor.label || t.anchor.kind, "rc-anchor"));
    // Library badges: the change type in info, Resolved in success.
    const badge = (text, tone) => { const b = el("span", text, "ui-badge rc-badge"); b.dataset.tone = tone; top.append(b); };
    if (t.diff?.status) badge(t.diff.status, "info");
    if (t.status === "resolved") badge("Resolved", "success");
    top.onclick = () => focus(t.id, true);
    const meta = el("div", null, "rc-meta"); meta.append(el("strong", t.author), el("span", when(t.created)));
    const tDoc = host.project?.()?.documents?.find(d => d.id === t.doc) || host.doc?.();
    c.append(top, meta, textNode(t.text, "rc-text", tDoc));
    if (t.id !== selected) {
      if (t.replies.length) c.append(el("p", t.replies.length + (t.replies.length === 1 ? " reply" : " replies"), "rc-replies-count"));
      return c;
    }
    for (const r of t.replies) {
      const rr = el("div", null, "rc-reply"), m = el("div", null, "rc-meta");
      m.append(el("strong", r.author), el("span", when(r.created)));
      rr.append(m, textNode(r.text, "rc-text", tDoc));
      c.append(rr);
    }
    if (t.status === "resolved" && t.resolved) c.append(el("p", "Resolved by " + t.resolved.by + " · " + when(t.resolved.at), "rc-note"));
    const box = el("textarea", null, "rc-input ui-field"); box.rows = 2; box.placeholder = "Reply… (@name to mention)"; box.setAttribute("aria-label", "Reply");
    box.maxLength = MAX_TEXT; box.value = replies.get(t.id) || ""; box.oninput = () => { replies.set(t.id, box.value); };
    const actions = el("div", null, "rc-buttons");
    const send = btn("Reply", () => {
      const text = box.value; if (!clean(text).trim()) { box.focus(); return; }
      if (cmd.edit(() => reply(host.project(), t.id, {text, author: author()}), undefined, REVIEW, REVIEW_SCOPE) === false) return;
      replies.delete(t.id); host.info("Reply added"); paint();
    }, "is-primary");
    const detach = globalThis.WaffleMentions?.attachInput?.(box, {host, project: () => host.project(), doc: () => host.project?.()?.documents?.find(d => d.id === t.doc) || host.doc()});
    if (detach) mentionCleanups.push(detach);
    box.onkeydown = e => { if (e.defaultPrevented) return; e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send.click(); } };
    const status = btn(t.status === "resolved" ? "Reopen" : "Resolve", () => {
      if (cmd.edit(() => setStatus(host.project(), t.id, t.status === "resolved" ? "open" : "resolved", {author: author()}), undefined, REVIEW, REVIEW_SCOPE) === false) return;
      host.info(t.status === "resolved" ? "Comment reopened" : "Comment resolved"); paint(); host.invalidate?.();
    });
    const del = btn("Delete", () => {
      // Undo restores it (comments are design edits), so no confirmation.
      if (cmd.edit(() => remove(host.project(), t.id), undefined, REVIEW, REVIEW_SCOPE) === false) return;
      selected = null; host.info("Comment deleted. Undo restores it."); paint(); host.invalidate?.();
    }, "rc-delete");
    actions.append(del, status, send);
    c.append(box, actions);
    return c;
  }
  // Select a thread: show its document, zoom to its pin and expand it in the panel, which comes to the front of its tabs.
  // A second press on its pin lets it go, once the panel shows it.
  function focus(id, zoom) {
    const p = host.project(), t = thread(p, id);
    if (!t) return;
    selected = selected === id && !zoom && panel?.checkVisibility() ? null : id;
    if (!panel || panel.hidden) toggle(true, false);
    if (selected && !panel.checkVisibility()) globalThis.WaffleWorkbench.revealPanel("comments");
    if (t.doc !== host.currentId?.()) host.selectDocument?.(t.doc);
    const doc = host.doc(), at = locate(doc, host.defs(), t);
    if (zoom) {
      const b = at.box || [at.at[0] - 2, at.at[1] - 2, at.at[0] + 2, at.at[1] + 2];
      host.zoomTo?.([b[0] - 1, b[1] - 4, b[2] + 1, b[3] + 1]);
    }
    if (filter.status !== "all" && t.status !== filter.status) { filter.status = "all"; ui.status.value = "all"; }
    paint(); host.invalidate?.();
    panel.querySelector('.rc-thread[aria-selected="true"]')?.scrollIntoView?.({block: "nearest"});
  }
  function toggle(show, focusList = true) {
    if (!panel && !build()) return;
    const on = show ?? panel.hidden;
    panel.hidden = !on;
    if (on) document.body.classList.remove("hide-left");
    globalThis.WaffleNavCommon?.setChecked("comments-panel", on);
    if (on) { paint(); if (focusList) ui.list.focus?.({preventScroll: true}); }
    else { clearMentions(); host?.canvas?.()?.focus?.(); }
    host?.invalidate?.();
  }
  function setVisible(on) {
    visible = !!on;
    globalThis.WaffleNavCommon?.setChecked("comments-show", visible);
    host?.invalidate?.();
    host?.info?.(visible ? "Comment pins shown" : "Comment pins hidden");
  }

  // ------------------------------------------------------------------ add
  let composing = false;
  async function startAdd(area) {
    if (!host || composing) return;
    const doc = host.doc();
    if (doc.kind !== "pcb" && doc.kind !== "schematic") { host.info("Open a schematic sheet or board layout to comment on it."); return; }
    composing = true;
    const cmd = WaffleProjectSession.command(host, {live: true});
    try {
      const sel = host.selection?.() || [];
      if (!area && sel.length === 1) {
        const item = doc.items.find(i => i.id === sel[0]);
        if (item) { composeFor(cmd, doc, candidates(doc, host.defs(), item, centre(doc, item))); return; }
      }
      if (area) {
        const a = await host.pickPoint("Click the first corner of the area to comment on. Esc cancels.");
        if (!a) return;
        const b = await host.pickPoint("Click the opposite corner.", {from: a});
        if (!b || !cmd.isCurrent() || host.doc() !== doc) return;
        const bx = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
        composeFor(cmd, doc, [{kind: "area", label: Waffle.units.sentence(["Area ", Waffle.units.length(bx[2] - bx[0], 2), " × ", Waffle.units.length(bx[3] - bx[1], 2)], host.units?.()), at: [(bx[0] + bx[2]) / 2, bx[1]], box: bx}]);
        return;
      }
      const at = await host.pickPoint("Click a part, net, track or point to comment on. Esc cancels.");
      if (!at || !cmd.isCurrent() || host.doc() !== doc) return;
      const item = host.hitAt?.(at) || null;
      composeFor(cmd, doc, candidates(doc, host.defs(), item, at));
    } finally { composing = false; }
  }
  function centre(doc, item) {
    const b = itemBox(doc, host.defs(), item);
    return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : [item.x || 0, item.y || 0];
  }
  // The composer: where on doc the comment attaches and the text, added in the project and draft of cmd (a live
  // WaffleProjectSession command). The author comes from author(). Enter in Attach to commits nothing (Cmd/Ctrl+Enter
  // in the text does).
  function composeFor(cmd, doc, options, extra = {}) {
    const K = globalThis.WaffleUIKit;
    const where = el("select", null, "ui-field"); where.setAttribute("aria-label", "Attach to");
    options.forEach((o, n) => where.add(new Option(o.label, String(n))));
    const text = el("textarea", null, "ui-field"); text.rows = 4; text.maxLength = MAX_TEXT; text.placeholder = "Add a comment (@name to mention)"; text.setAttribute("aria-label", "Comment");
    // An empty comment or a failed edit stays open with the reason in the footer's status line.
    const ok = {label: "Comment", role: "primary", default: false, run: d => {
      if (!clean(text.value).trim()) { d.update({status: "Write a comment first."}); text.focus(); return false; }
      let made = null;
      try { if (cmd.edit(() => { made = add(host.project(), {doc: doc.id, anchor: options[+where.value], text: text.value, author: author(), diff: extra.diff}); }, undefined, REVIEW, REVIEW_SCOPE) === false) return false; }
      catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
      d.close(); host.info("Comment added");
      if (made) focus(made.id, false);
    }};
    const detach = globalThis.WaffleMentions?.attachInput?.(text, {host, project: () => host.project(), doc: () => doc});
    text.onkeydown = e => { if (e.defaultPrevented) return; e.stopPropagation(); if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ok.button.click(); } };
    return globalThis.WaffleShell.dialog({title: "Add comment", labelWidth: 120, body: [K.propRow("Attach to", where), K.propRow("Comment", text)], initialFocus: text,
      actions: [{label: "Cancel", role: "dismiss"}, ok], onClose() { detach?.(); host.canvas?.()?.focus?.(); }});
  }

  // ------------------------------------------------------------------ canvas
  // Pin overlay. The renderer returns one cached {overlay} object per pin set, and the overlay reads
  // the hover and drop-in state live, so an animation frame allocates nothing of its own. Frames are
  // asked for only while a pin is dropping in or a hovered pin's target is fading in.
  // Motion tokens (WaffleMotion): pins drop in --motion-slow, the hover target highlights in --motion-fast.
  const ms = n => Math.max(1, globalThis.WaffleMotion?.duration?.(n) ?? {fast: 140, slow: 320}[n]);
  let indexCache = null, pinCache = null, hotPin = null, hotAt = 0, raf = 0;
  const drops = new Map(), dropK = new Map(), DROP_OPTS = {drop: dropK}, NO_OPTS = {};
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  function frame() { raf = 0; if (host?.redrawOverlay) host.redrawOverlay(); else host?.redraw?.(); }
  function again() { if (!raf && typeof requestAnimationFrame === "function") { raf = 1; queueMicrotask(frame); } }
  function indexFor(doc) {
    const rev = host.revision?.();
    if (!indexCache || indexCache.doc !== doc || indexCache.rev !== rev) indexCache = {doc, rev, map: new Map(doc.items.map(i => [i.id, i]))};
    return indexCache.map;
  }
  // Pins are rebuilt only when the design, the document, the filter or the selection changes.
  function cachedPins(doc) {
    const p = host.project();
    if (!p?.review) return null;
    const key = host.revision?.() + "|" + doc.id + "|" + filter.status + "|" + selected;
    if (!pinCache || pinCache.key !== key || pinCache.project !== p) {
      const pins = pinsFor(p, doc, host.defs(), {status: filter.status === "resolved" ? "all" : filter.status, selected, index: indexFor(doc)});
      const c = {key, project: p, pins, out: null};
      c.out = {overlay: (ctx, info) => overlay(ctx, info, c.pins, doc.kind)};
      pinCache = c;
    }
    return pinCache.pins;
  }
  function stepDrops() {
    if (!drops.size) return false;
    const t = clock();
    let live = false;
    for (const [id, t0] of drops) {
      const k = (t - t0) / ms("slow");
      if (k >= 1) { drops.delete(id); dropK.delete(id); } else { dropK.set(id, Math.max(0, k)); live = true; }
    }
    return live;
  }
  function overlay(ctx, info, pins, kind) {
    let anim = stepDrops();
    if (hotPin) {
      // Hovering a pin highlights what it is attached to: its object, area or place.
      for (const p of pins) if (p.id === hotPin) {
        const k = motionOK() ? Math.min(1, (clock() - hotAt) / ms("fast")) : 1, px = 1 / info.scale, c = themed(kind), b = p.box;
        if (k < 1) anim = true;
        ctx.save();
        if (b) drawTarget(ctx, b[0], b[1], b[2], b[3], px, c.accent, k * (p.status === "resolved" ? .6 : 1), {pad: 3 + (1 - k) * 4});
        else drawTarget(ctx, p.at[0], p.at[1], p.at[0], p.at[1], px, c.accent, k, {pad: 6 + (1 - k) * 4, radius: 8});
        ctx.restore();
        break;
      }
    }
    const opts = dropK.size ? DROP_OPTS : NO_OPTS;
    opts.colours = themed(kind);
    drawPins(ctx, pins, info, opts);
    if (anim) again();
  }
  function render(doc) {
    if (!visible || !doc || !host) return null;
    const pins = cachedPins(doc);
    return pins?.length ? pinCache.out : null;
  }
  // A new thread's pin drops into place (Annotate mode, the composer).
  function dropIn(id) {
    if (!id || !motionOK()) return;
    drops.set(id, clock()); dropK.set(id, 0); again();
  }
  // A pin under a pointer, within its drawn head (screen px).
  function pinAt(pane, clientX, clientY) {
    if (!visible || !host) return null;
    const doc = pane.docId ? host.docById?.(pane.docId) : host.doc();
    if (!doc || !host.project()?.review) return null;
    const pins = pane.active === false ? pinsFor(host.project(), doc, host.defs(), {status: filter.status === "resolved" ? "all" : filter.status, index: indexFor(doc)}) : cachedPins(doc);
    if (!pins?.length) return null;
    const b = pane.canvas.getBoundingClientRect(), x = clientX - b.left, y = clientY - b.top;
    const r = 11 * PIN_HEAD, lift = r * PIN_REACH;
    let best = null, bd = r + 3;
    for (const pin of pins) {
      const s = pane.view.worldToScreen(pin.at), d = Math.hypot(s[0] - x, s[1] - lift - y);
      if (d <= bd) { bd = d; best = pin; }
    }
    return best;
  }
  function setHot(id) {
    if (id === hotPin) return;
    hotPin = id; hotAt = clock();
    if (host?.redrawOverlay) host.redrawOverlay(); else host?.redraw?.();
  }
  // Hovering a pin (any tool, pointer up) highlights its target. Cheap when there are no comments.
  function onHover(e) {
    if (!host) return;
    const t = e.target;
    if (!visible || e.buttons || t?.tagName !== "CANVAS" || !host.project()?.review) { if (hotPin) setHot(null); return; }
    const pane = host.panes?.().find(q => q.canvas === t);
    const pin = pane?.active ? pinAt(pane, e.clientX, e.clientY) : null;
    setHot(pin ? pin.id : null);
  }
  function onPointer(e) {
    const pane = host.panes?.().find(q => q.canvas === e.target), pin = pane && pinAt(pane, e.clientX, e.clientY);
    WaffleNavCommon.press(host, e, pin && (() => focus(pin.id, false)), {modified: true});
  }
  function attach(h) {
    host = h;
    host.registerAction("comments-panel", () => toggle());
    host.registerAction("comment-add", () => startAdd(false));
    host.registerAction("comment-add-area", () => startAdd(true));
    host.registerAction("comments-show", () => setVisible(!visible));
    host.addRenderer(d => render(d));
    host.on("change", () => { if (panel && !panel.hidden) { clearTimeout(changeTimer); changeTimer = setTimeout(paint, 120); } });
    host.on("document", () => { if (panel && !panel.hidden) paint(); });
    host.on("replace", () => { if (panel && !panel.hidden) paint(); });
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("pointermove", onHover, {capture: true, passive: true});
    globalThis.WaffleNavCommon?.setChecked("comments-show", visible);
  }
  globalThis.WaffleNavCommon?.ready(attach);
  const compose = (doc, options, extra) => composeFor(WaffleProjectSession.command(host, {live: true}), doc, options, extra);
  return Object.freeze({toggle, focus, compose, setVisible, isOpen: () => !!panel && !panel.hidden, visible: () => visible, attach,
    author, setAuthor, dropIn, pinAt, hotPin: () => hotPin, filterStatus: () => filter.status});
})();
