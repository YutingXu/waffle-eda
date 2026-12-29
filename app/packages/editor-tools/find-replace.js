"use strict";
// Find and Replace text (Edit menu, Ctrl/⌘+F on schematics, Ctrl/⌘+H): designators,
// comments, net labels, ports, power ports, off sheet connectors, sheet symbols and entries,
// part parameters and free text, on the current document, the selection or the whole
// project. Case, whole-word and regular-expression options. Replace All is one undo step.
//
//   WaffleFindReplace.search(project, {query, scope, docId, selection, matchCase, wholeWord, regex, fields})
//     -> [{docId, docName, id, kind, field, key, label, text, index, length}]
//   WaffleFindReplace.replace(project, hits, replacement, options) -> {changed, skipped: [{docId, id, reason, locked}]}
// fields: {designators, comments, labels, parameters, text} (all true by default).
globalThis.WaffleFindReplace = (() => {
  const FIELD_LABELS = {designators:"Designators", comments:"Comments", labels:"Net labels and ports", parameters:"Parameters", text:"Text"};
  const ALL_FIELDS = {designators:true, comments:true, labels:true, parameters:true, text:true};
  const KIND_NAMES = {part:"Part", netlabel:"Net label", power:"Power port", port:"Port", offsheet:"Off sheet", sheetsymbol:"Sheet symbol", label:"Text", textframe:"Text frame"};
  const escape = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Regular expressions that can backtrack exponentially are refused: a quantified group that
  // itself contains a quantifier or an alternation ((a+)+, (a|aa)*, (x\d*){2,}), and
  // backreferences. Typed by the user or sent over MCP, they would otherwise freeze the thread.
  const MAX_REGEX = 200, BUDGET_MS = 2000, MAX_FIELD = 20000, MAX_RESULTS = 5000;
  function riskyRegex(src) {
    if (/\\[1-9k]/.test(src)) return "backreferences";
    const stack = [];
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === "\\") { i++; continue; }
      if (c === "[") { while (i < src.length && src[i] !== "]") { if (src[i] === "\\") i++; i++; } continue; }
      if (c === "(") stack.push({inner: false});
      else if (c === ")") {
        const g = stack.pop() || {inner: false}, next = src[i + 1];
        if (g.inner && (next === "+" || next === "*" || next === "{")) return "a repeated group that repeats or alternates inside";
        if (stack.length) stack[stack.length - 1].inner ||= g.inner || next === "+" || next === "*" || next === "{" || next === "?";
      } else if ((c === "+" || c === "*" || c === "{" || c === "|") && stack.length) stack[stack.length - 1].inner = true;
    }
    return null;
  }
  // A global RegExp for the query, or throws with a readable message.
  function matcher(o) {
    const q = String(o.query ?? "");
    if (!q) return null;
    if (o.regex && q.length > MAX_REGEX) throw Error("Regular expressions are limited to " + MAX_REGEX + " characters.");
    const risk = o.regex ? riskyRegex(q) : null;
    if (risk) throw Error("This regular expression could take very long to run (" + risk + "). Simplify it, for example (ab)+ instead of (a|ab)+.");
    let src = o.regex ? q : escape(q);
    if (o.wholeWord) src = "(?<![\\p{L}\\p{N}_])(?:" + src + ")(?![\\p{L}\\p{N}_])";
    try {return new RegExp(src, "gu" + (o.matchCase ? "" : "i"));}
    catch (e) {throw Error("Invalid regular expression: " + e.message);}
  }
  // key is the path used when replacing the text.
  function visitFields(i, visit, want = ALL_FIELDS) {
    switch (i.kind) {
      case "part":
        if (want.designators) visit("designators", "ref", "Designator", i.ref);
        if (want.comments) visit("comments", "value", "Comment", i.value);
        if (want.parameters && i.parameters) {
          for (const k of Object.keys(i.parameters)) {
            const text = i.parameters[k];
            if (typeof text === "string") visit("parameters", "parameters." + k, k, text);
          }
        }
        break;
      case "netlabel": case "power": case "port": case "offsheet":
        if (want.labels) visit("labels", "text", KIND_NAMES[i.kind], i.text);
        break;
      case "sheetsymbol":
        if (want.designators) visit("designators", "name", "Sheet symbol", i.name);
        if (want.labels && i.entries) i.entries.forEach((e, n) => visit("labels", "entries." + n + ".name", "Sheet entry", e?.name));
        break;
      case "label": case "textframe":
        if (want.text) visit("text", "text", KIND_NAMES[i.kind], i.text);
        break;
    }
  }
  function fieldsOf(i) {
    const out = [];
    visitFields(i, (category, key, label) => out.push([category, key, label]));
    return out;
  }
  function get(i, key) {
    const p = key.split(".");
    if (p[0] === "parameters") return i.parameters?.[p.slice(1).join(".")];
    if (p[0] === "entries") return i.entries?.[+p[1]]?.name;
    return i[key];
  }
  function documents(project, o) {
    const docs = project?.documents || [];
    if (o.scope === "project") return docs;
    return docs.filter(d => d.id === o.docId);
  }
  function* searchSteps(project, o = {}) {
    const re = matcher(o), want = o.fields ? {...ALL_FIELDS, ...o.fields} : ALL_FIELDS;
    if (!re) return [];
    const sel = o.scope === "selection" ? new Set(o.selection || []) : null, out = [], start = Date.now();
    let doc, item;
    function match(field, key, label, text) {
      if (out.length >= MAX_RESULTS) return;
      const m = findText(re,text,o.regex);
      if (m) out.push({docId:doc.id, docName:doc.name, id:item.id, kind:item.kind, field, key, label, text, index:m.index, length:m[0].length});
    }
    let visited = 0;
    for (const d of documents(project, o)) {
      doc = d;
      for (const i of d.items) {
        if (++visited % 256 === 0) yield;
        // A total time budget, whatever the pattern: the search stops instead of holding the thread.
        if (o.regex && Date.now() - start > BUDGET_MS) throw Error("The search took longer than " + BUDGET_MS / 1000 + " s and was stopped. Narrow the scope or simplify the expression.");
        if (sel && !sel.has(i.id)) continue;
        item = i;
        visitFields(i, match, want);
        if (out.length >= MAX_RESULTS) return out;
      }
    }
    return out;
  }
  function search(project, o) {
    const steps = searchSteps(project, o);
    for (;;) {
      const next = steps.next();
      if (next.done) return next.value;
    }
  }
  function findText(re, text, regex) {
    if (typeof text !== "string" || !text || (regex && text.length > MAX_FIELD)) return null;
    re.lastIndex = 0;
    return re.exec(text);
  }
  function replacementFor(re, text, replacement, regex) {
    re.lastIndex = 0;
    return regex ? text.replace(re, replacement) : text.replace(re, () => replacement);
  }
  const replaceable = (field, next) => next.trim() || field === "text" || field === "parameters";
  function replacementPlan(hits, replacement, options) {
    const re = matcher(options), changes = [];
    if (!re) return changes;
    const value = String(replacement ?? "");
    for (const {docId,id,key,text,field} of hits) {
      const next = replacementFor(re,text,value,options.regex);
      if (next !== text && replaceable(field,next)) changes.push({docId,id,key,text,next});
    }
    return changes;
  }
  // The worker proposes changes to one committed snapshot. Check every target before
  // writing any of them, and give the editor the exact document and item footprint.
  function prepareChanges(project, changes) {
    const scopes = new Map();
    for (const change of changes) {
      const {docId,docIndex,id,itemIndex,key,text} = change;
      const doc = project.documents[docIndex], item = doc?.items[itemIndex];
      if (doc?.id !== docId || item?.id !== id || get(item,key) !== text) throw Error("The design changed. Find the text again.");
      let items = scopes.get(doc);
      if (!items) scopes.set(doc,items = new Set());
      items.add(item);
    }
    const touched = [...scopes].map(([doc,items]) => ({doc,items:[...items]}));
    return {touched, documents:touched.map(({doc}) => doc.id), items:touched.flatMap(scope => scope.items.map(item => item.id)),
      apply: () => write(project,changes)};
  }
  // Writes the planned texts as any other property edit: a locked object, or a designator that would clash, is
  // skipped with its reason.
  function write(project, changes) {
    const E = globalThis.WafflePCBEdit, defs = new Map(project.library.map(d => [d.id, d])), fields = new Map(), out = {changed:0, skipped:[], notes:[]};
    for (const {docId,id,key,next} of changes) {
      const at = JSON.stringify([docId,key]);
      if (!fields.has(at)) fields.set(at,{docId,key,values:new Map()});
      fields.get(at).values.set(id,next);
    }
    for (const {docId,key,values} of fields.values()) {
      const r = E.applyField(project.documents.find(d => d.id === docId),project,new Set(values.keys()),key,undefined,defs,{values});
      out.changed += r.changed;
      out.skipped.push(...r.skipped.map(s => ({docId,...s})));
    }
    return out;
  }
  // Replace every match inside each hit's field. With regex on, $1… refer to groups.
  const replace = (project, hits, replacement, o = {}) => write(project,replacementPlan(hits,replacement,o));

  // ------------------------------------------------------------------ tool
  // A floating tool (WaffleShell.openTool): its dock tab is its title and closes it. A second open (Find text, Find
  // and replace) reaches the open tool and focuses the field it is for.
  let focusField = null, teardown = null;
  const host = () => globalThis.WaffleNavHost;
  function open(focusReplace = false) {
    const H = host();
    if (!H) return;
    H.info(focusReplace ? "Find and replace: type the text and its replacement." : "Find: type the text to look for.");
    // Taller where a finger's rows push the results down, so they are in sight as they arrive.
    return globalThis.WaffleShell.openTool({id:"find-replace", title:"Find and replace text", scope:"any", defaultHost:"float",
      isCurrent:WaffleProjectSession.command(H, {live:true}).isCurrent,
      defaultSize:{w:470, h:WaffleNavCommon.rowHeight(28) > 28 ? 640 : 440}, minSize:{w:320, h:300}, labelWidth:120, className:"fr-tool", args:{focusReplace},
      build: ctx => build(H, ctx), focus: args => focusField?.(args.focusReplace), onClose: () => teardown?.()});
  }
  function build(H, ctx) {
    const K = globalThis.WaffleUIKit;
    const text = (placeholder, cls) => {const i = K.field({placeholder}); i.classList.add(cls); i.autocomplete = "off"; i.spellcheck = false; return i;};
    const find = text("Text, R1, NET_*", "fr-find"), repl = text("Replacement", "fr-replace");
    const scope = K.select([["doc", "Current document"], ["project", "Whole project"], ["selection", "Selection"]], {label: "Scope"});
    // Checkboxes in two columns on the value column: the match options under Scope, and the fields to search in.
    const flags = (pairs, checked) => {
      const grid = K.el("div", "fr-checks"), boxes = {};
      for (const [k, t] of pairs) {const row = K.checkbox(t, {checked}); boxes[k] = row.querySelector("input"); grid.append(row);}
      return {grid, boxes};
    };
    const match = flags([["matchCase", "Match case"], ["wholeWord", "Whole words"], ["regex", "Regular expression"]], false);
    const fields = flags(Object.entries(FIELD_LABELS), true), fieldBoxes = fields.boxes;
    const {matchCase, wholeWord, regex} = match.boxes;
    const list = K.list([], {label:"Results"}), more = K.statusLine("");
    list.hidden = more.hidden = true;
    const content = ctx.doc().createDocumentFragment();
    content.append(K.propRow("Find", find), K.propRow("Replace with", repl), K.propRow("Scope", scope), K.propRow("", match.grid),
      K.section("Search in", {quiet:true}, K.propRow("", fields.grid)), list, more);
    const summary = K.statusLine(""), say = (message, tone) => {summary.querySelector(".ui-status-text").textContent = message; if (tone) summary.dataset.tone = tone; else delete summary.dataset.tone;};
    const bOne = K.button("Replace"), bAll = K.button("Replace all"), bFind = K.button("Find all", {variant:"primary"});
    const start = K.el("div", "ui-split-foot-start"), end = K.el("div", "ui-split-foot-end"), footer = ctx.doc().createDocumentFragment();
    start.append(summary); end.append(bOne, bAll, bFind); footer.append(start, end);
    let hits = [], count = 0, current = -1, queuedSearch, shown, pending, hydration, writing = false, composing = false, closed = false;
    const options = () => ({query:find.value, scope:scope.value, docId:scope.value === "project" ? undefined : H.currentId(),
      selection:scope.value === "selection" ? H.selection() : undefined, matchCase:matchCase.checked, wholeWord:wholeWord.checked, regex:regex.checked,
      fields:Object.fromEntries(Object.entries(fieldBoxes).map(([k, c]) => [k, c.checked]))});
    function render() {
      const rows = hits.map((h, n) => {
        const row = K.row({title:h.text, meta:h.label + " · " + h.docName, run:() => {
          list.children[current]?.setAttribute("aria-current", "false");
          row.setAttribute("aria-current", "true");
          current = n;
          go(h);
        }});
        row.setAttribute("aria-current", String(n === current));
        const pre = h.text.slice(0, h.index), mid = h.text.slice(h.index, h.index + h.length), post = h.text.slice(h.index + h.length);
        row.querySelector(".ui-row-title").replaceChildren(pre, K.el("mark", "", mid), post);
        return row;
      });
      list.replaceChildren(...rows);
      list.hidden = !rows.length;
      more.hidden = count <= hits.length;
      more.querySelector(".ui-status-text").textContent = "… " + (count - hits.length) + " more";
    }
    function clearResults() {
      hits = []; count = 0; current = -1;
      list.replaceChildren(); list.hidden = more.hidden = true;
    }
    function go(hit) {
      if (shown?.key !== JSON.stringify(options()) || shown.project !== H.project() || shown.version !== revision()) return;
      H.messageContext().select(hit.id);
    }
    function cancelSearch() {
      queuedSearch = undefined;
      pending?.controller.abort();
      pending = undefined;
    }
    function cancelHydration() {
      hydration?.controller.abort();
      hydration = undefined;
    }
    function hydrate(project, o) {
      const folder = H.folderProject?.();
      if (!folder || o.scope !== "project" || folder.completeFor("project")) return;
      if (hydration?.project === project) return hydration.done;
      cancelHydration();
      const controller = new AbortController();
      const done = H.requireProjectClosure({purpose:"project",assets:false,signal:controller.signal}).finally(() => {
        if (hydration?.controller === controller) hydration = undefined;
      });
      hydration = {project, controller, done};
      return done;
    }
    const revision = () => H.authoredRevision?.() ?? H.revision();
    async function request(operation, extra, done, coalesce = false) {
      cancelSearch();
      const project = H.project(), o = options();
      const key = JSON.stringify(o);
      if (o.scope !== "project") cancelHydration();
      if (!o.query) { cancelHydration(); showResults({key,hits:[],count:0}); return; }
      const job = pending = {controller:new AbortController()};
      const {signal} = job.controller;
      const live = () => !signal.aborted && !closed && H.project() === project;
      try {
        const worker = globalThis.WaffleDesignWorker ?? await globalThis.WaffleLazy.need("WaffleDesignWorker");
        if (!live()) return;
        const closure = hydrate(project,o);
        if (closure) {
          say("Loading the rest of the project…");
          await closure;
        }
        if (!live()) return;
        const version = revision();
        const isCurrent = () => live() && revision() === version;
        const args = {key,options:o,...extra};
        while (isCurrent()) {
          if (H.drag?.()?.before) {
            await H.afterWorkspaceGesture(() => {});
            if (!isCurrent()) return;
          }
          const workerVersion = H.revision();
          let result;
          try {result = await worker.run(H,operation,args,{signal,isCurrent,coalesce});}
          catch (error) {
            // A derived repaint can advance the mirror without changing any text.
            if (error?.name !== "AbortError" || !isCurrent() || workerVersion === H.revision() && !H.drag?.()?.before) throw error;
            continue;
          }
          if (isCurrent()) done(result,{key,project,version});
          return;
        }
      } catch (error) {
        if (live() && error?.name !== "AbortError") showResults({key,hits:[],count:0,error});
      } finally { if (pending === job) pending = undefined; }
    }
    function showResults(result, at = 0, replaced = null) {
      shown = result;
      hits = result.hits;
      count = result.count;
      current = Math.min(at, hits.length - 1);
      say(result.error ? result.error.message : !find.value ? "Type the text to find." : replaced == null
        ? count + (count === 1 ? " match" : " matches")
        : replaced + (replaced === 1 ? " field replaced" : " fields replaced") + (count ? " · " + count + " still match" : "") + ".",
        result.error ? "danger" : null);
      render();
    }
    function showSearch({at = 0, probe = false, replaced = null, coalesce = false} = {}) {
      return request("find-search",{},(result,snapshot) => {
        showResults({...result,...snapshot},at,replaced);
        if (probe && hits[current]) {
          list.children[current].scrollIntoView({block:"nearest"});
          go(hits[current]);
        }
      },coalesce);
    }
    function searchSoon({invalidate = false} = {}) {
      cancelSearch();
      if (composing || closed) return;
      if (shown && (invalidate || shown.key !== JSON.stringify(options()))) {
        shown = undefined;
        clearResults();
      }
      const queued = queuedSearch = {};
      queueMicrotask(() => {
        if (queuedSearch === queued && !closed) void showSearch({coalesce:true});
      });
    }
    find.oninput = e => {if (!e.isComposing) searchSoon();};
    find.addEventListener("compositionstart", () => {composing = true; cancelSearch();});
    find.addEventListener("compositionend", () => {composing = false; searchSoon();});
    for (const c of [matchCase, wholeWord, regex, scope, ...Object.values(fieldBoxes)]) c.onchange = searchSoon;
    function replaceMatches(all) {
      if (composing) return;
      H.settle?.();
      const previous = !all && shown?.key === JSON.stringify(options()) ? hits[current] : undefined;
      void request("find-replace",{replacement:repl.value,all,previous},(result,{project}) => {
        const {index,hit} = result;
        if (!result.changes.length) {
          H.info("Nothing replaced.");
          void showSearch({at:index});
          return;
        }
        const edit = prepareChanges(project,result.changes);
        writing = true;
        let committed, done;
        try {
          committed = H.edit(() => {
            done = edit.apply();
            if (!done.changed) throw Object.assign(Error(WafflePCBEdit.resultText(done)),{quiet:true});
          },all ? "Replace all text" : "Replace text",edit.touched,{documents:edit.documents,items:edit.items});
        } catch (e) {
          if (!e.quiet) throw e;
          H.info(e.message); say(e.message,"danger");
        } finally {writing = false;}
        if (!committed) return;
        shown = undefined;
        clearResults();
        const n = done.changed, changed = n + (n === 1 ? " field" : " fields"), skipped = WafflePCBEdit.resultText(done);
        H.info(all ? "Replace all: " + changed + " changed (one undo step)." + (skipped ? " " + skipped : "") : hit
          ? "Replaced in " + hit.label.toLowerCase() + " " + hit.text + "." : "Text replaced.");
        say(changed + " replaced.");
        void showSearch({at:index,probe:!all,replaced:all ? n : null});
      });
    }
    bFind.onclick = () => void showSearch({probe:true});
    bOne.onclick = () => replaceMatches(false);
    bAll.onclick = () => replaceMatches(true);
    find.addEventListener("keydown", e => {if (e.key === "Enter" && !e.isComposing) {e.preventDefault(); bFind.click();}});
    repl.addEventListener("keydown", e => {if (e.key === "Enter" && !e.isComposing) {e.preventDefault(); bOne.click();}});
    // One Escape anywhere in the tool closes it and hands the keyboard back to the canvas, as the dialog did.
    const escape = e => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault(); e.stopPropagation(); cancelSearch(); ctx.close(); H.canvas?.()?.focus?.();
    };
    for (const part of [...content.children, start, end]) part.addEventListener("keydown", escape);
    const subscriptions = [
      H.on("change", detail => { if (!writing && detail?.source !== "pours") searchSoon({invalidate:true}); }),
      H.on("replace", () => { cancelHydration(); searchSoon({invalidate:true}); }),
      H.on("folder-owner", () => { if (!hydration) searchSoon({invalidate:true}); }),
      H.on("document", () => { if (scope.value !== "project") searchSoon(); }),
      H.on("selection", () => { if (scope.value === "selection") searchSoon(); })
    ];
    focusField = replace => {(replace ? repl : find).focus(); find.select();};
    const sel = H.selection(), item = sel.length === 1 && H.doc().items.find(i => i.id === sel[0]);
    const seed = item && (item.ref || item.text || item.name);
    if (seed && typeof seed === "string") find.value = seed;
    queueMicrotask(() => {
      if (!closed && find.value) void showSearch();
    });
    teardown = () => {
      closed = true;
      cancelSearch();
      cancelHydration();
      for (const off of subscriptions) off();
      focusField = teardown = null;
    };
    return {content, footer};
  }
  function install(H) {
    H.registerAction("find-replace", () => open(true));
    H.registerAction("find-text", () => open(false));
  }
  if (globalThis.WaffleNavHost) install(globalThis.WaffleNavHost);
  return Object.freeze({search, searchSteps, replace, replacementPlan, prepareChanges, matcher, fieldsOf, open, FIELD_LABELS});
})();
