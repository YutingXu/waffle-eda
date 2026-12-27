"use strict";
// Project-wide Parameter Manager (Tools › Parameter manager…): edit component, sheet and
// project parameters in a staged spreadsheet with Change Preview and single-undo commit.
globalThis.WaffleParameterManager = (() => {
  const COMMENT = "Comment", BUILTIN_RE = /^(DESIGNATOR|COMMENT)$/i;
  const SHEET_DEFAULTS = ["Title", "DocumentNumber", "Revision", "DrawnBy", "CompanyName", "Scale"];
  const natural = (a, b) => globalThis.WaffleBOM?.naturalCompare
    ? WaffleBOM.naturalCompare(a, b) : String(a ?? "").localeCompare(String(b ?? ""), undefined, {numeric: true});
  const rawVal = v => v && typeof v === "object" ? String(v.value ?? "") : v == null ? "" : String(v);
  const bagEntries = bag => !bag || typeof bag !== "object" ? []
    : Array.isArray(bag) ? bag.filter(r => r && typeof r.name === "string").map(r => [r.name, r]) : Object.entries(bag);
  const plainObj = v => v && typeof v === "object" && !Array.isArray(v) ? {...v} : {};
  const delObjKey = (owner, prop, k) => {
    const map = owner[prop];
    if (!map || Array.isArray(map) || !Object.hasOwn(map, k)) return false;
    const next = {...map}; delete next[k];
    if (Object.keys(next).length) owner[prop] = next; else delete owner[prop];
    return true;
  };

  function readPartParams(part, def) {
    const own = new Map(bagEntries(part.parameters)), lib = new Map(bagEntries(def?.parameters)), out = new Map();
    for (const k of new Set([...lib.keys(), ...own.keys()])) {
      if (!k || BUILTIN_RE.test(k)) continue;
      const hasOwn = own.has(k);
      out.set(k, {
        value: hasOwn ? rawVal(own.get(k)) : rawVal(lib.get(k)), own: hasOwn,
        inherited: !hasOwn && lib.has(k), libValue: lib.has(k) ? rawVal(lib.get(k)) : undefined,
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
    } else delObjKey(part, "parameters", k);
    delObjKey(part, "paramShow", k);
  }

  function createSession(project, opts = {}) {
    const scope = ["parts", "selected", "documents", "project"].includes(opts.scope) ? opts.scope : "parts";
    const selectedSet = opts.selectedIds ? new Set(opts.selectedIds) : null, activeDocId = opts.docId || null;
    const colSet = new Set();
    let rows, byKey;
    follow(project, opts.defs);

    // Reads the rows of the project as it is now; the staged changes stay, by row and parameter.
    function follow(next, defs = new Map((next?.library || []).map(d => [d.id, d]))) {
      project = next; rows = [];
      const sheets = (project?.documents || []).filter(d => d.kind === "schematic");
      if (scope === "parts" || scope === "selected") {
        colSet.add(COMMENT);
        for (const doc of sheets) {
          if (scope === "selected" && activeDocId && doc.id !== activeDocId) continue;
          const masked = globalThis.WaffleSchObjects?.maskedIds?.(doc, defs);
          for (const item of doc.items) {
            if (item.kind !== "part" || masked?.has(item.id) || (scope === "selected" && selectedSet && !selectedSet.has(item.id))) continue;
            const def = defs.get(item.def), params = readPartParams(item, def);
            for (const k of params.keys()) colSet.add(k);
            rows.push({key: doc.id + ":" + item.id, kind: "part", doc, docId: doc.id, sheet: doc.name || "", item, def, target: item.ref || item.id, symbol: def?.name || "", baseComment: String(item.value ?? ""), params});
          }
        }
        rows.sort((a, b) => natural(a.sheet, b.sheet) || natural(a.target, b.target));
      } else {
        for (const k of SHEET_DEFAULTS) colSet.add(k);
        const fillBag = (params, bag) => { for (const [k, v] of bagEntries(bag)) { colSet.add(k); params.set(k, {value: rawVal(v), own: true, inherited: false, show: false}); } };
        if (scope === "documents") {
          for (const doc of sheets) {
            const params = new Map(); fillBag(params, doc.parameters); fillBag(params, doc.sheet?.params);
            rows.push({key: doc.id, kind: "document", doc, docId: doc.id, sheet: doc.name || "", target: doc.name || doc.id, symbol: "", params});
          }
        } else {
          const params = new Map(); fillBag(params, project?.parameters);
          rows.push({key: "project", kind: "project", doc: null, docId: null, sheet: "Project", target: project?.name || "Project", symbol: "", params});
        }
      }
      byKey = new Map(rows.map(r => [r.key, r]));
    }

    const staged = new Map(), declined = new Set();
    const changeId = (rowKey, param, kind) => rowKey + "\0" + param + "\0" + kind;
    const ensureRowMap = rowKey => { let m = staged.get(rowKey); if (!m) staged.set(rowKey, m = new Map()); return m; };
    const pickRows = rowKeys => !rowKeys ? rows : (() => { const s = rowKeys instanceof Set ? rowKeys : new Set(rowKeys); return rows.filter(r => s.has(r.key)); })();
    const columns = () => [...colSet].sort((a, b) => a === COMMENT ? -1 : b === COMMENT ? 1 : natural(a, b));

    function baseOf(row, param) {
      if (row.kind === "part" && param === COMMENT) return {exists: true, own: true, inherited: false, value: row.baseComment, show: row.item.showValue !== false};
      const e = row.params.get(param);
      return e ? {exists: true, own: e.own, inherited: e.inherited, libValue: e.libValue, value: e.value, show: e.show}
        : {exists: false, own: false, inherited: false, value: "", show: false};
    }
    const isValChanged = (base, ed) => ed.value !== undefined && (ed.value !== base.value || (!base.own && !base.inherited && ed.value !== ""));
    function currentCell(rowKey, param) {
      const row = byKey.get(rowKey);
      if (!row) return {value: "", exists: false, inherited: false, show: false, state: null};
      const base = baseOf(row, param), ed = staged.get(rowKey)?.get(param);
      if (!ed) return {...base, state: null};
      if (ed.op === "remove") {
        const reverts = !base.inherited && base.libValue !== undefined;
        return {value: reverts ? base.libValue : "", exists: reverts, own: false, inherited: reverts, show: false, state: base.own ? "remove" : null};
      }
      const nextVal = ed.value !== undefined ? ed.value : base.value, nextShow = ed.show !== undefined ? ed.show : base.show;
      const state = isValChanged(base, ed) ? (base.exists ? "modify" : "add") : (ed.show !== undefined && nextShow !== base.show ? "visibility" : null);
      return {value: nextVal, exists: true, own: true, inherited: false, show: nextShow, state};
    }
    function pruneIfClean(rowKey, param) {
      const row = byKey.get(rowKey), m = staged.get(rowKey), ed = m?.get(param);
      if (!row || !ed) return;
      const base = baseOf(row, param);
      const showNoop = ed.show === undefined || ed.show === base.show;
      if ((ed.op === "set" && !isValChanged(base, ed) && showNoop) || (ed.op === "remove" && !base.own)) { m.delete(param); if (!m.size) staged.delete(rowKey); }
    }
    function set(rowKey, param, value) {
      if (!byKey.has(rowKey) || !param) return false;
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
      const m = ensureRowMap(rowKey);
      if (!baseOf(row, param).own) { m.delete(param); if (!m.size) staged.delete(rowKey); return true; }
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
    function addColumn(param, {initialValue = "", rowKeys = null, show = false} = {}) {
      const name = String(param || "").trim();
      if (!name || BUILTIN_RE.test(name)) return false;
      colSet.add(name);
      if (initialValue !== "" || show) for (const r of pickRows(rowKeys)) {
        if (initialValue !== "") set(r.key, name, initialValue);
        if (show && r.kind === "part") setShow(r.key, name, true);
      }
      return true;
    }
    function removeColumn(param, rowKeys = null) {
      if (!param || param === COMMENT) return 0;
      let n = 0; for (const r of pickRows(rowKeys)) if (remove(r.key, param)) n++; return n;
    }
    function renameColumn(oldName, newName, rowKeys = null) {
      const next = String(newName || "").trim();
      if (!oldName || !next || oldName === next || oldName === COMMENT || BUILTIN_RE.test(next)) return 0;
      colSet.add(next);
      let n = 0;
      for (const r of pickRows(rowKeys)) {
        const cur = currentCell(r.key, oldName);
        if (!cur.exists) continue;
        set(r.key, next, cur.value);
        if (cur.show && r.kind === "part") setShow(r.key, next, true);
        remove(r.key, oldName); n++;
      }
      return n;
    }
    function fillColumn(param, value, rowKeys = null) {
      if (!param) return 0;
      let n = 0; for (const r of pickRows(rowKeys)) if (set(r.key, param, value)) n++; return n;
    }
    function findReplace(param, find, replace, {regex = false, caseSensitive = false, rowKeys = null} = {}) {
      if (!find) return 0;
      const re = new RegExp(regex ? find : find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");
      const repl = regex ? replace : () => replace, targetCols = param ? [param] : columns();
      let n = 0;
      for (const r of pickRows(rowKeys)) for (const col of targetCols) {
        const cur = currentCell(r.key, col);
        if (!cur.exists && !cur.value) continue;
        const after = cur.value.replace(re, repl);
        if (after !== cur.value) { set(r.key, col, after); n++; }
      }
      return n;
    }

    function preview() {
      const changes = [], summary = {total: 0, accepted: 0, add: 0, modify: 0, remove: 0, visibility: 0};
      for (const row of rows) {
        const m = staged.get(row.key);
        if (!m) continue;
        for (const [param, ed] of m) {
          const base = baseOf(row, param);
          const push = (kind, action, before, after) => {
            const id = changeId(row.key, param, kind), accepted = !declined.has(id);
            changes.push({id, kind, accepted, rowKey: row.key, docId: row.docId, sheet: row.sheet, target: row.target, param, action, before, after});
            summary.total++; summary[action]++; if (accepted) summary.accepted++;
          };
          if (ed.op === "remove") {
            if (base.own) push("value", "remove", base.value, base.libValue !== undefined ? base.libValue + " (library)" : "");
            continue;
          }
          if (isValChanged(base, ed))
            push("value", base.exists ? "modify" : "add", base.exists ? base.value : "", ed.value);
          if (ed.show !== undefined && ed.show !== base.show)
            push("show", "visibility", base.show ? "Visible" : "Hidden", ed.show ? "Visible" : "Hidden");
        }
      }
      return {changes, summary};
    }

    const setAccepted = (id, on) => { if (on) declined.delete(id); else declined.add(id); };
    const setAllAccepted = on => { declined.clear(); if (!on) for (const c of preview().changes) declined.add(c.id); };
    const revertAll = () => { staged.clear(); declined.clear(); };

    function apply({acceptedOnly = true} = {}) {
      const plan = preview().changes.filter(c => !acceptedOnly || c.accepted);
      const touchedByDoc = new Map(), docFields = new Map();
      let projectTouched = false, applied = 0;
      const addSet = (map, key, val) => { if (!key || !val) return; let s = map.get(key); if (!s) map.set(key, s = new Set()); s.add(val); };
      for (const c of plan) {
        const row = byKey.get(c.rowKey); if (!row) continue;
        if (row.kind === "part") {
          if (c.param === COMMENT && c.kind === "value") row.item.value = c.after;
          else if (c.action === "remove") deletePartParam(row.item, c.param);
          else if (c.kind === "value") writePartParam(row.item, c.param, c.after);
          else if (c.kind === "show") {
            if (c.after === "Visible") {
              row.item.paramShow = {...row.item.paramShow, [c.param]: true};
              if (!new Map(bagEntries(row.item.parameters)).has(c.param)) writePartParam(row.item, c.param, baseOf(row, c.param).value);
            } else delObjKey(row.item, "paramShow", c.param);
          }
          addSet(touchedByDoc, row.doc, row.item);
        } else if (row.kind === "document") {
          row.doc.sheet = row.doc.sheet && typeof row.doc.sheet === "object" ? row.doc.sheet : {};
          row.doc.sheet.params = plainObj(row.doc.sheet.params);
          if (c.action === "remove") {
            delete row.doc.sheet.params[c.param];
            if (delObjKey(row.doc, "parameters", c.param)) addSet(docFields, row.doc, "parameters");
          } else {
            row.doc.sheet.params[c.param] = c.after;
            if (row.doc.parameters && !Array.isArray(row.doc.parameters) && Object.hasOwn(row.doc.parameters, c.param)) {
              row.doc.parameters[c.param] = c.after; addSet(docFields, row.doc, "parameters");
            }
          }
          if (!Object.keys(row.doc.sheet.params).length) delete row.doc.sheet.params;
          addSet(docFields, row.doc, "sheet");
        } else {
          project.parameters = plainObj(project.parameters);
          if (c.action === "remove") delete project.parameters[c.param]; else project.parameters[c.param] = c.after;
          if (!Object.keys(project.parameters).length) delete project.parameters;
          projectTouched = true;
        }
        applied++;
      }
      const touchedScopes = [
        ...[...touchedByDoc].map(([doc, s]) => ({doc, items: [...s]})),
        ...[...docFields].map(([doc, s]) => ({doc, items: [], fields: [...s]})),
        ...(projectTouched ? [{fields: ["parameters"]}] : [])
      ];
      return {applied, touchedScopes};
    }

    return {scope, get rows() { return rows; }, follow, columns, currentCell, set, remove, setShow, addColumn, removeColumn, renameColumn, fillColumn, findReplace, preview, setAccepted, setAllAccepted, revertAll, apply};
  }

  // ------------------------------------------------------------------ UI
  const el = (tag, text, cls) => WaffleNavCommon.el(tag, text, cls);
  const ACTION_META = {add: ["Add", "success"], modify: ["Modify", "info"], remove: ["Remove", "danger"], visibility: ["Visibility", "warning"]};

  async function open(host, opts = {}) {
    if (!host?.project?.()) return null;
    // The staged changes apply to the project, draft and sheet the manager opened on, or not at all.
    const cmd = WaffleProjectSession.command(host);
    const K = WaffleUIKit;
    let scope = opts.scope || "parts", view = "edit", filterText = "";
    const makeSession = () => createSession(cmd.project, {scope, defs: cmd.defs, docId: host.doc?.()?.id, selectedIds: host.selection?.()});
    let session = makeSession(), visibleRows = [], previewRows = [], curCols = [], curColsSig = "", searchTimer = 0, selAll = null, editEmpty = null;
    const pickedRows = new Set();
    const isPartScope = () => scope === "parts" || scope === "selected";
    const mkCheck = (aria, onChange, checked = false) => {
      const cb = el("input", null, "ui-checkbox"); cb.type = "checkbox"; cb.checked = checked;
      cb.setAttribute("aria-label", aria); cb.onchange = () => onChange(cb.checked); return cb;
    };
    const mkColTh = (content, cls) => { const th = el("th", typeof content === "string" ? content : null, cls); th.scope = "col"; if (typeof content !== "string") th.append(content); return th; };
    const syncMaster = (cb, total, n) => { if (!cb) return; cb.disabled = !total; cb.checked = total > 0 && n === total; cb.indeterminate = n > 0 && n < total; };
    const syncSelAll = () => syncMaster(selAll, visibleRows.length, visibleRows.filter(r => pickedRows.has(r.key)).length);
    const syncPreviewAll = () => syncMaster(previewAll, previewRows.length, previewRows.filter(c => c.accepted).length);

    const scopeSel = K.select([["parts", "All components"], ["selected", "Selected components"], ["documents", "Sheet parameters"], ["project", "Project parameters"]], {value: scope, label: "Parameter scope"});
    let filterRaw = "", dlg = null, previewCount = null;
    const applyFilter = val => { filterRaw = String(val || "").trim(); filterText = filterRaw.toLowerCase(); renderEdit(); };
    const scheduleFilter = val => {
      if (searchTimer) clearTimeout(searchTimer);
      if (!val) { searchTimer = 0; applyFilter(""); return; }
      searchTimer = setTimeout(() => { searchTimer = 0; applyFilter(val); }, 120);
    };
    const searchWrap = K.search({placeholder: "Filter rows", label: "Filter rows", onInput: scheduleFilter});
    const search = searchWrap.input; search.spellcheck = false;
    const disposeQF = globalThis.WaffleLazy?.queryFilter?.(search, {domain: "parts", project: () => host.project?.(), onReady: () => renderEdit(), onAccept: () => applyFilter(search.value)});

    const compactField = (opts, onEnter) => {
      const f = K.field(opts); f.spellcheck = false;
      f.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); onEnter(); } });
      return f;
    };
    const runAddColumn = () => {
      const name = addColInput.value.trim();
      if (!name || BUILTIN_RE.test(name)) {
        addColInput.setAttribute("aria-invalid", "true");
        dlg.update({status: K.statusLine(name ? "Designator and Comment are built-in columns." : "Enter a parameter name.", {tone: "danger"})});
        addColInput.focus(); return;
      }
      addColInput.removeAttribute("aria-invalid");
      if (session.addColumn(name)) { addColInput.value = ""; render(); }
    };
    const addColInput = compactField({placeholder: "New parameter", label: "New parameter name"}, runAddColumn);
    addColInput.addEventListener("input", () => addColInput.removeAttribute("aria-invalid"));

    const fillColSel = K.select([], {label: "Column to fill"});
    const runFill = () => {
      const targets = pickedRows.size ? [...pickedRows] : visibleRows.map(r => r.key);
      if (fillColSel.value && targets.length) { session.fillColumn(fillColSel.value, fillVal.value, targets); render(); }
    };
    const fillVal = compactField({placeholder: "Fill value", label: "Fill value"}, runFill);
    const revertBtn = K.button("Revert all", {variant: "quiet", size: "sm", run: () => { session.revertAll(); render(); }});

    const bodyWrap = el("div", null, "ui-sheet-body");
    const editWrap = el("div", null, "ui-sheet-wrap ui-sheet-fields pm-grid-wrap");
    const editTable = el("table", null, "ui-sheet-grid pm-table"), editHead = el("thead"), editBody = el("tbody");
    editTable.append(editHead, editBody); editWrap.append(editTable);

    const previewWrap = el("div", null, "ui-sheet-wrap pm-preview-wrap"); previewWrap.hidden = true;
    const previewTable = el("table", null, "ui-sheet-grid pm-table"), previewHead = el("thead"), previewBody = el("tbody");
    const previewAll = mkCheck("Accept all changes", on => { session.setAllAccepted(on); render(); });
    const phr = el("tr"); phr.append(mkColTh(previewAll, "pm-check-col"), ...["Sheet", "Target", "Parameter", "Action", "Before", "After"].map(h => mkColTh(h)));
    previewHead.append(phr); previewTable.append(previewHead, previewBody);
    const previewEmpty = K.empty({title: "No staged changes", text: "Edit cells in Parameters to preview changes before applying.", centred: true});
    previewEmpty.hidden = true; previewWrap.append(previewTable, previewEmpty);
    bodyWrap.append(editWrap, previewWrap);

    const applyChanges = {label: "Apply changes", role: "primary", run: () => {
      if (!session.preview().summary.accepted) return;
      // What is applied is what was on show: a design that changed underneath is shown first.
      const shown = JSON.stringify(session.preview().changes);
      session.follow(cmd.project, cmd.defs);
      if (JSON.stringify(session.preview().changes) !== shown) { render(); dlg.update({status: K.statusLine("The project changed. Review the changes again.", {tone: "danger"})}); return false; }
      let res = null;
      if (cmd.edit(() => { res = session.apply({acceptedOnly: true}); }, "Parameter manager", () => res?.touchedScopes || []) === false) {
        dlg.update({status: K.statusLine(host.lastInfo(), {tone: "danger"})});
        return false;   // the staged changes stay
      }
      host.info?.("Applied " + (res?.applied || 0) + " parameter change" + (res?.applied === 1 ? "" : "s") + " (one undo step).");
    }};
    // The toolbar band holds the Parameters tab's controls; Change preview has none.
    function setTab(next) {
      view = next; editWrap.hidden = dlg.querySelector(":scope > .ui-sheet-toolbar").hidden = view !== "edit"; previewWrap.hidden = view !== "preview"; render();
    }
    scopeSel.onchange = async () => {
      if (scopeSel.value === scope) return;
      if (session.preview().summary.total > 0 && globalThis.WaffleShell?.confirm &&
          !await globalThis.WaffleShell.confirm("Discard staged parameter changes and switch scope?", {title: "Discard changes", confirmLabel: "Discard", danger: true})) {
        scopeSel.value = scope; return;
      }
      scope = scopeSel.value; pickedRows.clear(); session = makeSession(); render();
    };
    function syncSummary() {
      const {summary} = session.preview();
      previewCount.textContent = String(summary.total); previewCount.dataset.tone = summary.total ? "accent" : "";
      applyChanges.button.disabled = summary.accepted === 0; revertBtn.disabled = summary.total === 0;
      dlg.update({status: summary.total
        ? summary.accepted + " of " + summary.total + " change" + (summary.total === 1 ? "" : "s") + " staged (" +
          [summary.add && summary.add + " added", summary.modify && summary.modify + " modified", summary.remove && summary.remove + " removed", summary.visibility && summary.visibility + " visibility"].filter(Boolean).join(" · ") + ")"
        : session.rows.length + " target" + (session.rows.length === 1 ? "" : "s") + " · no pending changes"});
    }
    const syncCellEl = (td, input, cell) => {
      if (cell.state) td.dataset.staged = cell.state; else delete td.dataset.staged;
      if (document.activeElement !== input) input.value = cell.value;
      input.classList.toggle("pm-inherited", !!cell.inherited);
    };
    function paintEditRow(tr, r, idx) {
      tr.className = idx % 2 ? "odd" : "";
      if (tr._pmKey === r.key && tr._pmSig === curColsSig) {
        if (tr._pmCb) tr._pmCb.checked = pickedRows.has(r.key);
        tr._pmCells?.forEach((entry, ci) => syncCellEl(entry.td, entry.input, session.currentCell(r.key, curCols[ci])));
        return;
      }
      tr._pmKey = r.key; tr._pmSig = curColsSig; tr.replaceChildren();
      const cb = mkCheck("Select " + r.target, on => { if (on) pickedRows.add(r.key); else pickedRows.delete(r.key); syncSelAll(); }, pickedRows.has(r.key));
      const td0 = el("td", null, "pm-check-col"); td0.append(cb); tr._pmCb = cb;
      tr.append(td0, el("td", scope === "project" ? r.target : r.sheet));
      if (isPartScope()) tr.append(el("td", r.target), el("td", r.symbol));
      tr._pmCells = curCols.map(c => {
        const cell = session.currentCell(r.key, c), td = el("td"), input = el("input", null, cell.inherited ? "pm-inherited" : "");
        if (cell.state) td.dataset.staged = cell.state;
        input.type = "text"; input.value = cell.value; input.spellcheck = false; input.setAttribute("aria-label", r.target + " " + c);
        input.onchange = () => {
          const cur = session.currentCell(r.key, c);
          if (input.value === "" && c !== COMMENT && cur.own) session.remove(r.key, c); else session.set(r.key, c, input.value);
          syncSummary();
          const updated = session.currentCell(r.key, c);
          input.value = updated.value; syncCellEl(td, input, updated);
        };
        td.append(input); tr.append(td);
        return {td, input};
      });
    }
    const editWindow = WaffleWindowedTable(editWrap, editBody, () => 1 + (isPartScope() ? 3 : 1) + curCols.length, paintEditRow, {rowHeight: 28, overscan: 8, editable: true});

    function paintPreviewRow(tr, c, idx) {
      tr.className = idx % 2 ? "odd" : ""; tr.replaceChildren();
      const td0 = el("td", null, "pm-check-col");
      td0.append(mkCheck("Accept change on " + c.target + " " + c.param, on => { session.setAccepted(c.id, on); c.accepted = on; syncPreviewAll(); syncSummary(); }, c.accepted));
      const tdAct = el("td"), [lbl, tone] = ACTION_META[c.action] || [c.action, "info"];
      tdAct.append(K.badge(lbl, tone));
      tr.append(td0, el("td", c.sheet), el("td", c.target), el("td", c.param), tdAct, el("td", c.before || "—"), el("td", c.after || "—"));
    }
    const previewWindow = WaffleWindowedTable(previewWrap, previewBody, () => 7, paintPreviewRow, {rowHeight: 26, overscan: 8});

    function renderEdit() {
      const cols = session.columns(), nextSig = scope + "|" + cols.join("\0"), colsChanged = nextSig !== curColsSig;
      curCols = cols; curColsSig = nextSig;
      const prevCol = fillColSel.value;
      fillColSel.replaceChildren(...cols.map(c => new Option(c, c)));
      if (cols.includes(prevCol)) fillColSel.value = prevCol;
      if (colsChanged || !editHead.firstChild) {
        const hr = el("tr");
        selAll = mkCheck("Select visible rows", on => {
          for (const r of visibleRows) if (on) pickedRows.add(r.key); else pickedRows.delete(r.key);
          for (const tr of editBody.children) if (tr._pmCb && tr._pmKey) tr._pmCb.checked = pickedRows.has(tr._pmKey);
          syncSelAll();
        });
        hr.append(mkColTh(selAll, "pm-check-col"), ...[scope === "project" ? "Target" : "Sheet", ...(isPartScope() ? ["Designator", "Symbol"] : []), ...cols].map(h => mkColTh(h)));
        editHead.replaceChildren(hr);
      }
      const qf = filterRaw && isPartScope() ? globalThis.WaffleQueryFilter?.compile?.(filterRaw, host.project?.(), null, {domain: "parts"}) : null;
      const useQuery = !!(qf && (qf.mode === "query" || qf.mode === "error"));
      visibleRows = filterText ? session.rows.filter(r =>
        useQuery ? qf.matchesPart({id: r.item?.id, ref: r.target}) : (
          r.sheet.toLowerCase().includes(filterText) || r.target.toLowerCase().includes(filterText) || r.symbol.toLowerCase().includes(filterText) ||
          cols.some(c => session.currentCell(r.key, c).value.toLowerCase().includes(filterText)))) : session.rows;
      searchWrap.setCount(filterText ? visibleRows.length + " / " + session.rows.length : "");
      syncSelAll();
      editEmpty?.remove(); editEmpty = null;
      if (!visibleRows.length) {
        editTable.hidden = true;
        editEmpty = K.empty({
          title: filterText ? "No matching rows" : "No targets in this scope",
          text: filterText ? "Try a different filter or clear the search box." : "Switch scope or place schematic components to edit their parameters.",
          actions: filterText ? [K.button("Clear filter", {size: "sm", run: () => { search.value = ""; applyFilter(""); search.focus(); }})] : [],
          centred: true
        });
        editWrap.append(editEmpty); editWindow.refresh([]); return;
      }
      editTable.hidden = false; editWindow.refresh(visibleRows);
    }
    function renderPreview() {
      previewRows = session.preview().changes; syncPreviewAll();
      previewTable.hidden = !previewRows.length; previewEmpty.hidden = !!previewRows.length; previewWindow.refresh(previewRows);
    }
    const render = () => { syncSummary(); if (view === "edit") renderEdit(); else renderPreview(); };

    dlg = WaffleShell.dialog({title: "Parameter manager", size: "large", height: 470, className: "pm-dialog",
      tabs: {items: [["edit", "Parameters"], ["preview", "Change preview", 0]], value: "edit", onChange: setTab},
      toolbar: [K.toolbarField("Scope", scopeSel), searchWrap, "|", addColInput, K.button("Add column", {size: "sm", run: runAddColumn}), "->",
        fillColSel, fillVal, K.button("Fill", {size: "sm", run: runFill}), revertBtn],
      body: [bodyWrap], actions: [{label: "Cancel", role: "dismiss"}, applyChanges], initialFocus: search,
      onClose: () => { disposeQF?.(); if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; } editWindow.dispose(); previewWindow.dispose(); }
    });
    dlg.dataset.grid = "";
    const [parameters, preview] = dlg.querySelectorAll(":scope > .ui-tabs .ui-tab");
    WaffleUI.labelBy(parameters, editTable);
    WaffleUI.labelBy(preview, previewTable);
    previewCount = preview.querySelector(".ui-count");
    render();
    return dlg;
  }

  globalThis.WaffleNavCommon?.ready(h => h.registerAction("sch-parameter-manager", () => open(h)));
  return Object.freeze({createSession, open, COMMENT});
})();
