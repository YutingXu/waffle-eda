"use strict";
if (!globalThis.WaffleCollabLock && typeof require === "function") require("./collab-lock.js");
// WaffleCollabPresence: what collaboration looks like (docs/collaboration.md). Lazy; collab-lock.js
// loads it once the editor is idle.
//
//   * Presence on the document tabs and the Projects tree: a small avatar initial for who
//     edits (holds the lock) or views each document.
//   * One non-blocking bar above the canvas: read-only ("Bob is editing…", Ask to edit, Take
//     Over when stale), hand-over requests, a lock someone took, the file changing on disk
//     (Reload / Compare with Theirs) and a save stopped by a conflict.
//   * Project › Collaboration… (people, locks, Git LFS locks) and Preferences › Collaboration.
//   * WaffleCollabLive: the real-time co-editing prototype (off by default): live cursors with
//     names, colour-coded selections, follow mode, "Bob is routing GND", per-object soft locks
//     while someone drags, and per-user undo. WaffleCollabCRDT merges, WaffleCollabTransport
//     carries end-to-end encrypted messages: WebRTC data channels between editors, introduced by
//     the relay server set in Preferences (which also carries them when nothing else works).
//
// Trust. Every remote peer id is verified by the transport (a signature over its relay
// connection). A live edit must be its sender's own (WaffleCollabCRDT receive {author}). Only the
// host named in the invitation may send other people's edits (catch-up), a merge snapshot, or a
// shared-restore boundary; anyone else's copies of those are filtered to their own edits or ignored.
//
// Energy. No polling while nobody moves: presence heartbeats every 20 s on the transport's keepalive
// beat, its one steady timer (a peer is gone after 60 s or at once when the relay says it left), a
// 4 s lock heartbeat only while dragging, cursor waypoints only on movement. An unchanged cursor
// record and a heartbeat that changes nobody's presence repaint nothing.
//
// Bad networks. A guest's bounded CRDT log never drops its own edits before the host confirms them
// (the host's hello and heartbeat carry its version vector), so a guest that edits offline catches
// the host up when it returns; past UNSENT of them it says so plainly and offers Save As. A host
// whose window is the relay (on this network, or pairing codes) ends the session for its guests
// when it leaves.
if (!globalThis.WaffleCollabAccessPolicy && typeof require === "function") require("./collab-access-policy.js");
globalThis.WaffleCollabPresence = (() => {
  const G = globalThis, L = () => G.WaffleCollabLock, AP = () => G.WaffleCollabAccessPolicy, PS = () => G.WaffleProjectSession, LP = () => G.WaffleLeaveProject;
  function savedFolder() {
    const folder = host?.folderProject?.();
    return folder?.grant && !folder.temporary && folder.grant === G.WaffleHost?.folderGitGrant ? folder : null;
  }
  const PREF_NAME = "collab.displayName", PREF_ON = "collab.locking", PREF_LIVE = "collab.realtime", PREF_RELAY = "collab.relay", PREF_PATH = "collab.path", PREF_POLICY = "collab.accessPolicy";
  const utf8 = new TextEncoder();
  const FALLBACK_TRANSPORT_CONSTANTS = Object.freeze({
    PQ_SUITE: "v6-mlkem768-mldsa65", LEGACY_SUITE: "v5-aes256-ecdsa", PQ_PROTOCOL: 6,
    UPGRADE_MESSAGE: "Update Waffle to join this session."
  });
  const transportConstants = () => {
    const c = G.WaffleCollabTransport?.constants;
    return c?.PQ_SUITE ? c : FALLBACK_TRANSPORT_CONSTANTS;
  };
  function resolveSuite(opts, fallback) {
    const T = G.WaffleCollabTransport;
    if (typeof T?.resolveSuite === "function") return T.resolveSuite(opts, fallback);
    const C = transportConstants(), proto = opts?.protocol;
    if (proto != null) {
      if (!Number.isInteger(proto) || proto < 1) throw Error("Invalid session protocol.");
      if (proto > C.PQ_PROTOCOL) throw Error(C.UPGRADE_MESSAGE);
      if (proto < 5) throw Error("This session uses an older Waffle protocol (" + proto + ") that is no longer supported.");
      return opts?.suite || (proto === C.PQ_PROTOCOL ? C.PQ_SUITE : C.LEGACY_SUITE);
    }
    return opts?.suite || fallback;
  }
  // A private relay's host invitation holds a token: a secret, so it stays out of Preferences (which
  // export and import) under its own key (security review N5).
  const HOST_TOKEN = "atrium.collab.hostToken";
  // Shared on this network (lanStart: {port, addresses, primary?}): the address an invitation names.
  // The host's primary address (its default-route Wi-Fi or Ethernet) when it gives one, else the most
  // likely home or office network: IPv4 before IPv6, 192.168/16, 10/8, then 172.16/12 with 172.17/16
  // (Docker's default bridge) last; the host's own order within each. IPv6 goes in brackets.
  function lanRank(a) {
    if (a.includes(":")) return 9;
    const [x, y] = a.split(".").map(Number);
    return x === 192 && y === 168 ? 0 : x === 10 ? 1 : x === 172 && y === 17 ? 3 : x === 172 ? 2 : 4;
  }
  function lanAddresses(lan) {
    const list = (Array.isArray(lan?.addresses) ? lan.addresses : []).filter(a => typeof a === "string" && a);
    const best = list.map((a, i) => [a, i]).sort((p, q) => lanRank(p[0]) - lanRank(q[0]) || p[1] - q[1]).map(p => p[0]);
    return typeof lan?.primary === "string" && best.includes(lan.primary) ? [lan.primary, ...best.filter(a => a !== lan.primary)] : best;
  }
  const lanHostPort = (a, port) => (a.includes(":") ? "[" + a + "]" : a) + ":" + port;
  function lanGroups(lan) {
    const all = [], seen = new Set(), tsExplicit = new Set();
    const hasNative = Array.isArray(lan?.tailscale) || Array.isArray(lan?.networks);
    const add = a => { if (typeof a === "string" && a && !seen.has(a)) { seen.add(a); all.push(a); } };
    for (const a of lanAddresses(lan)) add(a);
    for (const a of Array.isArray(lan?.tailscale) ? lan.tailscale : []) { add(a); if (typeof a === "string" && a) tsExplicit.add(a); }
    for (const n of Array.isArray(lan?.networks) ? lan.networks : []) {
      if (typeof n?.address === "string" && n.address) { add(n.address); if (n.kind === "tailscale") tsExplicit.add(n.address); }
    }
    const lanList = [], tailscale = [];
    for (const a of all) ((hasNative ? tsExplicit.has(a) : !!AP()?.isTailscaleIp?.(a)) ? tailscale : lanList).push(a);
    return {lan: lanList, tailscale};
  }
  const accessPolicy = () => {
    const P = AP();
    return P ? P.normalizePolicy(pref(PREF_POLICY, null)) : {version: 1, includeTailscale: true, allowlist: [], blocklist: []};
  };
  const POLICY_MISSING = "The network and access policy is unavailable.";
  const saveAccessPolicy = policy => {
    const P = AP();
    if (!P) return {ok: false, error: POLICY_MISSING};
    const res = P.normalize(policy);
    if (res.corrupt) return {ok: false, error: res.errors[0] || "Cannot save an invalid network and access policy."};
    setPref(PREF_POLICY, res.policy);
    return {ok: true, policy: res.policy};
  };
  const checkTarget = target => {
    const P = AP();
    return P ? P.checkDial(accessPolicy(), target) : {allowed: false, reason: POLICY_MISSING};
  };
  const checkPeer = peerId => {
    const P = AP();
    return P ? P.checkPeer(accessPolicy(), peerId) : {allowed: false, reason: POLICY_MISSING};
  };
  function assertTargetAllowed(target) {
    const verdict = checkTarget(target);
    if (!verdict.allowed) throw Error(verdict.reason || "Blocked by the network and access policy.");
  }
  const hostInvite = () => { try { const h = JSON.parse(G.localStorage?.getItem(HOST_TOKEN) || "null"); return h && typeof h.token === "string" && typeof h.relay === "string" ? h : null; } catch { return null; } };
  const setHostInvite = h => { try { if (h) G.localStorage.setItem(HOST_TOKEN, JSON.stringify(h)); else G.localStorage.removeItem(HOST_TOKEN); } catch { /* storage */ } };
  const pathPref = () => ["relay", "turn"].includes(pref(PREF_PATH, "auto")) ? pref(PREF_PATH, "auto") : "auto";
  // This build's versions: the app (a label beside a face when it differs), the file format and the
  // transport protocol (a different major format or protocol cannot share a session).
  const appVersion = () => G.document?.querySelector?.('meta[name="application-version"]')?.getAttribute("content") || "";
  const FORMAT = () => G.WaffleFormat2?.FORMAT || "2.0";
  const major = v => Number(String(v || "").split(".")[0]) || 0;
  const minor = v => /^\d+\.(\d+)$/.test(v) ? Number(v.split(".")[1]) : 0;
  const HEARTBEAT = 20000, PRESENT = 60000, LOCK_BEAT = 4000, SOFT_LOCK_TTL = 8000, HOST_WAIT = 15000;
  // A guest keeps its own edits until the host confirms them, up to this many (or this size); past
  // that, this window's copy can no longer catch the session up, and it says so.
  const UNSENT = 40000, UNSENT_BYTES = 32 * 1024 * 1024;
  const COLOURS = ["--accent", "--info", "--success", "--warning", "--danger"];
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  // One button factory: library action buttons delegate to WaffleUI.nativeButton (with a minimal-DOM
  // fallback for headless Node tests); chips and strip/avatar controls keep their own classes.
  function button(label, run, opts = {}) {
    const {cls = "", variant = "secondary", size, title} = typeof opts === "string" ? {variant: opts} : opts;
    if (!cls && G.WaffleUI?.nativeButton) return G.WaffleUI.nativeButton(label, run, null, title, {variant, size});
    const b = el("button", label, cls);
    b.type = "button";
    if (run) b.onclick = run;
    if (title) b.title = title;
    if (b.classList.contains("collab-chip")) b.classList.add("ui-chip");
    else if (!cls || b.classList.contains("collab-button")) { b.classList.add("ui-button"); b.dataset.variant = variant; }
    return b;
  }
  const quiet = (label, run, title) => button(label, run, {variant: "quiet", size: "sm", title});
  const pref = (k, d) => { try { return G.WafflePref?.get?.(k, d) ?? d; } catch { return d; } };
  const setPref = (k, v) => { try { G.WafflePref?.set?.(k, v); } catch { /* storage */ } };
  const relayAddress = u => /^wss?:\/\/[^\s/@?#]+(?:\/[^\s?#]*)?$/i.test(u);
  const initial = n => (String(n || "?").trim().match(/[\p{L}\p{N}]/u) || ["?"])[0].toUpperCase();
  const colourIndex = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.codePointAt(0)) >>> 0; return h % COLOURS.length; };
  const notify = (t, kind, ms = 4200) => { G.WaffleNavCommon.toast(t, {kind, ms}); host?.info?.(t); };
  let host = null;
  // The live-session renderers load with the first session (lazy.js registers this module only).
  for (const [name, file, deps] of [["WaffleCollabAccessPolicy", "packages/collab-ui/collab-access-policy.js"], ["WaffleCollabCursors", "packages/collab-ui/collab-cursors.js"], ["WaffleCollabObjectMotion", "packages/collab-ui/collab-object-motion.js"], ["WaffleCollabPair", "packages/collab-ui/collab-pair.js", ["WaffleBase64", "WaffleDeflateRaw"]]])
    if (G.WaffleLazy?.register && !G.WaffleLazy.modules?.().includes(name)) G.WaffleLazy.register(name, {scripts: [file], ...(deps ? {deps} : {})});

  // ------------------------------------------------------------------ badges
  const glyphs = new Map();
  let glyphMeasure;
  function setBadgeText(node, letters) {
    if (node.dataset.badgeText === letters) return;
    node.dataset.badgeText = letters;
    const small = node.classList.contains("collab-badge"), wide = node.id === "collab-more" && letters.length > 2;
    if (node.id === "collab-more") node.classList.toggle("is-wide", wide);
    const key = (small ? "s" : wide ? "w" : "l") + letters;
    let icon = glyphs.get(key);
    if (!icon) {
      // Centre the visible ink. A centred line box includes the font's unused descender space.
      glyphMeasure ||= document.createElement("canvas").getContext("2d");
      glyphMeasure.font = "600 100px system-ui, sans-serif";
      glyphMeasure.textAlign = "center"; glyphMeasure.direction = "ltr";
      const m = glyphMeasure.measureText(letters);
      const inkWidth = (m.actualBoundingBoxLeft + m.actualBoundingBoxRight) / 100 || 1;
      const halfWidth = wide ? 70 : 50, size = Math.min(small ? 70 : 55, (2 * halfWidth - 21) / inkWidth);
      const ns = "http://www.w3.org/2000/svg";
      icon = document.createElementNS(ns, "svg");
      icon.setAttribute("viewBox", [-halfWidth, -50, 2 * halfWidth, 100].join(" ")); icon.setAttribute("class", "collab-initials");
      icon.setAttribute("aria-hidden", "true"); icon.setAttribute("focusable", "false");
      const text = document.createElementNS(ns, "text");
      text.setAttribute("text-anchor", "middle"); text.setAttribute("font-size", String(size));
      text.setAttribute("x", String((m.actualBoundingBoxLeft - m.actualBoundingBoxRight) * size / 200));
      text.setAttribute("y", String((m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) * size / 200));
      text.textContent = letters;
      icon.append(text);
      if (glyphs.size >= 256) glyphs.clear();
      glyphs.set(key, icon);
    }
    node.replaceChildren(icon.cloneNode(true));
  }
  // A library avatar (shell/ui/components.css): 14 px, an identity hue, editing (active), viewing (away) or a stale lock.
  function avatar(name, state, title, key, decorative = false) {
    const a = el("span", null, "ui-avatar collab-badge");
    a.dataset.size = "sm"; a.dataset.hue = String(colourIndex(key || name)); a.dataset.state = state === "is-live" ? "active" : state;
    setBadgeText(a, initial(name));
    if (decorative) a.setAttribute("aria-hidden", "true");
    else { a.setAttribute("role", "img"); a.setAttribute("aria-label", title); }
    return a;
  }
  function badgesFor(id) {
    const out = [], M = L()?.manager();
    if (M) {
      const s = M.docState(id);
      if (s.owner) out.push(avatar(s.owner.name, s.stale ? "stale" : "active", (s.stale ? "Stale lock: " : "Locked by ") + s.owner.name + (s.owner.started ? " — editing since " + WaffleNavCommon.when(s.owner.started) : ""), s.owner.session));
      for (const v of s.viewers.slice(0, 2)) if (v.session !== s.owner?.session) out.push(avatar(v.name, "away", v.name + " has this open", v.session));
      if (s.held && (s.viewers.length || s.askers.length)) { const me = el("span", null, "collab-held"); me.setAttribute("role", "img"); me.setAttribute("aria-label", "You hold the edit lock"); out.push(me); }
    }
    for (const p of Live.peers()) if (p.doc === id) out.push(avatar(p.name, "active", p.name + (p.act ? " — " + p.act : " is here (live)"), p.id));
    return out;
  }
  // Share and the project-wide row of people stay in view when everyone is on different documents.
  function projectPeople(session) {
    const names = ids => ids.map(id => host.docById(id)?.name).filter(Boolean).join(", ");
    let people;
    if (session) {
      people = session.connection === "open" ? Live.peers().map(p => ({
        id: p.id, name: p.name, open: names([p.doc]), locks: "", app: p.app
      })) : [];
    } else {
      people = (L()?.manager()?.people() || []).map(p => ({
        id: p.session, name: p.name, open: names(p.viewing), locks: names(p.editing)
      }));
    }
    return people.map(p => ({
      id: p.id, name: p.name,
      detail: (p.open ? "Viewing " + p.open : p.locks ? "Holds an edit lock on " + p.locks : "No open document reported yet") +
        (p.app && p.app !== appVersion() ? " · Waffle " + p.app : "")
    })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  function people() {
    const out = [], seen = new Set();
    const add = (name, detail = "") => {
      const clean = String(name || "").replace(/\s+/g, " ").trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push({name: clean, detail});
    };
    for (const p of Live.peers()) add(p.name, p.act || (p.doc ? "Live session" : "Collaborator"));
    for (const p of L()?.manager()?.people() || []) add(p.name, p.editing?.length ? "Editing" : p.viewing?.length ? "Viewing" : "Collaborator");
    add(pref(PREF_NAME, ""), "You");
    return out;
  }
  function initials(name) {
    const words = name.trim().split(/\s+/u);
    return initial(words[0]) + (words.length > 1 ? initial(words[words.length - 1]) : "");
  }
  let peopleBar, roster, lastPeople, nextTip = 0;
  // People here: a list row per person, their face as its icon; it follows arrivals and departures while open. The
  // rows only show who is here (role list), so they take no tab stop and focus starts on Close, as before.
  function fillRoster(box, people) {
    const K = G.WaffleUIKit;
    if (!people.length) { box.replaceChildren(K.empty({text: "No one else is here."})); return; }
    box.replaceChildren(K.list(people.map(p => {
      const face = el("span", null, "ui-avatar collab-face");
      face.dataset.hue = String(colourIndex(p.id) % 5);
      setBadgeText(face, initials(p.name));
      face.setAttribute("aria-hidden", "true");
      return K.row({icon: face, title: p.name, detail: p.detail, role: "listitem"});
    }), {label: "People here", role: "list"}));
  }
  function openRoster() {
    roster = el("div");
    fillRoster(roster, projectPeople(Live.session()));
    const box = roster;
    openDialog({title: "People here", body: [box], onClose() { if (roster === box) roster = null; }});
  }
  function personFace(id) {
    const wrap = el("span", null, "collab-person"), face = button("", openRoster, {cls: "ui-avatar collab-face"});
    face.dataset.hue = String(colourIndex(id) % 5);
    const tip = el("span", null, "ui-tooltip is-card collab-person-tip");
    wrap.dataset.person = id;
    tip.id = "collab-person-tip-" + ++nextTip;
    tip.setAttribute("role", "tooltip");
    tip.append(el("strong"), el("span"));
    face.setAttribute("aria-describedby", tip.id);
    face.setAttribute("aria-haspopup", "dialog");
    wrap.append(face, tip);
    // No hover pop-ups: the name and document show for keyboard focus; a click opens People here.
    wrap.dataset.noCutTooltip = "";
    wrap.addEventListener("focusin", () => wrap.classList.remove("is-dismissed"));
    return wrap;
  }
  function shareVisual(session) {
    const state = session?.connection;
    if (!session) return {label: "Share", state: "", tone: "", pulse: false, live: false};
    if (state === "open" && session.r) return {label: session.mode === "start" ? "Sharing" : "Live", state: "live", tone: "success", pulse: true, live: true};
    if (state === "open") return {label: "Waiting…", state: "waiting", tone: "info", pulse: true, live: false};
    if (state === "connecting") return {label: "Connecting…", state: "connecting", tone: "info", pulse: true, live: false};
    if (state === "offline") return {label: "Offline", state: "offline", tone: "warning", pulse: false, live: false};
    if (state === "ended") return {label: "Session ended", state: "ended", tone: "warning", pulse: false, live: false};
    if (state === "error") return {label: "Disconnected", state: "error", tone: "danger", pulse: false, live: false};
    return {label: "Share", state: "", tone: "", pulse: false, live: false};
  }
  function paintPeople() {
    if (!peopleBar) return;
    const session = Live.session(), vis = shareVisual(session);
    const {share, faces, more} = peopleBar;
    // Live / connecting / offline / error: status dot tone + visible label, not a repainted face (WCAG AA).
    const dot = share.querySelector(".ui-dot");
    const labelNode = share.querySelector(".collab-share-label") || share.querySelector(":scope > span:not(.ui-dot)");
    share.classList.toggle("is-sharing", vis.live);
    if (vis.state) share.dataset.state = vis.state; else delete share.dataset.state;
    if (labelNode && labelNode.textContent !== vis.label) labelNode.textContent = vis.label;
    if (dot) {
      dot.hidden = !vis.tone;
      if (vis.tone) dot.dataset.tone = vis.tone; else delete dot.dataset.tone;
      if (vis.pulse) dot.dataset.pulse = ""; else delete dot.dataset.pulse;
    }
    const hint = session ? session.status + ". Open session controls" : "Share project or join a live session";
    const aria = session ? vis.label + ". " + hint : hint;
    if (share.dataset.tooltip !== hint) share.dataset.tooltip = hint;
    if (share.getAttribute("aria-label") !== aria) share.setAttribute("aria-label", aria);

    const people = projectPeople(session), signature = JSON.stringify(people);
    if (signature === lastPeople) return;
    lastPeople = signature;
    const visible = people.slice(0, 3), old = new Map();
    for (const n of [...faces.children]) {
      if (visible.some(p => p.id === n.dataset.person)) old.set(n.dataset.person, n);
      else { if (n.contains(document.activeElement)) share.focus(); n.remove(); }
    }
    visible.forEach((p, i) => {
      const wrap = old.get(p.id) || personFace(p.id);
      const face = wrap.firstElementChild, tip = wrap.lastElementChild;
      setBadgeText(face, initials(p.name));
      face.setAttribute("aria-label", p.name);
      tip.firstElementChild.textContent = p.name;
      tip.lastElementChild.textContent = p.detail;
      if (faces.children[i] !== wrap) faces.insertBefore(wrap, faces.children[i] || null);
    });
    if (people.length <= 3 && document.activeElement === more) share.focus();
    more.hidden = people.length <= 3;
    if (!more.hidden) {
      setBadgeText(more, "+" + (people.length - 3));
      more.setAttribute("aria-label", "Show all " + people.length + " other people here");
    }
    if (roster) fillRoster(roster, people);
  }
  function attachPeople() {
    const bar = document.getElementById("collab-people");
    if (!bar) return;
    const share = document.getElementById("collab-share"), more = bar.querySelector("#collab-more");
    if (!share || !more) return;
    more.onclick = openRoster;
    peopleBar = {share, more, faces: bar.querySelector("#collab-faces")};
    document.addEventListener("keydown", e => {
      if (e.key === "Escape") for (const n of bar.querySelectorAll(".collab-person")) n.classList.add("is-dismissed");
    });
    paintPeople();
  }
  let painting = false;
  function paintBadges() {
    if (painting || !document.body) return;
    painting = true;
    try {
      for (const node of document.querySelectorAll("#document-tabs [data-tab], #documents [data-doc]")) {
        const id = node.dataset.tab || node.dataset.doc;
        let box = node.querySelector(":scope > .collab-badges");
        const list = badgesFor(id);
        if (!list.length) { box?.remove(); continue; }
        if (!box) { box = el("span", null, "collab-badges"); node.append(box); }
        const sig = list.map(n => n.className + n.getAttribute("aria-label")).join("|");
        if (box.dataset.sig !== sig) { box.replaceChildren(...list); box.dataset.sig = sig; }
      }
      paintPeople();
    } finally { painting = false; }
  }
  let badgeTimer = 0;
  const soon = () => { if (!badgeTimer) badgeTimer = setTimeout(() => { badgeTimer = 0; paintBadges(); paintBar(); keepTime(); }, 30); };
  // Stale locks and expired asks change with time alone: repaint every 3 s, but only while someone
  // else shares the folder and the window is on screen. A live session repaints
  // on its own events and its 20 s heartbeat.
  let timeTick = 0;
  function keepTime() {
    let on = false;
    try { on = !!L()?.manager?.()?.people?.().length && G.WafflePower?.visible?.() !== false; } catch { on = false; }
    if (on && !timeTick) timeTick = setInterval(soon, 3000);
    else if (!on && timeTick) { clearInterval(timeTick); timeTick = 0; }
  }

  // ------------------------------------------------------------------ the bar
  let bar = null, dismissed = new Set(), sessionNotice = null;
  function barNode() {
    if (bar?.isConnected) return bar;
    const area = document.getElementById("editor-area"), panes = document.getElementById("editor-panes");
    if (!area || !panes) return null;
    bar = el("div", null, "collab-bar"); bar.setAttribute("role", "status"); bar.setAttribute("aria-live", "polite"); bar.hidden = true;
    panes.before(bar);
    return bar;
  }
  function show(kind, message, actions, key) {
    const b = barNode(); if (!b) return;
    if (key && dismissed.has(key)) { b.hidden = true; return; }
    b.dataset.kind = kind;
    b.setAttribute("role", kind === "error" ? "alert" : "status");
    b.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
    b.replaceChildren(el("span", null, "collab-bar-icon"), el("span", message, "collab-bar-text"));
    const acts = el("span", null, "collab-bar-actions");
    for (const [label, fn, primary, title] of actions) acts.append(button(label, fn, {cls: "collab-button" + (primary ? " is-primary" : ""), variant: primary ? "primary" : "secondary", title}));
    if (key) acts.append(button("Close", () => { dismissed.add(key); paintBar(); }, {cls: "collab-button is-quiet", variant: "quiet", title: "Hide this message"}));
    b.append(acts); b.hidden = false;
  }
  function paintBar() {
    const b = barNode(); if (!b) return;
    const M = L()?.manager(), id = host?.currentId?.(), name = host?.docById?.(id)?.name || "This document";
    if (M && id) {
      const s = M.docState(id);
      if (s.lost) return show("warning", (s.owner?.name || "Someone") + " took over " + name + ". Your later changes to it are read-only until they release it.", [
        ["Ask to edit", () => lockAction(M, () => M.ask(id)), true]], "lost:" + id);
      if (s.owner && !s.held) {
        const who = s.owner.name;
        if (s.stale) return show("warning", who + "'s lock on " + name + " looks stale (no heartbeat for over " + Math.round(L().constants.STALE / 1000) + " s). Waffle may have quit on their computer.", [
          ["Take over", () => takeOver(id, who, M), true, "Take the lock. If " + who + " is still editing, their unsaved changes to this document will conflict."],
          ["Open read-only", () => { dismissed.add("stale:" + id); dismissed.add("ro:" + id); paintBar(); }, false]], "stale:" + id);
        return show("info", who + " is editing " + name + (s.owner.started ? " (since " + WaffleNavCommon.when(s.owner.started) + ")" : "") + ". You're viewing it read-only; it reloads when " + who + " saves.", [
          [s.asked ? "Asked…" : "Ask to edit", () => lockAction(M, () => M.ask(id), () => { notify("Asked " + who + " for " + name); paintBar(); }), !s.asked, "Ask " + who + " to hand the document over"]], "ro:" + id);
      }
      if (s.corrupt && !s.held) {
        return show("warning", "The editing lock for " + name + " is unreadable or damaged.", [
          ["Repair lock", () => takeOver(id, null, M), true, "Replace the unreadable lock file and take the edit lock for " + name]], "corrupt:" + id);
      }
      if (s.held && s.askers.length) {
        const a = s.askers[0];
        return show("info", a.name + " asks to edit " + name + ".", [
          ["Hand over", () => handOver(id, a, M), true, "Save if needed, then release the lock to " + a.name],
          ["Keep editing", () => { dismissed.add("ask:" + id + ":" + a.session + ":" + (a.asks.find(x => x.doc === id)?.at || 0)); paintBar(); }, false]],
          "ask:" + id + ":" + a.session + ":" + (a.asks.find(x => x.doc === id)?.at || 0));
      }
    }
    // Permanent relay refusal / terminal error: visible alert bar with recovery actions if the dialog was closed.
    const liveSession = Live.session();
    if (liveSession?.connection === "error") {
      return show("error", liveSession.status || "Collaboration connection failed.", [
        ["Open session…", () => Live.dialog(), true, "Inspect the connection error and retry"],
        ["Preferences…", () => openCollabPrefs(), false, "Open Preferences › Collaboration"],
        ["Leave", () => Live.leave(true), false, "Leave this disconnected session"]
      ], "error:" + liveSession.started + ":" + (liveSession.error || ""));
    }
    // A live session's copy that only this window holds (the host ended the session, or offline
    // edits the session can no longer take): File › Save as… keeps it.
    if (sessionNotice) return show("warning", sessionNotice.text, [["Save as…", () => host?.act?.("save-as"), true, "Save this copy of the project as a file"], ...(sessionNotice.actions || [])], sessionNotice.key);
    b.hidden = true;
  }
  function setSessionNotice(notice) { sessionNotice = notice; soon(); }
  async function lockAction(manager, action, done) {
    if (!manager || manager !== L()?.manager()) return;
    try {
      const result = await action();
      if (manager === L().manager()) done?.(result);
    } catch (e) { if (manager === L().manager() && e.name !== "AbortError") notify(e.message, "error"); }
  }
  async function takeOver(id, who, manager = L()?.manager()) {
    const title = who ? "Take the lock from " + who + "?" : "Repair the unreadable lock?";
    const detail = who
      ? "If they are still editing, their unsaved changes to this document will conflict with yours when either of you saves."
      : "Replace the unreadable edit lock file and take the lock for this document?";
    if (!manager || manager !== L()?.manager() ||
        !await G.WaffleShell.confirm(detail, {title, confirmLabel: who ? "Take lock" : "Repair lock"}) || manager !== L()?.manager()) return;
    const result = await L().takeOver(id, manager);
    if (manager === L().manager()) notify(result?.state === "held" ? "You now hold the lock" : "Could not take the lock");
    soon();
  }
  async function handOver(id, asker, manager) {
    if (!manager || manager !== L()?.manager()) return;
    try {
      if (host.isDirty?.() && !await host.saveAll?.()) { notify("Save first, then hand over."); return; }
      if (manager !== L().manager()) return;
      if (await manager.handOver(id, asker.session) && manager === L().manager())
        notify("Handed " + (host.docById?.(id)?.name || "the document") + " to " + asker.name);
    } catch (e) { if (manager === L().manager()) notify("Could not hand over. " + e.message, "error"); }
    soon();
  }
  function onLock(e) {
    if (e.type === "disabled") dismissed.clear();
    else if (e.type === "granted") {
      const manager = L().manager();
      L().take(e.doc, undefined, manager).then(async result => {
        if (manager !== L().manager() || result?.state !== "held") return;
        await L().synchronize(e.doc, manager);
        if (manager === L().manager()) notify("You can edit " + (host?.docById?.(e.doc)?.name || "the document") + " now.");
      }).catch(error => { if (manager === L().manager()) notify(error.message, "error"); });
    } else if (e.type === "lost") {
      const name = host?.docById?.(e.doc)?.name || "A document";
      notify(e.by ? e.by.name + " took over " + name : name + "'s lock was removed", "warning");
    }
    soon();
  }

  // ------------------------------------------------------------------ dialogs
  // Every collaboration dialog is a builder dialog (docs/ui-library.md › Dialogs), captions on the 120 px column.
  // collab-dialog marks them: a field in one is no unfinished edit, and a restore check waits for no other dialog.
  // WaffleUIKit loads with this module (lazy.js).
  const openDialog = options => G.WaffleShell.dialog({className: "collab-dialog", labelWidth: 120, scope: "app", ...options});
  // A row of buttons that follows what they act on, ending on the row's end, as the collaboration forms had them.
  const buttonRow = (...buttons) => { const row = el("div", null, "collab-actions"); row.append(...buttons); return row; };
  // The display name: Preferences, Collaboration… and Live session… edit the one preference. The field keeps its
  // accessible name, "Your display name", under the shorter caption.
  function nameInput() {
    const input = el("input", null, "ui-field");
    input.type = "text"; input.maxLength = 64; input.placeholder = "How others see you";
    input.onchange = () => setPref(PREF_NAME, input.value.trim().slice(0, 64));
    // A name set elsewhere shows at once, unless another one is being typed.
    let shown = input.value = pref(PREF_NAME, "") || "";
    const off = G.WafflePrefs?.on?.(PREF_NAME, () => {
      if (!input.isConnected) { off?.(); return; }
      const typed = input.value !== shown; shown = pref(PREF_NAME, "") || "";
      if (!typed) input.value = shown;
    });
    return input;
  }
  function nameRow(K) {
    const input = nameInput();
    input.setAttribute("aria-label", "Your display name");
    return K.propRow("Display name", input, {help: "Shown to people sharing this folder or session and on your review comments. Waffle never uses your account or computer name."});
  }
  // The project's documents and who holds them, each row with its one action (shown on the hovered or focused row).
  // A row takes the focus, so the keyboard reaches its action; Enter or Space on the row, or a double-click, runs it.
  // Workaround, to remove when a .ui-table's rows get the library's keys (K.list has them; a table has none, and its
  // hidden actions take no Tab).
  function lockTable(M, close) {
    const table = el("table", null, "ui-table"), head = el("thead"), titles = el("tr"), rows = el("tbody");
    for (const h of ["Document", "Edited by", "Also open for", ""]) { const th = el("th", h); th.scope = "col"; titles.append(th); }
    titles.lastChild.setAttribute("aria-label", "Action");
    head.append(titles); table.append(head, rows);
    const small = (label, run) => button(label, run, {variant: "secondary", size: "sm"});
    for (const doc of host.documentRefs()) {
      const s = M.docState(doc.id), tr = el("tr"), td = el("td"), actions = el("span", null, "ui-row-actions");
      tr.append(el("td", doc.name), el("td", s.held ? "You" : s.owner ? s.owner.name + (s.stale ? " (stale)" : "") : s.corrupt ? "Unreadable lock" : "—"), el("td", s.viewers.map(v => v.name).join(", ") || "—"));
      actions.dataset.reveal = "";
      if (s.held) actions.append(small("Release", () => lockAction(M, () => M.release(doc.id), () => { notify("Released " + doc.name); close(); })));
      else if (s.owner && !s.stale) actions.append(small("Ask to edit", () => lockAction(M, () => M.ask(doc.id), () => { notify("Asked " + s.owner.name); close(); })));
      else if (s.owner) actions.append(small("Take over…", () => { close(); takeOver(doc.id, s.owner.name, M); }));
      else if (s.corrupt) actions.append(small("Repair…", () => { close(); takeOver(doc.id, null, M); }));
      else actions.append(small("Lock", () => L().take(doc.id, undefined, M).then(() => close())));
      td.append(actions); tr.append(td);
      tr.tabIndex = 0;
      tr.addEventListener("keydown", e => { if (e.target === tr && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); actions.firstChild.click(); } });
      tr.addEventListener("dblclick", e => { if (!e.target.closest("button")) actions.firstChild.click(); });
      rows.append(tr);
    }
    return table;
  }
  function statusDialog() {
    const K = G.WaffleUIKit, M = L()?.manager();
    let d = null;
    const locks = !G.WaffleHost?.collabLocks ? [el("p", "Document locks need the desktop app and a project saved in a folder (a shared drive, Dropbox, OneDrive, iCloud or a Git working copy).")]
      : !savedFolder() ? [el("p", "Open or save a Waffle project folder to lock its documents for other editors.")]
      : savedFolder().readOnly ? [el("p", "This Waffle folder is read-only.")]
      : !M ? [el("p", "Document locking is off (Preferences › Collaboration).")]
      : [lockTable(M, () => d.close()), el("p", "Locks live beside the project as small “.waffle-lock” files. Add “*.waffle-lock” to .gitignore in Git working copies.")];
    const lfs = lfsSection(K, () => d?.open);
    // The locks table lists every document, so the body can outgrow the plain frame. Enter in the name field saves it only.
    d = openDialog({title: "Collaboration", frame: "banded", body: [nameRow(K), K.section("Document locks", {}, ...locks), ...(lfs ? [lfs] : [])],
      actions: [{label: "Close", role: "primary", default: false}]});
  }
  // Git LFS locks: local status only until the user presses a button (the lock server is a network call).
  function lfsSection(K, open) {
    const H = G.WaffleHost, folder = savedFolder(), generation = H?.projectGeneration;
    if (!H?.gitQuery || !folder) return null;
    const current = () => H === G.WaffleHost && savedFolder() === folder && generation === H.projectGeneration;
    const out = el("p", "Checking Git LFS (local only)…");
    const run = async (op, title, confirmLabel) => {
      if (!current() || title && (!open() || !await G.WaffleShell.confirm(server, {title, confirmLabel}) || !current())) return null;
      try {
        const result = await H.gitQuery(op, op === "lfsStatus" ? {} : {confirm:true});
        return open() && current() ? result : null;
      } catch (e) {
        if (open() && current()) out.textContent = e.message;
        return null;
      }
    };
    let server = "", path = "";
    // Each asks before it contacts the server; a read-only folder offers only the check.
    const commands = [quiet("Check locks…", async () => { const r = await run("lfsLocks", "Check the lock on " + path + "?", "Check"); if (r) out.textContent = r.locked ? "Locked by " + (r.owner || "someone") + (r.mine ? " (you)" : "") + "." : "Not locked on the server."; }),
      ...folder.readOnly ? [] : [
        quiet("Lock on server…", async () => { if (folder.readOnly) return; const r = await run("lfsLock", "Lock " + path + " for you?", "Lock"); if (r) out.textContent = r.locked ? "Locked for you on the LFS server." : (r.message || "Not locked."); }),
        quiet("Unlock on server…", async () => { if (folder.readOnly) return; const r = await run("lfsUnlock", "Release your lock on " + path + "?", "Release"); if (r) out.textContent = r.unlocked ? "Unlocked." : (r.message || "Not unlocked."); })]];
    for (const b of commands) b.hidden = true;
    run("lfsStatus").then(s => {
      if (!s) return;
      if (!s.git) { out.textContent = "This project is not in a Git working copy."; return; }
      if (!s.lfs) { out.textContent = "Git LFS is not installed, so its locks are unavailable."; return; }
      if (!s.lockable) { out.textContent = "This repository has no Git LFS lock for the project manifest. Mark it lockable in .gitattributes to enable locks."; return; }
      out.textContent = "This repository uses Git LFS locks for the project manifest." + (s.cached ? " Last known: " + s.cached : " The server is contacted when you ask.");
      server = "This contacts your Git LFS server (" + (s.remote || "the repository's remote") + ")."; path = s.path;
      for (const b of commands) b.hidden = false;
    });
    return K.section("Git LFS locks", {actions: commands}, out);
  }
  function openCollabPrefs() {
    if (G.WafflePrefs?.open) G.WafflePrefs.open("collaboration");
    else G.WaffleLazy.need("WafflePrefs").then(P => P.open("collaboration"), e => { host?.info?.(e.message); notify(e.message, "error"); });
  }
  const POLICY_KIND_LABEL = {cidr: "IP / CIDR", host: "Hostname", wildcard: "Hostname wildcard", ssh: "SSH target", peer: "Peer ID"};
  let nextPolicyField = 0;
  function policyListEditor(K, {title, items, placeholder, help, emptyText, onChange}) {
    const fid = "collab-policy-" + ++nextPolicyField;
    const input = K.field({placeholder, label: title + " entry"});
    input.id = fid; input.autocomplete = "off"; input.spellcheck = false;
    const addBtn = button("Add", null, "secondary");
    addBtn.type = "submit";
    addBtn.setAttribute("aria-label", "Add to " + title.toLowerCase());
    const clearBtn = quiet("Clear", () => { items.length = 0; renderList(); onChange(); input.focus(); });
    clearBtn.setAttribute("aria-label", "Clear " + title.toLowerCase());
    const feedback = el("span", "", "ui-prop-help");
    feedback.id = fid + "-feedback";
    feedback.setAttribute("aria-live", "polite");
    const listHost = el("div");
    let helpId = "";
    const setFeedback = (text, invalid, assertive = false) => {
      feedback.textContent = text;
      feedback.hidden = !text;
      feedback.className = invalid ? "ui-prop-error" : "ui-prop-help";
      if (invalid) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
      if (invalid && assertive) feedback.setAttribute("role", "alert"); else feedback.removeAttribute("role");
      const ids = [helpId, text ? feedback.id : ""].filter(Boolean).join(" ");
      if (ids) input.setAttribute("aria-describedby", ids); else input.removeAttribute("aria-describedby");
    };
    const renderList = () => {
      clearBtn.hidden = !items.length;
      if (!items.length) { listHost.replaceChildren(K.empty({text: emptyText})); return; }
      listHost.replaceChildren(K.chips(items.map((entry, idx) => {
        const v = AP().validateEntry(entry);
        return K.chip(entry, {
          title: v.ok ? (POLICY_KIND_LABEL[v.kind] || v.kind) + " (" + v.canonical + ")" : "Invalid entry: " + v.error,
          invalid: !v.ok,
          onRemove() {
            items.splice(idx, 1); renderList(); onChange();
            (listHost.querySelector(".ui-chip-remove") || input).focus();
          }
        });
      }), title));
    };
    const addEntry = () => {
      const raw = input.value.trim();
      if (!raw) { setFeedback("", false); return true; }
      const r = AP().parseEntry(raw);
      if (!r.ok) { setFeedback(r.error, true, true); input.focus(); return false; }
      const key = r.entry.kind + "|" + r.entry.canonical;
      const dup = items.some(e => { const p = AP().parseEntry(e); return p.ok && p.entry.kind + "|" + p.entry.canonical === key; });
      if (dup) { input.value = ""; setFeedback("Already in " + title.toLowerCase() + ".", false); input.focus(); return true; }
      const max = AP().constants.MAX_LIST_ENTRIES;
      if (items.length >= max) {
        setFeedback("Maximum of " + max + " entries reached. Remove an entry before adding another.", true, true);
        input.focus();
        return false;
      }
      items.push(raw); input.value = ""; setFeedback("", false);
      renderList(); onChange(); input.focus();
      return true;
    };
    input.addEventListener("input", () => {
      const raw = input.value.trim();
      if (!raw) { setFeedback("", false); return; }
      const v = AP().validateEntry(raw);
      if (v.ok) setFeedback("Valid " + (POLICY_KIND_LABEL[v.kind] || v.kind) + " (" + v.canonical + ")", false);
      else setFeedback(v.error, true, false);
    });
    const entryRow = K.propRow("Add rule", K.fieldWith(input, addBtn, {run: addEntry}), {stacked: true, help});
    const helpNode = entryRow.querySelector(":scope > .ui-prop-help");
    if (helpNode) { helpNode.id = fid + "-help"; helpId = helpNode.id; input.setAttribute("aria-describedby", helpId); }
    entryRow.append(feedback);
    feedback.hidden = true;
    renderList();
    const reset = () => { input.value = ""; setFeedback("", false); renderList(); };
    return {section: K.section(title, {actions: [clearBtn]}, entryRow, listHost), render: renderList, reset, flush: () => !input.value.trim() || addEntry(), input};
  }
  function openAccessPolicyDialog(o = {}) {
    const K = G.WaffleUIKit, stored = AP().normalize(pref(PREF_POLICY, null));
    const draft = {
      version: AP().constants.SCHEMA_VERSION,
      includeTailscale: stored.policy.includeTailscale,
      allowlist: [...stored.policy.allowlist],
      blocklist: [...stored.policy.blocklist]
    };
    let d = null;
    const previewHost = el("div");
    const renderPreview = () => {
      d?.update({status: null});
      const check = AP().normalize(draft);
      if (check.corrupt) {
        previewHost.replaceChildren(K.notice({tone: "danger", items: [...check.errors.slice(0, 3), "Remove or fix invalid entries above before saving."], live: true}));
        return;
      }
      const lines = AP().describe(draft);
      const filters = AP().listenerFilters(draft);
      if (filters.nonCidrAllow && filters.reason) lines.push(filters.reason);
      if (Live.session()?.lan) lines.push("Listener CIDR filters take effect the next time you start a local network session.");
      if (stored.corrupt) {
        lines.push("Click Save to replace the invalid stored policy.");
        previewHost.replaceChildren(K.notice({tone: "warning", items: lines, live: true}));
        return;
      }
      if (filters.nonCidrAllow) {
        previewHost.replaceChildren(K.notice({tone: "warning", items: lines, live: true}));
        return;
      }
      const restricted = !draft.includeTailscale || draft.allowlist.length > 0 || draft.blocklist.length > 0;
      previewHost.replaceChildren(K.notice({tone: restricted ? "info" : "success", items: lines, live: true}));
    };
    const tsRow = K.checkbox("Include Tailscale", {
      checked: draft.includeTailscale,
      detail: "Allow binding and dialling Tailscale addresses (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net). Enabled by default when Tailscale is detected.",
      onChange(on) { draft.includeTailscale = on; renderPreview(); }
    });
    const tsBox = tsRow.querySelector("input");
    const allowEd = policyListEditor(K, {
      title: "Allowlist", items: draft.allowlist,
      placeholder: "192.168.1.0/24, *.ts.net, ssh://dgx, or peer ID",
      help: "Leave empty to allow all permitted networks and peers. Examples: 192.168.1.0/24, 100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net, ssh://dgx, p…",
      emptyText: "Empty — all permitted networks and peers are allowed.", onChange: renderPreview
    });
    const blockEd = policyListEditor(K, {
      title: "Blocklist", items: draft.blocklist,
      placeholder: "10.0.0.0/8, *.example.com, ssh://host, or peer ID",
      help: "Blocklist entries always override the allowlist. Accepts CIDRs, IPs, hostnames, ssh:// targets, and peer IDs.",
      emptyText: "No blocked networks, hosts, or peers.", onChange: renderPreview
    });
    const body = [];
    if (stored.corrupt) {
      body.push(K.notice({
        tone: "danger", live: true,
        title: "Stored access policy is invalid",
        text: "All collaboration connections are blocked until repaired. Remove invalid entries below and click Save, or click Reset defaults.",
        items: stored.errors.slice(0, 5)
      }));
    }
    body.push(K.section("Tailscale", {quiet: true}, tsRow), allowEd.section, blockEd.section, K.section("Effective policy", {quiet: true}, previewHost));
    renderPreview();
    d = openDialog({
      title: "Network and access policy", frame: "banded",
      body,
      initialFocus: tsBox,
      actions: [
        {label: "Reset defaults", role: "alternative", run() {
          const def = AP().defaults();
          draft.includeTailscale = def.includeTailscale; draft.allowlist.length = 0; draft.blocklist.length = 0;
          tsBox.checked = def.includeTailscale; allowEd.reset(); blockEd.reset(); renderPreview();
          return false;
        }},
        {label: "Cancel", role: "dismiss"},
        {label: "Save", role: "primary", run(dialog) {
          if (!allowEd.flush() || !blockEd.flush()) return false;
          const saved = saveAccessPolicy(draft);
          if (!saved.ok) {
            dialog.update({status: K.statusLine(saved.error, {tone: "danger"})});
            return false;
          }
          o.onSave?.(accessPolicy());
          notify("Saved network and access policy.");
          return true;
        }}
      ]
    });
    return d;
  }
  function prefsPage(P) {
    P.on?.(PREF_ON, e => e.value === false ? L()?.disable() : L()?.enable());
    P.on?.(PREF_LIVE, e => { if (e.key === PREF_LIVE && e.value !== true) Live.leave(); });
    P.registerPage?.({id: "collaboration", title: "Collaboration", order: 7.5, resetKeys: [PREF_NAME, PREF_ON, PREF_LIVE, PREF_RELAY, PREF_PATH, PREF_POLICY], keywords: "collaboration lock locking shared folder dropbox onedrive icloud git lfs presence live real-time co-editing relay name tailscale ssh allowlist blocklist cidr access policy network",
      render(c, api) {
        const g = api.group ? api.group(c, "Shared folders") : c;
        const prefId = key => "prf-" + key.replace(/\W/g, "-");
        function field(key, text, input, help, keywords = "") {
          const row = el("div", null, "prf-row"), label = el("label", text, "prf-label");
          const control = el("span", null, "prf-control"), detail = el("small", help, "prf-help");
          row.dataset.search = (text + " " + help + " " + keywords).toLowerCase();
          input.id = prefId(key); label.htmlFor = input.id;
          detail.id = input.id + "-help"; input.setAttribute("aria-describedby", detail.id);
          control.append(input); row.append(label, control, detail); return row;
        }
        g.append(field(PREF_NAME, "Display name", nameInput(), "Shown to collaborators and on your review comments."));
        const check = (key, label, help, def) => {
          const row = el("div", null, "prf-row prf-check"), box = el("input", null, "ui-switch"), l = el("label", null, "ui-switch-row");
          const detail = el("small", help, "prf-help");
          row.dataset.search = (label + " " + help).toLowerCase();
          box.type = "checkbox"; box.setAttribute("role", "switch"); box.id = prefId(key); box.checked = pref(key, def) !== false && pref(key, def) !== "false" && (def || pref(key, def) === true);
          detail.id = box.id + "-help"; box.setAttribute("aria-describedby", detail.id);
          box.onchange = () => setPref(key, box.checked);
          l.htmlFor = box.id; l.append(box, el("span", label)); row.append(l, detail); return row;
        };
        g.append(check(PREF_ON, "Lock the documents I open", "Other people get a read-only view of these files.", true));
        const live = api.group ? api.group(c, "Real-time co-editing") : c;
        // The group's state, a neutral badge after its title.
        if (api.group) live.querySelector(".ui-settings-group-title").append(" ", G.WaffleUI.badge("Prototype"));
        live.append(check(PREF_LIVE, "Enable live sessions", "Edit together with people you invite.", false));
        const input = el("input", null, "ui-field"), tested = el("small", "", "prf-help");
        input.type = "url"; input.placeholder = "wss://collab.example.org"; input.value = pref(PREF_RELAY, "") || "";
        input.spellcheck = false; input.autocomplete = "off";
        const setTested = (text, invalid = false) => {
          tested.textContent = text;
          tested.classList.toggle("ui-prop-error", invalid);
          if (invalid) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
        };
        input.onchange = () => {
          const u = input.value.trim();
          const message = !u || relayAddress(u) ? "" : "Enter a wss:// address (ws:// only on a trusted local network).";
          setTested(message, !!message);
          if (!message) setPref(PREF_RELAY, u);
        };
        // Test connection sits under the address it tests (a stacked control), its result a second help line.
        const test = button("Test connection", async () => {
          const u = input.value.trim();
          if (!relayAddress(u)) { setTested("Enter the relay server's address first.", true); return; }
          test.disabled = true; setTested("Connecting to " + u + "…");
          try {
            const r = await Live.testRelayStatus(u);
            setTested(r.message, !r.ok);
          } catch (e) {
            setTested(e?.message || "Couldn't test connection.", true);
          } finally { test.disabled = false; }
        });
        input.id = prefId(PREF_RELAY);
        const row = api.setting(live, "Relay server", [input, test], {id: input.id, stack: true, help: "Leave blank to use pairing codes.",
          search: "relay server leave blank to use pairing codes address wss turn webrtc invitation test connection"});
        tested.id = input.id + "-status";
        tested.classList.add("ui-settings-help");
        tested.setAttribute("aria-live", "polite");
        const described = input.getAttribute("aria-describedby") || "";
        input.setAttribute("aria-describedby", (described ? described + " " : "") + tested.id);
        row.append(tested);
        // A private relay's host invitation (waffle-collab add-host), set by opening its link.
        const invited = hostInvite();
        if (invited) {
          const invitation = api.actionRow(live, "Host invitation", "Remove", () => {
            setHostInvite(null);
            if (invitation.contains(document.activeElement)) (path.isConnected ? path : test).focus();
            invitation.remove();
          }, {
            help: (invited.name ? invited.name + " — " : "") + "you can start sessions on " + invited.relay + ".",
            search: "host invitation private relay server",
            name: "Remove host invitation"
          });
        }
        const path = el("select", null, "ui-field");
        for (const [value, text] of [["auto", "Direct, relay as fallback"], ["turn", "TURN only"], ["relay", "Relay server only"]]) {
          const opt = el("option", text); opt.value = value; path.append(opt);
        }
        path.value = pathPref();
        path.onchange = () => setPref(PREF_PATH, path.value);
        live.append(field(PREF_PATH, "Connection", path, "Direct uses WebRTC. TURN keeps your IP address from the others. Every path encrypts edits end to end.", "direct webrtc relay turn path"));
        const policySummary = () => AP()?.describe?.(accessPolicy())?.join(" · ") || "";
        const policyRow = api.actionRow(live, "Network and access policy", "Configure…", () => openAccessPolicyDialog(), {
          help: policySummary(),
          search: "network access policy tailscale ssh allowlist blocklist cidr ip hostname peer id",
          name: "Configure network and access policy"
        });
        const policyHelpNode = policyRow.querySelector(".ui-settings-help");
        const offPolicy = P.on?.(PREF_POLICY, () => {
          if (!policyRow.isConnected) { offPolicy?.(); return; }
          if (policyHelpNode) policyHelpNode.textContent = policySummary();
        });
      }});
  }

  // ------------------------------------------------------------------ live sessions (prototype)
  const Live = (() => {
    let S = null;   // {t, r, me, host, roomKey, url, peers: Map, followed, applying, timers}
    let nextError = 0, joinRounds = 0;
    const ownSeqs = new Map(), ownClocks = new Map();   // (room, peer) -> edits and clock from earlier sessions in this window (N3)
    const ownKey = (room, id) => (room || "") + "\0" + id;
    const ownSeq = (room, id) => ownSeqs.get(ownKey(room, id)) || 0;
    const ownClock = (room, id) => ownClocks.get(ownKey(room, id)) || 0;
    const authoredRevision = () => PS()?.authoredRevision(host) ?? host.authoredRevision?.() ?? host.revision?.();
    // The CRDT for a received snapshot: the host owns the format stamp (N4); a snapshot from the
    // verified host may show this replica's own earlier edits (N3), anyone else's only those we made.
    const replicaFrom = (snap, from, seqFloor = 0, clockFloor = 0) => G.WaffleCollabCRDT.create({
      replica: S.me, snapshot: snap, owner: S.host || undefined,
      ownSeq: Math.max(ownSeq(S.t?.room, S.me), seqFloor), ownClock: Math.max(ownClock(S.t?.room, S.me), clockFloor), resume: isHost(from)
    });
    function coordinateFolderLocks(session) {
      if (S !== session || !session?.r || !savedFolder()) return;
      const liveIds = new Set();
      if (host.currentId?.()) liveIds.add(host.currentId());
      for (const pane of host.panes?.() || []) if (pane.docId) liveIds.add(pane.docId);
      for (const id of G.WaffleProjectWindowClient?.detachedTabs?.() || []) if (id) liveIds.add(id);
      for (const p of presentPeers()) if (p.doc) liveIds.add(p.doc);
      for (const id of session.liveEditedDocs || []) liveIds.add(id);
      const sig = [...liveIds].sort().join("\0");
      if (session.lockSig === sig) return;
      session.lockSig = sig;
      L()?.coordinateLive?.(liveIds)?.then?.(res => {
        if (S !== session || !res?.blocked?.length) return;
        const names = res.blocked.map(b => (host.docById?.(b.id)?.name || b.id) + (b.owner ? " (" + b.owner.name + ")" : b.corrupt ? " (unreadable lock)" : ""));
        const key = res.blocked.map(b => b.id + ":" + (b.owner?.session || b.state)).sort().join("|");
        if (session.lockWarn !== key) {
          session.lockWarn = key;
          notify("Folder lock held elsewhere on " + names.join(", ") + " — resolve in Collaboration… before saving.", "warning", 8000);
        }
      }, e => { if (S === session) host?.info?.(e.message); });
    }
    function scheduleLockExpiry(session) {
      if (S !== session) return;
      clearTimeout(session.lockExpireTimer);
      session.lockExpireTimer = 0;
      const now = Date.now();
      let earliest = Infinity, cleared = false;
      for (const p of session.peers.values()) {
        if (!p.lock?.length) continue;
        const due = (p.lockAt || 0) + SOFT_LOCK_TTL;
        if (due <= now) { p.lock = []; p.record = null; cleared = true; }
        else if (due < earliest) earliest = due;
      }
      if (cleared) session.cursors?.request();
      if (earliest < Infinity) session.lockExpireTimer = setTimeout(() => scheduleLockExpiry(session), Math.max(1, earliest - now));
    }
    function bindFolder(session) {
      session.offFolder?.();
      session.offFolder = null;
      const folderSession = host.folderProject?.();
      if (folderSession?.on) session.offFolder = folderSession.on(kind => {
        if (S !== session) return;
        if (kind === "saved") auditSoon();
        else if (kind === "loaded") onLocal();   // what another window saved is shared like an edit
      });
    }
    const presentPeers = () => S ? [...S.peers.values()].filter(p => Date.now() - p.seen < PRESENT) : [];
    // The invitation names the host by its peer id; the transport verified every sender's id.
    const isHost = id => !!S?.host && id === S.host;
    const peers = () => S?.r ? presentPeers() : [];
    const active = () => !!S;
    const sessionListeners = new Set();
    const emitSessionChange = () => { host?.syncTools?.(); for (const fn of [...sessionListeners]) try { fn(); } catch (e) { if (G.reportError) G.reportError(e); else G.console?.error?.(e); } };
    function reviewWarning(project) {
      if (!S?.r || host?.project() !== project || presentPeers().every(p => p.reviewRecords)) return "";
      const message = "Everyone in this session needs an updated editor to change Review comments. Save a copy or rejoin after the update.";
      notify(message,"warning"); return message;
    }
    const clean = (v, n = 64) => typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "").slice(0, n) : "";
    const finite = v => typeof v === "number" && Number.isFinite(v) && Math.abs(v) < 1e8;
    const point = p => Array.isArray(p) && p.length === 2 && p.every(finite) ? [p[0], p[1]] : null;
    function status(text) {
      S.status = text;
      S.refreshDialog?.();
      soon(); renderStrip();
    }
    // How the other editors are connected: "Direct", "via TURN", "via relay server" or a mix.
    function pathSummary(session = S) {
      if (!session?.t || session.url === "local") return "";
      if (/^ssh:\/\//i.test(session.url)) return "via SSH tunnel";
      const paths = [...(session.t.paths?.() || new Map()).entries()].filter(([id]) => session.peers.has(id)).map(([, v]) => v);
      const names = {direct: "direct", turn: "via TURN", relay: session.hub || session.pairing ? "through the host" : "via relay server"};
      const kinds = [...new Set(paths)].map(v => names[v] || v);
      const note = session.rtc === false ? " (this window has no WebRTC)" : "";
      return kinds.length ? kinds.join(" and ") + note : session.rtc === false ? "relay server only" + note : "";
    }
    function connectedStatus() {
      if (!S.r) return "Waiting for the shared project";
      if (S.url === "local") return "Live (this computer)";
      const path = pathSummary();
      // The relay connection dropped while data channels still reach the others.
      const relay = S.t?.joined?.() === false ? " · reconnecting to the relay server" : "";
      return (S.mode === "start" ? "Hosting" : "Live") + (path ? " · " + path : "") + relay;
    }
    // A new session. mode "start" hosts this project; "join" uses {url, roomKey, host, salt} from an
    // invitation. A host makes a fresh session salt; on a private relay it presents its host invitation.
    // url "pair": a session without a server, joined with pairing codes (collab-pair.js); a host's own
    // window is then the relay, and a paired guest passes o.socket (its connection to the host).
    async function begin(mode, url, roomKey, o = {}) {
      if (G.WaffleProjectWindowClient?.isMirror?.()) return;
      if (typeof o === "string" || o === null) o = {host: o};
      const hostId = o.host || null, C = transportConstants();
      const suite = resolveSuite({suite: o.suite, protocol: o.protocol}, C.PQ_SUITE);
      if (S) leave();
      const session = S = {me: null, host: hostId, suite, url, mode, manual: !!o.manual, pairing: o.pairing || null, started: Date.now(), peers: new Map(), claims: new Set(), followed: null, applying: false, status: "Connecting…", connection: "connecting", r: null, t: null, timers: [], offs: [], acked: 0, ackedClock: 0};
      // Listen before loading the transport. A replacement during connection must
      // neither become the hosted project nor be overwritten by a guest snapshot.
      session.offs.push(host.on("replace", detail => {
        if (S !== session || session.adopting === host.project()) return;
        if (detail?.sameProject && detail.reason !== "branch" && session.r) {
          const next = host.project();
          if (R.sameState(session.draft, R.draftState(next))) {
            const changedProject = next !== session.editProject;
            session.pendingRevert = null;
            session.pendingRelated = null;
            if (!settle()) return;
            const pendingRevert = session.pendingRevert, pendingRelated = session.pendingRelated;
            session.pendingRevert = null;
            session.pendingRelated = null;
            session.editProject = next;
            if (changedProject) {
              shareDraft(session);
              if (pendingRevert) {
                patchHost(session, pendingRevert instanceof Set ? pendingRevert : null, undefined, next, true);
                if (S !== session) return;
              }
              if (pendingRelated?.size) {
                patchHost(session, pendingRelated, undefined, next, false);
                if (S !== session) return;
              }
            }
            rememberCursor(session);
            bindFolder(session);
            coordinateFolderLocks(session);
            return;
          }
          leaveDraft(session);
          return;
        }
        leave();
        notify("Left the live session: this window opened another project.");
      }));
      if (mode === "join") { session.joinRevision = authoredRevision(); session.unsaved = o.unsaved; }
      session.heartbeat = () => heartbeat(session);
      setSessionNotice(null);
      try {
        // A peer can introduce a full table even while this project has no widgets, and any content that edits here must bring along.
        await G.WaffleLazy.forContent();
        if (S !== session) return;
        const widgets = ["WaffleWidgetCatalogue", "WaffleTableData", "WaffleNotebook"];
        if (typeof G.WaffleLazy?.need === "function") await G.WaffleLazy.need(["WaffleCollabAccessPolicy", "WaffleCollabCRDT", "WaffleCollabTransport", ...(suite === C.PQ_SUITE ? ["WaffleCollabCryptoPQ"] : []), "WaffleCollabCursors", "WaffleCollabObjectMotion", "WaffleUndoStore", ...widgets, ...(url === "pair" ? ["WaffleCollabPair"] : [])]);
        if (S !== session) return;
        session.cursors = G.WaffleCollabCursors.create(host, peers, COLOURS, {softLockTtl: SOFT_LOCK_TTL});
        session.objectMotion = G.WaffleCollabObjectMotion.create(host);
        session.waypoints = G.WaffleCollabCursors.waypoints((client, end, turn) => sendCursor(client, end, true, turn));
        const T = G.WaffleCollabTransport;
        let salt = o.salt || null;
        // A host always makes a fresh session salt (it travels with the invitation), also for a key
        // given to start(); only a key typed by hand on both sides (o.manual) uses the fixed one.
        if (mode === "start" && !roomKey) roomKey = T.newRoomKey();
        if (mode === "start" && !salt && !o.manual) salt = T.newSalt();
        session.salt = salt;
        const invited = hostInvite(), hostToken = mode === "start" && invited?.relay === url ? invited.token : undefined;
        // The room's owner token lets the host back into its own room when it is full.
        const owner = mode === "start" ? [...G.crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, "0")).join("") : undefined;
        session.roomKey = roomKey;   // for pairing codes; in memory only
        session.lan = o.lan || null;   // shared on this network: {port, addresses, name, code}
        const carrier = await resolveCarrier(session, mode, url, roomKey, salt, o);
        if (S !== session || !carrier) return;
        const {address, WebSocket, path, accessPolicy: dialPolicy, allowPeer} = carrier;
        const t = await T.connect({url: address, WebSocket, roomKey, salt, suite, hostToken, persist: true, host: hostId, owner, path,
          accessPolicy: dialPolicy, ...(allowPeer ? {allowPeer} : {}), cancelled: () => S !== session,
          heartbeat: HEARTBEAT, onBeat() { if (S === session) heartbeat(session); },
          onMessage(...args) { if (S === session) onMessage(...args); },
          onState(state, d) { if (S === session) onState(state, d); }});
        if (S !== session) { t.close(); return; }
        if (session.lan && mode === "start") G.WaffleHost?.lanHost?.(t.peer)?.catch?.(e => host?.info?.(e.message));
        session.t = t; session.me = t.peer; session.rtc = t.rtc || url === "local" ? undefined : false;
        if (mode === "start") {
          session.host = t.peer;
          session.editProject = host.project();
          session.r = G.WaffleCollabCRDT.create({replica: t.peer, project: session.editProject, owner: t.peer, ownSeq: ownSeq(t.room, t.peer), ownClock: ownClock(t.room, t.peer)});
          shareDraft(session);
          coordinateFolderLocks(session);
          // Materialise and validate the shared project once, when idle: later edits, undo and
          // incoming patches then bring it up to date for what they touch (a guest's join does this).
          const replica = session.r, I = G.WaffleIdle;
          (I ? f => I.idle(f, {timeout: 2000}) : f => setTimeout(f, 50))(() => { if (S === session && session.r === replica) replica.hiddenCount(); });
          session.base = "host";
          if (!session.hub) session.invite = T.invitation({relay: o.lan ? "ws://" + lanHostPort(lanAddresses(o.lan)[0] || "127.0.0.1", o.lan.port) : url, roomKey, host: t.peer, salt, suite: t.suite});
        }
      } catch (e) { if (S === session) leave(); throw e; }
      attachSessionInput(session);
      // The presence heartbeat runs on the transport's keepalive beat (onBeat above): no timer of its own.
      if (S.connection === "open") hello();
      G.WaffleHistoryPanel?.sessionChanged();
      emitSessionChange();
      renderStrip(); soon();
      return {room: session.t.room, peer: session.me, host: session.host, salt: session.salt || null, suite: session.t.suite, ...(session.invite || {})};
    }
    function attachSessionInput(session) {
      session.lastCamera = host.view().camera();
      const offLeave = LP()?.register?.("collab-live", {order: LP().order.notes, ask: () => true, commit(t) { if (S === session && !t.sameProject) settle(); }});
      if (offLeave) session.offs.push(offLeave);
      session.offs.push(host.on("change", onLocal), host.on("selection", sendCursor), host.on("move-end", finishDrag), host.on("frame", () => {
        session.cursors.refresh();
        keyboardPointer(session);
        const cam = host.view().camera(), old = session.lastCamera;
        session.lastCamera = cam;
        const moved = cam.cx !== old.cx || cam.cy !== old.cy || cam.scale !== old.scale || cam.flipped !== old.flipped || (cam.rotation || 0) !== (old.rotation || 0);
        if (moved && session.followed && !session.followingApply) { session.followed = null; renderStrip(); }
        if (session.followed || session.cameraTimer || !moved) return;
        session.cameraTimer = setTimeout(() => { session.cameraTimer = 0; sendCursor(); }, 240);
      }), host.on("document", () => {
        if (session.followed && !session.followingApply) { session.followed = null; renderStrip(); }
        session.pointer = null; session.waypoints.reset(); sendCursor();
        coordinateFolderLocks(session);
      }));
      // Saved: compare the whole project once (audit). A folder project reports each save, also of
      // one document while others stay unsaved; any save that leaves the editor clean counts too. A
      // transient dirty -> clean bounce in the same task is not a save.
      let blip = false;
      session.offs.push(host.on("dirty", dirty => {
        if (dirty) { blip = true; queueMicrotask(() => { blip = false; }); } else if (!blip && S === session) auditSoon();
      }));
      bindFolder(session);
      session.offs.push(() => { session.offFolder?.(); session.offFolder = null; });
      const onWorkspace = () => { if (S === session) coordinateFolderLocks(session); };
      G.addEventListener?.("atrium-window-workspace-status", onWorkspace);
      session.offs.push(() => G.removeEventListener?.("atrium-window-workspace-status", onWorkspace));
      const move = e => {
        const canvas = e.target, client = [e.clientX, e.clientY];
        // Closing a keyboard dialog can trigger pointerout from the disappearing
        // element without any mouse movement. Keep the editor's keyboard crosshair.
        if (e.type === "pointerout" && session.pointer?.world && canvas !== session.pointer.canvas) return;
        session.mouseMoved = true;
        if (e.type === "pointermove" && canvas === host.canvas()) {
          clearTimeout(session.edgeTimer);
          session.pointer = {canvas, doc: host.currentId(), client};
          session.waypoints.move(client);
          return;
        }
        if (!session.pointer && canvas !== host.canvas() &&
            !(e.type === "pointerdown" && host.panes().some(p => p.canvas === canvas))) return;
        const hide = e.type === "pointerout" || e.type === "pointercancel";
        // A press can activate a split pane or finish a drag in the editor's own handler.
        clearTimeout(session.edgeTimer);
        session.edgeTimer = setTimeout(() => {
          if (canvas === host.canvas() && !hide) session.pointer = {canvas, doc: host.currentId(), client};
          else if (session.pointer) session.pointer = null;
          else return;
          session.waypoints.reset(session.pointer?.client);
          sendCursor(undefined, true);
        }, 0);
      };
      for (const event of ["pointermove", "pointerout", "pointerdown", "pointerup", "pointercancel"]) {
        document.addEventListener(event, move, {passive: true, capture: true});
        session.offs.push(() => document.removeEventListener(event, move, true));
      }
    }
    // The keyboard crosshair (arrow keys, Jump to): the editor's pointer moved in a frame without mouse input.
    function keyboardPointer(session) {
      const world = host.pointer?.(), moved = world && world !== session.lastWorld && !session.mouseMoved;
      session.lastWorld = world; session.mouseMoved = false;
      if (!moved || !session.lastWorldSeen) { session.lastWorldSeen = true; return; }
      clearTimeout(session.edgeTimer);
      const canvas = host.canvas(), rect = canvas.getBoundingClientRect();
      const [x, y] = host.view().worldToScreen(world), client = [x + rect.left, y + rect.top];
      session.pointer = {canvas, doc: host.currentId(), client, world};
      session.waypoints.move(client);
    }
    // The project and the session's replica hold the same now.
    function rememberCursor(session) {
      if (session.editProject !== host.project()) return;
      session.editCursor = G.WaffleJournal?.itemEdits?.(session.editProject, null, true)?.cursor;
      session.shared = G.WaffleUndoStore?.savedMark?.(session.editProject);
      session.authoredRev = authoredRevision();
    }
    // A session shares one draft. The project can go on to another one in place (a revision command, a proposal, a
    // draft another window opened or released), so the project object does not tell: draft is the state it started on.
    const R = G.WaffleRevisionRecord;
    function shareDraft(session) { session.draft = R.draftState(session.editProject); rememberCursor(session); }
    // End the session and keep the window's copy unsaved when it holds shared state.
    function endSessionKeepCopy(session, noticeText, toastText = noticeText, {immediate = true, moved = false, markUnsaved = !!session.r && session.editProject === host.project()} = {}) {
      leave(immediate, moved);
      if (markUnsaved) host.markUnsaved();
      if (noticeText) setSessionNotice({key: "ended:" + Date.now(), text: noticeText});
      notify(toastText, "warning");
    }
    // The session is over for this window, and with its host for everyone. Nothing of the other draft is sent or taken.
    function leaveDraft(session) {
      const joined = session.mode === "join", text = "The live session ended here: it shares one board revision, and the project went on to another. " +
        (joined ? "This window keeps your copy, unsaved: File › Save as… keeps it." : "The others keep an unsaved copy.");
      endSessionKeepCopy(session, text, text, {immediate: false, moved: true, markUnsaved: joined});
    }
    const namesDraft = (session, revision) => R.sameState(session.draft, R.draftState({id: session.editProject.id, revision}));
    function onDraft(session) {
      const now = R.draftState(session.editProject);
      if (R.sameState(session.draft, now) && session.draft.follow === now.follow) return true;
      leaveDraft(session); return false;
    }
    // Whether the Undo journal holds something the session does not have. Asked besides the events (commitTimer): a
    // document read from the folder is in the project before any event tells of it.
    const unsent = session => G.WaffleJournal?.itemEdits?.(session.editProject)?.cursor !== session.editCursor;
    // Publishes what the project holds and the session does not have yet. False when the session is over.
    function settle() {
      const session = S;
      if (!session?.r || !onDraft(session)) return false;
      if (commitTimer || unsent(session)) commitNow();
      return S === session;
    }
    // How a peer's change reaches the project. What the project holds goes to the session first: a patch puts back
    // whatever the session has not seen. change(r) returns {touched, applied}; true when the project changed.
    function takeIn(change, observe) {
      if (!settle()) return false;
      const session = S, {touched, applied, lost} = change(session.r);
      const changed = !!applied && !!patchHost(session, touched, observe?.(touched), session.editProject, true);
      if (changed && lost?.length) tellLost(session, lost);
      return changed;
    }
    // Two people changed the same property of a document at once, such as a board's layer stack or outline, and the other
    // value was kept: says once what is not in it. Poured copper is worked out again and is no one's edit.
    async function tellLost(session, lost) {
      const docs = new Map();
      for (const {o, k, before, after, by} of lost) {
        const doc = session.editProject.documents.find(d => d.id === o);
        if (!doc || ["pcbDrawing", "sourcePourSignature"].includes(k)) continue;
        if (!docs.has(o)) docs.set(o, {name: doc.name, by, edits: []});
        docs.get(o).edits.push({gone: doc[k] == null, sides: [before, after, doc[k]].map(v => ({...doc, items: [], pcbDrawing: undefined, [k]: v === undefined ? v : G.Waffle.clone(v)}))});
      }
      if (!docs.size) return;
      const D = G.WaffleDiff || await G.WaffleLazy.need("WaffleDiff");
      if (S !== session) return;
      const changes = (a, b) => D.compare({documents: [a], library: []}, {documents: [b], library: []}, {validate: false, ignorePourFill: true}).changes;
      const target = c => c.target.type + ":" + (c.target.field || c.target.id);
      for (const {name, by, edits} of docs.values()) {
        const texts = new Set();
        for (const {gone, sides: [before, after, now]} of edits) {
          const missing = new Set(gone ? [] : changes(now, after).map(target));
          for (const c of changes(before, after)) if (gone || missing.has(target(c))) texts.add(Waffle.units.told(c, "text", host?.units?.()));
        }
        const all = [...texts], who = S.peers.get(by)?.name || "Someone else";
        if (all.length) notify(who + " changed " + name + " at the same time, and " + (S.peers.has(by) ? "their" : "that") + " version was kept. Not in it: " + all.slice(0, 3).join("; ") +
          (all.length > 3 ? "; and " + (all.length - 3) + " more" : "") + ". Make your change again if you still need it.", "warning", 15000);
      }
    }
    function settleBoardFollowers(project, scopes) {
      const B = G.WaffleBoardEdit;
      if (!B?.settle) return {hints: [], full: false};
      const defs = host.defs?.() || new Map((project.library || []).map(d => [d.id, d]));
      const wide = !scopes || scopes.some(s => s?.library);
      const docs = wide
        ? (project.documents || []).filter(d => d.kind === "pcb")
        : [...new Set(scopes.map(s => typeof s?.doc === "string" ? project.documents.find(d => d.id === s.doc) : s?.doc).filter(d => d?.kind === "pcb"))];
      const hints = [];
      let full = false;
      for (const doc of docs) {
        try {
          const r = B.settle(doc, project, defs, {touched: scopes});
          const moved = [...(r.followed || [])];
          if (moved.length) hints.push({doc, items: moved});
          if (r.meanders || r.teardrops?.length || r.library?.length || r.mirrors?.length) full = true;
        } catch (e) {
          G.console?.error?.(e);
          host?.info?.(e?.message || String(e));
          G.Waffle?.pruneOrphanMeanders?.(doc);
          full = true;
        }
      }
      return {hints, full};
    }
    // Patch the editor's project; a shared edit can remove the document on screen.
    function patchHost(session, touched, observers, project = session.editProject, fromPeer = false, options = null) {
      const plan = session.r.preparePatch(project, touched, observers);
      if (!namesDraft(session, plan.revision)) { leaveDraft(session); return false; }
      if (plan.scopes?.length === 0) return false;
      // File > Open can dispatch replace after switching the active project.
      // Finish a pending edit in the old session without touching the new editor.
      if (project !== host.project()) { plan.apply(); return plan; }
      if (fromPeer || options?.settleFollowers || options?.sealUndo) session.receivedRemote = true;
      const timing = fromPeer ? globalThis.WaffleDiagnostics?.performance?.begin("collaboration", "sync") : null;
      const hadUncompared = !!G.WaffleJournal?.uncompared?.();
      const canExact = !!plan.scopes;
      let outcome = "failed", followed, settled = {hints: [], full: false};
      session.applying = true;
      try {
        // Autosaved, but not marked unsaved: the session starter and a saved folder call markUnsaved.
        const apply = () => followed = host.derive(() => {
          plan.apply();
          const docs = host.project().documents;
          if (!host.docById(host.currentId()) && docs.length) host.selectDocument(docs[0].id);
        }, {touched: plan.scopes, persistDerived: true, exact: canExact});
        if (fromPeer && G.WaffleLabs?.butterEnabled("visualHistory") && G.WaffleJournal?.peerPatch) G.WaffleJournal.peerPatch(project, apply); else apply();
        // Run board followers after plan.apply() has been recorded so WaffleBoardEdit.settle()'s
        // scoped journal declarations never collide with unrecorded library/document mutations.
        if (options?.settleFollowers) {
          G.WaffleJournal?.settleLater?.();
          settled = settleBoardFollowers(project, plan.scopes);
          if (settled.hints.length || settled.full) {
            const more = host.derive(() => {}, {touched: settled.full ? undefined : settled.hints, persistDerived: true, exact: !settled.full});
            if (more?.length) followed = [...(followed || []), ...more];
          }
        }
        // What followed the patch here is shared as well, after the edits the patch belongs to.
        const extra = [...(followed || []), ...settled.hints];
        let b = null;
        if (extra.length || settled.full) {
          try { b = session.r.commit(project, {followed: extra, ...(settled.full && {full: true})}); }
          catch (e) { notify("Follower update could not be shared. " + e.message, "warning"); }
        }
        if (b) { clearSnapCache(session); queueMicrotask(() => publish(session, b, b.related)); }
        const touchedDocs = (plan.scopes || []).map(s => typeof s?.doc === "string" ? project.documents.find(d => d.id === s.doc) : s?.doc).filter(Boolean);
        if (touchedDocs.length) {
          session.liveEditedDocs ||= new Set();
          for (const d of touchedDocs) if (d?.id) session.liveEditedDocs.add(d.id);
          coordinateFolderLocks(session);
        }
        const drift = fromPeer && touchedDocs.length ? G.WaffleSchChannels?.driftNotes?.(project, null, touchedDocs) || [] : [];
        if (drift.length) notify(drift.join(" "), "warning", 12000);
        if (fromPeer || options?.sealUndo) host.sealHistory?.(hadUncompared || !canExact || settled.full ? undefined : {synced: true});
        rememberCursor(session);
        outcome = "completed";
      } finally {
        session.applying = false;
        timing?.end(outcome);
      }
      return plan;
    }
    // Undo and Redo buttons follow personal history during a session (editor.js syncTools asks too).
    function syncHistoryButtons() {
      if (host?.syncTools) { host.syncTools(); return; }
      const steps = host?.undoSteps?.(), available = historyAvailability() || {undo: !!steps?.history.length, redo: !!steps?.future.length};
      for (const button of document.querySelectorAll('[data-action="undo"], [data-action="redo"]')) button.disabled = !available[button.dataset.action];
    }
    // Every HEARTBEAT, on the transport's beat: presence to the others (the host's carries what it
    // holds of everyone's edits), a join that waits, the bounded log. It repaints only when someone's
    // presence changed (a peer gone quiet past PRESENT).
    function heartbeat(session) {
      if (S !== session) return;
      sendCursor(undefined, false, false, false, true);
      refreshJoin();
      keepLog(session);
      // (Arrivals and departures repaint when they happen; the first heartbeat only takes note.)
      const here = presentPeers().map(p => p.id).join(), seen = session.here;
      session.here = here;
      if (seen !== undefined && here !== seen) { session.cursors?.request(); soon(); renderStrip(); }
    }
    // What the host holds of this window's edits (its hello and heartbeat): the log keeps the rest.
    function noteAck(session, n) {
      if (!session.r || !Number.isSafeInteger(n) || n <= session.acked) return;
      const seq = session.r.ownSeq();
      session.acked = Math.min(n, seq);
      if (session.acked >= seq) {
        session.ackedClock = Math.max(session.ackedClock || 0, session.r.ownClock?.() || session.r.stats?.().clock || 0);
      } else {
        const ops = session.r.since?.({[session.me]: session.acked - 1}, session.me);
        const atAck = Array.isArray(ops) ? ops.find(op => op.n === session.acked) : null;
        if (atAck?.ts?.c > (session.ackedClock || 0)) session.ackedClock = atAck.ts.c;
      }
    }
    // The bounded log never drops this window's own edits before the host has them. An older host
    // never confirms (its hello has no `acks`): while it is here, the log is trimmed as before.
    // Away from the host, past UNSENT edits, this copy can no longer catch the session up.
    function keepLog(session) {
      const r = session.r;
      if (!r) return;
      if (isHost(session.me) || !session.host || session.diverged) { r.trim(); return; }
      const reachable = session.connection === "open" && presentPeers().some(p => p.id === session.host);
      if (reachable && !session.hostAcks) { r.trim(); return; }
      if (!reachable) {
        const unsent = r.unsent(session.acked);
        if (unsent.ops > UNSENT || unsent.bytes > UNSENT_BYTES) { diverge(session, unsent.ops); r.trim(); return; }
      }
      r.trim(session.acked);
    }
    // Too many edits away from the host to catch it up: say so, keep them in this window only (it
    // still receives everyone else's), and offer Save As. Taking the host's copy is the person's
    // choice: the hello then says base "other" and the host replaces this copy (resetFrom).
    function diverge(session, n) {
      session.diverged = true;
      const take = () => { if (S !== session || session.base === "other") return; session.base = "other"; hello(); setSessionNotice({...sessionNotice, actions: []}); };
      setSessionNotice({key: "diverged:" + session.started, actions: [["Use the host's copy", take, false, "Replace this window's copy with the session's when the host is reachable; your changes that did not reach it are discarded"]],
        text: "You made more changes away from the session than this window can keep for it (" + n.toLocaleString() + "). They stay in this copy only and no longer reach the others. File › Save as… keeps them."});
      notify("Your offline changes no longer fit the session. File › Save as… keeps them.", "warning");
    }
    // moved: the project is on another draft now (leaveDraft).
    function leave(immediate = false, moved = false) {
      if (!S) return;
      const session = S;
      if (!immediate && !moved && S.editProject === host.project() && (commitTimer || S.dragMessages) && host.drag?.()?.before) host.setTool("select");
      if (S !== session) return;
      if (!immediate && !moved) audit();
      if (S !== session) return;
      // A copy that no longer fits the session (diverge) continues from what the host holds of it.
      if (session.r && session.me) {
        const key = ownKey(session.t?.room, session.me);
        const seqFloor = (session.diverged ? session.acked : session.r.ownSeq?.()) || 0;
        const clockFloor = (session.diverged ? session.ackedClock : (session.r.ownClock?.() || session.r.stats?.().clock)) || 0;
        ownSeqs.set(key, Math.max(ownSeqs.get(key) || 0, seqFloor));
        ownClocks.set(key, Math.max(ownClocks.get(key) || 0, clockFloor));
      }
      session.restoreCheck?.reject(Error("The session ended before restoring."));
      releaseRestoreHold(session);
      S = null;
      if (session.receivedRemote && session.editProject === host.project()) host.sealHistory?.();
      L()?.coordinateLive?.(null)?.catch?.(e => host?.info?.(e.message));
      session.groupChannel?.ended();
      G.WaffleHistoryPanel?.sessionChanged();
      emitSessionChange();
      session.refreshDialog?.();
      clearTimeout(commitTimer); commitTimer = 0; clearTimeout(auditTimer); auditTimer = 0;
      clearSnapCache(session);
      clearTimeout(session.edgeTimer); clearTimeout(session.cameraTimer);
      clearTimeout(session.floodTimer); clearTimeout(session.lockExpireTimer);
      session.waypoints?.reset();
      for (const f of session.offs) try { f(); } catch { /* gone */ }
      session.cursors?.stop();
      session.objectMotion?.stop();
      for (const t of session.timers) clearInterval(t);
      clearInterval(session.lockBeat);
      // Connections this window carries (pairing codes, its hub, the listener on this network) end
      // only after its last edits (the audit above) and its bye are on their way.
      let carried = true;
      const unhost = () => {
        if (!carried) return;
        carried = false;
        for (const p of session.pairings || []) p.close();
        session.pairing?.close(); session.hub?.close();
        if (session.lan) G.WaffleHost?.lanStop?.()?.catch?.(() => {}); // silent: best-effort-cleanup (nothing listens once the session ends)
      };
      const t = session.t;
      if (!immediate && t?.state === "open") {
        const stop = setTimeout(() => { t.close(); unhost(); }, 250);
        // A host whose window is the relay (on this network, or pairing codes), or whose draft is no longer the
        // session's, takes the session with it.
        t.send("bye", session.host === session.me && (session.lan || session.hub || moved) ? {ended: true} : {}).finally(() => { clearTimeout(stop); t.close(); unhost(); });
      }
      else { t?.close(); unhost(); }
      renderStrip(); soon(); host?.redraw?.();
    }
    function onState(state, d) {
      if (!S) return;
      // Join rounds keep growing across sessions in this window (a rejoin keeps its peer id).
      if (state === "open" && !S.r) S.waitFrom = Date.now();
      if (state === "open") { S.joinRound = Math.max((S.joinRound || 0) + 1, (joinRounds = Math.max(joinRounds + 1, Math.floor(Date.now() / 1000) % 1e9))); S.snapshotFrom = null; }
      if (["connecting", "open", "offline", "ended", "error"].includes(state)) S.connection = state;
      if (state === "offline" || state === "ended" || state === "error") {
        S.restoreCheck?.reject(Error("The connection changed. Reconnect and review the version again.")); releaseRestoreHold(S);
        clearTimeout(S.floodTimer); S.floodTimer = 0; clearTimeout(S.lockExpireTimer); S.lockExpireTimer = 0;
        S.incomingVersions?.clear(); S.groupChannel?.offline();
        S.peers.clear(); S.claims.clear(); S.followed = null; S.cursors?.request();
      }
      if (state === "open" || state === "resync") S.groupChannel?.opened();
      if (state === "open") { S.error = null; S.errorShown = null; if (d?.rtc === false) S.rtc = false; status(connectedStatus()); hello(); }
      else if (state === "path" || state === "peers") status(S.connection === "open" ? connectedStatus() : S.status);
      else if (state === "rtc") { S.rtc = d; status(connectedStatus()); }
      else if (state === "left") { const p = S.peers.get(d?.peer); if (p) dropPeer(p, d.peer); }
      else if (state === "resync") hello();
      else if (state === "incompatible") versionNotice(null, d?.protocol > d?.ours);
      else if (state === "peerDenied") notify(d?.reason || "Blocked a peer by the network and access policy.", "warning");
      else if (state === "ended") status(S.r ? "The host ended the session. You can save your copy." : "The host ended the session before the shared project arrived.");
      // When the host's own window is the relay, "the relay" is the host's computer.
      else if (state === "offline") status(!S.r ? "Connection lost while waiting for the shared project. Reconnecting…"
        : S.hostRelays ? "Can't reach the host's computer — your edits are kept here and sync if the session comes back. File › Save as… keeps a copy."
        : "Offline — edits are kept and sync when the relay is back");
      else if (state === "connecting") status("Connecting…");
      else if (state === "error") {
        const msg = String(d || "Connection error");
        S.error = msg;
        status("Relay: " + msg);
        if (S.errorShown !== msg) { S.errorShown = msg; notify("Collaboration error: " + msg, "error", 8000); }
      }
      else if (state === "flood") {
        const p = S.peers.get(d?.peer); if (p) p.muted = Date.now() + 30000;
        if (!S.floodTimer) {
          const session = S;
          S.floodTimer = setTimeout(() => {
            if (S !== session) return;
            session.floodTimer = 0;
            if (session.connection !== "open") return;
            if (!session.r) { session.snapshotFrom = null; session.joinRound++; refreshJoin(); }
            hello(isHost(session.me) ? undefined : session.host || undefined);
          }, 31000);
        }
      }
    }
    // Someone uses a transport protocol or major file format this build cannot share a session with.
    // Only the verified host's own hello (signed, decrypted) ends a join (security review N1): a
    // protocol number read before decryption, or another participant's claim, is a notice only.
    function versionNotice(p, theyAreNewer) {
      if (!S) return;
      if (p && isHost(p.id) && theyAreNewer && S.mode === "join") {
        const joining = !S.r; leave(); notify("Update to join: this session's host uses a newer Waffle." + (joining ? " Your project is unchanged." : ""), "warning"); return;
      }
      if (S.incompatibleShown) return;
      S.incompatibleShown = true;
      const who = p ? p.name : "Someone";
      notify(theyAreNewer ? who + " uses a newer Waffle that this one cannot work with. Update Waffle to edit with them." : who + " uses an older Waffle that cannot join; they need to update.", "warning");
    }
    // sharedRestore: "host" for the host; "guest" only for a guest that knows (and so can verify) its host.
    // acks: this build's host confirms everyone's edits (vv here, ack on its heartbeat); hub: the
    // host's own window is the relay, so the session ends when the host leaves.
    const hello = to => S?.t?.send("hello", {...(to && {to}), name: (pref(PREF_NAME, "") || "Someone").slice(0, 64), has: !!S.r, vv: S.r?.vv() || {}, waypoints: true, personalUndo: 2, reviewRecords: 1, pagedVersions: 1,
      sharedRestore: isHost(S.me) ? "host" : S.host ? "guest" : null, joinRound: S.joinRound, base: S.r ? S.base || null : null,
      ...(isHost(S.me) && {acks: 1, ...((S.lan || S.hub) && {hub: 1})}),
      app: appVersion(), format: FORMAT(), protocol: S.t?.protocol ?? G.WaffleCollabTransport?.constants.PROTOCOL});
    const roundOf = body => Number.isSafeInteger(body.joinRound) && body.joinRound > 0 ? body.joinRound : 0;
    const stateKey = s => { const st = s.r.stats(); return st.clock + ":" + st.applied + ":" + (s.mergeGen || 0); };
    function clearSnapCache(session = S) {
      if (!session) return;
      clearTimeout(session.snapCacheTimer);
      session.snapCacheTimer = 0;
      session.snapCache = null;
    }
    function sendSnapshot(to, joinRound, reset = false) {
      const session = S, t = session.t, key = stateKey(session);
      const target = session.peers.get(to);
      if (t?.rawFraming && G.WaffleDeflateRaw) {
        let entry = session.snapCache?.r === session.r && session.snapCache.key === key && session.snapCache.ready ? session.snapCache : null;
        if (!entry) {
          const snap = session.r.snapshot();
          const reviewRecords = !!snap.reviewRecords;
          if (reviewRecords && !target?.reviewRecords) {
            t.send("snapshot", {to, joinRound, error: "Update Waffle to join this project with shared Review records. Your current project is unchanged."}); return;
          }
          const tailBytes = utf8.encode(JSON.stringify(snap) + "}");
          const rawLen = tailBytes.byteLength;
          entry = {r: session.r, key, reviewRecords, rawLen, ready: null};
          entry.ready = rawLen >= 1024
            ? G.WaffleDeflateRaw.compress(tailBytes).then(
                c => c.byteLength < rawLen - 8 ? {bytes: c, compressed: true} : {bytes: tailBytes, compressed: false},
                err => { if (session.snapCache === entry) clearSnapCache(session); throw err; }
              )
            : Promise.resolve({bytes: tailBytes, compressed: false});
          entry.ready.catch(() => { /* silent: optional-cache */ });
          session.snapCache = entry;
        }
        clearTimeout(session.snapCacheTimer);
        session.snapCacheTimer = setTimeout(() => { if (S === session) clearSnapCache(session); }, 5000);
        if (entry.reviewRecords && !target?.reviewRecords) {
          t.send("snapshot", {to, joinRound, error: "Update Waffle to join this project with shared Review records. Your current project is unchanged."}); return;
        }
        const snapHeader = {to, joinRound, ...(reset && {reset: true}), ...(isHost(session.me) && session.restoreBoundary)};
        const fallback = () => {
          if (S !== session || session.t !== t || session.connection !== "open" || !session.r) return;
          const peerInfo = session.peers.get(to);
          const snap = session.r.snapshot();
          if (snap.reviewRecords && !peerInfo?.reviewRecords) {
            t.send("snapshot", {to, joinRound, error: "Update Waffle to join this project with shared Review records. Your current project is unchanged."}); return;
          }
          const body = {to, joinRound, ...(reset && {reset: true}), ...(isHost(session.me) && session.restoreBoundary), snap};
          sendVersion("snapshot", body, !!(peerInfo?.pagedVersions || peerInfo?.sharedRestore));
        };
        entry.ready.then(packed => {
          if (S !== session || session.t !== t || session.connection !== "open" || !session.r) return;
          if (session.r !== entry.r || stateKey(session) !== entry.key) { sendSnapshot(to, joinRound, reset); return; }
          const prefix = utf8.encode(JSON.stringify(snapHeader).slice(0, -1) + ',"snap":');
          const maxTransfer = t.maxTransfer || G.WaffleCollabTransport?.constants?.MAX_BIN_TRANSFER_BYTES || VERSION_LIMIT;
          const maxBody = t.maxBody || VERSION_LIMIT;
          try {
            if (packed.compressed && prefix.byteLength <= 0xffff &&
                5 + prefix.byteLength + packed.bytes.byteLength <= maxTransfer &&
                prefix.byteLength + entry.rawLen <= maxBody) {
              const len = prefix.byteLength;
              const out = new Uint8Array(5 + len + packed.bytes.byteLength);
              out[0] = 0x00; out[1] = len & 0xff; out[2] = len >> 8; out[3] = (~len) & 0xff; out[4] = ((~len) >> 8) & 0xff;
              out.set(prefix, 5);
              out.set(packed.bytes, 5 + len);
              t.send("snapshot", null, {to, encoded: out, precompressed: true});
              return;
            }
            if (!packed.compressed && prefix.byteLength + entry.rawLen <= maxTransfer && prefix.byteLength + entry.rawLen <= maxBody) {
              const out = new Uint8Array(prefix.byteLength + packed.bytes.byteLength);
              out.set(prefix, 0);
              out.set(packed.bytes, prefix.byteLength);
              t.send("snapshot", null, {to, encoded: out, compress: false});
              return;
            }
          } catch { /* silent: optional-cache */ fallback(); return; }
          fallback();
        }, fallback);
        return;
      }
      const snap = session.snapCache?.r === session.r && session.snapCache.key === key && session.snapCache.snap
        ? session.snapCache.snap
        : (session.snapCache = {r: session.r, key, snap: session.r.snapshot()}).snap;
      clearTimeout(session.snapCacheTimer);
      session.snapCacheTimer = setTimeout(() => { if (S === session) clearSnapCache(session); }, 5000);
      if (snap.reviewRecords && !target?.reviewRecords) {
        t.send("snapshot", {to, joinRound, error: "Update Waffle to join this project with shared Review records. Your current project is unchanged."}); return;
      }
      sendVersion("snapshot", {to, joinRound, ...(reset && {reset: true}), ...(isHost(session.me) && session.restoreBoundary), snap}, !!(target?.pagedVersions || target?.sharedRestore));
    }
    function answerJoin(p, round) {
      if (!S.r) return;
      if (round && round <= (p.answeredRound || 0)) return;
      // Legacy editors send both hello and want. Retry a still-unacknowledged request
      // after the relay's rate window, e.g. if their connection broke during the snapshot.
      if (!round) {
        const otherResponder = presentPeers().some(other => other !== p && other.hasProject && (!other.joinRound || other.id < S.me));
        if (otherResponder || p.legacyRetryAfter > Date.now()) { p.legacyRetry = true; return; }
      }
      sendSnapshot(p.id, round);
      if (round) p.answeredRound = round;
      else { p.legacyRetryAfter = Date.now() + 10000; p.legacyRetry = false; }
    }
    function refreshJoin() {
      if (S.connection !== "open") return;
      let expired = false;
      for (const [from, version] of S.incomingVersions || []) if (Date.now() - version.last > 30000) {
        S.incomingVersions.delete(from); expired = true;
      }
      if (expired) { if (!S.r) { S.snapshotFrom = null; S.joinRound++; } hello(); }
      const present = presentPeers();
      if (S.r) {
        for (const p of present) if (p.legacyRetry && !(p.legacyRetryAfter > Date.now())) answerJoin(p, 0);
        return;
      }
      if (present.some(p => p.id === S.snapshotFrom && p.hasProject !== false)) return;
      // The starting project comes from the host named in the invitation. Without that host for
      // HOST_WAIT, another participant's copy is used, with a warning; the host checks it on arrival.
      let source = present.find(p => p.hasProject && isHost(p.id));
      if (!source && (!S.host || Date.now() - (S.waitFrom || Date.now()) > HOST_WAIT)) {
        source = present.find(p => p.hasProject);
        if (source && S.host && !S.warnedSource) { S.warnedSource = true; notify("The host isn't here. Joining with " + source.name + "'s copy; the host checks it when they return.", "warning"); }
      }
      S.snapshotFrom = source?.id;
      if (source) S.t.send("want", {to: source.id, joinRound: S.joinRound});
    }
    function peer(id) { let p = S.peers.get(id); if (!p) { p = {id, name: "Someone", seen: Date.now(), colour: colourIndex(id)}; S.peers.set(id, p); } p.seen = Date.now(); return p; }
    // The editor flushes before picking a move or resize target. The following gesture
    // mutates the project until Drop or Escape settles its Undo mark.
    // Apply signed design messages in arrival order after that mark, including when the
    // user cancels. Presence, acknowledgements and restore readiness remain live.
    function boundedJsonSize(val, limit) {
      let size = 0;
      const stack = [val];
      while (stack.length) {
        const v = stack.pop();
        if (v == null) size += 4;
        else if (typeof v === "string") size += v.length + 2;
        else if (typeof v === "number") size += Number.isFinite(v) ? String(v).length : 4;
        else if (typeof v === "boolean") size += v ? 4 : 5;
        else if (Array.isArray(v)) {
          size += 2 + (v.length > 1 ? v.length - 1 : 0);
          if (size + v.length > limit) return size + v.length;
          for (let i = 0; i < v.length; i++) stack.push(v[i]);
        } else if (typeof v === "object") {
          size += 2;
          let first = true;
          for (const k in v) {
            if (!Object.hasOwn(v, k) || v[k] === undefined) continue;
            size += k.length + (first ? 3 : 4);
            first = false;
            if (size > limit) return size;
            stack.push(v[k]);
          }
        }
        if (size > limit) return size;
      }
      return size;
    }
    function waitForDrag(kind, body, sender) {
      if (!S.r || (kind !== "ops" && kind !== "snapshot") || !host.drag?.()?.before) return false;
      const waiting = S.dragMessages ||= {messages: [], size: 0};
      const budget = G.WaffleCollabTransport.constants.MAX_BODY - waiting.size;
      const size = waiting.messages.length >= 128 ? budget + 1 : boundedJsonSize(body, budget);
      if (waiting.messages.length >= 128 || size > budget) {
        const session = S;
        host.setTool("select"); // Cancels the preview and drains the existing queue via move-end.
        if (S !== session) return true;
        notify("The current drag was cancelled to apply the incoming shared changes.", "warning");
        return false;
      }
      waiting.messages.push([kind, body, sender]); waiting.size += size;
      return true;
    }
    function finishDrag() {
      const session = S;
      if (!session) return;
      const waiting = session.dragMessages;
      session.dragMessages = null;
      if (waiting) {
        settle(); // The completed local gesture precedes the incoming patches.
        for (const message of waiting.messages) {
          if (S !== session) break;
          handleMessage(...message);
        }
      }
      if (S === session && session.claims.size) sendCursor();
    }
    function onMessage(kind, body, from) {
      if (!S || !body || typeof body !== "object") return;
      if (body.to && body.to !== S.me) return;
      if (kind === "group-library") {
        if (!S.groupChannel) return;  // Group libraries are opt-in on both sides.
        S.groupChannel.receive(body, from);
        return;
      }
      if ((kind === "snapshot" || kind === "ops") && body.page !== undefined) {
        body = receiveVersion(kind, body, from);
        if (!body) return;
      }
      const p = peer(from);
      if (!waitForDrag(kind, body, p)) handleMessage(kind, body, p);
    }
    function handleMessage(kind, body, p) {
      const from = p.id;
      if (kind === "hello") {
        p.name = clean(body.name) || "Someone";
        p.waypoints = body.waypoints === true;
        p.personalUndo = body.personalUndo === 2;
        p.reviewRecords = body.reviewRecords === 1;
        p.sharedRestore = ["host", "guest"].includes(body.sharedRestore) ? body.sharedRestore : null;
        p.pagedVersions = body.pagedVersions === 1 || !!p.sharedRestore;
        p.app = clean(body.app, 32); p.format = clean(body.format, 8);
        if (p.format && major(p.format) !== major(FORMAT())) { versionNotice(p, major(p.format) > major(FORMAT())); if (!S) return; }
        else if (minor(p.format) > minor(FORMAT()) && !p.newerNoted) {
          p.newerNoted = true;
          notify((clean(body.name) || "Someone") + " uses a newer Waffle. Objects only it understands are kept unchanged here (this window doesn't show them).");
        }
        const round = roundOf(body), reconnected = p.joinRound !== undefined && p.joinRound !== round;
        p.joinRound = round; p.hasProject = body.has === true;
        if (p.hasProject) { p.legacyRetry = false; p.legacyRetryAfter = 0; }
        // Only the verified host's word counts for what it holds and for its window being the relay.
        if (isHost(from) && !isHost(S.me)) {
          S.hostRelays = body.hub === 1;
          if (body.acks === 1) S.hostAcks = true;
          if (body.vv && typeof body.vv === "object") noteAck(S, Number(body.vv[S.me]));
        }
        // A copy that did not come from the host, or claims more edits by the host than it made,
        // may be forged: replace it with the host's (once per join round).
        if (isHost(S.me) && S.r && p.hasProject && (body.base === "other" || body.vv && Number(body.vv[S.me]) > (S.r.vv()[S.me] || 0))) {
          if (p.resetRound !== round || !round) { p.resetRound = round; sendSnapshot(p.id,round,true); }
        } else if (S.r && p.hasProject && body.vv && typeof body.vv === "object") {
          // Others send only their own edits, which a copy someone else made may hide behind a
          // floor the receiver lacks: ask for those alone. A copy that no longer fits the session
          // (diverge) sends nothing; the host replaces it.
          const ops = isHost(S.me) ? S.r.since(body.vv) : S.diverged ? [] : S.r.since({[S.me]: Number(body.vv[S.me]) || 0}, S.me);
          if (!p.personalUndo && (ops === null || ops.some(op => op.t === "undo"))) {
            if (!p.rejoinNotice && S.mode === "start") {
              p.rejoinNotice = true;
              notify(p.name + " needs to leave and rejoin to sync their older editor. They can save a copy first.", "warning");
            }
          } else if (ops === null) {
            if (isHost(S.me)) {
              const key = stateKey(S);
              if (!round || p.catchUpRound !== round || p.catchUpKey !== key) {
                p.catchUpRound = round; p.catchUpKey = key;
                sendSnapshot(p.id, round);
              }
            }
          } else {
            // The host relays everyone's missing edits. Others send only their own: a receiver
            // accepts other people's edits only from the host it verified.
            const mine = isHost(S.me) ? ops : ops.filter(op => op.ts.r === S.me);
            if (mine.length) {
              const key = stateKey(S), vvSig = JSON.stringify(body.vv), now = Date.now();
              if (!(round && p.catchUpOps?.round === round && p.catchUpOps.key === key && p.catchUpOps.vv === vvSig && now - p.catchUpOps.at < 5000)) {
                p.catchUpOps = {round, key, vv: vvSig, at: now};
                const parts = operationBatches({from: S.me, ops: mine});
                if (isHost(S.me) && p.pagedVersions && S.restoreBoundary) sendVersion("ops", {to: p.id, joinRound: round, batches: parts, ...S.restoreBoundary});
                else for (const part of parts) S.t.send("ops", {...part, to: p.id, catchUp: true});
              }
            }
          }
        } else if (S.r && !p.hasProject && !round) answerJoin(p, 0);
        if (!S.r && p.hasProject) {
          if (reconnected && S.snapshotFrom === p.id) S.snapshotFrom = null;
          refreshJoin();
        }
        if (!p.greeted || reconnected) {
          if (S.r || !p.hasProject) hello(from);
          sendCursor(undefined, false, false, false, false, from);
          if (!p.greeted) notify(p.name + " joined the live session");
          p.greeted = true;
          S.refreshDialog?.();
        }
        soon(); renderStrip(); S.cursors.request();
      } else if (kind === "want") {
        if (!body.to || body.to === S.me) answerJoin(p, roundOf(body));
      } else if (kind === "snapshot") {
        const round = roundOf(body);
        if (body.error && body.to === S.me && (!round || round === S.joinRound)) {
          if (!S.r) leave();
          notify(clean(body.error, 160), "warning"); return;
        }
        if (!S.r && (!body.to || body.to === S.me) && (!round || round === S.joinRound) && (from === S.snapshotFrom || isHost(from))) {
          S.snapshotFrom = from;
          adopt(body.snap, p, body);
        } else if (S.r && body.reset === true && body.to === S.me && isHost(from)) {
          resetFrom(body.snap, p, body);
        } else if (S.r && body.to === S.me && (!round || round === S.joinRound) && isHost(from)) {
          try {
            const changed = takeIn(r => {
              const merged = r.merge(body.snap);
              if (merged?.applied) { S.mergeGen = (S.mergeGen || 0) + 1; clearSnapCache(S); }
              rememberRestore(body, from);
              return merged;
            });
            if (changed && (S.mode === "start" || savedFolder())) host.markUnsaved();
          } catch (err) {
            G.console?.warn?.("Could not merge a collaboration snapshot", err.message);
            if (/older editor.*Review/.test(err.message)) notify(err.message, "warning");
            else if (S && !S.diverged) {
              const session = S;
              const take = () => { if (S !== session || session.base === "other") return; session.base = "other"; hello(from); setSessionNotice(null); };
              setSessionNotice({key: "merge-err:" + Date.now(), actions: [["Use the host's copy", take, false, "Replace this window's copy with the host's"]],
                text: "Could not sync the host's update (" + err.message + "). File › Save as… keeps your copy, or use the host's copy."});
            }
          }
        }
      } else if (kind === "ops") {
        if (S.r && (!roundOf(body) || roundOf(body) === S.joinRound)) applyRemote(body, from);
      }
      else if (kind === "restore") onRestoreMessage(body, p);
      else if (kind === "cursor") {
        const doc = clean(body.doc, 128);
        if (body.posOnly === true) {
          if (p.doc === doc) S.cursors.sample(p, doc, point(body.at), body.end === true, body.turn === true);
          p.record = null;
          return;
        }
        // The host's heartbeat says what it holds of everyone's edits: confirm ours and catch up if behind.
        if (isHost(from) && !isHost(S.me) && body.ack && typeof body.ack === "object") {
          S.hostAcks = true; noteAck(S, Number(body.ack[S.me]));
          if (S.r) {
            const mine = S.r.vv(), now = Date.now();
            const behind = Object.entries(body.ack).some(([actor, n]) => actor !== S.me && Number.isSafeInteger(n) && n > (Object.hasOwn(mine, actor) ? mine[actor] : 0));
            if (behind && !(S.resyncAt > now)) { S.resyncAt = now + HEARTBEAT; hello(from); }
          }
        }
        // A heartbeat that repeats the last record only refreshes the soft locks: nothing to draw.
        const record = JSON.stringify([doc, body.at, body.sel, body.lock, body.act, body.cam]);
        if (record === p.record && body.end !== true && body.turn !== true) { p.lockAt = Date.now(); if (p.lock?.length) scheduleLockExpiry(S); return; }
        p.record = record;
        const act = clean(body.act, 80), docChanged = p.doc !== doc, changed = docChanged || p.act !== act;
        S.cursors.sample(p, doc, point(body.at), body.end === true, body.turn === true);
        p.act = act;
        p.sel = Array.isArray(body.sel) ? body.sel.slice(0, 64).map(x => clean(x, 128)).filter(Boolean) : [];
        p.lock = Array.isArray(body.lock) ? body.lock.slice(0, 256).map(x => clean(x, 128)).filter(Boolean) : [];
        p.lockAt = Date.now();
        if (p.lock.length) scheduleLockExpiry(S);
        const c = body.cam; p.cam = c && finite(c.cx) && finite(c.cy) && finite(c.scale) && c.scale > 0 ? {cx: c.cx, cy: c.cy, scale: c.scale} : null;
        if (p.cam && typeof c.flipped === "boolean") p.cam.flipped = c.flipped;
        if (p.cam && finite(c.rotation)) p.cam.rotation = c.rotation;
        if (S.followed === from) follow(p);
        if (docChanged) coordinateFolderLocks(S);
        if (changed) { soon(); renderStrip(); }
      } else if (kind === "bye") {
        // The host took the session with it (leave): it has ended for everyone. Final, and said so.
        if (isHost(from) && body.ended === true && S.mode === "join") { hostEnded(p); return; }
        dropPeer(p, from);
      }
    }
    function hostEnded(p) {
      const kept = !!S.r;
      endSessionKeepCopy(S,
        kept ? p.name + " ended the session. This window keeps your copy, unsaved: File › Save as… keeps it." : "",
        p.name + " ended the session." + (kept ? " Your copy stays open; File › Save as… keeps it." : " Your project is unchanged."));
    }
    function dropPeer(p, from) {
      if (!S.peers.has(from)) return;
      S.restoreCheck?.reject(Error(p.name + " left the session. Review the version again."));
      if (S.restoreHold?.from === from) releaseRestoreHold(S);
      S.incomingVersions?.delete(from); S.groupChannel?.left(from);
      S.peers.delete(from); if (S.followed === from) S.followed = null; if (!S.r) refreshJoin();
      notify(p.name + " left the live session"); soon(); renderStrip(); S.cursors.request(); S.refreshDialog?.();
    }
    // The host found this replica's history inconsistent with its own (a forged starting copy):
    // take the host's state whole. Unsent local edits since then are lost; say so.
    function resetFrom(snap, p, body) {
      try {
        const session = S, forged = session.base !== "other";
        if (!onDraft(session)) return;
        const seqFloor = session.diverged ? session.acked : (session.r?.ownSeq?.() || 0);
        const clockFloor = session.diverged ? (session.ackedClock || 0) : (session.r?.ownClock?.() || session.r?.stats?.().clock || 0);
        const nextR = replicaFrom(snap, p.id, seqFloor, clockFloor);
        const nextProject = nextR.project();
        if (G.Waffle?.validate) G.Waffle.validate(JSON.parse(JSON.stringify(nextProject)));
        clearTimeout(commitTimer); commitTimer = 0;
        if (session.me) {
          const key = ownKey(session.t?.room, session.me);
          ownSeqs.set(key, Math.max(ownSeqs.get(key) || 0, seqFloor));
          ownClocks.set(key, Math.max(ownClocks.get(key) || 0, clockFloor));
        }
        session.r = nextR; session.base = "host"; clearSnapCache(session); session.mergeGen = (session.mergeGen || 0) + 1;
        session.acked = nextR.vv()[session.me] || 0;
        session.ackedClock = nextR.ownClock?.() || nextR.stats?.().clock || 0;
        if (session.diverged) { session.diverged = false; setSessionNotice(null); }
        rememberRestore(body || {}, p.id);
        const changed = !!patchHost(session, null, undefined, session.editProject, true, {sealUndo: true});
        if (S !== session) return;
        syncHistoryButtons();
        if (changed && (session.mode === "start" || savedFolder())) host.markUnsaved();
        coordinateFolderLocks(session);
        hello();
        notify(forged ? p.name + " (the host) replaced this window's copy of the shared project: it did not match the host's."
          : "Now using " + p.name + "'s copy (the host's). Your edits that reached the host are in it.", forged ? "warning" : undefined);
      } catch (e) { notify("Could not take the host's project: " + e.message, "error"); }
    }
    async function adopt(snap, p, message) {
      const session = S;
      if (session.receiving) return;
      session.receiving = true;
      try {
        const C = G.WaffleCollabCRDT, r = replicaFrom(snap, p.id);
        // A session at its author limit could not accept this window's edits: say so instead.
        if (Object.keys(r.vv()).length >= C.LIMITS.authors && !Object.hasOwn(r.vv(), S.me)) {
          leave(); notify("This session has reached its limit of " + C.LIMITS.authors + " editors. Ask the host to start a new session.", "warning"); return;
        }
        const project = r.project();
        await G.WaffleLazy.forProject(project);
        if (S !== session || session.r || session.connection !== "open") return;
        G.Waffle.validate(JSON.parse(JSON.stringify(project)));
        // Initial join consent predates the network wait. The current window may now contain a draft or a drag.
        const field = document.activeElement;
        const editingField = (field?.isContentEditable || field?.matches("input, textarea, select")) && !field.closest(".collab-dialog");
        if ((host.isDirty() && session.unsaved !== authoredRevision()) || authoredRevision() !== session.joinRevision || ["move", "resize"].includes(host.drag()?.kind) || !["select", "pan", "measure"].includes(host.tool()) ||
            editingField || document.querySelector("dialog[open]:not(.collab-dialog)")) {
          leave();
          notify("Kept your current project. Finish and save your work, then join the session again.", "warning");
          return;
        }
        session.applying = true;
        try {
          session.adopting = project;
          if (!await host.replaceProject(project, {force: true, copy: true, dirty: false, current: () => S === session})) {
            if (S === session) {
              leave(true);
              notify("Kept your current project. Finish and save your work, then join the session again.", "warning");
            }
            return;
          }
        } finally { session.applying = session.adopting = false; }
        if (S !== session) return;
        S.r = r; S.editProject = host.project(); shareDraft(S); S.base = isHost(p.id) ? "host" : "other";
        if (isHost(p.id)) {
          S.acked = r.vv()[S.me] || 0;
          S.ackedClock = r.ownClock?.() || r.stats?.().clock || 0;
        }
        rememberRestore(message, p.id);
        coordinateFolderLocks(S);
        G.WaffleHistoryPanel?.sessionChanged();
        emitSessionChange();
        if (S.connection === "open") status(connectedStatus());
        hello();
        notify("Joined " + p.name + "'s live session");
        setAsideNotice(session);
      } catch (e) { if (S === session) { leave(true); notify("Couldn't join: " + e.message, "error"); } }
      finally { session.receiving = false; }
    }
    // A live edit must be its sender's own. Edits by others (a catch-up, a shared version) are
    // accepted only from the verified host; from anyone else they are cut down to the sender's own.
    function applyRemote(b, from) {
      const changed = takeIn(r => {
        try {
          const res = receive(r, b, from);
          if (res?.applied) clearSnapCache(S);
          return res;
        } catch (e) { if (/older editor.*Review/.test(e.message)) notify(e.message,"warning"); else G.console?.warn?.(e.message); return {}; }
      }, observeMotion);
      // A host or someone saving a named copy needs Save to write incoming edits as well.
      if (changed && (S.mode === "start" || savedFolder())) host.markUnsaved();
    }
    function receive(r, b, from) {
      if (b.batches) {
        if (!Array.isArray(b.batches) || !b.batches.length || b.batches.length > 64) throw Error("Invalid shared version.");
        // A disconnected transfer never advances the vector. Validate every batch, then
        // apply them without yielding and patch the working project once.
        for (const batch of b.batches) {
          if (!Array.isArray(batch?.ops) || !batch.ops.length || batch.ops.length > G.WaffleCollabCRDT.LIMITS.ops ||
              operationBatches(batch, true).length !== 1) throw Error("Invalid shared version.");
        }
        const touched = new Set(), lost = [], trusted = isHost(from);
        for (const batch of b.batches) {
          const own = trusted ? batch : {from, ops: batch.ops.filter(op => op?.ts?.r === from)};
          if (!own.ops.length) continue;
          const got = r.receive(own, trusted ? {} : {author: from});
          for (const id of got.touched) touched.add(id);
          lost.push(...got.lost);
        }
        rememberRestore(b, from);
        return {touched, applied: touched.size, lost};
      }
      if (b.catchUp && isHost(from)) return r.receive(b);
      return r.receive(b.catchUp ? {from, ops: Array.isArray(b.ops) ? b.ops.filter(op => op?.ts?.r === from) : []} : b, {author: from});
    }
    // Shows an incoming edit of these objects as motion: per document, what a patch tells of each object it changes.
    function observeMotion(touched) {
      const observers = new Map(), motion = S.objectMotion, limits = G.WaffleCollabObjectMotion.limits;
      if (touched.size > limits.items) motion.clear();
      else if (!document.hidden && !G.WafflePower?.idle?.() && G.WaffleMotion?.level?.() !== "off") {
        const defs = host.defs();
        let oldDefs = defs;
        for (const pane of host.panes()) {
          const id = pane.docId, kind = host.docById(id)?.kind;
          if (observers.has(id) || !["schematic", "pcb"].includes(kind) || pane.covered || G.Waffle3D?.isOpen?.(pane.canvas.parentElement)) continue;
          observers.set(id, (before, after) => {
            // Large polygons are already redrawn by the model update. Keep their geometry out of the animation budget.
            if (before?.points?.length > limits.points || after?.points?.length > limits.points) {
              motion.cancel(id, (after || before).id);
              return;
            }
            try {
              // The library is patched after the documents. Detach an old symbol only
              // if this edit changes both the instance and its definition.
              if (before?.def && touched.has(before.def) && defs.has(before.def)) {
                if (oldDefs === defs) oldDefs = new Map(defs);
                if (oldDefs.get(before.def) === defs.get(before.def)) oldDefs.set(before.def, G.Waffle.clone(defs.get(before.def)));
              }
              motion.change(id, before && G.Waffle.clone(before), after && G.Waffle.clone(after), oldDefs);
            }
            catch (e) { G.console?.warn?.("Could not animate a shared object", e.message); }
          });
        }
      }
      return observers;
    }
    // An established drag keeps its objects. If two new claims cross in flight, every editor
    // uses the same peer-id order. Expire a lost claim after a missed five-second heartbeat.
    function softLocked() {
      const out = new Map();
      for (const p of peers()) if (p.lock?.length && Date.now() - p.lockAt < SOFT_LOCK_TTL) {
        for (const id of p.lock) {
          if (S.claims.has(id) && S.me < p.id) continue;
          if (!out.has(id) || p.id < out.get(id).id) out.set(id, p);
        }
      }
      return out;
    }
    // Selected proposal/script targets can be checked before their transaction.
    // null means an unknown footprint; the actual operations are checked again at flush.
    function lockHolder(ids) {
      if (!S?.r) return null;
      const locked = softLocked();
      if (!locked.size) return null;
      for (const id of ids ?? locked.keys()) if (locked.has(id)) return locked.get(id);
      return null;
    }
    // A silent test for what a field shows as read-only; guardObjects tells the user who holds the objects, and returns it.
    function objectsBlocked(ids) { return !!lockHolder(ids); }
    function lockedIds() { return S?.r ? [...softLocked().keys()] : []; }
    function guardObjects(ids, options) {
      const who = lockHolder(ids);
      if (!who) return "";
      const reason = who.name + " is " + (who.act || "editing") + " — wait for them to finish before applying this change";
      if (!options?.silent) notify(reason, "warning");
      return reason;
    }
    let commitTimer = 0;
    function onLocal(detail) {
      if (!S?.r || S.applying) return;
      if (detail?.source === "pours") {
        // Derived copper refills are never replicated; advance the journal cursor past them
        // when no authored edit is pending so later edits stay on the scoped fast path.
        if (!commitTimer && S.editProject === host.project() && S.authoredRev !== undefined &&
            S.authoredRev === authoredRevision() && !G.WaffleUndoStore?.outsideSince?.(S.shared)) {
          rememberCursor(S);
        }
        return;
      }
      const session = S, project = host.project();
      if (session.editProject !== project) {
        // Add Existing swaps the working object inside this session. File > Open,
        // in contrast, has already emitted replace and detached this listener.
        session.editProject = project; session.editCursor = null;
      }
      if (!onDraft(session) || session.editCursor && !unsent(session)) return;
      S.objectMotion?.localChange();
      clearTimeout(commitTimer);
      commitTimer = setTimeout(() => { if (S === session) settle(); }, 16);
    }
    function commitNow() {
      // A pending publication can be flushed explicitly or by the timer. Neither may
      // diff or record the provisional pose. move-end drains it after Drop or Escape.
      if (S?.editProject === host.project() && host.drag?.()?.before) {
        S.dragMessages ||= {messages: [], size: 0};
        return;
      }
      clearTimeout(commitTimer); commitTimer = 0;
      if (!S?.r || S.applying) return;
      const session = S, project = session.editProject, open = project === host.project();
      // What the folder put in is another window's work: this person's Undo leaves it, and no lock takes it back. It goes
      // first and by itself, so an edit made since is still this person's own. (An edit of the same objects goes with it.)
      // The window is patched once both are in the shared design: until then that design lacks the edit, and a patch would
      // take the edit back.
      const outside = open ? G.WaffleUndoStore?.outsideSince(session.shared) : null;
      let brought = null, b = null;
      const range = open && G.WaffleJournal?.itemEdits(project, outside ? outside.cursor : session.editCursor, true);
      const recordUndo = !!outside || session.shared?.diskEpoch === G.WaffleJournal?.reconciledVersion?.();
      const locked = recordUndo ? softLocked() : new Map();
      let refused = new Set();
      const reconcile = ops => refused = new Set([...session.r.touches({ops})].filter(id => locked.has(id)));
      try {
        brought = outside && session.r.commit(outside.project, {recordUndo: false});
        b = session.r.commit(project, {updates: range?.updates, structure: range?.structure, recordUndo, reconcile: locked.size ? reconcile : undefined, after: outside && {batch: brought, project: outside.project}});
      } catch (e) {
        rememberCursor(session);
        if (brought) {
          clearSnapCache(session);
          if (!open && brought.related?.length) {
            session.pendingRelated ||= new Set();
            for (const id of brought.related) session.pendingRelated.add(id);
          }
          publish(session, brought, brought.related?.length ? brought.related : null);
          if (S === session) syncHistoryButtons();
        }
        notify("This edit is only in your copy. " + e.message, "warning");
        return;
      }
      if (refused.size) {
        const who = locked.get([...refused][0]);
        if (!open) session.pendingRevert = new Set(refused);
        patchHost(session, refused, undefined, project, true);
        notify(who.name + " is " + (who.act || "editing") + " — your change to that object was undone", "warning");
      }
      rememberCursor(session);
      const sent = [brought, b].filter(Boolean), related = sent.flatMap(x => x.related || []);
      if (sent.length) {
        clearSnapCache(session);
        if (!open && related.length) {
          session.pendingRelated ||= new Set();
          for (const id of related) session.pendingRelated.add(id);
        }
        publish(session, sent, related.length ? related : null);
        syncHistoryButtons();
      }
    }
    // Sends edits of this window. touched: what else they change here. That can bring in another draft, which ends
    // the session: false, and nothing is sent.
    function publish(session, edits, touched, options) {
      if (S === session && touched) patchHost(session, touched, undefined, session.editProject, false, options);
      if (S !== session) return false;
      for (const b of [edits].flat()) sendEdits(b);
      return true;
    }
    // The whole-project comparison at save and before leaving (WaffleCollabCRDT audit): what the
    // journal missed is published and counted in r.stats().repairs. Nothing runs while idle.
    let auditTimer = 0;
    function auditSoon() { if (!auditTimer) auditTimer = setTimeout(() => { auditTimer = 0; audit(); }, 0); }
    function audit() {
      const session = S;
      if (!settle() || session.applying || session.editProject !== host.project() || host.drag?.()?.before) return;
      let b = null;
      try { b = session.r.audit(session.editProject); }
      catch (e) {
        rememberCursor(session);
        if (session.auditError !== e.message) {
          session.auditError = e.message;
          notify("Some edits could not be synced. " + e.message, "warning");
        }
        return;
      }
      session.auditError = null;
      rememberCursor(session);
      if (b) { clearSnapCache(session); publish(session, b, b.related); syncHistoryButtons(); }
    }
    function historyAvailability() {
      if (!S?.r) return null;
      const available = presentPeers().every(p => p.personalUndo);
      return {undo: available && (!!commitTimer || S.r.canUndo()), redo: available && S.r.canRedo()};
    }
    function undoRefusal(session, redo) {
      const project = session.editProject;
      if (R.blocked(project)) return {reason: R.message(project)};
      const files = host.folderProject?.(), soft = softLocked(), locks = G.Waffle.locks;
      const docIds = new Set((project.documents || []).map(d => d.id));
      const hasDocGate = !!(files?.canEdit || L()?.active?.());
      let docByItem = null;
      const findDocForItem = id => {
        const J = G.WaffleJournal;
        if (J?.placeOf) {
          for (const d of project.documents || []) if (J.placeOf(d, id) >= 0) return d.id;
        }
        if (!docByItem) {
          docByItem = new Map();
          for (const d of project.documents || []) for (const it of d.items || []) if (it?.id) docByItem.set(it.id, d.id);
        }
        return docByItem.get(id);
      };
      const locked = [], lockedIds = new Set(), unlocking = new Set(), touchedDocs = new Set();
      let heldBy = null, revisionEdit = false;
      session.r.historyTouches(redo, (obj, k, v, prevV, ownerDocId) => {
        if (!obj) { if (k === "revision" || k === "revisions") revisionEdit = true; return false; }
        const id = obj.id;
        if (id) {
          if (soft.has(id) && !heldBy) heldBy = soft.get(id);
          if (ownerDocId && !ownerDocId.startsWith("#")) touchedDocs.add(ownerDocId);
          else if (hasDocGate) {
            const docId = docIds.has(id) ? id : findDocForItem(id);
            if (docId) touchedDocs.add(docId);
          }
        }
        if (k === "locked" && (redo ? v !== true : prevV !== true) && id) unlocking.add(id);
        else if (locks?.is?.(obj) && k !== "locked" && (k == null || locks.holds?.(k) !== false)) {
          if (!lockedIds.has(id)) { lockedIds.add(id); locked.push(obj); }
        }
        return false;
      });
      if (revisionEdit && R.locked(project)) return {reason: R.message(project)};
      for (const docId of touchedDocs) {
        if (files?.canEdit?.(docId) === false) return {reason: "This Waffle document is read-only."};
        const why = L()?.guard?.(docId, {silent: true});
        if (why) return {reason: why};
      }
      const stillLocked = locked.filter(x => !unlocking.has(x.id));
      if (stillLocked.length) return {reason: locks.message(stillLocked)};
      if (heldBy) return {reason: heldBy.name + " is " + (heldBy.act || "editing") + " — wait for them to finish before " + (redo ? "redoing" : "undoing")};
      return null;
    }
    // Per-user undo (editor.js asks before its own undo): only this person's operations.
    function undo(redo, opts) {
      if (!S?.r) return {handled: false};
      const silent = !!opts?.silent;
      const refuse = (reason, kind) => { if (!silent) notify(reason, kind); return {handled: true, refused: reason}; };
      if (presentPeers().some(p => !p.personalUndo)) {
        return refuse("Personal undo and redo need everyone in this session to use the updated editor.", "warning");
      }
      if (!settle()) return {handled: true};
      if (!(redo ? S.r.canRedo() : S.r.canUndo())) return refuse(redo ? "Nothing of yours to redo" : "Nothing of yours to undo");
      const denied = undoRefusal(S, redo);
      if (denied) return refuse(denied.reason, "warning");
      let b;
      try { b = redo ? S.r.redo() : S.r.undo(); }
      catch (e) {
        const msg = "Could not " + (redo ? "redo" : "undo") + ": " + e.message;
        if (!silent) notify(msg, "warning");
        return {handled: true, refused: msg};
      }
      if (!b) return refuse(redo ? "Nothing of yours to redo" : "Nothing of yours to undo");
      clearSnapCache(S);
      if (!publish(S, b, S.r.touches(b), {settleFollowers: true, sealUndo: true})) return {handled: true};
      syncHistoryButtons();
      host.markUnsaved();
      if (!silent) host.info?.(redo ? "Redone (your changes only)" : "Undone (your changes only)");
      return {handled: true};
    }
    function sendEdits(batch) {
      if (S.diverged) return;   // this copy no longer fits the session (diverge): its edits stay here
      try { for (const part of operationBatches(batch)) S.t.send("ops", part); }
      catch (e) { notify("This edit is only in your copy. " + e.message, "warning"); }
    }
    function operationBatches(batch, validate = false) {
      // Allow a large project to change in one action, within each recipient's UTF-8 byte limits.
      const C = G.WaffleCollabCRDT, transportLimit = G.WaffleCollabTransport.constants.MAX_BODY - 256;
      const limit = Math.min(transportLimit, C.OP_BODY_LIMIT ?? transportLimit);
      const bytes = C.jsonBytes || (v => JSON.stringify(v).length), parts = [];
      let ops = [], size = 0;
      for (const op of batch.ops) {
        if (validate) C.checkOp(op);
        const n = bytes(op) + 1;
        if (n > limit || (op.v !== undefined && bytes(op.v) > C.LIMITS.value)) throw Error("One change is too large to share.");
        if (ops.length === C.LIMITS.ops || size + n > limit) { parts.push({from: batch.from, ops}); ops = []; size = 0; }
        ops.push(op); size += n;
      }
      if (ops.length) parts.push({from: batch.from, ops});
      return parts;
    }
    // The transport already encrypts, chunks and paces each message. Larger logical versions
    // arrive in addressed pages. Keep one incomplete version per sender and one bounded budget.
    const VERSION_PAGE = 1024 * 1024, VERSION_LIMIT = 64 * VERSION_PAGE;
    function sendVersion(kind, body, upgraded = true) {
      const isV6Bulk = !!S.t?.rawFraming && (S.t.maxBody || 0) >= VERSION_LIMIT;
      upgraded = upgraded || isV6Bulk;
      const json = JSON.stringify(body);
      const directLimit = isV6Bulk ? Math.min(S.t.maxTransfer || VERSION_LIMIT, S.t.maxBody) : G.WaffleCollabTransport.constants.MAX_BODY;
      if (isV6Bulk) {
        if (json.length <= directLimit) {
          const raw = utf8.encode(json);
          if (raw.byteLength <= directLimit) { S.t.send(kind, body, {encoded: raw}); return; }
        }
      } else if (json.length <= directLimit) {
        S.t.send(kind, body, {json}); return;
      }
      if (!upgraded || json.length > VERSION_LIMIT) {
        const message = upgraded ? "This project is too large to send as a shared version." : "Open this large shared project with the updated editor.";
        if (kind === "snapshot") { S.t.send(kind, {to: body.to, joinRound: body.joinRound, error: message}); return; }
        throw Error(message);
      }
      const pages = [];
      for (let i = 0; i < json.length; ) {
        let end = Math.min(json.length, i + VERSION_PAGE);
        if (end < json.length && json.charCodeAt(end - 1) >= 0xD800 && json.charCodeAt(end - 1) <= 0xDBFF) end--;
        pages.push(json.slice(i, end));
        i = end;
      }
      if (pages.length > VERSION_LIMIT / VERSION_PAGE) {
        const message = "This project is too large to send as a shared version.";
        if (kind === "snapshot") { S.t.send(kind, {to: body.to, joinRound: body.joinRound, error: message}); return; }
        throw Error(message);
      }
      const id = S.me + "." + (++restoreNumber), count = pages.length;
      for (let page = 0; page < count; page++) {
        S.t.send(kind, {to: body.to, joinRound: body.joinRound, id, page, count, data: pages[page]});
      }
    }
    function receiveVersion(kind, msg, from) {
      if ((msg.joinRound && msg.joinRound !== S.joinRound) || typeof msg.id !== "string" || msg.id.length > 80 ||
          !Number.isInteger(msg.count) || msg.count < 2 || msg.count > VERSION_LIMIT / VERSION_PAGE ||
          !Number.isInteger(msg.page) || msg.page < 0 || msg.page >= msg.count || typeof msg.data !== "string" || msg.data.length > VERSION_PAGE) return null;
      const pending = S.incomingVersions ||= new Map(), now = Date.now();
      for (const [peer, transfer] of pending) if (now - transfer.last > 30000) pending.delete(peer);
      if (msg.page === 0) pending.set(from, {kind, id: msg.id, count: msg.count, chunks: [], size: 0, last: now});
      const part = pending.get(from);
      if (!part || part.kind !== kind || part.id !== msg.id || part.count !== msg.count || part.chunks.length !== msg.page) return null;
      let allocated = msg.data.length;
      for (const transfer of pending.values()) allocated += transfer.size;
      if (allocated > VERSION_LIMIT) { pending.delete(from); return null; }
      part.chunks.push(msg.data); part.size += msg.data.length; part.last = now;
      if (S.restoreHold?.from === from) extendRestoreHold(S);
      if (part.chunks.length < part.count) return null;
      pending.delete(from);
      const result = JSON.parse(part.chunks.join(""));
      return result && result.to === msg.to && result.joinRound === msg.joinRound ? result : null;
    }
    // A shared-restore boundary retires older personal history, so only the verified host may set
    // one (its own restore, sent by itself). Anyone else's is ignored.
    function rememberRestore({restore, through, restoredAt}, from) {
      // Only a fully installed version can retire older personal history. A hello, an
      // interrupted transfer or a version ahead of this replica cannot move this boundary.
      if (!isHost(from) || typeof restore !== "string" || !/^[a-zA-Z0-9_-]{1,64}\.\d+$/.test(restore) || !through || !restoredAt || !S.r) return;
      const covers = (have, need) => Object.entries(need).every(([actor, n]) => Number.isSafeInteger(n) && n >= 0 && n <= (Object.hasOwn(have, actor) ? have[actor] : 0));
      const author = restore.slice(0, restore.lastIndexOf("."));
      if (author !== from || !(restoredAt[author] > (through[author] || 0)) || !covers(S.r.vv(), restoredAt) || !covers(restoredAt, through)) return;
      if (S.restoreBoundary && !covers(restoredAt, S.restoreBoundary.restoredAt)) return;
      S.restoreBoundary = {restore, through, restoredAt};
      if (through[S.me]) S.r.forgetHistoryThrough(through[S.me]);
    }
    const hosting = () => S?.mode === "start" && !!S.r && S.connection === "open";
    function unfinishedEdit() {
      const field = document.activeElement;
      return S.claims.size || ["move", "resize"].includes(host.drag()?.kind) || !["select", "pan", "measure"].includes(host.tool()) ||
        ((field?.isContentEditable || field?.matches("input,textarea,select")) && !field.closest('.collab-dialog,.ui-dock-panel[data-dock="history"],.dv'));
    }
    function releaseRestoreHold(session) {
      const hold = session.restoreHold;
      if (!hold) return;
      clearTimeout(hold.timer); session.restoreHold = null; hold.dialog.close();
    }
    function extendRestoreHold(session) {
      clearTimeout(session.restoreHold.timer);
      session.restoreHold.timer = setTimeout(() => releaseRestoreHold(session), 15000);
    }
    function onRestoreMessage(body, peer) {
      if (!S.r || (body.to && body.to !== S.me) || typeof body.id !== "string" || body.id.length > 80) return;
      if (body.phase === "check" && S.mode === "join" && isHost(peer.id)) {
        const busy = unfinishedEdit() || S.restoreHold || document.querySelector("dialog[open]:not(.collab-dialog)");
        // In-order transport sends a completed local edit before its acknowledgement.
        if (!busy && !settle()) return;
        if (!busy) {
          // A blocking hold: no footer and no ×, Escape does nothing. The host's finish or cancel ends it, or 15 s.
          const session = S, progress = G.WaffleUIKit.progress();
          progress.querySelector(".ui-progress").setAttribute("aria-label", "Restoring a shared version");
          const d = openDialog({title: "Restoring a shared version", size: "small", close: false, actions: [],
            body: [el("p", "The host is restoring a shared version. You can edit again when it finishes."), progress]});
          d.setAttribute("aria-busy", "true");
          session.restoreHold = {id: body.id, from: peer.id, dialog: d};
          extendRestoreHold(session);
        }
        S.t.send("restore", {to: peer.id, id: body.id, phase: busy ? "busy" : "ready", vv: S.r.vv()});
      } else if (["ready", "busy"].includes(body.phase)) {
        const check = S.restoreCheck;
        if (!check || check.id !== body.id || !check.waiting.has(peer.id)) return;
        if (body.phase === "busy") { check.reject(Error(peer.name + " is editing. Try again when they finish.")); return; }
        if (G.WaffleCollabCRDT.canon(body.vv) !== check.vector) { check.reject(Error("Edits are still syncing. Review the version again.")); return; }
        check.waiting.delete(peer.id); if (!check.waiting.size) check.resolve();
      } else if (S.restoreHold?.id === body.id && S.restoreHold.from === peer.id && isHost(peer.id) && ["finish", "cancel"].includes(body.phase)) {
        releaseRestoreHold(S);
        if (body.phase === "finish") {
          if (S.restoreBoundary?.restore === body.id) notify(peer.name + " restored the shared project.");
          else { notify("Syncing the restored version…"); hello(); }
        }
      }
    }
    async function prepareRestore(entry) {
      if (!hosting()) throw Error("Only the connected host can restore a version for everyone.");
      if (unfinishedEdit()) throw Error("Finish the current edit before reviewing a restore.");
      if (!settle()) throw Error("The live session ended.");
      const session = S, project = host.project(), revision = authoredRevision(), folder = savedFolder(), generation = G.WaffleHost?.projectGeneration;
      const bound = () => folder === savedFolder() && generation === G.WaffleHost?.projectGeneration;
      const replicaClock = S.r.stats().clock, A = G.WaffleAutosave, C = G.WaffleCollabCRDT;
      const Hp = G.WaffleHistoryPanel || await G.WaffleLazy.need("WaffleHistoryPanel");
      const current = () => S === session && hosting() && project === host.project() && revision === authoredRevision() &&
        replicaClock === session.r.stats().clock && bound();
      const ensure = () => { if (!current()) throw Error("The shared project changed. Review the version again."); };
      if (entry.git) throw Error("Choose a private Timeline version to restore the shared project.");
      const saved = await A.read(entry.id);
      if (!Hp.ownSnapshot(saved.meta) || saved.meta.ts !== entry.snapshot?.ts || saved.meta.revision !== entry.snapshot?.revision)
        throw Error("That version changed or belongs to another project. Reopen Timeline.");
      ensure();
      const after = JSON.parse(saved.text);
      await G.WaffleLazy.forProject(after);
      G.Waffle.validate(after); ensure();
      if (!namesDraft(session, after.revision)) throw Error("That version belongs to another board revision. Leave the live session to restore it.");
      const before = G.Waffle.clone(project);
      return {before, after, current, async apply() {
        ensure();
        if (session.restoring || unfinishedEdit()) throw Error("Finish the current edit before restoring.");
        const people = presentPeers();
        if (people.some(p => !p.hasProject || !p.sharedRestore)) throw Error("Everyone needs to finish joining with an editor that supports shared restore.");
        const roster = () => { const now = presentPeers(); return now.length === people.length && people.every(p => now.includes(p)); };
        // Dry-run the forward change against the exact reviewed CRDT state before saving or publishing it.
        const trial = C.create({replica: session.me, snapshot: session.r.snapshot(), resume: true});
        const preview = trial.commit(after, {recordUndo: false});
        if (!preview) throw Error("This version already matches the shared project.");
        if (trial.diff(after).length) throw Error("This version cannot be represented by the current collaboration session.");
        const parts = operationBatches(preview, true);
        const id = session.me + "." + (++restoreNumber);
        const version = {batches: parts, through: session.r.vv(), restoredAt: trial.vv(), restore: id};
        if (parts.length > 64 || JSON.stringify(version).length > VERSION_LIMIT) throw Error("This version is too large to restore for everyone.");
        session.restoring = true;
        let finished = false, timer;
        try {
          await Hp.checkpoint("before-restore", current); ensure();
          if (!roster() || unfinishedEdit()) throw Error("Someone joined, left or started editing. Review the version again.");
          if (people.length) await new Promise((resolve, reject) => {
            session.restoreCheck = {id, waiting: new Set(people.map(p => p.id)), vector: C.canon(session.r.vv()), resolve, reject};
            timer = setTimeout(() => reject(Error("An editor did not finish syncing. Try again when everyone is connected.")), 6000);
            session.t.send("restore", {id, phase: "check"});
          });
          ensure();
          if (!roster() || unfinishedEdit()) throw Error("The session changed. Review the version again.");
          const batch = session.r.commit(after, {recordUndo: false});
          clearSnapCache(session);
          patchHost(session, session.r.touches(batch), undefined, project, false, {sealUndo: true}); host.markUnsaved();
          let offset = 0;
          for (const part of parts) {
            part.ops = batch.ops.slice(offset, offset + part.ops.length);
            offset += part.ops.length;
          }
          rememberRestore(version, session.me);
          sendVersion("ops", version);
          finished = true;
          const restoredRevision = authoredRevision();
          const restoredCurrent = () => S === session && project === host.project() && bound() && restoredRevision === authoredRevision();
          // This entry describes the committed version. Newer edits still get ordinary autosaves.
          Hp.checkpoint("restored", restoredCurrent).then(() => G.WaffleHistoryPanel?.sessionChanged(),
            err => { if (restoredCurrent()) notify("The shared version was restored. Timeline could not record the new version. " + err.message, "warning"); });
        } finally {
          clearTimeout(timer); session.restoreCheck = null; session.restoring = false;
          if (people.length && S === session && hosting()) session.t.send("restore", {id, phase: finished ? "finish" : "cancel"});
        }
      }};
    }
    let restoreNumber = 0;
    function activity() {
      const r = host.liveRoute?.();
      if (r) return "routing " + (r.net || "a track");
      const d = host.drag?.(), sel = host.selection?.() || [];
      if (d && (d.kind === "move" || d.kind === "drag")) return "moving " + labels(sel);
      const tool = host.tool?.();
      if (tool === "move-object") return "moving " + labels(sel);
      if (tool === "place") return "placing a part";
      if (tool === "route") return "drawing a wire";
      return "";
    }
    function labels(ids) {
      const d = host.doc?.(), names = [];
      for (const id of ids.slice(0, 3)) { const it = d?.items.find(i => i.id === id); if (it) names.push(it.ref || it.text || it.net || it.kind); }
      return names.join(", ") + (ids.length > 3 ? " +" + (ids.length - 3) : "") || "objects";
    }
    function sendCursor(client, end = false, movement = false, turn = false, beat = false, to = null) {
      if (!S?.r || !S.t || S.connection !== "open") return;
      const view = host.view(), cam = view.camera(), sel = (host.selection?.() || []).slice(0, 64), act = activity();
      const route = host.liveRoute?.(), dragKind = host.drag?.()?.kind;
      const moving = dragKind === "move" || dragKind === "resize" || dragKind === "text" || host.tool?.() === "move-object";
      const targets = route ? (route.preview?.pushed || []).map(item => item.id) : moving ? sel : [];
      const blocked = softLocked(), lock = targets.filter(id => !blocked.has(id)).slice(0, 256);
      if (commitTimer && S.claims.size && [...S.claims].some(id => !lock.includes(id)) && !settle()) return;
      S.claims = new Set(lock);
      // Soft locks expire after 8 s at the others: refresh them every 4 s, only while dragging.
      if (lock.length && !S.lockBeat) { const session = S; S.lockBeat = setInterval(() => { if (S === session) sendCursor(); }, LOCK_BEAT); }
      else if (!lock.length && S.lockBeat) { clearInterval(S.lockBeat); S.lockBeat = 0; }
      const doc = host.currentId(), pointer = S.pointer;
      let at = null;
      if (pointer?.canvas === host.canvas() && pointer.doc === doc) {
        if (pointer.world && (!client || client === pointer.client)) at = pointer.world;
        else {
          const rect = pointer.canvas.getBoundingClientRect(), [x, y] = client || pointer.client;
          at = view.screenToWorld([x - rect.left, y - rect.top]);
        }
      }
      const state = {doc, sel, act, lock, cam: {cx: cam.cx, cy: cam.cy, scale: cam.scale, flipped: cam.flipped, ...(cam.rotation ? {rotation: cam.rotation} : {})}};
      const signature = JSON.stringify(state);
      // Older editors expect complete cursor records. A mixed room uses the same sparse cadence.
      const compact = !to && movement && signature === S.cursorState && [...S.peers.values()].every(p => p.waypoints);
      if (!to) S.cursorState = signature;
      const body = compact ? {doc, posOnly: true, at} : {...state, at};
      if (to) body.to = to;
      if (end) body.end = true;
      if (turn) body.turn = true;
      // The host's heartbeat confirms what it holds of everyone's edits (guests trim their logs by it).
      if (beat && !compact && !to && isHost(S.me)) body.ack = S.r.vv();
      S.t.send("cursor", body);
    }
    function follow(p) {
      if (!p || !S) return;
      const session = S;
      S.followingApply = true;
      try {
        if (p.doc && p.doc !== host.currentId?.()) {
          if (!host.docById?.(p.doc)) return;
          host.selectDocument(p.doc);
          if (host.currentId?.() !== p.doc) return;
        }
        if (p.cam) {
          const v = host.view(), cam = v.camera(), rot = p.cam.rotation || 0;
          if (cam.cx !== p.cam.cx || cam.cy !== p.cam.cy || cam.scale !== p.cam.scale ||
              (p.cam.flipped !== undefined && cam.flipped !== p.cam.flipped) || (cam.rotation || 0) !== rot) {
            G.WaffleCamera?.takeCamera?.(v);
            G.WaffleCanvasInput?.stopMotion?.(v);
            if (rot && !G.WaffleCanvasInput && typeof G.WaffleLazy.need === "function") {
              G.WaffleLazy.need("WaffleCanvasInput").then(() => {
                if (S === session && S.followed === p.id) follow(p);
              }, e => host?.info?.(e?.message || String(e)));
            }
            v.restoreCamera({...cam, ...p.cam, rotation: rot}); host.redraw?.();
          }
        }
        S.lastCamera = host.view().camera();
      } finally { S.followingApply = false; }
    }
    function setFollow(id) { if (!S) return; S.followed = S.followed === id ? null : id; const p = S.peers.get(id); if (S.followed && p) { follow(p); notify("Following " + p.name + " (move the view to stop)"); } renderStrip(); }
    // The strip in the status bar: who is here, what they do, follow buttons.
    let strip = null, stripSignature = "";
    function stripTone(session) {
      const st = session.connection;
      if (st === "error") return "danger";
      if (st === "offline" || st === "ended") return "warning";
      if (st === "connecting" || (st === "open" && !session.r)) return "info";
      return "success";
    }
    function renderStrip() {
      if (host) syncHistoryButtons();
      const status = document.getElementById("status");
      if (!S) { strip?.remove(); strip = null; stripSignature = ""; return; }
      if (!strip?.isConnected) { strip = el("span", null, "collab-strip"); (status?.parentElement || document.body).insertBefore(strip, status || null); }
      const here = peers(), tone = stripTone(S);
      const signature = JSON.stringify([S.status, tone, S.followed, ...here.map(p => [p.id, p.name, p.act])]);
      if (signature === stripSignature) return;
      stripSignature = signature;
      const stateEl = el("span", S.status || "Live", "collab-strip-state");
      stateEl.dataset.tone = tone;
      strip.replaceChildren(stateEl);
      for (const p of here) {
        const b = quiet("", () => setFollow(p.id));
        b.classList.add("collab-strip-peer");
        if (S.followed === p.id) b.classList.add("is-following");
        b.setAttribute("aria-pressed", String(S.followed === p.id));
        b.setAttribute("aria-label", (S.followed === p.id ? "Stop following " : "Follow ") + p.name + (p.act ? " — " + p.act : ""));
        b.append(avatar(p.name, "active", p.name, p.id, true), el("span", p.act ? p.name + " is " + p.act : p.name));
        strip.append(b);
      }
      const waiting = S.mode === "join" && !S.r;
      const leaveBtn = quiet(waiting ? "Cancel join" : "Leave", () => leave());
      leaveBtn.classList.add("collab-strip-leave");
      strip.append(leaveBtn);
    }
    // Copies, then says so on the button for two seconds.
    async function copyFrom(b, label, text) {
      try { await G.navigator.clipboard.writeText(text); b.textContent = "Copied"; setTimeout(() => { b.textContent = label; }, 2000); }
      catch { notify("Copy it from the field instead.", "warning"); }
    }
    function copyButton(label, value) {
      const b = button(label, () => copyFrom(b, label, value()));
      return b;
    }
    function setAsideNotice(session) {
      const n = session.r?.hiddenCount?.() || 0;
      if (n && S === session) notify(n + (n === 1 ? " object" : " objects") + " from a newer Waffle " + (n === 1 ? "is" : "are") + " kept unchanged and not shown here. Share lists " + (n === 1 ? "it" : "them") + ".");
    }
    function discardSetAside(session) {
      if (S !== session || !isHost(session.me) || !settle()) return;
      let b;
      try { b = session.r.discardHidden?.(); }
      catch (e) { notify("Could not discard set-aside objects: " + e.message, "warning"); return; }
      if (b) { clearSnapCache(session); sendEdits(b); notify("Discarded the objects this Waffle cannot show, for everyone in the session."); }
      session.refreshDialog?.();
    }
    // The invitation link as a QR code (dark modules on white for any scanner, in both themes).
    function qrCode(text) {
      let q;
      try { q = G.WafflePCBTextRich?.qr?.(text, "M"); } catch { return null; }
      if (!q) return null;
      const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg"), n = q.size + 8;
      svg.setAttribute("viewBox", "0 0 " + n + " " + n); svg.setAttribute("class", "collab-qr");
      svg.setAttribute("role", "img"); svg.setAttribute("aria-label", "QR code of the invitation link");
      const bg = document.createElementNS(NS, "rect"), path = document.createElementNS(NS, "path");
      bg.setAttribute("width", String(n)); bg.setAttribute("height", String(n)); bg.setAttribute("fill", "white");
      let dPath = "";
      for (let y = 0; y < q.size; y++) for (let x = 0; x < q.size; x++) if (q.modules[y][x]) dPath += "M" + (x + 4) + " " + (y + 4) + "h1v1h-1z";
      path.setAttribute("d", dPath); path.setAttribute("fill", "black");
      svg.append(bg, path);
      return svg;
    }
    // People in the session: one button each, with how they are connected; choosing one explains it.
    const PATH_LABEL = {direct: "Direct", turn: "via TURN", relay: "via relay server", host: "through the host", local: "this computer", connecting: "Connecting"};
    function pathOf(session, id) {
      const v = session.t?.paths?.()?.get(id);
      if (!v) return "connecting";
      return v === "relay" && (session.hub || session.pairing) ? "host" : v;
    }
    function explainPath(name, path) {
      return ({
        direct: name + " and you are connected directly (WebRTC). Each of you can see the other's IP address.",
        turn: name + "'s connection goes through the TURN server beside the relay server, so neither of you learns the other's IP address.",
        relay: name + "'s edits go through the relay server: a direct connection did not work, or Preferences › Collaboration › Connection asks for the relay.",
        host: name + "'s edits go through the host's window (a pairing code connected them).",
        local: name + " is in another window on this computer.",
        connecting: "Connecting to " + name + "…"
      }[path] || "") + (path === "connecting" ? "" : " Everything is end-to-end encrypted with the session key.");
    }
    async function createPairing(session) {
      const P = G.WaffleCollabPair || await G.WaffleLazy.need("WaffleCollabPair");
      if (S !== session) throw Error("The session ended.");
      const carry = session.hub ? sock => session.hub.attach(sock) : sock => P.forward(sock, session.url);
      const pairing = await P.offer({roomKey: session.roomKey, salt: session.salt, host: session.me, name: (pref(PREF_NAME, "") || "").slice(0, 64), relayed: !session.hub, suite: session.t?.suite || session.suite}, carry);
      if (S !== session) { pairing.close(); throw Error("The session ended."); }
      (session.pairings ||= []).push(pairing);
      return pairing;
    }
    // Other ways to connect (the host): a pairing code per guest. Laid out as before: captions over their fields, the
    // code's buttons after them.
    function otherWays(K, session) {
      const create = button("Create pairing code", null, {variant: session.hub ? "primary" : "secondary"});
      const code = el("textarea"), copy = copyButton("Copy code", () => code.value);
      code.readOnly = true; code.rows = 3; code.spellcheck = false;
      const codeRow = K.propRow("Pairing code", code, {stacked: true, help: "Send it privately, like the link: it holds the session key. It works once, for one guest."});
      const reply = el("textarea"), connect = button("Connect", null, {variant: "primary"});
      reply.rows = 3; reply.spellcheck = false; reply.autocomplete = "off"; reply.placeholder = "atrium-reply.…";
      const replyRow = K.propRow("Their reply", reply, {stacked: true, help: "Paste the reply code the guest sends back, then Connect."});
      const state = el("p", "");
      state.setAttribute("role", "status");
      const actions = buttonRow(copy, connect);
      for (const n of [codeRow, replyRow, actions]) n.hidden = true;
      let current = null;
      create.onclick = async () => {
        create.disabled = true; state.textContent = "Preparing a code…";
        try {
          current = await createPairing(session);
          code.value = current.code; reply.value = "";
          for (const n of [codeRow, replyRow, actions]) n.hidden = false;
          state.textContent = "Send the code, then paste the reply here.";
          create.textContent = "Create another code";
          code.focus(); code.select();
        } catch (e) { state.textContent = e.message; }
        finally { create.disabled = false; }
      };
      connect.onclick = async () => {
        if (!current) return;
        connect.disabled = true; state.textContent = "Connecting…";
        try {
          await current.accept(reply.value);
          current = null; code.value = reply.value = "";
          for (const n of [codeRow, replyRow, actions]) n.hidden = true;
          state.textContent = "Connected. They join in a moment; create another code for the next person.";
          create.focus();
        } catch (e) { state.textContent = e.message; }
        finally { connect.disabled = false; }
      };
      reply.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); connect.onclick(); } });
      // Without a server the pairing code is the way in, so the section starts open.
      return K.section("Other ways to connect", {collapsible: true, open: !!session.hub}, K.section("Pairing code", {quiet: true},
        el("p", session.hub
          ? "No server: each guest gets a code from you and sends a reply back. Their computer connects to this one directly (the same network, or one of you reachable), and their edits go through this window."
          : "For someone who cannot reach the relay server: their computer connects to this one directly, and this window carries their connection to the relay."),
        create, codeRow, replyRow, actions, state));
    }
    function copyableAddressRow(K, label, value, copyLabel, help) {
      const ro = K.field({value, readOnly: true, label});
      const copy = copyButton(copyLabel, () => value);
      copy.setAttribute("aria-label", "Copy " + label + " address");
      return K.propRow(label, K.fieldWith(ro, copy), help ? {help} : {});
    }
    function lanSection(K, session) {
      const lan = session.lan, groups = lanGroups(lan);
      const code = el("p", lan.code, "collab-code");
      code.setAttribute("aria-label", "Session code " + lan.code.split("").join(" "));
      const copyCode = copyButton("Copy code", () => lan.code);
      const intro = lan.advertised === false
        ? "Listening on this computer (not advertised on the local network). Teammates enter an address below under Share › Join, then enter this code:"
        : "Visible as “" + lan.name + "”. People nearby choose it under Share › Join (or enter an address below), then enter this code:";
      const rows = [];
      if (groups.lan.length) {
        const formatted = groups.lan.map(a => lanHostPort(a, lan.port));
        rows.push(copyableAddressRow(K, "Wi-Fi / LAN", formatted[0], "Copy",
          formatted.length > 1 ? "Also bound: " + formatted.slice(1).join(", ") : ""));
      }
      if (groups.tailscale.length) {
        const formatted = groups.tailscale.map(a => lanHostPort(a, lan.port));
        rows.push(copyableAddressRow(K, "Tailscale", formatted[0], "Copy",
          formatted.length > 1 ? "Also bound: " + formatted.slice(1).join(", ") : "Reachable over your Tailnet."));
      }
      const sshHost = groups.tailscale[0] || groups.lan[0];
      if (sshHost) {
        const hostPart = sshHost.includes(":") ? "[" + sshHost + "]" : sshHost;
        const sshHint = "ssh://" + hostPart + (lan.port && lan.port !== LAN_PORT ? "/" + lan.port : "");
        rows.push(copyableAddressRow(K, "SSH tunnel", sshHint, "Copy SSH",
          "From another network with SSH access, paste this into Share › Join with the code above."));
      }
      const section = K.section("On this network", {actions: [quiet("Network and access…", () => openAccessPolicyDialog())]},
        el("p", intro), code, buttonRow(copyCode), ...rows,
        el("p", "Read the code out or send it; with the code they can join and edit while you host. Waffle stops listening when the session ends."));
      return {section, focus: copyCode};
    }
    function sessionErrorNotice(K, session, closeDialog) {
      const retry = button("Try again", () => {
        const canRetry = session.url && session.url !== "pair" && !session.lan;
        const saved = {mode: session.mode, url: session.url, roomKey: session.roomKey, host: session.host, salt: session.salt, manual: !!session.manual, suite: session.suite};
        closeDialog();
        leave(true);
        if (canRetry) begin(saved.mode, saved.url, saved.roomKey, {host: saved.host, salt: saved.salt, manual: saved.manual, suite: saved.suite}).then(ok => { if (ok) dialogLive(); }, e => { host?.info?.(e.message); notify(e.message, "error"); });
        else dialogLive();
      }, {variant: "secondary", size: "sm"});
      const prefsBtn = quiet("Preferences…", () => { closeDialog(); openCollabPrefs(); });
      const policyBtn = quiet("Network and access…", () => openAccessPolicyDialog());
      return K.notice({tone: "danger", live: true, title: "Connection refused", text: session.error || session.status, actions: [retry, prefsBtn, policyBtn]});
    }
    // The session's own view: status (or error alert), LAN or relay invitation, other ways to connect, who is here,
    // and Version history / Network & access / Leave session at its end. The footer is the builder's: Close.
    function connectedDialog(K, session) {
      const message = el("p", "");
      message.setAttribute("role", "status");
      const errorSlot = el("div");
      const body = [message, errorSlot];
      let link = null, lanFocus = null;
      if (session.lan && isHost(session.me)) {
        const built = lanSection(K, session);
        lanFocus = built.focus;
        body.push(built.section);
      }
      // The host's relay invitation: a link (the room key stays in the fragment), the same as text, a QR code.
      // Omitted for LAN sessions (LAN listeners serve no HTTP /join page).
      if (session.invite && !session.lan) {
        link = el("input", null, "ui-field");
        link.readOnly = true; link.value = session.invite.link || session.invite.text.split("\n").slice(0, 3).join(" · ");
        const qr = session.invite.link && qrCode(session.invite.link);
        const invite = el("div");
        invite.append(K.propRow("Invitation", link, {stacked: true, help: session.invite.link
          ? "Anyone with this link can join and edit while you host. The room key is after the #, which browsers never send to a server." + (pathPref() === "auto" ? " A direct connection shows each of you the other's IP address (Preferences › Collaboration › Connection can avoid that)." : "")
          : "This session stays on this computer. Set a relay server in Preferences › Collaboration to invite others."}),
        ...qr ? [K.section("QR code", {collapsible: true, open: false}, qr)] : [],
        buttonRow(...session.invite.link ? [copyButton("Copy link", () => session.invite.link)] : [], copyButton("Copy as text", () => session.invite.text)));
        body.push(invite);
      }
      if (isHost(session.me) && session.url !== "local") body.push(otherWays(K, session));
      const people = K.chips([], "People in this session"), explain = el("p", ""), chips = new Map();
      explain.setAttribute("role", "status");
      let explained = null;
      const asideText = el("p"), discard = button("Discard them…", async () => {
        if (await WaffleShell.confirm("They go for everyone in the session. This cannot be undone.", {title: "Discard the objects set aside?", confirmLabel: "Discard", danger: true})) discardSetAside(session);
      });
      const aside = el("div");
      aside.append(asideText, discard);
      let d = null;
      const history = button("Version history", async () => {
        try {
          const panel = G.WaffleHistoryPanel || await G.WaffleLazy.need("WaffleHistoryPanel");
          if (S !== session || !session.r || !d.open) return;
          d.close(); panel.openTimeline();
        } catch (err) { notify(err.message, "error"); }
      });
      const policyBtn = button("Network and access…", () => openAccessPolicyDialog());
      const leaveButton = button("", () => leave(), "primary"), ends = el("div");
      ends.append(history, " ", ...(session.lan && isHost(session.me) ? [] : [policyBtn, " "]), leaveButton);
      body.push(people, explain, aside, ends);
      // Close keeps its secondary face beside the body's primary, Leave session; Enter in the link field presses nothing.
      const close = {label: "Close", role: "dismiss", variant: "secondary"};
      // Focus starts on the invitation link (or Copy code on LAN), else on Close.
      d = openDialog({title: "Live session", body, actions: [close], initialFocus: () => link || lanFocus || close.button});
      let shownError = null;
      session.refreshDialog = () => {
        if (S !== session) { d.close(); return; }
        message.textContent = session.status;
        if (session.connection === "error") {
          const errKey = session.error || session.status;
          if (shownError !== errKey) { shownError = errKey; errorSlot.replaceChildren(sessionErrorNotice(K, session, () => d.close())); }
          errorSlot.hidden = false;
        } else {
          shownError = null;
          errorSlot.hidden = true;
          errorSlot.replaceChildren();
        }
        leaveButton.textContent = session.mode === "join" && !session.r ? "Cancel join" : "Leave session";
        history.hidden = !session.r;
        // Chips are kept (and keep focus) across refreshes; only their text changes.
        const here = peers(), ids = new Set(here.map(p => p.id));
        for (const [id, chip] of chips) if (!ids.has(id)) { chip.remove(); chips.delete(id); }
        for (const p of here) {
          const path = session.url === "local" ? "local" : pathOf(session, p.id);
          let chip = chips.get(p.id);
          if (!chip) {
            chip = button("", () => { explained = p.id; explain.textContent = explainPath(chip.dataset.name, chip.dataset.path); }, {cls: "collab-chip"});
            chips.set(p.id, chip); people.append(chip);
          }
          chip.dataset.path = path; chip.dataset.name = p.name;
          // The dot says whether the peer is reached directly (success) or still connecting (muted).
          const dot = el("span", null, "ui-dot");
          if (path === "direct" || path === "local") dot.dataset.tone = "success";
          chip.replaceChildren(dot, p.name + " · " + PATH_LABEL[path]);
          if (explained === p.id) explain.textContent = explainPath(p.name, path);
        }
        if (explained && !ids.has(explained)) { explained = null; explain.textContent = ""; }
        people.hidden = !here.length; explain.hidden = !here.length;
        const n = session.r?.hiddenCount?.() || 0;
        aside.hidden = !n; discard.hidden = !isHost(session.me);
        asideText.textContent = n + (n === 1 ? " object" : " objects") + " from a newer Waffle " + (n === 1 ? "is" : "are") + " kept unchanged and not shown here." +
          (isHost(session.me) ? " Discarding removes them for everyone." : " The host can discard them.");
      };
      session.refreshDialog();
      const refresh = session.refreshDialog;
      d.addEventListener("close", () => { if (session.refreshDialog === refresh) session.refreshDialog = null; }, {once: true});
      return d;
    }
    // The save question of a changed project: "saved", "discard" (its changes go), or null for Cancel.
    async function saveBeforeJoining(current, save) {
      const name = host.project()?.name || "Untitled";
      const message = el("p", "The shared project opens in this window. Your changes to “" + name + "” are lost if you join without saving.");
      message.setAttribute("role", "status");
      const d = openDialog({title: "Save changes to “" + name + "” before joining?", body: [message], actions: [{label: "Don’t save", value: "discard", run(dialog) { if (current()) return true; dialog.close(); return false; }}, {label: "Cancel", role: "dismiss"},
        {label: "Save and join", role: "primary", value: "saved", async run(dialog) {
          if (!current()) { dialog.close(); return false; }
          const ok = await save();
          if (!dialog.open) return false;
          if (!current()) { dialog.close(); return false; }
          if (ok && !host.isDirty()) return true;
          message.textContent = "Your project is still open, with its changes unsaved. Save again, or Cancel to keep editing.";
          return false;
        }}]});
      const answer = await d.done;
      return ["saved", "discard"].includes(answer) ? answer : null;
    }
    // Preferences › Test connection: join a throwaway room (the relay's real path), and read /healthz.
    async function testRelayStatus(url) {
      const verdict = checkTarget(url);
      if (!verdict.allowed) return {ok: false, message: verdict.reason};
      const Socket = G.WaffleHost?.lanSocket && /^ws:\/\//i.test(url)
        ? await G.WaffleHost.lanSocket(AP()?.outboundFilters?.(accessPolicy()))
        : G.WebSocket;
      const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
      const authBytes = G.crypto.getRandomValues(new Uint8Array(32)), auth = hex(authBytes), room = hex(await G.crypto.subtle.digest("SHA-256", authBytes));
      const invited = hostInvite(), t0 = Date.now();
      const joined = await new Promise(resolve => {
        let ws, settled = false, lastError = "";
        const done = r => { if (settled) return; settled = true; clearTimeout(timer); try { ws?.close(); } catch { /* silent: best-effort-cleanup */ } resolve(r); };
        const timer = setTimeout(() => done({error: lastError || "no answer in 8 s"}), 8000);
        try { ws = new Socket(url); } catch (e) { /* silent: probe */ done({error: e.message}); return; }
        ws.onopen = () => ws.send(JSON.stringify({t: "join", room, auth, v: 2, host: invited?.relay === url ? invited.token : undefined}));
        ws.onerror = ev => { const m = ev?.message || ev?.error?.message; if (typeof m === "string" && m) lastError = m; };
        ws.onmessage = e => { let m = null; try { m = JSON.parse(e.data); } catch { /* silent: probe */ } if (m?.t === "joined") done({ms: Date.now() - t0, v: m.v}); else if (m?.t === "error") done({refused: String(m.e || "").slice(0, 200), ms: Date.now() - t0}); };
        ws.onclose = ev => done({error: lastError || ("the connection closed" + (ev?.code && ev.code !== 1005 ? " (code " + ev.code + (ev.reason ? ": " + String(ev.reason).slice(0, 80) : "") + ")" : ev?.reason ? " (" + String(ev.reason).slice(0, 80) + ")" : ""))});
      });
      if (joined.error) {
        let portHint = "";
        try {
          const parsed = new URL(url);
          const port = parsed.port || (parsed.protocol === "wss:" ? "443" : "80");
          portHint = ", and that port " + port + " is open on " + parsed.hostname;
        } catch { /* silent: probe */ }
        return {ok: false, message: "Couldn't connect (" + joined.error + "). Check the address" + portHint + "."};
      }
      let health = null;
      const ctl = new AbortController(), healthTimer = setTimeout(() => ctl.abort(), 6000);
      try {
        const r = await G.fetch(new URL(url.replace(/^ws/i, "http")).origin + "/healthz", {cache: "no-store", signal: ctl.signal, credentials: "omit"});
        if (r.ok) health = await r.json();
      } catch { /* silent: probe (older relay or proxy without /healthz) */ }
      finally { clearTimeout(healthTimer); }
      const turn = health ? (health.turn ? " TURN is on (for guests the host vouches for)." : " TURN is off: guests connect directly or through the relay.") : "";
      if (joined.refused) {
        return {ok: false, message: /private/i.test(joined.refused)
          ? "The server answered in " + joined.ms + " ms. It is private: open a host invitation from its owner to host sessions there." + turn
          : "The server answered but refused: " + joined.refused};
      }
      return {ok: true, message: "Connected in " + joined.ms + " ms (relay protocol " + (joined.v || "?") + ")." + turn + (health?.mode === "private" ? " Private: only invited hosts start sessions." : "")};
    }
    const testRelay = async url => (await testRelayStatus(url)).message;
    // ---- same network (native/macos/LanRelay.swift, native/linux/lan_relay.py) ----
    const lanAvailable = () => G.WaffleHost?.lanAvailable === true && typeof G.WaffleHost.lanStart === "function";
    const lanNote = () => G.WaffleHost ? "Sharing on this network isn't available in the Windows app yet; use a link or a pairing code." : "Sharing on this network needs the Waffle app; use a link or a pairing code.";
    const LAN_PORT = 48765;
    // A typed session code: letters and digits in groups of four, as the host's window shows it.
    const sessionCode = text => (String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "").match(/.{1,4}/g) || []).join("-");
    function parseJoinAddress(text) {
      const t = String(text || "").trim(), P = AP();
      if (!t || !P) return null;
      if (/^ssh:\/\//i.test(t)) {
        const ssh = P.parseSshTarget(t, false);
        return {kind: "ssh", ssh, url: ssh ? t : null};
      }
      const parsed = P.parseTarget(t);
      if (!parsed || parsed.special || (parsed.scheme && parsed.scheme !== "ws" && parsed.scheme !== "wss")) return null;
      let path = "";
      if (parsed.scheme === "ws" || parsed.scheme === "wss") {
        try {
          const u = new URL(t);
          if (u.search || u.hash || u.username || u.password) return null;
          path = u.pathname === "/" ? "" : u.pathname;
        } catch { /* silent: probe */ return null; }
      }
      const hostOut = parsed.family === 6 ? "[" + parsed.host + "]" : parsed.host;
      const url = parsed.scheme === "wss"
        ? "wss://" + hostOut + (parsed.port ? ":" + parsed.port : "") + path
        : "ws://" + hostOut + ":" + (parsed.port || LAN_PORT) + path;
      return {kind: "address", parsed, url};
    }
    const addressUrl = text => parseJoinAddress(text)?.url || null;
    // Carrier and access-policy resolution seam for Live.begin() (Spec §5.2): resolves transport socket, address, path, dial policy, and peer gate.
    async function resolveCarrier(session, mode, url, roomKey, salt, o = {}) {
      const T = G.WaffleCollabTransport;
      const selfLan = mode === "start" && !!o.lan, isSsh = /^ssh:\/\//i.test(url);
      if (url !== "local" && url !== "pair" && !selfLan) assertTargetAllowed(url);
      let WebSocket, address = url, path = pathPref();
      if (url === "pair" && mode === "start") {
        const k = await T.keys(roomKey, salt);
        if (S !== session) return null;
        session.hub = G.WaffleCollabPair.hub(k.room, k.auth);
        WebSocket = session.hub.hostSocket; address = "ws://pair.invalid"; path = "relay";
      } else if (url === "pair") {
        if (!o.socket) throw Error("Paste the host's pairing code into Join.");
        if (o.pairing && o.pairing.dc?.readyState !== "open") { leave(); return null; }
        WebSocket = o.socket; address = "ws://pair.invalid"; path = o.path || "relay";
        session.pairing = o.pairing || null;
        o.pairing?.onEnd?.(() => {
          if (S !== session) return;
          const kept = !!session.r;
          endSessionKeepCopy(session,
            kept ? "The pairing with the host ended. This window keeps your copy, unsaved: File › Save as… keeps it." : "",
            "The pairing with the host ended." + (kept ? " Your copy stays open; File › Save as… keeps it." : " Ask them for a new pairing code to join again."));
        });
      } else if (isSsh) {
        if (typeof G.WaffleHost?.sshSocket !== "function") throw Error("SSH connections need the Waffle desktop app.");
        const SshSocket = await G.WaffleHost.sshSocket();
        if (S !== session) return null;
        WebSocket = class extends SshSocket { constructor() { super(url); } };
        address = "ws://ssh.invalid"; path = "relay";
      } else if (G.WaffleHost?.lanSocket && /^ws:\/\//i.test(url)) {
        WebSocket = await G.WaffleHost.lanSocket(AP()?.outboundFilters?.(accessPolicy()));   // ws:// on this network through the host (Windows)
      }
      if (S !== session) return null;
      const dialPolicy = {checkDial: target => (selfLan || url === "pair" || url === "local") ? {allowed: true} : checkTarget(isSsh ? url : target)};
      return {address, WebSocket, path, accessPolicy: dialPolicy, allowPeer: checkPeer};
    }
    // macOS asks for Local Network access the first time: say why first (once). Only Continue
    // remembers that it was explained.
    async function explainLocalNetwork() {
      if (!/Mac/i.test(G.navigator?.platform || "") || pref("collab.lanExplained", false) === true) return true;
      const d = openDialog({title: "Let Waffle use the local network?", body: [
        el("p", "To share a session with people on this network, or to find theirs, Waffle needs macOS's permission to use your local network. macOS asks next."),
        el("small", "Waffle listens only while you share a session as Visible on this network, and announces only the session's name. Joining still needs its code.")],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Continue", role: "primary", run() { setPref("collab.lanExplained", true); }}]});
      return await d.done === "Continue";
    }
    // The public facts of a session shared on the network or over SSH (salt, name, host id), before joining.
    async function lanInfo(url, signal) {
      assertTargetAllowed(url);
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      const isSsh = /^ssh:\/\//i.test(url);
      let Socket;
      if (isSsh) {
        if (typeof G.WaffleHost?.sshSocket !== "function") throw Error("SSH connections need the Waffle desktop app.");
        Socket = await G.WaffleHost.sshSocket();
      } else {
        Socket = G.WaffleHost?.lanSocket && /^ws:\/\//i.test(url) ? await G.WaffleHost.lanSocket(AP()?.outboundFilters?.(accessPolicy())) : G.WebSocket;
      }
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      return new Promise((resolve, reject) => {
        let ws, settled = false, lastError = "";
        const finish = (ok, val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (ok) resolve(val); else reject(val);
        };
        const fail = () => finish(false, Error(lastError || (isSsh
          ? "No Waffle session answered via " + url + ". Check the SSH target, that your SSH key works, and that the host chose Visible on this network."
          : "No Waffle session answered at " + url.replace(/^wss?:\/\//i, "") + ". Check the address, and that the host chose Visible on this network.")));
        const onAbort = () => { try { ws?.close(); } catch { /* silent: best-effort-cleanup */ } finish(false, new DOMException("Cancelled", "AbortError")); };
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener("abort", onAbort, {once: true});
        const timer = setTimeout(() => { try { ws?.close(); } catch { /* silent: best-effort-cleanup */ } fail(); }, isSsh ? 15000 : 6000);
        try { ws = new Socket(url); } catch (e) { /* silent: probe */ finish(false, e); return; }
        ws.onopen = () => ws.send(JSON.stringify({t: "info"}));
        ws.onerror = ev => { const m = ev?.message || ev?.error?.message; if (typeof m === "string" && m) lastError = m; };
        ws.onmessage = e => {
          let m = null; try { m = JSON.parse(e.data); } catch { /* silent: probe */ }
          if (m?.t !== "info" || typeof m.salt !== "string") return;
          ws.onclose = null; ws.close();
          if (m.proto !== undefined && (!Number.isInteger(m.proto) || m.proto < 1)) {
            finish(false, Error("Invalid session protocol."));
            return;
          }
          finish(true, {salt: m.salt, name: typeof m.name === "string" ? m.name.slice(0, 64) : "", host: typeof m.host === "string" ? m.host : null, proto: m.proto ?? null});
        };
        ws.onclose = ev => { if (ev?.reason && !lastError) lastError = String(ev.reason); fail(); };
      });
    }
    // What the Join field holds, before anything connects.
    function recognise(text) {
      const t = String(text || "").trim();
      if (!t) return {kind: null, label: ""};
      if (/#?atrium-host=1&/.test(t)) return {kind: "host", label: "A host invitation: it lets you start sessions on that server."};
      if (/^atrium-offer\./.test(t.replace(/\s+/g, ""))) return {kind: "offer", label: "A pairing code: you'll get a reply to send back to the host."};
      if (/^atrium-reply\./.test(t.replace(/\s+/g, ""))) return {kind: "reply", label: "This is a pairing reply. The host pastes it in their window (Share › Other ways to connect)."};
      if (/#?atrium=1&/.test(t) || /^Room key:/im.test(t)) {
        const parsed = G.WaffleCollabTransport?.parseInvitation?.(t);
        return {kind: "invite", label: parsed ? (parsed.relay === "local" ? "An invitation to a session on this computer." : "An invitation to a session on " + parsed.relay.replace(/^wss?:\/\//, "") + ".") : "An invitation."};
      }
      const j = parseJoinAddress(t), P = AP();
      if (j?.kind === "ssh") {
        return {kind: "ssh", label: j.ssh
          ? "An SSH tunnel target (" + j.ssh.target + ", remote port " + (j.ssh.remotePort || LAN_PORT) + "): enter the session's code from the host below."
          : "Enter a valid SSH target such as ssh://host, ssh://user@host, or ssh://user@host:22/48765."};
      }
      if (j?.kind === "address") {
        const addr = j.parsed;
        if (addr.family > 0 || addr.host === "localhost" || addr.host.endsWith(".local") || P?.isTailscaleHost?.(addr.host) || addr.scheme === "ws" || addr.scheme === "wss") {
          return {kind: "address", label: P?.isTailscaleTarget?.(t)
            ? "An address on Tailscale: enter the session's code from the host below."
            : "An address: enter the session's code from the host below."};
        }
      }
      return {kind: null, label: ""};
    }
    // A pairing code: make the reply, show it until the host pastes it, then join through that connection.
    async function joinWithCode(K, d, code, prepare, opened) {
      const ready = await prepare("join");
      if (!ready) return;
      const P = G.WaffleCollabPair || await G.WaffleLazy.need("WaffleCollabPair");
      const a = await P.answer(code);
      if (!d.open) { a.close(); return; }
      const who = a.invite.name || "the host", reply = el("textarea");
      reply.readOnly = true; reply.rows = 4; reply.spellcheck = false; reply.value = a.code;
      const wait = el("p", "Waiting for " + who + " to paste your reply…");
      wait.setAttribute("role", "status");
      // The view changes to the pairing; its actions are Copy reply and Cancel, as before (Cancel stops the pairing,
      // secondary: Enter never does).
      const copy = {label: "Copy reply", role: "alternative", async run() { await copyFrom(copy.button, "Copy reply", a.code); return false; }};
      d.update({body: [K.section("Pairing with " + who, {},
        K.propRow("Your reply", reply, {help: "Send it back to " + who + ". It holds no key and works only with their code."}), wait)],
      actions: [copy, {label: "Cancel", role: "dismiss", variant: "secondary"}]});
      reply.focus(); reply.select();
      let joined = false;
      d.addEventListener("close", () => { if (!joined) { if (S?.pairing === a) leave(true); else a.close(); } }, {once: true});
      await a.ready;
      if (!d.open) return;
      wait.textContent = "Connected to " + who + ". Joining…";
      setPref(PREF_LIVE, true);
      const suite = resolveSuite(a.invite, transportConstants().LEGACY_SUITE);
      if (await begin("join", "pair", a.invite.roomKey, {...ready, host: a.invite.host, salt: a.invite.salt, suite, socket: a.socket, pairing: a, path: a.invite.relayed ? pathPref() : "relay"})) { joined = true; opened("join"); }
    }
    // Share: host this project (through the relay server in Preferences) or join from an invitation. Enter in the
    // invitation or the session code joins; Enter in another field changes nothing; Escape closes.
    function dialogLive(o = {}) {
      const K = G.WaffleUIKit;
      // An invitation the user opened is consent to see the join form; joining turns live sessions on.
      if (!S && !o.invite && pref(PREF_LIVE, false) !== true) {
        const d = openDialog({title: "Live session", body: [el("p", "Turn on live sessions to edit a project together. Nothing is contacted until you start or join a session.")],
          actions: [{label: "Close", role: "dismiss"}, {label: "Turn on live sessions", role: "primary", value: "on", run() { setPref(PREF_LIVE, true); }}]});
        d.done.then(v => { if (v === "on") dialogLive(o); });
        return d;
      }
      if (S) return connectedDialog(K, S);
      let d = null;
      const relay = String(pref(PREF_RELAY, "") || "").trim();
      // An error about one field takes its help's place under it; any other goes to the footer's status line.
      const error = el("span", "", "ui-prop-error");
      error.id = "collab-session-error-" + ++nextError;
      error.setAttribute("role", "alert");
      let invalidField = null;
      const helps = field => [...field?.closest(".ui-prop-row")?.querySelectorAll(":scope > .ui-prop-help") || []];
      const clearError = () => {
        for (const h of helps(invalidField)) h.hidden = false;
        invalidField?.removeAttribute("aria-invalid"); invalidField?.removeAttribute("aria-describedby"); invalidField = null;
        error.remove(); error.textContent = "";
        d?.update({status: null});
      };
      function showError(message, field) {
        clearError();
        if (field) {
          for (const h of helps(field)) h.hidden = true;
          field.closest(".ui-prop-row").append(error);
          field.setAttribute("aria-invalid", "true"); field.setAttribute("aria-describedby", error.id); invalidField = field; field.focus();
          error.textContent = message;
        } else d.update({status: K.statusLine(message, {tone: "danger"})});
      }
      const dialogAbort = new AbortController();
      let starting = false;
      const run = fn => async () => {
        if (starting) return;
        starting = true; clearError();
        try { await fn(); } catch (e) {
          if (e?.name === "AbortError" && !d.open) return;
          if (d.open) showError(e.message); else notify(e.message, "error");
        } finally { starting = false; }
      };
      let owner = G.WaffleProjectSession.capture(host), firstSave;
      const current = () => d.open && owner();
      const save = async () => {
        if (!host.folderProject?.()) firstSave = G.WaffleProjectSession.holdDraft(host);
        try { return await host.saveProject(); }
        finally { firstSave = null; }
      };
      // What begin() takes along, or null: unsaved is the revision that the user joins without saving.
      const prepare = async mode => {
        await G.WaffleLazy?.need?.("WaffleCollabTransport");
        if (!current()) return null;
        const answer = mode === "join" && host.isDirty() ? await saveBeforeJoining(current, save) : "saved";
        if (!answer && d.open) d.close();
        return current() ? {unsaved: answer === "discard" ? authoredRevision() : undefined} : null;
      };
      const opened = mode => { const was = d.open; d.close(); if (was) dialogLive(); else if (mode === "join") notify("Joining…"); };
      // Host. Without a relay server: pairing codes where this window has WebRTC, else this computer only.
      const canPair = typeof G.RTCPeerConnection === "function";
      // Visible on this network (the Waffle app): a listener and an announcement only while hosting.
      const lanName = el("input", null, "ui-field");
      lanName.type = "text"; lanName.maxLength = 63; lanName.value = (host.project()?.name || "").slice(0, 63); lanName.placeholder = "Waffle session";
      const lanRow = K.propRow("Session name", lanName, {help: "Shown to Waffle on this network instead of your name or your computer's. Guests also need the code you'll see."});
      lanRow.hidden = true;
      const visibleRow = K.checkbox("Visible on this network", {onChange: on => { lanRow.hidden = !on; }}), visible = visibleRow.querySelector("input");
      visible.id = "collab-visible";
      const startNow = run(async () => {
        if (!await prepare("start")) return;
        if (visible.checked && lanAvailable()) {
          if (!await explainLocalNetwork() || !d.open) return;
          const T = G.WaffleCollabTransport, code = sessionCode(T.newRoomKey().replace(/-/g, "").slice(0, 16)), salt = T.newSalt(), k = await T.keys(code, salt);
          if (!d.open) return;
          const filters = AP()?.nativeOptions?.(accessPolicy());
          if (filters?.corrupt || filters?.nonCidrAllow) throw Error(filters.reason || "Collaboration access policy cannot be applied to LAN listeners.");
          const lan = await G.WaffleHost.lanStart(k.room, salt, lanName.value.trim() || "Waffle session", {...(filters || {}), proto: transportConstants().PQ_PROTOCOL});
          let ok = false;
          try { ok = d.open && !!await begin("start", "ws://127.0.0.1:" + lan.port, code, {salt, lan: {...lan, code}}); }
          finally { if (!ok) G.WaffleHost.lanStop().catch(() => {}); }
          if (ok) opened("start");
          return;
        }
        if (await begin("start", relay || (canPair ? "pair" : "local"))) opened("start");
      });
      const hostBox = K.section("Host this project", {actions: [quiet("Network and access…", () => openAccessPolicyDialog())]}, el("p", relay
        ? "Guests join with a link, through " + relay + " (directly when their networks allow). Keep this window open while hosting."
        : canPair ? "No relay server is set: guests join with a pairing code, computer to computer, with no server. Set one in Preferences › Collaboration to invite with a link."
        : "No relay server is set, so the session stays between windows on this computer. Set one in Preferences › Collaboration to invite others."),
      ...lanAvailable() ? [visibleRow, lanRow] : [el("p", lanNote())]);
      // Join: one field for whatever the host sent (link, text, host invitation, pairing code).
      const invite = el("textarea", null, "ui-field"), seen = el("span", "", "ui-prop-help");
      invite.rows = 4; invite.maxLength = 64 * 1024; invite.spellcheck = false; invite.autocomplete = "off"; invite.value = o.invite || "";
      invite.placeholder = "https://collab.example.org/join#…";
      seen.setAttribute("aria-live", "polite");
      const inviteRow = K.propRow("Invitation", invite, {help: "Paste the link, text, pairing code, or address (LAN, Tailscale, or ssh://host) from the host."});
      inviteRow.append(seen);
      const codeInput = el("input", null, "ui-field");
      codeInput.type = "text"; codeInput.autocomplete = "off"; codeInput.spellcheck = false; codeInput.placeholder = "ABCD-EFGH-JKMN-PQRS"; codeInput.maxLength = 24;
      const codeRow = K.propRow("Session code", codeInput, {help: "The code the host reads out or sends (16 letters and digits)."});
      codeRow.hidden = true;
      const detect = () => { const what = recognise(invite.value); seen.textContent = what.label; seen.hidden = !what.label; codeRow.hidden = what.kind !== "address" && what.kind !== "ssh"; if (d && joining !== !!invite.value.trim()) d.update({actions: footer()}); return what; };
      invite.addEventListener("input", () => { if (invalidField === invite) clearError(); detect(); });
      const joinNow = run(async () => {
        const what = detect();
        if (!what.kind) { showError(invite.value.trim() ? "Not recognised. Paste the whole link, text or pairing code from the host." : "Paste the link, text or pairing code from the host.", invite); return; }
        if (what.kind === "reply") { showError(what.label, invite); return; }
        if (what.kind === "address" || what.kind === "ssh") {
          const url = addressUrl(invite.value), code = sessionCode(codeInput.value);
          if (!url) { showError(what.kind === "ssh" ? "Enter a valid SSH target such as ssh://dgx or ssh://user@host:22/48765." : "That address isn't complete: host:port, for example 192.168.1.20:" + LAN_PORT + ".", invite); return; }
          const verdict = checkTarget(url);
          if (!verdict.allowed) { showError(verdict.reason, invite); return; }
          if (code.replace(/-/g, "").length < 16) { showError("Enter the 16-character session code from the host.", codeInput); return; }
          const info = await lanInfo(url, dialogAbort.signal);
          if (!G.WaffleCollabTransport) await G.WaffleLazy.need("WaffleCollabTransport");
          if (!current()) return;
          let suite;
          try { suite = resolveSuite({protocol: info.proto}, transportConstants().LEGACY_SUITE); }
          catch (e) { showError(e.message, invite); return; }
          const ready = await prepare("join");
          if (!ready) return;
          setPref(PREF_LIVE, true);
          if (await begin("join", url, code, {...ready, salt: info.salt, host: info.host, suite})) opened("join");
          return;
        }
        await G.WaffleLazy?.need?.("WaffleCollabTransport");
        if (what.kind === "host") { if (acceptHostInvite(invite.value)) d.close(); else showError("That host invitation is incomplete. Copy it again.", invite); return; }
        if (what.kind === "offer") { await joinWithCode(K, d, invite.value, prepare, opened); return; }
        const parsed = G.WaffleCollabTransport.parseInvitation(invite.value);
        if (!parsed) { showError("Paste the complete invitation link or text from the host.", invite); return; }
        let suite;
        try { suite = resolveSuite(parsed, transportConstants().LEGACY_SUITE); }
        catch (e) { showError(e.message, invite); return; }
        if (parsed.relay !== "local") {
          const verdict = checkTarget(parsed.relay);
          if (!verdict.allowed) { showError(verdict.reason, invite); return; }
        }
        const ready = await prepare("join");
        if (!ready) return;
        setPref(PREF_LIVE, true);
        if (await begin("join", parsed.relay, parsed.roomKey, {...parsed, suite, ...ready})) opened("join");
      });
      invite.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!codeRow.hidden && !codeInput.value) codeInput.focus(); else joinNow(); } });
      codeInput.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); joinNow(); } });
      codeInput.addEventListener("input", () => { if (invalidField === codeInput) clearError(); });
      // Sessions announced on this network: choosing one fills in its address; the code is asked for.
      const nearby = K.chips([], "Sessions on this network"), nearbyState = el("p", "");
      nearbyState.setAttribute("aria-live", "polite");
      nearbyState.hidden = nearby.hidden = true;
      const find = quiet("Find sessions on this network", async () => {
        if (!await explainLocalNetwork() || !d.open) return;
        find.disabled = true; nearbyState.hidden = nearby.hidden = false; nearbyState.textContent = "Looking…"; nearby.replaceChildren();
        try {
          const found = (await G.WaffleHost.lanBrowse({includeTailscale: accessPolicy().includeTailscale}))?.sessions || [];
          nearbyState.textContent = found.length ? "Choose one, then enter its code:" : "No shared sessions found on this network. You can type the host's address instead.";
          nearby.replaceChildren(...found.slice(0, 20).map(f => {
            const addr = lanHostPort(f.address, f.port);
            return button(f.name + " — " + addr, () => { invite.value = addr; detect(); codeInput.focus(); }, {cls: "collab-chip"});
          }));
          nearby.querySelector("button")?.focus();
        } catch (e) { nearbyState.textContent = e.message; }
        finally { find.disabled = false; }
      });
      const joinBox = K.section("Join a session", {actions: lanAvailable() ? [find] : []}, inviteRow, codeRow, nearbyState, nearby);
      // Without an invitation: a relay and room key typed by hand (tests, local networks).
      const url = el("input", null, "ui-field"), key = el("input", null, "ui-field");
      url.type = "url"; url.placeholder = "wss://collab.example.org (empty: this computer)"; url.value = relay;
      key.type = "text"; key.autocomplete = "off"; key.spellcheck = false; key.placeholder = "Room key"; key.setAttribute("aria-label", "Room key");
      const gen = button("Generate", async () => { await G.WaffleLazy?.need?.("WaffleCollabTransport"); key.value = G.WaffleCollabTransport.newRoomKey(); key.select(); });
      const go = mode => run(async () => {
        const u = url.value.trim() || "local";
        if (u !== "local" && !relayAddress(u)) { showError("Enter a ws:// or wss:// relay address, or leave it empty to use this computer.", url); return; }
        if (u !== "local") {
          const verdict = checkTarget(u);
          if (!verdict.allowed) { showError(verdict.reason, url); return; }
        }
        const ready = await prepare(mode);
        if (!ready) return;
        if (await begin(mode, u, key.value, {...ready, manual: true})) opened(mode);
      });
      const manual = K.section("Use a room key instead", {collapsible: true, open: false},
        K.propRow("Relay server", url), K.propRow("Room key", K.fieldWith(key, gen), {help: "Share it privately. Anyone with it can join and edit. It is never saved."}),
        buttonRow(button("Start with this key", go("start")), button("Join with this key", go("join"))));
      // The main action is the one the person came for: Join once there is an invitation, else Start. Enter in a field is
      // the field's own.
      const start = {label: "Start session", default: false, run: () => { startNow(); return false; }}, join = {label: "Join session", default: false, run: () => { joinNow(); return false; }};
      let joining = null;
      const footer = () => {
        joining = !!invite.value.trim(); start.role = joining ? "alternative" : "primary"; join.role = joining ? "primary" : "alternative";
        return [start, join, {label: "Close", role: "dismiss"}];
      };
      detect();
      d = openDialog({title: "Live session", body: [nameRow(K), ...o.invite ? [joinBox, hostBox] : [hostBox, joinBox], manual],
        actions: footer(), initialFocus: () => o.invite ? invite : start.button});
      const off = host.on("replace", detail => {
        // A first save adopts new objects from its folder in the same session and draft.
        if (detail?.sameProject && firstSave && firstSave()?.id === host.activeProjectId() && host.folderProject()) {
          owner = G.WaffleProjectSession.capture(host);
          firstSave = null;
        } else d.close();
      });
      d.addEventListener("close", () => { dialogAbort.abort(); off(); }, {once: true});
      return d;
    }
    // An invitation link opened in a browser (#atrium=1&… to join, #atrium-host=1&… to become a host on
    // a private relay): act on it, and drop the secret from the address bar and history at once.
    function joinFromLink(hash) {
      if (G.WaffleProjectWindowClient?.isMirror?.()) return false;
      const text = String(hash || "");
      if (!/^#?atrium(-host)?=1&/.test(text)) return false;
      try { G.history?.replaceState?.(null, "", G.location.pathname + G.location.search); } catch { /* not a page */ }
      const link = G.location ? G.location.origin + G.location.pathname + "#" + text.replace(/^#/, "") : text;
      if (/^#?atrium-host=1&/.test(text)) G.WaffleLazy?.need?.("WaffleCollabTransport")?.then?.(() => acceptHostInvite(link));
      else dialogLive({invite: link});
      return true;
    }
    // A host invitation sets the relay server and this person's host token (one person, revocable).
    function acceptHostInvite(text) {
      const h = G.WaffleCollabTransport?.parseHostInvitation(text);
      if (!h) return false;
      setPref(PREF_RELAY, h.relay); setHostInvite(h); setPref(PREF_LIVE, true);
      notify("You can now host live sessions on " + h.relay + (h.name ? " as " + h.name : "") + ". Share › Start session.");
      return true;
    }

    function bindGroupLibrary(handlers) {
      const session = S;
      if (!session?.t) throw Error("Start or join a live session first.");
      session.groupChannel?.ended();
      session.groupChannel = handlers;
      return {
        send(body) { if (S === session && session.groupChannel === handlers && session.connection === "open") return session.t.send("group-library", body); },
        close() { if (session.groupChannel === handlers) delete session.groupChannel; }
      };
    }

    return {bindGroupLibrary, active, begin, leave, undo, guardObjects, objectsBlocked, lockedIds, historyAvailability, peers, reviewWarning, prepareRestore, follow: setFollow, dialog: dialogLive, joinFromLink, testRelay, testRelayStatus, recognise, addressUrl, session: () => S, flush: settle, onSessionChange: fn => { if (typeof fn !== "function") return () => {}; sessionListeners.add(fn); return () => sessionListeners.delete(fn); }};
  })();

  // ------------------------------------------------------------------ wiring
  const ACTIONS = [
    ["collab-status", () => statusDialog()],
    ["collab-live", () => Live.dialog()],
    ["collab-ask", () => {
      const id = host.currentId(), M = L()?.manager(), who = M?.owner(id)?.name;
      if (!who) { notify("No one else is editing this document."); return; }
      lockAction(M, () => M.ask(id), () => notify("Asked " + (M.owner(id)?.name || who)));
    }],
    ["collab-release", () => {
      const id = host.currentId(), M = L()?.manager();
      if (!M) { notify("Document locking is off."); return; }
      lockAction(M, () => M.release(id), r => notify(r ? "Released the lock" : "You don't hold this document's lock"));
    }]
  ];
  function attach(h) {
    if (host) return;
    host = h;
    attachPeople();
    for (const [id, fn] of ACTIONS) h.registerAction?.(id, fn);
    L()?.on(onLock);
    h.on?.("change", soon); h.on?.("document", soon);
    const watch = new MutationObserver(() => { if (!painting) soon(); });
    for (const id of ["document-tabs", "documents"]) { const n = document.getElementById(id); if (n) watch.observe(n, {childList: true}); }
    G.WafflePower?.onChange?.(soon);
    if (G.WafflePrefs?.registerPage) prefsPage(G.WafflePrefs); else G.WaffleLazy?.need?.("WafflePrefs").then(prefsPage, () => {});
    G.addEventListener?.("pagehide", () => Live.leave(true));
    if (/^#atrium(-host)?=1&/.test(G.location?.hash || "")) Live.joinFromLink(G.location.hash);
    soon();
  }
  if (G.document) G.WaffleNavCommon.ready(attach);
  // start(relay, roomKey?, {salt}?) -> {room, peer, host, salt, link, text}: the invitation to share.
  // join(relay, roomKey, {host, salt}) or join(invitation link or text).
  async function join(a, b, c) {
    if (b === undefined) {
      const current = G.WaffleProjectSession.capture(host);
      await G.WaffleLazy?.need?.("WaffleCollabTransport");
      if (!current()) return;
      const parsed = G.WaffleCollabTransport.parseInvitation(a);
      if (!parsed) throw Error("That is not a Waffle invitation.");
      const suite = resolveSuite(parsed, transportConstants().LEGACY_SUITE);
      return Live.begin("join", parsed.relay, parsed.roomKey, {...parsed, suite});
    }
    return Live.begin("join", a, b, c);
  }
  G.WaffleCollabLive = Object.freeze({bindGroupLibrary: Live.bindGroupLibrary, active: () => Live.active(), undo: (redo, opts) => opts ? Live.undo(redo, opts) : Live.undo(redo).handled, guardObjects: Live.guardObjects, objectsBlocked: Live.objectsBlocked, historyAvailability: Live.historyAvailability, reviewWarning:Live.reviewWarning, prepareRestore: Live.prepareRestore, flush: Live.flush,
    start: (url, key, o) => Live.begin("start", url, key, o), join,
    leave: () => Live.leave(), peers: () => Live.peers(), follow: id => Live.follow(id), session: () => Live.session(), dialog: o => Live.dialog(o), joinFromLink: h => Live.joinFromLink(h),
    recognise: t => Live.recognise(t), addressUrl: t => Live.addressUrl(t), testConnection: url => Live.testRelay(url),
    accessPolicy: () => accessPolicy(), accessPolicyDialog: o => openAccessPolicyDialog(o)});
  const liveOverrides = {
    liveActive: () => Live.active(),
    guardObjects: (ids, opts) => Live.guardObjects(ids, opts),
    objectsBlocked: ids => Live.objectsBlocked(ids),
    lockedIds: () => Live.lockedIds(),
    undo: (redo, opts) => Live.undo(redo, opts),
    historyAvailability: () => Live.historyAvailability(),
    flush: () => Live.flush(),
    leave: (immediate, moved) => Live.leave(immediate, moved),
    onSessionChange: fn => Live.onSessionChange(fn),
    reviewWarning: project => Live.reviewWarning(project)
  };
  const existingCollab = G.WaffleKernelHost.get("collab");
  const collabService = typeof L()?.composeCollabService === "function"
    ? L().composeCollabService(liveOverrides)
    : Object.freeze({...(existingCollab || {}), ...liveOverrides, syncPoursExcluded: true});
  G.WaffleKernelHost.provide("collab", collabService);
  return Object.freeze({paintBadges, paintBar, statusDialog, accessPolicyDialog: openAccessPolicyDialog, people, live: G.WaffleCollabLive});
})();
