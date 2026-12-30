"use strict";
if (!globalThis.WaffleFindings && typeof require === "function") require("../../kernel/findings/findings.js");
// An Altium-style Messages panel. Features feed it groups of messages:
//   WaffleMessages.show(ctx, {title, group, messages:[{class, source, text, document, documentId, objectId, point, time, activate}]})
// Showing a group replaces that group's earlier messages and keeps the others.
// The panel is a docked region, not a <dialog>, so editor shortcuts keep working.
//
// Two views (docs/design/unified-rules-and-checks.md §2.7):
//   Problems  the live state of every check for the whole project, from the check store (checks.js):
//             DRC, ERC, DFM and Design Insights in one list, with chips for domain (Schematic,
//             Layout), Fab sign-off (checks against the fab's limits), Waived, and the stale
//             "Waivers to review". A single click on a row goes to it (both editors).
//   Log       one-shot outputs: import notes, ECO reports, output jobs, imported-rules prompts.
// Showing one of the check groups (DRC, Compiler, DFM, Insights) opens Problems, filtered to its
// domain, so Compile (C C) and Design Rule Check (T D R) are filtered views of Check Design. The
// groups' rows stay readable through messages() for scripts and tests.
globalThis.WaffleMessages = (() => {
  const WaffleI18n = globalThis.WaffleI18n || {define: m => (k, a) => m[k].replace(/\{(\w+)\}/g, (s, n) => a?.[n] ?? s)};
  const t = WaffleI18n.define({
    "messages.net_pair": "{a} ↔ {b}",
    "messages.net_pair.show": "Show all ({count})",
    "messages.net_pair.hide": "Collapse",
    "messages.net_pair.show_label": "Show all {count} findings for {pair}",
    "messages.net_pair.hide_label": "Collapse findings for {pair}"
  });
  // A message's class: a finding's severity (WaffleFindings.SEVERITY has its word, tone and symbol), or a note of the log.
  const {fatal, error, warning, hint} = globalThis.WaffleFindings.SEVERITY;
  const CLASS = {Fatal:fatal, Error:error, Warning:warning, Hint:hint, Info:{word:"Info", many:"info", tone:"info", symbol:"info"}};
  const CLASSES = Object.keys(CLASS), LABEL = Object.fromEntries(CLASSES.map(c => [c, CLASS[c].word]));
  // Exports (CSV, HTML, the printed report) are data that other tools read: their class words stay as they were written.
  const EXPORT_LABEL = {...LABEL, Fatal:"Fatal Error", Hint:"Info"};
  const COLUMNS = [["class", "Class"], ["document", "Document"], ["source", "Source"], ["text", "Message"], ["time", "Time"], ["no", "No."]];
  const ROW_LIMIT = 5000;
  let store = [], panel = null, ui = null;
  const state = {ctx:null, title:"", rerun:null, options:null, classes:new Set(CLASSES), query:"", sort:{key:"no", dir:1}, selected:null,
    view:"log", domain:null, fab:false, waived:false, expandedPairs:new Set(), selectedPair:null, failedCheck:null};
  // The check groups Problems replaces, and the domain each one filters Problems to.
  const PROBLEM_GROUPS = {DRC:"layout", Compiler:"schematic", DFM:"layout", Insights:null};
  const K = () => globalThis.WaffleChecks;
  const isProblemGroup = g => Object.hasOwn(PROBLEM_GROUPS, g) && !!K();

  // ---- Data -----------------------------------------------------------------
  const pad = n => String(n).padStart(2, "0");
  const timeText = t => t ? pad(t.getHours()) + ":" + pad(t.getMinutes()) + ":" + pad(t.getSeconds()) : "";
  const dateText = t => t ? t.getFullYear() + "-" + pad(t.getMonth() + 1) + "-" + pad(t.getDate()) : "";
  function normalize(m, group, time) {
    const cls = CLASSES.includes(m?.class) ? m.class : /fatal/i.test(m?.class || "") ? "Fatal" : "Info";
    const t = m?.time instanceof Date ? m.time : m?.time != null ? new Date(m.time) : time;
    return {...m, class:cls, source:String(m?.source ?? group ?? ""), text:String(m?.text ?? ""), document:String(m?.document ?? ""),
      time:Number.isNaN(t?.getTime?.()) ? time : t, group};
  }
  function renumber() {store.forEach((m, n) => {m.no = n + 1;});}
  function set(group, list, time = new Date(), reuseKeys = false) {
    const prior = reuseKeys ? new Map() : null;
    if (prior) for (const m of store) {
      if (m.group !== group || !messageKeys.has(m)) continue;
      const signature = messageSignature(m);
      let q = prior.get(signature);
      if (!q) prior.set(signature, q = {ids: [], at: 0});
      q.ids.push(messageKeys.get(m));
    }
    const entries = (list || []).map(m => normalize(m, group, time));
    if (prior?.size) for (const m of entries) {
      const q = prior.get(messageSignature(m));
      if (q && q.at < q.ids.length) messageKeys.set(m, q.ids[q.at++]);
    }
    store = store.filter(m => m.group !== group).concat(entries);
    renumber();
    if (typeof CustomEvent === "function") globalThis.document?.dispatchEvent?.(new CustomEvent("atrium-messages-changed", {detail:group}));
    return store;
  }
  function clear(group, {replacement = false} = {}) {
    if (replacement) {
      state.ctx = state.rerun = state.options = state.onChoose = state.onActivate = null;
      state.title = ""; state.actions = []; state.labels = null; state.detail = null; state.status = null; state.failedCheck = null;
      state.selected = state.selectedKey = state.selectedPair = null;
      state.expandedPairs.clear();
      problemCache = {key:null, rows:[]};
    }
    if (group == null || group === state.detail) {
      state.status = null; state.failedCheck = null;
      if (state.detail) {state.actions = []; state.onActivate = null;}
    }
    store = group == null ? [] : store.filter(m => m.group !== group);
    renumber(); render(true);
  }
  const messageKeys = new WeakMap();
  let nextMotionKey = 0;
  function messageSignature(m) {
    const point = Array.isArray(m.point) ? m.point : [];
    return JSON.stringify([m.class,m.document,m.source,m.text,typeof m.objectId === "string" ? m.objectId : "",
      Number.isFinite(point[0]) ? point[0] : null,Number.isFinite(point[1]) ? point[1] : null]);
  }
  function motionKey(message) {
    const identity = message.problem?.key || message.staleWaiver?.id || message.netGroup?.key;
    if (identity) return "known-" + identity;
    if (!messageKeys.has(message)) messageKeys.set(message, ++nextMotionKey);
    return "entry-" + messageKeys.get(message);
  }
  const messages = () => store.slice();
  function counts(list) {
    const c = Object.fromEntries(CLASSES.map(k => [k, 0]));
    for (const m of list) c[m.class]++;
    return c;
  }
  function summarize(list) {
    const c = counts(list);
    const parts = CLASSES.filter(k => c[k]).map(k => c[k] + " " + (c[k] === 1 ? LABEL[k].toLowerCase() : CLASS[k].many));
    return {counts:c, text:list.length ? list.length + " message" + (list.length === 1 ? "" : "s") + " · " + parts.join(", ") : "No messages"};
  }
  // perf-ui: the lower-case search text of a message is built once, not on every keystroke.
  const HAY = new WeakMap();
  const hay = m => {let h = HAY.get(m); if (h === undefined) {h = [m.text, m.document, m.source, LABEL[m.class]].join(" ").toLowerCase(); HAY.set(m, h);} return h;};
  function filter(list, {classes = new Set(CLASSES), query = ""} = {}) {
    const q = query.trim().toLowerCase();
    return list.filter(m => classes.has(m.class) && (!q || hay(m).includes(q)));
  }
  const natural = new Intl.Collator("en", {numeric:true});
  function sort(list, key = "no", dir = 1) {
    if (key === "no") {
      let ordered = true;
      for (let i = 1; i < list.length; i++) if (dir < 0 ? !(list[i].no > list[i - 1].no) : !(list[i].no >= list[i - 1].no)) {ordered = false; break;}
      if (ordered) return dir >= 0 ? list.slice() : list.slice().reverse();
    }
    const value = {class:m => CLASSES.indexOf(m.class), time:m => m.time?.getTime?.() || 0, no:m => m.no};
    return list.slice().sort((a, b) => {
      const f = value[key];
      const r = f ? f(a) - f(b) : natural.compare(String(a[key] ?? ""), String(b[key] ?? ""));
      return (r || a.no - b.no) * dir;
    });
  }
  const csvCell = v => /[",\n\r]/.test(v) || /^[=+\-@\t\r]/.test(v) ? '"' + (/^[=+\-@\t\r]/.test(v) ? "'" : "") + v.replace(/"/g, '""') + '"' : v;
  function toCSV(list) {
    const rows = [["Class", "Document", "Source", "Message", "Date", "Time", "No."]];
    for (const m of list) rows.push([EXPORT_LABEL[m.class], m.document, m.source, m.text, dateText(m.time), timeText(m.time), String(m.no ?? "")]);
    return rows.map(r => r.map(v => csvCell(String(v))).join(",")).join("\r\n") + "\r\n";
  }
  const esc = s => String(s).replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[c]);
  function toHTML(list, {title = "Messages"} = {}) {
    const s = summarize(list), when = new Date();
    const rows = list.map(m => "<tr class=\"" + m.class.toLowerCase() + "\"><td>" + esc(EXPORT_LABEL[m.class]) + "</td><td>" + esc(m.document) + "</td><td>" + esc(m.source) +
      "</td><td>" + esc(m.text) + "</td><td>" + esc(dateText(m.time) + " " + timeText(m.time)) + "</td><td>" + esc(m.no ?? "") + "</td></tr>").join("\n");
    return "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>" + esc(title) + "</title>\n" +
      "<style>:root{color-scheme:light dark}body{font:13px/1.45 system-ui,sans-serif;margin:24px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 16px;opacity:.75}" +
      "table{border-collapse:collapse;width:100%}th,td{border-bottom:1px solid #8884;padding:4px 8px;text-align:left;vertical-align:top}th{font-weight:600}" +
      "td:first-child{font-weight:600;white-space:nowrap}tr.fatal td:first-child,tr.error td:first-child{color:#d33}tr.warning td:first-child{color:#c80}tr.info td:first-child{color:#37c}</style></head>\n" +
      "<body><h1>" + esc(title) + "</h1><p>" + esc(s.text) + " · Generated " + esc(dateText(when) + " " + timeText(when)) + "</p>\n" +
      "<table><thead><tr><th>Class</th><th>Document</th><th>Source</th><th>Message</th><th>Time</th><th>No.</th></tr></thead><tbody>\n" + rows + "\n</tbody></table></body></html>\n";
  }

  // ---- Problems (the check store) ------------------------------------------------------
  const SEV_CLASS = {fatal:"Fatal", error:"Error", warning:"Warning", hint:"Hint"};
  let problemCache = {key:null, rows:[]};
  function unitOf() {try {return state.ctx?.units?.() || globalThis.WaffleNavHost?.units?.() || "mm";} catch {return "mm";}}
  function problemText(v, unit) {
    const format = v.raw && K()?.formatter(v.source);
    if (!format) return WaffleFindings.text(v, unit);
    try {
      const message = format(v.raw, unit), original = v.member?.text;
      // Keep the limit attribution added by the merge while formatting the rule's measurements in the user's units.
      return original && v.text.startsWith(original) ? message + v.text.slice(original.length) : message;
    } catch {return WaffleFindings.text(v, unit);}
  }
  // A finding's text, object and point for the view are read from the finding when the view first reads them
  // (it keeps a row for every finding and paints the few in view): accessors the rows share, which a read or a
  // write turns into the row's own field. (The rows are made again once the module that formats design rule
  // messages has loaded.)
  const rowField = (name, read) => {
    const own = (m, value) => (Object.defineProperty(m, name, {value, writable:true, enumerable:true, configurable:true}), value);
    return {enumerable:true, configurable:true, get() {return own(this, read(this));}, set(value) {own(this, value);}};
  };
  const TEXT_UNIT = new WeakMap();
  const ROW_FIELDS = {
    text:rowField("text", m => {const v = m.problem; return (v.source === "erc" && v.hint && v.severity === "hint" ? "[" + v.hint + " after Compile] " : "") + problemText(v, TEXT_UNIT.get(m));}),
    objectId:rowField("objectId", m => m.problem.objects[0]?.id || null),
    point:rowField("point", m => m.problem.at[0]?.point || null)};
  const ROW_LOC_FIELDS = {objectId:ROW_FIELDS.objectId, point:ROW_FIELDS.point};
  // A finding's row is kept from one publication to the next while its finding is (the check store keeps
  // the findings a check did not replace), the unit and the document names are the same: the rows of a
  // publication are those of the one before, with rows made for the findings that came. A row whose check
  // had no title of its own yet (the module that names it not loaded: findings.js title() gives the id) is
  // made again once the title changes; a finding listed twice keeps a row for each place; a waiver to review
  // keeps its row while it shows the same.
  let rowCache = null;
  const untitled = (check, title) => title === check || title === check.slice(check.indexOf(".") + 1);
  function sourceOf(C, v) {
    let by = rowCache.sources.get(v.check);
    if (!by) rowCache.sources.set(v.check, by = new Map());
    let s = by.get(v.ruleName);
    if (s !== undefined) return s;
    const title = WaffleFindings.title(v.check);
    s = title + (v.ruleName && v.ruleName !== title ? " · " + v.ruleName : "");
    if (!untitled(v.check, title)) by.set(v.ruleName, s);
    return s;
  }
  // (rowCache.titles: a row made with its check's id for a title, and that title)
  const titled = (C, m) => {const title = WaffleFindings.title(m.problem.check); if (untitled(m.problem.check, title)) rowCache.titles.set(m, title); return m;};
  function activeRow(C, v, docs, unit) {
    const by = rowCache.sources.get(v.check), cached = by?.get(v.ruleName);
    const m = {class:SEV_CLASS[v.severity] || "Info", source:cached !== undefined ? cached : sourceOf(C, v)};
    Object.defineProperty(m, "text", ROW_FIELDS.text); TEXT_UNIT.set(m, unit);
    m.document = docs.get(v.doc) || (v.domain === "assembly" ? "Assembly" : ""); m.documentId = v.doc;
    Object.defineProperties(m, ROW_LOC_FIELDS);
    m.time = null; m.problem = v;
    if (v.source === "drc") m.drc = v.raw;
    m.no = 0; m.group = "Problems";
    return cached !== undefined ? m : titled(C, m);
  }
  function waivedNoteOf(v, p, notes) {
    if (v.raw?.waived?.note) return v.raw.waived.note;
    if (notes?.has(v)) return notes.get(v);
    if (v.carried?.note) return v.carried.note;
    const W = globalThis.WaffleWaivers;
    return W && p ? W.match(p, [v]).waived[0]?.record?.note || "" : "";
  }
  const waivedRow = (C, v, docs, unit, p, notes) => {
    const note = waivedNoteOf(v, p, notes);
    return titled(C, {class:"Info", source:"Waived · " + WaffleFindings.title(v.check), text:problemText(v, unit) + (note ? " · " + note : ""),
      document:docs.get(v.doc) || (v.domain === "assembly" ? "Assembly" : ""), documentId:v.doc, objectId:v.objects[0]?.id || null, point:v.at[0]?.point || null, time:null, problem:v, waivedRow:true, no:0, group:"Problems"});
  };
  // What a Problems row shows (not its time): two lists that show the same keep the time of the first.
  const shownValue = x => x == null ? "" : String(x);
  const sameShown = (a, b) => a === b || a.class === b.class && a.source === b.source && a.text === b.text && a.document === b.document &&
    shownValue(a.objectId) === shownValue(b.objectId) && shownValue(a.point?.join?.(",")) === shownValue(b.point?.join?.(",")) && (pairOf(a)?.key || "") === (pairOf(b)?.key || "");
  // Rows for the Problems view, cached by the store's revision and the chips. A publication that leaves the
  // rows as they were (most of them: a re-check that found the same) gives the same array, and the panel
  // does not repaint.
  function problemRows() {
    const C = K();
    if (!C) return [];
    const p = project(), unit = unitOf(), report = C.problemReport(p);
    const key = [report.revision, report.stamp, state.domain, state.fab, state.waived, unit, p?.documents?.length, C.formatters()].join("|");
    if (problemCache.key === key && problemCache.project === p) return problemCache.rows;
    const prior = problemCache.project === p ? problemCache : null;
    if (!prior) {state.expandedPairs.clear(); state.selectedPair = null;}
    const names = (p?.documents || []).map(d => d.id + "\u0001" + d.name).join("\u0002");
    const formats = C.formatters();
    if (rowCache?.unit !== unit || rowCache.names !== names || rowCache.project !== p || rowCache.formats !== formats)
      rowCache = {unit, names, project:p, formats, waivedStamp:report.stamp, active:new WeakMap(), waived:new WeakMap(), waivedNotes:null, sources:new Map(), titles:new WeakMap(), again:new WeakMap(), stale:new Map()};
    const docs = new Map((p?.documents || []).map(d => [d.id, d.name])), kept = rowCache;
    if (kept.waivedStamp !== report.stamp) { kept.waivedStamp = report.stamp; kept.waived = new WeakMap(); kept.waivedNotes = null; }
    const STALE_PREFIX = {layout: "layout.", schematic: "schematic.", assembly: "assembly."};
    const inDomain = v => !state.domain || v.domain === state.domain;
    const all = state.domain || state.fab ? report.active.filter(v => inDomain(v) && (!state.fab || v.origin?.kind === "fab" || v.fab)) : report.active;
    const stalePrefix = state.domain ? STALE_PREFIX[state.domain] : null;
    const stale = report.stale.filter(r => !stalePrefix || (r.check || "").startsWith(stalePrefix));
    const rows = new Array(all.length), retitled = m => {const title = kept.titles.get(m); return title !== undefined && WaffleFindings.title(m.problem.check) !== title;};
    for (let n = 0; n < all.length; n++) {
      const v = all[n];
      let m = kept.active.get(v);
      if (!m || retitled(m)) kept.active.set(v, m = activeRow(C, v, docs, unit));
      rows[n] = m;
    }
    let waivedNotes = kept.waivedNotes;
    if (state.waived) {
      if (!waivedNotes) {
        waivedNotes = new WeakMap();
        const W = globalThis.WaffleWaivers;
        if (W && p && report.waived.length) {
          const list = report.waived.filter(v => !v.raw?.waived?.note);
          if (list.length) for (const x of W.match(p, list).waived) waivedNotes.set(x.violation, x.record?.note || "");
        }
        kept.waivedNotes = waivedNotes;
      }
      for (const v of report.waived) if (inDomain(v)) {
        let m = kept.waived.get(v);
        if (!m || retitled(m)) kept.waived.set(v, m = waivedRow(C, v, docs, unit, p, waivedNotes));
        rows.push(m);
      }
    }
    const stales = new Map();
    for (const r of stale) {
      const text = (r.title || WaffleFindings.title(r.check)) + (r.note ? " · " + r.note : "") + " · its objects changed or the value got worse", objectId = r.objects[0]?.id || null, point = r.record?.at || null;
      const docName = docs.get(r.doc) || ((r.check || "").startsWith("assembly.") ? "Assembly" : "");
      const shown = JSON.stringify([r.id, text, r.doc, docName, objectId, point]);
      let m = kept.stale.get(shown);
      if (m) m.staleWaiver = r;
      else m = {class:"Warning", source:"Waiver to review", text, document:docName, documentId:r.doc, objectId, point, time:null, staleWaiver:r, no:0, group:"Problems"};
      stales.set(shown, m); rows.push(m);
    }
    kept.stale = stales;
    // A finding listed twice (in two layers) has a row of its own in each place, kept as its first row is.
    for (const m of rows) m.no = 0;
    let places = null;
    for (let n = 0; n < rows.length; n++) {
      let m = rows[n];
      if (m.no) {
        const k = (places ??= new Map()).get(m) ?? 0;
        places.set(m, k + 1);
        let more = kept.again.get(m);
        if (!more) kept.again.set(m, more = []);
        m = rows[n] = more[k] ??= m.waivedRow ? waivedRow(C, m.problem, docs, unit, p, waivedNotes) : m.staleWaiver ? {...m} : activeRow(C, m.problem, docs, unit);
      }
      m.no = n + 1;
    }
    const before = prior?.rows;
    if (before && before.length === rows.length && rows.every((m, n) => m === before[n])) {
      problemCache = {...prior, key};
      return before;
    }
    const time = before && before.length === rows.length && rows.every((m, n) => sameShown(m, before[n])) ? prior.time : new Date();
    for (const m of rows) m.time = time;
    problemCache = {key, rows, project:p, time};
    return rows;
  }
  const PAIRS = new WeakMap();
  function pairOf(row) {
    let v = PAIRS.get(row);
    if (v === undefined) PAIRS.set(row, v = pairFor(row));
    return v;
  }
  function pairFor(row) {
    const p = row.problem, pair = p?.raw?.netPair;
    if (p?.source !== "insights" || !Array.isArray(pair) || pair.length !== 2 ||
        !pair.every(n => typeof n === "string" && n) || pair[0] === pair[1]) return null;
    const [a, b] = pair.slice().sort();
    return {a, b, key:JSON.stringify([row.documentId, p.check, !!row.waivedRow, a, b])};
  }
  // Group only the visible Problems rows. The check store, exports and locating a
  // particular finding still use the individual rows and their original identities.
  function groupNetPairs(rows, expanded) {
    let groups = null, membership = null, hasGroup = false;
    for (const m of rows) {
      if (m.problem?.source !== "insights") continue;
      const pair = pairOf(m);
      if (!pair) continue;
      groups ??= new Map(); membership ??= new Map();
      let g = groups.get(pair.key);
      if (g) hasGroup = true;
      else groups.set(pair.key, g = {pair, members:[]});
      g.members.push(m); membership.set(m, g);
    }
    if (!hasGroup) return rows;
    const display = [];
    for (const m of rows) {
      const g = membership.get(m);
      if (!g || g.members.length < 2) {display.push(m); continue;}
      if (g.members[0] !== m) continue;
      const {a, b, key} = g.pair, open = expanded.has(key);
      display.push({...m, no:-m.no, objectId:null, point:null, problem:null, text:t("messages.net_pair", {a, b}),
        netGroup:{key, count:g.members.length, open}});
      if (open) for (const child of g.members) display.push({...child, netGroupChild:true});
    }
    return display;
  }
  // The view's rows: the same array while nothing changed (set() and clear() replace the store), so a
  // filter keystroke reuses the sorted copy below and the counts.
  let logCache = {store:null, detail:null, problems:false, rows:[]};
  function viewList() {
    if (state.view === "problems") return problemRows();
    const problems = !!K(), c = logCache;
    if (c.store === store && c.detail === state.detail && c.problems === problems) return c.rows;
    const rows = state.detail ? store.filter(m => m.group === state.detail) : problems ? store.filter(m => !isProblemGroup(m.group)) : store;
    logCache = {store, detail:state.detail, problems, rows};
    return rows;
  }
  // perf-ui: what a keystroke in the filter costs. The view's rows are sorted once per list and order;
  // the filter runs over that sorted list, a longer query only over the rows the shorter one kept, so a
  // keystroke does no sort, and the panel then paints just the rows in view (reusing their elements).
  let sortedCache = {list:null, key:"", rows:[]}, shownCache = {base:null, classes:"", query:"", rows:[]};
  function visibleRows(list) {
    const key = state.sort.key + "|" + state.sort.dir;
    if (sortedCache.list !== list || sortedCache.key !== key) sortedCache = {list, key, rows:sort(list, state.sort.key, state.sort.dir)};
    const base = sortedCache.rows, classes = CLASSES.filter(c => state.classes.has(c)).join(), query = state.query.trim().toLowerCase(), c = shownCache;
    if (c.base === base && c.classes === classes && c.query === query) return c.rows;
    const narrower = c.base === base && c.classes === classes && c.query && query.startsWith(c.query);
    const rows = !query && classes === ALL_CLASSES ? base : filter(narrower ? c.rows : base, state);
    shownCache = {base, classes, query, rows};
    return rows;
  }
  const ALL_CLASSES = CLASSES.join();
  let liveOff = null, repaint = 0;
  const STALE_DRC_STATUS = "Run DRC to check this revision."; // i18n-ignore: matches drc-view.js status string
  const isFailedDetail = () => !!state.detail && !!state.status && state.status !== "Checking…" &&
    state.status !== STALE_DRC_STATUS && !store.some(m => m.group === state.detail);
  let hostBound = null, hostOff = [];
  function listenHost() {
    const h = globalThis.WaffleNavHost;
    if (!h?.on || h === hostBound) return;
    for (const off of hostOff) try {off?.();} catch {}
    hostBound = h;
    const onHost = () => {if (syncFailedStatus() && panel && !panel.hidden) render();};
    hostOff = ["change", "document", "replace"].map(ev => h.on(ev, onHost)).filter(f => typeof f === "function");
  }
  function recordFailedCheck() {
    const h = globalThis.WaffleNavHost;
    if (!h || !isFailedDetail()) {state.failedCheck = null; return;}
    state.failedCheck = {
      host:h, project:h.project?.() || null, doc:h.doc?.() || null,
      rev:h.authoredRevision?.() ?? h.revision?.() ?? null,
      wasUnavailable:state.detail === "DRC" && K()?.status("drc") === "DRC unavailable"
    };
    listenHost();
  }
  function syncFailedStatus(fromCheckEvent = false) {
    const fc = state.failedCheck;
    if (!fc || !state.detail) {state.failedCheck = null; return false;}
    const h = globalThis.WaffleNavHost;
    const stale = !h || h !== fc.host || (h.project?.() || null) !== fc.project || (h.doc?.() || null) !== fc.doc ||
      (h.authoredRevision?.() ?? h.revision?.() ?? null) !== fc.rev;
    const recovered = fromCheckEvent && fc.wasUnavailable && state.detail === "DRC" &&
      K().status("drc") === null && !globalThis.WaffleStartPage?.isOpen?.();
    if (!stale && !recovered) return false;
    state.failedCheck = null;
    state.status = state.detail === "DRC" ? STALE_DRC_STATUS : null;
    return true;
  }
  function listenChecks() {
    if (liveOff || !K()) return;
    liveOff = K().on(() => {
      const cleared = syncFailedStatus(true);
      if (!panel || panel.hidden || repaint || state.view !== "problems" && state.detail !== "DRC") return;
      const go = () => {
        repaint = 0;
        // (A publication that left the Problems rows as they were gives the list painted: no repaint.)
        const rows = state.view === "problems" ? problemRows() : null;
        const nextInfo = displayedStatusInfo(), nextStatus = nextInfo?.text || null, nextNote = nextStatus ? null : displayedNote(), nextAsm = assemblyNoticeInfo();
        const sameNote = ui.drcNote === nextNote || !!ui.drcNote && !!nextNote && ui.drcNote.text === nextNote.text && !!ui.drcNote.busy === !!nextNote.busy;
        const sameAsm = ui.asmNotice === nextAsm || !!ui.asmNotice && !!nextAsm && ui.asmNotice.kind === nextAsm.kind && ui.asmNotice.text === nextAsm.text && !!ui.asmNotice.busy === !!nextAsm.busy;
        if (cleared || ui.drcStatus !== nextStatus || !sameNote || !sameAsm || rows && rows !== ui.paintedList) render();
      };
      repaint = typeof requestAnimationFrame === "function" ? requestAnimationFrame(go) : setTimeout(go, 16);
    });
  }

  // ---- Panel ------------------------------------------------------------------
  const SVG = "http://www.w3.org/2000/svg";
  function svg(tag, attrs) {const n = document.createElementNS(SVG, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); return n;}
  function icon(cls) {
    const s = svg("svg", {viewBox:"0 0 12 12", class:"msg-icon", "data-tone":CLASS[cls].tone, "aria-hidden":"true"}), {symbol} = CLASS[cls];
    if (symbol === "octagon") s.append(svg("path", {d:"M4 .5h4L11.5 4v4L8 11.5H4L.5 8V4z", class:"msg-shape"}), svg("path", {d:"M6 3v3.6M6 8.3v.3", class:"msg-glyph"}));
    else if (symbol === "cross") s.append(svg("circle", {cx:6, cy:6, r:5.5, class:"msg-shape"}), svg("path", {d:"M4 4l4 4M8 4l-4 4", class:"msg-glyph"}));
    else if (symbol === "diamond") s.append(svg("path", {d:"M6 .8L11.2 6 6 11.2.8 6z", class:"msg-shape"}));
    else if (symbol === "triangle") s.append(svg("path", {d:"M6 .7l5.6 10.3H.4z", class:"msg-shape"}), svg("path", {d:"M6 4.3v3.3M6 9v.2", class:"msg-glyph"}));
    else s.append(svg("circle", {cx:6, cy:6, r:5.5, class:"msg-shape"}), svg("path", {d:"M6 5.3v3.6M6 3.2v.2", class:"msg-glyph"}));
    return s;
  }
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  // perf-ui: one icon per class, cloned per row.
  const ICONS = {};
  const iconFor = cls => (ICONS[cls] || (ICONS[cls] = icon(cls))).cloneNode(true);
  // The mark of a finding's severity, for a list of findings elsewhere.
  const mark = severity => { const grade = globalThis.WaffleFindings.SEVERITY[severity]; return iconFor(CLASSES.find(c => CLASS[c] === grade)); };
  function button(text, fn, cls, title) {const b = el("button", text, cls); b.type = "button"; b.onclick = fn; if (title) b.title = title; return b;}
  // What stands above the problems: checks that have not looked at everything, with the button that runs them.
  function buildNotice() {
    const notice = el("div", null, "ui-notice msg-notice"), noticeDot = el("span", null, "ui-dot"), noticeText = el("div", null, "ui-notice-text"),
      noticeActs = el("div", null, "ui-notice-actions"),
      noticeRun = button("Run DRC", () => { if (globalThis.WaffleNavHost?.act) globalThis.WaffleNavHost.act("drc"); else globalThis.WaffleDRCView?.run?.(); }, "ui-button"),
      noticeCheck = button("Check", () => {
        const h = globalThis.WaffleNavHost;
        if (h && K()?.checkDesign) K().checkDesign(h, {domains: ["assembly"]});
      }, "ui-button", "Check product assembly");
    notice.setAttribute("role", "status"); noticeText.id = "msg-notice-text"; notice.setAttribute("aria-labelledby", noticeText.id); noticeDot.setAttribute("aria-hidden", "true");
    noticeRun.dataset.variant = "quiet"; noticeRun.dataset.size = noticeCheck.dataset.size = "sm";
    noticeActs.append(noticeRun); notice.append(noticeDot, noticeText, noticeActs); notice.hidden = true;
    return {notice, noticeDot, noticeText, noticeActs, noticeRun, noticeCheck, noticeBtn: noticeRun};
  }
  function build() {
    panel = el("section", null, "msg-panel"); panel.setAttribute("role", "region"); panel.setAttribute("aria-label", "Messages");
    // Mod+P with the focus in Messages prints the listed messages (editor.js printTarget).
    panel.dataset.printTarget = ""; panel.addEventListener("atrium-print", e => {e.stopPropagation(); printReport(e.detail?.mode === "pdf" ? "pdf" : "print");});
    const grip = el("div", null, "msg-grip"); grip.setAttribute("aria-hidden", "true");
    const head = el("header", null, "msg-head ui-toolbar ui-toolbar-actions"), heading = el("h2", "Messages"), context = el("span", null, "msg-context"); head.dataset.table = "";
    const tabs = el("div", null, "msg-filters msg-tabs ui-tabs"); tabs.dataset.strip = ""; tabs.setAttribute("role", "tablist"); tabs.setAttribute("aria-label", "Messages view");
    const tab = {};
    for (const [v, label] of [["problems", "Problems"], ["log", "Log"]]) {
      const b = button(label, () => setView(v), "msg-tab ui-tab"); b.setAttribute("role", "tab"); b.id = "msg-tab-" + v; tab[v] = b; tabs.append(b);
    }
    tabs.addEventListener("keydown", e => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault(); e.stopPropagation();
      setView(state.view === "problems" ? "log" : "problems"); tab[state.view].focus();
    });
    // Problems chips: domain, Fab sign-off, Waived. Assembly chip shows only for projects with assembly.* rows.
    const chips = el("div", null, "msg-filters msg-chips"); chips.setAttribute("role", "group"); chips.setAttribute("aria-label", "Show problems");
    const chip = {};
    for (const [k, label, title] of [["schematic", "Schematic", "Only schematic problems (ERC)"], ["layout", "Layout", "Only layout problems (DRC, DFM)"],
      ["assembly", "Assembly", "Only product assembly problems"], ["fab", "Fab sign-off", "Only checks against the fab's limits"], ["waived", "Waived", "Also list waived problems"]]) {
      const b = button(label, () => {
        if (k === "fab") state.fab = !state.fab; else if (k === "waived") state.waived = !state.waived; else state.domain = state.domain === k ? null : k;
        render();
      }, "msg-chip ui-chip", title);
      if (k === "assembly") b.hidden = true;
      chip[k] = b; chips.append(b);
    }
    const filters = el("div", null, "msg-filters ui-toolbar-filter-actions"); filters.setAttribute("role", "group"); filters.setAttribute("aria-label", "Show message classes");
    const toggles = {};
    for (const c of CLASSES) {
      const b = button("", () => {
        if (state.classes.has(c)) state.classes.delete(c); else state.classes.add(c);
        render();
      }, "msg-counter ui-chip", "Show " + CLASS[c].many);
      // A severity chip: its mark and its count. Fatal keeps its octagon; the others take the library's status dot.
      const mark = c === "Fatal" ? icon(c) : el("span", null, "ui-dot");
      if (c !== "Fatal") { mark.dataset.tone = CLASS[c].tone; mark.setAttribute("aria-hidden", "true"); }
      b.append(mark, el("span", "0")); toggles[c] = b; filters.append(b);
    }
    const search = el("input", null, "ui-field"); search.type = "search"; search.placeholder = "Filter"; search.setAttribute("aria-label", "Filter messages");
    search.oninput = () => {state.query = search.value; filterSoon();};
    // The library search field: static .ui-search markup that WaffleUIKit adopts (clear button, count, Escape).
    const find = el("div", null, "ui-search msg-search"); find.dataset.size = "compact"; find.append(WaffleNavCommon.icon("search"), search); globalThis.WaffleUIKit?.adoptSearch(search);
    const locateButton = button("Locate", () => state.view === "problems" ? goTo(selectedMessage()) : locate(selectedMessage()), null, "Show the selected object (double-click a row)");
    const rerun = button("Recompile", () => state.rerun?.(), null, "Compile the project again");
    const options = button("Options…", () => state.options?.(), null, "Project options");
    const exportMenu = el("details", null, "msg-export"), exportItems = el("div", null, "msg-export-items ui-menu-buttons");
    const exportSummary = el("summary", "Export");
    exportMenu.append(exportSummary, exportItems);
    exportMenu.addEventListener("toggle", () => {
      if (exportMenu.open) globalThis.WaffleLayer.placed(exportItems, placeExport);
    });
    function placeExport() {
      // Fixed positioning needs the summary's own coordinates when the dock header has scrolled.
      const anchor = exportSummary.getBoundingClientRect(), viewport = document.documentElement, gap = 4;
      const width = exportItems.offsetWidth, height = exportItems.offsetHeight;
      const left = Math.max(gap, Math.min(anchor.left, viewport.clientWidth - width - gap));
      const below = anchor.bottom + gap;
      const top = below + height + gap <= viewport.clientHeight ? below : Math.max(gap, anchor.top - height - gap);
      exportItems.style.left = left + "px";
      exportItems.style.top = top + "px";
      const menu = globalThis.WaffleContextMenu;
      if (menu) menu.fitMenu(exportItems);
      else globalThis.WaffleLazy?.need("WaffleContextMenu").then(menu => {
        if (exportMenu.open) menu.fitMenu(exportItems);
      }, error => state.ctx?.info?.(error.message));
    }
    exportItems.append(button("Print…", () => {exportMenu.open = false; printReport("print");}), button("Export PDF…", () => {exportMenu.open = false; printReport("pdf");}),
      button("Report (.html)", () => {exportMenu.open = false; save("html");}), button("Spreadsheet (.csv)", () => {exportMenu.open = false; save("csv");}));
    const clearButton = button("Clear", () => clear(), null, "Remove all messages");
    const close = button("×", () => hide(), "ui-close msg-close", "Close Messages");
    close.setAttribute("aria-label", "Close Messages");
    const extra = el("span", null, "msg-extra ui-toolbar-actions"); extra.dataset.featureActions = "";
    // Where the header has no room for its actions (a side dock), they move into this menu.
    const more = button("", () => moreMenu(more), "msg-more ui-button", "More message actions");
    more.dataset.variant = "quiet"; more.dataset.size = "sm"; more.setAttribute("aria-label", "More message actions"); more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", "false");
    const dots = svg("svg", {class:"icon", viewBox:"0 0 24 24", "aria-hidden":"true"}), g = svg("g", {fill:"currentColor", stroke:"none"});
    for (const cx of [5, 12, 19]) g.append(svg("circle", {cx, cy:12, r:1.7}));
    dots.append(g); more.append(dots);
    head.append(heading, tabs, context, filters, chips, find, el("span", null, "ui-toolbar-spacer"), locateButton, rerun, options, extra, exportMenu, clearButton, more, close);
    const grid = el("div", null, "msg-grid"); grid.tabIndex = 0; grid.dataset.noCutTooltip = ""; grid.setAttribute("aria-label", "Message list"); // no hover pop-ups (rowFor)
    const table = el("table"), colgroup = el("colgroup"), thead = el("thead"), hr = el("tr"), tbody = el("tbody");
    table.setAttribute("role", "grid");
    const sorters = {}, cols = {};
    for (const [key, label] of COLUMNS) {
      const th = el("th", null, "msg-col-" + key), b = button(label, e => {
        state.sort = {key, dir:state.sort.key === key ? -state.sort.dir : 1}; render(e?.detail > 0);
      });
      // The divider on a column's end edge resizes it (Message fills the rest, so its divider resizes the next column).
      const grip = el("span", null, "msg-col-grip"); grip.setAttribute("aria-hidden", "true"); grip.dataset.col = key;
      th.scope = "col"; b.dataset.hover = "ink"; th.append(b, grip); sorters[key] = th;
      cols[key] = el("col", null, "msg-colw-" + key);
    }
    thead.append(hr); table.append(colgroup, thead, tbody); grid.append(table);
    thead.addEventListener("pointerdown", columnDrag);
    thead.addEventListener("dblclick", e => {const g = e.target.closest?.(".msg-col-grip"); if (g) {e.stopPropagation(); autoFit(g.dataset.col);}});
    thead.addEventListener("click", e => {if (e.target.closest?.(".msg-col-grip")) e.stopPropagation();}, true);
    thead.addEventListener("contextmenu", e => {e.preventDefault(); e.stopPropagation(); columnMenu(e.target.closest?.("th") || thead.querySelector("th"));});
    const notices = buildNotice();
    const foot = el("footer", null, "msg-foot"), line = el("span", null, "ui-status-line"), summary = el("span", null, "ui-status-text"), hint = el("span", "Double-click a message to locate it.", "msg-hint");
    line.setAttribute("role", "status"); line.append(summary); foot.append(line, hint);
    panel.append(grip, head, notices.notice, grid, foot);
    ui = {head, context, toggles, search, locateButton, rerun, options, extra, ...notices, tbody, grid, line, summary, sorters, rows:[], tab, chip, chips, clearButton, hint, more, exportMenu, hr, colgroup, cols};
    layoutColumns();
    // Narrow docks: the table becomes a two-line list, and the header wraps with its actions in ⋯.
    if (typeof ResizeObserver === "function") {
      const ro = new ResizeObserver(entries => {
        let panelSeen = false;
        for (const entry of entries) {
          if (entry.target === ui.grid) {
            const h = Math.round(entry.contentRect.height);
            if (h > 0) gridHeight = h;
          } else if (entry.target === panel) {
            const w = Math.round(entry.contentRect.width);
            if (w > 0) {panelWidth = w; panelSeen = true;}
          } else if (ui.notice.scrollHeight > ui.notice.clientHeight) ui.notice.tabIndex = 0; // a stop only while it scrolls
          else ui.notice.removeAttribute("tabindex");
        }
        if (panelSeen) fit();
        paintRows(false);
      });
      ro.observe(panel); ro.observe(ui.grid); ro.observe(ui.notice);
    }
    // perf-ui: virtualised rows follow the scroll position (scroll events arrive once per frame).
    grid.addEventListener("scroll", () => {scrolled = true; paintRows(false);}, {passive:true});
    const chooseNumber = no => choose(ui.rows.findIndex(m => m.no === no));
    // One click chooses a row; in Problems it also goes to it (both editors), as a click on a board marker does.
    tbody.onclick = e => {
      const tr = e.target.closest("tr[data-no]");
      if (!tr) return;
      chooseNumber(Number(tr.dataset.no));
      if (state.view === "problems") goTo(selectedMessage());
      else state.onActivate?.(selectedMessage());
    };
    tbody.ondblclick = e => {const tr = e.target.closest("tr[data-no]"); if (tr) {chooseNumber(Number(tr.dataset.no)); locate(selectedMessage());}};
    panel.addEventListener("keydown", keys);
    grip.onpointerdown = e => {
      e.preventDefault();
      const start = e.clientY, height = panel.getBoundingClientRect().height;
      globalThis.WafflePointerDrag.follow(grip, e, {move: m => {panel.style.height = Math.max(120, Math.min(innerHeight * .8, height + start - m.clientY)) + "px";}});
    };
    document.body.append(panel);
  }
  // ---- Columns: widths and visibility per user (preference "messages.columns"), like VS Code's tables.
  // Drag a header divider to resize, double-click it to fit the contents, right-click the header to show or
  // hide columns. Message always shows and takes the width the others leave.
  const COLUMN_PREF = "messages.columns", WIDTH = {class:118, document:150, source:86, time:68, no:52}, MIN_COL = 40, MIN_TEXT = 200;
  function columnPrefs() {
    let p = null; try {p = globalThis.WafflePref?.get(COLUMN_PREF);} catch {}
    const hidden = new Set(Array.isArray(p?.hidden) ? p.hidden.filter(k => k !== "text" && Object.hasOwn(WIDTH, k)) : []), widths = {};
    for (const k in WIDTH) widths[k] = Number.isFinite(p?.widths?.[k]) ? Math.max(MIN_COL, Math.round(p.widths[k])) : WIDTH[k];
    return {hidden, widths};
  }
  let colPrefs = null;
  const columnState = () => colPrefs || (colPrefs = columnPrefs());
  function saveColumns() {
    const {hidden, widths} = columnState(), changed = {};
    for (const k in WIDTH) if (widths[k] !== WIDTH[k]) changed[k] = widths[k];
    try {globalThis.WafflePref?.set(COLUMN_PREF, {hidden:[...hidden], widths:changed});} catch {}
  }
  const shownColumns = () => COLUMNS.filter(([k]) => !columnState().hidden.has(k));
  // The header row and <colgroup> for the shown columns; the last shown column has no divider.
  function layoutColumns() {
    const shown = shownColumns(), {widths} = columnState();
    rowLayout++;
    ui.hr.replaceChildren(...shown.map(([k]) => ui.sorters[k]));
    ui.colgroup.replaceChildren(...shown.map(([k]) => ui.cols[k]));
    for (const [k] of shown) ui.cols[k].style.width = k === "text" ? "" : widths[k] + "px";
    shown.forEach(([k], i) => {ui.sorters[k].querySelector(".msg-col-grip").hidden = i === shown.length - 1;});
  }
  // The column a divider resizes, and the sign of the change: Message's own divider resizes its right neighbour.
  function resizeTarget(key) {
    if (key !== "text") return {key, sign:1};
    const shown = shownColumns().map(([k]) => k), next = shown[shown.indexOf("text") + 1];
    return next ? {key:next, sign:-1} : null;
  }
  function columnDrag(e) {
    const g = e.target.closest?.(".msg-col-grip"); if (!g || e.button !== 0) return;
    const t = resizeTarget(g.dataset.col); if (!t) return;
    e.preventDefault(); e.stopPropagation();
    const {widths} = columnState(), start = widths[t.key], x0 = e.clientX, room = () => ui.grid.clientWidth - MIN_TEXT;
    let frame = 0, x = x0;
    const apply = () => {
      frame = 0;
      const others = shownColumns().reduce((n, [k]) => k === "text" || k === t.key ? n : n + widths[k], 0);
      widths[t.key] = Math.round(Math.max(MIN_COL, Math.min(start + t.sign * (x - x0), Math.max(MIN_COL, room() - others))));
      ui.cols[t.key].style.width = widths[t.key] + "px";
    };
    g.classList.add("is-dragging");
    // It ends with its capture (released, cancelled or taken), never on a later hover.
    globalThis.WafflePointerDrag.follow(g, e, {move: m => {x = m.clientX; if (!frame) frame = requestAnimationFrame(apply);},
      end: () => {if (frame) cancelAnimationFrame(frame); apply(); g.classList.remove("is-dragging"); saveColumns(); fit();}});
  }
  // Double-click a divider: the column fits its header and the rows in view.
  function autoFit(key) {
    const t = resizeTarget(key); if (!t) return;
    // The contents' own width (a Range), as scrollWidth never reports less than the cell is now.
    const range = document.createRange(), natural = n => {
      range.selectNodeContents(n); const cs = getComputedStyle(n);
      return range.getBoundingClientRect().width + parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    };
    let w = natural(ui.sorters[t.key].querySelector("button")) + 12; // room for the sort arrow
    for (const td of ui.tbody.querySelectorAll("td.msg-col-" + t.key)) w = Math.max(w, natural(td));
    columnState().widths[t.key] = Math.max(MIN_COL, Math.min(480, Math.ceil(w) + 2));
    layoutColumns(); saveColumns(); fit();
  }
  function setColumn(key, show) {
    const {hidden} = columnState();
    if (key === "text" || show === !hidden.has(key)) return;
    if (show) hidden.delete(key); else hidden.add(key);
    saveColumns(); layoutColumns(); ui.rowH = null; ui.win = null; paintRows(true); fit();
  }
  function columnMenu(th) {
    const {hidden} = columnState();
    const entries = COLUMNS.map(([k, label]) => ({label, checked:!hidden.has(k), enabled:k !== "text", run:() => setColumn(k, hidden.has(k))}));
    entries.push("-", {label:"Reset columns", enabled:true, run:() => {colPrefs = {hidden:new Set(), widths:{...WIDTH}}; saveColumns(); layoutColumns(); paintRows(true); fit();}});
    th.setAttribute("aria-label", "Columns");
    globalThis.WaffleLazy?.need?.("WaffleContextMenu").then(menu => {if (th.isConnected) menu.dropdown(th, entries, {host:globalThis.WaffleNavHost || {info:() => {}}}); th.removeAttribute("aria-label");},
      e => state.ctx?.info?.(e.message));
  }

  // List layout below LIST_W of panel width: the message is the first line, class · document · source the
  // second. The header goes compact (wraps, actions in ⋯) once its one-line width does not fit.
  const LIST_W = 480;
  let headNeed = 0, headSig = "", panelWidth = 0, gridHeight = 0, fitFrame = 0, scrolled = false;
  function listMode(w) {
    const fixed = shownColumns().reduce((n, [k]) => k === "text" ? n : n + columnState().widths[k], 0);
    return w < LIST_W || w - fixed < MIN_TEXT;
  }
  function fit(changed = false) {
    if (fitFrame) {cancelAnimationFrame(fitFrame); fitFrame = 0;}
    if (!panel || panel.hidden || !ui) return;
    if (changed) headNeed = 0;
    const w = panelWidth || panel.clientWidth; if (!w) return;
    const list = listMode(w);
    if (panel.classList.contains("msg-list") !== list) {panel.classList.toggle("msg-list", list); rowLayout++; ui.rowH = null; ui.win = null; paintRows(true);}
    // In list mode the header is always compact; skip measuring its unwrapped width until the panel widens.
    if (list) {panel.classList.add("msg-compact"); return;}
    // The header's one-line width is measured with the compact layout off, only when its content changed.
    let headRoom;
    if (!headNeed) {
      if (panel.classList.contains("msg-compact")) panel.classList.remove("msg-compact");
      headNeed = ui.head.scrollWidth;
      headRoom = ui.head.clientWidth;
    } else {
      headRoom = ui.head.clientWidth;
    }
    panel.classList.toggle("msg-compact", headNeed > headRoom + 1);
  }
  function fitSoon() {
    headNeed = 0;
    if (!panel || panel.hidden || !ui) return;
    if (panelWidth && listMode(panelWidth)) {panel.classList.add("msg-compact"); return;}
    if (typeof requestAnimationFrame !== "function") {fit(true); return;}
    if (!fitFrame) fitFrame = requestAnimationFrame(() => {fitFrame = 0; fit();});
  }
  function moreMenu(trigger) {
    const sep = "-", entries = [];
    const add = (b, label = b.textContent) => {if (b && !b.hidden) entries.push({label, enabled:!b.disabled, run:() => b.click()});};
    add(ui.locateButton); add(ui.rerun); add(ui.options);
    const extra = [...ui.extra.children]; if (extra.length) {entries.push(sep); for (const b of extra) add(b);}
    if (!ui.exportMenu.hidden) entries.push(sep, {label:"Print…", enabled:true, run:() => printReport("print")}, {label:"Export PDF…", enabled:true, run:() => printReport("pdf")},
      {label:"Export report (.html)…", enabled:true, run:() => save("html")}, {label:"Export spreadsheet (.csv)…", enabled:true, run:() => save("csv")});
    if (!ui.clearButton.hidden) add(ui.clearButton);
    if (panel.classList.contains("msg-list")) {
      const by = COLUMNS.map(([key, label]) => ({label, enabled:true, checked:state.sort.key === key, radio:true,
        run:() => {state.sort = {key, dir:state.sort.key === key ? -state.sort.dir : 1}; render();}}));
      entries.push(sep, {sub:"Sort by", items:by});
    }
    globalThis.WaffleLazy?.need?.("WaffleContextMenu").then(menu => {if (trigger.isConnected) menu.dropdown(trigger, entries, {host:globalThis.WaffleNavHost || {info:() => {}}});},
      e => state.ctx?.info?.(e.message));
  }
  function keys(e) {
    const inField = e.target.closest("input,select,textarea,summary,button");
    if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); if (e.target === ui.search && ui.search.value) {ui.search.value = ""; state.query = ""; render();} else hide(); return;}
    if (!inField && e.target.closest(".msg-grid")) {
      const rows = ui.rows;
      const step = {ArrowDown:1, ArrowUp:-1, PageDown:10, PageUp:-10}[e.key];
      if (step || e.key === "Home" || e.key === "End") {
        e.preventDefault(); e.stopPropagation();
        if (!rows.length) return;
        const at = state.selected == null ? -1 : rows.findIndex(m => m.no === state.selected);
        const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, (at < 0 ? -1 : at) + step));
        choose(next); return;
      }
      const selected = selectedMessage();
      if (state.view === "log" && (e.key === "Enter" || e.key === " ") && state.onActivate?.(selected)) {
        e.preventDefault(); e.stopPropagation(); return;
      }
      if (e.key === "Enter") {
        e.preventDefault(); e.stopPropagation();
        if (state.view === "problems") {goTo(selected); if (!selected?.netGroup) ui.grid.focus();}
        else locate(selected, true);
        return;
      }
    }
    // Keep single-key editor shortcuts out of the panel; Ctrl/Cmd commands and browser shortcuts still reach the editor/shell,
    // and so does Delete, which says there that it leaves the drawing alone.
    if (!/^(?:Delete|Backspace)$/.test(e.key) && !e.ctrlKey && !e.metaKey && !globalThis.WaffleShell?.browserShortcut?.(e)) e.stopPropagation();
  }
  const selectedMessage = () => state.selected == null ? undefined : ui?.rows.find(m => m.no === state.selected);
  const isAssemblyWaiver = r => !!r && ((r.check || "").startsWith("assembly.") || (Array.isArray(r.places) && r.places.length > 0));
  // What a row can be gone to by: an object, a place alone, an assembly finding, or a stale assembly waiver.
  const placed = m => !!(m?.objectId || m?.point || m?.problem?.domain === "assembly" || isAssemblyWaiver(m?.staleWaiver));
  function syncActions(selected = selectedMessage()) {
    ui.locateButton.disabled = !placed(selected) && !selected?.activate;
    [...ui.extra.children].forEach((b, i) => {const a = state.actions[i]; b.disabled = a.enabled ? !a.enabled(selected) : false;});
  }
  // A Problems row: the check store goes to the violation (document, camera, inspector); a stale waiver frames its objects or assembly places.
  function goTo(m) {
    if (!m) return;
    if (m.netGroup) {togglePair(m.netGroup.key); return;}
    const host = globalThis.WaffleNavHost;
    if (m.problem && K()?.focus && host) {K().focus(host, m.problem); return;}
    if (isAssemblyWaiver(m.staleWaiver) && K()?.focusWaiver && host) {K().focusWaiver(host, m.staleWaiver); return;}
    if (placed(m)) locate(m, true);
  }
  // Select a row by its index in the displayed order. Center scrolls it to the middle of the list (Show in
  // Messages) instead of just into view; the keyboard focus follows the selection when it is on a row
  // already (arrow keys) or `focus` asks for it.
  function choose(at, {center = false, focus = false} = {}) {
    const row = ui.rows[at];
    if (!row) return;
    const active = document.activeElement, rowFocus = focus || !!(active?.matches?.("tr[data-no]") && ui.tbody.contains(active));
    state.selected = row.no;
    // Problems are rebuilt after every check pass: the selection follows the problem, not its row number.
    state.selectedKey = state.view === "problems" ? row.problem?.key || (row.staleWaiver ? "waiver:" + row.staleWaiver.id : null) : null;
    state.selectedPair = state.view === "problems" ? row.netGroup?.key || null : null;
    for (const tr of ui.tbody.children) if (tr.dataset.no) {
      const selected = String(Number(tr.dataset.no) === row.no);
      if (tr.getAttribute("aria-selected") !== selected) tr.setAttribute("aria-selected", selected);
    }
    // perf-ui: rows are virtualised: paint those around the chosen row, then scroll by where it stands.
    if (ui.grid.clientHeight) {
      scrolled = true;
      // (rows painted before their height was measured stand in a list of the wrong length)
      const measured = ui.rowH;
      if (rowHeight() !== measured || !chosenPlace()) paintRows(true, at);
      const {top, bottom, view} = chosenPlace();
      ui.grid.scrollTop += center ? Math.round((top + bottom - view.top - view.bottom) / 2) :
        top < view.top ? Math.floor(top - view.top) : Math.max(0, Math.ceil(Math.min(bottom - view.bottom, top - view.top)));
      paintRows(false);
    }
    if (rowFocus) focusSelected();
    syncActions(row);
    if (state.view !== "problems") try {state.onChoose?.(row);} catch (e) {globalThis.console?.error?.(e);}
  }
  // The keyboard focus on the selected row (rows are focusable, tabIndex -1), else on the list.
  function focusSelected() {
    const tr = ui.tbody.querySelector('tr[data-no][aria-selected="true"]');
    (tr || ui.grid).focus({preventScroll:true});
  }
  function setView(v) {
    if (v !== "problems" && v !== "log") return;
    // An explicit tab choice returns to the shared list and leaves the task's rows in the store.
    if (state.detail) {
      state.detail = state.status = state.failedCheck = state.rerun = state.options = state.onChoose = state.onActivate = null;
      state.title = ""; state.labels = null; state.actions = [];
    }
    state.view = v; state.selected = null; state.selectedPair = null;
    if (ui) ui.seen = null;
    render();
  }
  function togglePair(key) {
    if (state.expandedPairs.has(key)) state.expandedPairs.delete(key); else state.expandedPairs.add(key);
    state.selectedPair = key; state.selectedKey = null;
    render();
    focusPair(key);
  }
  function focusPair(key) {
    const b = [...ui.tbody.querySelectorAll(".msg-pair-toggle")].find(x => x.dataset.pair === key);
    if (b) b.focus({preventScroll:true}); else ui.grid.focus({preventScroll:true});
  }
  // A filter keystroke: applied at once while the list is small (the usual case, and what scripts and tests
  // expect), else coalesced in a microtask with the latest text so bursts repaint once before the next frame.
  const LIVE_FILTER_ROWS = 4000;
  let filterQueued = false;
  function filterSoon() {
    if (filterQueued) return;
    if (typeof queueMicrotask !== "function" || !ui.counted || ui.counted.length <= LIVE_FILTER_ROWS) {render(); return;}
    filterQueued = true;
    queueMicrotask(() => {if (!filterQueued) return; filterQueued = false; render();});
  }
  function render(animate = false) {
    filterQueued = false;
    if (!panel) return;
    if (!K()) state.view = "log";
    listenChecks();
    const hasAsm = !!K()?.hasAssemblyRows?.(project());
    if (!hasAsm && state.domain === "assembly") state.domain = null;
    const list = viewList(), problems = state.view === "problems", visible = visibleRows(list);
    if (ui.counted !== list) {ui.counted = list; ui.all = summarize(list);}
    const all = ui.all;
    const statusInfo = displayedStatusInfo(), status = ui.drcStatus = statusInfo?.text || null, note = ui.drcNote = status ? null : displayedNote();
    const busy = statusInfo?.kind === "checking";
    ui.grid.setAttribute("aria-busy", String(busy));
    ui.exportMenu.hidden = busy || !!(state.detail && !problems && status);
    ui.paintedList = problems ? list : null;
    const expanded = problems ? [...state.expandedPairs].join("\u0002") : "";
    // Net-pair groups (Problems): built again only when the filtered rows or the open groups change.
    if (ui.groupedFrom !== visible || ui.groupedOpen !== expanded) {ui.groupedFrom = visible; ui.groupedOpen = expanded; ui.groupedRows = problems ? groupNetPairs(visible, state.expandedPairs) : visible;}
    const display = ui.groupedRows;
    const grouped = display !== visible;
    if (ui.grid.classList.toggle("msg-with-pairs", grouped) !== ui.grouped) {ui.rowH = null; ui.grouped = grouped;}
    if (problems && state.selectedKey) state.selected = display.find(m => (m.problem?.key || (m.staleWaiver ? "waiver:" + m.staleWaiver.id : null)) === state.selectedKey)?.no ?? null;
    if (problems && state.selectedPair) state.selected = display.find(m => m.netGroup?.key === state.selectedPair)?.no ?? null;
    for (const [v, b] of Object.entries(ui.tab)) {b.setAttribute("aria-selected", String(state.view === v)); b.tabIndex = state.view === v ? 0 : -1; b.hidden = !K();}
    if (K()) {ui.grid.setAttribute("role", "tabpanel"); ui.grid.setAttribute("aria-labelledby", "msg-tab-" + state.view);}
    // The live Problems list changes with every edit: its count is not announced each time (Log's is).
    ui.line.setAttribute("aria-live", problems && !status ? "off" : "polite");
    ui.chips.hidden = !problems;
    ui.chip.assembly.hidden = !hasAsm;
    for (const [k, b] of Object.entries(ui.chip)) b.setAttribute("aria-pressed", String(k === "fab" ? state.fab : k === "waived" ? state.waived : state.domain === k));
    const asmInfo = ui.asmNotice = assemblyNoticeInfo(hasAsm);
    const showAsmNotice = !!asmInfo && asmInfo.kind !== "checking";
    ui.clearButton.hidden = problems;
    ui.hint.textContent = problems ? "Click a problem to go to it." : "Double-click a message to locate it.";
    ui.context.textContent = problems ? "" : state.title || "";
    for (const c of CLASSES) {
      const b = ui.toggles[c]; b.lastChild.textContent = String(all.counts[c]);
      b.hidden = !all.counts[c] && c === (problems ? "Info" : "Hint"); // a hint is a finding's, a note the log's
      b.setAttribute("aria-pressed", String(state.classes.has(c)));
      b.setAttribute("aria-label", (state.classes.has(c) ? "Hide " : "Show ") + CLASS[c].many + " (" + all.counts[c] + ")");
    }
    for (const [key] of COLUMNS) ui.sorters[key].setAttribute("aria-sort", state.sort.key === key ? (state.sort.dir > 0 ? "ascending" : "descending") : "none");
    ui.rerun.hidden = !state.rerun; ui.rerun.disabled = busy; ui.options.hidden = !state.options;
    const L = state.labels || {};
    ui.rerun.textContent = L.rerunLabel || "Recompile"; ui.rerun.title = L.rerunTitle || "Compile the project again";
    ui.options.textContent = L.optionsLabel || "Options…"; ui.options.title = L.optionsTitle || "Project options";
    if (ui.extraFor !== state.actions) {ui.extraFor = state.actions; ui.extra.replaceChildren(...(state.actions || []).map(a => button(a.label, () => a.run(selectedMessage()), null, a.title)));}
    // Sync list/table mode from the observed width before painting rows so we never paint twice.
    if (!panel.hidden && panelWidth) {
      const list = listMode(panelWidth);
      if (panel.classList.contains("msg-list") !== list) {panel.classList.toggle("msg-list", list); rowLayout++; ui.rowH = null; ui.win = null;}
      if (list) panel.classList.add("msg-compact");
    }
    // Only rows in view (plus OVERSCAN) are in the DOM, between two spacer rows.
    // Animate explicit list changes while the grid is visible and unfiltered.
    ui.rows = display;
    const motion = animate && !panel.hidden && !state.query && globalThis.WaffleSpatialMotion;
    const paint = () => paintRows(true);
    if (motion) motion.layout(ui.tbody, ":scope > tr[data-motion-key]", row => row.dataset.motionKey, paint, {viewport:ui.grid});
    else paint();
    const shown = visible.length === list.length ? "" : " · " + visible.length + " shown";
    if (showAsmNotice) {
      const tone = asmInfo.kind === "unchecked" ? "info" : asmInfo.kind === "failed" ? "danger" : asmInfo.busy ? "info" : "warning";
      ui.notice.hidden = false; ui.notice.dataset.tone = ui.noticeDot.dataset.tone = tone;
      if (asmInfo.busy) ui.noticeDot.dataset.pulse = ""; else delete ui.noticeDot.dataset.pulse;
      ui.noticeText.textContent = asmInfo.text;
      if (ui.noticeBtn !== ui.noticeCheck) { ui.noticeActs.replaceChildren(ui.noticeCheck); ui.noticeBtn = ui.noticeCheck; }
      ui.noticeActs.hidden = asmInfo.kind !== "unchecked" && asmInfo.kind !== "failed";
    } else if (note) {
      const tone = note.busy || note.fab ? "info" : "warning";
      ui.notice.hidden = false; ui.notice.dataset.tone = ui.noticeDot.dataset.tone = tone;
      if (note.busy) ui.noticeDot.dataset.pulse = ""; else delete ui.noticeDot.dataset.pulse;
      ui.noticeText.textContent = note.text;
      if (ui.noticeBtn !== ui.noticeRun) { ui.noticeActs.replaceChildren(ui.noticeRun); ui.noticeBtn = ui.noticeRun; }
      ui.noticeActs.hidden = !!(note.busy || note.fab);
    } else ui.notice.hidden = true;
    const infoNote = !status && problems && !state.fab && (state.domain === null || state.domain === "assembly") ? K()?.note("assembly") : null;
    ui.summary.textContent = [infoNote, (!status || problems && !busy) && list.length ? all.text + shown : "", status].filter(Boolean).join(" · ");
    syncActions();
    const sig = [state.view, hasAsm, ui.context.textContent, ui.rerun.hidden, ui.rerun.textContent, ui.options.hidden, ui.extra.textContent, ui.clearButton.hidden,
      ...CLASSES.map(c => all.counts[c])].join("\u0001");
    if (sig !== headSig) {headSig = sig; fitSoon();}
  }
  // ---- Virtualised rows (perf-ui) ------------------------------------------------
  const OVERSCAN = 16;
  // The mean height of the painted rows (in the narrow list a message takes the lines it needs). It gives the length of the
  // list and the rows of a scroll position; where a painted row stands is read from the row itself.
  function rowHeight() {
    const kind = ui.paintedView + panelWidth;
    if (ui.rowKind !== kind) {ui.rowKind = kind; ui.rowH = null;}
    if (!ui.rowH) {const {top, bottom, count} = paintedBox() || {}, h = (bottom - top) / count; if (h > 4) ui.rowH = h;}
    return ui.rowH || 21;
  }
  function paintedBox() {
    const rows = ui.tbody.querySelectorAll("tr[data-no]"), count = rows.length;
    return count ? {count, top:rows[0].getBoundingClientRect().top, bottom:rows[count - 1].getBoundingClientRect().bottom} : null;
  }
  // The part of the panel that shows rows: under the table's header.
  function viewBox() {
    const top = ui.grid.getBoundingClientRect().top;
    return {top:top + (ui.grid.querySelector("thead")?.offsetHeight || 0), bottom:top + ui.grid.clientHeight};
  }
  // Where the chosen row stands, while it is painted.
  function chosenPlace() {
    const row = ui.tbody.querySelector('tr[data-no][aria-selected="true"]')?.getBoundingClientRect();
    return row && {top:row.top, bottom:row.bottom, view:viewBox()};
  }
  function vpad(px) {
    const tr = el("tr", null, "msg-vpad"), td = el("td"); tr.setAttribute("aria-hidden", "true");
    td.colSpan = shownColumns().length; td.style.cssText = "height:" + px + "px;padding:0;border:0"; tr.append(td); return tr;
  }
  // perf-ui: a row's element is kept with its message and reused by the next paint (scroll, filter) while
  // the columns, the layout and the row's number and time are unchanged; only its selection is updated.
  const ROW_ELEMENTS = new WeakMap();
  let rowLayout = 0;
  function rowElement(m) {
    const kept = ROW_ELEMENTS.get(m);
    if (kept && kept.layout === rowLayout && kept.no === m.no && kept.time === m.time) {kept.tr.setAttribute("aria-selected", String(m.no === state.selected)); return kept.tr;}
    const tr = rowFor(m);
    ROW_ELEMENTS.set(m, {tr, layout:rowLayout, no:m.no, time:m.time});
    return tr;
  }
  function rowFor(m) {
    const tr = el("tr"); tr.dataset.no = m.no;
    tr.dataset.motionKey = motionKey(m); tr.setAttribute("aria-selected", String(m.no === state.selected)); tr.tabIndex = -1;
    if (placed(m) || m.activate) tr.classList.add("msg-locatable");
    // The severity's word is plain text, the first item of the row's detail line; its mark carries the colour.
    const cls = el("td", null, "msg-col-class"); cls.append(iconFor(m.class), el("span", LABEL[m.class]));
    const text = el("td", m.text, "msg-col-text"); // no title: no hover pop-ups (the full text is in the row)
    if (m.netGroup) {
      const {key, count, open} = m.netGroup, label = {count, pair:m.text};
      const b = button(t(open ? "messages.net_pair.hide" : "messages.net_pair.show", label), e => {e.stopPropagation(); togglePair(key);}, "msg-pair-toggle ui-button");
      b.dataset.size = "sm"; b.dataset.pair = key; b.ondblclick = e => e.stopPropagation();
      b.setAttribute("aria-expanded", String(open)); b.setAttribute("aria-label", t(open ? "messages.net_pair.hide_label" : "messages.net_pair.show_label", label));
      text.classList.add("msg-net-pair");
      const line = el("div", null, "msg-net-pair-line");
      line.append(el("span", m.text), b); text.replaceChildren(line);
    } else if (m.netGroupChild) text.classList.add("msg-net-pair-child");
    const cells = {class:cls, document:() => el("td", m.document, "msg-col-document"), source:() => el("td", m.source, "msg-col-source"), text,
      time:() => el("td", timeText(m.time), "msg-col-time"), no:() => el("td", m.netGroup ? "" : String(m.no), "msg-col-no")};
    // The list layout always shows the class (its icon starts the row) and the message.
    const {hidden} = columnState(), list = panel.classList.contains("msg-list");
    for (const [k] of COLUMNS) if (!hidden.has(k) || list && (k === "class" || k === "text")) tr.append(typeof cells[k] === "function" ? cells[k]() : cells[k]);
    return tr;
  }
  function displayedStatusInfo() {
    syncFailedStatus();
    if (state.view !== "problems") {
      const drc = state.detail === "DRC" && state.status === STALE_DRC_STATUS ? K()?.statusInfo("drc") : null;
      if (drc?.kind === "checking") return drc;
      return state.status ? {kind: state.status === "Checking…" ? "checking" : "unavailable", text: state.status} : null;
    }
    return state.fab ? null : K()?.statusInfo(state.domain) || null; // (a failure stands beside the count: render())
  }
  function assemblyNoticeInfo(hasAsm = !!K()?.hasAssemblyRows(project())) {
    if (state.view !== "problems" || !hasAsm || state.fab || (state.domain !== null && state.domain !== "assembly")) return null;
    const said = K().statusInfo("assembly"), u = said ? null : K().unchecked("assembly");
    return said || (u ? {kind: "unassessed", text: u.text, busy: !!u.busy} : null);
  }
  // The notice above Problems: what an engine's online check has not looked at (yet), and which limits the manufacturing
  // check took in place of the board's own (dfm.js limitsFor), for as long as its findings are in the list. One line each.
  function displayedNote() {
    if (state.view !== "problems" || state.domain === "schematic") return null;
    const said = state.domain === "assembly" ? [] : [...new Set((K()?.sources?.() || []).map(l => l.meta?.instead).filter(Boolean))];
    const unchecked = !state.fab && K()?.unchecked?.(state.domain) || null;
    return said.length ? {...unchecked, text:[unchecked?.text, ...said].filter(Boolean).join("\n"), fab:!unchecked} : unchecked;
  }
  // Paints the rows in view and some on either side: those of the scroll position, or of row `at`. While the chosen row is
  // in view it keeps its place there.
  function paintRows(force, at = -1) {
    if (!panel || !ui?.rows) return;
    const list = ui.rows, active = document.activeElement;
    const focusedPair = ui.tbody.contains(active) && active?.dataset.pair;
    const focusedRow = !focusedPair && ui.tbody.contains(active) && active.matches?.("tr[data-no]");
    if (!list.length) {
      // One empty state: a status or a filter that matched nothing is its line; an empty list is its title.
      const line = ui.drcStatus || (ui.counted?.length ? "No messages match the filter." : null);
      const tr = el("tr", null, "msg-empty"), td = el("td"), box = el("div", null, "ui-empty");
      box.append(line ? el("p", line) : el("p", state.view === "problems" ? "No problems" : "No messages", "ui-empty-title"));
      td.colSpan = shownColumns().length; td.append(box); tr.append(td);
      ui.tbody.replaceChildren(tr); ui.win = null; if (focusedPair) focusPair(focusedPair); else if (focusedRow) ui.grid.focus({preventScroll:true}); return;
    }
    if (!force && ui.win) {
      const rows = paintedBox(), view = viewBox();
      if ((!ui.win[0] || rows.top <= view.top) && (ui.win[1] === list.length || rows.bottom >= view.bottom)) return;
    }
    const h = rowHeight(), view = gridHeight || (scrolled ? ui.grid.clientHeight : 0) || 600;
    // (a list that got shorter ends above the old scroll position)
    const top = scrolled ? Math.max(0, Math.min(ui.grid.scrollTop, list.length * h - view)) : 0;
    let stood = scrolled && at < 0 ? chosenPlace() : null;
    if (stood && (stood.bottom <= stood.view.top || stood.top >= stood.view.bottom)) stood = null;
    if (stood) at = list.findIndex(m => m.no === state.selected);
    const a = at < 0 ? Math.floor(top / h) : at - Math.ceil(view / h), b = Math.min(list.length, Math.ceil(at < 0 ? (top + view) / h : at + view / h));
    const first = Math.max(0, a - OVERSCAN), last = Math.min(list.length, b + OVERSCAN), frag = document.createDocumentFragment();
    if (first > 0) frag.append(vpad(first * h));
    for (let i = first; i < last; i++) frag.append(rowElement(list[i]));
    if (last < list.length) frag.append(vpad((list.length - last) * h));
    ui.tbody.replaceChildren(frag); ui.win = [first, last]; ui.paintedView = state.view;
    // (a package adds its buttons to the rows now, before their heights count: drc-fixes-ui.js)
    ui.tbody.dispatchEvent(new CustomEvent("waffle-message-rows", {bubbles:true}));
    if (stood && at >= 0) ui.grid.scrollTop += chosenPlace().top - stood.top;
    if (focusedPair) focusPair(focusedPair);
    // A repaint replaces the rows: the focus stays on the selected row, or on the list once it scrolled away.
    else if (focusedRow && !ui.tbody.contains(document.activeElement)) focusSelected();
  }
  function project() {const ctx = state.ctx; return ctx?.currentProject?.() || ctx?.project;}
  function locate(m, keepFocus = false) {
    const ctx = state.ctx;
    if (!m) return false;
    if (isAssemblyWaiver(m.staleWaiver) && K()?.focusWaiver && globalThis.WaffleNavHost) {
      K().focusWaiver(globalThis.WaffleNavHost, m.staleWaiver);
      if (keepFocus) ui?.grid.focus();
      return true;
    }
    if (!ctx) return false;
    if (m.activate) {
      m.activate();
      return true;
    }
    if (!m.objectId && !(m.point && ctx.locate)) {ctx.info?.("This message has no object to locate."); return false;}
    const p = project();
    if (p && m.objectId && !p.documents?.some(d => d.items.some(i => i.id === m.objectId))) {ctx.info?.("This object no longer exists. Compile again to refresh the messages."); return false;}
    if (p && !m.objectId && m.documentId && !p.documents?.some(d => d.id === m.documentId)) {ctx.info?.("This document no longer exists. Compile again to refresh the messages."); return false;}
    if (m.objectId) ctx.select?.(m.objectId);
    if (m.point && ctx.locate) ctx.locate(m.objectId || null, m.point, m.documentId);
    if (keepFocus) ui?.grid.focus();
    return true;
  }
  // The listed messages (filters and sort as shown) as a printable report (print-report.js).
  function toReport(list, {title = "Messages", project:name = "", date = new Date()} = {}) {
    return {title, name:(name || "Project") + " messages.pdf",
      subtitle:[name, summarize(list).text, dateText(date) + " " + timeText(date)].filter(Boolean).join(" · "),
      sections:[{columns:[{label:"Class"}, {label:"Document"}, {label:"Source"}, {label:"Message"}, {label:"Time"}, {label:"No.", numeric:true}],
        rows:list.map(m => [EXPORT_LABEL[m.class], m.document, m.source, m.text, (dateText(m.time) + " " + timeText(m.time)).trim(), m.no ?? ""]), empty:"No messages."}]};
  }
  async function printReport(mode) {
    const ctx = state.ctx, list = visibleRows(viewList());
    const base = (project()?.name || "Project").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || "Project";
    const title = state.title || "Messages", report = toReport(list, {title, project:base});
    try {
      const R = globalThis.WafflePrintReport || await globalThis.WaffleLazy?.need("WafflePrintReport");
      if (!R) throw Error("Printing is unavailable in this build.");
      R.open({...ctx, exportFile:ctx?.exportFile || globalThis.WaffleIO?.exportFile}, {mode, title, report});
    } catch (error) {ctx?.info?.(error.message || String(error));}
  }
  async function save(format) {
    const ctx = state.ctx, list = visibleRows(viewList());
    const base = (project()?.name || "Project").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-").trim() || "Project";
    const name = base + " messages." + format, text = format === "csv" ? toCSV(list) : toHTML(list, {title:(state.title || "Messages") + " · " + base});
    try {if (await (ctx?.exportFile || globalThis.WaffleIO?.exportFile)?.(name, text)) ctx?.info?.("Exported " + name);}
    catch (error) {ctx?.info?.(error.message);}
  }
  // Shows the panel. The dock takes it in before its first render, so it paints once, in its dock width, and keeps the
  // scroll position it is given. True when the dock did so now.
  function dockPanel() {
    panel.hidden = false;
    const dock = globalThis.WaffleDock, own = panel.parentElement === document.body && !!dock?.register;
    if (own) dock.register({id:"messages", title:"Messages", element:panel, area:"right", action:"messages"});
    return own;
  }
  // ctx.focusMoved: of the command that asked, when it had steps of its own to wait for (messageContext).
  const focusMoved = ctx => !!(ctx?.focusMoved || globalThis.WaffleNavHost?.focusMoved)?.();
  function show(ctx, {title, group = "Messages", messages:list = [], rerun = null, options = null, rerunLabel = "Recompile", rerunTitle = "Compile the project again",
    optionsLabel = "Options…", optionsTitle = "Project options", actions = [], onChoose = null, onActivate = null, focus = true, detail = false, status = null, preserve = false} = {}) {
    if (ctx) state.ctx = ctx;
    if (title != null) state.title = title;
    // A check group opens Problems, filtered to its domain (Compile: Schematic, DRC and DFM: Layout).
    state.detail = detail ? group : null; state.status = status;
    if (detail) {if (!preserve) state.view = "log"; state.domain = PROBLEM_GROUPS[group] || null; state.fab = false;}
    else if (isProblemGroup(group)) {state.view = "problems"; state.domain = PROBLEM_GROUPS[group]; state.fab = group === "DFM";}
    else if (list?.length) state.view = "log";
    state.rerun = rerun; state.options = options; state.labels = {rerunLabel, rerunTitle, optionsLabel, optionsTitle}; state.actions = actions || []; state.onChoose = onChoose; state.onActivate = onActivate;
    set(group, list);
    recordFailedCheck();
    if (typeof document === "undefined") return store;
    if (!panel) build();
    if (!preserve) {
      if (dockPanel()) globalThis.WaffleDock?.reveal?.("messages");
    }
    const first = state.view === "problems" ? null : store.find(m => m.group === group && m.class !== "Info" && placed(m));
    if (!preserve || !viewList().some(m => m.no === state.selected)) {
      state.selected = first?.no ?? null; state.selectedKey = null; state.selectedPair = null;
    }
    render();
    if (focus) {
      const moved = focusMoved(ctx), focusList = () => {if (!moved && !panel.hidden) ui.grid.focus({preventScroll:true});};
      focusList();
      // A registered tab can be open behind another panel or in a collapsed dock.
      if (document.activeElement !== ui.grid && globalThis.WaffleDock?.reveal("messages")) queueMicrotask(focusList);
    }
    return store;
  }
  // A job that runs for what the panel shows (a WaffleJobHost handle): its progress and Cancel, in the place of the counts.
  function follow(job, words) {
    if (!panel) return;
    globalThis.WaffleLazy.need("WaffleUIKit").then(kit => {
      kit.jobProgress(ui.line, job, words);
      const ended = () => render();   // (whoever started the job reports how it ended)
      job.done.then(ended, ended);
    }, error => state.ctx?.info?.(error.message));
  }
  // Replace one group's rows and repaint, keeping the title, buttons, filters and focus.
  function update(group, list, {animate = true} = {}) {
    const reuseKeys = animate && panel && !panel.hidden && !state.query && globalThis.WaffleMotionUI?.enabled();
    set(group, list, undefined, reuseKeys);
    if (group === state.detail && list?.length) state.failedCheck = null;
    if (state.selected != null && !viewList().some(m => m.no === state.selected)) state.selected = null;
    render(animate);
    return store;
  }
  // ---- Show in Messages -------------------------------------------------------------
  // reveal(test, {ctx, focus}): the first message passing `test`, shown as the chosen row: on its tab
  // (Problems or Log), with any chip, class toggle or filter text that hid it cleared (and said so in
  // the status bar), its net-pair group open, the Messages tab in front of its dock, scrolled to the
  // middle of the list, selected and, with focus (the default), holding the keyboard focus. False if none.
  function reveal(test, {ctx = null, focus = true} = {}) {
    if (ctx) state.ctx = ctx;
    focus &&= !focusMoved(ctx);
    const pass = x => {try {return !!test(x);} catch {return false;}};
    const cleared = [];
    let m = null, view = null;
    if (K()) {
      m = problemRows().find(pass);
      if (!m && (state.domain || state.fab || !state.waived)) {
        // Hidden by a chip: look again on every domain with the waived rows, then keep off only the chips that hid it.
        const was = {domain:state.domain, fab:state.fab, waived:state.waived};
        state.domain = null; state.fab = false; state.waived = true;
        m = problemRows().find(pass);
        if (!m) Object.assign(state, was);
        else {
          if (!m.waivedRow) state.waived = was.waived; else if (!was.waived) cleared.push("Waived");
          if (was.domain) cleared.push({layout: "Layout", schematic: "Schematic", assembly: "Assembly"}[was.domain] || was.domain);
          if (was.fab) cleared.push("Fab sign-off");
          if (!m.waivedRow && !was.waived) m = problemRows().find(pass) || m;
        }
      }
      if (m) view = "problems";
    }
    if (!m) {
      m = store.find(pass);
      if (!m) return false;
      // A check group's row: its problems are in Problems (the group's own rows are for scripts).
      if (!m.problem && isProblemGroup(m.group)) {view = "problems"; m = null;} else view = "log";
    }
    if (typeof document === "undefined") {state.view = view; return true;}
    if (!panel) build();
    if (view === "log" && state.detail && m.group !== state.detail) {
      state.detail = state.status = state.failedCheck = state.rerun = state.options = state.onChoose = state.onActivate = null;
      state.title = ""; state.labels = null; state.actions = [];
    }
    if (state.view !== view) {state.view = view; ui.seen = null;}
    if (m) {
      if (!state.classes.has(m.class)) {state.classes.add(m.class); cleared.push("hidden " + CLASS[m.class].many);}
      if (state.query && !filter([m], state).length) {cleared.push("the filter “" + state.query.trim() + "”"); state.query = ""; ui.search.value = "";}
      const pair = pairOf(m);
      if (pair) state.expandedPairs.add(pair.key);
    }
    dockPanel();
    globalThis.WaffleDock?.reveal?.("messages");
    render();
    fit();   // (the table or the two-line list: the rows' height decides where the row is)
    const settle = () => {
      if (!m) {if (focus) ui.grid.focus({preventScroll:true}); return;}
      // The shown row of that message (Problems rows are rebuilt by each check pass: match the finding).
      const at = ui.rows.findIndex(r => r === m || !r.netGroup && (m.problem ? r.problem === m.problem : m.staleWaiver ? r.staleWaiver === m.staleWaiver : r.no === m.no));
      choose(at, {center:true, focus});
    };
    settle();
    // A tab brought to the front of its dock is laid out by the dock's next render: place the row again then.
    if (m && !ui.grid.clientHeight) queueMicrotask(() => requestAnimationFrame(settle));
    if (cleared.length) (state.ctx?.info || globalThis.WaffleNavHost?.info)?.("Messages: cleared " + cleared.join(", ") + " to show this " + (view === "problems" ? "problem." : "message."));
    return true;
  }
  const focusWhere = (test, o) => reveal(test, o);
  // A problem as the board, the sheet, a hover card or the violation inspector holds it: a check-store
  // finding (key), a DRC violation (its own object, or the same rule and objects after a re-check), or an insight.
  const unifiedProblem = v => !!v && typeof v.key === "string" && typeof v.check === "string";
  const drcKey = v => v?.type ? v.type + "|" + (v.ruleName || "") + "|" + Waffle.aboutKey(v) : "";
  function revealProblem(v, ctx = null, o = {}) {
    if (!v) return false;
    if (unifiedProblem(v)) return reveal(m => m.problem === v || m.problem?.key === v.key, {...o, ctx});
    // Problems first: the same object, then the same rule and objects after a re-check. A batch DRC Log
    // row holding the old object would otherwise answer first and open Problems with nothing chosen.
    const k = drcKey(v), raw = m => m.drc || m.problem?.raw, o2 = {...o, ctx};
    return reveal(m => !!m.problem && raw(m) === v, o2) ||
      !!k && reveal(m => !!m.problem && drcKey(raw(m)) === k, o2) ||
      reveal(m => m.drc === v || !!k && !!m.drc && drcKey(m.drc) === k, o2);
  }
  // open(ctx, {view, domain}): the panel, optionally on Problems filtered to a domain.
  function open(ctx, o = {}) {
    if (ctx) state.ctx = ctx;
    if (o.domain !== undefined) state.domain = o.domain;
    if (o.fab !== undefined) state.fab = !!o.fab;
    if (o.waived !== undefined) state.waived = !!o.waived;
    if (typeof document === "undefined") {setView(o.view); return;}
    if (!panel) build();
    panel.hidden = false;
    if (o.view === "problems" || o.view === "log") setView(o.view); else render();
    if (!focusMoved(ctx)) ui.grid.focus({preventScroll:true});
  }
  function hide() {
    if (!panel) return;
    if (fitFrame) {cancelAnimationFrame(fitFrame); fitFrame = 0;}
    if (panel.contains(document.activeElement)) {document.activeElement.blur(); globalThis.WaffleNavHost?.canvas?.()?.focus();}
    panel.hidden = true;
  }
  const isOpen = () => !!panel && !panel.hidden;
  return {CLASSES, LABEL, mark, show, follow, open, close:hide, isOpen, clear, set, update, focusWhere, reveal, revealProblem, messages, summarize, filter, sort, toCSV, toHTML, toReport, locate,
    problems:() => problemRows(), detail:() => state.detail,
    // The rows the list shows, in order: a painted row's data-no numbers this view (Problems or Log).
    shownRows:() => ui?.rows || [], repaint:() => paintRows(true),
    drcPending:() => state.detail === "DRC" && state.status === "Checking…", view:() => state.view, setView, groupNetPairs};
})();
