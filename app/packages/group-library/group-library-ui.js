"use strict";
globalThis.WaffleGroupLibraryUI = (() => {
  const G = globalThis, Core = G.WaffleGroupLibrary, Local = G.WaffleGroupLocal;
  const WaffleI18n = G.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  const t = WaffleI18n.define({
    "group.naming.name": "Naming conventions",
    "group.naming.propose": "Propose naming conventions…",
    "group.naming.proposeTitle": "Propose naming conventions",
    "group.naming.source": "Project naming styles, dictionary and choices",
    "group.naming.update": "Update naming conventions",
    "group.naming.history": "Naming conventions history",
    "group.naming.current": "Installed naming conventions",
    "group.naming.incoming": "Proposed naming conventions",
    "group.naming.choose": "Naming conventions to keep",
    "group.naming.empty": "No shared styles, choices or dictionary words.",
    "group.naming.nothing": "The project has no naming conventions to propose.",
    "group.naming.rail": "Rail spelling",
    "group.naming.activeLow": "Active-low spelling",
    "group.naming.pair": "Pair spelling",
    "group.naming.bus": "Bus spelling",
    "group.naming.case": "Capitalisation",
    "group.naming.case.upper": "Capitals (USB_DP)",
    "group.naming.case.mixed": "Mixed (Usb_Dp)",
    "group.naming.forget": "Forgotten styles",
    "group.naming.lone": "Lone _N suffix",
    "group.naming.lone.low": "Active low",
    "group.naming.lone.pair": "Negative line of a pair",
    "group.naming.rs485": "RS-485 positive line",
    "group.naming.stems.rail": "Rail words",
    "group.naming.stems.ground": "Ground words",
    "group.naming.stems.clock": "Clock words",
    "group.naming.never.rail": "Excluded rail words",
    "group.naming.never.pair": "Excluded pair styles",
    "group.naming.never.bus": "Excluded bus stems",
    "group.naming.never.kinds": "Excluded suggestion types"
  });
  const K = () => G.WaffleUIKit, el = (tag, cls, text) => K().el(tag, cls, text);
  let sharing, view, pendingConnect = null;
  const project = ctx => ctx.currentProject ? ctx.currentProject() : ctx.project;
  function captureProject(ctx) {
    const owner = project(ctx), host = G.WaffleNavHost;
    if (host?.project && host.project() === owner) return G.WaffleProjectSession.capture(host, {revision: true});
    const revision = ctx.revision?.();
    return () => project(ctx) === owner && ctx.revision?.() === revision;
  }
  function displayName(name) {
    if (name !== undefined) {
      name = String(name).trim();
      if (!name) throw Error("Enter your display name for the revision history.");
      G.WaffleKernelHost.setPref("collab.displayName", name);
      return name;
    }
    const pref = String(G.WaffleKernelHost.pref("collab.displayName", "") || "").trim();
    if (pref) return pref;
    try { return String(JSON.parse(localStorage.getItem("atrium.group-member.v1"))?.name || "").trim(); } catch { return ""; /* silent: optional-cache */ }
  }
  const keyText = id => id.slice("member-".length).match(/.{1,8}/g).join(" ");
  // A signer: who, the signing key (and any it replaced) as the detail, the identity state as a badge.
  function signerRow(identity, decision = false) {
    const {status, name, id} = identity;
    const states = {local: ["This record is stored on this device only"], unsigned: ["Older unsigned record. Its author cannot be verified", "warning"],
      changed: ["This name has a different signing key", "danger"], renamed: ["This key previously used the name “" + (identity.knownName || "") + "”", "warning"],
      new: ["First signature from this member", "warning"], known: ["Recognised signing key", "success"]};
    const row = K().row({title: (decision ? "Review decision by " : "") + name, detail: status === "unsigned" || status === "local" ? null : " ",
      meta: K().badge(...states[status]), role: "listitem"});
    const detail = row.querySelector(".ui-row-detail");
    if (detail) {
      // Signing keys are fingerprints, so they keep the code face.
      detail.replaceChildren("Signing key ", el("code", "ui-code", keyText(id)));
      for (const oldKey of identity.previousKeys || []) detail.append(" · Previous signing key ", el("code", "ui-code", keyText(oldKey)));
    }
    return row;
  }
  const historyName = (group, event) => {
    const {status, name} = group.identityStatus(event);
    if (status === "local") return name + " (local only)";
    if (status === "unsigned") return name + " (unsigned)";
    return name + " · " + event.author.id.slice(7, 19) + (status === "known" ? "" : " (identity to review)");
  };
  // A text field or box with its length limit; rows > 1 makes the box (three lines for a change summary).
  const makeInput = (label, max, {value = "", rows = 1} = {}) => {
    const input = rows > 1 ? el("textarea", "ui-field") : K().field({label});
    input.setAttribute("aria-label", label); input.maxLength = max; input.value = value;
    if (rows > 1) input.rows = rows;
    return input;
  };
  const option = (select, caption, value) => select.add(new Option(caption, value));
  const nameOf = e => e?.kind === "naming" ? t("group.naming.name") : e?.def?.name || e?.component || "Component";
  const author = e => e.author.publicKey ? e.author.name : e.author.name + (e.localOnly ? " (local only)" : " (unsigned)");
  const label = e => "rev " + e.rev + " · " + author(e);
  const time = e => WaffleNavCommon.when(e.at, {full: true});
  const note = s => el("p", null, s);
  const LOCAL_ONLY = "This browser cannot store a signing key. This revision will stay on this device.";
  // A failure about the whole action goes to the dialog's footer status; the dialog stays open.
  const fail = (d, e) => { d.update({status: K().statusLine(e.message, {tone: "danger"})}); return false; };
  function cancelConnect() {
    if (!pendingConnect) return;
    pendingConnect.cancelled = true;
    pendingConnect = null;
  }
  function stopSharing() {
    cancelConnect();
    if (!sharing) return;
    const old = sharing; sharing = null; old.off(); old.transport.close(); old.sync.close(); view?.refresh();
  }
  function sharingProtocol() {
    let transport;
    const sync = G.WaffleGroupSync.create({current: Local.current,
      accept: (info, items, from) => Local.edit(info, group => group.receive(items), from),
      send: body => transport?.send(body), offered: () => view?.refresh(),
      error: message => { if (view) view.report(message); else G.WaffleNavHost?.info?.(message); }});
    const channel = {sync, handlers: {receive: sync.receive, opened: sync.refresh, offline: sync.disconnect,
      left: sync.left, ended: stopSharing, state(s, detail) {
        if (!["open", "connecting", "offline", "error", "ended"].includes(s)) return;
        channel.status = s === "error" ? String(detail || s) : s; view?.refresh();
      }},
      attach(t) {
        transport = t; channel.transport = t;
        channel.off = Local.onChange((id, added, from) => { if (added && sync.selected() === id) sync.announce(from); }); sharing = channel;
      }};
    return channel;
  }
  function session() {
    if (sharing) return sharing.sync;
    if (pendingConnect) throw Error("Stop the current library connection first.");
    const live = G.WaffleCollabLive;
    if (!live?.session()?.t) throw Error("Start or join a live session first.");
    const channel = sharingProtocol();
    channel.attach(live.bindGroupLibrary(channel.handlers)); return channel.sync;
  }
  function loadHostTransport() {
    if (!G.WaffleCollabTransport || (!G.WaffleCollabCryptoPQ && G.WaffleCollabTransport.registerSuite))
      return G.WaffleLazy.need("WaffleCollabCryptoPQ");
  }
  async function libraryRoom(info, raw) {
    if (pendingConnect || sharing) throw Error("Stop the current library connection first.");
    const owner = view?.dialog || null;
    const attempt = {cancelled: false, dialog: owner};
    pendingConnect = attempt;
    const cancelled = () => attempt.cancelled || (pendingConnect === attempt && owner && (!owner.open || view?.dialog !== owner));
    let channel = null;
    try {
      let invite = null;
      if (!raw) {
        if (!info) throw Error("Choose a group library or paste an invitation.");
        const loading = loadHostTransport();
        if (loading) await loading;
      } else {
        if (!G.WaffleCollabTransport) await G.WaffleLazy.need("WaffleCollabTransport");
        if (cancelled() || sharing) return null;
        invite = G.WaffleGroupSync.parseInvitation(raw);
        info = invite.info;
        const pqSuite = G.WaffleCollabTransport.constants.PQ_SUITE;
        const loading = invite.suite === pqSuite ? loadHostTransport() : null;
        if (loading) await loading;
      }
      if (cancelled() || sharing) return null;
      await Local.edit(info, () => {});
      if (cancelled() || sharing) return null;
      channel = sharingProtocol();
      const transport = await G.WaffleGroupSync.room(info, invite, channel.handlers, {cancelled});
      if (!transport || cancelled() || sharing) {
        transport?.close();
        channel.sync.close();
        return null;
      }
      channel.room = true; channel.attach(transport);
      if (pendingConnect === attempt) pendingConnect = null;
      channel.sync.select(info.id); transport.drain();
      return info;
    } catch (e) {
      channel?.sync.close();
      throw e;
    } finally {
      if (pendingConnect === attempt) pendingConnect = null;
    }
  }
  async function saveGit(ctx, group, archive = false) {
    const files = Core.gitFiles(group);
    if (!archive && typeof G.showDirectoryPicker === "function") {
      const dir = await G.showDirectoryPicker({id: "atrium-group-git", mode: "readwrite"});
      for (const file of files) {
        const parts = file.name.split("/"), filename = parts.pop();
        let folder = dir;
        for (const part of parts) folder = await folder.getDirectoryHandle(part, {create: true});
        let existing;
        try { existing = await folder.getFileHandle(filename); } catch (e) { if (e.name !== "NotFoundError") throw e; }
        if (existing) {
          if (await (await existing.getFile()).text() !== file.data) throw Error("A Git library file differs on disk. Read the checkout before saving again.");
          continue;
        }
        const handle = await folder.getFileHandle(filename, {create: true}), writer = await handle.createWritable();
        await writer.write(file.data); await writer.close();
      }
      return "Git files saved in the selected checkout.";
    }
    const zip = G.WaffleZip;
    return await ctx.exportFile("group-library-git.zip", zip.create(files)) ? "Extract the Git files in your checkout, then commit them with Git." : "";
  }
  function chooseCheckout() {
    return new Promise(resolve => {
      const input = el("input"); input.type = "file"; input.multiple = true; input.setAttribute("webkitdirectory", ""); input.hidden = true;
      const finish = files => { input.remove(); resolve(files); };
      input.onchange = () => finish([...input.files].map(f => ({name: f.webkitRelativePath, size: f.size, text: () => f.text()})));
      input.oncancel = () => finish([]); document.body.append(input); input.click();
    });
  }
  function proposalDialog(ctx, info, author, done) {
    const group = Local.current(info.id), p = project(ctx), current = captureProject(ctx);
    const defs = p.library.filter(d => !d.mirrorOf);
    const part = K().select([], {label: "Project component"}), stage = K().select([], {label: "Lifecycle after approval"});
    const noteInput = makeInput("Change summary", 240, {rows: 3});
    const sources = new Map();
    for (const def of defs) { const k = "add:" + def.id; sources.set(k, def); option(part, def.name, k); }
    for (const def of group.library().defs) { const k = "remove:" + def.id; sources.set(k, def); option(part, "Remove " + def.name, k); }
    const STAGES = {draft: "Draft", review: "In review", released: "Released", deprecated: "Deprecated", obsolete: "Obsolete"};
    for (const state of Core.states) option(stage, STAGES[state] || state, state);
    // The component's basis is the help line under it; a basis that cannot be found is that field's error.
    const component = K().propRow("Project component", part, {help: " "}), base = component.lastChild;
    function picked() {
      const def = sources.get(part.value); if (!def) return;
      const removing = part.value.startsWith("remove:");
      stage.disabled = removing; stage.value = Core.states.includes(def.state) ? def.state : "draft";
      try {
        const parent = removing ? group.heads.get(def.id) : group.baseFor(def, author.id).key;
        base.className = "ui-prop-help"; base.textContent = parent ? "Based on " + label(group.events.get(parent)) : "New component proposal";
      } catch (e) { base.className = "ui-prop-error"; base.textContent = e.message; }
    }
    part.onchange = picked;
    const submit = async d => {
      try {
        const def = sources.get(part.value), removing = part.value.startsWith("remove:");
        if (!def) throw Error("Choose a project component.");
        const basis = removing ? {component: def.id, key: group.heads.get(def.id)} : group.baseFor(def, author.id);
        const options = {component: basis.component, project: p, state: stage.value, parents: basis.key ? [basis.key] : [],
          author, note: noteInput.value.trim() || (removing ? "Remove " : "Propose ") + def.name};
        await Local.edit(info, g => {
          if (!removing && (!current() || !p.library.includes(def))) throw Error("The project component changed. Open the proposal again.");
          return g.propose(removing ? null : def, options);
        });
        done();
      } catch (e) { return fail(d, e); }
    };
    picked();
    G.WaffleShell.dialog({title: "Propose a component revision", labelWidth: 120,
      body: [author.localOnly && note(LOCAL_ONLY), component, K().propRow("Lifecycle after approval", stage), K().propRow("Change summary", noteInput)],
      status: sources.size ? undefined : "The project has no components to propose.",
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Submit proposal", role: "primary", disabled: !sources.size, run: submit}]});
  }
  function attribution(def) {
    const source = def?.source;
    return [source, source?.footprint].filter(Boolean).map(s => {
      const a = s.attribution || s;
      return [a.credit, a.licence || a.license, a.licenceUrl, a.sourceUrl].filter(Boolean).join(" · ");
    }).filter((v, i, all) => v && all.indexOf(v) === i).join(" / ");
  }
  // The conventions as read-only property rows under a quiet heading, or the line saying there are none.
  function namingSummary(c, heading) {
    const rows = [];
    const labels = {
      rail: t("group.naming.rail"), activeLow: t("group.naming.activeLow"), pair: t("group.naming.pair"), bus: t("group.naming.bus"),
      case: t("group.naming.case"), forget: t("group.naming.forget"), lone: t("group.naming.lone"), rs485: t("group.naming.rs485"),
      "stems.rail": t("group.naming.stems.rail"), "stems.ground": t("group.naming.stems.ground"), "stems.clock": t("group.naming.stems.clock"),
      "never.rail": t("group.naming.never.rail"), "never.pair": t("group.naming.never.pair"), "never.bus": t("group.naming.never.bus"),
      "never.kinds": t("group.naming.never.kinds")
    };
    const add = (key, value) => rows.push(K().propRow(labels[key], String(value)));
    for (const [key, value] of Object.entries(c.keep || {})) add(key, key === "case" ? (value.id || value) === "upper" ? t("group.naming.case.upper") : t("group.naming.case.mixed") : value.id || value);
    if (c.forget?.length) add("forget", c.forget.map(k => labels[k]).join(", "));
    for (const field of ["stems", "never"]) for (const [key, values] of Object.entries(c[field] || {})) add(field + "." + key, values.join(", "));
    if (c.loneN) add("lone", t(c.loneN === "pair" ? "group.naming.lone.pair" : "group.naming.lone.low"));
    if (c.rs485) add("rs485", c.rs485);
    return K().section(heading, {quiet: rows.length > 0}, ...rows.length ? rows : [K().empty({text: t("group.naming.empty")})]);
  }
  function namingProposalDialog(ctx, info, author, done) {
    const p = project(ctx), proposals = G.WaffleNetIntentIndex, data = proposals.groupProposal(p);
    const prior = Local.current(info.id).library().naming, noteInput = makeInput("Change summary", 240, {rows: 3});
    const submit = async d => {
      try {
        if (project(ctx) !== p || G.WaffleLibraryStore.canonical(proposals.groupProposal(p)) !== G.WaffleLibraryStore.canonical(data)) {
          throw Error("The project naming conventions changed. Open the proposal again.");
        }
        await Local.edit(info, g => g.proposeConventions(data,
          {author, parents: prior ? [prior.key] : [], note: noteInput.value.trim() || t("group.naming.update")}));
        done();
      } catch (e) { return fail(d, e); }
    };
    const empty = !prior && !Object.keys(data).length;
    G.WaffleShell.dialog({title: t("group.naming.proposeTitle"), labelWidth: 120,
      body: [author.localOnly && note(LOCAL_ONLY), namingSummary(data, t("group.naming.source")), K().propRow("Change summary", noteInput)],
      status: empty ? t("group.naming.nothing") : undefined,
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Submit proposal", role: "primary", disabled: empty, run: submit}]});
  }
  function reviewDialog(info, key, who, done, history = false) {
    const group = Local.current(info.id);
    const rev = group.events.get(key), first = group.events.get(rev.parents[0]);
    const review = history ? {ours: first, target: rev} : group.preview(key);
    const naming = rev.kind === "naming";
    const caption = history ? (naming ? t("group.naming.history") : "Component history · " + nameOf(rev)) :
      (review.conflict ? "Merge review" : "Review proposal") + " · " + nameOf(rev);
    const body = [], before = review.ours?.def || {}, after = rev.def || {};
    if (rev.note) body.push(note(rev.note));
    if (review.rival) body.push(note("Versions from " + (review.base ? label(review.base) : "separate additions") + ". Comparing " + label(review.ours) + " with " + label(rev) + "."));
    if (naming) {
      if (review.ours) body.push(namingSummary(review.ours.conventions, t("group.naming.current")));
      body.push(namingSummary(rev.conventions, t("group.naming.incoming")));
    } else {
      if (!rev.def) body.push(note("This proposal removes the component from the group library. Placed project copies keep their definition."));
      body.push(G.WaffleLibraryDiff.visualChanges(before, after));
      const credit = attribution(after), previous = attribution(before);
      if (credit) body.push(note("Source attribution · " + credit));
      if (previous && previous !== credit) body.push(note("Previous source attribution · " + previous));
      const compared = new Set(["id", "rev", "symbol", "footprint", "model3d", "name", "prefix", "value", "category", "description", "state", "parameters"]);
      const other = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => !compared.has(k) &&
        G.WaffleLibraryStore.canonical(before[k]) !== G.WaffleLibraryStore.canonical(after[k]));
      if (other.length) body.push(note("Changed component fields · " + other.join(", ")));
    }
    const identityChecks = review.identities || [], authorStatus = group.identityStatus(rev);
    const signers = (identityChecks.length ? identityChecks : [authorStatus]).map(identity => signerRow(identity));
    if (history?.kind === "decision") signers.push(signerRow(group.identityStatus(history), true));
    const signatures = K().section("Signatures", {}, K().list(signers, {label: "Signatures", role: "list"}));
    body.push(signatures);
    if (history) return G.WaffleShell.dialog({title: caption, meta: label(rev) + " · " + time(rev), size: "large", labelWidth: 120, body});
    let choice, checked = false, d = null;
    const approve = {label: review.rival ? "Approve merge" : "Approve for my library", role: "primary", run: d => resolve(d, "approved")};
    // Approve waits for the merge choice and the identity check; the footer says which.
    const waiting = () => review.conflict && !choice ? "Choose what to keep in the merge to approve it." :
      identityChecks.length && !checked ? "Confirm the author's identity to approve." : null;
    const updateApproval = () => { approve.button.disabled = !!waiting(); d.update({status: waiting()}); };
    const resolve = async (d, vote) => {
      try {
        const author = await who();
        await Local.edit(info, g => g.decide({...review, confirmedIdentities: checked}, vote, author, choice));
        done();
      } catch (e) { return fail(d, e); }
    };
    // The identity check sits under the signers it confirms.
    if (identityChecks.length) signatures.append(K().checkbox(identityChecks.some(a => a.status === "unsigned") ?
      "I reviewed the author information, including the unsigned history." : "I checked the signing key with the author.",
    {onChange: on => { checked = on; updateApproval(); }}));
    if (review.conflict) body.push(K().section(naming ? t("group.naming.choose") : "Component to keep in the merge", {},
      K().radioGroup([["ours", review.ours], ["theirs", rev]].map(([value, r]) => ({value, label: label(r) + " · " + r.note})),
        {label: naming ? t("group.naming.choose") : "Component to keep in the merge", onChange: value => { choice = value; updateApproval(); }})));
    approve.disabled = !!waiting();
    return d = G.WaffleShell.dialog({title: caption, meta: label(rev) + " · " + time(rev), size: "large", labelWidth: 120, body, status: waiting(),
      actions: [{label: "Decline for my library", run: d => resolve(d, "declined")}, {label: "Cancel", role: "dismiss"}, approve]});
  }

  async function dialog(ctx, initial, {onChoose, onClose} = {}) {
    if (view?.dialog.open) { view.dialog.focus(); return view.dialog; }
    await Local.restore();
    const memberName = makeInput("Display name", 80, {value: displayName()});
    memberName.onchange = () => { const v = memberName.value.trim(); if (v) displayName(v); };
    const who = () => Local.member(displayName(memberName.value));
    let d = null, chosen = initial || Local.libraries()[0]?.id, limit = 40, loading = 0;
    // The group libraries: a list under its own heading, whose + names a new one in place.
    // A press, Enter or Space picks a library: the dialog shows it, and the chosen row keeps the focus.
    const libraries = K().list([], {label: "Group libraries", onSelect: row => {
      if (chosen === row.dataset.key) return;
      chosen = row.dataset.key; limit = 40;
      refresh().then(() => libraries.querySelector("[aria-selected=true]")?.focus());
    }});
    const empty = K().empty({text: "No group libraries yet. Create one, or import a bundle, a Git checkout or an invitation under Share."});
    const create = K().iconButton("plus", "New group library", {size: "sm", run: async () => {
      empty.hidden = true;
      const row = K().row({title: "Group library " + (Local.libraries().length + 1)});
      libraries.append(row);
      const name = await K().nameRow(row, {label: "Group library name"});
      if (!name) { row.remove(); empty.hidden = libraries.childElementCount > 0; create.focus(); return; }
      await run(async () => { const info = {id: "group-" + G.Waffle.id(), name}; await Local.edit(info, () => {}); chosen = info.id; });
      // The refresh rebuilt the rows: the new library, now chosen, takes the focus.
      libraries.querySelector("[aria-selected=true]")?.focus();
    }});
    const fingerprint = note("");
    const myKey = K().section("My signing key", {collapsible: true, open: false}, fingerprint);
    myKey.ontoggle = async () => {
      if (!myKey.open || fingerprint.textContent) return;
      try {
        const me = await Local.member("");
        fingerprint.textContent = me.localOnly ? "This browser stores your revisions on this device only." : keyText(me.id);
      }
      catch (e) { report(e.message, "danger"); }
    };
    const proposals = K().list([], {label: "Proposals", role: "list"}), history = K().list([], {label: "Revision history", role: "list"});
    const proposeActions = [K().button("Propose revision…", {variant: "quiet", size: "sm", run: () => propose(proposalDialog)}),
      K().button(t("group.naming.propose"), {variant: "quiet", size: "sm", run: () => propose(namingProposalDialog)})];
    const none = K().empty({text: "No proposals awaiting your review."});
    const pending = K().section("Proposals", {actions: proposeActions}, proposals, none), log = K().section("Revision history", {}, history);
    // Share: the bundle and Git exchanges act on the whole section, on its heading row. The live-session commands
    // (and the groups a session offers) are rows of small buttons under the sentence, as the library-only session's
    // are under the invitation.
    const sharingStatus = note(""), sessionRows = K().toolbar([], {label: "Live session"}), offerRows = K().toolbar([], {label: "Groups in this session"});
    const roomRows = K().toolbar([], {label: "Library-only session"});
    const invitation = el("textarea", "ui-field"); invitation.setAttribute("aria-label", "Group library invitation"); invitation.rows = 4; invitation.spellcheck = false;
    const room = K().section("Library-only session", {collapsible: true, open: false}, K().propRow("Group library invitation", invitation), roomRows);
    const share = K().section("Share", {actions: [el("span")]}, sharingStatus, sessionRows, offerRows), shareActions = share.querySelector(".ui-section-actions");
    const body = [K().section("Local copy", {}, K().section("Group libraries", {quiet: true, actions: [create]}, libraries, empty), K().propRow("Display name", memberName)), myKey,
      pending, log, share, room];
    // A message from an action (a result, or why it failed) in the footer status.
    function report(message, tone) { d?.update({status: message ? K().statusLine(message, {tone}) : null}); return true; }
    async function run(fn) {
      try { report(""); await fn(); await refresh(); }
      catch (e) { if (e.name !== "AbortError") report(e.message, "danger"); }
    }
    const propose = open => run(async () => {
      const info = Local.current(chosen).info, current = captureProject(ctx), author = await who();
      if (d.open && chosen === info.id && current()) open(ctx, info, author, refresh);
    });
    async function add(group) {
      await Local.edit(group.info, copy => copy.receive([...group.events.values()])); chosen = group.info.id;
    }
    function refreshShare(g) {
      const click = (name, fn, variant) => K().button(name, {size: "sm", variant, run: () => run(fn)});
      const quiet = (name, fn) => click(name, fn, "quiet");
      const buttons = [], offers = [], roomButtons = [], exchange = [];
      const sync = sharing?.sync;
      sharingStatus.textContent = sync?.selected() ? "Sharing " + Local.current(sync.selected()).info.name + " in this live session." :
        "Share a local copy through a live session, a bundle or a Git checkout.";
      if (g && g.shareable.size < g.events.size) sharingStatus.textContent += " Local-only revisions stay on this device.";
      if (sharing?.room) {
        const invite = sharing.transport.invitation;
        if (invite) {
          invitation.value = invite; invitation.readOnly = true;
          roomButtons.push(click("Copy invitation", async () => { invitation.select(); await G.navigator?.clipboard?.writeText?.(invite); }));
        }
        sharingStatus.textContent = "Library-only session · " + (sharing.status || "connecting") + " · " + Local.current(sync.selected()).info.name;
        roomButtons.push(click("Sync again", sync.refresh), click("Leave library session", () => { stopSharing(); invitation.value = ""; }));
      } else {
        invitation.readOnly = false;
        if (!sync) {
          if (g) roomButtons.push(click("Start library session", async () => { if (await libraryRoom(g.info)) room.open = true; }));
          roomButtons.push(click("Join library session", async () => {
            if (!invitation.value.trim()) throw Error("Paste a group library invitation.");
            const joined = await libraryRoom(null, invitation.value);
            if (joined) { chosen = joined.id; invitation.value = ""; }
          }));
        }
      }
      if (!sharing?.room && G.WaffleCollabLive?.session()?.t) {
        buttons.push(click("Find groups in session", () => session().refresh()));
        if (g && sync?.selected() !== g.info.id) buttons.push(click("Share this group in session", () => session().select(g.info.id)));
        if (sync?.selected()) buttons.push(click("Stop sharing", stopSharing));
      } else if (!sharing?.room) buttons.push(click("Project live session…", async () => {
        const current = captureProject(ctx);
        if (!G.WaffleCollabLive) await G.WaffleLazy.need("WaffleCollabPresence");
        if (d.open && current()) G.WaffleCollabLive.dialog();
      }));
      if (sync && !sharing?.room) for (const [id, info] of new Map([...sync.offers.values()].map(i => [i.id, i]))) {
        if (id === sync.selected()) continue;
        offers.push(click("Join " + info.name, async () => {
          await Local.edit(info, () => {});
          if (!d.open || sharing?.sync !== sync) return;
          chosen = id; sync.select(id);
        }));
      }
      exchange.push(quiet("Import bundle…", async () => {
        const f = await ctx.pickFile([".atrgroup"]); if (f) await add(await Core.readArchiveFile(f));
      }));
      const git = [click("Read Git checkout…", async () => {
        const files = await chooseCheckout(); if (files.length) for (const copy of await Core.readGit(files)) await add(copy);
      })];
      if (g) {
        exchange.push(quiet("Export bundle…", () => ctx.exportFile(g.info.id + ".atrgroup", G.WaffleLibraryStore.serialise(Core.archive(g)))));
        if (typeof G.showDirectoryPicker === "function") git.push(click("Save to Git checkout…", async () => report(await saveGit(ctx, g))));
        git.push(click("Export Git files…", async () => report(await saveGit(ctx, g, true))));
      }
      shareActions.replaceChildren(...exchange, K().menuButton("Git", git));
      for (const [row, items] of [[sessionRows, buttons], [offerRows, offers], [roomRows, roomButtons]]) { row.replaceChildren(...items); row.hidden = !items.length; }
    }
    async function refresh() {
      if (!d?.open || document.visibilityState === "hidden") return;
      const request = ++loading, libs = Local.libraries();
      if (!libs.some(l => l.id === chosen)) chosen = libs[0]?.id;
      libraries.replaceChildren(...libs.map(lib => {
        const row = K().row({title: lib.name, selected: lib.id === chosen});
        row.dataset.key = lib.id;
        return row;
      }));
      empty.hidden = !!libs.length;
      const g = chosen ? await Local.open(chosen) : null;
      if (request !== loading || !d.open) return;
      pending.hidden = log.hidden = !g; refreshShare(g);
      if (!g) return;
      const rows = g.pending();
      proposals.replaceChildren(...rows.slice(0, limit).map(e => K().row({role: "listitem", title: nameOf(e) + " · rev " + e.rev, detail: author(e) + " · " + e.note,
        actions: [K().button("Review…", {size: "sm", run: () => run(() => reviewDialog(g.info, e.key, who, refresh))})]})));
      none.hidden = !!rows.length;
      const events = [...g.events.values()].reverse().sort((a, b) => b.at.localeCompare(a.at));
      history.replaceChildren(...events.slice(0, limit).map(e => {
        const r = e.kind === "decision" ? g.events.get(e.target) : e;
        return K().row({role: "listitem", title: nameOf(r) + " · rev " + r.rev, meta: time(e),
          detail: e.kind === "decision" ? (e.vote === "approved" ? "Approved" : "Declined") + " by " + historyName(g, e) : "Proposed by " + historyName(g, e) + " · " + e.note,
          actions: [K().button("View…", {size: "sm", run: () => run(() => reviewDialog(g.info, r.key, who, refresh, e))})]});
      }));
      if (limit < Math.max(rows.length, events.length)) history.append(K().row({role: "listitem", title: "Show more", press: true, run: () => { limit += 80; refresh(); }}));
    }
    d = G.WaffleShell.dialog({title: "Group library", frame: "banded", labelWidth: 120, body,
      // Close publishes the selection before the panel can receive input again; Escape only closes.
      actions: [{label: "Close", role: "primary", run: () => { onChoose?.(chosen); }}],
      onClose: () => {
        off(); document.removeEventListener("visibilitychange", wake);
        if (pendingConnect?.dialog === d) cancelConnect();
        if (view?.dialog === d) view = null;
        if (sharing && !sharing.sync.selected()) stopSharing();
        onClose?.(chosen);
      }});
    d.dataset.returnFocus = "opener";
    const off = Local.onChange(() => refresh());
    const wake = () => { if (document.visibilityState !== "hidden") refresh(); };
    document.addEventListener("visibilitychange", wake);
    // A live session may have been started by the nested Share dialog.
    d.addEventListener("focusin", () => {
      const shared = !!G.WaffleCollabLive?.session()?.t;
      if (view?.dialog !== d || view.hadSession === shared) return;
      view.hadSession = shared;
      refresh();
    });
    view = {dialog: d, refresh, report, hadSession: !!G.WaffleCollabLive?.session()?.t}; await refresh(); return d;
  }
  G.addEventListener?.("pagehide", stopSharing);
  return Object.freeze({dialog, restore: Local.restore});
})();
