"use strict";
// Query: a dock panel with three views. Search edits a native query with completions and
// located diagnostics and previews its matches as they are counted; Saved lists the
// project's saved smart groups; Rules previews what a rule applies to. Every row
// cross-probes through WaffleIntelUI.probe.
globalThis.WaffleQueryUI = (() => {
  const G = globalThis, L = G.WaffleLazy, U = G.WaffleIntelUI, K = G.WaffleUIKit;
  const host = () => G.WaffleNavHost;
  const enabled = () => G.WaffleButter.state("query").enabled;
  let PAGE = 50;
  const COLUMNS = ["designator", "name", "text", "value", "layer", "net.name"];
  const EXAMPLES = ["resistor where value < 1 kΩ", "track where width < 0.2 mm", "capacitor where value >= 100 nF"];
  const KEYWORDS = ["where", "and", "or", "not", "in net", "in class", "in component", "on layer", "near"];
  let panel, tabs, tab = "search", input, list, completion, scopeControl, actions, selectButton, saveButton, builderButton, builderHost, builderCtrl = null, builderOpen = false, editor, results, scope = "project";
  let state = {kind:"empty"}, rows = [], paintedRows = [], cursor = null, active = -1, saved = null, request, scopedInstance, openTicket=0;
  let renderFrame = 0, paintedRequest, hydration, completeFolder, auxiliary, subscriptions = [], fieldHints = null, fieldHintsLoading = false, lastLint = null, pendingLint = null, moveWaiting = false;
  function waitMove(then) {
    const h = host();
    if (!h.drag?.()?.before || !h.afterWorkspaceGesture) return false;
    if (!moveWaiting) {
      moveWaiting = true;
      h.afterWorkspaceGesture(() => { moveWaiting = false; then(); });
    }
    return true;
  }
  const needWorker = async () => G.WaffleDesignWorker ?? L.need("WaffleDesignWorker");
  async function compute(h,operation,args,options) {
    try {
      const worker = G.WaffleDesignWorker ?? await needWorker();
      return options.isCurrent() ? await worker.run(h,operation,args,options) : null;
    } catch (error) {
      if (!options.isCurrent()) return null;
      return {status:"failed",complete:false,diagnostic:{message:error.message}};
    }
  }

  // ------------------------------------------------------------------ completion
  // Kinds first, then keywords after a kind, then field names after where/and/or/not.
  async function suggestions(version) {
    const text = input.value.slice(0, input.selectionStart ?? input.value.length);
    const word = /[\p{L}_.]*$/u.exec(text)[0], before = text.slice(0, text.length - word.length).trim();
    if (!word && !/(?:where|and|or|not)$/i.test(before)) return null;
    const lower = word.toLowerCase(), start = text.length - word.length;
    const previous = /(\S+)\s*$/.exec(before)?.[1]?.toLowerCase();
    let options;
    if (!before) {
      const P = G.WaffleDesignQueryParser ?? await L.need("WaffleDesignQueryParser").catch(() => null);
      options = [...(P?.kinds ?? [])].map(k => ({label:k, insert:k + " "}));
    } else if (["where", "and", "or", "not", "("].includes(previous)) {
      const kind = /^\s*([a-z]+)/i.exec(input.value)?.[1];
      const {signal} = completionRequest = new AbortController();
      const current = () => !signal.aborted && version === complete.version && panel?.open && tab === "search" && enabled();
      const result = await compute(host(),"query-fields",{kind,prefix:word},{signal,isCurrent:current,coalesce:true});
      return result?.options?.length ? {options:result.options,start,end:text.length} : null;
    } else options = KEYWORDS.map(k => ({label:k, insert:k + " "}));
    options = options.filter(o => o.label.toLowerCase().startsWith(lower) && o.label.toLowerCase() !== lower).slice(0, 8);
    return options.length ? {options, start, end:text.length} : null;
  }
  let offer = null, chosen = 0, completionRequest;
  async function complete() {
    const version = ++complete.version;
    completionRequest?.abort(); completionRequest = undefined;
    const next = await suggestions(version);
    if (version !== complete.version || !offer && !next) return;
    offer = next; chosen = 0; paintCompletion();
  }
  complete.version = 0;
  function paintCompletion() {
    completion.hidden = !offer;
    input.setAttribute("aria-expanded", String(!!offer));
    if (!offer) { completion.replaceChildren(); input.removeAttribute("aria-activedescendant"); return; }
    completion.replaceChildren(...offer.options.map((o, i) => {
      const option = K.el("div", "ui-select-option", o.label);
      option.id = "intel-query-option-" + i; option.setAttribute("role", "option"); option.setAttribute("aria-selected", String(i === chosen));
      if (o.detail) option.append(K.el("span", "ui-row-detail", " " + o.detail));
      option.addEventListener("pointerdown", event => { event.preventDefault(); accept(i); });
      return option;
    }));
    input.setAttribute("aria-activedescendant", "intel-query-option-" + chosen);
  }
  function accept(i = chosen) {
    const o = offer?.options[i];
    if (!o) return;
    input.setRangeText(o.insert, offer.start, offer.end, "end");
    offer = null; paintCompletion();
    input.dispatchEvent(new Event("input", {bubbles:true}));
  }
  function dismissCompletion() {
    complete.version++;
    completionRequest?.abort(); completionRequest = undefined;
    if (offer) { offer = null; paintCompletion(); }
  }

  // ------------------------------------------------------------------ search
  function clearMatches() { rows = []; cursor = null; active = -1; list?.removeAttribute("aria-activedescendant"); }
  function cancelQuery(keepRender = false) {
    if (!keepRender && renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
    request?.abort(); request = undefined;
  }
  function cancelHydration() { hydration?.controller.abort(); hydration = undefined; }
  function stopSearch() {
    cancelQuery(); cancelHydration();
    completionRequest?.abort(); completionRequest = undefined;
    auxiliary?.abort(); auxiliary = undefined;
  }
  function projectClosure(h,folder) {
    if (folder === completeFolder) return null;
    if (hydration?.folder === folder) return hydration.done;
    cancelHydration();
    if (folder.completeFor("project")) { completeFolder = folder; return null; }
    // Reading project owners belongs to the open project scope; typing only replaces the query.
    const job = hydration = {folder, controller:new AbortController()};
    job.done = h.requireProjectClosure({purpose:"project",signal:job.controller.signal}).then(() => {
      if (hydration === job && !job.controller.signal.aborted) completeFolder = folder;
    }).finally(() => {
      if (hydration === job) hydration = undefined;
    });
    return job.done;
  }
  function scheduleRender() {
    if (!renderFrame) renderFrame = requestAnimationFrame(() => { renderFrame = 0; render(); });
  }
  function needsSearch(inFlight = false, source = input.value.trim()) {
    return state.stale || !inFlight && (state.kind === "compiling" || state.kind === "counting") ||
      state.revision != null && state.revision !== host().revision() || source !== (state.source ?? "");
  }
  function setScope(value) {
    scope = value;
    scopeControl.select(value);
  }
  async function run({more = false,coalesce = false,automatic = false} = {}) {
    if (!panel?.open || tab !== "search" || more && (!cursor || !currentRows())) return;
    cancelQuery(true);
    const source = input.value.trim();
    if (!source) { cancelHydration(); state = {kind:"empty"}; clearMatches(); render(); return; }
    const h = host();
    if (!automatic) h.putMoveBack?.();
    const project = h.project(), revision = h.revision(), documentId = scope === "document" ? h.currentId() : undefined;
    if (documentId) cancelHydration();
    const {signal} = request = new AbortController();
    const current = () => !signal.aborted && panel?.open && tab === "search" && source === input.value.trim() && h.project() === project &&
      h.revision() === revision && (!documentId || documentId === h.currentId()) && enabled() && !h.drag?.()?.before;
    if (!more) { state = {kind:"compiling", source, revision}; clearMatches(); scheduleRender(); }
    const folder = !documentId && h.folderProject?.();
    if (folder) {
      try {
        const closure = projectClosure(h,folder);
        if (closure) { state = {...state, hydrating:true}; scheduleRender(); await closure; }
      } catch (error) { if (current()) { state = {kind:"failed", source, message:error.message}; render(); } return; }
    }
    if (!current()) return;
    if (saved && saved.source !== source) saved = null;
    // A saved group runs by its durable ID, so a deleted definition reads as missing, not as no matches.
    const query = saved?.source === source ? {savedQueryId:saved.id} : source;
    const result = await compute(h,"query-search",{
      query,documentId:saved ? undefined : documentId,limit:PAGE,fields:saved ? undefined : COLUMNS,
      instanceId:scopedInstance?.documentId === documentId ? scopedInstance?.instanceId : undefined,
      cursor:more ? cursor : undefined,preview:!more
    },{
      signal,isCurrent:current,coalesce,onProgress:more ? undefined : ({hints,page}) => {
        if (!current()) return;
        const firstRows = !rows.length && page?.rows.length;
        state = {...state, kind:"counting", ...(hints && {hints}), lowerBound:page?.lowerBound ?? state.lowerBound ?? 0};
        if (page?.rows.length > rows.length) rows = page.rows;
        if (firstRows) render();
        else scheduleRender();
      }
    });
    if (!result || !current()) {
      if (automatic && h.drag?.()?.before && panel?.open && tab === "search" && enabled()) refreshSearch();
      return;
    }
    if (result.hints) state = {...state,hints:result.hints};
    if (more && result.status === "stale") return run();
    if (result.status === "complete") {
      rows = more ? [...rows, ...result.rows] : result.rows;
      cursor = result.cursor;
      state = {...state, kind:"complete", count:result.count, documentName:result.documentName, revision};
    } else if (result.status === "failed") {
      const message = result.diagnostic?.message;
      if (more) { h.info(message); return; }
      if (state.lowerBound) state = {...state,kind:"partial",message};
      else state = {kind:"failed",source,revision,message};
    } else if (["partial", "budget", "error"].includes(result.status) && result.lowerBound != null) {
      rows = more ? [...rows, ...(result.rows ?? [])] : result.rows ?? [];
      cursor = null;
      state = {...state, kind:"partial", lowerBound:result.lowerBound, message:result.diagnostic?.message};
    } else {
      clearMatches();
      state = {...state, kind:result.status === "denied" ? "denied" : result.status === "cancelled" ? "cancelled" :
        result.status === "missing" ? "missing" : "diagnostic", result};
    }
    if (!more && (state.kind === "complete" || state.kind === "partial")) requestLint(h,{source,documentId,revision,project},current,signal);
    render();
  }
  // Lint notes come from the worker once a search settles, so parsing, compiling and the project's names stay off
  // the editor thread. They show while the source, scope, revision and project still match the ones linted.
  const sameLint = (a, b) => !!a && !!b && a.source === b.source && a.documentId === b.documentId && a.revision === b.revision && a.project === b.project;
  function requestLint(h, key, isCurrent, signal) {
    if (sameLint(lastLint?.key, key) || sameLint(pendingLint, key)) return;
    pendingLint = key;
    compute(h,"query-lint",{query:key.source,documentId:key.documentId},{signal,isCurrent,coalesce:true}).then(result => {
      if (pendingLint === key) pendingLint = null;
      if (!Array.isArray(result?.issues) || !isCurrent()) return;
      lastLint = {key, warns:result.issues};
      if (result.issues.length) render();
    });
  }
  function refreshSearch() {
    if (!input.value.trim()) return;
    state = {...state, stale:true};
    if (waitMove(() => { if (panel?.open && tab === "search" && enabled() && state.stale) run({coalesce:true, automatic:true}); })) return;
    run({coalesce:true, automatic:true});
  }

  function rowFor(row, index) {
    const f = row.fields ?? {}, d = row.presentation;
    const label = row.pin != null ? (f.designator ?? d.label) + "." + row.pin : f.designator ?? f.name ?? f.text ?? d.label;
    const extra = [U.quantity(f.value), f.layer ?? d.layer, row.kind !== "part" && row.kind !== "net" ? f["net.name"] : null].filter(Boolean).join(" · ");
    const r = K.row({title:String(label), detail:[f.designator ? d.kind : null, d.document, row.instanceId && "occurrence " + row.instanceId].filter(Boolean).join(" · "),
      meta:extra || d.kind, selected:index === active});
    r.id = "intel-query-match-" + index;
    r.dataset.index = String(index);
    return r;
  }
  function paintRows() {
    if (rows === paintedRows) return;
    // Progress pages contain copies of the same projected rows returned at completion.
    const sameSearch = request && paintedRequest === request;
    let first = 0;
    while (first < rows.length) {
      const row = rows[first], old = paintedRows[first];
      if (row !== old && !(sameSearch && old && row.id === old.id && row.documentId === old.documentId &&
          row.instanceId === old.instanceId)) break;
      first++;
    }
    while (list.children.length > first) list.lastElementChild.remove();
    list.append(...rows.slice(first).map((row,i) => rowFor(row,first+i)));
    paintedRows = rows; paintedRequest = request;
  }
  const currentRows = () => rows === paintedRows && !state.stale && state.revision === host().revision() && state.source === input.value.trim();
  function setActive(index, probe) {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = Math.max(0, Math.min(rows.length - 1, index));
    const row = list.children[active];
    row?.setAttribute("aria-selected", "true");
    if (row?.id) list.setAttribute("aria-activedescendant", row.id);
    else list.removeAttribute("aria-activedescendant");
    row?.scrollIntoView({block:"nearest"});
    if (probe && rows[active]) U.probe(rows[active]);
  }
  async function selectAll() {
    if (!currentRows()) return;
    const h = host();
    h.putMoveBack?.();
    const source = input.value.trim(), project = h.project(), revision = h.revision(), documentId = h.currentId();
    const {signal} = request ??= new AbortController();
    const current = () => !signal.aborted && panel?.open && enabled() && h.project() === project && h.revision() === revision &&
      h.currentId() === documentId && source === input.value.trim() && !h.drag?.()?.before;
    const query = saved?.source === source ? {savedQueryId:saved.id} : source;
    const result = await compute(h,"query-selection",{
      query,documentId,instanceId:scopedInstance?.documentId === documentId ? scopedInstance?.instanceId : undefined
    },{signal,isCurrent:current});
    if (!result || !current()) return;
    if (!result.complete) { h.info(result.diagnostic?.message ?? "Narrow the query before selecting."); return; }
    h.select(result.ids);
    h.info(result.ids.length ? result.ids.length + " selected in " + result.documentName : "Nothing in " + result.documentName + " matches.");
  }

  function located(source, span, message) {
    const echo = K.el("pre", "ui-code intel-query-echo");
    const [a, b] = Array.isArray(span) ? span : [0, 0];
    const end = Math.max(b, a + 1);
    echo.append(source.slice(0, a));
    const mark = K.el("span", "ui-error-span", source.slice(a, end) || " ");
    echo.append(mark, source.slice(end));
    return [echo, K.notice({tone:"danger", text:message, live:true})];
  }
  function countLine() {
    const s = state;
    if (s.kind === "compiling") return K.statusLine(s.hydrating ? "Loading the rest of the project…" : "Checking…", {busy:true});
    if (s.kind === "counting") return K.statusLine(s.lowerBound ? "At least " + s.lowerBound + " · counting…" : "Counting matches…", {busy:true});
    if (s.kind === "complete") return K.statusLine(s.count === 0 ? "No matches" : s.count + (s.count === 1 ? " match" : " matches") +
      (s.stale ? " · updating…" : ""), {busy:!!s.stale});
    if (s.kind === "partial") return K.statusLine("At least " + s.lowerBound + " · count incomplete", {tone:"warning"});
    return null;
  }
  const queryKind = () => /^\s*([a-z]+)/i.exec(input?.value || "")?.[1] || "object";
  const declareHints = (s = state) => s.kind === "empty" ? [] : (s.hints ?? []).filter(h => h.code === "declare-unit");
  function attachFieldHints() {
    if (fieldHints || !input || !G.WaffleQueryFieldUI) return;
    const h = host();
    fieldHints = G.WaffleQueryFieldUI.attach(input, {
      project: () => h.project(), host: h, changed: () => run(),
      context: () => ({kind: queryKind(), definitions: h.project()?.library}),
      result: () => ({hints: declareHints()})
    });
  }
  function syncFieldHints(hints) {
    if (!hints.length) { fieldHints?.update({hints: []}, {}); return; }
    if (!G.WaffleQueryFieldUI) {
      if (!fieldHintsLoading) {
        fieldHintsLoading = true;
        L.need("WaffleQueryFieldUI").then(() => {
          fieldHintsLoading = false;
          if (!panel?.open || tab !== "search" || !enabled()) return;
          attachFieldHints();
          fieldHints?.update({hints: declareHints()}, {kind: queryKind(), definitions: host().project()?.library});
        }, () => { fieldHintsLoading = false; });
      }
      return;
    }
    attachFieldHints();
    fieldHints?.update({hints}, {kind: queryKind(), definitions: host().project()?.library});
  }
  function syncBuilder() {
    if (builderCtrl && builderOpen) builderCtrl.syncFromText(input.value.trim());
  }
  function renderSearch() {
    const out = [], s = state;
    if (s.kind === "diagnostic" && !(offer && s.source === input.value.trim())) {
      const d = s.result?.diagnostic;
      const title = {unit:"Unit mismatch", stale:"The design changed", missing:"Missing reference", scope:"Scope conflict"}[d?.code];
      out.push(...located(s.source, d?.span, (title ? title + ". " : "") + (d?.message || G.WaffleDesignQuery?.unavailable() || "The query is unavailable.")));
    }
    const trimmedSource = input.value.trim();
    if (trimmedSource && s.kind !== "diagnostic" && s.kind !== "compiling" && s.kind !== "counting" && lastLint) {
      const h = host(), key = {source:trimmedSource, documentId:scope === "document" ? h.currentId() : undefined, revision:h.revision(), project:h.project()};
      for (const issue of sameLint(lastLint.key, key) ? lastLint.warns : []) {
        out.push(K.notice({tone:issue.severity === "warning" ? "warning" : "info", text:issue.message}));
      }
    }
    const units = (s.hints ?? []).filter(h => h.code === "inferred-unit" && h.unit)
      .map(h => (typeof h.field === "object" ? h.field.id : h.field) + " in " + h.unit);
    if (units.length) out.push(K.statusLine("Units inferred: " + [...new Set(units)].join(" · ")));
    const alternatives = (s.hints ?? []).filter(h => h.code === "case-alternative" && Array.isArray(h.span) && typeof h.replacement === "string");
    if (alternatives.length) out.push(K.toolbar(alternatives.slice(0, 4).map(h => K.button("Use " + h.replacement, {variant:"quiet", size:"sm",
      run:() => { input.setRangeText(h.replacement, h.span[0], h.span[1], "end"); syncBuilder(); run(); }})), {label:"Suggestions"}));
    syncFieldHints(declareHints(s));
    selectButton.hidden = s.kind !== "complete" || !s.count;
    saveButton.hidden = !input.value.trim() || s.kind === "diagnostic";
    out.push(actions);
    if (builderHost) out.push(builderHost);
    const count = countLine();
    if (count) { count.setAttribute("aria-live", "polite"); out.push(count); }
    paintRows();
    if (s.kind === "empty") {
      out.push(K.empty({text:"Type a query, such as an object kind and a condition. Results update as you type."}),
        K.section("Examples", {quiet:true}, K.list(EXAMPLES.map(e => K.row({title:e, icon:"search", run:() => { input.value = e; syncBuilder(); run(); input.focus(); }})), {label:"Examples"})));
      return out;
    }
    if (s.kind === "denied") out.push(K.notice({tone:"danger", title:"Not allowed.", text:"This query reads a scope you cannot open."}));
    if (s.kind === "missing") out.push(K.notice({tone:"warning", title:"Saved query missing.", text:"The saved definition is no longer in this project. This is not the same as no matches."}));
    if (s.kind === "failed") out.push(K.notice({tone:"danger", title:"Not run.", text:s.message, live:true}));
    if (s.kind === "partial") out.push(K.notice({tone:"warning", title:"Incomplete.", text:(s.message ?? "Part of the design could not be checked.") +
      " The rows shown matched; the count is a lower bound, not exact."}));
    if (s.kind === "complete" && s.count === 0) out.push(K.empty({text:"Nothing in " + (scope === "document" ? s.documentName ?? "this document" : "the project") +
      " matches. The query ran on every object."}));
    if (rows.length) out.push(list);
    if (cursor && s.kind === "complete") {
      const more = K.button("Show " + Math.min(PAGE, s.count - rows.length) + " more", {variant:"quiet", size:"sm", run:() => run({more:true})});
      more.classList.add("intel-query-more");
      out.push(K.statusLine("Showing " + rows.length + " of " + s.count), more);
    }
    return out;
  }

  // ------------------------------------------------------------------ saved smart groups
  async function renderSaved() {
    const h = host(), project = h.project(), revision = h.revision(), readOnly = !!project.atriumCompat?.readOnly;
    auxiliary?.abort();
    const {signal} = auxiliary = new AbortController();
    const current = () => !signal.aborted && panel?.open && tab === "saved" && enabled() && h.project() === project && h.revision() === revision && !h.drag?.()?.before;
    const result = await compute(h,"query-saved",{},{signal,isCurrent:current});
    if (!result || !current()) {
      if (h.drag?.()?.before && panel?.open && tab === "saved" && enabled()) waitMove(() => { if (panel?.open && tab === "saved" && enabled()) render(); });
      return null;
    }
    const out = [];
    if (readOnly) out.push(K.notice({tone:"info", title:"Read-only project.", text:"Saved groups can run but cannot change."}));
    if (!result.complete) return [...out, K.notice({tone:"danger", title:"Unavailable.", text:result.diagnostic?.message})];
    const records = result.records;
    if (!records.length) return [...out, K.empty({title:"No saved groups", text:"Save a query from Search to reuse it in views, tables and macros.",
      actions:[K.button("Search…", {size:"sm", run:() => setTab("search")})]})];
    const rowsOut = [];
    for (const r of records) {
      const code = r.diagnostic?.code;
      const meta = K.el("span", "intel-row-badges");
      if (r.duplicateName) meta.append(K.badge("Duplicate name", "warning"));
      if (code === "language" || code === "version") meta.append(K.badge("Newer language", "warning"));
      else if (code) meta.append(K.badge("Needs repair", "danger"));
      if (r.columns?.length) meta.append(K.badge(WaffleI18n.plural(r.columns.length, "column")));
      const actions = [K.button("Run", {variant:"quiet", size:"sm", run:() => current() && openSaved(r)})];
      if (!readOnly) actions.push(U.more("More actions for " + r.name, [{label:"Rename…", run:() => current() && saveDialog(r)}, {label:"Delete…", run:() => current() && deleteSaved(r)}]));
      const row = K.row({title:r.name, detail:r.documentName + " · " + r.query.source, meta, actions, state:code ? "broken" : undefined, role:"listitem"});
      if (code) row.title = r.diagnostic.message;
      rowsOut.push(row);
    }
    out.push(K.section("Saved groups", {actions:[K.count(records.length, {label:records.length + " saved"})]}, K.list(rowsOut, {role:"list"})));
    return out;
  }
  function openSaved(record) {
    return open({source:record.query.source,scope:record.scope,savedRecord:record});
  }
  // Save a query, or rename a saved group. Renaming asks for one name: the title names the field, which has no caption.
  async function saveDialog(existing) {
    const h = host(), name = K.field({value:existing?.name ?? "", label:"Name", placeholder:"Low-value resistors"});
    const current = G.WaffleProjectSession.capture(h, {document:!existing, revision:true}), source = input.value.trim();
    const where = K.segmented([["project", "Project"], ["document", h.doc().name]], {value:existing ? (existing.scope.documentId ? "document" : "project") : scope, label:"Scope"});
    const message = existing ? K.statusLine("", {tone:"danger"}) : K.el("span", "ui-prop-error");
    message.setAttribute("role", "alert");
    message.hidden = true;
    const nameRow = existing ? K.el("div", "ui-field-row") : K.propRow("Name", name);
    if (existing) nameRow.append(name);
    nameRow.append(message);
    const showError = text => {
      (message.querySelector(".ui-status-text") || message).textContent = text;
      message.hidden = false;
      name.setAttribute("aria-invalid", "true");
      name.focus();
    };
    name.addEventListener("input", () => {
      name.removeAttribute("aria-invalid");
      message.hidden = true;
    });
    const body = [nameRow, ...(existing ? [] : [K.propRow("Scope", where), K.propRow("Query", source, {code:true})])];
    const d = G.WaffleShell.dialog({title:existing ? "Rename saved group" : "Save query", size:"small", labelWidth:120, body, actions:[{label:"Cancel", role:"dismiss"},
      {label:existing ? "Rename" : "Save", role:"primary", run:async () => {
        if (!current()) return d.close();
        const value = name.value.trim();
        if (!value) { showError("Enter a name."); return false; }
        const chosenScope = where.querySelector("[aria-checked=true]")?.value === "document" ? {documentId:h.currentId()} : {};
        try {
          const receipt = await G.WaffleButterEditor.apply("butter.query.save-query", existing ? {id:existing.id, name:value} :
            {name:value, source, scope:chosenScope});
          if (receipt.result.complete === false) throw Error(receipt.result.diagnostic?.message ?? "Not saved.");
        } catch (error) { showError(error.message); return false; }
      }}]});
    name.focus();
    const done = await d.done;
    if (done === "Save" || done === "Rename") { h.info(existing ? "Renamed" : "Saved to this project · Undo reverts it"); if (tab === "saved") render(); }
  }
  async function deleteSaved(record) {
    const current = G.WaffleProjectSession.capture(host(), {revision:true});
    const d = G.WaffleShell.dialog({title:"Delete " + record.name + "?", body:[K.el("p", null,
      "Views, tables and macros that use this group keep their reference and show it as missing. Undo restores it.")],
    actions:[{label:"Cancel", role:"dismiss"}, {label:"Delete", role:"primary", variant:"danger", run:async () => {
      if (!current()) return;
      await G.WaffleButterEditor.apply("butter.query.delete-saved", {id:record.id});
    }}]});
    if (await d.done === "Delete") render();
  }

  // ------------------------------------------------------------------ rule applicability
  let ruleId = null;
  const expanded = new Set();
  async function renderRules() {
    const h = host();
    if (h.drag?.()?.before && h.afterWorkspaceGesture) await h.afterWorkspaceGesture(() => {});
    if (!panel?.open || tab !== "rules" || !enabled()) return null;
    const doc = h.doc(), project = h.project(), revision = h.revision();
    let moved = false;
    const current = () => panel?.open && tab === "rules" && enabled() && h.project() === project && h.doc() === doc &&
      h.revision() === revision && !h.drag?.()?.before && !moved;
    const off = h.on?.("move-end", changed => { moved ||= changed; });
    const retryIfMoved = () => {
      if (panel?.open && tab === "rules" && enabled()) {
        if (h.drag?.()?.before) waitMove(() => { if (panel?.open && tab === "rules" && enabled()) render(); });
        else if (moved) render();
      }
      return null;
    };
    try {
      await L.need("WaffleRules").catch(() => null);
      if (!current()) return retryIfMoved();
      const R = G.WaffleRules, defs = new Map(project.library.map(d => [d.id, d]));
      const drc = doc.kind === "pcb" ? R?.compiled?.(doc, {project, defs})?.set.list ?? [] : [];
      const erc = doc.kind === "schematic" ? (project.rules?.list ?? []).filter(r => G.WaffleProjectRules?.isErc(r.type)) : [];
      const rules = [...drc, ...erc];
      if (!rules.length) return [K.empty({text:"This document has no rules to preview. Open a board or a schematic with rules."})];
      if (!rules.some(r => r.id === ruleId)) ruleId = rules[0].id;
      const pick = K.select(rules.map(r => [r.id, r.name + (r.enabled === false ? " (off)" : "")]), {value:ruleId, label:"Rule",
        onChange:value => { ruleId = value; host().putMoveBack?.(); render(); }});
      const out = [K.propRow("Rule", pick)];
      const S = G.WaffleQueryService ?? await L.need("WaffleQueryService");
      if (!current()) return retryIfMoved();
      const result = await S.applicability(ruleId, {project, revision, enabled, documentId:doc.id, limit:100, isCurrent:current});
      if (!current()) return retryIfMoved();
      if (result.status !== "complete" && result.status !== "partial") return [...out, K.notice({tone:"danger", title:"Unavailable.", text:result.diagnostic?.message})];
      const coverage = {"check-candidates":"Every check candidate", "scope-only":"Scope only", "reported-check-subjects":"Reported findings only", none:"No preview"}[result.coverage];
      const badges = K.el("span", "intel-row-badges");
      badges.append(K.badge(result.domain.toUpperCase()), K.badge(coverage, result.coverage === "check-candidates" ? "success" : "warning"));
      if (result.enabled === false) badges.append(K.badge("Off"));
      out.push(K.propRow("Coverage", badges));
      for (const d of result.diagnostics) out.push(K.el("p", "ui-section-note", d.message));
      // Most telling first: findings, where the rule wins, the pairs it checks, then its scope.
      // Each list shows eight rows until expanded, so a 50-member scope does not bury the rest.
      const SHOWN = 8;
      const collapsible = (title, rowsIn, count, note, empty) => {
        const key = ruleId + ":" + title, all = expanded.has(key);
        const list = K.list(rowsIn.slice(0, all ? rowsIn.length : SHOWN), {role:"list", label:title});
        const s = K.section(title, {quiet:true, level:4, actions:[K.count(count)], note}, rowsIn.length ? list : K.empty({text:empty}));
        if (rowsIn.length > SHOWN && !all) s.append(K.button("Show all " + count, {variant:"quiet", size:"sm", run:() => { expanded.add(key); render(); }}));
        return s;
      };
      const member = r => { const d = U.describe({...r, documentId:r.documentId ?? doc.id});
        return K.row({title:d.label, detail:d.layer ?? d.kind, run:() => U.probe({documentId:r.documentId ?? doc.id, id:r.ownerId ?? r.id, pin:r.pin})}); };
      out.push(collapsible("Findings", result.violations.map(v => K.row({title:v.message ?? v.rule ?? "Finding",
        detail:[v.actual, v.required].filter(x => x != null).join(" · "), run:v.id ? () => U.probe({documentId:doc.id, id:v.objectId ?? v.id}) : undefined})),
        result.violations.length, undefined, "No findings for this rule."));
      out.push(collapsible("Wins here", result.winners.rows.map(member), result.winners.count,
        "Objects where this rule has the highest priority. Other scope members are shadowed by a higher rule.", "This rule wins nowhere."));
      if (result.pairs.count) out.push(collapsible("Checked pairs", result.pairs.rows.map(([a, b]) => K.row({title:U.describe({...a, documentId:a.documentId ?? doc.id}).label + " ↔ " +
        U.describe({...b, documentId:b.documentId ?? doc.id}).label, run:() => U.probe({documentId:a.documentId ?? doc.id, id:a.ownerId ?? a.id})})), result.pairs.count));
      out.push(collapsible(result.scope2.count ? "First scope" : "Scope", result.scope.rows.map(member), result.scope.count, undefined, "Nothing is in scope."));
      if (result.scope2.count) out.push(collapsible("Second scope", result.scope2.rows.map(member), result.scope2.count));
      return out;
    } finally { off?.(); }
  }

  // ------------------------------------------------------------------ panel
  async function render() {
    if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
    if (!panel?.open) return;
    const version = ++render.version;
    const nodes = tab === "search" ? renderSearch() : tab === "saved" ? await renderSaved() : await renderRules();
    if (!nodes || !panel?.open || version !== render.version) return;
    // The editor stays in place while results change, so typing never loses focus.
    if (tab !== "search") { panel.body.replaceChildren(...nodes); return; }
    showSearch();
    // Keep controls and rows connected while their status and paging controls change.
    for (const child of [...results.children]) if (!nodes.includes(child)) child.remove();
    let next = results.firstElementChild;
    for (const node of nodes) {
      if (node === next) next = next.nextElementSibling;
      else results.insertBefore(node,next);
    }
  }
  render.version = 0;
  function showSearch() {
    if (editor.parentNode !== panel.body) panel.body.replaceChildren(editor, results);
  }
  function setTab(id, runSearch = false) {
    if (tab !== id) {
      stopSearch();
      if (tab === "search") dismissCompletion();
    }
    tab = id;
    for (const b of tabs.querySelectorAll(".ui-tab")) { const on = b.value === id; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
    if (id === "search" && (runSearch || needsSearch())) {
      render.version++;
      showSearch(); run();
    } else { if (id === "saved" || id === "rules") host().putMoveBack?.(); render(); }
  }
  function build() {
    panel = U.dockPanel({id:"design-query", title:"Query", onHide:stopSearch});
    const spec = {id:"design-query", title:"Query", element:panel.el, area:"right", action:"design-query-panel"};
    if (G.WaffleDock?.register) G.WaffleDock.register(spec); else (G.WaffleDockPending ||= []).push(spec);
    tabs = K.tabs([["search", "Search"], ["saved", "Saved"], ["rules", "Rules"]], {value:tab, strip:true, label:"Query views", onChange:id => setTab(id)});
    panel.strip.append(tabs); panel.strip.hidden = false;
    input = /** @type {HTMLTextAreaElement} */ (K.el("textarea", "ui-field intel-query-source"));
    input.rows = 2; input.spellcheck = false; input.placeholder = "Type a query";
    input.setAttribute("aria-label", "Query"); input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list"); input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", "intel-query-completions");
    completion = K.el("div", "ui-select-list intel-completion");
    completion.dataset.completion = ""; completion.id = "intel-query-completions";
    completion.setAttribute("role", "listbox"); completion.setAttribute("aria-label", "Suggestions"); completion.hidden = true;
    editor = K.el("div", "intel-query-editor");
    editor.append(input, completion);
    results = K.el("div", "intel-query-results");
    function searchInput(event) {
      const source = input.value.trim();
      if (builderCtrl && builderOpen) builderCtrl.syncFromText(source);
      if (needsSearch(!!request,source)) {
        // The worker coalesces individual keys independently of renderer paints.
        const committed = event.type === "compositionend" || event.inputType === "insertFromPaste" || event.data?.length > 1;
        run({coalesce:!committed});
      }
      complete();
    }
    input.addEventListener("input", event => {
      if (event.isComposing) { dismissCompletion(); cancelQuery(); }
      else searchInput(event);
    });
    input.addEventListener("compositionend", searchInput);
    input.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (offer && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault(); chosen = (chosen + (event.key === "ArrowDown" ? 1 : -1) + offer.options.length) % offer.options.length; paintCompletion(); return;
      }
      if (offer && (event.key === "Tab" || event.key === "Enter")) { event.preventDefault(); accept(); return; }
      if (offer && event.key === "Escape") { event.preventDefault(); dismissCompletion(); return; }
      if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); run(); return; }
      if (event.key === "ArrowDown" && rows.length && currentRows() && !input.value.slice(input.selectionStart).includes("\n")) { event.preventDefault(); list.focus(); setActive(Math.max(active, 0), true); }
      if (event.key === "Escape" && input.value) { event.preventDefault(); input.value = ""; syncBuilder(); run(); }
    });
    input.addEventListener("blur", dismissCompletion);
    list = K.list([], {label:"Matches"});
    list.tabIndex = 0;
    list.dataset.layout = "flush";
    list.addEventListener("click", event => {
      const row = event.target.closest("[data-index]");
      if (row && currentRows()) setActive(Number(row.dataset.index), true);
    });
    list.addEventListener("dblclick", event => {
      const row = event.target.closest("[data-index]");
      if (row && currentRows()) U.probe(rows[Number(row.dataset.index)], {focus:true});
    });
    list.addEventListener("keydown", event => {
      if (!currentRows()) return;
      const step = {ArrowDown:1, ArrowUp:-1, PageDown:10, PageUp:-10}[event.key];
      if (step) { event.preventDefault(); if (active <= 0 && step < 0) { input.focus(); return; } setActive(active + step, true); }
      else if (event.key === "Enter") { event.preventDefault(); if (rows[active]) U.probe(rows[active], {focus:true}); }
      else if (event.key === "Home" || event.key === "End") { event.preventDefault(); setActive(event.key === "Home" ? 0 : rows.length - 1, true); }
    });
    scopeControl = K.segmented([["project", "Project"], ["document", "Document"]], {value:scope, size:"sm", label:"Scope",
      onChange:value => { scopedInstance=undefined; setScope(value); run(); }});
    selectButton = K.button("Select", {size:"sm", variant:"quiet", run:selectAll});
    saveButton = K.button("Save…", {size:"sm", variant:"quiet", run:() => saveDialog()});
    builderHost = K.el("div", "intel-query-builder");
    builderHost.hidden = true;
    async function toggleBuilder() {
      builderOpen = !builderOpen;
      builderButton.setAttribute("aria-pressed", String(builderOpen));
      builderHost.hidden = !builderOpen;
      if (!builderOpen) return;
      const QB = G.WaffleQueryBuilder ?? await L.need("WaffleQueryBuilder").catch(() => null);
      if (!QB || !builderOpen || !panel?.open) {
        builderOpen = false;
        builderButton.setAttribute("aria-pressed", "false");
        builderHost.hidden = true;
        return;
      }
      if (!builderCtrl) {
        builderCtrl = QB.mount(builderHost, {
          project: () => host().project(),
          doc: () => host().doc(),
          initialSource: input.value.trim(),
          onChange: text => {
            if (input.value.trim() !== text) {
              input.value = text;
              run({coalesce: true});
            }
          }
        });
      } else {
        builderCtrl.syncFromText(input.value.trim());
      }
    }
    builderButton = K.button("Builder", {size:"sm", variant:"quiet", pressed:false, run:toggleBuilder});
    actions = K.el("div", "intel-query-actions");
    actions.append(scopeControl, builderButton, selectButton, saveButton);
    const h = host();
    const renderView = () => {
      if (waitMove(() => { if (panel?.open && (tab === "saved" || tab === "rules") && enabled()) render(); })) return;
      render();
    };
    const changed = () => tab === "saved" || tab === "rules" ? renderView() : refreshSearch();
    subscriptions = [
      h.on("change", changed),
      h.on("document", () => { if (builderCtrl && builderOpen) builderCtrl.refresh(); if (scope === "document") refreshSearch(); if (tab === "rules") renderView(); }),
      h.on("folder-owner", () => {
        completeFolder = undefined;
        if (!hydration) {
          if (tab === "saved") renderView();
          else refreshSearch();
        }
      }),
      h.on("replace", detail => {
        if (detail?.sameProject) return changed();
        stopSearch(); dismissCompletion(); saved = null; scopedInstance = undefined;
        completeFolder = undefined; lastLint = null; pendingLint = null;
        clearMatches(); state = {kind:"empty"}; input.value = ""; syncBuilder(); render();
      })
    ];
  }
  async function open({source,scope:targetScope,savedRecord,focusMoved} = {}) {
    if (!enabled()) return null;
    if (!panel) build();
    const livePanel=panel, h=host(), project=h.project(), ticket=++openTicket;
    needWorker().catch(() => {});
    L.need("WaffleDesignQueryParser").catch(() => {});
    livePanel.show();
    if (source != null) {
      stopSearch(); dismissCompletion();
      const targetDoc=targetScope?.documentId;
      if (targetDoc && h.currentId() !== targetDoc) await h.selectDocument(targetDoc);
      if(ticket!==openTicket || panel!==livePanel || !livePanel.open || h.project()!==project ||
        targetDoc && h.currentId()!==targetDoc)return null;
      saved = savedRecord ? {id:savedRecord.id,source:savedRecord.query.source,name:savedRecord.name} : null;
      scopedInstance = !saved && targetScope?.instanceId ? targetScope : undefined;
      if (targetScope) {
        setScope(targetDoc ? "document" : "project");
      }
      input.value = source; if (builderCtrl && builderOpen) builderCtrl.syncFromText(source.trim()); setTab("search", true);
    } else setTab(tab);
    if (tab === "search" && !focusMoved?.()) input.focus();
    return livePanel;
  }
  function sync(on) {
    if (on) return;
    stopSearch(); dismissCompletion(); render.version++;
    for (const unsubscribe of subscriptions) unsubscribe();
    subscriptions = [];
    fieldHints?.dispose(); fieldHints = null; fieldHintsLoading = false;
    builderCtrl?.dispose(); builderCtrl = null; builderOpen = false; builderHost = null;
    panel?.dispose(); panel = null; saved = null; scopedInstance = undefined; lastLint = null; pendingLint = null;
    clearMatches(); paintedRows = []; paintedRequest = undefined; state = {kind:"empty"}; moveWaiting = false;
  }
  return Object.freeze({open, sync, run, setTab, state:() => state, rows:() => rows, set pageSize(n) { PAGE = n; }});
})();
