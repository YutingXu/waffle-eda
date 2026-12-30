"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Persistent ranked part choices: multiple MPNs per component/part with ranking, status,
// supplier SKU metadata, primary parameter sync, and shared compact editor.
globalThis.WafflePartChoices = (() => {
  const MAX = 50;
  const STATUSES = Object.freeze(["preferred", "approved", "alternate", "backup", "do-not-use"]);
  const STATUS_LABELS = Object.freeze({preferred: "Preferred", approved: "Approved", alternate: "Alternate", backup: "Backup", "do-not-use": "Do not use"});
  const STATUS_TONES = Object.freeze({preferred: "success", approved: "info", alternate: "", backup: "warning", "do-not-use": "danger"});
  const ALLOWED = new Set(["id", "mpn", "manufacturer", "supplier", "supplierPn", "rank", "status", "note"]);
  const OPT_FIELDS = [["manufacturer", 120, "manufacturer name"], ["supplier", 80, "supplier name"], ["supplierPn", 120, "supplier part number"], ["note", 500, "note"]];

  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = (v, max) => typeof v === "string" && v.length <= max && !/[\u0000-\u001f]/.test(v);
  const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const normMpn = v => clean(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fail = m => { throw Error("Part choices: " + m); };
  const makeId = () => "pc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
  const stripDerived = list => (list || []).map(e => plain(e) ? (({derived, ...rest}) => rest)(e) : e);
  const reRank = list => list.map((x, i) => ({...x, rank: i + 1}));

  function cleanEntry(e, index, lenient = false) {
    if (!plain(e)) fail("each part choice must be an object.");
    const out = {};
    for (const [k, v] of Object.entries(e)) if (!ALLOWED.has(k)) { if (lenient) out[k] = v; else fail("unsupported field " + k + "."); }
    const mpn = clean(e.mpn);
    if (!mpn || !str(mpn, 120)) fail("each part choice needs a manufacturer part number (1–120 chars).");
    out.id = str(e.id, 80) && e.id.trim() ? e.id.trim() : (lenient ? "pc-" + (index + 1) : makeId());
    out.mpn = mpn;
    for (const [k, max, label] of OPT_FIELDS) {
      const v = clean(e[k]);
      if (e[k] != null && v) { if (!str(e[k], max)) fail(label + " is too long."); out[k] = v; }
    }
    const rank = e.rank == null ? index + 1 : Number(e.rank);
    if (!Number.isInteger(rank) || rank < 1 || rank > MAX * 10) fail("rank must be a positive integer.");
    out.rank = rank;
    const status = e.status == null || e.status === "" ? (rank === 1 ? "preferred" : "alternate") : String(e.status).trim().toLowerCase();
    if (!STATUSES.includes(status)) fail("invalid status " + e.status + ".");
    out.status = status;
    return out;
  }

  function normalise(list) {
    return (list || []).map((e, i) => ({...e, _i: i})).sort((a, b) => (a.rank - b.rank) || (a._i - b._i)).map(({_i, ...e}, idx) => ({...e, rank: idx + 1}));
  }
  function validate(list) {
    if (list == null) return [];
    if (!Array.isArray(list)) fail("partChoices must be a list.");
    if (list.length > MAX) fail("at most " + MAX + " part choices are allowed.");
    const cleaned = list.map((e, i) => cleanEntry(e, i)), seen = new Set();
    for (const c of cleaned) {
      const key = normMpn(c.mpn) + "|" + clean(c.manufacturer || "").toUpperCase();
      if (seen.has(key)) fail("duplicate manufacturer part number " + c.mpn + ".");
      seen.add(key);
    }
    return normalise(cleaned);
  }
  function stored(item, def) {
    const raw = item?.partChoices?.length ? item.partChoices : def?.partChoices?.length ? def.partChoices : null;
    return Array.isArray(raw) ? normalise(raw.map((e, i) => cleanEntry(e, i, true))) : [];
  }

  function resolve(item, def, params) {
    const own = stored(item, def);
    if (own.length) return own;
    const out = [], seen = new Set();
    const pushIf = (mpn, manufacturer, supplier, supplierPn, status, note) => {
      const m = clean(mpn), k = normMpn(m);
      if (!m || seen.has(k)) return;
      seen.add(k);
      const entry = {id: "derived-" + (out.length + 1), mpn: m, rank: out.length + 1, status, derived: true};
      for (const [f, v] of [["manufacturer", manufacturer], ["supplier", supplier], ["supplierPn", supplierPn], ["note", note]]) {
        const cv = clean(v); if (cv) entry[f] = cv;
      }
      out.push(entry);
    };
    const fields = globalThis.Waffle?.partParameters?.fieldOf
      ? Waffle.partParameters.fieldOf(params || Waffle.partParameters.parameters(item, def))
      : {mpn: params?.MPN || "", manufacturer: params?.MANUFACTURER || "", supplier: params?.SUPPLIER || "", supplierPn: params?.["SUPPLIER PART NUMBER"] || ""};
    if (fields.mpn) pushIf(fields.mpn, fields.manufacturer, fields.supplier, fields.supplierPn, "preferred");
    for (const rel of def?.related || []) if (rel?.kind === "alternate" && rel.mpn) pushIf(rel.mpn, rel.manufacturer, "", "", "alternate", rel.note);
    return out;
  }

  const primary = choices => (choices || []).find(c => c.status !== "do-not-use") || null;
  const usable = choices => (choices || []).filter(c => c.status !== "do-not-use");

  function syncPrimaryParams(target, choices, options = {}) {
    const top = primary(choices);
    if (!target || (options.existingOnly && (!target.parameters || typeof target.parameters !== "object"))) return false;
    const {FIELD_KEYS: fk, paramKey} = globalThis.Waffle?.partParameters || {};
    const normKey = paramKey || (k => k.toUpperCase().replace(/[_\s]+/g, " "));
    const FIELDS = [
      ["mpn", fk?.mpn || /^MPN$|^MANUFACTURER PART NUMBER$/, "Manufacturer Part Number"],
      ["manufacturer", fk?.manufacturer || /^MANUFACTURER$/, "Manufacturer"],
      ["supplier", fk?.supplier || /^SUPPLIER$/, "Supplier"],
      ["supplierPn", fk?.supplierPn || /^SUPPLIER PART NUMBER$/, "Supplier Part Number"]
    ];
    if (!top) {
      if (!Array.isArray(choices) || !choices.length || !target.parameters || typeof target.parameters !== "object") return false;
      let cleared = false;
      for (const k of Object.keys(target.parameters)) {
        if (FIELDS.some(([, re]) => re.test(normKey(k)))) { delete target.parameters[k]; cleared = true; }
      }
      return cleared;
    }
    if (!target.parameters || typeof target.parameters !== "object") target.parameters = {};
    let synced = false;
    const keys = Object.keys(target.parameters);
    for (const [f, re, fallback] of FIELDS) {
      const matches = keys.filter(k => re.test(normKey(k)));
      if (matches.length) {
        for (const k of matches) if (top[f]) target.parameters[k] = top[f]; else delete target.parameters[k];
        synced = true;
      } else if (!options.existingOnly && top[f]) { target.parameters[fallback] = top[f]; synced = true; }
    }
    return synced;
  }

  function set(target, list, options = {}) {
    if (!target || typeof target !== "object") fail("target part or component is required.");
    const next = validate(stripDerived(list));
    if (next.length) target.partChoices = next; else delete target.partChoices;
    if (options.syncPrimary !== false && next.length) syncPrimaryParams(target, next);
    globalThis.WaffleLibraryStore?.invalidate?.(target);
    return next;
  }
  const curList = target => Array.isArray(target?.partChoices) ? normalise(target.partChoices) : [];
  const idxOf = (cur, id) => typeof id === "number" ? id : cur.findIndex(c => c.id === id);

  function add(target, entry, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? target.partChoices.slice() : [];
    cur.push({...entry, rank: entry?.rank ?? (cur.length + 1)});
    return set(target, cur, options);
  }
  function remove(target, indexOrId, options = {}) {
    const cur = curList(target), idx = idxOf(cur, indexOrId);
    if (idx < 0 || idx >= cur.length) fail("no part choice at that position.");
    cur.splice(idx, 1);
    return set(target, cur, options);
  }
  function move(target, fromIdxOrId, toIdx, options = {}) {
    const cur = curList(target), fromIdx = idxOf(cur, fromIdxOrId);
    if (fromIdx < 0 || fromIdx >= cur.length || toIdx < 0 || toIdx >= cur.length) return cur;
    cur.splice(toIdx, 0, cur.splice(fromIdx, 1)[0]);
    return set(target, reRank(cur), options);
  }
  const promote = (target, indexOrId, options = {}) => move(target, indexOrId, 0, options);
  const fmtEntry = c => c.mpn + (c.manufacturer ? " (" + c.manufacturer + ")" : "");
  const formatSummary = choices => (choices || []).map(c => "#" + c.rank + " " + fmtEntry(c) + (c.status === "do-not-use" ? " [DNU]" : "")).join("; ");
  const formatAlternates = choices => usable(choices).slice(1).map(fmtEntry).join("; ");

  // ------------------------------------------------------------------ shared compact UI editor
  // onSave(choices, what) returns true once they are saved: only then are the fields of a new choice emptied.
  function renderEditor(container, opts) {
    const doc = container?.ownerDocument || document, K = globalThis.WaffleUIKit;
    const el = (tag, text, cls, attrs) => {
      const n = doc.createElement(tag);
      if (text != null) n.textContent = text;
      if (cls) n.className = cls;
      if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      return n;
    };
    const {choices = [], onSave, relatedAlternates = [], compact = false} = opts;
    container.replaceChildren();
    const wrap = el("div", null, "pc-editor"), list = stripDerived(choices);

    if (list.length) {
      const ol = el("ol", null, "pc-list");
      list.forEach((c, idx) => {
        const li = el("li", null, "pc-row"), main = el("div", null, "pc-main"), mpnLine = el("div", null, "pc-mpn-line"), acts = el("div", null, "pc-actions");
        mpnLine.append(el("strong", c.mpn, "pc-mpn"));
        if (c.manufacturer) mpnLine.append(el("span", c.manufacturer, "pc-mfr"));
        mpnLine.append(K.badge(STATUS_LABELS[c.status] || c.status, STATUS_TONES[c.status]));
        main.append(mpnLine);
        if (c.supplier || c.supplierPn || c.note) main.append(el("span", [c.supplier, c.supplierPn, c.note].filter(Boolean).join(" · "), "pc-sub"));
        if (!compact) {
          const stSel = el("select", null, "ui-compact-field pc-status-sel", {"aria-label": "Status for " + c.mpn});
          for (const st of STATUSES) stSel.append(Object.assign(el("option", STATUS_LABELS[st]), {value: st}));
          stSel.value = c.status;
          stSel.onchange = () => onSave(list.map((x, i) => i === idx ? {...x, status: stSel.value} : x), "update status for " + c.mpn);
          acts.append(stSel);
        }
        const moveBtn = dir => {
          const disabled = dir < 0 ? idx === 0 : idx >= list.length - 1;
          const b = K.iconButton("chevron", "Move " + c.mpn + (dir < 0 ? " up" : " down"), {
            size: "sm", disabled, doc, run: () => {
              if (disabled) return;
              const next = list.slice(), j = idx + dir; [next[j], next[idx]] = [next[idx], next[j]];
              onSave(reRank(next), "move " + c.mpn + (dir < 0 ? " up" : " down"));
            }
          });
          b.classList.add(dir < 0 ? "pc-move-up" : "pc-move-down");
          return b;
        };
        acts.append(moveBtn(-1), moveBtn(1), K.button("Remove", {
          variant: "quiet", size: "sm", title: "Remove this part choice",
          run: () => onSave(reRank(list.filter((_, i) => i !== idx)), "remove " + c.mpn)
        }));
        li.append(K.count("#" + c.rank, {tone: c.rank === 1 && c.status !== "do-not-use" ? "accent" : ""}), main, acts);
        ol.append(li);
      });
      wrap.append(ol);
    } else wrap.append(el("p", "No ranked part choices saved yet. Add one or more manufacturer part numbers below.", "ui-empty"));

    const form = el("form", null, "pc-add-form");
    const fields = [
      ["mpn", "pc-in-mpn", "MPN", "Manufacturer part number", "120"],
      ["manufacturer", "pc-in-mfr", "Manufacturer", "Manufacturer", "120"],
      ...(compact ? [] : [["supplier", "pc-in-sup", "Supplier", "Supplier", "80"], ["supplierPn", "pc-in-sku", "SKU", "Supplier part number", "120"]])
    ];
    const inputs = Object.fromEntries(fields.map(([k, cls, placeholder, aria, maxlength]) =>
      [k, el("input", null, "ui-field " + cls, {type: "text", placeholder, "aria-label": aria, maxlength})]));
    form.onsubmit = e => {
      e.preventDefault();
      const mpn = clean(inputs.mpn.value);
      if (!mpn) { inputs.mpn.focus(); return; }
      if (onSave([...list, {
        id: makeId(), mpn, manufacturer: clean(inputs.manufacturer.value) || undefined,
        supplier: clean(inputs.supplier?.value) || undefined, supplierPn: clean(inputs.supplierPn?.value) || undefined,
        rank: list.length + 1, status: list.length === 0 ? "preferred" : "alternate"
      }], "add part choice " + mpn)) form.reset();
    };
    form.append(...Object.values(inputs), Object.assign(K.button("Add choice", {size: "sm"}), {type: "submit"}));
    wrap.append(form);

    const existingKeys = new Set(list.map(c => normMpn(c.mpn))), importable = [];
    for (const r of relatedAlternates || []) {
      const k = r?.kind === "alternate" && r.mpn ? normMpn(r.mpn) : "";
      if (k && !existingKeys.has(k)) { existingKeys.add(k); importable.push(r); }
    }
    if (importable.length) wrap.append(K.button("Import " + importable.length + " from related components", {
      variant: "quiet", size: "sm", run: () => onSave([...list, ...importable.map((r, i) => ({
        id: makeId(), mpn: r.mpn, manufacturer: r.manufacturer || undefined, rank: list.length + i + 1, status: "alternate", note: r.note || undefined
      }))], "import alternates from related components")
    }));

    container.append(wrap);
    return wrap;
  }

  WaffleKernelHost.when("model", W => W.registerValidator("partChoices", {
    definition(d, {invalid}) { if (d.partChoices != null) try { validate(d.partChoices); } catch { throw invalid(); } },
    item(i, _d, {invalid}) { if (i.kind === "part" && i.partChoices != null) try { validate(i.partChoices); } catch { throw invalid(); } }
  }), "validator:partChoices");
  return Object.freeze({
    MAX, STATUSES, STATUS_LABELS, STATUS_TONES,
    validate, normalise, stored, resolve, primary, usable, syncPrimaryParams,
    set, add, remove, move, promote, formatSummary, formatAlternates, renderEditor
  });
})();
