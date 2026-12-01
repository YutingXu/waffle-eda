"use strict";
// Find and Replace Text (Edit menu, Ctrl/⌘+F on schematics, Ctrl/⌘+H): designators,
// comments, net labels, ports, power ports, off sheet connectors, sheet symbols and entries,
// part parameters and free text, on the current document, the selection or the whole
// project. Case, whole-word and regular-expression options. Replace All is one undo step.
//
//   WaffleFindReplace.search(project, {query, scope, docId, selection, matchCase, wholeWord, regex, fields})
//     -> [{docId, docName, id, kind, field, key, label, text, index, length}]
//   WaffleFindReplace.replace(project, hits, replacement, options) -> number of fields changed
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
  function set(i, key, v) {
    const p = key.split(".");
    if (p[0] === "parameters") i.parameters[p.slice(1).join(".")] = v;
    else if (p[0] === "entries") i.entries[+p[1]].name = v;
    else i[key] = v;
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
    const scopes = new Map(), writes = [];
    for (const change of changes) {
      const {docId,docIndex,id,itemIndex,key,text,next} = change;
      const doc = project.documents[docIndex], item = doc?.items[itemIndex];
      if (doc?.id !== docId || item?.id !== id || get(item,key) !== text) throw Error("The design changed. Find the text again.");
      let items = scopes.get(doc);
      if (!items) scopes.set(doc,items = new Set());
      items.add(item);
      writes.push({item,key,next});
    }
    const touched = [...scopes].map(([doc,items]) => ({doc,items:[...items]}));
    return {touched, documents:touched.map(({doc}) => doc.id), items:touched.flatMap(scope => scope.items.map(item => item.id)),
      apply() { for (const {item,key,next} of writes) set(item,key,next); }};
  }
  // Replace every match inside each hit's field. With regex on, $1… refer to groups.
  function replace(project, hits, replacement, o = {}) {
    const re = matcher(o);
    if (!re) return 0;
    const byDoc = new Map((project?.documents || []).map(d => [d.id, d]));
    let n = 0;
    const value = String(replacement ?? "");
    for (const h of hits) {
      const item = byDoc.get(h.docId)?.items.find(i => i.id === h.id);
      if (!item) continue;
      const text = get(item, h.key);
      if (typeof text !== "string") continue;
      const next = replacementFor(re,text,value,o.regex);
      if (next !== text && replaceable(h.field,next)) {set(item, h.key, next); n++;}
    }
    return n;
  }

  // ------------------------------------------------------------------ dialog
  let dialog = null;
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const host = () => globalThis.WaffleNavHost;
  function open(focusReplace = false) {
    const H = host();
    if (!H) return;
    // The native close event may still be queued when another command arrives.
    if (dialog?.open && dialog.isConnected) {
      dialog.querySelector(focusReplace ? ".fr-replace" : ".fr-find")?.focus();
      dialog.querySelector(focusReplace ? ".fr-replace" : ".fr-find")?.select?.();
      return;
    }
    const d = el("dialog", null, "fr-dialog"); d.setAttribute("aria-label", "Find and Replace Text");
    const head = el("header", null, "fr-head"); head.append(el("h2", "Find and Replace Text"));
    const close = el("button", "×", "ui-close fr-close"); close.type = "button"; WaffleNavCommon.shortcutTitle(close, "Close", "Escape"); close.setAttribute("aria-label", "Close"); head.append(close);
    const form = el("form", null, "fr-form");
    const input = (cls, label, placeholder) => {const l = el("label", null, "fr-row"), i = el("input", null, "ui-field " + cls); i.type = "text"; i.placeholder = placeholder; i.autocomplete = "off"; i.spellcheck = false; i.setAttribute("aria-label", label); l.append(el("span", label), i); form.append(l); return i;};
    const find = input("fr-find", "Find", "Text, R1, NET_*…"), repl = input("fr-replace", "Replace with", "Replacement");
    const scopeRow = el("label", null, "fr-row"), scope = el("select", null, "ui-field");
    for (const [v, t] of [["doc", "Current document"], ["project", "Whole project"], ["selection", "Selection"]]) scope.add(new Option(t, v));
    scope.setAttribute("aria-label", "Scope"); scopeRow.append(el("span", "Scope"), scope); form.append(scopeRow);
    const opts = el("div", null, "fr-options"), flag = (label, on = false) => {const l = el("label", null, "ui-checkbox-row"), c = el("input", null, "ui-checkbox"); c.type = "checkbox"; c.checked = on; l.append(c, " " + label); opts.append(l); return c;};
    const matchCase = flag("Match case"), wholeWord = flag("Whole words"), regex = flag("Regular expression");
    form.append(opts);
    const cats = el("fieldset", null, "fr-fields"); cats.append(el("legend", "Search in"));
    const fieldBoxes = {};
    for (const [k, t] of Object.entries(FIELD_LABELS)) {const l = el("label", null, "ui-checkbox-row"), c = el("input", null, "ui-checkbox"); c.type = "checkbox"; c.checked = true; fieldBoxes[k] = c; l.append(c, " " + t); cats.append(l);}
    form.append(cats);
    const actions = el("div", null, "fr-actions");
    const bFind = el("button", "Find All", "is-primary"), bOne = el("button", "Replace"), bAll = el("button", "Replace All");
    bFind.type = "submit"; bOne.type = bAll.type = "button"; actions.append(bFind, bOne, bAll); form.append(actions);
    const summary = el("p", "", "fr-summary"); summary.setAttribute("role", "status");
    const list = el("ol", null, "fr-results"); list.setAttribute("aria-label", "Results");
    d.append(head, form, summary, list); document.body.append(d); dialog = d;
    let hits = [], count = 0, current = -1, queuedSearch, shown, pending, hydration, writing = false, composing = false;
    const options = () => ({query:find.value, scope:scope.value, docId:scope.value === "project" ? undefined : H.currentId(),
      selection:scope.value === "selection" ? H.selection() : undefined, matchCase:matchCase.checked, wholeWord:wholeWord.checked, regex:regex.checked,
      fields:Object.fromEntries(Object.entries(fieldBoxes).map(([k, c]) => [k, c.checked]))});
    function render() {
      const rows = hits.map((h, n) => {
        const li = el("li"), b = el("button", null, "fr-hit"); b.type = "button"; b.setAttribute("aria-current", String(n === current));
        const pre = h.text.slice(0, h.index), mid = h.text.slice(h.index, h.index + h.length), post = h.text.slice(h.index + h.length);
        const t = el("span", null, "fr-text"); t.append(pre, el("mark", mid), post);
        b.append(el("span", h.label, "fr-kind"), t, el("span", h.docName, "fr-doc"));
        b.onclick = () => {
          list.children[current]?.firstElementChild?.setAttribute("aria-current", "false");
          b.setAttribute("aria-current", "true");
          current = n;
          go(h);
        };
        li.append(b);
        return li;
      });
      if (count > hits.length) rows.push(el("li", "… " + (count - hits.length) + " more", "fr-more"));
      list.replaceChildren(...rows);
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
      const live = () => !signal.aborted && d.open && H.project() === project;
      try {
        const worker = globalThis.WaffleDesignWorker ?? await globalThis.WaffleLazy.need("WaffleDesignWorker");
        if (!live()) return;
        const closure = hydrate(project,o);
        if (closure) {
          summary.textContent = "Loading the rest of the project…";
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
      summary.textContent = result.error ? result.error.message : !find.value ? "Type the text to find." : replaced == null
        ? count + (count === 1 ? " match" : " matches")
        : replaced + (replaced === 1 ? " field replaced" : " fields replaced") + (count ? " · " + count + " still match" : "") + ".";
      summary.classList.toggle("fr-error", !!result.error);
      render();
    }
    function showSearch({at = 0, probe = false, replaced = null, coalesce = false} = {}) {
      return request("find-search",{},(result,snapshot) => {
        showResults({...result,...snapshot},at,replaced);
        if (probe && hits[current]) go(hits[current]);
      },coalesce);
    }
    form.onsubmit = e => {e.preventDefault(); void showSearch({probe:true});};
    function searchSoon({invalidate = false} = {}) {
      cancelSearch();
      if (composing || !d.open) return;
      if (shown && (invalidate || shown.key !== JSON.stringify(options()))) {
        shown = undefined;
        hits = []; count = 0; current = -1;
        list.replaceChildren();
      }
      const queued = queuedSearch = {};
      queueMicrotask(() => {
        if (queuedSearch === queued && d.open) void showSearch({coalesce:true});
      });
    }
    find.oninput = e => {if (!e.isComposing) searchSoon();};
    find.addEventListener("compositionstart", () => {composing = true; cancelSearch();});
    find.addEventListener("compositionend", () => {composing = false; searchSoon();});
    for (const c of [matchCase, wholeWord, regex, scope, ...Object.values(fieldBoxes)]) c.onchange = searchSoon;
    function replaceMatches(all) {
      if (composing) return;
      const previous = !all && shown?.key === JSON.stringify(options()) ? hits[current] : undefined;
      void request("find-replace",{replacement:repl.value,all,previous},(result,{project}) => {
        const {index,hit} = result;
        const n = result.changes.length;
        if (!n) {
          H.info("Nothing replaced.");
          void showSearch({at:index});
          return;
        }
        const edit = prepareChanges(project,result.changes);
        writing = true;
        let committed;
        try {committed = H.edit(edit.apply,all ? "Replace All Text" : "Replace Text",edit.touched,{documents:edit.documents,items:edit.items});}
        finally {writing = false;}
        if (!committed) return;
        shown = undefined;
        hits = []; count = 0; current = -1;
        list.replaceChildren();
        const changed = n + (n === 1 ? " field" : " fields");
        H.info(all ? "Replace All: " + changed + " changed (one undo step)." : hit
          ? "Replaced in " + hit.label.toLowerCase() + " " + hit.text + "." : "Text replaced.");
        summary.textContent = changed + " replaced.";
        void showSearch({at:index,probe:!all,replaced:all ? n : null});
      });
    }
    bOne.onclick = () => replaceMatches(false);
    bAll.onclick = () => replaceMatches(true);
    const subscriptions = [
      H.on("change", detail => { if (!writing && detail?.source !== "pours") searchSoon({invalidate:true}); }),
      H.on("replace", () => { cancelHydration(); searchSoon({invalidate:true}); }),
      H.on("folder-owner", () => { if (!hydration) searchSoon({invalidate:true}); }),
      H.on("document", () => { if (scope.value !== "project") searchSoon(); }),
      H.on("selection", () => { if (scope.value === "selection") searchSoon(); })
    ];
    d.addEventListener("close", () => {
      cancelSearch();
      cancelHydration();
      for (const off of subscriptions) off();
      d.remove();
      if (dialog === d) dialog = null;
    }, {once: true});
    const done = () => {cancelSearch(); d.close(); H.canvas?.()?.focus?.();};
    close.onclick = done;
    d.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); done();}
      else if (e.key === "Enter" && e.target === repl) {e.preventDefault(); bOne.click();}
    });
    globalThis.WaffleShell?.adoptDialog?.(d, {title:head.querySelector("h2"), body:[form,summary,list], actions, order:"provided"});
    d.show();
    const sel = H.selection(), item = sel.length === 1 && H.doc().items.find(i => i.id === sel[0]);
    const seed = item && (item.ref || item.text || item.name);
    if (seed && typeof seed === "string") find.value = seed;
    (focusReplace ? repl : find).focus(); find.select();
    H.info(focusReplace ? "Find and replace: type the text and its replacement." : "Find: type the text to look for.");
    if (find.value) void showSearch();
  }
  function install(H) {
    H.registerAction("find-replace", () => open(true));
    H.registerAction("find-text", () => open(false));
  }
  if (globalThis.WaffleNavHost) install(globalThis.WaffleNavHost);
  return Object.freeze({search, searchSteps, replace, replacementPlan, prepareChanges, matcher, fieldsOf, open, FIELD_LABELS});
})();
