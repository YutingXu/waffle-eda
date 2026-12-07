"use strict";
// Persistent ranked part choices (Item 18): several manufacturer part numbers per component/part
// with explicit ranking (1..N), preference status, supplier SKU metadata, and BOM/optimiser support.
//
// Persisted on library definitions (`def.partChoices`) and optionally overridden on placed parts
// (`part.partChoices`):
//   [{id, mpn, manufacturer?, supplier?, supplierPn?, rank, status?, note?}]
//   status: "preferred" | "approved" | "alternate" | "backup" | "do-not-use"
//
// Backward compatibility: older builds ignore unknown fields on defs/parts; promoting rank #1
// keeps standard Manufacturer Part Number / Manufacturer / Supplier / Supplier Part Number
// parameters in sync so all existing BOM, JLC, Pick & Place, and IPC-2581 outputs follow rank #1.
globalThis.WafflePartChoices = (() => {
  const MAX = 50;
  const STATUSES = Object.freeze(["preferred", "approved", "alternate", "backup", "do-not-use"]);
  const STATUS_LABELS = Object.freeze({
    preferred: "Preferred",
    approved: "Approved",
    alternate: "Alternate",
    backup: "Backup",
    "do-not-use": "Do Not Use"
  });
  const STATUS_TONES = Object.freeze({
    preferred: "success",
    approved: "info",
    alternate: "",
    backup: "warning",
    "do-not-use": "danger"
  });
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const str = (v, max) => typeof v === "string" && v.length <= max && !/[\u0000-\u001f]/.test(v);
  const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
  const normMpn = v => clean(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fail = m => { throw Error("Part choices: " + m); };
  const makeId = () => "pc-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);

  function cleanEntry(e, index) {
    if (!plain(e)) fail("each part choice must be an object.");
    for (const k of Object.keys(e)) {
      if (!["id", "mpn", "manufacturer", "supplier", "supplierPn", "rank", "status", "note"].includes(k)) {
        fail("unsupported field " + k + ".");
      }
    }
    const mpn = clean(e.mpn);
    if (!mpn || !str(mpn, 120)) fail("each part choice needs a manufacturer part number (1–120 chars).");
    const out = {
      id: str(e.id, 80) && e.id.trim() ? e.id.trim() : makeId(),
      mpn
    };
    if (e.manufacturer != null && clean(e.manufacturer)) {
      if (!str(e.manufacturer, 120)) fail("manufacturer name is too long.");
      out.manufacturer = clean(e.manufacturer);
    }
    if (e.supplier != null && clean(e.supplier)) {
      if (!str(e.supplier, 80)) fail("supplier name is too long.");
      out.supplier = clean(e.supplier);
    }
    if (e.supplierPn != null && clean(e.supplierPn)) {
      if (!str(e.supplierPn, 120)) fail("supplier part number is too long.");
      out.supplierPn = clean(e.supplierPn);
    }
    const rank = e.rank == null ? index + 1 : Number(e.rank);
    if (!Number.isInteger(rank) || rank < 1 || rank > MAX * 10) fail("rank must be a positive integer.");
    out.rank = rank;
    const status = e.status == null || e.status === "" ? (rank === 1 ? "preferred" : "alternate") : String(e.status).trim().toLowerCase();
    if (!STATUSES.includes(status)) fail("invalid status " + e.status + ".");
    out.status = status;
    if (e.note != null && clean(e.note)) {
      if (!str(e.note, 500)) fail("note is too long.");
      out.note = clean(e.note);
    }
    return out;
  }

  function validate(list) {
    if (list == null) return [];
    if (!Array.isArray(list)) fail("partChoices must be a list.");
    if (list.length > MAX) fail("at most " + MAX + " part choices are allowed.");
    const cleaned = list.map((e, i) => cleanEntry(e, i));
    const seen = new Set();
    for (const c of cleaned) {
      const key = normMpn(c.mpn) + "|" + clean(c.manufacturer || "").toUpperCase();
      if (seen.has(key)) fail("duplicate manufacturer part number " + c.mpn + ".");
      seen.add(key);
    }
    return normalise(cleaned);
  }

  function normalise(list) {
    const sorted = (list || []).map((e, i) => ({...e, _i: i})).sort((a, b) => (a.rank - b.rank) || (a._i - b._i));
    return sorted.map(({_i, ...e}, idx) => ({...e, rank: idx + 1}));
  }

  // Raw persisted choices on a part (override) or its library definition.
  function stored(item, def) {
    if (Array.isArray(item?.partChoices) && item.partChoices.length) return normalise(item.partChoices.map((e, i) => cleanEntry(e, i)));
    if (Array.isArray(def?.partChoices) && def.partChoices.length) return normalise(def.partChoices.map((e, i) => cleanEntry(e, i)));
    return [];
  }

  // Effective ranked choices for BOM / optimiser:
  //   1. Persisted partChoices (item override, else library def.partChoices)
  //   2. If none stored, synthesizes rank #1 from primary MPN parameter (if any) plus def.related alternates with MPNs.
  function resolve(item, def, params) {
    const own = stored(item, def);
    if (own.length) return own;
    const out = [], seen = new Set();
    const pushIf = (mpn, manufacturer, supplier, supplierPn, status, note) => {
      const m = clean(mpn);
      if (!m) return;
      const k = normMpn(m);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({
        id: "derived-" + (out.length + 1),
        mpn: m,
        ...(clean(manufacturer) ? {manufacturer: clean(manufacturer)} : {}),
        ...(clean(supplier) ? {supplier: clean(supplier)} : {}),
        ...(clean(supplierPn) ? {supplierPn: clean(supplierPn)} : {}),
        rank: out.length + 1,
        status,
        ...(clean(note) ? {note: clean(note)} : {}),
        derived: true
      });
    };
    const fields = globalThis.Waffle?.partParameters?.fieldOf
      ? Waffle.partParameters.fieldOf(params || Waffle.partParameters.parameters(item, def))
      : {mpn: params?.MPN || "", manufacturer: params?.MANUFACTURER || "", supplier: params?.SUPPLIER || "", supplierPn: params?.["SUPPLIER PART NUMBER"] || ""};
    if (fields.mpn) pushIf(fields.mpn, fields.manufacturer, fields.supplier, fields.supplierPn, "preferred");
    for (const rel of def?.related || []) {
      if (rel?.kind === "alternate" && rel.mpn) pushIf(rel.mpn, rel.manufacturer, "", "", "alternate", rel.note);
    }
    return out;
  }

  // Highest-ranked usable (non-do-not-use) choice.
  function primary(choices) {
    return (choices || []).find(c => c.status !== "do-not-use") || null;
  }

  function usable(choices) {
    return (choices || []).filter(c => c.status !== "do-not-use");
  }

  function syncPrimaryParams(target, choices, options = {}) {
    const top = primary(choices);
    if (!top || !target) return false;
    const fk = globalThis.Waffle?.partParameters?.FIELD_KEYS;
    const mpnRe = fk?.mpn || /^MPN$|^MANUFACTURER PART NUMBER$/;
    const mfrRe = fk?.manufacturer || /^MANUFACTURER$/;
    const supRe = fk?.supplier || /^SUPPLIER$/;
    const skuRe = fk?.supplierPn || /^SUPPLIER PART NUMBER$/;
    const normKey = k => k.toUpperCase().replace(/[_\s]+/g, " ");
    if (options.existingOnly) {
      if (!target.parameters || typeof target.parameters !== "object") return false;
      let synced = false;
      for (const k of Object.keys(target.parameters)) {
        const nk = normKey(k);
        if (mpnRe.test(nk)) { target.parameters[k] = top.mpn; synced = true; }
        else if (top.manufacturer && mfrRe.test(nk)) { target.parameters[k] = top.manufacturer; synced = true; }
        else if (top.supplier && supRe.test(nk)) { target.parameters[k] = top.supplier; synced = true; }
        else if (top.supplierPn && skuRe.test(nk)) { target.parameters[k] = top.supplierPn; synced = true; }
      }
      return synced;
    }
    if (!target.parameters || typeof target.parameters !== "object") target.parameters = {};
    const keys = Object.keys(target.parameters);
    const findKey = (re, fallback) => keys.find(k => re.test(normKey(k))) || fallback;
    target.parameters[findKey(mpnRe, "Manufacturer Part Number")] = top.mpn;
    if (top.manufacturer) target.parameters[findKey(mfrRe, "Manufacturer")] = top.manufacturer;
    if (top.supplier) target.parameters[findKey(supRe, "Supplier")] = top.supplier;
    if (top.supplierPn) target.parameters[findKey(skuRe, "Supplier Part Number")] = top.supplierPn;
    return true;
  }

  function set(target, list, options = {}) {
    if (!target || typeof target !== "object") fail("target part or component is required.");
    const stripped = (list || []).map(e => (plain(e) ? (({derived, ...rest}) => rest)(e) : e));
    const next = validate(stripped);
    if (next.length) target.partChoices = next;
    else delete target.partChoices;
    if (options.syncPrimary !== false && next.length) syncPrimaryParams(target, next);
    return next;
  }

  function add(target, entry, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? target.partChoices.slice() : [];
    const rank = entry?.rank ?? (cur.length + 1);
    cur.push({...entry, rank});
    return set(target, cur, options);
  }

  function remove(target, indexOrId, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? target.partChoices.slice() : [];
    const idx = typeof indexOrId === "number" ? indexOrId : cur.findIndex(c => c.id === indexOrId);
    if (idx < 0 || idx >= cur.length) fail("no part choice at that position.");
    cur.splice(idx, 1);
    return set(target, cur, options);
  }

  function move(target, fromIdx, toIdx, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? normalise(target.partChoices) : [];
    if (fromIdx < 0 || fromIdx >= cur.length || toIdx < 0 || toIdx >= cur.length) return cur;
    const [item] = cur.splice(fromIdx, 1);
    cur.splice(toIdx, 0, item);
    return set(target, cur.map((c, i) => ({...c, rank: i + 1})), options);
  }

  function promote(target, indexOrId, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? normalise(target.partChoices) : [];
    const idx = typeof indexOrId === "number" ? indexOrId : cur.findIndex(c => c.id === indexOrId);
    if (idx < 0) return cur;
    return move(target, idx, 0, options);
  }

  function formatSummary(choices) {
    const list = choices || [];
    if (!list.length) return "";
    return list.map(c => "#" + c.rank + " " + c.mpn + (c.manufacturer ? " (" + c.manufacturer + ")" : "") + (c.status === "do-not-use" ? " [DNU]" : "")).join("; ");
  }

  function formatAlternates(choices) {
    const active = usable(choices);
    if (active.length <= 1) return "";
    return active.slice(1).map(c => c.mpn + (c.manufacturer ? " (" + c.manufacturer + ")" : "")).join("; ");
  }

  // ------------------------------------------------------------------ shared compact UI editor
  // Built strictly from UI library primitives (app/shell/ui/). Reusable in BOM detail pane & Properties.
  function renderEditor(container, opts) {
    const doc = container?.ownerDocument || document;
    const el = (tag, text, cls, attrs) => WaffleNavCommon.elWithAttributes(tag, text, cls, attrs);
    const {choices = [], onSave, relatedAlternates = [], compact = false} = opts;
    container.replaceChildren();
    const wrap = el("div", null, "pc-editor");
    const list = choices.map(c => (plain(c) ? (({derived, ...rest}) => rest)(c) : c));
    const K = globalThis.WaffleUIKit;

    const makeBtn = (label, fn, variant = "quiet", title = "") => K?.button
      ? K.button(label, {variant, size: "sm", run: fn, title})
      : (globalThis.WaffleUI?.nativeButton
        ? WaffleUI.nativeButton(label, null, null, title, {variant, size: "sm", run: fn})
        : (() => {
            const b = el("button", label, "ui-button");
            b.type = "button";
            b.dataset.variant = variant;
            b.dataset.size = "sm";
            if (title) b.title = title;
            b.onclick = fn;
            return b;
          })());

    const makeMoveBtn = (dir, label, fn, disabled) => {
      const cls = dir < 0 ? "pc-move-up" : "pc-move-down";
      const b = K?.iconButton
        ? K.iconButton("chevron", label, {size: "sm", run: fn, disabled, doc})
        : (() => {
            const btn = el("button", null, "ui-icon-button", {"aria-label": label, title: label});
            btn.type = "button";
            btn.dataset.size = "sm";
            btn.disabled = !!disabled;
            btn.onclick = fn;
            const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("class", "icon");
            svg.setAttribute("aria-hidden", "true");
            const use = doc.createElementNS("http://www.w3.org/2000/svg", "use");
            use.setAttribute("href", "#i-chevron");
            svg.append(use);
            btn.append(svg);
            return btn;
          })();
      b.classList.add(cls);
      return b;
    };

    if (list.length) {
      const ol = el("ol", null, "pc-list");
      list.forEach((c, idx) => {
        const li = el("li", null, "pc-row");
        const rankBadge = el("span", "#" + c.rank, "ui-count");
        if (c.rank === 1 && c.status !== "do-not-use") rankBadge.dataset.tone = "accent";
        const main = el("div", null, "pc-main");
        const mpnLine = el("div", null, "pc-mpn-line");
        mpnLine.append(el("strong", c.mpn, "pc-mpn"));
        if (c.manufacturer) mpnLine.append(el("span", c.manufacturer, "pc-mfr"));
        const stBadge = el("span", STATUS_LABELS[c.status] || c.status, "ui-badge");
        if (STATUS_TONES[c.status]) stBadge.dataset.tone = STATUS_TONES[c.status];
        mpnLine.append(stBadge);
        main.append(mpnLine);
        if (c.supplier || c.supplierPn || c.note) {
          const sub = [c.supplier, c.supplierPn, c.note].filter(Boolean).join(" · ");
          main.append(el("span", sub, "pc-sub"));
        }
        const acts = el("div", null, "pc-actions");
        const stSel = el("select", null, "ui-compact-field pc-status-sel", {"aria-label": "Status for " + c.mpn});
        for (const st of STATUSES) stSel.add(new Option(STATUS_LABELS[st], st));
        stSel.value = c.status;
        stSel.onchange = () => {
          const next = list.map((x, i) => i === idx ? {...x, status: stSel.value} : x);
          onSave(next, "update status for " + c.mpn);
        };
        const up = makeMoveBtn(-1, "Move " + c.mpn + " up", () => {
          if (idx === 0) return;
          const next = list.slice();
          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
          onSave(next.map((x, i) => ({...x, rank: i + 1})), "move " + c.mpn + " up");
        }, idx === 0);
        const down = makeMoveBtn(1, "Move " + c.mpn + " down", () => {
          if (idx >= list.length - 1) return;
          const next = list.slice();
          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
          onSave(next.map((x, i) => ({...x, rank: i + 1})), "move " + c.mpn + " down");
        }, idx >= list.length - 1);
        const del = makeBtn("Remove", () => {
          const next = list.filter((_, i) => i !== idx).map((x, i) => ({...x, rank: i + 1}));
          onSave(next, "remove " + c.mpn);
        }, "quiet", "Remove this part choice");
        if (!compact) acts.append(stSel);
        acts.append(up, down, del);
        li.append(rankBadge, main, acts);
        ol.append(li);
      });
      wrap.append(ol);
    } else {
      wrap.append(el("p", "No ranked part choices saved yet. Add one or more manufacturer part numbers below.", "ui-empty"));
    }

    // Inline add form
    const form = el("form", null, "pc-add-form");
    const mpnIn = el("input", null, "ui-field pc-in-mpn", {type: "text", placeholder: "MPN (e.g. RC0603FR-0710KL)", "aria-label": "Manufacturer part number", maxlength: "120"});
    const mfrIn = el("input", null, "ui-field pc-in-mfr", {type: "text", placeholder: "Manufacturer", "aria-label": "Manufacturer", maxlength: "120"});
    const supIn = el("input", null, "ui-field pc-in-sup", {type: "text", placeholder: "Supplier", "aria-label": "Supplier", maxlength: "80"});
    const skuIn = el("input", null, "ui-field pc-in-sku", {type: "text", placeholder: "Supplier SKU", "aria-label": "Supplier part number", maxlength: "120"});
    const addBtn = el("button", "Add choice", "ui-button");
    addBtn.type = "submit";
    addBtn.dataset.size = "sm";
    form.onsubmit = e => {
      e.preventDefault();
      const mpn = clean(mpnIn.value);
      if (!mpn) { mpnIn.focus(); return; }
      const entry = {
        id: makeId(),
        mpn,
        manufacturer: clean(mfrIn.value) || undefined,
        supplier: clean(supIn.value) || undefined,
        supplierPn: clean(skuIn.value) || undefined,
        rank: list.length + 1,
        status: list.length === 0 ? "preferred" : "alternate"
      };
      onSave([...list, entry], "add part choice " + mpn);
    };
    if (compact) form.append(mpnIn, mfrIn, addBtn);
    else form.append(mpnIn, mfrIn, supIn, skuIn, addBtn);
    wrap.append(form);

    // Optional one-click import from def.related alternates not already in partChoices
    const existingKeys = new Set(list.map(c => normMpn(c.mpn)));
    const importable = (relatedAlternates || []).filter(r => r?.kind === "alternate" && r.mpn && !existingKeys.has(normMpn(r.mpn)));
    if (importable.length) {
      wrap.append(makeBtn("Import " + importable.length + " from related components", () => {
        const added = importable.map((r, i) => ({
          id: makeId(), mpn: r.mpn, manufacturer: r.manufacturer || undefined,
          rank: list.length + i + 1, status: "alternate", note: r.note || undefined
        }));
        onSave([...list, ...added], "import alternates from related components");
      }, "quiet"));
    }

    container.append(wrap);
    return wrap;
  }

  return Object.freeze({
    MAX, STATUSES, STATUS_LABELS, STATUS_TONES,
    validate, normalise, stored, resolve, primary, usable, syncPrimaryParams,
    set, add, remove, move, promote, formatSummary, formatAlternates, renderEditor
  });
})();
