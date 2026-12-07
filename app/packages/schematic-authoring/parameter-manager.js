"use strict";
// Project-wide Parameter Manager (Tools › Parameter Manager…): edit component, sheet and
// project parameters across all schematic sheets in a staged spreadsheet, review every
// addition/modification/removal in a Change Preview tab, and commit in a single undo step.
globalThis.WaffleParameterManager = (() => {
  const COMMENT = "Comment";
  const SHEET_DEFAULTS = ["Title", "DocumentNumber", "Revision", "DrawnBy", "CompanyName", "Scale"];
  const natural = (a, b) => globalThis.WaffleBOM?.naturalCompare
    ? WaffleBOM.naturalCompare(a, b)
    : String(a ?? "").localeCompare(String(b ?? ""), undefined, {numeric: true});
  const rawVal = v => v && typeof v === "object" ? String(v.value ?? "") : v == null ? "" : String(v);
  const bagEntries = bag => !bag || typeof bag !== "object" ? []
    : Array.isArray(bag) ? bag.filter(r => r && typeof r.name === "string").map(r => [r.name, r])
    : Object.entries(bag);

  function readPartParams(part, def) {
    const own = new Map(bagEntries(part.parameters));
    const lib = new Map(bagEntries(def?.parameters));
    const out = new Map();
    const names = new Set([...lib.keys(), ...own.keys()]);
    for (const k of names) {
      if (!k || /^(DESIGNATOR|COMMENT)$/i.test(k)) continue;
      const hasOwn = own.has(k);
      out.set(k, {
        value: hasOwn ? rawVal(own.get(k)) : rawVal(lib.get(k)),
        own: hasOwn,
        inherited: !hasOwn && lib.has(k),
        libValue: lib.has(k) ? rawVal(lib.get(k)) : undefined,
        show: part.paramShow?.[k] === true
      });
    }
    return out;
  }

  function writePartParam(part, k, value) {
    if (Array.isArray(part.parameters)) {
      const idx = part.parameters.findIndex(r => r && r.name === k);
      if (idx >= 0) part.parameters[idx] = {...part.parameters[idx], value};
      else part.parameters.push({name: k, value});
    } else {
      const prev = part.parameters?.[k];
      part.parameters = {...part.parameters, [k]: prev && typeof prev === "object" ? {...prev, value} : value};
    }
  }

  function deletePartParam(part, k) {
    if (Array.isArray(part.parameters)) {
      part.parameters = part.parameters.filter(r => !r || r.name !== k);
      if (!part.parameters.length) delete part.parameters;
    } else if (part.parameters && Object.hasOwn(part.parameters, k)) {
      const next = {...part.parameters};
      delete next[k];
      if (Object.keys(next).length) part.parameters = next; else delete part.parameters;
    }
    if (part.paramShow && Object.hasOwn(part.paramShow, k)) {
      const nextShow = {...part.paramShow};
      delete nextShow[k];
      if (Object.keys(nextShow).length) part.paramShow = nextShow; else delete part.paramShow;
    }
  }

  // Build a staged editing session without mutating `project`.
  function createSession(project, opts = {}) {
    const scope = ["parts", "selected", "documents", "project"].includes(opts.scope) ? opts.scope : "parts";
    const defs = opts.defs || new Map((project?.library || []).map(d => [d.id, d]));
    const selectedSet = opts.selectedIds ? new Set(opts.selectedIds) : null;
    const activeDocId = opts.docId || null;
    const sheets = (project?.documents || []).filter(d => d.kind === "schematic");
    const rows = [];
    const colSet = new Set();

    if (scope === "parts" || scope === "selected") {
      colSet.add(COMMENT);
      for (const doc of sheets) {
        if (scope === "selected" && activeDocId && doc.id !== activeDocId) continue;
        const masked = globalThis.WaffleSchObjects?.maskedIds?.(doc, defs);
        for (const item of doc.items) {
          if (item.kind !== "part" || masked?.has(item.id)) continue;
          if (scope === "selected" && selectedSet && !selectedSet.has(item.id)) continue;
          const def = defs.get(item.def);
          const params = readPartParams(item, def);
          for (const k of params.keys()) colSet.add(k);
          rows.push({
            key: doc.id + ":" + item.id, kind: "part", doc, docId: doc.id, sheet: doc.name || "",
            item, def, target: item.ref || item.id, symbol: def?.name || "",
            baseComment: String(item.value ?? ""), params
          });
        }
      }
      rows.sort((a, b) => natural(a.sheet, b.sheet) || natural(a.target, b.target));
    } else if (scope === "documents") {
      for (const k of SHEET_DEFAULTS) colSet.add(k);
      for (const doc of sheets) {
        const params = new Map();
        for (const [k, v] of bagEntries(doc.parameters)) {colSet.add(k); params.set(k, {value: rawVal(v), own: true, inherited: false, show: false});}
        for (const [k, v] of bagEntries(doc.sheet?.params)) {colSet.add(k); params.set(k, {value: rawVal(v), own: true, inherited: false, show: false});}
        rows.push({key: doc.id, kind: "document", doc, docId: doc.id, sheet: doc.name || "", target: doc.name || doc.id, symbol: "", params});
      }
    } else {
      const params = new Map();
      for (const [k, v] of bagEntries(project?.parameters)) {colSet.add(k); params.set(k, {value: rawVal(v), own: true, inherited: false, show: false});}
      for (const k of SHEET_DEFAULTS) colSet.add(k);
      rows.push({key: "project", kind: "project", doc: null, docId: null, sheet: "Project", target: project?.name || "Project", symbol: "", params});
    }

    const byKey = new Map(rows.map(r => [r.key, r]));
    // staged: Map<rowKey, Map<paramName, {op:"set"|"remove", value?:string, show?:boolean}>>
    const staged = new Map();
    const declined = new Set();
    const changeId = (rowKey, param, kind) => rowKey + "\0" + param + "\0" + kind;

    function baseOf(row, param) {
      if (row.kind === "part" && param === COMMENT) return {exists: true, own: true, inherited: false, value: row.baseComment, show: row.item.showValue !== false};
      const e = row.params.get(param);
      return e ? {exists: true, own: e.own, inherited: e.inherited, libValue: e.libValue, value: e.value, show: e.show}
        : {exists: false, own: false, inherited: false, value: "", show: false};
    }

    function ensureRowMap(rowKey) {
      let m = staged.get(rowKey);
      if (!m) {m = new Map(); staged.set(rowKey, m);}
      return m;
    }

    function currentCell(rowKey, param) {
      const row = byKey.get(rowKey);
      if (!row) return {value: "", exists: false, inherited: false, show: false, state: null};
      const base = baseOf(row, param);
      const ed = staged.get(rowKey)?.get(param);
      if (!ed) return {...base, state: null};
      if (ed.op === "remove") {
        const reverts = base.inherited ? false : base.libValue !== undefined;
        return {value: reverts ? base.libValue : "", exists: reverts, own: false, inherited: reverts, show: false, state: base.own ? "remove" : null};
      }
      const nextVal = ed.value !== undefined ? ed.value : base.value;
      const nextShow = ed.show !== undefined ? ed.show : base.show;
      const valChanged = ed.value !== undefined && (nextVal !== base.value || (!base.own && !base.inherited && nextVal !== ""));
      const state = valChanged ? (base.exists ? "modify" : "add") : (ed.show !== undefined && nextShow !== base.show ? "visibility" : null);
      return {value: nextVal, exists: true, own: true, inherited: false, show: nextShow, state};
    }

    function pruneIfClean(rowKey, param) {
      const row = byKey.get(rowKey), m = staged.get(rowKey), ed = m?.get(param);
      if (!row || !ed) return;
      const base = baseOf(row, param);
      const valNoop = ed.op === "set" && (ed.value === undefined
        || ((base.own || base.inherited) && ed.value === base.value)
        || (!base.exists && ed.value === ""));
      const remNoop = ed.op === "remove" && !base.own;
      const showNoop = ed.show === undefined || ed.show === base.show;
      if ((ed.op === "set" && valNoop && showNoop) || remNoop) {
        m.delete(param);
        if (!m.size) staged.delete(rowKey);
      }
    }

    function set(rowKey, param, value) {
      const row = byKey.get(rowKey);
      if (!row || !param) return false;
      colSet.add(param);
      const m = ensureRowMap(rowKey), prev = m.get(param);
      m.set(param, {op: "set", value: String(value ?? ""), ...(prev?.show !== undefined ? {show: prev.show} : {})});
      declined.delete(changeId(rowKey, param, "value"));
      pruneIfClean(rowKey, param);
      return true;
    }

    function remove(rowKey, param) {
      const row = byKey.get(rowKey);
      if (!row || !param || (row.kind === "part" && param === COMMENT)) return false;
      const base = baseOf(row, param);
      const m = ensureRowMap(rowKey);
      if (!base.own) {m.delete(param); if (!m.size) staged.delete(rowKey); return true;}
      m.set(param, {op: "remove"});
      declined.delete(changeId(rowKey, param, "value"));
      return true;
    }

    function setShow(rowKey, param, show) {
      const row = byKey.get(rowKey);
      if (!row || row.kind !== "part" || !param || param === COMMENT) return false;
      colSet.add(param);
      const m = ensureRowMap(rowKey), prev = m.get(param);
      if (prev?.op === "remove") return false;
      m.set(param, {op: "set", ...(prev?.value !== undefined ? {value: prev.value} : {}), show: !!show});
      declined.delete(changeId(rowKey, param, "show"));
      pruneIfClean(rowKey, param);
      return true;
    }

    const pickRows = rowKeys => {
      if (!rowKeys) return rows;
      const set = rowKeys instanceof Set ? rowKeys : new Set(rowKeys);
      return rows.filter(r => set.has(r.key));
    };

    function addColumn(param, {initialValue = "", rowKeys = null, show = false} = {}) {
      const name = String(param || "").trim();
      if (!name || /^(DESIGNATOR|COMMENT)$/i.test(name)) return false;
      colSet.add(name);
      if (initialValue !== "" || show) {
        for (const r of pickRows(rowKeys)) {
          if (initialValue !== "") set(r.key, name, initialValue);
          if (show && r.kind === "part") setShow(r.key, name, true);
        }
      }
      return true;
    }

    function removeColumn(param, rowKeys = null) {
      if (!param || param === COMMENT) return 0;
      let n = 0;
      for (const r of pickRows(rowKeys)) if (remove(r.key, param)) n++;
      return n;
    }

    function renameColumn(oldName, newName, rowKeys = null) {
      const next = String(newName || "").trim();
      if (!oldName || !next || oldName === next || oldName === COMMENT || /^(DESIGNATOR|COMMENT)$/i.test(next)) return 0;
      colSet.add(next);
      let n = 0;
      for (const r of pickRows(rowKeys)) {
        const cur = currentCell(r.key, oldName);
        if (!cur.exists) continue;
        set(r.key, next, cur.value);
        if (cur.show && r.kind === "part") setShow(r.key, next, true);
        remove(r.key, oldName);
        n++;
      }
      return n;
    }

    function fillColumn(param, value, rowKeys = null) {
      if (!param) return 0;
      let n = 0;
      for (const r of pickRows(rowKeys)) if (set(r.key, param, value)) n++;
      return n;
    }

    function findReplace(param, find, replace, {regex = false, caseSensitive = false, rowKeys = null} = {}) {
      if (!find) return 0;
      const re = regex ? new RegExp(find, caseSensitive ? "g" : "gi") : null;
      const needle = caseSensitive ? find : find.toLowerCase();
      const targetCols = param ? [param] : columns();
      let n = 0;
      for (const r of pickRows(rowKeys)) {
        for (const col of targetCols) {
          const cur = currentCell(r.key, col);
          if (!cur.exists && !cur.value) continue;
          const before = cur.value;
          let after;
          if (re) after = before.replace(re, replace);
          else if (caseSensitive) after = before.split(find).join(replace);
          else {
            const low = before.toLowerCase();
            let out = "", pos = 0, idx;
            while ((idx = low.indexOf(needle, pos)) >= 0) {out += before.slice(pos, idx) + replace; pos = idx + needle.length;}
            after = out + before.slice(pos);
          }
          if (after !== before) {set(r.key, col, after); n++;}
        }
      }
      return n;
    }

    function preview() {
      const changes = [];
      const summary = {total: 0, accepted: 0, add: 0, modify: 0, remove: 0, visibility: 0};
      for (const row of rows) {
        const m = staged.get(row.key);
        if (!m) continue;
        for (const [param, ed] of m) {
          const base = baseOf(row, param);
          if (ed.op === "remove") {
            if (!base.own) continue;
            const id = changeId(row.key, param, "value"), accepted = !declined.has(id);
            const after = base.libValue !== undefined ? base.libValue + " (library)" : "";
            changes.push({id, kind: "value", accepted, rowKey: row.key, docId: row.docId, sheet: row.sheet, target: row.target, param, action: "remove", before: base.value, after});
            summary.total++; summary.remove++; if (accepted) summary.accepted++;
            continue;
          }
          if (ed.value !== undefined && (ed.value !== base.value || (!base.own && !base.inherited))) {
            const action = base.exists ? "modify" : "add";
            const id = changeId(row.key, param, "value"), accepted = !declined.has(id);
            changes.push({id, kind: "value", accepted, rowKey: row.key, docId: row.docId, sheet: row.sheet, target: row.target, param, action, before: base.exists ? base.value : "", after: ed.value});
            summary.total++; summary[action]++; if (accepted) summary.accepted++;
          }
          if (ed.show !== undefined && ed.show !== base.show) {
            const id = changeId(row.key, param, "show"), accepted = !declined.has(id);
            changes.push({id, kind: "show", accepted, rowKey: row.key, docId: row.docId, sheet: row.sheet, target: row.target, param, action: "visibility", before: base.show ? "Visible" : "Hidden", after: ed.show ? "Visible" : "Hidden"});
            summary.total++; summary.visibility++; if (accepted) summary.accepted++;
          }
        }
      }
      return {changes, summary};
    }

    function setAccepted(id, on) {if (on) declined.delete(id); else declined.add(id);}
    function setAllAccepted(on) {
      declined.clear();
      if (!on) for (const c of preview().changes) declined.add(c.id);
    }
    function revertAll() {staged.clear(); declined.clear();}
    function columns() {
      const list = [...colSet];
      return list.sort((a, b) => (a === COMMENT ? -1 : b === COMMENT ? 1 : natural(a, b)));
    }

    function apply({acceptedOnly = true} = {}) {
      const plan = preview().changes.filter(c => !acceptedOnly || c.accepted);
      const touchedByDoc = new Map(), docFields = new Map();
      let projectTouched = false, applied = 0;
      const touchItem = (doc, item) => {
        if (!doc || !item) return;
        let s = touchedByDoc.get(doc); if (!s) touchedByDoc.set(doc, s = new Set());
        s.add(item);
      };
      const touchField = (doc, f) => {
        let s = docFields.get(doc); if (!s) docFields.set(doc, s = new Set());
        s.add(f);
      };
      for (const c of plan) {
        const row = byKey.get(c.rowKey); if (!row) continue;
        if (row.kind === "part") {
          if (c.param === COMMENT && c.kind === "value") {
            row.item.value = c.after;
          } else if (c.action === "remove") {
            deletePartParam(row.item, c.param);
          } else if (c.kind === "value") {
            writePartParam(row.item, c.param, c.after);
          } else if (c.kind === "show") {
            const on = c.after === "Visible";
            row.item.paramShow = {...row.item.paramShow};
            if (on) {
              row.item.paramShow[c.param] = true;
              const own = new Map(bagEntries(row.item.parameters));
              if (!own.has(c.param)) writePartParam(row.item, c.param, baseOf(row, c.param).value);
            } else {
              delete row.item.paramShow[c.param];
              if (!Object.keys(row.item.paramShow).length) delete row.item.paramShow;
            }
          }
          touchItem(row.doc, row.item);
          applied++;
        } else if (row.kind === "document") {
          row.doc.sheet = row.doc.sheet && typeof row.doc.sheet === "object" ? row.doc.sheet : {};
          row.doc.sheet.params = row.doc.sheet.params && typeof row.doc.sheet.params === "object" ? {...row.doc.sheet.params} : {};
          if (c.action === "remove") {
            delete row.doc.sheet.params[c.param];
            if (row.doc.parameters && Object.hasOwn(row.doc.parameters, c.param)) {
              delete row.doc.parameters[c.param];
              if (!Object.keys(row.doc.parameters).length) delete row.doc.parameters;
              touchField(row.doc, "parameters");
            }
          } else {
            row.doc.sheet.params[c.param] = c.after;
            if (row.doc.parameters && Object.hasOwn(row.doc.parameters, c.param)) {
              row.doc.parameters[c.param] = c.after;
              touchField(row.doc, "parameters");
            }
          }
          if (!Object.keys(row.doc.sheet.params).length) delete row.doc.sheet.params;
          touchField(row.doc, "sheet");
          applied++;
        } else {
          project.parameters = project.parameters && typeof project.parameters === "object" && !Array.isArray(project.parameters) ? {...project.parameters} : {};
          if (c.action === "remove") delete project.parameters[c.param];
          else project.parameters[c.param] = c.after;
          if (!Object.keys(project.parameters).length) delete project.parameters;
          projectTouched = true;
          applied++;
        }
      }
      const touchedScopes = [];
      for (const [doc, set] of touchedByDoc) touchedScopes.push({doc, items: [...set]});
      for (const [doc, set] of docFields) touchedScopes.push({doc, items: [], fields: [...set]});
      if (projectTouched) touchedScopes.push({fields: ["parameters"]});
      return {applied, touchedScopes};
    }

    return {scope, rows, columns, currentCell, set, remove, setShow, addColumn, removeColumn, renameColumn, fillColumn, findReplace, preview, setAccepted, setAllAccepted, revertAll, apply};
  }

  // ------------------------------------------------------------------ UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const ACTION_LABELS = {add: "Add", modify: "Modify", remove: "Remove", visibility: "Visibility"};
  const ACTION_TONES = {add: "success", modify: "info", remove: "danger", visibility: "warning"};

  async function open(host, opts = {}) {
    const project = host?.project?.();
    if (!project) return null;
    const K = globalThis.WaffleUIKit || (globalThis.WaffleLazy ? await WaffleLazy.need("WaffleUIKit") : null);
    const btn = (label, o = {}) => K?.button ? K.button(label, o)
      : globalThis.WaffleUI?.nativeButton ? WaffleUI.nativeButton(label, null, null, o.title, o)
        : WaffleNavCommon.actionButton(label, o.run, "ui-button");
    const makeEmpty = (titleText, bodyText, actions = []) => K?.empty
      ? K.empty({title: titleText, text: bodyText, actions, centred: true})
      : (() => {
        const d = el("div", null, "ui-empty"); d.dataset.centred = "";
        d.append(el("p", titleText, "ui-empty-title"), el("p", bodyText));
        if (actions.length) { const a = el("div", null, "ui-empty-actions"); a.append(...actions); d.append(a); }
        return d;
      })();

    let scope = opts.scope || "parts", view = "edit", filterText = "";
    let session = createSession(project, {scope, defs: host.defs?.(), docId: host.doc?.()?.id, selectedIds: host.selection?.()});
    const pickedRows = new Set();
    let visibleRows = [], curCols = [], curColsSig = "", searchTimer = 0;

    const dlg = el("dialog", null, "ui-dialog work-dialog pm-dialog");
    dlg.dataset.grid = "";
    dlg.setAttribute("aria-label", "Parameter Manager");
    const head = el("div", null, "pm-head");
    const title = el("h2", "Parameter Manager", "ui-sheet-title");
    const scopeSel = el("select", null, "ui-field ui-compact-field");
    scopeSel.setAttribute("aria-label", "Parameter scope");
    for (const [v, t] of [["parts", "All components"], ["selected", "Selected components"], ["documents", "Sheet parameters"], ["project", "Project parameters"]]) scopeSel.add(new Option(t, v));
    scopeSel.value = scope;
    const tabStrip = el("div", null, "ui-tabs");
    tabStrip.setAttribute("role", "tablist");
    tabStrip.setAttribute("aria-label", "Parameter Manager view");
    tabStrip.dataset.boxed = "";
    const editTab = el("button", "Parameters", "ui-tab"); editTab.type = "button"; editTab.setAttribute("role", "tab"); editTab.setAttribute("aria-selected", "true"); editTab.tabIndex = 0;
    const previewTab = el("button", null, "ui-tab"); previewTab.type = "button"; previewTab.setAttribute("role", "tab"); previewTab.setAttribute("aria-selected", "false"); previewTab.tabIndex = -1;
    const previewCount = el("span", "0", "ui-count");
    previewTab.append("Change preview ", previewCount);
    tabStrip.append(editTab, previewTab);
    head.append(title, scopeSel, tabStrip);

    const toolbar = el("div", null, "ui-sheet-toolbar pm-toolbar");
    const applyFilter = val => {
      filterText = String(val || "").trim().toLowerCase();
      renderEdit();
    };
    const scheduleFilter = val => {
      if (searchTimer) clearTimeout(searchTimer);
      if (!val) { searchTimer = 0; applyFilter(""); return; }
      searchTimer = setTimeout(() => { searchTimer = 0; applyFilter(val); }, 120);
    };
    const searchWrap = K?.search
      ? K.search({placeholder: "Filter rows…", label: "Filter rows", onInput: scheduleFilter})
      : (() => {
        const w = el("div", null, "ui-search"), inp = el("input", null, "ui-field");
        inp.type = "search"; inp.placeholder = "Filter rows…"; inp.setAttribute("aria-label", "Filter rows"); inp.spellcheck = false;
        inp.addEventListener("input", () => scheduleFilter(inp.value));
        w.append(inp);
        return Object.assign(w, {input: inp, setCount() {}});
      })();
    const search = searchWrap.input;
    search.spellcheck = false;
    searchWrap.classList.add("pm-search");

    const addColInput = el("input", null, "ui-field ui-compact-field");
    addColInput.type = "text"; addColInput.placeholder = "New parameter…"; addColInput.setAttribute("aria-label", "New parameter name"); addColInput.spellcheck = false;
    const runAddColumn = () => {
      const name = addColInput.value.trim();
      if (!name) {
        addColInput.setAttribute("aria-invalid", "true");
        status.textContent = "Enter a parameter name.";
        addColInput.focus();
        return;
      }
      if (/^(DESIGNATOR|COMMENT)$/i.test(name)) {
        addColInput.setAttribute("aria-invalid", "true");
        status.textContent = "Designator and Comment are built-in columns.";
        addColInput.focus();
        return;
      }
      addColInput.removeAttribute("aria-invalid");
      if (session.addColumn(name)) { addColInput.value = ""; render(); }
    };
    addColInput.addEventListener("input", () => addColInput.removeAttribute("aria-invalid"));
    addColInput.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); runAddColumn(); } });
    const addColBtn = btn("Add column", {size: "sm", run: runAddColumn});

    const fillColSel = el("select", null, "ui-field ui-compact-field"); fillColSel.setAttribute("aria-label", "Column to fill");
    const fillVal = el("input", null, "ui-field ui-compact-field"); fillVal.type = "text"; fillVal.placeholder = "Fill value"; fillVal.setAttribute("aria-label", "Fill value"); fillVal.spellcheck = false;
    const runFill = () => {
      if (!fillColSel.value) return;
      const targets = pickedRows.size ? [...pickedRows] : visibleRows.map(r => r.key);
      if (!targets.length) return;
      session.fillColumn(fillColSel.value, fillVal.value, targets);
      render();
    };
    fillVal.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); runFill(); } });
    const fillBtn = btn("Fill", {size: "sm", run: runFill});
    const revertBtn = btn("Revert all", {variant: "quiet", size: "sm", run: () => { session.revertAll(); render(); }});
    toolbar.append(searchWrap, addColInput, addColBtn, el("span", null, "ui-toolbar-spacer"), fillColSel, fillVal, fillBtn, revertBtn);

    const bodyWrap = el("div", null, "ui-sheet-body pm-body");
    const editWrap = el("div", null, "ui-sheet-wrap ui-sheet-fields pm-grid-wrap");
    const editTable = el("table", null, "ui-sheet-grid pm-table"), editHead = el("thead"), editBody = el("tbody");
    editTable.append(editHead, editBody);
    const editEmptyHost = el("div", null, "pm-empty-host"); editEmptyHost.hidden = true;
    editWrap.append(editTable, editEmptyHost);

    const previewWrap = el("div", null, "ui-sheet-wrap pm-preview-wrap");
    previewWrap.hidden = true;
    const previewTable = el("table", null, "ui-sheet-grid pm-table"), previewHead = el("thead"), previewBody = el("tbody");
    previewTable.append(previewHead, previewBody);
    const previewEmptyHost = el("div", null, "pm-empty-host"); previewEmptyHost.hidden = true;
    previewWrap.append(previewTable, previewEmptyHost);
    bodyWrap.append(editWrap, previewWrap);

    const foot = el("div", null, "ui-dialog-actions pm-foot");
    const status = el("span", "", "ui-dialog-status pm-status");
    status.setAttribute("role", "status");
    const closeBtn = btn("Cancel", {run: () => dlg.close()});
    const applyBtn = btn("Apply changes", {variant: "primary", run: commit});
    foot.append(status, el("span", null, "ui-toolbar-spacer"), closeBtn, applyBtn);

    let selAll = null, previewAll = null;

    function syncSelAll() {
      if (!selAll) return;
      let checkedCount = 0;
      for (const r of visibleRows) if (pickedRows.has(r.key)) checkedCount++;
      selAll.disabled = visibleRows.length === 0;
      selAll.checked = visibleRows.length > 0 && checkedCount === visibleRows.length;
      selAll.indeterminate = checkedCount > 0 && checkedCount < visibleRows.length;
    }

    function commit() {
      const p = session.preview();
      if (!p.summary.accepted) { dlg.close(); return; }
      let res = null;
      host.edit(() => { res = session.apply({acceptedOnly: true}); }, "Parameter Manager", () => res?.touchedScopes || []);
      host.info?.("Applied " + (res?.applied || 0) + " parameter change" + (res?.applied === 1 ? "" : "s") + " (one undo step).");
      dlg.close();
    }

    function setTab(next) {
      view = next;
      editTab.setAttribute("aria-selected", String(view === "edit"));
      editTab.tabIndex = view === "edit" ? 0 : -1;
      previewTab.setAttribute("aria-selected", String(view === "preview"));
      previewTab.tabIndex = view === "preview" ? 0 : -1;
      editWrap.hidden = view !== "edit";
      previewWrap.hidden = view !== "preview";
      toolbar.hidden = view !== "edit";
      render();
    }
    editTab.onclick = () => setTab("edit");
    previewTab.onclick = () => setTab("preview");
    scopeSel.onchange = async () => {
      if (scopeSel.value === scope) return;
      if (session.preview().summary.total > 0 && globalThis.WaffleShell?.confirm) {
        const ok = await globalThis.WaffleShell.confirm("Discard staged parameter changes and switch scope?", {
          title: "Discard changes", confirmLabel: "Discard", danger: true
        });
        if (!ok) { scopeSel.value = scope; return; }
      }
      scope = scopeSel.value;
      pickedRows.clear();
      session = createSession(project, {scope, defs: host.defs?.(), docId: host.doc?.()?.id, selectedIds: host.selection?.()});
      render();
    };

    function syncSummary() {
      const {summary} = session.preview();
      previewCount.textContent = String(summary.total);
      previewCount.dataset.tone = summary.total ? "accent" : "";
      applyBtn.disabled = summary.accepted === 0;
      revertBtn.disabled = summary.total === 0;
      status.textContent = summary.total
        ? summary.accepted + " of " + summary.total + " change" + (summary.total === 1 ? "" : "s") + " staged (" +
          [summary.add && summary.add + " added", summary.modify && summary.modify + " modified", summary.remove && summary.remove + " removed", summary.visibility && summary.visibility + " visibility"].filter(Boolean).join(" · ") + ")"
        : session.rows.length + " target" + (session.rows.length === 1 ? "" : "s") + " · no pending changes";
    }

    function paintEditRow(tr, r, idx) {
      tr.className = idx % 2 ? "odd" : "";
      const isPart = scope === "parts" || scope === "selected";
      if (tr._pmKey === r.key && tr._pmSig === curColsSig) {
        if (tr._pmCb) tr._pmCb.checked = pickedRows.has(r.key);
        const cells = tr._pmCells;
        if (cells) {
          for (let ci = 0; ci < curCols.length; ci++) {
            const c = curCols[ci], cell = session.currentCell(r.key, c), entry = cells[ci];
            if (cell.state) entry.td.dataset.staged = cell.state; else delete entry.td.dataset.staged;
            if (document.activeElement !== entry.input) entry.input.value = cell.value;
            entry.input.classList.toggle("pm-inherited", !!cell.inherited);
          }
        }
        return;
      }
      tr._pmKey = r.key;
      tr._pmSig = curColsSig;
      tr.replaceChildren();
      const td0 = el("td", null, "pm-check-col"), cb = el("input", null, "ui-checkbox");
      cb.type = "checkbox"; cb.checked = pickedRows.has(r.key); cb.setAttribute("aria-label", "Select " + r.target);
      cb.onchange = () => {
        if (cb.checked) pickedRows.add(r.key); else pickedRows.delete(r.key);
        syncSelAll();
      };
      td0.append(cb); tr.append(td0);
      tr._pmCb = cb;
      tr.append(el("td", scope === "project" ? r.target : r.sheet));
      if (isPart) tr.append(el("td", r.target), el("td", r.symbol));
      const cells = [];
      for (const c of curCols) {
        const cell = session.currentCell(r.key, c);
        const td = el("td");
        if (cell.state) td.dataset.staged = cell.state;
        const input = el("input", null, cell.inherited ? "pm-inherited" : "");
        input.type = "text"; input.value = cell.value; input.spellcheck = false;
        input.setAttribute("aria-label", r.target + " " + c);
        input.onchange = () => {
          const cur = session.currentCell(r.key, c);
          if (input.value === "" && c !== COMMENT && cur.own) session.remove(r.key, c);
          else session.set(r.key, c, input.value);
          syncSummary();
          const updated = session.currentCell(r.key, c);
          input.value = updated.value;
          if (updated.state) td.dataset.staged = updated.state; else delete td.dataset.staged;
          input.classList.toggle("pm-inherited", !!updated.inherited);
        };
        td.append(input); tr.append(td);
        cells.push({td, input});
      }
      tr._pmCells = cells;
    }

    const editColCount = () => 1 + (scope === "parts" || scope === "selected" ? 3 : 1) + curCols.length;
    const editWindow = globalThis.WaffleWindowedTable
      ? WaffleWindowedTable(editWrap, editBody, editColCount, paintEditRow, {rowHeight: 28, overscan: 8, editable: true})
      : null;

    function paintPreviewRow(tr, c, idx) {
      tr.className = idx % 2 ? "odd" : "";
      tr.replaceChildren();
      const td0 = el("td", null, "pm-check-col"), cb = el("input", null, "ui-checkbox");
      cb.type = "checkbox"; cb.checked = c.accepted; cb.setAttribute("aria-label", "Accept change on " + c.target + " " + c.param);
      cb.onchange = () => {
        session.setAccepted(c.id, cb.checked);
        c.accepted = cb.checked;
        syncPreviewAll();
        syncSummary();
      };
      td0.append(cb);
      const badge = el("span", ACTION_LABELS[c.action] || c.action, "ui-badge");
      badge.dataset.tone = ACTION_TONES[c.action] || "info";
      const tdAct = el("td"); tdAct.append(badge);
      tr.append(td0, el("td", c.sheet), el("td", c.target), el("td", c.param), tdAct, el("td", c.before || "—"), el("td", c.after || "—"));
    }
    const previewWindow = globalThis.WaffleWindowedTable
      ? WaffleWindowedTable(previewWrap, previewBody, () => 7, paintPreviewRow, {rowHeight: 26, overscan: 8})
      : null;
    let previewRows = [];
    function syncPreviewAll() {
      if (!previewAll) return;
      const acceptedCount = previewRows.filter(c => c.accepted).length;
      previewAll.disabled = previewRows.length === 0;
      previewAll.checked = previewRows.length > 0 && acceptedCount === previewRows.length;
      previewAll.indeterminate = acceptedCount > 0 && acceptedCount < previewRows.length;
    }

    function renderEdit() {
      const cols = session.columns();
      const nextSig = scope + "|" + cols.join("\0");
      const colsChanged = nextSig !== curColsSig;
      curCols = cols;
      curColsSig = nextSig;

      const prevCol = fillColSel.value;
      fillColSel.replaceChildren(...cols.map(c => new Option(c, c)));
      if (cols.includes(prevCol)) fillColSel.value = prevCol;

      if (colsChanged || !editHead.firstChild) {
        const hr = el("tr");
        selAll = el("input", null, "ui-checkbox"); selAll.type = "checkbox"; selAll.setAttribute("aria-label", "Select visible rows");
        selAll.onchange = () => {
          for (const r of visibleRows) {
            if (selAll.checked) pickedRows.add(r.key); else pickedRows.delete(r.key);
          }
          for (const tr of editBody.children) if (tr._pmCb && tr._pmKey) tr._pmCb.checked = pickedRows.has(tr._pmKey);
          syncSelAll();
        };
        const th0 = el("th", null, "pm-check-col"); th0.scope = "col"; th0.append(selAll); hr.append(th0);
        for (const h of [scope === "project" ? "Target" : "Sheet", ...(scope === "parts" || scope === "selected" ? ["Designator", "Symbol"] : [])]) {
          const th = el("th", h); th.scope = "col"; hr.append(th);
        }
        for (const c of cols) { const th = el("th", c); th.scope = "col"; hr.append(th); }
        editHead.replaceChildren(hr);
      }

      visibleRows = filterText ? session.rows.filter(r =>
        r.sheet.toLowerCase().includes(filterText) || r.target.toLowerCase().includes(filterText) || r.symbol.toLowerCase().includes(filterText) ||
        cols.some(c => session.currentCell(r.key, c).value.toLowerCase().includes(filterText))) : session.rows;
      searchWrap.setCount(filterText ? visibleRows.length + " / " + session.rows.length : "");
      syncSelAll();

      if (!visibleRows.length) {
        editTable.hidden = true;
        editEmptyHost.hidden = false;
        const emptyActions = filterText ? [btn("Clear filter", {size: "sm", run: () => { search.value = ""; applyFilter(""); search.focus(); }})] : [];
        editEmptyHost.replaceChildren(makeEmpty(
          filterText ? "No matching rows" : "No targets in this scope",
          filterText ? "Try a different filter or clear the search box." : "Switch scope or place schematic components to edit their parameters.",
          emptyActions
        ));
        if (editWindow) editWindow.refresh([]); else editBody.replaceChildren();
        return;
      }
      editTable.hidden = false;
      editEmptyHost.hidden = true;
      if (editWindow) {
        editWindow.refresh(visibleRows);
      } else {
        const frag = document.createDocumentFragment();
        visibleRows.forEach((r, idx) => { const tr = el("tr"); paintEditRow(tr, r, idx); frag.append(tr); });
        editBody.replaceChildren(frag);
      }
    }

    function renderPreview() {
      previewRows = session.preview().changes;
      const hr = el("tr");
      previewAll = el("input", null, "ui-checkbox"); previewAll.type = "checkbox"; previewAll.setAttribute("aria-label", "Accept all changes");
      previewAll.onchange = () => { session.setAllAccepted(previewAll.checked); render(); };
      const th0 = el("th", null, "pm-check-col"); th0.scope = "col"; th0.append(previewAll); hr.append(th0);
      for (const h of ["Sheet", "Target", "Parameter", "Action", "Before", "After"]) { const th = el("th", h); th.scope = "col"; hr.append(th); }
      previewHead.replaceChildren(hr);
      syncPreviewAll();
      if (!previewRows.length) {
        previewTable.hidden = true;
        previewEmptyHost.hidden = false;
        previewEmptyHost.replaceChildren(makeEmpty("No staged changes", "Edit cells in Parameters to preview changes before applying."));
        if (previewWindow) previewWindow.refresh([]); else previewBody.replaceChildren();
        return;
      }
      previewTable.hidden = false;
      previewEmptyHost.hidden = true;
      if (previewWindow) {
        previewWindow.refresh(previewRows);
      } else {
        const frag = document.createDocumentFragment();
        previewRows.forEach((c, idx) => { const tr = el("tr"); paintPreviewRow(tr, c, idx); frag.append(tr); });
        previewBody.replaceChildren(frag);
      }
    }

    function render() {
      syncSummary();
      if (view === "edit") renderEdit(); else renderPreview();
    }

    render();
    WaffleShell.openDialog(dlg, {
      title: head, body: [toolbar, bodyWrap], actions: foot, initialFocus: search,
      onClose: () => {
        if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
        editWindow?.dispose();
        previewWindow?.dispose();
      }
    });
    return dlg;
  }

  globalThis.WaffleNavCommon?.ready(h => h.registerAction("sch-parameter-manager", () => open(h)));

  return Object.freeze({createSession, open, COMMENT});
})();
