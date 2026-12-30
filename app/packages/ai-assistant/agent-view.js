"use strict";
// How the Agent view reads (WaffleAgentView): answers set as text, tool calls told as one sentence, a suggested change
// told by what it does, and the pieces of the page and the composer. Presentation only: it holds no state of the
// session, asks nothing and changes nothing; ai-ui.js owns all of that and passes callbacks in.
globalThis.WaffleAgentView = (() => {
  const G = globalThis, K = G.WaffleUIKit, U = G.WaffleIntelUI;
  const plural = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const capital = s => s ? s[0].toUpperCase() + s.slice(1) : s;
  function listed(words, max = 4) {
    const all = [...new Set(words.filter(Boolean))], shown = all.length > max ? all.slice(0, max - 1) : all;
    if (all.length > shown.length) shown.push((all.length - shown.length) + " more");
    return shown.length < 2 ? shown.join("") : shown.slice(0, -1).join(", ") + " and " + shown.at(-1);
  }

  // ------------------------------------------------------------------ an answer as text
  // The Markdown that agents write (paragraphs, lists, headings, bold, code, tables), built as nodes and never as HTML.
  // Links and images stay text. A value and its unit never part at a line's end.
  const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\*[^*\s](?:[^*\n]*[^*\s])?\*)|(\[t\d+\.\d+\])|(\d+(?:[.,]\d+)?\s(?:[kMG]?Hz|[µum]?m|mil|[munpµ]?F|[mkM]?Ω|[munµ]?H|[mkµ]?V|[mµnu]?A|[mk]?W|dB|°C|[mnpµ]?s|%)(?![\w]))/;
  function inline(parent, text, cite) {
    let rest = String(text);
    while (rest) {
      const m = INLINE.exec(rest);
      if (!m) { parent.append(rest); return; }
      let before = rest.slice(0, m.index);
      const [all, code, bold, em, ticket, value] = m;
      rest = rest.slice(m.index + all.length);
      const mark = ticket && cite?.(ticket.slice(1, -1));
      if (ticket) before = before.replace(/\s+$/, "") + (mark ? "\u2060" : ""); // a source mark stays with its word
      if (before) parent.append(before);
      if (code) parent.append(K.el("code", "ui-code", code.slice(1, -1)));
      else if (bold) { const b = K.el("strong"); inline(b, bold.slice(2, -2), cite); parent.append(b); }
      else if (em) { const i = K.el("em"); inline(i, em.slice(1, -1), cite); parent.append(i); }
      else if (value) parent.append(K.el("span", "ui-value", value));
      else if (mark) parent.append(mark);
    }
  }
  const BULLET = /^\s*[-*•]\s+(.*)$/, NUMBER = /^\s*\d+[.)]\s+(.*)$/, HEADING = /^#{1,6}\s+(.*)$/, FENCE = /^\s*```/;
  const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
  function table(rows, cite) {
    const t = K.el("table"), head = K.el("tr"), body = K.el("tbody"), thead = K.el("thead");
    for (const c of rows[0]) { const th = K.el("th"); th.scope = "col"; inline(th, c, cite); head.append(th); }
    thead.append(head);
    for (const row of rows.slice(1)) {
      const tr = K.el("tr");
      for (const c of row) { const td = K.el("td"); inline(td, c, cite); tr.append(td); }
      body.append(tr);
    }
    t.append(thead, body);
    return t;
  }
  /** The nodes of an answer. cite(ticket) gives the mark of a source, or nothing. live: the text is still arriving. */
  function prose(text, {cite, live} = {}) {
    let source = String(text || "");
    if (live && (source.match(/\*\*/g) || []).length % 2) source = source.replace(/\*\*(?!.*\*\*)/s, "");
    const out = [], lines = source.split("\n");
    let para = [], list = null;
    const flush = () => {
      if (para.length) { const p = K.el("p"); inline(p, para.join(" "), cite); out.push(p); }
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
        out.push(table(rows, cite));
        continue;
      }
      const heading = HEADING.exec(line), item = BULLET.exec(line) || NUMBER.exec(line);
      if (!line.trim()) flush();
      else if (heading) { flush(); const h = K.el("h4"); inline(h, heading[1], cite); out.push(h); }
      else if (item) {
        const tag = BULLET.test(line) ? "ul" : "ol";
        if (!list || list.localName !== tag) { flush(); list = K.el(tag); out.push(list); }
        const li = K.el("li"); inline(li, item[1], cite); list.append(li);
      } else if (list && /^\s+\S/.test(line)) { list.lastElementChild.append(" "); inline(list.lastElementChild, line.trim(), cite); }
      else { if (list) list = null; para.push(line.trim()); }
    }
    flush();
    return out;
  }

  // ------------------------------------------------------------------ what the agent looked at
  const parse = s => { try { return JSON.parse(s); } catch { return null; } }; // silent: probe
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
  /** The finished calls, folded: the sentence, and under it each call with what it returned and what was shared. */
  function activity(turn, {project, names} = {}) {
    const all = calls(turn.reads);
    if (!all.length) return null;
    let seen = -1;
    const items = all.map(c => {
      const at = isLook(c) ? lookedAt(c, project) || names?.[++seen] : null;
      const title = isLook(c) ? "Looked at " + (at || "a part")
        : isDraft(c) ? "Drafted " + (refOf(project, c.args.component_id || c.args.item_id) || "an object") + ", " + (c.args.field || "value") + " " + (c.args.value ?? "")
        : capital(other(c)[0]);
      const result = c.state === "failed" ? "Refused" : c.rows != null ? plural(c.rows, "row") : "";
      const data = parse(c.result), detail = (data && typeof data === "object" ? JSON.stringify(data, null, 2) : c.result) || (c.fields?.length ? "Fields: " + c.fields.join(", ") : "");
      return {title, state: c.state, result, ...(detail ? {detail} : {})};
    });
    return fold(sentence(all.filter(c => c.state !== "running"), {project, names}), K.steps(items),
      K.el("p", "ui-activity-note", "Shared with " + turn.providerLabel + ": " + turn.context));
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
  const words = op => { const d = U.opDiff(op); return {before: d.querySelector("del")?.textContent || "", after: d.querySelector("ins")?.textContent || ""}; };
  /** The two values of a change, plainly. A unit that both share is said once. */
  function values(op) {
    if (op.op === "add") return K.badge("Added", "success");
    if (op.op === "remove") return K.badge("Removed", "danger");
    const d = U.opDiff(op), before = d.querySelector("del"), after = d.querySelector("ins"), unit = / \S+$/.exec(after?.textContent || "")?.[0];
    if (before && unit && before.textContent.endsWith(unit)) before.textContent = before.textContent.slice(0, -unit.length);
    d.dataset.plain = "";
    return d;
  }
  const FIELD = {x: "position", y: "position", angle: "rotation", w: "width", h: "height"};
  function opName(item, op) {
    if (item?.ref) return item.ref;
    const kind = item?.kind || op.value?.kind || "object";
    return (item?.net ? item.net + " " : "") + kind;
  }
  /** What a proposal does: title ("C1 to 100 nF, 3 VDD tracks to 0.6 mm") and its rows, grouped by document. */
  function describe(proposal, project) {
    const groups = new Map(), clauses = new Map();
    (proposal.ops || []).forEach((op, index) => {
      const doc = project?.documents?.find(d => d.id === op.document);
      const item = op.op === "add" ? op.value : doc?.items?.find(i => i.id === op.id) || op.before;
      const field = String(op.path?.[0] || ""), caption = FIELD[field] || field, said = words(op), name = opName(item, op);
      const place = item?.kind === "track" && item.points ? LAYER(item.layer) + ", " + Math.round(lengthOf(item.points) * 10) / 10 + " mm long" : "";
      const row = {index, op, name, detail: [capital(caption), place].filter(Boolean).join(", ")};
      if (!groups.has(op.document)) groups.set(op.document, {name: doc?.name || "", rows: []});
      groups.get(op.document).rows.push(row);
      const verb = op.op === "add" ? "add " : op.op === "remove" ? "remove " : "";
      const to = verb ? "" : caption === "position" ? " moved" : (caption === "value" || caption === "width" ? "" : " " + caption) + " to " + said.after;
      const key = verb + name + to, seen = clauses.get(key) || {verb, name, to, ids: new Set(), ref: !!item?.ref};
      seen.ids.add(seen.ref ? name : op.id ?? index);
      clauses.set(key, seen);
    });
    const say = [...clauses.values()].map(c => c.verb + (c.ref || c.ids.size === 1 ? c.name : c.ids.size + " " + c.name + "s") + c.to);
    const shown = say.length > 3 ? [...say.slice(0, 2), (say.length - 2) + " more changes"] : say;
    return {title: capital(shown.join(", ")) || "Suggested change", count: proposal.ops?.length || 0, groups: [...groups.values()]};
  }

  // ------------------------------------------------------------------ the first page
  function facts(doc, problems) {
    const parts = (doc?.items || []).filter(i => i.kind === "part").length;
    const nets = new Set((doc?.items || []).flatMap(i => [i.net, ...Object.values(i.pinNets || {})]).filter(n => typeof n === "string" && n));
    return [parts && plural(parts, "part"), nets.size && plural(nets.size, "net"), problems && plural(problems, "open problem")].filter(Boolean).join(", ");
  }
  /** Three or four first questions that fit the open document, its selection and its problems. */
  function starters({doc, selection = [], problems = 0}) {
    const out = [], picked = selection.map(id => doc?.items?.find(i => i.id === id)?.ref).filter(Boolean);
    const board = doc?.kind === "pcb";
    if (picked.length === 1) out.push("What does " + picked[0] + " do in this circuit?");
    else if (picked.length) out.push("How do " + listed(picked, 4) + " work together?");
    out.push(board ? "Walk me through this board" : "Walk me through this schematic");
    if (problems) out.push(problems === 1 ? "Explain the open problem and how to fix it" : "Explain the " + problems + " open problems and how to fix them");
    out.push(board ? "Is every supply pin decoupled well?" : "Which parts have no footprint?");
    if (board) out.push("What should I check before I order it?");
    else out.push("Suggest a net name for every unnamed net");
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
        const li = K.el("li"), b = /** @type {HTMLButtonElement} */ (K.el("button", "ui-prompt", q));
        b.type = "button";
        b.addEventListener("click", () => onPrompt(q));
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
    return {head, sub, subTitle, threadName, modeBtn};
  }
  /** The composer: what is attached, the question, and in its foot what belongs to it. Ask and Stop share one place. */
  function composer(d, {onAsk, onStop, onSnip, attach, trust, providers}) {
    const composerWrap = K.el("div", "agent-composer-wrap", null, d), box = K.el("div", "ui-composer", null, d);
    const chipsBar = K.el("div", "ui-chips agent-chips", null, d);
    chipsBar.setAttribute("role", "group");
    chipsBar.setAttribute("aria-label", "Attached context");
    const input = /** @type {HTMLTextAreaElement} */ (K.el("textarea", "ui-field intel-composer-input", null, d));
    input.rows = 2;
    input.maxLength = 2000;
    for (const [name, value] of [["label", "Question"], ["autocomplete", "list"], ["controls", "agent-mention-list"], ["expanded", "false"]]) input.setAttribute("aria-" + name, value);
    const attachBtn = menu(K.iconButton("plus", "Add context", {size: "sm", doc: d}), attach, {above: true});
    const snipBtn = K.iconButton("snip", "Snip a region of the canvas", {size: "sm", pressed: false, doc: d, run: onSnip});
    const pick = (label, entries) => {
      const b = K.button("", {variant: "quiet", size: "sm", doc: d}), name = K.el("span", "agent-pick-name", "", d);
      b.classList.add("agent-pick");
      b.append(name, K.icon("chevron", d));
      return {b: menu(b, entries, {above: true, heading: label}), set: (text, dot) => {
        name.replaceChildren(...(dot ? [K.dot(dot, {doc: d})] : []), text);
        b.setAttribute("aria-label", label + ": " + text);
        b.title = label;
      }};
    };
    const trustPick = pick("Trust mode", trust), providerPick = pick("Agent", providers);
    const askButton = K.button("Ask", {variant: "primary", size: "sm", doc: d, run: onAsk});
    const stopButton = K.button("Stop", {size: "sm", doc: d, run: onStop});
    stopButton.prepend(K.icon("stop", d));
    stopButton.hidden = true;
    const foot = K.el("div", "ui-composer-foot", null, d), end = K.el("div", "ui-composer-end", null, d), context = K.el("p", "ui-composer-note", null, d);
    end.append(providerPick.b, askButton, stopButton);
    foot.append(attachBtn, snipBtn, trustPick.b, end);
    box.append(chipsBar, input, foot);
    const notice = K.el("div", "ui-composer-notice", null, d);
    composerWrap.append(notice, box, context);
    return {composerWrap, composer: box, chipsBar, input, snipBtn, trustPick, providerPick, askButton, stopButton, context, notice};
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
  const ICON = {part: "chip", net: "netlabel", sheet: "schematic", datasheet: "book", finding: "bolt", query: "search"};
  // A check without a name of its own is known by its id: layout.hint.acuteAngle is an acute angle.
  const readable = name => /^\w+(\.\w+)+$/.test(name) ? capital(name.split(".").at(-1).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()) : name;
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
      const name = item.kind === "query" ? item.token : item.label || item.token.replace(/^@(finding:|datasheet:)?/, "");
      opt.append(K.icon(item.icon || ICON[item.kind] || "locate", doc), K.el("span", "ui-row-title", item.kind === "finding" ? readable(name) : name, doc));
      if (item.detail) opt.append(K.el("span", "ui-row-detail", capital(item.detail.replace(/^Net · /, "")), doc));
      opt.addEventListener("mousedown", e => { e.preventDefault(); onPick(item); });
      nodes.push(opt);
    });
    menu.replaceChildren(...nodes);
    menu.querySelector("[aria-selected=true]")?.scrollIntoView({block: "nearest"});
  }

  return Object.freeze({prose, calls, sentence, running, activity, fold, describe, values, header, composer, facts, starters, page, reconcile, mentionRows, listed, plural});
})();
