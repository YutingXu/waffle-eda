"use strict";
// Links in Properties: the stored links that start at the selected object, the references
// that point at it (with what would break if it were deleted) and, with nothing selected,
// every stored link in the project with its health. A picker chooses a native record or an
// explicit net or pin anchor. Broken links show their reason and rebind in one Undo step
globalThis.WaffleLinksUI = (() => {
  const G = globalThis, B = G.WaffleButter, U = G.WaffleIntelUI, K = G.WaffleUIKit;
  const host = () => G.WaffleNavHost;
  const P = "butter.links.";
  const read = async (id, args = {}) => (await B.run(P + id, args, {mode:"read"})).result;
  const apply = (id, args) => G.WaffleButterEditor.apply(P + id, args);
  const PAGE = 20;
  const REASONS = {
    "missing-object":"The target was deleted or is not in this project.",
    "missing-source":"The object this link starts from is gone.",
    "missing-project":"The target is in another project that is not open.",
    "missing-fragment":"The datasheet page no longer exists.",
    "missing-document":"The target's document is not in this project.",
    "missing-frame":"The slide frame no longer exists.",
    "ambiguous":"More than one object has this identity.",
    "ambiguous-source":"More than one object claims to be the source.",
    partial:"Part of the project is still loading, so this link could not be checked.",
    "invalid-link":"The stored address is not a valid Waffle link."
  };
  const kindName = kind => G.WaffleLinks.kindName(kind);
  const id = value => G.WaffleLinkRecord?.id(value);
  let section = null, version = 0, includeGit = false, shown = PAGE;

  function label(target) {
    if (!target) return "Unknown";
    if (target.label) return target.label;
    if (target.documentId && target.objectId) return U.describe({documentId:target.documentId, id:target.objectId}).label;
    const project = host().project();
    return project.documents.find(d => d.id === target.objectId)?.name ?? kindName(target.kind);
  }
  // A stored link or a referring object opens through the one link opener with its whole address.
  // Focus stays in Properties, as a cross-probe leaves it.
  const openAddress = ({projectId = host().project().id, objectId, fragment}) =>
    U.probe({url:G.WaffleLinks.format({projectId, objectId, ...(fragment && {fragment})})}, {focus:false});

  // ------------------------------------------------------------------ Properties section
  // The section matches the inspector's own disclosures and stays open unless the user closes it. A new one takes the
  // state of the one it replaces from the element: its toggle event comes after the click, and may not come at all
  // once Properties has been rebuilt.
  async function inspect(inspector, {open} = {}) {
    if (!U.enabled("links")) return;
    const h = host(), project = h.project(), selection = h.selection();
    const subject = selection.length === 1 ? selection[0] : null;
    const token = ++version;
    // The head is built as the inspector's other disclosures are: the library marker, then the title, which fills the
    // row so a count ends it.
    const details = K.el("details", "inspector-disclosure intel-links"), summary = K.el("summary", "ui-disclosure-marker");
    summary.append(K.el("span", "ui-section-title", "Links"));
    const collapse = K.el("div", "ui-collapse"), content = K.el("div", "ui-collapse-content"), body = K.el("div", "inspector-disclosure-body");
    summary.dataset.t = "Links";
    content.append(body); collapse.append(content); details.append(summary, collapse);
    details.open = open ?? (!section || G.WaffleUI.disclosed(section));
    let populated = false, wasOpen = details.open;
    const done = (...nodes) => { if (token !== version || !details.isConnected) return; body.replaceChildren(...nodes.filter(Boolean)); body.removeAttribute("aria-busy"); };
    const populate = async () => {
      if (populated) return;
      populated = true;
      body.setAttribute("aria-busy", "true");
      try {
        if (!G.WaffleLinksDesktop) await G.WaffleLazy.need("WaffleLinksDesktop");
        if (selection.length > 1) return done(K.empty({text:"Select one object to see its links."}));
        if (!id(project.id)) return done(K.empty({text:"Save the project to give its objects link addresses."}));
        if (subject && !id(subject)) return done(K.empty({text:"This object has no saved identity yet. It gets one when the project is saved."}));
        if (subject) {
          // An object that no link starts from or points at reads the same as the last such object: what was
          // made for that one is shown, and its actions act on this one.
          const records = outgoingRecords(project, subject), page = records.length ? null : await backlinks(project, subject);
          const plain = page && !page.total && page.complete ? JSON.stringify([!!G.WaffleHost?.gitQuery, includeGit, page.git?.status ?? null]) : null;
          if (plain && unlinked?.key === plain && unlinked.project.deref() === project && !unlinked.nodes.some(n => n.isConnected)) {
            if (token !== version || !details.isConnected) return;
            unlinked.of.subject = subject; G.WaffleTooltip?.standing?.(unlinked.nodes);
            return done(...unlinked.nodes);
          }
          const of = {subject}, nodes = [await outgoing(project, subject, objectActions(of), records), await incoming(project, subject, page)];
          if (plain) {
            // (Another project lets them go: the panel they last stood in, which they still hold, is of this one.)
            if (!forgets) { forgets = true; h.on?.("replace", forgetUnlinked); }
            unlinked = {key:plain, project:new WeakRef(project), nodes, of};
          }
          done(...nodes);
        } else {
          // Nothing selected: the project's links under the Links head itself, their count at its end.
          const {nodes, total} = await projectLinks();
          summary.querySelector(".ui-count")?.remove();
          summary.append(K.count(total));
          done(...nodes);
        }
      } catch (error) {
        populated = false;
        done(K.notice({tone:"danger", text:error?.message ?? String(error)}));
      }
    };
    details.addEventListener("toggle", () => {
      if (!details.isConnected || details.open === wasOpen) return;
      wasOpen = details.open;
      if (details.open) void populate();
    });
    section = details;
    // Two inspector mutations can each start a placement before the first lands: the newest wins.
    // Focus inside the section it replaces (the cold-start stand-in) moves to this one's summary.
    const stale = inspector.querySelector(":scope > .intel-links"), focused = !!stale?.contains(G.document.activeElement);
    stale?.remove();
    inspector.append(details);
    if (focused) summary.focus({preventScroll:true});
    if (details.open) await populate();
  }
  async function linkRow(record, number, {showSource = false} = {}) {
    let status;
    try { status = await read("status", {recordId:record.id}); } catch (error) { status = {status:"partial", message:error.message}; }
    const broken = status.status !== "found";
    const target = status.target ?? record.target;
    const where = target.documentId && host().project().documents.find(d => d.id === target.documentId)?.name;
    const title = showSource ? label(record.source) + " → " + (record.label ?? label(target)) : record.label ?? label(target);
    const detail = broken ? REASONS[status.status] ?? "This link cannot be resolved." : [kindName(target.kind), where].filter(Boolean).join(" · ");
    const actions = broken ? [K.button("Inspect…", {variant:"quiet", size:"sm", run:() => inspectBroken(record, status)})] :
      [U.more("More actions for link " + number + ", " + title, [{label:"Open", run:() => openAddress(record.target)}, {label:"Copy link", run:() => copyAddress(target)},
        {label:"Rebind…", run:() => rebind(record)}, "-", {label:"Remove…", run:() => removeLink(record)}])];
    const row = K.row({title, detail, state:broken ? "broken" : undefined, actions, role:"listitem",
      meta:broken ? K.badge(status.status === "partial" ? "Not checked" : "Broken", status.status === "partial" ? "warning" : "danger") : undefined});
    if (!broken) { row.tabIndex = 0; row.addEventListener("click", event => { if (!event.target.closest("button")) openAddress(record.target); }); }
    return row;
  }
  const outgoingRecords = (project, subject) => Object.values(project.links ?? {}).filter(r => r.source?.objectId === subject);
  const backlinks = (project, subject) => read("backlinks", {url:G.WaffleLinks.format({projectId:project.id, objectId:subject}), offset:0, limit:shown, ...(includeGit ? {includeGit:true} : {})});
  // What can be done from the object of.subject. (Made out here, the actions hold nothing of the panel that
  // asked for them: kept for the next object, they keep no closed project.)
  const objectActions = of => [K.button("Copy link", {variant:"quiet", size:"sm", run:() => apply("copy-link", {objectId:of.subject}).catch(error => host().info(error.message))}),
    K.iconButton("plus", "Add link from this object…", {run:() => addLink(of.subject)})];
  // The sections last made for an object without links, kept to show the next such object (of the project
  // they were made in, held weakly: a closed project is not kept for them).
  let unlinked = null, forgets = false;
  const forgetUnlinked = () => { unlinked = null; };
  async function outgoing(project, subject, actions, records = outgoingRecords(project, subject)) {
    const rows = [];
    for (const r of records) rows.push(await linkRow(r, rows.length + 1));
    return K.section("Links from here", {quiet:true, level:4, actions:[K.count(records.length), ...actions]},
      rows.length ? K.list(rows, {role:"list"}) : K.empty({text:"No stored links start here."}));
  }
  async function incoming(project, subject, known) {
    const page = known ?? await backlinks(project, subject);
    const groups = new Map();
    for (const edge of page.rows) {
      const kind = kindName(edge.source.kind);
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push(edge);
    }
    const out = K.section("Referenced by", {quiet:true, level:4, actions:[K.count(page.total)],
      note:page.total ? "Deleting this object leaves " + (page.total === 1 ? "this reference" : "these " + page.total + " references") + " broken." : undefined});
    if (!page.complete) out.append(K.statusLine("Checking the rest of the project…", {busy:true}));
    if (!page.total) out.append(K.empty({text:page.complete ? "Nothing links here." : "Nothing found so far."}));
    for (const [kind, edges] of groups) {
      const rows = edges.map(edge => {
        const source = edge.source, isCommit = source.kind === "commit";
        const where = source.documentId && host().project().documents.find(d => d.id === source.documentId)?.name;
        // A commit source carries its subject and revision (links.js gitReferences), not an object ID.
        const row = K.row({title:isCommit ? source.label || source.commitId.slice(0, 8) : label(source), detail:[where ?? kind, edge.field].filter(Boolean).join(" · "),
          run:isCommit ? undefined : () => openAddress({objectId:source.objectId})});
        return row;
      });
      out.append(K.list(rows, {role:"list", label:kind}));
    }
    if (page.total > page.rows.length) out.append(K.button("Show " + Math.min(PAGE, page.total - page.rows.length) + " more", {variant:"quiet", size:"sm",
      run:() => { shown += PAGE; refresh(); }}));
    if (G.WaffleHost?.gitQuery) out.append(K.checkbox("Include Git commits", {checked:includeGit, onChange:on => { includeGit = on; refresh(); }}));
    if (includeGit && page.git?.status === "unavailable") out.append(K.el("p", "ui-section-note", "Git history is unavailable for this project."));
    return out;
  }
  async function projectLinks() {
    const page = await read("list", {offset:0, limit:shown});
    const rows = [];
    for (const r of page.rows) rows.push(await linkRow(r, rows.length + 1, {showSource:true}));
    const nodes = [rows.length ? K.list(rows, {role:"list"}) : K.empty({text:"No stored links yet. Select an object and choose Add link."})];
    if (page.total > rows.length) nodes.push(K.button("Show more", {variant:"quiet", size:"sm", run:() => { shown += PAGE; refresh(); }}));
    return {nodes, total:page.total};
  }
  function refresh() {
    const inspector = G.document.getElementById("inspector");
    inspector?.querySelector(":scope > .intel-links")?.remove(); // the inspector watch puts a fresh one back
  }

  async function copyAddress(target) {
    const links = G.WaffleLinksDesktop ?? await G.WaffleLazy.need("WaffleLinksDesktop");
    await links.copyTarget({...target, projectId:host().project().id});
  }

  // ------------------------------------------------------------------ target picker
  // Every native record the project can address, with its name, kind and document. A net
  // can be linked through an explicit anchor that keeps a durable address.
  function candidates() {
    const h = host(), project = h.project(), out = [], seen = new Map();
    const add = row => { out.push(row); seen.set(row.objectId, (seen.get(row.objectId) ?? 0) + 1); };
    for (const doc of project.documents) {
      if (id(doc.id)) add({objectId:doc.id, kind:doc.kind, label:doc.name, document:"Document"});
      if (!Array.isArray(doc.items)) { out.push({objectId:doc.id + ":unloaded", kind:doc.kind, label:doc.name, document:"Not loaded", unavailable:true}); continue; }
      const nets = new Map();
      for (const item of doc.items) {
        if (id(item.id) && (item.ref || item.name || item.text || item.kind === "via" || item.kind === "track"))
          add({objectId:item.id, kind:item.kind, label:item.ref || item.name || item.text || item.net || kindName(item.kind), document:doc.name, documentId:doc.id, item});
        if (item.net && id(item.id) && !nets.has(item.net)) nets.set(item.net, item.id);
      }
      for (const [net, ownerId] of nets) out.push({anchor:{documentId:doc.id, ownerId, kind:"net"}, kind:"net", label:net, document:doc.name, objectId:"net:" + doc.id + ":" + net});
    }
    for (const q of project.savedQueries ?? []) add({objectId:q.id, kind:"savedQuery", label:q.name, document:"Project"});
    const twins = new Map(), same = c => [c.documentId, c.kind, c.label].join("\0");
    for (const row of out) {
      row.duplicate = (seen.get(row.objectId) ?? 0) > 1;
      if (row.item) twins.set(same(row), twins.has(same(row)));
    }
    for (const row of out) row.twin = !!row.item && twins.get(same(row));
    return out;
  }
  // Where an object of a sheet or board is, for a target that shares its name with another: its layer and the middle of
  // its points.
  function position({item}) {
    const points = item.points ?? [[item.x, item.y]], middle = k => { const all = points.map(p => p[k]); return (Math.min(...all) + Math.max(...all)) / 2; };
    const at = [middle(0), middle(1)];
    return [item.layer && G.WaffleLayers.name(item.layer),
      at.every(Number.isFinite) && G.Waffle.units.sentence([G.Waffle.units.point(at, 2)], host().units())].filter(Boolean).join(" · ");
  }
  // A picker: search over the targets, a fixed list of eight rows, and the verb that links to the chosen one.
  async function pick(title, verb, {exclude} = {}) {
    const all = candidates().filter(c => c.objectId !== exclude);
    let chosen = null, active = 0, shownRows = [];
    const search = K.search({placeholder:"Search objects, documents and nets", label:"Find target"});
    const list = K.list([], {label:"Targets", fixed:true});
    list.tabIndex = 0;
    const paint = () => {
      const rawQ = search.input.value.trim(), q = rawQ.toLowerCase();
      const qf = rawQ ? G.WaffleQueryFilter?.compile?.(rawQ, host()?.project?.(), null) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      shownRows = all.filter(c => {
        if (!rawQ) return true;
        if (useQuery) return qf.matchesItem({id: c.objectId}) || qf.matchesPart(c.label) || qf.matchesNet(c.label);
        return (c.label + " " + kindName(c.kind) + " " + c.document).toLowerCase().includes(q);
      }).slice(0, 200);
      active = Math.min(active, Math.max(0, shownRows.length - 1));
      search.setCount(q ? shownRows.length + " of " + all.length : "");
      list.replaceChildren(...shownRows.map((c, i) => {
        const meta = K.el("span", "intel-row-badges");
        if (c.duplicate) meta.append(K.badge("Duplicate identity", "warning"));
        if (c.anchor) meta.append(K.badge("Creates anchor"));
        if (c.unavailable) meta.append(K.badge("Not loaded"));
        const row = K.row({title:c.label, detail:[kindName(c.kind), c.document, c.twin && position(c)].filter(Boolean).join(" · "), meta, selected:i === active});
        if (c.unavailable || c.duplicate) row.setAttribute("aria-disabled", "true");
        row.addEventListener("click", () => { active = i; paint(); });
        row.addEventListener("dblclick", () => { if (!row.hasAttribute("aria-disabled")) dialog.querySelector(".is-primary")?.click(); });
        return row;
      }));
      if (!shownRows.length) list.append(K.empty({text:"No target matches."}));
    };
    search.input.addEventListener("input", () => { active = 0; paint(); });
    const disposeQF = G.WaffleLazy?.queryFilter?.(search.input, {project: () => host()?.project?.(), onReady: () => { active = 0; paint(); }, onAccept: () => { active = 0; paint(); }});
    const keys = event => {
      if (event.defaultPrevented) return;
      const step = {ArrowDown:1, ArrowUp:-1}[event.key];
      if (step) { event.preventDefault(); active = Math.max(0, Math.min(shownRows.length - 1, active + step)); paint(); list.querySelector("[aria-selected=true]")?.scrollIntoView({block:"nearest"}); }
    };
    search.input.addEventListener("keydown", keys); list.addEventListener("keydown", keys);
    const message = K.el("div");
    const dialog = G.WaffleShell.dialog({title, body:[search, list, message], actions:[{label:"Cancel", role:"dismiss"}, {label:verb, role:"primary", run:async () => {
      const c = shownRows[active];
      if (!c || c.unavailable || c.duplicate) { message.replaceChildren(K.notice({tone:"warning", text:c?.duplicate ?
        "This identity is not unique, so a link to it would be ambiguous. Choose another target." : "Choose a loaded target."})); return false; }
      if (c.anchor) {
        const receipt = await apply("anchor", c.anchor);
        if (receipt.result.status !== "found") { message.replaceChildren(K.notice({tone:"danger", text:REASONS[receipt.result.status] ?? "No anchor."})); return false; }
        chosen = {url:receipt.result.url, label:c.label};
      } else chosen = {url:G.WaffleLinks.format({projectId:host().project().id, objectId:c.objectId}), label:c.label};
    }}]});
    paint();
    search.input.focus();
    await dialog.done;
    disposeQF?.();
    return chosen;
  }
  // The link is made in the project and draft the picker opened on (cmd), or not at all.
  async function addLink(sourceId) {
    const cmd = WaffleProjectSession.command(host(), {document:false});
    const target = await pick("Link to", "Link", {exclude:sourceId});
    const made = target && cmd.whileCurrent(() => apply("create", {sourceId, url:target.url, label:target.label}), null)();
    if (!made) return;
    try { await made; host().info("Linked to " + target.label + " · Undo removes it"); }
    catch (error) { host().info(error.message); }
    refresh();
  }
  async function rebind(record) {
    const cmd = WaffleProjectSession.command(host(), {document:false});
    const target = await pick("Rebind link to", "Rebind", {exclude:record.source.objectId});
    const made = target && cmd.whileCurrent(() => apply("rebind", {recordId:record.id, url:target.url}), null)();
    if (!made) return;
    try { await made; host().info("Link now points to " + target.label + " · Undo restores it"); }
    catch (error) { host().info(error.message); }
    refresh();
  }
  async function removeLink(record) {
    const d = G.WaffleShell.dialog({title:"Remove link?", body:[K.el("p", null, "The stored link to " + (record.label ?? label(record.target)) + " is removed. Undo restores it.")],
      actions:[{label:"Cancel", role:"dismiss"}, {label:"Remove", role:"primary", run:async () => { await apply("remove", {recordId:record.id}); }}]});
    if (await d.done === "Remove") refresh();
  }
  async function inspectBroken(record, status) {
    // The address is a read-only code value on the values' inset; it wraps anywhere, being one long token.
    const address = K.propRow("Address", G.WaffleLinks.format(record.target), {code:true});
    address.lastChild.classList.add("intel-link-address");
    const body = [K.propRow("Reason", REASONS[status.status] ?? status.status), address,
      K.propRow("Last label", record.label ?? "None")];
    if (status.candidates?.length) body.push(K.section("Candidates", {quiet:true, level:4}, K.list(status.candidates.map(c =>
      K.row({title:c.label ?? c.objectId, detail:kindName(c.kind)})), {role:"list"})));
    body.push(K.el("p", "ui-section-note", status.status === "missing-source" ? "The source is gone, so this link can only be removed." :
      "Choose a replacement to keep the link, or remove it. Either is one Undo step."));
    // Removing is the one answer when the source is gone; otherwise it is the alternative to a replacement.
    const gone = status.status === "missing-source";
    const actions = [{label:"Cancel", role:"dismiss"}, gone ? {label:"Remove link", role:"primary"} : {label:"Remove link"},
      ...(gone ? [] : [{label:"Choose replacement…", role:"primary"}])];
    const d = G.WaffleShell.dialog({title:"Broken link", labelWidth:120, body, actions});
    const done = await d.done;
    if (done === "Remove link") { await apply("remove", {recordId:record.id}); refresh(); }
    else if (done === "Choose replacement…") rebind(record);
  }

  // ------------------------------------------------------------------ open a pasted link
  async function openPrompt() {
    // One field: the title names it. A whole example address, as WaffleLinkRecord.format writes one, is its help line
    // (it is wider than the field, so it may wrap there rather than be cut in the placeholder).
    const field = K.field({label:"Waffle link", placeholder:"waffle://"}), box = K.el("div", "ui-field-row");
    box.append(field, K.el("p", "ui-section-note", "e.g. waffle://0193a5c2-7d41-7a3e-9b2f-4c8d1e6f0a12/0193a5c2-8e10-7b4c-8d3a-5f2e9c7b1d34"));
    const message = K.el("div");
    const d = G.WaffleShell.dialog({title:"Open link", size:"small", body:[box, message], actions:[{label:"Cancel", role:"dismiss"}, {label:"Open", role:"primary", run:async () => {
      const result = await U.probe({url:field.value.trim()}, {focus:true});
      if (result.status === "found") return;
      message.replaceChildren(K.notice({tone:result.status === "partial" ? "warning" : "danger",
        text:G.WaffleLinksDesktop?.message?.(result.status) ?? REASONS[result.status] ?? "This link could not be opened."}));
      return false;
    }}]});
    field.focus();
    await d.done;
  }

  function sync(on) { if (!on) G.document.getElementById("inspector")?.querySelector(":scope > .intel-links")?.remove(); }
  return Object.freeze({inspect, openPrompt, pick, sync, refresh, open:() => openPrompt()});
})();
