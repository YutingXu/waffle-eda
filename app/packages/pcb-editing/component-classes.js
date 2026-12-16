"use strict";
// Component classes: named groups of board components, as Altium's component classes.
//
// Stored on the board document, outside doc.items:
//   doc.componentClasses = {ClassName: [designator, ...]}     user-defined classes
// Generated on the fly (never stored), merged by name with the user classes:
//   sheet      one class per schematic sheet, named after the sheet, holding the board parts
//              linked to its parts (part.link, or the schematic link before "@" for channels)
//   room       one class per room, named after the room (rooms.js membership)
//   parameter  the ComponentClass parameter of a part (board part, linked schematic part or
//              its library definition); a comma or semicolon separated value names several
//
// Rules scope them with InComponentClass('Name') (rules.js "componentclass" scope): clearance,
// DFA spacing, placement and room membership (rooms.js room.componentClass) all match on the
// component designator. The selection filter and Find Similar use classesOf().
//
// Model functions are DOM-free. install(host) adds Design → Classes… and the selection filter.
globalThis.WaffleComponentClasses = (() => {
  const A = () => globalThis.Waffle;
  const MAX_CLASSES = 2048, MAX_MEMBERS = 20000, MAX_NAME = 200;
  const PARAM = /^component[ _]?class$/i;
  const obj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = v => typeof v === "string";
  // One collator (localeCompare with options builds one per call: ~10x slower over a board's designators).
  const collator = typeof Intl === "object" && Intl.Collator ? new Intl.Collator(undefined, {numeric: true}) : null;
  const natural = collator ? (a, b) => collator.compare(String(a), String(b)) : (a, b) => String(a).localeCompare(String(b), undefined, {numeric: true});
  const validName = s => str(s) && !!s.trim() && s === s.trim() && s.length <= MAX_NAME && !/[\u0000-\u001f']/.test(s);

  // ------------------------------------------------------------------ model
  function validate(cc, invalid = () => { throw Error("This file is not a supported Waffle project."); }) {
    if (!obj(cc)) invalid();
    const names = Object.keys(cc);
    if (names.length > MAX_CLASSES) invalid();
    for (const n of names) {
      const v = cc[n];
      if (!validName(n) || !Array.isArray(v) || v.length > MAX_MEMBERS || !v.every(r => str(r) && r.length <= 200)) invalid();
    }
    return cc;
  }
  const parts = doc => (doc?.items || []).filter(i => i.kind === "part" && str(i.ref) && i.ref);
  const linkKey = l => str(l) ? l.split("@")[0] : "";
  function paramClasses(...sources) {
    const out = [];
    for (const s of sources) {
      if (!obj(s)) continue;
      for (const [k, v] of Object.entries(s)) if (PARAM.test(k) && (str(v) || typeof v === "number"))
        for (const name of String(v).split(/[,;]/).map(x => x.trim()).filter(Boolean)) if (validName(name)) out.push(name);
    }
    return out;
  }
  // What a board part's automatic classes are read from: the library, and the schematic parts by link
  // (their sheet and their parameters).
  function sources(project, o = {}) {
    const defs = o.defs || new Map((project?.library || []).map(d => [d.id, d])), sheetOf = new Map(), schPart = new Map();
    for (const d of project?.documents || []) if (d.kind === "schematic") for (const p of d.items) if (p.kind === "part" && str(p.link)) {
      if (!sheetOf.has(p.link)) sheetOf.set(p.link, d.name); if (!schPart.has(p.link)) schPart.set(p.link, p);
    }
    return {defs, sheetOf, schPart};
  }
  // The class names one part brings by itself (its sheet and its Class parameters), as list() reads them.
  function brings(p, K) {
    if (p?.kind !== "part" || !str(p.ref) || !p.ref) return "";
    const key = linkKey(p.link), sheet = K.sheetOf.get(key), sp = K.schPart.get(key);
    const out = new Set(paramClasses(K.defs.get(p.def)?.parameters, sp ? K.defs.get(sp.def)?.parameters : null, sp?.parameters, p.parameters));
    if (sheet) out.add(sheet);
    return [...out].sort().join("\n");
  }
  // Every class on the board: [{name, source:"user"|"sheet"|"room"|"parameter", members:[ref]}]
  // sorted by name. o.rooms === false leaves room classes out (rooms.js asks that way, so a room
  // scoped by a class never depends on itself). o.auto === false gives the user classes only.
  function list(doc, project, o = {}) {
    if (!doc || doc.kind !== "pcb") return [];
    const out = [];
    const refs = new Set(parts(doc).map(p => p.ref));
    for (const [name, members] of Object.entries(obj(doc.componentClasses) ? doc.componentClasses : {}))
      out.push({name, source: "user", members: [...new Set(members)].sort(natural)});
    if (o.auto === false) return out.sort((a, b) => natural(a.name, b.name));
    const {defs, sheetOf, schPart} = o.sources || sources(project, o);
    const sheets = new Map(), params = new Map();
    for (const p of parts(doc)) {
      const key = linkKey(p.link), sheet = sheetOf.get(key);
      if (sheet) { if (!sheets.has(sheet)) sheets.set(sheet, new Set()); sheets.get(sheet).add(p.ref); }
      const sp = schPart.get(key);
      for (const name of new Set(paramClasses(defs.get(p.def)?.parameters, sp ? defs.get(sp.def)?.parameters : null, sp?.parameters, p.parameters))) {
        if (!params.has(name)) params.set(name, new Set()); params.get(name).add(p.ref);
      }
    }
    // o.order === false: members unordered (map() and names() only test membership).
    const sorted = s => o.order === false ? [...s] : [...s].sort(natural);
    for (const [name, s] of sheets) out.push({name, source: "sheet", members: sorted(s)});
    for (const [name, s] of params) out.push({name, source: "parameter", members: sorted(s)});
    const R = globalThis.WaffleRooms;
    if (o.rooms !== false && R) {
      const roomClasses = new Map(), rooms = R.list(doc);
      for (const room of rooms) if (room.componentClass) roomClasses.set(room.componentClass, new Set());
      for (const group of out) {
        const members = roomClasses.get(group.name);
        if (members) for (const ref of group.members) members.add(ref);
      }
      for (const room of rooms) {
        let m = [];
        try { m = R.members(doc, room, roomClasses.get(room.componentClass)).map(p => p.ref).filter(r => refs.has(r)); } catch { m = []; }
        out.push({name: room.name, source: "room", members: sorted(new Set(m))});
      }
    }
    return out.sort((a, b) => natural(a.name, b.name) || a.source.localeCompare(b.source));
  }
  // Name -> Set of designators (classes of one name from several sources are merged).
  function build(doc, project, o = {}) {
    const m = new Map();
    for (const c of list(doc, project, {...o, order: false})) { if (!m.has(c.name)) m.set(c.name, new Set()); for (const r of c.members) m.get(c.name).add(r); }
    return m;
  }
  // The classes after an edit are the classes before it when nothing outside the items changed and every
  // part it changed is in the same classes as before: the change summary (edit-summary.js) gives each
  // changed part as it was and as it is, and the board is not read. The names stand while each changed
  // part brings the same names. The members stand while it also bears the same designator and, on a board
  // with rooms, is bound to the same room (the same part, link and channel).
  // A library change stands while every definition it changed that a part reads names the same classes
  // as when it was read (K.read: the classes each definition a part reads named then). A board keeps the
  // classes of each project it was asked with (a reader without one reads the board's own).
  const kept = new WeakMap();
  let summaryAsked = false;
  const named = def => paramClasses(def?.parameters).join("\n");
  // The definitions a part reads, noted with the classes they name.
  function reads(p, K) {
    if (p?.kind !== "part") return;
    if (!K.read.has(p.def)) K.read.set(p.def, named(K.defs.get(p.def)));
    const sp = K.schPart.get(linkKey(p.link));
    if (sp && !K.read.has(sp.def)) K.read.set(sp.def, named(K.defs.get(sp.def)));
  }
  // The definitions a library change named, as they are now (the library is read once for them).
  function followLibrary(ids, K, project) {
    if (!ids) return false;
    if (!ids.size) return true;
    const now = new Map();
    for (const d of project?.library || []) if (ids.has(d?.id)) now.set(d.id, d);
    for (const id of ids) {
      const def = now.get(id);
      if (def) K.defs.set(id, def); else K.defs.delete(id);
      if (K.read.has(id) && K.read.get(id) !== named(def)) return false;
    }
    return true;
  }
  function moved(S, K, project) {
    const o = S.outside;
    if (o.project || o.parameters || o.documents) return "names";
    for (const k of o.keys) if (k !== "pcbDrawing" && k !== "lengthTuning") return "names";
    if (o.library && !followLibrary(o.definitions, K, project)) return "names";
    let members = false;
    for (const x of S.objects.values()) {
      if (x.was?.kind !== "part" && x.now?.kind !== "part") continue;
      const a = x.was?.item, b = x.now?.item;
      if (brings(a, K) !== brings(b, K)) return "names";
      reads(b, K);
      // A room's class is the parts bound to the room: by channel (the part's own, or its link's), by a
      // list of parts, or by another class (rooms.js members). Where a part lies does not come into it.
      if ((a?.ref || "") !== (b?.ref || "") || K.rooms && (!a || !b || a.id !== b.id || (a.link || "") !== (b.link || "") || (a.channel || "") !== (b.channel || ""))) members = true;
    }
    return members ? "members" : "";
  }
  function current(doc, project, o) {
    const E = globalThis.WaffleEditSummary;
    if (!E || !doc) {
      if (!E && !summaryAsked) { summaryAsked = true; globalThis.WaffleLazy?.need?.("WaffleEditSummary")?.catch?.(() => { /* silent: optional-cache */ }); }
      return null;
    }
    const store = o?.store || globalThis.WaffleUndoStore, env = o?.store ? {project, store} : {project};
    const byProject = kept.get(doc), was = project ? byProject?.of.get(project) : byProject?.none;
    if (was && was.store === store) {
      const S = E.of(doc, was.cursor, env), what = S?.outside ? moved(S, was.sources, project) : "names";
      if (what !== "names") { was.cursor = S.cursor; if (what) was.map = null; return was; }
    }
    const at = E.cursor(doc, env), from = sources(project), m = build(doc, project, {sources: from});
    from.rooms = !!globalThis.WaffleRooms?.list?.(doc)?.length;
    from.read = new Map();
    for (const p of parts(doc)) reads(p, from);
    const next = {cursor: at, project, store, map: m, names: [...m.keys()], sources: from};
    const slot = byProject || {none: null, of: new WeakMap()}, keep = at?.stamp ? next : null;
    if (project) { if (keep) slot.of.set(project, keep); else slot.of.delete(project); } else slot.none = keep;
    kept.set(doc, slot);
    return next;
  }
  const plain = o => !o || Object.keys(o).every(k => k === "store");
  // Name -> Set of designators (classes of one name from several sources are merged). Without options
  // the map is the kept one: a reader does not change it.
  function map(doc, project, o) {
    const entry = plain(o) ? current(doc, project, o) : null;
    return entry ? entry.map ??= build(doc, project, {sources: entry.sources}) : build(doc, project, o);
  }
  function names(doc, project, o) {
    const entry = plain(o) ? current(doc, project, o) : null;
    return entry ? entry.names.slice() : [...build(doc, project, o).keys()];
  }
  const has = (doc, project, name, ref, o) => !!map(doc, project, o).get(name)?.has(ref);
  function classesOf(doc, project, ref, o) {
    const out = [];
    for (const [name, s] of map(doc, project, o)) if (s.has(ref)) out.push(name);
    return out;
  }
  // Edits (user classes only). All return the board's class store.
  function store(doc) { if (!obj(doc.componentClasses)) doc.componentClasses = {}; return doc.componentClasses; }
  function tidy(doc) { if (obj(doc.componentClasses) && !Object.keys(doc.componentClasses).length) delete doc.componentClasses; return doc.componentClasses || {}; }
  function set(doc, name, refs) {
    if (doc?.kind !== "pcb") throw Error("Component classes belong to a board layout.");
    if (!validName(name)) throw Error("Give a class name of 1 to " + MAX_NAME + " characters, without quotes.");
    const s = store(doc), have = new Set(parts(doc).map(p => p.ref)), list = [...new Set((refs || []).map(String))];
    const unknown = list.filter(r => !have.has(r));
    if (unknown.length) throw Error("This board has no component " + unknown.slice(0, 5).join(", ") + ".");
    if (!Object.hasOwn(s, name) && Object.keys(s).length >= MAX_CLASSES) throw Error("A board holds at most " + MAX_CLASSES + " component classes.");
    s[name] = list.sort(natural);
    return s;
  }
  function add(doc, name, refs) { const cur = obj(doc.componentClasses) && doc.componentClasses[name] || []; return set(doc, name, [...cur, ...refs]); }
  function removeMembers(doc, name, refs) { const drop = new Set(refs); return set(doc, name, (doc.componentClasses?.[name] || []).filter(r => !drop.has(r))); }
  function remove(doc, name) {
    if (!obj(doc.componentClasses) || !Object.hasOwn(doc.componentClasses, name)) throw Error("No user-defined component class " + name + ".");
    delete doc.componentClasses[name]; return tidy(doc);
  }
  const mentionsClass = scope => scope?.languageVersion === 1 && /\bclass\b/i.test(scope.source);
  const hasClassScopes = project => project?.rules?.list?.some(r => mentionsClass(r.scope) || mentionsClass(r.scope2));
  function renameRuleScope(scope, from, to, boardId) {
    if (!mentionsClass(scope)) return scope;
    // @ts-ignore Node loads the public parser only for a real name-bearing native scope.
    if (!globalThis.WaffleDesignQuery && typeof require === "function") require("../query/design-query.js");
    const parsed = globalThis.WaffleDesignQuery.parse(scope.source), spans = [];
    if (!parsed.ok) return scope;
    function collect(node) {
      if (!node) return;
      if (node.type === "relation" && node.family === "componentclass" && node.name === from) {
        const [start,end] = node.nameSpan;
        const bound = scope.bindings?.find(b => b.span[0] === start && b.span[1] === end);
        if (!bound?.target?.docId || bound.target.docId === boardId) spans.push(node.nameSpan);
      }
      if (node.arg) collect(node.arg);
      if (node.args) node.args.forEach(collect);
    }
    collect(parsed.ast);
    if (!spans.length) return scope;
    const name = JSON.stringify(to);
    let source = "", offset = 0;
    for (const [start,end] of spans) {
      source += scope.source.slice(offset,start) + name;
      offset = end;
    }
    source += scope.source.slice(offset);
    const edited = {...scope,source};
    if (scope.bindings) edited.bindings = scope.bindings.map(binding => {
      const [a,b] = binding.span;
      let shift = 0;
      for (const [start,end] of spans) {
        if (end <= a) shift += name.length - (end - start);
        else if (b <= start) break;
        else if (a === start && b === end) return {...binding,name:to,span:[a+shift,a+shift+name.length]};
        else throw Error("Rebind the overlapping rule reference before renaming this component class.");
      }
      return shift ? {...binding,span:[a+shift,b+shift]} : binding;
    });
    return globalThis.WaffleDesignQueryRecord.copy(edited);
  }
  function rename(doc, from, to, project = globalThis.WaffleSignals?.projectOf?.(doc)) {
    if (!validName(to)) throw Error("Give a class name of 1 to " + MAX_NAME + " characters, without quotes.");
    const s = store(doc);
    if (!Object.hasOwn(s, from)) throw Error("No user-defined component class " + from + ".");
    if (from !== to && Object.hasOwn(s, to)) throw Error("A class named " + to + " already exists.");
    if (from === to) return s;
    const book = project?.rules;
    if (hasClassScopes(project)) {
      // @ts-ignore CommonJS consumers can request component classes independently of the rule editor.
      if (!globalThis.WaffleProjectRules && typeof require === "function") for (const name of ["packages/drc/rules","kernel/records/project-rules"]) require("../../"+name+".js");
      const P = globalThis.WaffleProjectRules;
      if (!P) throw Error("Load design rules before renaming a class used by the project.");
      const updated = new Map();
      for (const rule of book.list) {
        if (P.isErc(rule.type) || rule.where === "schematic" || !P.appliesToBoard(rule,doc.id)) continue;
        const first = renameRuleScope(rule.scope,from,to,doc.id), second = renameRuleScope(rule.scope2,from,to,doc.id);
        if (first !== rule.scope || second !== rule.scope2) updated.set(rule,{
          ...(first !== rule.scope ? {scope:first} : {}), ...(second !== rule.scope2 ? {scope2:second} : {})
        });
      }
      if (updated.size) P.edit(project,b => {
        b.list = b.list.flatMap((row,index) => {
          const patch = updated.get(book.list[index]);
          if (!patch) return [row];
          const changed = {...row,...patch};
          const shared = project.documents.some(d => d.kind === "pcb" && d.id !== doc.id && P.appliesToBoard(row,d.id));
          if (!shared) return [changed];
          const others = row.boards ? {...row,boards:row.boards.filter(id => id !== doc.id)} :
            {...row,exceptBoards:[...(row.exceptBoards || []),doc.id]};
          const local = {...changed,id:A().id(),boards:[doc.id]};
          delete local.exceptBoards;
          return [others,local];
        });
      });
    }
    const v = s[from]; delete s[from]; s[to] = v;
    for (const room of doc.rooms || []) if (room.componentClass === from) room.componentClass = to;
    return s;
  }
  // Designators renamed by annotation keep their class membership.
  function renameRefs(doc, mapping) {
    if (!obj(doc.componentClasses)) return;
    for (const k of Object.keys(doc.componentClasses)) doc.componentClasses[k] = doc.componentClasses[k].map(r => mapping[r] ?? r);
  }

  // ------------------------------------------------------------------ headless (MCP run_command component_classes)
  function headless(project, a = {}) {
    const doc = (a.document_id != null ? project.documents.find(d => d.id === a.document_id || d.name === a.document_id) : project.documents.find(d => d.kind === "pcb"));
    if (!doc) throw Error(a.document_id != null ? "The project has no document " + a.document_id + "." : "The project has no PCB layout.");
    if (doc.kind !== "pcb") throw Error("Choose a PCB document.");
    const op = a.op || "list";
    const rows = () => list(doc, project).map(c => ({name: c.name, source: c.source, members: c.members}));
    if (op === "list") return {document_id: doc.id, classes: rows()};
    if (op === "set") set(doc, a.name, a.designators || []);
    else if (op === "add") add(doc, a.name, a.designators || []);
    else if (op === "remove_members") removeMembers(doc, a.name, a.designators || []);
    else if (op === "delete") remove(doc, a.name);
    else if (op === "rename") rename(doc, a.name, a.new_name, project);
    else throw Error("Unknown component class operation " + op + ".");
    tidy(doc);
    return {document_id: doc.id, op, classes: rows()};
  }

  // ------------------------------------------------------------------ selection filter (pcb-edit.js)
  // One class narrows what can be selected on the board: its components and their pads.
  // What an edit of the classes dialog changes: fields of the board (its class store) and of the project
  // (a rule that names a renamed class). No object's content.
  const classFields = doc => [{doc, items: [], fields: true}, {fields: true}];
  let H = null, filterClass = "", filterCache = null;
  function filterIds() {
    const doc = H?.doc?.();
    if (!filterClass || doc?.kind !== "pcb") return null;
    if (filterCache && filterCache.doc === doc && filterCache.items === doc.items && filterCache.n === doc.items.length && filterCache.cls === filterClass) return filterCache.ids;
    const refs = map(doc, H.project()).get(filterClass) || new Set();
    filterCache = {doc, items: doc.items, n: doc.items.length, cls: filterClass, ids: new Set(parts(doc).filter(p => refs.has(p.ref)).map(p => p.id))};
    return filterCache.ids;
  }
  // Parts outside the class are not selectable; other objects are unaffected.
  function allows(item) {
    if (item?.kind !== "part") return true;
    const ids = filterIds();
    return !ids || ids.has(item.id);
  }
  const filterValue = () => filterClass;
  function setFilter(name) { filterClass = name || ""; filterCache = null; }
  function filterControl(host, parent, changed) {
    H = H || host;
    const doc = host.doc?.();
    if (doc?.kind !== "pcb" || typeof document === "undefined") return null;
    const all = names(doc, host.project());
    if (!all.length && !filterClass) return null;
    const values = [["", "Any component class"], ...all];
    if (filterClass && !all.includes(filterClass)) values.push([filterClass, filterClass + " (not on this board)"]);
    const sel = host.field(parent, "Class", filterClass, name => {
      setFilter(name); changed?.();
    }, {values, allowEmpty:true});
    sel.setAttribute("aria-label", "Component class filter");
    sel.dataset.selectionKind = "component-class";
    return sel;
  }

  // ------------------------------------------------------------------ tool surface (Design → Classes…)
  // The stylesheet loads with the first panel (lazy.js loads scripts only for this module).
  function ensureCss() {
    if (typeof document === "undefined" || !document.head || document.querySelector?.('link[href="packages/pcb-editing/component-classes.css"]')) return;
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "packages/pcb-editing/component-classes.css"; document.head.append(l);
  }
  // The member table's row for each part by ref: its value, the footprint it is placed with, and its side.
  function memberInfo(board, defs) {
    const map = new Map();
    for (const p of parts(board)) {
      const def = defs?.get?.(p.def);
      const fp = Waffle.placedFootprint(defs, p, board)?.name || def?.footprintName || p.parameters?.Footprint || "—";
      const val = p.value || def?.value || def?.name || "—";
      const layer = p.side === "bottom" || p.layer === "Bottom" ? "Bottom" : "Top";
      map.set(p.ref, {part: p, def, fp, val, layer});
    }
    return map;
  }
  const SOURCE = {user: "User", sheet: "Sheet", room: "Room", parameter: "Param"};
  const SOURCE_DESC = {user: "User class", sheet: "Generated from schematic sheet", room: "Generated from PCB room", parameter: "Generated from ComponentClass parameter"};
  function open(host) {
    H = H || host; ensureCss();
    const doc0 = host.doc();
    if (doc0?.kind !== "pcb") { host.info("Open a board layout to edit its component classes."); return null; }

    let closed = false, offs = [], paintFn = null, paintMapFn = null, disposeSearchQF = null, winFn = () => globalThis.window;

    return globalThis.WaffleShell.openTool({
      id: "component-classes",
      title: "Component Classes",
      scope: "pcb",
      defaultHost: "float",
      preferredDockArea: "right",
      defaultSize: {w: 820, h: 580},
      minSize: {w: 320, h: 300},
      rememberPosition: true,
      tearable: true,
      className: "ui-split-dialog cc-dialog",
      build(sctx) {
        const tDoc = () => sctx.doc(), tWin = () => sctx.win();
        winFn = tWin;
        const cel = (tag, text, cls) => {
          const n = tDoc().createElement(tag);
          if (text != null) n.textContent = text;
          if (cls) n.className = cls;
          return n;
        };
        const cbtn = (text, click, variant = "secondary", size = null) => {
          const b = cel("button", text, "ui-button");
          b.dataset.variant = variant;
          if (size) b.dataset.size = size;
          b.type = "button";
          b.onclick = click;
          return b;
        };
        const cicon = name => {
          const ns = "http://www.w3.org/2000/svg", svg = tDoc().createElementNS(ns, "svg"), use = tDoc().createElementNS(ns, "use");
          svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
          use.setAttribute("href", "#i-" + name); svg.append(use);
          return svg;
        };

        const headMeta = cel("span", "", "ui-badge");
        sctx.setBadge(headMeta);

        const body = cel("div", null, "ui-split-manager");
        const side = cel("div", null, "ui-manager-side");
        const sideList = cel("div", null, "ui-list ui-manager-side-list");
        sideList.setAttribute("role", "listbox"); sideList.setAttribute("aria-label", "Component classes");
        const sideFoot = cel("div", null, "ui-manager-side-foot");
        const input = cel("input", null, "ui-field"); input.placeholder = "New class name…"; input.setAttribute("aria-label", "New class name");
        const main = cel("div", null, "ui-manager-main");
        body.append(side, main);

        const status = cel("span", "", "cc-status"); status.setAttribute("role", "status");
        const selectBtn = cbtn("Select on PCB", () => {
          if (!activeClass) return;
          const refs = new Set(activeClass.members);
          const ids = parts(host.doc()).filter(p => refs.has(p.ref)).map(p => p.id);
          host.select(ids);
          say(ids.length + " component" + (ids.length === 1 ? "" : "s") + " selected on PCB.");
        });
        const rulesBtn = cbtn("Design Rules…", () => { sctx.close(); host.act?.("rules"); });
        const footFrag = tDoc().createDocumentFragment ? tDoc().createDocumentFragment() : cel("div");
        const footStart = cel("div", null, "ui-split-foot-start"); footStart.append(selectBtn, rulesBtn, status);
        footFrag.append(footStart);

        let current = null, activeClass = null, selectedRef = null, filterQuery = "", pickerOpen = false;
        let mapCanvas = null;
        const say = t => { status.textContent = t || ""; };
        const safe = fn => (...a) => { try { say(""); fn(...a); } catch (e) { say(e.message); } };

        const create = safe(() => {
          const name = input.value.trim();
          if (!name) throw Error("Enter a class name.");
          if (names(host.doc(), host.project()).includes(name)) throw Error("A class named " + name + " already exists.");
          const sel = new Set(host.selection()), refs = parts(host.doc()).filter(p => sel.has(p.id)).map(p => p.ref);
          host.edit(() => set(host.doc(), name, refs), undefined, classFields(host.doc())); input.value = "";
          current = {name, source: "user"}; pickerOpen = !refs.length; paint();
          say(refs.length ? "Created " + name + " with " + refs.length + " selected components." : "Created " + name + ". Add components below.");
        });
        input.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); create(); } };
        sideFoot.append(input, cbtn("New", create));
        side.append(sideList, sideFoot);

        function openRenameDialog(currentName, onCommit) {
          const Shell = globalThis.WaffleShell;
          if (!Shell?.dialog) {
            const to = tWin()?.prompt?.("Rename component class", currentName) ?? globalThis.prompt?.("Rename component class", currentName);
            if (to != null && to !== currentName) onCommit(to.trim());
            return;
          }
          const field = cel("input", null, "ui-field");
          field.type = "text";
          field.value = currentName;
          field.setAttribute("aria-label", "Class name");
          // The library's property row carries its own error line (.ui-prop-error).
          const row = cel("label", null, "ui-prop-row");
          const err = cel("span", "", "ui-prop-error");
          err.setAttribute("role", "status");
          err.hidden = true;
          row.append(cel("span", "Class name"), field, err);
          Shell.dialog({
            title: "Rename component class",
            body: [row],
            doc: tDoc(),
            actions: [
              {label: "Cancel"},
              {label: "Rename", primary: true, run: () => {
                const value = field.value.trim();
                if (!validName(value)) {
                  err.textContent = "Give a class name of 1 to " + MAX_NAME + " characters, without quotes.";
                  err.hidden = false;
                  field.setAttribute("aria-invalid", "true");
                  field.focus();
                  return false;
                }
                try {
                  onCommit(value);
                } catch (e) {
                  err.textContent = e.message;
                  err.hidden = false;
                  field.setAttribute("aria-invalid", "true");
                  field.focus();
                  return false;
                }
              }}
            ]
          });
        }

        const partInfoMap = () => memberInfo(host.doc(), host.defs?.());

        function paintMap() {
          if (closed || !mapCanvas || !mapCanvas.isConnected || mapCanvas.clientWidth === 0) return;
          const board = host.doc(), defs = host.defs?.();
          if (!board || board.kind !== "pcb") return;
          // The stylesheet sets the height (shorter when the tool is narrow): draw at that size.
          const W = Math.max(320, Math.round(mapCanvas.clientWidth || 540)), H = Math.max(72, Math.round(mapCanvas.clientHeight || 118)), dpr = Math.min(2, tWin()?.devicePixelRatio || globalThis.devicePixelRatio || 1);
          if (mapCanvas.width !== Math.round(W * dpr) || mapCanvas.height !== Math.round(H * dpr)) {
            mapCanvas.width = Math.round(W * dpr); mapCanvas.height = Math.round(H * dpr);
          }
          const g = mapCanvas.getContext("2d");
          if (!g) return;
          g.save();
          g.setTransform(dpr, 0, 0, dpr, 0, 0);
          g.fillStyle = "#15191f";
          g.fillRect(0, 0, W, H);

          const boardParts = parts(board), memberSet = new Set(activeClass?.members || []);
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          const grow = (x, y, r = 0) => {
            if (!Number.isFinite(x) || !Number.isFinite(y)) return;
            if (x - r < minX) minX = x - r; if (y - r < minY) minY = y - r;
            if (x + r > maxX) maxX = x + r; if (y + r > maxY) maxY = y + r;
          };
          for (const pt of board.outline || []) grow(pt[0], pt[1], 1);
          for (const p of boardParts) grow(p.x, p.y, 2);
          if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 50; maxY = 25; }
          const bw = Math.max(4, maxX - minX), bh = Math.max(4, maxY - minY);
          const scale = Math.min((W - 28) / bw, (H - 22) / bh);
          const ox = (W - bw * scale) / 2 - minX * scale, oy = (H - bh * scale) / 2 - minY * scale;

          g.save();
          g.translate(ox, oy); g.scale(scale, scale);
          const px = 1 / scale;

          if (board.outline?.length >= 3) {
            g.beginPath();
            board.outline.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
            g.closePath();
            g.fillStyle = "#1c232c"; g.fill();
            g.strokeStyle = "#475569"; g.lineWidth = 1.1 * px; g.stroke();
          }
          g.strokeStyle = "rgba(148,163,184,0.22)"; g.lineWidth = 1.2 * px; g.lineCap = "round"; g.lineJoin = "round";
          for (const it of board.items || []) {
            if (it.kind !== "track") continue;
            const pts = Array.isArray(it.points) && it.points.length >= 2 ? it.points
              : (Number.isFinite(it.x1) && Number.isFinite(it.x2) ? [[it.x1, it.y1], [it.x2, it.y2]] : null);
            if (!pts) continue;
            g.beginPath();
            pts.forEach((pt, i) => i ? g.lineTo(pt[0], pt[1]) : g.moveTo(pt[0], pt[1]));
            g.stroke();
          }
          for (const p of boardParts) {
            const fp = Waffle.placedFootprint(defs, p);
            const rot = (p.rot || 0) * Math.PI / 180, c = Math.cos(rot), s = Math.sin(rot);
            let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            for (const pad of fp?.pads || []) {
              const wx = p.x + pad.x * c - pad.y * s, wy = p.y + pad.x * s + pad.y * c;
              const rw = +(pad.w || pad.size || 0.8) / 2, rh = +(pad.h || pad.size || 0.8) / 2;
              if (wx - rw < x0) x0 = wx - rw; if (wy - rh < y0) y0 = wy - rh;
              if (wx + rw > x1) x1 = wx + rw; if (wy + rh > y1) y1 = wy + rh;
            }
            if (!Number.isFinite(x0)) { x0 = p.x - 1.2; y0 = p.y - 1.2; x1 = p.x + 1.2; y1 = p.y + 1.2; }
            const w = Math.max(x1 - x0 + 0.8, 12 * px), h = Math.max(y1 - y0 + 0.8, 10 * px);
            const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
            const inCls = memberSet.has(p.ref), isSel = p.ref === selectedRef;
            g.fillStyle = inCls ? (isSel ? "rgba(59,130,246,0.44)" : "rgba(59,130,246,0.26)") : "rgba(148,163,184,0.08)";
            g.strokeStyle = inCls ? (isSel ? "#93c5fd" : "#60a5fa") : "rgba(148,163,184,0.28)";
            g.lineWidth = (inCls ? (isSel ? 2.1 : 1.5) : 0.9) * px;
            g.fillRect(cx - w / 2, cy - h / 2, w, h);
            g.strokeRect(cx - w / 2, cy - h / 2, w, h);
            if (p.ref) {
              g.fillStyle = inCls ? "#eff6ff" : "rgba(148,163,184,0.48)";
              g.font = `${inCls ? 700 : 500} ${9 * px}px ui-monospace, Menlo, monospace`;
              g.textAlign = "center"; g.textBaseline = "middle";
              g.fillText(p.ref, cx, cy);
            }
          }
          g.restore();

          const lbl = memberSet.size + " of " + boardParts.length + " parts highlighted";
          g.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          const lw = g.measureText(lbl).width + 24;
          g.fillStyle = "rgba(15,20,27,0.88)";
          g.beginPath(); g.roundRect(W - lw - 10, H - 24, lw, 17, 4); g.fill();
          g.strokeStyle = "rgba(96,165,250,0.38)"; g.lineWidth = 1; g.stroke();
          g.fillStyle = "rgba(59,130,246,0.45)"; g.fillRect(W - lw - 2, H - 18.5, 8, 6);
          g.strokeStyle = "#60a5fa"; g.strokeRect(W - lw - 2, H - 18.5, 8, 6);
          g.fillStyle = "#dbeafe"; g.textAlign = "left"; g.textBaseline = "middle";
          g.fillText(lbl, W - lw + 10, H - 15.2);
          g.restore();
        }
        paintMapFn = paintMap;

        function paint() {
          if (closed) return;
          const board = host.doc();
          if (!board || board.kind !== "pcb") return;
          const rows = list(board, host.project()), boardParts = parts(board);
          headMeta.textContent = rows.length + " class" + (rows.length === 1 ? "" : "es") + " · " + boardParts.length + " part" + (boardParts.length === 1 ? "" : "s");
          const hadSideFocus = sideList.contains(tDoc().activeElement);
          sideList.replaceChildren();
          if (current && !rows.some(r => r.name === current.name && r.source === current.source)) current = null;
          current = current || rows[0] || null;
          activeClass = rows.find(r => r.name === current?.name && r.source === current?.source) || null;
          for (const c of rows) {
            const b = cel("button", null, "ui-row cc-row"); b.type = "button";
            b.setAttribute("role", "option");
            const isSel = activeClass === c;
            b.setAttribute("aria-selected", String(isSel));
            b.tabIndex = isSel ? 0 : -1;
            b.onclick = () => { current = c; selectedRef = null; pickerOpen = false; paint(); };
            const badge = cel("span", SOURCE[c.source] || c.source, "ui-badge");
            if (c.source === "user") badge.dataset.tone = "accent";
            b.append(cel("span", c.name, "cc-row-name"), badge, cel("span", String(c.members.length), "ui-row-meta"));
            sideList.append(b);
          }
          sideList.onkeydown = e => {
            const step = {ArrowDown: 1, ArrowUp: -1}[e.key];
            const edge = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : -1;
            if (!step && edge < 0 || !rows.length) return;
            e.preventDefault();
            const idx = rows.indexOf(activeClass);
            const next = edge >= 0 ? edge : Math.max(0, Math.min(rows.length - 1, idx + step));
            if (rows[next]) { current = rows[next]; selectedRef = null; pickerOpen = false; paint(); sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true}); }
          };
          if (hadSideFocus) sideList.querySelector('[aria-selected="true"]')?.focus({preventScroll: true});
          if (!rows.length) {
            const emp = cel("div", null, "ui-empty"); emp.dataset.centred = "";
            emp.append(cel("p", "No classes yet", "ui-empty-title"), cel("p", "Create a user class below."));
            sideList.append(emp);
          }
          selectBtn.disabled = !activeClass?.members?.length;
          selectBtn.textContent = activeClass?.members?.length ? "Select " + activeClass.members.length + " on PCB" : "Select on PCB";
          paintMain(activeClass);
        }
        paintFn = paint;

        function paintMain(c) {
          disposeSearchQF?.(); disposeSearchQF = null;
          main.replaceChildren();
          mapCanvas = null;
          if (!c) {
            const emp = cel("div", null, "ui-empty"); emp.dataset.centred = "";
            emp.append(cel("p", "No component class selected", "ui-empty-title"), cel("p", "Select a class on the left or create a new user class."));
            main.append(emp);
            return;
          }
          const user = c.source === "user", infoMap = partInfoMap(), memberSet = new Set(c.members);

          // Detail header bar
          const bar = cel("div", null, "ui-manager-bar");
          const barLeft = cel("div", null, "cc-bar-left");
          const srcBadge = cel("span", SOURCE[c.source] || c.source, "ui-badge");
          if (user) srcBadge.dataset.tone = "accent";
          barLeft.append(cel("span", c.name, "cc-detail-title"), srcBadge, cel("code", "InComponentClass('" + c.name + "')", "ui-code"));
          const barActs = cel("div", null, "cc-bar-acts");
          if (user) {
            barActs.append(
              cbtn("Rename…", safe(() => {
                openRenameDialog(c.name, value => {
                  if (value === c.name) return;
                  const doc = host.doc(), project = host.project();
                  // Only another user class blocks the name, as rename() itself decides: a class
                  // generated from a sheet, room or parameter may share it.
                  if (Object.hasOwn(store(doc), value)) throw Error("A class named " + value + " already exists.");
                  const commit = () => {
                    if (closed || host.doc() !== doc || host.project() !== project) return;
                    host.edit(() => rename(doc, c.name, value, project), undefined, classFields(host.doc()));
                    current = {name: value, source: "user"};
                    paint();
                  };
                  if (hasClassScopes(project) && (!globalThis.WaffleProjectRules || !globalThis.WaffleDesignQuery) && globalThis.WaffleLazy)
                    globalThis.WaffleLazy.need("WaffleRules").then(commit).catch(e => say(e.message));
                  else commit();
                });
              }), "quiet", "sm"),
              cbtn("Delete", safe(() => { host.edit(() => remove(host.doc(), c.name), undefined, classFields(host.doc())); current = null; paint(); }), "quiet", "sm")
            );
          } else {
            barActs.append(cbtn("Copy as user class", safe(() => {
              let name = c.name + " copy", n = 2; const taken = new Set(names(host.doc(), host.project()));
              while (taken.has(name)) name = c.name + " copy " + n++;
              host.edit(() => set(host.doc(), name, c.members), undefined, classFields(host.doc())); current = {name, source: "user"}; paint();
            }), "secondary", "sm"));
          }
          bar.append(barLeft, barActs);

          // Live PCB mini-map band
          const mapBand = cel("div", null, "cc-map-band");
          const cadWell = cel("div", null, "ui-cad-well");
          mapCanvas = cel("canvas", null, "cc-canvas");
          mapCanvas.setAttribute("role", "img");
          mapCanvas.setAttribute("aria-label", c.members.length + " highlighted components on PCB");
          cadWell.append(mapCanvas); mapBand.append(cadWell);

          // Filter & add toolbar
          const toolBar = cel("div", null, "ui-manager-bar cc-filter-bar");
          const searchIn = cel("input", null, "ui-field");
          searchIn.type = "search"; searchIn.value = filterQuery;
          searchIn.placeholder = "Filter components…";
          searchIn.setAttribute("aria-label", "Filter class members");
          const searchWrap = globalThis.WaffleUI?.searchField ? WaffleUI.searchField(searchIn, {cls: "cc-search"}) : searchIn;
          toolBar.append(searchWrap);
          if (user) {
            const addBtn = cbtn(pickerOpen ? "Done adding" : "+ Add components…", () => { pickerOpen = !pickerOpen; paintMain(c); });
            if (pickerOpen) addBtn.setAttribute("aria-pressed", "true");
            const addSelBtn = cbtn("Add selected", safe(() => {
              const sel = new Set(host.selection()), refs = parts(host.doc()).filter(p => sel.has(p.id)).map(p => p.ref);
              if (!refs.length) throw Error("Select components on the board first.");
              host.edit(() => add(host.doc(), c.name, refs), undefined, classFields(host.doc())); paint();
            }));
            toolBar.append(addBtn, addSelBtn);
          } else {
            toolBar.append(cel("span", (SOURCE_DESC[c.source] || "Generated class") + " · read-only", "cc-ro-note"));
          }

          // Optional inline component picker (for user classes)
          let picker = null;
          if (user && pickerOpen) {
            picker = cel("div", null, "cc-picker");
            const nonMembers = [...infoMap.keys()].filter(ref => !memberSet.has(ref)).sort(natural);
            const phd = cel("div", null, "cc-picker-hd");
            phd.append(cel("span", "ADD COMPONENTS FROM BOARD (" + nonMembers.length + " AVAILABLE)"));
            const plist = cel("div", null, "cc-picker-list");
            const fillPicker = () => {
              plist.replaceChildren();
              const rawQ = filterQuery.trim(), q = rawQ.toLowerCase();
              const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, host.project?.(), host.doc?.(), {defs: host.defs?.(), revision: host.revision?.(), domain: "parts"}) : null;
              const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
              const shown = nonMembers.filter(ref => {
                if (!q) return true;
                const info = infoMap.get(ref);
                if (useQuery) return qf.matchesPart(info?.part || ref);
                return (ref + " " + (info?.val || "") + " " + (info?.fp || "")).toLowerCase().includes(q);
              });
              if (!shown.length) {
                plist.append(cel("span", nonMembers.length ? "No non-member components match the filter." : "Every board component is already in this class.", "cc-ro-note"));
                return;
              }
              for (const ref of shown.slice(0, 60)) {
                const info = infoMap.get(ref);
                const chip = cbtn("+ " + ref + (info?.val && info.val !== "—" ? " · " + info.val : ""), safe(() => {
                  host.edit(() => add(host.doc(), c.name, [ref]), undefined, classFields(host.doc())); selectedRef = ref; paint();
                }), "secondary", "sm");
                plist.append(chip);
              }
            };
            fillPicker();
            picker.append(phd, plist);
            searchIn._fillPicker = fillPicker;
          }

          // Flush member table
          const wrap = cel("div", null, "ui-manager-table-wrap");
          const renderTable = () => {
            wrap.replaceChildren();
            const rawQ = filterQuery.trim(), q = rawQ.toLowerCase();
            const qf = rawQ ? globalThis.WaffleQueryFilter?.compile?.(rawQ, host.project?.(), host.doc?.(), {defs: host.defs?.(), revision: host.revision?.(), domain: "parts"}) : null;
            const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
            const shown = c.members.filter(ref => {
              if (!q) return true;
              const info = infoMap.get(ref);
              if (useQuery) return qf.matchesPart(info?.part || ref);
              return (ref + " " + (info?.val || "") + " " + (info?.fp || "") + " " + (info?.layer || "")).toLowerCase().includes(q);
            });
            if (!shown.length) {
              const emp = cel("div", null, "ui-empty"); emp.dataset.centred = "";
              emp.append(cel("p", c.members.length ? "No matching components" : "No components in this class", "ui-empty-title"),
                cel("p", c.members.length ? "Try clearing the filter." : (user ? "Use + Add components… or select parts on the PCB and click Add selected." : "No members generated for this class.")));
              wrap.append(emp);
              return;
            }
            const tbl = cel("table", null, "ui-table cc-table"); tbl.dataset.flush = "";
            const thead = cel("thead"), htr = cel("tr");
            const cols = user ? ["Designator", "Value", "Footprint", "Layer", ""] : ["Designator", "Value", "Footprint", "Layer"];
            for (const h of cols) htr.append(cel("th", h));
            thead.append(htr); tbl.append(thead);
            const tbody = cel("tbody");
            for (const ref of shown) {
              const info = infoMap.get(ref) || {val: "—", fp: "—", layer: "—"};
              const tr = cel("tr");
              if (ref === selectedRef) tr.setAttribute("aria-selected", "true");
              tr.onclick = e => {
                if (e.target.closest("button")) return;
                selectedRef = ref;
                for (const row of tbody.children) row.setAttribute("aria-selected", String(row === tr));
                if (info.part) { host.select([info.part.id]); host.redraw?.(); }
                paintMap();
              };
              const refTd = cel("td", null, "cc-mono"); refTd.append(cel("strong", ref));
              tr.append(refTd, cel("td", info.val), cel("td", info.fp, "cc-mono cc-muted"), cel("td", info.layer));
              if (user) {
                const actTd = cel("td");
                const rm = cel("button", null, "ui-icon-button"); rm.type = "button"; rm.dataset.size = "sm";
                rm.setAttribute("aria-label", "Remove " + ref); rm.title = "Remove from class";
                rm.append(cicon("delete"));
                rm.onclick = safe(() => { host.edit(() => removeMembers(host.doc(), c.name, [ref]), undefined, classFields(host.doc())); if (selectedRef === ref) selectedRef = null; paint(); });
                actTd.append(rm);
                tr.append(actTd);
              }
              tbody.append(tr);
            }
            tbl.append(tbody); wrap.append(tbl);
          };
          searchIn.oninput = () => { filterQuery = searchIn.value; renderTable(); searchIn._fillPicker?.(); };
          disposeSearchQF = globalThis.WaffleLazy?.queryFilter?.(searchIn, {domain: "parts", project: () => host.project?.(), doc: () => host.doc?.(), onReady: () => { renderTable(); searchIn._fillPicker?.(); }, onAccept: () => { filterQuery = searchIn.value; renderTable(); searchIn._fillPicker?.(); }});
          renderTable();

          main.append(bar, mapBand, toolBar);
          if (picker) main.append(picker);
          main.append(wrap);
          paintMap();
          (tWin()?.requestAnimationFrame || globalThis.requestAnimationFrame)?.(() => { if (!closed) paintMap(); });
        }

        const onUpdate = () => { if (!closed && host.doc()?.kind === "pcb") paint(); };
        offs = [
          host.on?.("change", onUpdate),
          host.on?.("replace", onUpdate),
          host.on?.("document", onUpdate)
        ];
        paint();
        return {content: body, footer: footFrag};
      },
      onReuse() {
        paintFn?.();
      },
      onHostChange() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) paintMapFn?.(); });
      },
      onResize() {
        const raf = winFn()?.requestAnimationFrame || globalThis.requestAnimationFrame;
        raf?.(() => { if (!closed) paintMapFn?.(); });
      },
      onClose() {
        closed = true;
        disposeSearchQF?.(); disposeSearchQF = null;
        offs.forEach(f => f?.());
        offs = [];
        paintFn = null;
        paintMapFn = null;
        host.redraw?.();
      }
    });
  }

  // ------------------------------------------------------------------ install
  let installed = false;
  function install(host) {
    H = host;
    host.registerAction("component-classes", () => open(host));
    if (installed) return;
    installed = true;
    globalThis.WaffleNavCommon?.menuItem?.("design", "component-classes", "Classes…", {after: "constraints", scope: "pcb"});
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once: true});

  return Object.freeze({validate, list, map, names, has, classesOf, set, add, removeMembers, remove, rename, renameRefs, headless,
    allows, setFilter, filterValue, filterControl, open, install, paramClasses, memberInfo});
})();
