"use strict";
// How the Agent view reads (WaffleAgentView): answers set as text, tool calls told as one sentence, a suggested change
// told by what it does, and the pieces of the page and the composer. Presentation only: it holds no state of the
// session, asks nothing and changes nothing; ai-ui.js owns all of that and passes callbacks in.
globalThis.WaffleAgentView = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI, Steps = G.WaffleAgentSteps, Tools = G.WaffleAgentTools;
  const t = G.WaffleI18n.define({
    "agentView.checking": "Looking for new problems…", "agentView.unchecked": "Not checked for new problems.", "agentView.partly": "Not everything could be checked.",
    "agentView.newProblems": "{count, plural, =0 {No new problems} one {# new problem} other {# new problems}}", "agentView.solved": "{count} solved.",
    "agentView.short": "a short between {names}", "agentView.unrouted": "an open connection between {names}", "agentView.fault": "{fault} at {names}",
      "agentView.waits": "Not applied by itself.", "agentView.undecided": "Not applied by itself: it holds changes from before Write mode.", "agentView.needs": "Needs “{title}”",
      "agentView.message": "A new answer is below.", "agentView.show": "Show", "agentView.kept": "What it had drafted until then is suggested below.",
    "agentView.keeps": "{variant} keeps {what}", "agentView.keepsFor": "{value} for {name}", "agentView.adds": "adds {what}", "agentView.removes": "removes {what}",
    "agentView.refused": "{count, plural, one {# request was refused} other {# requests were refused}}", "agentView.drafted": "{count, plural, one {drafted a change} other {drafted changes}}",
    "agentView.and": "and", "agentView.on": "on {nets}", "agentView.left": "Stopped because another project or draft was opened.", "agentView.openPage": "Open page {page} of the datasheet", "agentView.thinking": "Thinking…",
    "agentView.moving": "Moving {what}", "agentView.changing": "Changing {what}", "agentView.placing": "Placing {what}", "agentView.connecting": "Connecting {what}",
      "agentView.routing": "Routing {what}", "agentView.pouring": "Pouring {what}", "agentView.more": "and {count} more", "agentView.missing": "{name} is not in this project.",
      "agentView.object": "This object",
    "agentView.replaced": "A later answer went on from this suggestion.", "agentView.withdrawn": "A later answer took this suggestion back.",
    "agentView.questionsOnly": "Of what is above, the agent gets your questions, but no longer its answers.", "agentView.forgotten": "The agent no longer gets what is above."
  });
  const plural = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const capital = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  function listed(words, max = 4) {
    const all = [...new Set(words.filter(Boolean))], shown = all.length > max ? all.slice(0, max - 1) : all;
    if (all.length > shown.length) shown.push((all.length - shown.length) + " more");
    return shown.length < 2 ? shown.join("") : shown.slice(0, -1).join(", ") + " and " + shown.at(-1);
  }

  // ------------------------------------------------------------------ the names of the design
  // Parts by designator and nets by name. Where a name leads is found when it is used (locate). A name that is also a word stays text.
  const WORD = /[+~]?\w[\w+\-.]*[\w+]/g, COMMON = new Set(["IN", "OUT", "ON", "OFF", "TOP", "NO", "NC", "OK", "IC", "PCB", "AC", "DC", "OR", "AND", "THE", "MCP", "AI", "BOM"]);
  const isName = name => typeof name === "string" && name.length > 1 && /[A-Z0-9_]/.test(name) && !/^[\d.]+$|^[A-Z][a-z]+$/.test(name) && !COMMON.has(name);
  let known = null;
  function names(h) {
    const project = h?.project?.(), open = h?.doc?.(), revision = h?.revision?.();
    if (known && known.project === project && known.open === open && known.revision === revision) return known.map;
    const map = new Map();
    const add = (name, kind) => { if (isName(name) && !map.has(name)) map.set(name, {[kind]: name}); };
    for (const d of open ? [open, ...(project?.documents || []).filter(o => o !== open)] : []) {
      for (const i of d.items || []) if (i.kind === "part") add(i.ref, "ref");
      for (const net of new Set(netsOn(h, d))) add(net, "net");
    }
    for (const d of open ? project.documents : []) for (const {inst, nets} of channelsOf(h, d)) {
      for (const i of d.items) if (i.kind === "part" && i.ref) add(G.WaffleHierarchy.refIn(inst, i), "ref");
      for (const net of nets) add(net, "net");
    }
    known = {project, open, revision, map};
    return map;
  }
  /** The names that a suggestion brings along, each as {ref | net, ops: the operations that make it}. */
  function brought(proposal) {
    const map = new Map();
    proposal?.ops?.forEach((op, n) => {
      const item = op.op === "add" && op.target === "item" ? op.value : {}, kind = item.kind === "part" ? "ref" : "net", name = kind === "ref" ? item.ref : G.Waffle.netTagName(item) || item.net;
      if (map.has(name)) map.get(name).ops.push(n); else if (isName(name)) map.set(name, {[kind]: name, ops: [n]});
    });
    return map;
  }
  /** The nets of a document by name: of a sheet also those that only its wires make, of a board also those of its pins alone. */
  const netsOn = (h, d) => d.kind === "schematic" ? G.Waffle.sheetNets(h.project(), d, h.defs(), h).nets.map(n => n.name) : (d.items || []).flatMap(i => i.pinNets ? Object.values(i.pinNets) : i.net || []);
  /** The channels of a repeated sheet with the nets that each has there, the one that is shown first. Their parts and nets go by other names than the sheet has. */
  function channelsOf(h, d) {
    const H = G.WaffleHierarchy, project = h.project(), shown = G.WaffleNavCommon.paletteInstance(h, d.id), insts = H?.projectChannels(project).byDoc.get(d.id) || [];
    return insts.toSorted((a, b) => (b.id === shown) - (a.id === shown)).map(inst => {
      const {byPin, byWire, byTag} = H.sheetNets(project, d, h.defs(), h, inst.id);
      return {inst, nets: new Set([byPin, byWire, byTag].flatMap(names => [...names.values()]))};
    });
  }
  /** Where a name leads now: {ref | net | itemId | bounds, documentId} as {documentId, id | kind: "net", net | bounds, instanceId: the channel that has the name},
   *  in the open document if it is there, else in the first other one that has it, or null. What says its objects or its address already leads there. */
  function locate(h, target) {
    if (!target || target.id || target.ids || target.url) return target || null;
    const {documentId, itemId, ref, net, bounds} = target, open = h.doc(), docs = [open, ...h.project().documents.filter(d => d !== open)].filter(d => d && (!documentId || d.id === documentId));
    if (!itemId && !ref && !net) return docs[0] ? {documentId: docs[0].id, bounds} : null;
    for (const d of docs) {
      const item = (itemId || ref) && d.items?.find(i => itemId ? i.id === itemId : i.kind === "part" && i.ref === ref);
      if (item) return {documentId: d.id, id: item.id};
      if (!itemId && !ref && netsOn(h, d).includes(net)) return {documentId: d.id, kind: "net", net};
      for (const {inst, nets} of itemId ? [] : channelsOf(h, d)) {
        const part = ref && d.items.find(i => i.kind === "part" && i.ref && G.WaffleHierarchy.refIn(inst, i) === ref);
        if (part) return {documentId: d.id, id: part.id, instanceId: inst.id};
        if (!ref && nets.has(net)) return {documentId: d.id, kind: "net", net, instanceId: inst.id};
      }
    }
    return null;
  }
  const missing = (name = t("agentView.object")) => t("agentView.missing", {name});
  // What is named, in an answer, a widget, a problem, a mention or an attachment: {documentId, id | net | bounds}, or {url}.
  const markOf = t => ({docId: t.documentId, itemIds: t.ids ?? (t.id ? [t.ownerId ?? t.id] : []), net: t.net, bounds: t.bounds});
  /** What a name does, in the project that host() has open. */
  function leads(host) {
    let lit = null; // the net that a name has lit
    /** Marks what is pointed at in the view; it selects nothing. went: the views go to it, and back to where they were. */
    function point(named, went) {
      const target = locate(host(), named);
      G.WaffleAgentOverlay.point(target && !target.url ? markOf(target) : null, went);
    }
    /** Goes to what is named: its document opens, and it is selected, marked and brought into view. Of several, what is in the design
     *  already is selected: the rest is still a suggestion. */
    async function go(named) {
      if (!named) return;
      if (named.datasheet) { await (await G.WaffleLazy.need("WaffleDatasheetReader")).openLink({id: named.datasheet, page: named.page}); return; }
      const h = host(), owner = G.WaffleProjectSession.capture(h), target = locate(h, named);
      if (!target) { h.info(missing(named.ref || named.net)); return; }
      point(null);
      if (!target.url) await h.selectDocument(target.documentId); // the one that is left keeps the place it had before the look
      if (!owner()) return;
      const tabs = G.WaffleChannelTabs;
      if (target.instanceId && tabs?.activeInstance(h, target.documentId)) tabs.setActiveInstance(h, target.documentId, target.instanceId); // another channel's tab has it by another name
      G.WaffleAgentOverlay.stay();
      if (target.ids) h.select(h.doc().items.filter(i => target.ids.includes(i.id)).map(i => i.id));
      else if (target.net) h.select([]); // a net is lit and goes by its name: its copper is not what the user chose
      if ((target.id || target.net || target.url) && (await G.WaffleIntelUI.probe(target, {focus: !!target.url, ...(target.net && {order: ["highlight", "zoom"]})})).status !== "found") return;
      lit = target.net || null;
      if (!target.url) G.WaffleAgentOverlay.setInspectionHalo({...markOf(target), followAgent: !!(target.bounds || target.ids)});
    }
    /** Takes back what a name has lit and marked, unless the user has lit something else since. */
    function clear() {
      if (lit && host().highlight() === lit) host().setHighlight("");
      lit = null;
      G.WaffleAgentOverlay.clearInspectionHalo();
    }
    return {point, go, clear};
  }
  // The name that is pointed at, and whether the user went to it: they moved the pointer onto it, or came with Tab. A name can
  // also get the focus back (a window or a palette closed) or slide under a still pointer. That moves no view.
  let at = null, went = false;
  /** Give a node that names an object its life: point(target, went) while the pointer or the focus is on it, and point(null) after. */
  function pointing(node, target, point) {
    if (!target || !point) return node;
    const on = go => { if (at !== node || go && !went) { at = node; went = go; point(target, go); } };
    const off = () => { if (at === node || at && !at.isConnected) { at = null; point(null); } };
    node.addEventListener("pointermove", e => { if (e.pointerType !== "touch") on(true); });
    node.addEventListener("keyup", e => { if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) on(true); });
    node.addEventListener("focusin", () => on(false));
    for (const event of ["pointerleave", "focusout"]) node.addEventListener(event, off);
    return node;
  }
  const resting = () => !!at?.isConnected && went;

  // ------------------------------------------------------------------ an answer as text
  // The Markdown that agents write (paragraphs, lists, headings, bold, code, tables), built as nodes and never as HTML.
  // Links and images stay text: the words, and the address behind them. A value, its unit and a sign such as ≈ before it never part at a line's end, nor does a name with hyphens.
  const VALUE = /(?:[≈~≤≥<>=±]\s?)?\d+(?:[.,]\d+)?\s(?:[kMG]?Hz|[µμum]?m|mil|[munpµμ]?F|[mkM]?Ω|[munµμ]?H|[mkµμ]?V|[mµμnu]?A|[mk]?W|dB|°C|[mnpµμ]?s|%)(?![\w])/,
    CODE = /\b(?=[\w-]{3,24}(?![\w-]))[A-Z0-9]+(?:-[A-Z0-9]+)+\b/, WHOLE = VALUE.source + "|" + CODE.source; // SOT-23-5
  const INLINE = new RegExp("(`[^`\\n]+`)|(\\*\\*[^*\\n]+?\\*\\*)|(\\*[^*\\s](?:[^*\\n]*[^*\\s])?\\*)|(\\[t\\d+\\.\\d+\\])|(" + WHOLE + ")");
  // The first mention of a name in a block is live, and so is one in bold. In a formula it is a symbol, and stays one.
  const LINKED = new RegExp("\\bpage \\d+\\b|" + WORD.source, "g"), LINK = /!?\[([^\]\n]*)\]\(<?([^\s()<>]+(?:\([^\s()]*\))?)>?(?:\s+"[^"\n]*")?\)/g;
  function plain(parent, text, x) {
    text = text.replace(LINK, (_, words, address) => !words || words === address ? address : words + " (" + address + ")");
    let last = 0;
    for (const m of x?.link ? text.matchAll(LINKED) : []) {
      const name = m[0], end = m.index + name.length;
      if (x.seen.has(name) && !x.bold || /[·×*/=^√]\s?$/.test(text.slice(0, m.index)) || /^\s?[·×*/=^]/.test(text.slice(end))) continue;
      const node = x.link(name);
      if (!node) continue;
      x.seen.set(name, node);
      parent.append(text.slice(last, m.index), node);
      last = end;
    }
    parent.append(text.slice(last));
  }
  // x: {link(name), cite(ticket, seen), seen}; seen holds the names that are live in this block.
  function inline(parent, text, x) {
    let rest = String(text);
    while (rest) {
      const m = INLINE.exec(rest);
      if (!m) { plain(parent, rest, x); return; }
      let before = rest.slice(0, m.index);
      const [all, code, bold, em, ticket, value] = m;
      rest = rest.slice(m.index + all.length);
      if (ticket) before = before.replace(/\s+$/, "");
      if (before) plain(parent, before, x);
      if (code) {
        // Agents often write a net as code. A name of the design is a name there, too.
        const name = code.slice(1, -1), node = x?.link && !x.seen.has(name) && x.link(name);
        if (node) x.seen.set(name, node);
        parent.append(node || (x?.seen.has(name) ? name : K.el("code", "ui-code", name)));
      }
      else if (bold) { const n = K.el("strong"); inline(n, bold.slice(2, -2), x && {...x, bold: true}); parent.append(n); }
      else if (em) { const n = K.el("em"); inline(n, em.slice(1, -1), x); parent.append(n); }
      else if (value) { const n = K.el("span", "ui-value"); plain(n, value, x); parent.append(n); }
      else {
        const mark = x?.cite?.(ticket.slice(1, -1), x.seen);
        if (mark) parent.append("\u2060", mark); // a source mark stays with its word
      }
    }
  }
  const BULLET = /^\s*[-*•]\s+(.*)$/, NUMBER = /^\s*\d+[.)]\s+(.*)$/, HEADING = /^#{1,6}\s+(.*)$/, FENCE = /^\s*\x60{3}/;
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
  function table(rows, x) {
    const t = K.el("table"), head = K.el("tr"), body = K.el("tbody"), thead = K.el("thead");
    for (const c of rows[0]) { const th = K.el("th"); th.scope = "col"; inline(th, c, x); head.append(th); }
    thead.append(head);
    for (const row of rows.slice(1)) {
      const tr = K.el("tr");
      for (const c of row) { const td = K.el("td"); inline(td, c, x); tr.append(td); }
      body.append(tr);
    }
    t.append(thead, body);
    return t;
  }
  /** The nodes of an answer. link(name) gives the live node of a name and cite(ticket, seen) the mark of a source, or
   *  nothing. live: the text is still arriving. */
  function prose(text, {link, cite, live} = {}) {
    const block = () => ({link, cite, seen: new Map()});
    let source = String(text || "");
    if (live && (source.match(/\*\*/g) || []).length % 2) source = source.replace(/\*\*(?!.*\*\*)/s, "");
    const out = [], lines = source.split("\n");
    let para = [], list = null, item = null;
    const flush = () => {
      if (para.length) { const p = K.el("p"); inline(p, para.join(" "), block()); out.push(p); }
      para = []; list = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (FENCE.test(line)) {
        flush();
        const code = [];
        for (i++; i < lines.length && !FENCE.test(lines[i]); i++) code.push(lines[i]);
        if (code.length) out.push(K.codeBlock(code));
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1] || "")) {
        flush();
        const rows = [cells(line)];
        for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
        i--;
        out.push(table(rows, block()));
        continue;
      }
      const heading = HEADING.exec(line), entry = BULLET.exec(line) || NUMBER.exec(line);
      if (!line.trim()) flush();
      else if (heading) { flush(); const h = K.el("h4"); inline(h, heading[1], {cite, seen: new Map()}); out.push(h); }
      else if (entry) {
        const tag = BULLET.test(line) ? "ul" : "ol";
        if (!list || list.localName !== tag) { flush(); list = K.el(tag); out.push(list); }
        const li = K.el("li"); item = block(); inline(li, entry[1], item); list.append(li);
      } else if (list && /^\s+\S/.test(line)) { list.lastElementChild.append(" "); inline(list.lastElementChild, line.trim(), item); }
      else { if (list) list = null; para.push(line.trim()); }
    }
    flush();
    return out;
  }

  /** A question as it was typed, with each value on one line with its unit. */
  function question(text) {
    const nodes = String(text).split(new RegExp("(" + WHOLE + ")")).map((piece, i) => i % 2 ? K.el("span", "ui-value", piece) : piece), q = K.turn("user", nodes);
    if (text.length > 180) q.dataset.long = "";
    q.translate = false; // what people, models and designs say stays as it is
    return q;
  }
  const targetOf = c => {
    const row = c.evidence?.row ?? {}, documentId = c.documentId ?? row.documentId ?? row.document_id, id = row.id ?? row.object_id;
    if (documentId && id) return {documentId, id, ownerId: row.ownerId, pin: row.pin, padIndex: row.padIndex};
    return c.url ? {url: c.url} : null;
  };
  /** What an answer cites, by name: {ticket, name, doc, target, citation}. */
  const sourcesOf = (citations, project, toolName) => (citations || []).map(citation => {
    const target = targetOf(citation), doc = target?.documentId && project?.documents.find(d => d.id === target.documentId);
    const item = doc?.items.find(row => row.id === (target.ownerId ?? target.id));
    return {ticket: citation.ticket, name: item?.ref ?? item?.name ?? item?.text ?? citation.evidence?.row?.ref ?? citation.label ?? citation.ticket,
      doc: doc?.name ?? toolName(citation.evidence?.tool), target, citation};
  });
  /** An answer with its names live. A source that the text names is carried by that name; the others keep a raised number.
   *  go(target) selects, point(target) only marks. The first mention of a name in the answer is a Tab stop. */
  function answer(turn, text, sources, {host, go, point, live}, broken = false) {
    const index = names(host), label = agentName(turn.providerLabel), fresh = brought(turn.result?.proposal), read = calls(turn.reads).filter(c => isSheet(c) && c.args.id), claimed = new WeakMap(), placed = new Set(), stops = new Set();
    let n = 0;
    /** The page of the datasheet that this answer read, where there is no doubt which one it is. */
    const pageRead = page => { const of = read.filter(c => c.args.page === page), ids = [...new Set((of.length ? of : read).map(c => c.args.id))]; return ids.length === 1 ? {datasheet: ids[0], page} : null; };
    const link = name => {
      const page = /^page (\d+)$/.exec(name)?.[1], target = page ? pageRead(Number(page)) : index.get(name) ?? fresh.get(name);
      if (!target) return null;
      const b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-mention", name));
      b.type = "button"; b.dataset.quiet = ""; b.title = page ? t("agentView.openPage", {page}) : "Show " + name + " on the canvas";
      if (stops.has(name)) b.tabIndex = -1;
      stops.add(name);
      b.addEventListener("click", () => { const s = claimed.get(b); go(s?.target ?? target); });
      return page ? b : pointing(b, target, point);
    };
    const claim = (node, s) => { claimed.set(node, s); placed.add(s); node.dataset.cite = ""; node.title = "Source: " + s.name + ", " + s.doc; };
    const mark = s => {
      if (!s.n) s.n = ++n;
      placed.add(s);
      return pointing(K.cite(s.n, {label: "Source " + s.n + ": " + s.name, run: () => go(s.target)}), s.target?.id && s.target, point);
    };
    const cite = (ticket, seen) => {
      const s = sources.find(x => x.ticket === ticket), node = s && seen.get(s.name);
      if (!s) return null;
      if (!node || !s.target?.id) return mark(s);
      claim(node, s);
      return null;
    };
    const body = K.el("div", "intel-answer ui-prose");
    body.translate = false;
    body.append(...prose(text, {link, cite, live}));
    // A name keeps on its line what touches it, such as a comma.
    for (const b of body.querySelectorAll(".ui-mention")) {
      const range = document.createRange(), block = b.closest("p,li,td,th");
      range.setStartAfter(b); range.setEndAfter(block.lastChild);
      if (/^\S/.test(range.toString())) b.after("\u2060");
    }
    if (!placed.size) for (const s of sources) {
      const node = s.target?.id && [...body.querySelectorAll(".ui-mention")].find(b => b.textContent === s.name && !claimed.has(b));
      if (node) claim(node, s); else (body.lastElementChild || body).append(mark(s));
    }
    if (!broken) return K.turn("assistant", body, {label});
    const rest = /** @type {HTMLElement} */ (body.cloneNode()), lead = [...body.children].findIndex(x => x.localName === "p");
    rest.append(...[...body.childNodes].slice(lead + 1 || 1));
    return [body, rest].map(half => K.turn("assistant", half, {label}));
  }
  /** The sources as footnotes, on one line: where they are, then each by name (a number only where the text shows one). */
  function sourceLine(sources, {go, point}) {
    const list = K.el("ol", "ui-sources"), docs = new Set(sources.map(s => s.doc));
    list.setAttribute("aria-label", "Sources");
    list.append(K.el("li", null, docs.size === 1 ? "From " + [...docs][0] : "Sources"));
    for (const s of sources) {
      const li = K.el("li"), b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-source"));
      b.type = "button";
      b.title = s.target ? s.name + ", " + s.doc : "This source has no location in the design.";
      b.disabled = !s.target;
      if (s.n) b.append(K.el("span", "ui-source-n", String(s.n)));
      b.append(s.name);
      b.addEventListener("click", () => go(s.target));
      li.append(pointing(b, s.target?.id && s.target, point));
      list.append(li);
    }
    return list;
  }

  // ------------------------------------------------------------------ what the agent looked at
  function parse(s) {
    try { return JSON.parse(s); } catch {
      // silent: probe
      return null;
    }
  }
  /** The calls of a turn, with what each was asked and what it returned. */
  const calls = reads => (reads || []).filter(r => !r.note).map(r => {
    const args = parse(r.args);
    return {name: Tools.current(String(r.tool || "")), did: r.did, progress: r.progress, args: args && !Array.isArray(args) ? args : {}, state: r.state || "done", rows: r.rows, fields: r.fields, result: r.detail || ""};
  });
  const refOf = (project, id) => {
    for (const d of project?.documents || []) { const hit = d.items?.find(i => i.id === id); if (hit) return hit.ref || hit.net || hit.name || hit.text; }
    return id;
  };
  // What a tool did, and what it is doing. A changing tool has the title of its step instead, once it has made one.
  const DEEDS = {
    get_context: ["read the open document", "Reading the open document"], find_objects: ["searched the design", "Searching the design"],
    find_parts: ["searched the library", "Searching the library"], list_library: ["searched the library", "Searching the library"],
    run_drc: ["checked the design rules", "Checking the design rules"], run_erc: ["checked the electrical rules", "Checking the electrical rules"],
    list_problems: ["read the open problems", "Reading the open problems"], decoupling: ["measured the decoupling", "Measuring the decoupling"],
    datasheet_list: ["looked for datasheets", "Looking for datasheets"], show_picture: ["looked at a picture", "Drawing a picture"], compare_draft: ["compared its draft", "Comparing its draft"],
    si_analysis: ["analysed signal integrity", "Analysing signal integrity"], pdn_analyze: ["analysed the power network", "Analysing the power network"],
    thermal_analyze: ["estimated temperatures", "Estimating temperatures"], stress_check: ["checked component stress", "Checking component stress"],
    spice_sim: ["ran a simulation", "Running a simulation"], evaluate_calculation: ["read the selected calculations", "Reading the calculations"],
    compare_revisions: ["compared revisions", "Comparing revisions"], project_history: ["read the project history", "Reading the project history"],
    render_artifact: ["drew a figure", "Drawing a figure"], move_parts: ["moved parts", "Moving parts"], set_values: ["changed values", "Changing values"],
    delete_objects: ["deleted objects", "Deleting objects"], route_connection: ["routed a connection", "Routing"], autoroute_nets: ["routed connections", "Routing"],
    place_part: ["placed a part", "Placing a part"], connect_pins: ["connected pins", "Connecting pins"], update_board: ["compared the board and the schematic", "Updating the board"],
    pour_copper: ["poured copper", "Pouring copper"], stitch_vias: ["looked at the stitching vias", "Placing stitching vias"], undo_step: ["took back a step", "Taking back a step"]
  };
  const isLook = c => c.name === "inspect_part" || c.name === "inspect_net";
  const isSheet = c => c.name.startsWith("datasheet_") && c.name !== "datasheet_list";
  const lookedAt = (c, project) => isLook(c) ? c.args.net || refOf(project, c.args.component_id || c.args.id) : null;
  const other = c => (DEEDS[c.name] || (isSheet(c) ? ["read the datasheet", "Reading the datasheet"] : ["used " + c.name.replaceAll("_", " "), "Using " + c.name.replaceAll("_", " ")]));
  /** The finished calls as one sentence: "Looked at C1 and VDD, drafted 5 changes". names: what was read, where the calls do
   *  not say. What was refused is told only where nothing was done. How many changes came of it, the change itself says. */
  function sentence(all, {project, names = []} = {}) {
    const done = all.filter(c => c.state !== "failed"), looks = done.filter(isLook), drafts = done.filter(c => c.did), parts = [];
    if (!done.length) return capital(t("agentView.refused", {count: all.length}));
    if (looks.length) {
      const known = looks.map(c => lookedAt(c, project)).filter(Boolean);
      parts.push("looked at " + (listed(known.length ? known : names) || plural(looks.length, "part")));
    }
    for (const text of new Set(done.filter(c => !isLook(c) && !c.did).map(c => other(c)[0]))) parts.push(text);
    const said = (looks.length ? parts.filter(p => p !== "searched the design" && p !== "read the open document") : parts).slice(0, drafts.length ? 2 : 3);
    if (drafts.length) said.push(t("agentView.drafted", {count: drafts.length}));
    return capital(said.join(", "));
  }
  // The tools whose progress names what they are at, with the part or net that they were given.
  const AT = {move_parts: "agentView.moving", set_values: "agentView.changing", place_part: "agentView.placing", connect_pins: "agentView.connecting", route_connection: "agentView.routing",
    autoroute_nets: "agentView.routing", pour_copper: "agentView.pouring"};
  function subject({args}, project) {
    const ends = [args.from, args.to].map(end => end?.component), list = args.net ? [args.net] : args.nets ?? args.parts ?? args.components ?? (args.moves ?? args.changes)?.map(x => x?.component ?? x?.designator);
    const names = [...new Set([list ?? (ends.every(Boolean) ? ends : args.component ?? args.designator)].flat().filter(x => typeof x === "string").map(x => refOf(project, x)))];
    return names.length < 4 ? listed(names) : "";
  }
  /** What the agent does now, in words that are true: the call that runs ("Routing 14 of 32…"), the one that it writes, or that it thinks.
   *  "" while it writes a call that is named by what it is on, which is told once the call is made: the word before stands until then. */
  function progress(turn, project) {
    if (turn.loading) return "Loading the project…";
    const runs = calls(turn.reads).findLast(c => c.state === "running"), written = !runs && turn.phase?.tool, now = runs ?? (written ? {name: Tools.current(written.replace(/^mcp__[a-z0-9-]+__/i, "")), args: {}} : null);
    if (written && (AT[now.name] || isLook(now))) return "";
    if (now && isLook(now)) return "Looking at " + (lookedAt(now, project) || "a part") + "…";
    const what = now && AT[now.name] && subject(now, project), far = now?.progress;
    if (now) return (what ? t(AT[now.name], {what}) : other(now)[1]) + (far?.total ? " " + far.done + " of " + far.total : "") + "…";
    return turn.phase ? t("agentView.thinking") : turn.streamText ? "Writing…" : "Asking " + agentName(turn.providerLabel) + "…";
  }
  /** What a question gave the agent, and the mode it was asked in. */
  const shared = turn => K.el("p", "ui-activity-note", "Shared with " + agentName(turn.providerLabel) + ": " + turn.context);
  /** The finished calls, folded: the sentence, and under it what the agent said of its work and each call with what it returned, a changing
   *  one by the title of its step, and what was shared. With no calls it is the line of what was shared. */
  function activity(turn, {project, names: read} = {}) {
    const all = calls(turn.reads).filter(c => c.state !== "running");
    if (!all.length) return turn.context ? shared(turn) : null;
    let seen = -1;
    const step = c => {
      const at = isLook(c) ? lookedAt(c, project) || read?.[++seen] : null, data = parse(c.result);
      const detail = (data && typeof data === "object" ? JSON.stringify(data, null, 2) : c.result) || (c.fields?.length ? "Fields: " + c.fields.join(", ") : "");
      return {title: c.did || (isLook(c) ? (c.state === "failed" ? "Look at " : "Looked at ") + (at || "a part") : capital(other(c)[0])), state: c.state,
        result: c.state === "failed" ? "Refused" : c.rows != null ? plural(c.rows, "row") : "", ...(detail ? {detail} : {})};
    };
    const rest = [...all], items = turn.reads.filter(r => r.note || r.state !== "running").map(r => r.note ? {title: r.note, state: "done"} : step(rest.shift()));
    return fold(sentence(all, {project, names: read}), K.steps(items), shared(turn));
  }

  /** One quiet line that opens to what is behind it. */
  function fold(text, ...content) {
    const box = K.el("details", "ui-activity"), head = K.el("summary", "ui-activity-head");
    head.append(K.el("span", "ui-activity-text", text), K.icon("chevron"));
    box.append(head, ...content);
    return box;
  }

  // ------------------------------------------------------------------ a suggested change, told by what it does
  const LAYER = l => /^(top|f\.cu)$/i.test(l || "") ? "top" : /^(bottom|b\.cu)$/i.test(l || "") ? "bottom" : l || "";
  const lengthOf = pts => (pts || []).slice(1).reduce((sum, p, i) => sum + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
  const longOf = mm => Waffle.units.sentence(Waffle.units.length(mm, 2), G.WaffleNavHost.units());
  const FIELD = {def: "library part", x: "position X", y: "position Y", angle: "rotation", w: "width", h: "height"};
  function opName(item, op) {
    if (item?.ref) return item.ref;
    const kind = item?.kind || op.value?.kind || "object";
    return (item?.net ? item.net + " " : "") + kind;
  }
  // One way to write the values of a change, wherever it is told (row, title, steps, canvas): both sides with the same
  // decimals, a length in millimetres with two at least, and a unit that both share said once, at the end.
  const MEASURE = /^(-?\d+(?:\.\d+)?) (\S+)$/, places = n => (n.split(".")[1] || "").length;
  const padded = (text, n) => { const m = MEASURE.exec(text); return m ? Number(m[1]).toFixed(n) + " " + m[2] : text; };
  const isLength = field => Waffle.units.isLength(field);
  function figures(op, ops) {
    const d = U.opDiff(op, ops), field = op.path?.at(-1);
    let before = d.querySelector("del")?.textContent || "", after = d.querySelector("ins")?.textContent || "";
    if (field === "value") [before, after] = [before, after].map(G.WaffleChangeTitles.value);
    const a = MEASURE.exec(before), b = MEASURE.exec(after);
    if (b && isLength(field)) {
      const n = Math.max(places(b[1]), a ? places(a[1]) : 0, b[2] === "mm" ? 2 : 0);
      after = padded(after, n);
      if (a) before = padded(before, n);
    }
    const shared = a && b && a[2] === b[2];
    return {before, after, from: shared ? before.slice(0, before.lastIndexOf(" ")) : before};
  }
  /** What happens to an object, as a clause. key joins equal ones; text(n) says it for n of them. */
  function clause({verb = "", name, ref, field, to}) {
    const caption = FIELD[field] || field, tail = verb ? "" : /^position/.test(caption) ? " moved" : (caption === "value" || caption === "width" ? "" : " " + caption) + " to " + String(to).replace(/ (?=\S+$)/, "\u00a0");
    return {key: verb + name + tail, text: n => verb + (n === 1 ? name : n + " " + name + (ref ? "" : "s")) + tail};
  }
  /** What tells the objects of a change apart: a part with a designator is one on its sheet and its board. */
  const oneOf = (item, op) => G.WaffleProposal.designator(item) ?? op.id ?? op.value?.id;
  const cut = say => say.length > 3 ? [...say.slice(0, 2), plural(say.length - 2, "more change")] : say;
  const OTHER = {library: "library part", document: "setting", project: "setting"}, kindOf = ({item, op}) => op.target === "item" ? item.kind : op.target;
  /** The nets of a new part on the board, while they are few enough to read. told: the names that the rows have; a part's only net is not repeated beside its own row. */
  const netsOf = (part, told) => { const nets = [...new Set(Object.values(part?.pinNets || {}).filter(Boolean))]; return nets.length && nets.length < 4 && !(nets.length === 1 && told.has(nets[0])) ? t("agentView.on", {nets: listed(nets)}) : ""; };
  /** A new part in a few letters: its value, or what the library calls it where that is no more than its designator says ("TP" of TP11). */
  const newPart = (item, defs) => String(item.value).toUpperCase() === String(item.ref).replace(/\d+$/, "").toUpperCase() ? defs.get(item.def)?.name ?? item.value : item.value;
  /** A row of a suggestion in steps (WaffleAgentSteps): its title, a line of what the title leaves out, and the two values where one is changed. */
  function stepRow(step, index, of, {documents, defs, told}) {
    const things = of.filter(({op}) => op.target === "item"), gone = of.filter(({op}) => op.op === "remove"), added = things.filter(({op, item}) => op.op === "add" && item.kind === "part");
    const did = new Set(things.map(({op}) => op.op !== "set" ? op.op : /^(x|y|angle|points|layer)$/.test(op.path[0]) ? "move" : "set"));
    const isPart = things.some(({item}) => item?.kind === "part") && step.clause, one = of.length === 1 && of[0].op.op === "set" && typeof (of[0].op.after ?? "") !== "object" && of[0];
    // The two values of a part stand beside its name, where they are the same wherever it is.
    const values = things.filter(({op}) => op.path?.[0] === "value"), alike = new Set(values.map(({said}) => said.before + "\0" + said.after)).size === 1;
    const valued = values.length ? alike && values[0] : !isPart && one || null;
    /** ["3 tracks", "1 via"] */
    function counts(list) {
      const kinds = Map.groupBy(list, kindOf);
      return [...kinds].map(([kind, all]) => { const n = new Set(all.map(({item, op}) => oneOf(item, op))).size; return OTHER[kind] ? plural(n, OTHER[kind]) : G.WaffleDraftTitles.counted(kind, n); });
    }
    // A part is told by its value and its nets, everything else by its objects.
    function partDetail() {
      const made = added.find(({item}) => item.value)?.item, wired = added.find(({item}) => Object.values(item.pinNets || {}).some(Boolean));
      return [[made && newPart(made, defs), netsOf(wired?.item, told)].filter(Boolean).join(" "), ...!step.verb && valued && step.also ? [capital(step.also[0]), ...step.also.slice(1)] : []];
    }
    function thingsDetail() {
      if (!things.length) return counts(of);
      const length = things.reduce((sum, {op, item}) => sum + (op.op === "add" && item.kind === "track" ? lengthOf(item.points) : 0), 0), made = counts(things.filter(x => !gone.includes(x))), long = length && longOf(length);
      if (did.size === 2 && did.has("add") && gone.length) return [capital(t("agentView.adds", {what: listed(made)})) + (long ? " (" + long + ")" : ""), t("agentView.removes", {what: listed(counts(gone))})];
      return [...made, long && long + " long", gone.length && counts(gone).join(", ") + " removed"];
    }
    const said = isPart ? partDetail() : valued && valued === one ? [one.detail] : thingsDetail();
    return {index, ops: step.ops, needs: step.needs, verb: step.verb, title: step.title,
      name: valued && step.clause && !step.verb ? (isPart ? valued.item.ref : valued.name) : step.title, op: valued?.op ?? null, said: valued?.said ?? null,
      detail: [said.filter(Boolean).join(", "), step.note, ...new Set(of.map(({keeps}) => keeps && t("agentView.keeps", keeps)))].filter(Boolean).join(". "),
      did: did.size === 1 ? {add: "Added", remove: "Removed", move: "Moved", set: "Changed"}[[...did][0]] : isPart && added.length ? "Added" : "Changed",
      target: things.length ? {documentId: things[0].op.document, ids: things.map(({op}) => op.id ?? op.value.id)} : null,
      place: listed(documents.filter(doc => of.some(x => x.doc === doc)).map(doc => doc.name))};
  }
  /** What the active variant goes on to show of a part whose value changes, {variant, what}: a value of its own there stands over the design's. */
  function keptBy(project, doc, item, op, defs) {
    const V = G.WaffleVariants, variant = op.op === "set" && op.path[0] === "value" && item?.kind === "part" && project && V?.current(project);
    const what = variant && V.displayItem(project, doc, {...G.WafflePackedBoard.plain(item), value: op.after}, defs).value;
    return variant && what !== op.after ? {variant: variant.name, what: G.WaffleChangeTitles.value(what)} : null;
  }
  /** What a proposal does: title ("C1 2.2 µF to 22 nF", "3 VDD tracks to 0.60 mm"), its rows (WaffleAgentSteps.rows) grouped by document,
   *  how many there are and how many of them are `chosen` (every one without it), the words that stand beside each object
   *  on the canvas, and what the active variant keeps of what the chosen ones change. The title tells the chosen ones, and says where they are when they leave out a document. */
  function describe(proposal, project, chosen = null) {
    const groups = new Map(), clauses = new Map(), tags = [], keeps = new Map(), defs = Steps.libraryWith(proposal.ops || [], project || {}), places = new Set(), each = [], items = Steps.itemsOf(proposal.ops || [], project), all = Steps.rows(proposal), taken = chosen ? all.filter(row => Steps.isOn(row, chosen)) : all;
    const put = (key, name, row) => { if (!groups.has(key)) groups.set(key, {name, rows: []}); groups.get(key).rows.push(row); };
    (proposal.ops || []).forEach((op, index) => {
      const doc = project?.documents?.find(d => d.id === (op.document ?? op.id));
      const item = op.op === "add" ? op.value : items.get(op.id) || op.before;
      const field = String(op.path?.[0] || ""), caption = FIELD[field] || field, said = figures(op, proposal.ops), name = opName(item, op);
      const track = item?.kind === "track" && item.points, length = track ? longOf(lengthOf(item.points)) + " long" : "";
      const row = {index, ops: [index], needs: [], op, name, said, target: op.target === "item" && op.op !== "add" ? {documentId: op.document, id: op.id} : null,
        detail: track ? [capital(LAYER(item.layer)), length].filter(Boolean).join(", ") : capital(caption)}, own = keptBy(project, doc, item, op, defs);
      each.push({...row, item, doc, keeps: own});
      if (own && !proposal.steps) row.detail += ". " + t("agentView.keeps", own);
      if (!proposal.steps) put(op.document, doc?.name || "", row);
      if (op.op === "set" && !/^position/.test(caption) && !(proposal.steps && (typeof op.after === "object" || !G.WaffleProposal.inPlace(op)))) tags[index] = (said.from ? said.from + " → " : "") + said.after + (own ? " (" + t("agentView.keeps", own) + ")" : "");
      if (chosen && !chosen.has(index)) return;
      if (own) keeps.set(name, {variant: own.variant, what: t("agentView.keepsFor", {value: own.what, name})});
      places.add(op.document);
      const c = clause({verb: op.op === "add" ? "add " : op.op === "remove" ? "remove " : "", name, ref: item?.ref, field, to: said.after});
      const seen = clauses.get(c.key) || {...c, ids: new Set()};
      seen.ids.add(oneOf(item, op) ?? index);
      clauses.set(c.key, seen);
    });
    const about = {documents: project?.documents || [], defs, told: new Set(proposal.steps?.map(step => step.name))};
    proposal.steps?.forEach((step, i) => { const row = stepRow(step, i, step.ops.map(n => each[n]), about); put(row.place, row.place, row); });
    const say = [...clauses.values()].map(c => c.text(c.ids.size)), shown = proposal.steps ? G.WaffleChangeTitles.heading(taken) : capital(cut(say).join(", "));
    const where = !proposal.steps && say.length && places.size < groups.size ? " in " + listed([...places].map(id => groups.get(id).name)) : "";
    return {title: shown + where || (chosen && all.length ? "No change chosen" : "Suggested change"), count: all.length, chosen: taken.length, groups: [...groups.values()], tags,
      keeps: keeps.size ? t("agentView.keeps", {variant: [...keeps.values()][0].variant, what: listed([...keeps.values()].map(k => k.what))}) + "." : ""};
  }
  // The end of a row: the two values, or what stays when the change is left out and why it is.
  function valueCell(row, on, unfit, missing) {
    if (!on) return K.el("span", "ui-row-meta", unfit ? unfit.short : missing ? t("agentView.needs", {title: missing.title}) : row.op?.op === "set" ? "Stays " + (row.said.before || "as it is") : "Left out");
    if (row.verb) return K.el("span", null, null); // the title says it
    if (!row.op) return K.badge(row.did, {Added: "success", Removed: "danger"}[row.did]);
    if (row.op.op === "add") return K.badge("Added", "success");
    if (row.op.op === "remove") return K.badge("Removed", "danger");
    const d = K.diff(row.said.from, row.said.after);
    d.dataset.plain = "";
    return d;
  }
  function changeRows(turn, about, {pending, act, onChange}) {
    const {proposal} = turn.result, box = K.el("div", "agent-change-list"), whole = Steps.whole(proposal), all = Steps.rows(proposal), shown = [];
    for (const group of about.groups) {
      if (about.groups.length > 1) box.append(K.el("p", "agent-change-doc", group.name));
      for (const r of group.rows) {
        const isOn = () => Steps.isOn(all[r.index], turn.enabledOps), unfit = turn.unfit?.[r.index];
        const missing = () => pending ? r.needs.find(i => !Steps.isOn(all[i], turn.enabledOps)) : undefined;
        let cell = K.el("span"), was;
        const row = pending && !whole ? K.checkbox(r.name, {checked: isOn(), disabled: !!unfit, detail: r.detail || undefined, meta: cell, onChange: on => {
          Steps.tick(proposal, turn.enabledOps, r.index, on);
          for (const other of shown) other();
          mark(true, true);
          onChange(isOn() ? r.ops : null);
        }}) : K.row({title: r.name, detail: r.detail, meta: cell, role: "listitem"});
        // A chosen row is seen among the others on the canvas; of one that is left out, the objects as they are.
        const mark = (on, went) => {
          const out = on && !isOn();
          if (out) act.focus(turn, null);
          if (proposal.steps) act.point(out ? r.target : null, went);
          if (!out) act.focus(turn, on ? r.ops : null, went);
        };
        const show = () => {
          const on = isOn(), needed = missing(), now = on + " " + needed, box = row.querySelector("input");
          if (box) box.checked = on;
          if (now === was) return;
          const next = valueCell(r, on, unfit, all[needed]);
          cell.replaceWith(next); cell = next; was = now;
        };
        show(); shown.push(show);
        row.classList.add("agent-change-row");
        row.title = unfit?.text || (r.needs.length ? t("agentView.needs", {title: r.needs.map(i => all[i].title).join("”, “")}) + "." : ""); // what is cut off has a tooltip of its own
        pointing(row, pending ? r : r.target, pending ? mark : act.point);
        box.append(row);
      }
    }
    if (pending && whole && all.length > 1) box.append(K.el("p", "agent-change-doc", "These changes apply together."));
    return box;
  }
  const toneOf = found => G.WaffleFindings.SEVERITY[found.introduced.items[0].severity].tone; // the worst comes first
  /** The new problems in a few words with the tone of the worst, or null. */
  const news = found => found?.introduced?.total ? {text: t("agentView.newProblems", {count: found.introduced.total}) + ".", tone: toneOf(found)} : null;
  /** Whether a change is known to bring no problem: then it may be applied by itself. */
  const clean = found => found?.introduced?.total === 0 && !!found.complete;
  const FAULTS = {"layout.short": "agentView.short", "layout.unrouted": "agentView.unrouted"};
  /** Problems by the objects that meet, told by the worst of each: [[what is wrong with them, problems]]. Several of the same two are one place to look at. */
  function placesOf(items) {
    const places = new Map();
    for (const v of items) {
      // Two pins of one part have only one name: which they are is in the title.
      const two = [...new Set(v.objects.map(o => o.name).filter(Boolean))].slice(0, 2), names = FAULTS[v.type] && two.length < 2 ? "" : two.join(" " + t("agentView.and") + " "), at = places.get(names || v.title);
      if (at) at.of.push(v); else places.set(names || v.title, {name: !names ? v.title.replace(/\.$/, "") : t(FAULTS[v.type] || "agentView.fault", {names, fault: G.WaffleFindings.title(v.type)}), of: [v]});
    }
    return [...places.values()].map(({name, of}) => /** @type {[string, any[]]} */ ([name, of]));
  }
  const SHOWN = 3, unnamed = (total, shown) => total - shown.reduce((n, [, here]) => n + here.length, 0);
  /** What is said after the new problems: how many the change solves, and whether everything was looked at. */
  const besides = ({resolved, complete}) => [resolved && t("agentView.solved", {count: resolved}), !complete && t("agentView.partly")].filter(Boolean).map(text => " " + text).join("");
  /** The new problems of a change as a sentence, for its review. */
  function newProblems(found) {
    const {total, items} = found.introduced, shown = placesOf(items).slice(0, SHOWN), rest = unnamed(total, shown);
    return t("agentView.newProblems", {count: total}) + ": " + shown.map(([name, here]) => name + (here.length > 1 ? " (" + here.length + ")" : "")).join(", ") + (rest ? " " + t("agentView.more", {count: rest}) : "") + "." + besides(found);
  }
  /** The line of the problems that the ticked changes would bring (WaffleAgentChange), the worst first. Its names are live: the
   *  place is marked while one is pointed at, and shown when it is pressed. act: point, go, waits (why it was not applied by itself), undecided (also without new problems). */
  function problemLine(line, found, act, all = false) {
    if (found?.nothing) { line.replaceChildren(); return; }
    if (!found) { line.replaceChildren(K.statusLine(t("agentView.checking"), {busy: true})); return; }
    const waits = act.undecided ? t("agentView.undecided") + " " : act.waits && !clean(found) ? t("agentView.waits") + " " : "";
    const say = K.el("p", "agent-change-doc"), dot = K.el("span", "ui-dot");
    if (found.why) {
      dot.dataset.tone = "warning";
      say.append(dot, waits + t("agentView.unchecked") + " " + found.why);
      line.replaceChildren(say);
      return;
    }
    const {total, items} = found.introduced, places = placesOf(items), shown = places.slice(0, all ? places.length : SHOWN);
    if (total) { dot.dataset.tone = toneOf(found); say.append(dot); }
    say.append(waits + t("agentView.newProblems", {count: total}) + (total ? ": " : "."));
    shown.forEach(([name, here], i) => {
      const [v] = here, target = {documentId: v.document_id, ids: v.objects.map(o => o.id), ...(v.at && {bounds: [v.at[0] - 1, v.at[1] - 1, v.at[0] + 1, v.at[1] + 1]})};
      const b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-mention", name));
      b.type = "button"; b.dataset.quiet = ""; b.title = [...new Set(here.map(v => v.title))].join("\n");
      b.addEventListener("click", () => act.go(target));
      say.append(i ? ", " : "", pointing(b, target, act.point), here.length > 1 ? " (" + here.length + ")" : "");
    });
    const rest = unnamed(total, shown);
    if (places.length > shown.length) {
      const more = K.el("button", "ui-mention", t("agentView.more", {count: rest}));
      more.type = "button"; more.dataset.quiet = "";
      more.addEventListener("click", () => { problemLine(line, found, act, true); line.querySelectorAll("button")[shown.length].focus(); });
      say.append(" ", more);
    } else if (rest) say.append(" " + t("agentView.more", {count: rest}));
    say.append((total ? "." : "") + besides(found));
    line.replaceChildren(say);
  }
  /** What the answer suggests, told by what it does. Pending, it can be narrowed, reviewed and applied here; applied, it
   *  folds into its receipt. act: locked, apply, review, preview, focus(turn, operation numbers), ticked(turn, operation numbers, describe()),
   *  problems(turn, tell), point, go, again and undone. */
  function change(turn, project, act) {
    const proposal = turn.result.proposal, pending = turn.proposal === "pending";
    if (!turn.enabledOps) turn.enabledOps = new Set((proposal.ops || []).map((_, i) => i));
    const about = describe(proposal, project, turn.proposal === "stale" && !turn.enabledOps.size ? null : turn.enabledOps), all = about.count;
    if (!pending) {
      const left = Steps.rows(proposal).filter(row => !Steps.isOn(row, turn.enabledOps)).map(row => row.title);
      const done = K.el("section", "ui-section agent-change"), slot = K.el("div", "intel-proposal-state");
      done.setAttribute("aria-label", "Suggested change");
      done.dataset.state = turn.proposal;
      done.append(slot, fold(about.title, changeRows(turn, about, {act})));
      if (turn.proposal === "stale") slot.append(K.notice({tone: "warning", title: "Out of date.",
        text: turn.proposalError ?? "The design or permission changed after this suggestion.", actions: [K.button("Ask again", {size: "sm", run: () => act.again(turn)})]}));
      else if (turn.proposal === "applied") U.receipt(slot, {count: proposal.steps ? about.chosen : turn.applied,
        rest: [turn.brought && t("agentView.newProblems", {count: turn.brought}) + ".", about.keeps, left.length && "Left out: " + listed(left) + "."].filter(Boolean).join(" "),
        tone: turn.brought ? "warning" : "success", revision: turn.appliedRevision ?? null}, pressed => act.undone(turn, pressed));
      else slot.append(K.notice({text: {replaced: t("agentView.replaced"), withdrawn: t("agentView.withdrawn")}[turn.proposal] ?? "Undone."}));
      return done;
    }
    const block = K.section(about.title, {quiet: true}), state = K.el("div", "agent-change-state"), count = K.el("span", "agent-change-count"), foot = K.el("div", "agent-change-foot");
    block.classList.add("agent-change");
    block.dataset.state = turn.proposal;
    const apply = K.button("Apply", {run: () => act.apply(turn)}); // ai-ui.js gives the accent to the one next step of the view
    apply.classList.add("agent-apply");
    const review = K.button("Review…", {variant: "quiet", run: () => act.review(turn)});
    const refusal = turn.refused ? K.notice({tone: "danger", title: "Not applied.", text: turn.refused, live: true}) : null;
    const sync = ({title, chosen: on}) => {
      block.querySelector(".ui-section-title").textContent = title;
      count.textContent = "Suggested change" + (all === 1 ? "" : "s") + ". " + (on === all ? "Nothing is applied yet." : on + " of " + all + " chosen.");
      apply.textContent = !on ? "Apply" : "Apply " + (on === 1 ? "change" : plural(on, "change"));
      apply.disabled = !on || !!turn.applying || !!act.locked();
      review.disabled = !on || !!act.locked();
    };
    const ticked = ops => {
      const now = describe(proposal, project, turn.enabledOps);
      turn.refused = null;
      refusal?.remove();
      sync(now);
      act.ticked(turn, ops, now);
    };
    const preview = K.button(act.covered(turn) ? "Show on canvas" : turn.ghostHidden ? "Show preview" : "Hide preview", {variant: "quiet", size: "sm", run: () => act.preview(turn)});
    preview.classList.add("agent-change-preview");
    state.append(count, preview);
    foot.append(review, apply);
    const line = K.el("div", "agent-change-problems");
    line.setAttribute("aria-live", "polite");
    act.problems(turn, found => problemLine(line, found, {...act, waits: turn.waits, undecided: turn.waits && Steps.undecided(turn)}));
    block.append(...[state, changeRows(turn, about, {pending, act, onChange: ticked}), line, refusal, foot].filter(Boolean));
    sync(about);
    return block;
  }

  // ------------------------------------------------------------------ a question that waits, or got no answer
  /** Said over the first turn that the agent still gets whole, or gets at all. */
  const edge = key => K.el("p", "ui-section-note", t(key));
  /** A question that is asked when the answer before it ends. */
  function queued(text, onRemove) {
    const box = K.el("section", "ui-exchange agent-queued"), line = K.statusLine("Asked when this answer ends.");
    line.classList.add("agent-progress");
    line.append(K.iconButton("close", "Remove this question", {size: "sm", run: onRemove}));
    box.append(question(text), line);
    return box;
  }
  const agentName = label => String(label || "The agent").replace(/ \(Local\)$/, "");
  /** Why an answer ended without the user's Stop. */
  const left = () => t("agentView.left");
  const FAILURES = {
    permission_denied: {title: "This project or tool is not allowed.", text: "Check Access.", tone: "danger", action: "access"},
    project_incomplete: {title: "Not asked.", text: "", tone: "danger", action: "retry"},
    stale_source: {title: "The selection, project or permission changed while asking.", text: "Nothing from this request was kept.", tone: "warning", action: "retry"},
    cancelled: {title: "Stopped.", text: turn => turn.result?.text ? "The answer so far is kept." : turn.kind === "local" ? "" : "The provider's answer, if it arrives, is discarded.", tone: undefined, action: "retry"},
    project_left: {title: () => left(), text: turn => turn.result?.text ? "The answer so far is kept." : "", tone: undefined, action: "retry"},
    no_answer: {title: agent => agent + " ended without an answer.", text: "", tone: "warning", action: "retry"},
    foreign_tool: {title: agent => agent + " used a tool of its own.", text: "Waffle ended the answer, since this agent may use only Waffle's tools.", tone: "danger", action: "retry"},
    credential_missing: {title: "No key is saved for this provider.", text: "Add one in Access.", tone: "danger", action: null},
    credential_unavailable: {title: "The system keychain is unavailable.", text: "Add the key again or check the keychain.", tone: "danger", action: null},
    invalid_provider_result: {title: "The provider's reply could not be used.", text: "", tone: "danger", action: null},
    invalid_arguments: {title: "The question could not be sent.", text: "", tone: "danger", action: null},
    unsupported_command: {title: "This provider is unavailable here.", text: "", tone: "danger", action: null},
    auth_required: {title: agent => agent + " is signed out.", text: "Sign in from your terminal, then ask again.", tone: "warning", action: "retry"},
    rate_limited: {title: "Rate limit reached.", text: "Wait a moment and try again.", tone: "warning", action: "retry"},
    timeout: {title: "Timed out.", text: "The agent reached its time limit and was stopped.", tone: "danger", action: "retry"},
    binary_drift: {title: agent => agent + " has changed on disk.", text: "Connect it again if you changed or updated it. The question is then asked again.", tone: "warning", action: "connect"},
    provider_failed: {title: agent => agent + " did not answer.", text: "", tone: "danger", action: "retry"}
  };
  /** What a program or a service said, without the JSON it came in. */
  const plainly = said => { const m = /"message"\s*:\s*("(?:[^"\\]|\\.)+")/.exec(said || ""); return m ? parse(m[1]) || said : said; };
  function failure(turn, {again, access, connect, copy}) {
    const info = FAILURES[turn.code] ?? FAILURES.provider_failed, actions = [];
    if (turn.code === "auth_required" && turn.loginCmd) actions.push(K.button("Copy sign-in command", {size: "sm", run: () => copy(turn.loginCmd)}));
    if (info.action === "retry") actions.push(K.button("Ask again", {size: "sm", variant: actions.length ? "quiet" : "secondary", run: () => again(turn)}));
    else if (info.action === "connect") actions.push(K.button("Connect again…", {size: "sm", run: () => connect(turn)}));
    else if (info.action === "access") actions.push(K.button("Access", {size: "sm", run: access}));
    const text = K.el("span", null, [typeof info.text === "function" ? info.text(turn) : info.text, turn.proposal === "pending" && t("agentView.kept")].filter(Boolean).join(" ")),
      said = plainly(turn.errorDetail), detail = said && said !== info.text ? K.el("span", "ui-notice-code", said) : null;
    if (detail) text.append(detail);
    return K.notice({tone: info.tone, title: typeof info.title === "function" ? info.title(agentName(turn.providerLabel)) : info.title, text, actions});
  }

  // ------------------------------------------------------------------ the first page
  const SUPPLY = /^(\+?\d+V\d*|V(CC|DD|BUS|BAT|SYS)\w*)$/i;
  /** The open problems of the project, counted as the status bar counts them. */
  const problemCount = h => G.WaffleChecks?.listed(h?.project?.()).total ?? 0;
  function facts(h) {
    const items = h?.doc?.()?.items || [], parts = items.filter(i => i.kind === "part").length, problems = problemCount(h);
    const nets = new Set(items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(n => typeof n === "string" && n));
    return [parts && plural(parts, "part"), nets.size && plural(nets.size, "net"), problems && plural(problems, "open problem")].filter(Boolean).join(", ");
  }
  /** Up to four first questions from the open design: its selection, its problems, its main part and its supply. */
  function starters(h) {
    const doc = h?.doc?.(), items = doc?.items || [], parts = items.filter(i => i.kind === "part" && i.ref), chosen = new Set(h?.selection?.() || []);
    const named = p => G.WaffleNavCommon.asShown(h, doc, p).ref, picked = parts.filter(p => chosen.has(p.id)).map(named), problems = problemCount(h), board = doc?.kind === "pcb", chip = parts.find(p => /^U\d/.test(p.ref)), out = [];
    const net = [...new Set(items.map(i => i.net).filter(n => n && SUPPLY.test(n)))][0];
    if (picked.length === 1) out.push({icon: "chip", text: "What does " + picked[0] + " do in this circuit?"});
    else if (picked.length) out.push({icon: "select", text: "How do " + listed(picked) + " work together?"});
    if (problems) out.push({icon: "checklist", text: problems === 1 ? "Explain the open problem and how to fix it" : "Which of the " + problems + " open problems should I fix first?"});
    if (chip) out.push({icon: "chip", text: "Is " + named(chip) + " decoupled well?"});
    if (net) out.push({icon: "netlabel", text: board ? "Is the " + net + " route wide enough?" : "What draws current from " + net + "?"});
    out.push({icon: board ? "board" : "schematic", text: board ? "Walk me through this board" : "Walk me through this schematic"});
    return out.slice(0, 4);
  }
  /** A page with a title at the foot of the view, over the composer. lines: strings or nodes under the title. */
  function page({title, text, prompts = [], onPrompt, actions = [], hint}) {
    const p = K.el("section", "ui-opening"), h = K.el("h2", "ui-opening-title", title);
    p.append(h);
    if (text) p.append(K.el("p", "ui-opening-text", text));
    if (prompts.length) {
      const list = K.el("ul", "ui-prompts");
      list.setAttribute("aria-label", "First questions");
      for (const q of prompts) {
        const li = K.el("li"), b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-prompt"));
        b.type = "button";
        b.append(K.icon(q.icon), K.el("span", null, q.text));
        b.addEventListener("click", () => onPrompt(q.text));
        li.append(b); list.append(li);
      }
      p.append(list);
    }
    if (actions.length) { const a = K.el("div", "ui-opening-actions"); a.append(...actions); p.append(a); }
    if (hint) p.append(K.el("p", "ui-opening-hint", hint));
    return p;
  }

  // ------------------------------------------------------------------ the header and the composer
  const menu = (button, entries, options) => G.WaffleNavCommon.actionMenu(button, entries, options);
  /** The header row: the thread by name (its menu lists the others), and what the whole view can do. While Activity or
   *  Access is open it is that view's title and the way back. */
  function header(d, {threads, more, onMode, onNew, onBack}) {
    const head = K.el("div", "agent-head", null, d), sub = K.el("div", "agent-head", null, d), end = K.el("div", "agent-head-end", null, d);
    const threadBtn = K.button("", {variant: "quiet", size: "sm", title: "Threads", doc: d}), threadName = K.el("span", "agent-thread-name", "New thread", d);
    threadBtn.classList.add("agent-thread-menu");
    threadBtn.append(threadName, K.icon("chevron", d));
    menu(threadBtn, threads, {heading: "Threads"});
    const modeBtn = K.iconButton("left", "Agent layout", {size: "sm", pressed: false, doc: d, run: onMode});
    const newBtn = K.iconButton("plus", "New thread", {size: "sm", doc: d, run: onNew});
    newBtn.classList.add("agent-new-thread");
    end.append(modeBtn, newBtn, menu(K.iconButton("more", "More", {size: "sm", doc: d}), more));
    head.append(threadBtn, end);
    const back = K.iconButton("chevron", "Back to the conversation", {size: "sm", doc: d, run: onBack}), subTitle = K.el("h2", "ui-section-title", "", d);
    back.classList.add("agent-back");
    sub.append(back, subTitle);
    sub.hidden = true;
    return {head, sub, subTitle, threadBtn, threadName, modeBtn};
  }
  /** The composer: what is attached, the question, and in its foot what belongs to it. Ask and Stop share one place. */
  function composer(d, {onAsk, onStop, onSnip, attach, trust, providers}) {
    const composerWrap = K.el("div", "agent-composer-wrap", null, d), box = K.el("div", "ui-composer", null, d);
    const chipsBar = K.el("div", "ui-chips agent-chips", null, d);
    chipsBar.setAttribute("role", "group");
    chipsBar.setAttribute("aria-label", "Attached context");
    const input = /** @type {HTMLTextAreaElement} */ (K.el("textarea", "ui-field intel-composer-input", null, d));
    input.rows = 2;
    for (const [name, value] of [["label", "Question"], ["autocomplete", "list"], ["controls", "agent-mention-list"], ["expanded", "false"]]) input.setAttribute("aria-" + name, value);
    const attachBtn = menu(K.iconButton("plus", "Add context", {size: "sm", doc: d}), attach, {above: true});
    const snipBtn = K.iconButton("snip", "Snip a region of the canvas", {size: "sm", pressed: false, doc: d, run: onSnip});
    const pick = (label, entries) => {
      const b = K.button("", {variant: "quiet", size: "sm", doc: d}), name = K.el("span", "agent-pick-name", "", d);
      b.classList.add("agent-pick");
      b.append(name, K.icon("chevron", d));
      return {b: menu(b, entries, {above: true, heading: label}), set: (text, dot) => {
        name.replaceChildren(...(dot ? [K.dot(dot, {doc: d})] : []), text);
        if (dot) b.dataset.tone = dot; else delete b.dataset.tone;
        b.setAttribute("aria-label", label + ": " + text);
        b.title = label;
      }};
    };
    const trustPick = pick("Trust mode", trust), providerPick = pick("Agent", providers);
    trustPick.b.classList.add("agent-trust");
    const askButton = K.button("Ask", {variant: "primary", size: "sm", doc: d, run: onAsk});
    const stopButton = K.button("Stop", {size: "sm", doc: d, run: onStop});
    stopButton.prepend(K.icon("stop", d));
    stopButton.hidden = true;
    const foot = K.el("div", "ui-composer-foot", null, d), end = K.el("div", "ui-composer-end", null, d);
    const context = K.el("div", "ui-composer-note", null, d), status = K.el("span", "ui-composer-status", null, d), shares = K.el("span", "agent-shares", null, d);
    status.dataset.tone = "warning";
    status.setAttribute("role", "status");
    context.append(status, shares);
    end.append(providerPick.b, askButton, stopButton);
    foot.append(attachBtn, snipBtn, trustPick.b, end);
    box.append(chipsBar, input, foot);
    const notice = K.el("div", "ui-composer-notice", null, d);
    composerWrap.append(notice, box, context);
    return {composerWrap, composer: box, chipsBar, input, snipBtn, trustPick, providerPick, askButton, stopButton, status, shares, notice};
  }

  // ------------------------------------------------------------------ keeping what is on the page
  /** Bring `parent` in line with parts [{key, sig, build(previous)}], keeping every node whose sig has not changed: a
   *  figure's frame is never reloaded, an open detail stays open, and only what is new comes in. */
  function reconcile(parent, parts) {
    const old = parent.agentParts || new Map(), next = new Map();
    let at = parent.firstChild;
    for (const part of parts) {
      const had = old.get(part.key);
      let node = had?.node;
      if (!had || had.sig !== part.sig || node.parentNode !== parent) {
        node = part.build(had?.node);
        if (!had) node.dataset.enter = "";
        else if (had.node.parentNode === parent) { if (at === had.node) at = at.nextSibling; had.node.replaceWith(node); }
      }
      next.set(part.key, {sig: part.sig, node});
      if (node === at) at = at.nextSibling;
      else if (node.parentNode !== parent || node.nextSibling !== at) parent.insertBefore(node, at);
    }
    const keep = new Set([...next.values()].map(v => v.node));
    for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
    parent.agentParts = next;
  }

  // ------------------------------------------------------------------ mentions
  /** Said over the composer while an answer that came in stands below what the user reads. */
  const unread = show => K.notice({text: t("agentView.message"), actions: [K.button(t("agentView.show"), {size: "sm", run: show})]});
  const GROUP = {part: "Parts", net: "Nets", sheet: "Sheets", datasheet: "Datasheets", finding: "Open problems", query: "Design queries"};
  const ICON = {part: "chip", net: "netlabel", sheet: "schematic", datasheet: "book", finding: "checklist", query: "search"};
  // A problem reads as its sentence, with the word of its severity.
  function problem({finding: f = {}, label}) {
    const grade = G.WaffleFindings.SEVERITY[f.severity];
    return {name: f.text || label, mark: grade && G.WaffleMessages.mark(f.severity), detail: grade?.word || ""};
  }
  function mentionRows(menu, items, active, {doc, onPick, target, point}) {
    let last = null;
    const nodes = [];
    items.forEach((item, i) => {
      if (item.kind !== last && GROUP[item.kind]) {
        const head = K.el("div", "ui-select-group", GROUP[item.kind], doc);
        head.setAttribute("role", "presentation");
        nodes.push(head);
      }
      last = item.kind;
      const opt = /** @type {HTMLButtonElement} */ (K.el("button", "ui-select-option", null, doc));
      opt.type = "button"; opt.id = "agent-mention-opt-" + i; opt.tabIndex = -1;
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(i === active));
      const p = item.kind === "finding" ? problem(item) : null, detail = p ? p.detail : capital(String(item.detail || "").replace(/^Net · /, ""));
      const name = p ? p.name : item.kind === "query" ? item.token : item.label || item.token.replace(/^@(finding:|datasheet:)?/, "");
      const lead = p?.mark ? K.el("span", "agent-mention-mark", null, doc) : K.icon(item.icon || ICON[item.kind] || "locate", doc);
      if (p?.mark) { lead.append(p.mark); opt.dataset.sentence = ""; opt.title = name; }
      opt.append(lead, K.el("span", "ui-row-title", name, doc));
      if (detail) opt.append(K.el("span", "ui-row-detail", detail, doc));
      opt.addEventListener("mousedown", e => { e.preventDefault(); onPick(item); });
      nodes.push(pointing(opt, target(item), point));
    });
    menu.replaceChildren(...nodes);
    menu.querySelector("[aria-selected=true]")?.scrollIntoView({block: "nearest"});
  }

  return Object.freeze({locate, missing, leads, resting, question, edge, queued, answer, sourcesOf, sourceLine, calls, progress, activity, describe, clean, news, newProblems, change, failure,
    left, agentName, unread, header, composer, facts, starters, problemCount, page, reconcile, mentionRows, listed, plural});
})();
