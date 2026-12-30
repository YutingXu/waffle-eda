"use strict";
// How the Agent view reads (WaffleAgentView): answers set as text, tool calls told as one sentence, a suggested change
// told by what it does, and the pieces of the page and the composer. Presentation only: it holds no state of the
// session, asks nothing and changes nothing; ai-ui.js owns all of that and passes callbacks in.
globalThis.WaffleAgentView = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI, Steps = G.WaffleAgentSteps;
  const plural = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const capital = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  function listed(words, max = 4) {
    const all = [...new Set(words.filter(Boolean))], shown = all.length > max ? all.slice(0, max - 1) : all;
    if (all.length > shown.length) shown.push((all.length - shown.length) + " more");
    return shown.length < 2 ? shown.join("") : shown.slice(0, -1).join(", ") + " and " + shown.at(-1);
  }

  // ------------------------------------------------------------------ the names of the design
  // Parts by designator and nets by name, the open document first. A name that is also a word stays text.
  const WORD = /[+~]?\w[\w+\-.]*[\w+]/g, COMMON = new Set(["IN", "OUT", "ON", "OFF", "TOP", "NO", "NC", "OK", "IC", "PCB", "AC", "DC", "OR", "AND", "THE", "MCP", "AI", "BOM"]);
  let known = null;
  function names(h) {
    const project = h?.project?.(), open = h?.doc?.(), revision = h?.revision?.();
    if (known && known.project === project && known.open === open && known.revision === revision) return known.map;
    const map = new Map();
    const add = (name, target) => { if (typeof name === "string" && name.length > 1 && /[A-Z0-9_]/.test(name) && !/^[\d.]+$|^[A-Z][a-z]+$/.test(name) && !COMMON.has(name) && !map.has(name)) map.set(name, {name, ...target}); };
    for (const d of open ? [open, ...(project?.documents || []).filter(o => o !== open)] : []) for (const i of d.items || []) {
      if (i.kind === "part") add(i.ref, {documentId: d.id, id: i.id});
      add(i.net, {documentId: d.id, net: i.net});
    }
    known = {project, open, revision, map};
    return map;
  }
  /** Give a node that names an object its life: it is marked on the canvas while the pointer or the focus is on it. */
  function pointing(node, target, point) {
    if (!target || !point) return node;
    for (const [event, on] of [["pointerenter", true], ["pointerleave", false], ["focus", true], ["blur", false]]) node.addEventListener(event, () => point(on ? target : null));
    return node;
  }

  // ------------------------------------------------------------------ an answer as text
  // The Markdown that agents write (paragraphs, lists, headings, bold, code, tables), built as nodes and never as HTML.
  // Links and images stay text. A value, its unit and a sign such as ≈ before it never part at a line's end.
  const VALUE = /(?:[≈~≤≥<>=±]\s?)?\d+(?:[.,]\d+)?\s(?:[kMG]?Hz|[µum]?m|mil|[munpµ]?F|[mkM]?Ω|[munµ]?H|[mkµ]?V|[mµnu]?A|[mk]?W|dB|°C|[mnpµ]?s|%)(?![\w])/;
  const INLINE = new RegExp("(`[^`\\n]+`)|(\\*\\*[^*\\n]+?\\*\\*)|(\\*[^*\\s](?:[^*\\n]*[^*\\s])?\\*)|(\\[t\\d+\\.\\d+\\])|(" + VALUE.source + ")");
  // The first mention of a name in a block is live, and so is one in bold. In a formula it is a symbol, and stays one.
  function plain(parent, text, x) {
    let last = 0;
    for (const m of x?.link ? text.matchAll(WORD) : []) {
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
      if (code) parent.append(K.el("code", "ui-code", code.slice(1, -1)));
      else if (bold) { const n = K.el("strong"); inline(n, bold.slice(2, -2), x && {...x, bold: true}); parent.append(n); }
      else if (em) { const n = K.el("em"); inline(n, em.slice(1, -1), x); parent.append(n); }
      else if (value) parent.append(K.el("span", "ui-value", value));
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
    const nodes = String(text).split(new RegExp("(" + VALUE.source + ")")).map((piece, i) => i % 2 ? K.el("span", "ui-value", piece) : piece), q = K.turn("user", nodes);
    if (text.length > 180) q.dataset.long = "";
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
   *  go(target, source) selects, point(target) only marks. The first mention of a name in the answer is a Tab stop. */
  function answer(text, sources, {host, go, point, live, label}) {
    const index = names(host), claimed = new WeakMap(), placed = new Set(), stops = new Set();
    let n = 0;
    const link = name => {
      const target = index.get(name);
      if (!target) return null;
      const b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-mention", name));
      b.type = "button"; b.dataset.quiet = ""; b.title = "Show " + name + " on the canvas";
      if (stops.has(name)) b.tabIndex = -1;
      stops.add(name);
      b.addEventListener("click", () => { const s = claimed.get(b); go(s?.target ?? target, s); });
      return pointing(b, target, point);
    };
    const claim = (node, s) => { claimed.set(node, s); placed.add(s); node.dataset.cite = ""; node.title = "Source: " + s.name + ", " + s.doc; };
    const mark = s => {
      if (!s.n) s.n = ++n;
      placed.add(s);
      return pointing(K.cite(s.n, {label: "Source " + s.n + ": " + s.name, run: () => go(s.target, s)}), s.target?.id && s.target, point);
    };
    const cite = (ticket, seen) => {
      const s = sources.find(x => x.ticket === ticket), node = s && seen.get(s.name);
      if (!s) return null;
      if (!node || !s.target?.id) return mark(s);
      claim(node, s);
      return null;
    };
    const body = K.el("div", "intel-answer ui-prose");
    body.append(...prose(text, {link, cite, live}));
    if (!placed.size) for (const s of sources) {
      const node = s.target?.id && [...body.querySelectorAll(".ui-mention")].find(b => b.textContent === s.name && !claimed.has(b));
      if (node) claim(node, s); else (body.lastElementChild || body).append(mark(s));
    }
    return K.turn("assistant", body, {label});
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
      b.addEventListener("click", () => go(s.target, s));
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
  /** One entry per call. A local agent reports a call twice, on its own output and over MCP, and both are kept. */
  function calls(reads) {
    const out = [], open = new Map();
    for (const r of reads || []) {
      const name = String(r.tool || "").replace(/^mcp__[a-z0-9-]+__/i, ""), waiting = open.get(name) || [];
      const pair = !r.id && r.detail ? waiting.shift() : null, args = parse(r.detail);
      if (pair) {
        pair.args = args || pair.args;
        if (r.state === "failed" || pair.state === "failed") pair.state = "failed";
        else if (r.state === "running" || pair.state === "running") pair.state = "running";
        continue;
      }
      const call = {name, args: args && !Array.isArray(args) ? args : {}, state: r.state || "done", rows: r.rows, fields: r.fields, result: r.id && r.state !== "running" ? r.detail : ""};
      out.push(call);
      if (r.id) { waiting.push(call); open.set(name, waiting); }
    }
    return out;
  }
  const refOf = (project, id) => {
    for (const d of project?.documents || []) { const hit = d.items?.find(i => i.id === id); if (hit) return hit.ref || hit.net || hit.name || hit.text; }
    return id;
  };
  const DEEDS = {
    query: ["searched the design", "Searching the design"], list_findings: ["read the open problems", "Reading the open problems"],
    run_drc: ["checked the design rules", "Checking the design rules"], run_erc: ["checked the electrical rules", "Checking the electrical rules"],
    si_analysis: ["analysed signal integrity", "Analysing signal integrity"], pdn_analyze: ["analysed the power network", "Analysing the power network"],
    thermal_analyze: ["estimated temperatures", "Estimating temperatures"], stress_check: ["checked component stress", "Checking component stress"],
    spice_sim: ["ran a simulation", "Running a simulation"], get_context: ["read the open document", "Reading the open document"],
    get_selection: ["read the selection", "Reading the selection"], evaluate_calculation: ["read the selected calculations", "Reading the calculations"],
    compare_revisions: ["compared revisions", "Comparing revisions"], list_library: ["searched the library", "Searching the library"],
    project_history: ["read the project history", "Reading the project history"], render_artifact: ["drew a figure", "Drawing a figure"]
  };
  const isLook = c => c.name === "inspect_component" || c.name === "inspect_net";
  const isDraft = c => c.name === "propose_edit";
  const isSheet = c => c.name.startsWith("datasheet_");
  const lookedAt = (c, project) => isLook(c) ? c.args.net || refOf(project, c.args.component_id || c.args.item_id || c.args.id) : null;
  const other = c => (DEEDS[c.name] || (isSheet(c) ? ["read the datasheet", "Reading the datasheet"] : ["used " + c.name.replaceAll("_", " "), "Using " + c.name.replaceAll("_", " ")]));
  /** The finished calls as one sentence: "Looked at C1 and VDD, drafted 5 changes". names: what was read, where the calls do not say. */
  function sentence(all, {project, names = []} = {}) {
    const looks = all.filter(isLook), drafts = all.filter(c => isDraft(c) && c.state !== "failed"), parts = [];
    if (looks.length) {
      const known = looks.map(c => lookedAt(c, project)).filter(Boolean);
      parts.push("looked at " + (listed(known.length ? known : names) || plural(looks.length, "part")));
    }
    for (const text of new Set(all.filter(c => !isLook(c) && !isDraft(c)).map(c => other(c)[0]))) parts.push(text);
    if (drafts.length) parts.push("drafted " + plural(drafts.length, "change"));
    const said = looks.length ? parts.filter(p => p !== "searched the design") : parts;
    return capital(said.slice(0, 3).join(", "));
  }
  /** The call that runs now, as a line of progress, or nothing while none does. */
  function running(reads, project) {
    const now = calls(reads).findLast(c => c.state === "running");
    if (!now) return "";
    if (isLook(now)) return "Looking at " + (lookedAt(now, project) || "a part") + "…";
    return (isDraft(now) ? "Drafting a change" : other(now)[1]) + "…";
  }
  /** What a question gave the agent, and the mode it was asked in. */
  const shared = turn => K.el("p", "ui-activity-note", "Shared with " + agentName(turn.providerLabel) + ": " + turn.context);
  /** The finished calls, folded: the sentence, and under it each step with what it returned and what was shared. Calls
   *  that drafted the same change of several objects are one step. With no calls it is the line of what was shared. */
  function activity(turn, {project, names: read} = {}) {
    const all = calls(turn.reads);
    if (!all.some(c => c.state !== "running")) return turn.context ? shared(turn) : null;
    let seen = -1;
    const items = [], drafts = new Map(), detailOf = c => {
      const data = parse(c.result);
      return (data && typeof data === "object" ? JSON.stringify(data, null, 2) : c.result) || (c.fields?.length ? "Fields: " + c.fields.join(", ") : "");
    };
    for (const c of all) {
      const at = isLook(c) ? lookedAt(c, project) || read?.[++seen] : null, detail = detailOf(c);
      const result = c.state === "failed" ? "Refused" : c.rows != null ? plural(c.rows, "row") : "";
      if (!isDraft(c)) { items.push({title: isLook(c) ? "Looked at " + (at || "a part") : capital(other(c)[0]), state: c.state, result, ...(detail ? {detail} : {})}); continue; }
      const {item, doc} = itemOf(project, c.args.component_id || c.args.item_id, c.args.document_id), field = String(c.args.field || "value");
      const said = clause({name: opName(item, {}), ref: item?.ref, field, to: worth(c.args.value, field)}), key = said.key + c.state, had = drafts.get(key + (item?.ref ? doc?.id : ""));
      if (had) { had.n++; had.detail = [had.detail, detail].filter(Boolean).join("\n"); had.step.title = "Drafted " + said.text(had.n); if (had.detail) had.step.detail = had.detail; continue; }
      const step = {title: "Drafted " + said.text(1), state: c.state, result, ...(detail ? {detail} : {})};
      items.push(step);
      drafts.set(key + (item?.ref ? doc?.id : ""), {n: 1, step, detail, key, doc: item?.ref && doc?.name});
    }
    // The same change of a part in two documents: each says where.
    const twice = [...drafts.values()];
    for (const d of twice) if (d.doc && twice.some(o => o !== d && o.key === d.key)) d.step.title += ", " + d.doc;
    return fold(sentence(all.filter(c => c.state !== "running"), {project, names: read}), K.steps(items),
      shared(turn));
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
  const FIELD = {x: "position X", y: "position Y", angle: "rotation", w: "width", h: "height"};
  const itemOf = (project, id, docId) => {
    for (const doc of project?.documents || []) if (!docId || doc.id === docId) { const item = doc.items?.find(i => i.id === id || i.ref === id); if (item) return {item, doc}; }
    return {item: null, doc: null};
  };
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
  function figures(op) {
    const d = U.opDiff(op), field = op.path?.at(-1);
    let before = d.querySelector("del")?.textContent || "", after = d.querySelector("ins")?.textContent || "";
    const a = MEASURE.exec(before), b = MEASURE.exec(after);
    if (b && isLength(field)) {
      const n = Math.max(places(b[1]), a ? places(a[1]) : 0, b[2] === "mm" ? 2 : 0);
      after = padded(after, n);
      if (a) before = padded(before, n);
    }
    const shared = a && b && a[2] === b[2];
    return {before, after, from: shared ? before.slice(0, before.lastIndexOf(" ")) : before};
  }
  const worth = (value, field) => figures({path: [field], after: value}).after || String(value ?? "");
  /** What happens to an object, as a clause. key joins equal ones; text(n) says it for n of them. */
  function clause({verb = "", name, ref, field, to}) {
    const caption = FIELD[field] || field, tail = verb ? "" : /^position/.test(caption) ? " moved" : (caption === "value" || caption === "width" ? "" : " " + caption) + " to " + String(to).replace(/ (?=\S+$)/, "\u00a0");
    return {key: verb + name + tail, text: n => verb + (ref || n === 1 ? name : n + " " + name + "s") + tail};
  }
  const cut = say => say.length > 3 ? [...say.slice(0, 2), plural(say.length - 2, "more change")] : say;
  const KIND = {netlabel: "label", polygon: "pour", item: "object", library: "library part", document: "setting", project: "setting"};
  /** A step of several operations as one row: how many objects of which kind, and what happened to them. */
  function stepRow(step, index, of) {
    const left = of.filter(({op}) => op.op !== "remove"), gone = of.length - left.length, kinds = new Map(), one = of.length === 1 && of[0];
    const did = new Set(of.map(({op}) => op.op !== "set" ? op.op : /^(x|y|angle|points)$/.test(op.path[0]) ? "move" : "set"));
    for (const {op, item} of gone < of.length ? left : of) { const kind = KIND[item?.kind ?? op.target] ?? item.kind; kinds.set(kind, (kinds.get(kind) || new Set()).add(op.id ?? op.value?.id)); }
    const length = of.reduce((sum, {op, item}) => sum + (op.op === "add" && item.kind === "track" ? lengthOf(item.points) : 0), 0), layers = listed(of.map(({item}) => LAYER(item?.layer)));
    const counts = [...kinds].map(([kind, ids]) => plural(ids.size, kind)), alone = kinds.size === 1 && [...kinds.values()][0].size === 1 && of[0].item?.ref; // the title names the part
    const detail = [...(alone ? [of[0].item.value] : counts), length && Math.round(length * 10) / 10 + " mm long", left.length && gone && gone + " removed"].filter(Boolean).join(", ");
    const value = one && one.op.op === "set" && typeof (one.op.after ?? "") !== "object", ids = of.filter(({op}) => op.target === "item").map(({op}) => op.id ?? op.value.id);
    return {index, ops: step.ops, needs: step.needs, op: value ? one.op : null, said: value ? one.said : null, name: step.title, detail: value ? one.detail : detail, full: [step.title, detail, layers].filter(Boolean).join(", "),
      did: did.size > 1 ? "Changed" : {add: "Added", remove: "Removed", move: "Moved", set: "Changed"}[[...did][0]], target: ids.length ? {documentId: of.find(({op}) => op.target === "item").op.document, ids} : null,
      place: listed(of.map(({doc}) => doc?.name))};
  }
  /** What a proposal does: title ("C1 to 100 nF, 3 VDD tracks to 0.60 mm"), its rows (WaffleAgentSteps.rows) grouped by document,
   *  how many there are and how many of them are `chosen` (every one without it), and the words that stand beside each object
   *  on the canvas. The title tells the chosen ones, and says where they are when they leave out a document. */
  function describe(proposal, project, chosen = null) {
    const groups = new Map(), clauses = new Map(), tags = [], places = new Set(), each = [], items = Steps.itemsOf(proposal.ops || [], project), all = Steps.rows(proposal), taken = chosen ? all.filter(row => Steps.isOn(row, chosen)) : all;
    const put = (key, name, row) => { if (!groups.has(key)) groups.set(key, {name, rows: []}); groups.get(key).rows.push(row); };
    (proposal.ops || []).forEach((op, index) => {
      const doc = project?.documents?.find(d => d.id === (op.document ?? op.id));
      const item = op.op === "add" ? op.value : items.get(op.id) || op.before;
      const field = String(op.path?.[0] || ""), caption = FIELD[field] || field, said = figures(op), name = opName(item, op);
      const track = item?.kind === "track" && item.points, length = track ? Math.round(lengthOf(item.points) * 10) / 10 + " mm long" : "";
      const row = {index, ops: [index], needs: [], op, name, said, target: op.target === "item" && op.op !== "add" ? {documentId: op.document, id: op.id} : null,
        detail: track ? [capital(LAYER(item.layer)), length].filter(Boolean).join(", ") : capital(caption), full: [name, capital(caption), track && LAYER(item.layer), length].filter(Boolean).join(", ")};
      each.push({...row, item, doc});
      if (!proposal.steps) put(op.document, doc?.name || "", row);
      if (op.op === "set" && !/^position/.test(caption) && !(proposal.steps && typeof op.after === "object")) tags[index] = (said.from ? said.from + " → " : "") + said.after;
      if (chosen && !chosen.has(index)) return;
      places.add(op.document);
      const c = clause({verb: op.op === "add" ? "add " : op.op === "remove" ? "remove " : "", name, ref: item?.ref, field, to: said.after});
      const seen = clauses.get(c.key) || {...c, ids: new Set()};
      seen.ids.add(item?.ref ? name : op.id ?? index);
      clauses.set(c.key, seen);
    });
    proposal.steps?.forEach((step, i) => { const row = stepRow(step, i, step.ops.map(n => each[n])); put(row.place, row.place, row); });
    const say = proposal.steps ? taken.map(step => step.title) : [...clauses.values()].map(c => c.text(c.ids.size)), shown = cut(say);
    const where = !proposal.steps && say.length && places.size < groups.size ? " in " + listed([...places].map(id => groups.get(id).name)) : "";
    return {title: capital(shown.join(", ") + where) || (chosen ? "No change chosen" : "Suggested change"), count: all.length, chosen: taken.length, groups: [...groups.values()], tags};
  }
  // The end of a row: the two values, or what stays when the change is left out and why it is.
  function valueCell(row, on, unfit, missing) {
    if (!on) return K.el("span", "agent-change-out", unfit ? unfit.short : missing ? "Needs " + missing.title : row.op?.op === "set" ? "Stays " + (row.said.before || "as it is") : "Left out");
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
        const row = pending && !whole ? K.checkbox(r.name, {checked: isOn(), disabled: !!unfit, onChange: on => {
          Steps.tick(proposal, turn.enabledOps, r.index, on);
          for (const other of shown) other();
          mark(true);
          onChange(isOn() ? r.ops : null);
        }}) : K.el("div", null, null);
        // A chosen row is seen among the others on the canvas; of one that is left out, the objects as they are.
        const mark = on => { act.focus(turn, on && isOn() ? r.ops : null); if (proposal.steps) act.point(on && !isOn() ? r.target : null); };
        let cell, was;
        const show = () => {
          const on = isOn(), needed = missing(), now = on + " " + needed, box = row.querySelector("input");
          if (box) box.checked = on;
          if (now === was) return;
          const next = valueCell(r, on, unfit, all[needed]);
          cell?.replaceWith(next); cell = next; was = now;
        };
        show(); shown.push(show);
        if (!row.firstChild) row.append(K.el("span", null, r.name));
        row.classList.add("agent-change-row");
        row.title = [r.full, unfit?.text.replace(/\.$/, "") || r.needs.length && "Needs " + listed(r.needs.map(i => all[i].title))].filter(Boolean).join(". ");
        row.append(K.el("span", "ui-row-detail", r.detail), cell);
        if (pending) for (const [event, on] of [["pointerenter", true], ["pointerleave", false], ["focusin", true], ["focusout", false]]) row.addEventListener(event, () => mark(on));
        else pointing(row, r.target, act.point);
        box.append(row);
      }
    }
    if (pending && whole && all.length > 1) box.append(K.el("p", "agent-change-doc", "These changes apply together."));
    return box;
  }
  /** What the answer suggests, told by what it does. Pending, it can be narrowed, reviewed and applied here; applied, it
   *  folds into its receipt. act: apply, review, preview, focus(turn, operation numbers), ticked(turn, operation numbers, describe()),
   *  point, again and undone. */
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
      else if (turn.proposal === "applied") U.receipt(slot, {...(proposal.steps ? {count: about.chosen, rest: left.length ? "Left out: " + listed(left) + "." : ""} : {count: turn.applied}), revision: turn.appliedRevision}, () => act.undone(turn));
      else slot.append(K.notice({text: "Undone."}));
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
      apply.disabled = !on || !!turn.applying;
      review.disabled = !on;
    };
    const ticked = ops => {
      const now = describe(proposal, project, turn.enabledOps);
      turn.refused = null;
      refusal?.remove();
      sync(now);
      act.ticked(turn, ops, now);
    };
    const preview = K.button(turn.ghostHidden || act.covered() ? "Show on canvas" : "Hide preview", {variant: "quiet", size: "sm", run: () => act.preview(turn)});
    preview.classList.add("agent-change-preview");
    state.append(count, preview);
    foot.append(review, apply);
    block.append(...[state, changeRows(turn, about, {pending, act, onChange: ticked}), refusal, foot].filter(Boolean));
    sync(about);
    return block;
  }

  // ------------------------------------------------------------------ a question that got no answer
  const agentName = label => String(label || "The agent").replace(/ \(Local\)$/, "");
  const FAILURES = {
    permission_denied: {title: "This project or tool is not allowed.", text: "Check Access.", tone: "danger", action: "access"},
    stale_source: {title: "The selection, project or permission changed while asking.", text: "Nothing from this request was kept.", tone: "warning", action: "retry"},
    cancelled: {title: "Stopped.", text: "The provider's answer, if it arrives, is discarded.", tone: undefined, action: "retry"},
    credential_missing: {title: "No key is saved for this provider.", text: "Add one in Access.", tone: "danger", action: null},
    credential_unavailable: {title: "The system keychain is unavailable.", text: "Add the key again or check the keychain.", tone: "danger", action: null},
    invalid_provider_result: {title: "The provider's reply could not be used.", text: "", tone: "danger", action: null},
    invalid_arguments: {title: "The question could not be sent.", text: "", tone: "danger", action: null},
    unsupported_command: {title: "This provider is unavailable here.", text: "", tone: "danger", action: null},
    auth_required: {title: agent => agent + " is signed out.", text: "Sign in from your terminal, then ask again.", tone: "warning", action: "retry"},
    rate_limited: {title: "Rate limit reached.", text: "Wait a moment and try again.", tone: "warning", action: "retry"},
    timeout: {title: "Timed out.", text: "The agent reached its time limit and was stopped.", tone: "danger", action: "retry"},
    binary_drift: {title: agent => agent + " has changed on disk.", text: "Connect it again in Access before you use it.", tone: "warning", action: "access"},
    provider_failed: {title: agent => agent + " did not answer.", text: "", tone: "danger", action: "retry"}
  };
  function failure(turn, {again, access, copy}) {
    const info = FAILURES[turn.code] ?? FAILURES.provider_failed, actions = [];
    if (turn.code === "auth_required" && turn.loginCmd) actions.push(K.button("Copy sign-in command", {size: "sm", run: () => copy(turn.loginCmd)}));
    if (info.action === "retry") actions.push(K.button("Ask again", {size: "sm", variant: actions.length ? "quiet" : "secondary", run: () => again(turn)}));
    else if (info.action === "access") actions.push(K.button("Access", {size: "sm", run: access}));
    const text = K.el("span", null, info.text), detail = turn.errorDetail && turn.errorDetail !== info.text ? K.el("span", "ui-notice-code", turn.errorDetail) : null;
    if (detail) text.append(detail);
    return K.notice({tone: info.tone, title: typeof info.title === "function" ? info.title(agentName(turn.providerLabel)) : info.title, text, actions});
  }

  // ------------------------------------------------------------------ the first page
  const SUPPLY = /^(\+?\d+V\d*|V(CC|DD|BUS|BAT|SYS)\w*)$/i;
  /** The open problems of the project, counted as the status bar counts them. */
  const problemCount = h => { const r = G.WaffleChecks?.problemReport?.(h?.project?.()); return r ? r.total - r.assemblyHints : 0; };
  function facts(h) {
    const items = h?.doc?.()?.items || [], parts = items.filter(i => i.kind === "part").length, problems = problemCount(h);
    const nets = new Set(items.flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(n => typeof n === "string" && n));
    return [parts && plural(parts, "part"), nets.size && plural(nets.size, "net"), problems && plural(problems, "open problem")].filter(Boolean).join(", ");
  }
  /** Up to four first questions from the open design: its selection, its problems, its main part and its supply. */
  function starters(h) {
    const doc = h?.doc?.(), items = doc?.items || [], parts = items.filter(i => i.kind === "part" && i.ref), chosen = new Set(h?.selection?.() || []);
    const picked = parts.filter(p => chosen.has(p.id)), problems = problemCount(h), board = doc?.kind === "pcb", chip = parts.find(p => /^U\d/.test(p.ref)), out = [];
    const net = [...new Set(items.map(i => i.net).filter(n => n && SUPPLY.test(n)))][0];
    if (picked.length === 1) out.push({icon: "chip", text: "What does " + picked[0].ref + " do in this circuit?"});
    else if (picked.length) out.push({icon: "select", text: "How do " + listed(picked.map(p => p.ref)) + " work together?"});
    if (problems) out.push({icon: "checklist", text: problems === 1 ? "Explain the open problem and how to fix it" : "Which of the " + problems + " open problems should I fix first?"});
    if (chip) out.push({icon: "chip", text: "Is " + chip.ref + " decoupled well?"});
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
    const modeBtn = K.iconButton("left", "Agent workspace", {size: "sm", pressed: false, doc: d, run: onMode});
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
  const GROUP = {part: "Parts", net: "Nets", sheet: "Sheets", datasheet: "Datasheets", finding: "Open problems", query: "Design queries"};
  const ICON = {part: "chip", net: "netlabel", sheet: "schematic", datasheet: "book", finding: "checklist", query: "search"};
  // A problem reads as its sentence, with the word of its severity; several of one kind are one entry.
  function problem(item) {
    const f = item.finding || {}, same = v => (v.key || v.id || v.check) === f.key;
    const text = f.text || (G.WaffleChecks?.violations?.({docs: [f.documentId]}) || []).find(same)?.text, grade = G.WaffleFindings.SEVERITY[f.severity];
    return {name: text || item.label, mark: grade && G.WaffleMessages.mark(f.severity), detail: [grade?.word, item.more ? "and " + item.more + " more" : ""].filter(Boolean).join(" ")};
  }
  function mentionRows(menu, items, active, {doc, onPick}) {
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
      nodes.push(opt);
    });
    menu.replaceChildren(...nodes);
    menu.querySelector("[aria-selected=true]")?.scrollIntoView({block: "nearest"});
  }

  return Object.freeze({question, answer, sourcesOf, sourceLine, calls, running, activity, describe, change, failure, agentName, header, composer, facts, starters, problemCount, page, reconcile, mentionRows, listed, plural});
})();
