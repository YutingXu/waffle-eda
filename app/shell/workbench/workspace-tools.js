"use strict";
// Shared surface for the Butter intelligence features: Agent, Query, Macros and Links.
// One entry model (the "/" palette and the Command list), one dock-panel shell, one
// cross-probe for every result, citation and link target, and one proposal review that
// shows before and after values and applies the reviewed operations as one Undo step.
// Lazy: butter-editor.js loads it only when one of the four flags is on. Each feature's
// own view loads when its surface opens.
globalThis.WaffleIntelUI = (() => {
  const G = globalThis, D = G.document, L = G.WaffleLazy;
  const FEATURES = {ai:"WaffleAskUI", query:"WaffleQueryUI", macros:"WaffleMacrosUI", links:"WaffleLinksUI"};
  const SCRIPTS = {ai:"packages/ai-assistant/ai-ui.js", query:"packages/query/query-ui.js", macros:"packages/macros/macros-ui.js", links:"packages/slides-views/links-ui.js"};
  for (const [feature, name] of Object.entries(FEATURES)) {
    if (!L.modules().includes(name)) L.register(name, {scripts:[SCRIPTS[feature]], deps:["WaffleIntelUI", ...(feature === "query" ? ["WaffleUIKit"] : [])]}, feature === "query" ? ["design-query-panel"] : []);
  }
  const enabled = feature => G.WaffleButter?.state(feature).enabled === true;
  const host = () => G.WaffleNavHost;
  let K = G.WaffleUIKit;
  const kit = async () => K ??= G.WaffleUIKit ?? await L.need("WaffleUIKit");
  const view = feature => L.need(FEATURES[feature]);

  // ------------------------------------------------------------------ dock panels
  // A Dock panel body with the dock's own heading: title, heading actions, close. Below it one
  // notice slot (one state at a time, most severe first), the scrolling body and a footer.
  const panels = new Map();
  function dockPanel({id, title, onHide}) {
    const known = panels.get(id);
    if (known) return known;
    const el = K.el("section", "panel intel-panel panel-" + id);
    el.hidden = true;
    const head = K.el("header", "pane-heading"), h2 = K.el("h2", null, title), actions = K.el("div", "intel-head-actions");
    h2.id = "intel-" + id + "-heading";
    el.setAttribute("aria-labelledby", h2.id);
    const notice = K.el("div", "intel-notice"), strip = K.el("div", "intel-strip"), body = K.el("div", "intel-body pane-scroll"),
      foot = K.el("div", "intel-foot");
    notice.hidden = strip.hidden = foot.hidden = true;
    const panel = {id, el, head, notice, strip, body, foot,
      // Heading actions appear only when a view uses them, so a tabbed dock can drop the heading.
      get actions() { if (!actions.isConnected) h2.after(actions); return actions; },
      // Opening a panel that sits behind another tab brings it to the front.
      show() { if (el.hidden) el.hidden = false; else G.WaffleDock?.reveal?.(id); return panel; },
      hide() { el.hidden = true; onHide?.(); host()?.canvas?.()?.focus?.({preventScroll:true}); },
      get open() { return !el.hidden && el.isConnected; },
      setNotice(node) { notice.replaceChildren(...(node ? [node] : [])); notice.hidden = !node; },
      dispose() { el.remove(); panels.delete(id); }};
    head.append(h2, K.closeButton(() => panel.hide(), "Close " + title));
    el.append(head, strip, notice, body, foot);
    el.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.target.closest?.("input,textarea,select")) {
        event.preventDefault(); panel.hide();
      }
    });
    // Each feature registers its own literal Dock spec, so the field inventory can see it.
    (D.getElementById("properties") ?? D.body).append(el);
    panels.set(id, panel);
    return panel;
  }

  // ------------------------------------------------------------------ cross-probe
  // One behaviour for a query row, an AI citation, a link target and a palette jump:
  // open the document, activate the occurrence, select the object, light its net and bring it into view as
  // Follow does (split-follow.js): what is well in view and large enough to read stays, and nothing comes closer than it reads.
  // Focus stays where the user is working, so a list can be walked with the arrow keys
  // while the canvas follows. current() is the caller's project and revision guard.
  // status(hit, doc) owns the success text. order and focus keep each caller's sequence.
  function qualifiedKey(target) {
    if (!target.type || target.kind || target.documentId) return target;
    return {kind:target.type, id:target.id, ownerId:target.ownerId, pin:target.pad, padIndex:target.padIndex,
      padId:target.padId, instanceId:target.instanceId, net:target.type === "net" ? target.net : undefined};
  }
  async function probe(target, {focus = false, activateOccurrence = true, current, status, order} = {}) {
    const h = host();
    if (!h || !target) return {status:"unavailable"};
    const owner = G.WaffleProjectSession.capture(h, {revision:true});
    const stale = () => !owner() || current && !current();
    if (stale()) return {status:"stale"};
    if (typeof target.url === "string") {
      const links = G.WaffleLinksDesktop ?? await L.need("WaffleLinksDesktop");
      return stale() ? {status:"stale"} : links.open(target.url, {focus});
    }
    const focusMoved = h.watchFocus?.();
    const project = h.project(), doc = project.documents.find(d => d.id === (target.documentId ?? target.docId));
    if (!doc) {
      if (!status) h.info("The document for this result is no longer in the project.");
      return {status:"missing-document"};
    }
    if (h.currentId() !== doc.id) await h.selectDocument(doc.id);
    if (!G.WaffleSplitFollow) await L.need("WaffleSplitFollow"); // with WaffleCounterparts and WaffleCrossProbe
    const ready = G.WaffleCounterparts, key = qualifiedKey(target);
    const occurrence = target.instanceId ?? key.instanceId;
    const preview = activateOccurrence && occurrence && (G.WaffleConnectionPreview ?? await L.need("WaffleConnectionPreview"));
    if (stale()) return {status:"stale"};
    if (focusMoved?.()) focus = false;
    if (h.doc() !== doc) return {status:"missing-document"};
    if (preview) preview.activateInstance(doc.id, occurrence);
    const hit = ready.resolveLocal(h.doc(), h.defs(), key, {project: h.project(), revisionHost: h});
    if (!hit) {
      if (!status) h.info("This object is no longer in " + doc.name + ".");
      return {status:"missing-object"};
    }
    for (const step of order ?? ["select", "highlight", "zoom"]) {
      if (step === "highlight" && hit.net) h.setHighlight(hit.net, occurrence && key.kind === "net" ? ready.compiledHighlightScope(project, h.defs(), hit.net) : null); // in a channel the net has its name in the whole design
      else if (step === "select" && hit.ids.length) h.select(hit.ids);
      else if (step === "zoom") G.WaffleSplitFollow.glide(h.panes().find(p => p.active && !p.covered), hit.box, {kind:doc.kind, near:true});
      else if (step === "focus" && focus) G.WaffleShell?.focusEditor?.();
    }
    if (focus && !order) G.WaffleShell?.focusEditor?.();
    if (status) status(hit, doc);
    return {status:"found", label:hit.label};
  }

  // A result row named the way the canvas names it: designator, then net, then kind.
  function describe(row, item) {
    const project = host().project(), doc = project.documents.find(d => d.id === row.documentId);
    item ??= row.kind !== "net" && doc?.items?.find(i => i.id === (row.ownerId ?? row.id));
    return G.WaffleQueryPresentation.describe(row,doc,item);
  }
  // Engineering notation for a typed quantity: 10000 Ω → 10 kΩ.
  function quantity(q) {
    if (q == null || typeof q !== "object") return q == null ? "" : String(q);
    const m = q.magnitude ?? q.value;
    if (!Number.isFinite(m)) return "";
    const unit = q.unit ?? "", prefixes = [[1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];
    if (!unit || unit === "mm" || unit === "mil" || unit === "°") return Math.round(m * 1e4) / 1e4 + (unit ? " " + unit : "");
    const [f, p] = prefixes.find(([f]) => Math.abs(m) >= f) ?? prefixes.at(-1);
    return Math.round(m / f * 1000) / 1000 + " " + p + unit;
  }

  // ------------------------------------------------------------------ proposal review
  // AI suggestions and macro replays share this sheet. It lists every guarded operation as
  // the object, the field and its before and after values, states where the change came
  // from and against which revision, and applies the reviewed operations as one Undo step.
  const short = (value, field) => value === undefined ? "—" : typeof value === "string" ? value || "“”" :
    Waffle.units.isLength(field) && (Number.isFinite(value) || Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) ?
      Waffle.units.sentence([Array.isArray(value) ? Waffle.units.point(value) : value], host().units()) :
    typeof value === "number" ? String(Math.round(value * 1e4) / 1e4) :
    Array.isArray(value) ? (value.length && value.every(Array.isArray) ? WaffleI18n.plural(value.length, "point") : JSON.stringify(value).slice(0, 48)) :
    value && typeof value === "object" ? (value.kind ? "New " + value.kind : told(value)) : String(value);
  /** A few plain fields in words ("MPN GRM188R71H104KA93D"), else that it is a record. */
  function told(record) {
    const fields = Object.entries(record);
    return fields.length && fields.length < 4 && fields.every(([, v]) => v !== null && typeof v !== "object") ? fields.map(field => field.join(" ")).join(", ") : "Record";
  }
  /** The before and after values of one operation, a length in the project's unit and a library part by its order number. ops: those that it is one of, which may bring the part along. */
  function opDiff(op, ops = []) {
    const say = value => {
      if (op.path?.[0] !== "def" || value === undefined) return short(value, op.path?.at(-1));
      const def = host().project().library.find(d => d.id === value) ?? ops.find(o => o.target === "library" && o.op === "add" && o.value.id === value)?.value;
      return Waffle.partParameters.orderNumber(def) || "Another part";
    };
    return K.diff(say(op.before), say(op.after));
  }
  const isRecord = value => !!value && typeof value === "object" && !Array.isArray(value);
  /** An operation on a record (the parameters of a part) as one for each entry that it changes. */
  function entries(op) {
    if (op.op !== "set" || !isRecord(op.before ?? op.after) || !isRecord(op.after ?? op.before)) return [op];
    const {before = {}, after = {}} = op, keys = Object.keys({...before, ...after}).filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    return keys.map(key => ({...op, path:[...op.path, key], before:before[key], after:after[key]}));
  }
  function changeRows(rows, all = rows) {
    const where = new Map(new Set(all.map(({op}) => op.document)).size > 1 ? host().project().documents.map(d => [d.id, d.name]) : []);
    const {isRecord, isBeside} = G.WaffleProposal, ops = all.map(row => row.op), beside = new Set();
    // The texts beside a part are one row of it: each of their coordinates is no change that anyone reads.
    const told = rows.filter(({op}) => !isRecord(op) && !(isBeside(op) && beside.size === beside.add(op.document + "\0" + op.id).size));
    return told.flatMap(row => isBeside(row.op) ? [row] : entries(row.op).map(op => ({...row, op}))).map(row => {
      const op = row.op, whole = op.op !== "set", one = whole ? op.value ?? op.before : null;
      const d = op.target === "item" && describe({documentId:op.document, id:op.id}, one);
      const object = d && !d.missing ? (d.label.startsWith(d.kind) ? d.label : d.kind + " " + d.label) : one?.name || String(row.label).split(" · ")[0];
      // The detail is the field's caption, the way a dialog captions it ("Width"); the path stays as stored.
      const path = isBeside(op) ? "texts" : op.path?.[0] === "def" ? "library part" : (op.path?.[0] === "parameters" ? op.path.slice(-1) : op.path)?.join(".") || op.target, field = path.charAt(0).toUpperCase() + path.slice(1);
      const change = op.op === "add" ? K.badge("Added", "success") : op.op === "remove" ? K.badge("Removed", "danger") :
        isBeside(op) ? K.badge("Moved") : opDiff(op, ops);
      return K.row({title:object, detail:[d && whole ? "" : field, where.get(op.document)].filter(Boolean).join(" · "), meta:change, role:"listitem"});
    });
  }
  // A step of a replay as a quiet section: the command's title, its result (a count, or why it stopped) muted at the
  // head's end, and the change rows it made.
  function stepSection({title, state, result}, rows, all) {
    const head = result ? [K.statusLine(result, {tone:state === "failed" ? "danger" : undefined})] : [];
    const section = K.section(title, {quiet:true, actions:head}, ...(rows.length ? [K.list(changeRows(rows, all), {role:"list", label:title})] : []));
    section.dataset.state = state;
    return section;
  }
  /** @param {{title?:string, source:string, rows:()=>any[], total?:number, steps?:{title:string, state:string, result?:string,
   *   changes?:number}[], note?:string, applyLabel?:string, apply:()=>Promise<number>}} options */
  // warning: what applying it cannot take back (a release, which Undo does not cross), shown before the changes.
  async function review({title = "Review changes", source, rows, steps, note, warning, applyLabel, apply}) {
    await kit();
    let checked = [], problem = null;
    try { checked = rows(); } catch (error) { problem = error; }
    const shown = checked.slice(0, 200), parts = [];
    if (warning) parts.push(K.notice({tone:"warning", text:warning}));
    // Each step holds the rows it made, in order (a step made `changes` operations); without steps, one list.
    if (steps) {
      let at = 0;
      const groups = steps.map(step => { const mine = shown.slice(at, at + Math.max(0, step.changes ?? 0)); at += mine.length; return mine; });
      // Rows beyond the counted ones (a count that fell short) stay with the last step that made changes.
      if (at < shown.length) (groups.findLast(g => g.length) ?? groups.at(-1))?.push(...shown.slice(at));
      parts.push(...steps.map((step, i) => stepSection(step, groups[i], shown)));
    } else if (checked.length) {
      const list = K.list(changeRows(shown), {role:"list", label:"Changes"});
      list.classList.add("intel-review-list");
      parts.push(list);
    }
    if (checked.length > 200) parts.push(K.el("p", "ui-section-note", "Showing 200 of " + checked.length + " changes. All of them apply."));
    if (!checked.length && !problem) parts.push(K.empty({text:"This preview changes nothing in the design."}));
    if (note) parts.push(K.el("p", "ui-section-note", note));
    const message = K.el("div", "intel-review-message");
    message.setAttribute("role", "alert");
    if (problem) message.append(problem.code === "failed" ? K.notice({tone:"danger", title:"Stopped.", text:problem.message}) :
      K.notice({tone:"warning", title:"Out of date.", text:problem.message}));
    parts.push(message);
    let outcome = {status:"cancelled"};
    const label = applyLabel ?? (checked.length === 1 ? "Apply change" : "Apply " + checked.length + " changes");
    const body = K.el("div", "intel-review");
    body.append(...parts);
    // The source (macro or provider, document, revision) is the footer's status, not a subtitle.
    const dialog = G.WaffleShell.dialog({title, size:"small", status:source, body:[body], className:"intel-review-dialog", actions:[
      {label:"Cancel", focus:!!problem},
      {label, primary:true, default:!problem, run: async () => {
        if (problem || !checked.length) return false;
        try {
          const count = await apply();
          if (!count) throw Error("The design did not accept this change. Check edit locks and released revisions.");
          outcome = {status:"applied", count};
        } catch (error) {
          message.replaceChildren(K.notice({tone:error.code === "stale_source" ? "warning" : "danger",
            title:error.code === "stale_source" ? "Out of date." : "Not applied.", text:error.message}));
          return false;
        }
      }}]});
    const applyButton = dialog.querySelector(".is-primary");
    if (applyButton && (problem || !checked.length)) applyButton.disabled = true;
    await dialog.done;
    return outcome;
  }
  // A row's secondary actions behind one small menu button, so a narrow dock keeps its titles.
  function more(label, commands) {
    return G.WaffleNavCommon.actionMenu(K.iconButton("chevron", label, {size:"sm"}),
      commands.map(c => c === "-" ? c : {enabled:true, ...c}));
  }
  const authored = (h = host()) => h?.authoredRevision?.() ?? h?.revision?.();
  // After an apply: one quiet receipt in the surface, with Undo while the change is the last edit. rest: a sentence on what was left out. Undone, here or in the
  // editor, it says so; once another edit follows it has no Undo of its own. revision: authored() after the apply, null where it is not known.
  function receipt(slot, {count, what = "change", rest = "", tone = "success", revision = authored()}, onUndo) {
    const h = host(), session = G.WaffleProjectSession.hold(h), mine = () => session()?.id === h.activeProjectId(), last = () => mine() && authored(h) === revision;
    const text = count + " " + what + (count === 1 ? "" : "s") + " applied as one step." + (rest && " " + rest);
    const followed = () => slot.replaceChildren(K.notice({tone, text:text + (revision == null ? "" : " Other edits followed: step back with Edit › Undo.")}));
    if (!last()) { followed(); return; }
    let pressed = false;
    const off = h.onEdit(edit => {
      if (slot.isConnected && (!mine() || last())) return; // an edit of another project is not one that follows
      off();
      if (!slot.isConnected) return;
      if (!pressed && edit?.source !== "undo") { followed(); return; }
      slot.replaceChildren(K.notice({text:"Undone."}));
      onUndo?.(pressed);
    });
    const undo = K.button("Undo", {variant:"quiet", size:"sm", run: async () => {
      if (!mine()) { h.info("This change is in another project. Open that project to undo it."); return; }
      pressed = true;
      try { await h.act("undo"); } finally { pressed = false; }
    }});
    slot.replaceChildren(K.notice({tone, text, actions:[undo], live:true}));
  }
  // Apply the exact reviewed guarded operations to the live project as one editor step.
  function applyOps(project, proposal, label) {
    const h = host();
    if (h.project() !== project) throw Object.assign(Error("The open project changed. Preview again."), {code:"stale_source"});
    const prepared = G.WaffleProposal.prepare(project, proposal, G.Waffle.validate);
    return prepared.apply((change, touched, scope) => h.edit(change, label, touched, scope));
  }

  // ------------------------------------------------------------------ entry model
  // The "/" palette is the one entry point. Every surface is also a command, so the
  // classic palette, the menus' command search and shortcuts reach it too.
  const commands = new Map(), installed = new Set();
  const SURFACES = {
    ai:[{id:"assist.ask-ai", title:"Ask agent…", run:() => open("ai")}],
    query:[{id:"assist.design-query", title:"Design query", run:() => open("query")}],
    macros:[{id:"assist.macros", title:"Macros", run:() => open("macros")}],
    links:[{id:"assist.open-link", title:"Open Waffle link…", run:() => view("links").then(ui => ui.openPrompt())}]
  };
  const CATEGORY = {ai:"AI", query:"Query", macros:"Macros", links:"Links"};
  async function open(feature, options) {
    if (!enabled(feature)) return null;
    const focusMoved = host().watchFocus();
    const current = options?.current ?? (options?.scope && G.WaffleProjectSession.capture(host(), {document:true}));
    await kit();
    const ui = await view(feature);
    if (!enabled(feature) || current && !current()) return null;
    return ui.open({...options, focusMoved});
  }
  function registerPalette() {
    const P = G.WafflePalette;
    if (!P?.registerProvider || registerPalette.done === P) return;
    registerPalette.done = P;
    P.registerProvider("intel", {label:"Assist", entries:() => [], stream(request, emit) { emit(paletteRows(request.query)); }});
  }
  // Free text offers Ask agent (it only fills the composer); a pasted waffle:// address offers Open link.
  function paletteRows(query) {
    const text = String(query || "").trim();
    if (!text || /^[>@:]/.test(text)) return [];
    const rows = [];
    const url = /^waffle:\/\/\S+$/i.test(text) ? text : null;
    if (url && enabled("links")) rows.push({key:"intel:link", kind:"command", source:"Links", label:"Open link", detail:url,
      run:() => probe({url}, {focus:true})});
    if (!url && enabled("ai") && text.length > 2) rows.push({key:"intel:ask", kind:"command", source:"Agent",
      label:"Ask agent: " + text.slice(0, 120), detail:"Opens Agent with this question. Nothing is sent until you choose Ask.",
      run:() => G.WaffleNavCommon.askAgent(host(), {prompt:text})});
    return rows;
  }
  // The palette's design-query results end with one row that opens the same query in the panel.
  function queryRows(source, result, scope) {
    if (!enabled("query")) return [];
    const more = result?.complete && result.count > (result.rows?.length ?? 0);
    return [{key:"query:panel", kind:"command", label:more ? "Show all " + result.count + " in Query" : "Open in query",
      detail:source, run:() => open("query", {source,scope})}];
  }
  function sync(feature) {
    for (const handle of commands.get(feature) ?? []) handle.dispose();
    commands.delete(feature);
    const on = enabled(feature);
    if (on) installed.add(feature); else installed.delete(feature);
    if (on) commands.set(feature, SURFACES[feature].map(spec => G.WaffleKeymap.registerCommand({...spec, category:CATEGORY[feature],
      run() { Promise.resolve(spec.run()).catch(error => host()?.info(error.message)); }})));
    registerPalette();
    G.addEventListener?.("waffle-palette-ready", registerPalette);
    if (feature === "macros") recordingIndicator();
    if (feature === "links") inspectorWatch();
    if (feature === "query") G.WaffleNavCommon?.ready?.(h => h.registerAction("design-query-panel", () => open("query")));
    const loaded = G[FEATURES[feature]];
    if (loaded?.sync) loaded.sync(on);
    else if (!on) panels.get(feature === "ai" ? "ask" : feature === "query" ? "design-query" : feature)?.dispose();
  }

  // ------------------------------------------------------------------ status bar: recording
  // Only while a macro records. Nothing is added to the status bar otherwise.
  let recorder = null, stopObserver = null;
  function recordingIndicator() {
    stopObserver?.(); stopObserver = null;
    if (!enabled("macros")) { recorder?.remove(); recorder = null; return; }
    stopObserver = G.WaffleButter.observe(event => {
      if (event.id !== "butter.macros.record-status" && (event.id.startsWith("butter.macros.") || recorder)) refreshRecording();
    });
    refreshRecording();
  }
  let pendingStatus = null;
  function refreshRecording() {
    pendingStatus ??= Promise.resolve().then(async () => {
      pendingStatus = null;
      if (!enabled("macros")) return;
      const {result} = await G.WaffleButter.run("butter.macros.record-status", {}, {mode:"read"});
      await kit();
      showRecording(result);
      G.WaffleMacrosUI?.recordingChanged?.(result);
    }).catch(() => { pendingStatus = null; });
  }
  function showRecording(state) {
    if (state.status !== "recording") { recorder?.remove(); recorder = null; return; }
    const bar = D.querySelector(".statusbar");
    if (!bar) return;
    if (!recorder) {
      recorder = K.el("span", "intel-recording");
      bar.insertBefore(recorder, bar.querySelector(".status-right"));
    }
    const text = state.full ? "Recording · " + state.count + " steps · full" : "Recording · " + state.count + (state.count === 1 ? " step" : " steps");
    const stop = K.button("Stop", {variant:"quiet", size:"sm", run:() => view("macros").then(ui => ui.stopRecording())});
    stop.title = "Stop recording and edit the macro";
    recorder.replaceChildren(K.recording(text, {size: "sm"}), stop);
    recorder.dataset.full = String(!!state.full);
  }

  // ------------------------------------------------------------------ Properties: links
  // The Links section joins the Properties inspector after each rebuild while the flag is on.
  // At cold start with no selection, a collapsed disclosure stands in so the Links stack loads
  // only when the user expands it or selects an object.
  let inspectorObserver = null, linksOpen = null, linksMounted = false, standIn = null;
  function inspectorWatch() {
    inspectorObserver?.disconnect(); inspectorObserver = null;
    const inspector = D.getElementById("inspector");
    if (!enabled("links") || !inspector) { inspector?.querySelector(":scope > .intel-links")?.remove(); return; }
    const place = () => {
      // An inspector the editor has not built (a closed dock, or before the first native paint) stays empty.
      if (!enabled("links") || !inspector.childElementCount || inspector.querySelector(":scope > .intel-links")) return;
      // The stand-in a rebuild took away, as the user left it: its toggle event may still be on its way.
      const left = !!standIn && G.WaffleUI.disclosed(standIn);
      if (standIn && left !== (linksOpen === true)) linksOpen = left;
      standIn = null;
      const hasSelection = (host()?.selection?.()?.length ?? 0) > 0;
      if (linksMounted || linksOpen === true || hasSelection) {
        const open = linksOpen === false ? false : undefined;
        linksOpen = null;
        view("links").then(ui => { linksMounted = true; return ui.inspect(inspector, open == null ? undefined : {open}); }).catch(error => G.console?.warn?.(error));
        return;
      }
      const details = D.createElement("details"), summary = D.createElement("summary"),
        collapse = D.createElement("div"), content = D.createElement("div"), body = D.createElement("div");
      details.className = "inspector-disclosure intel-links";
      // The head links-ui.js builds, so it does not change when that arrives.
      const heading = D.createElement("span");
      heading.className = "ui-section-title"; heading.textContent = "Links";
      summary.className = "ui-disclosure-marker"; summary.append(heading);
      summary.dataset.t = "Links";
      collapse.className = "ui-collapse";
      content.className = "ui-collapse-content";
      body.className = "inspector-disclosure-body";
      content.append(body); collapse.append(content); details.append(summary, collapse);
      details.addEventListener("toggle", () => {
        if (!details.isConnected) return;
        linksOpen = G.WaffleUI.disclosed(details);
        if (!linksOpen) return;
        body.setAttribute("aria-busy", "true");
        view("links").then(ui => {
          body.removeAttribute("aria-busy");
          // Mount in the stand-in's current state so collapsing while loading stays collapsed across rebuilds.
          if (details.isConnected) { linksOpen = null; linksMounted = true; return ui.inspect(inspector, {open:G.WaffleUI.disclosed(details)}); }
        }).catch(error => {
          body.removeAttribute("aria-busy");
          G.console?.warn?.(error);
        });
      });
      inspector.append(standIn = details);
    };
    inspectorObserver = new MutationObserver(place);
    inspectorObserver.observe(inspector, {childList:true});
    place();
  }

  async function install(feature) { await kit(); sync(feature); }
  return Object.freeze({install, sync, open, view, dockPanel, probe, review, receipt, authored, applyOps, changeRows,
    queryRows, paletteRows, showRecording, kit, enabled, host, refreshRecording, opDiff, describe, quantity, more});
})();
