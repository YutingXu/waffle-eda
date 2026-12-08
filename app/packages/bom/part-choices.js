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

  const ALLOWED = new Set(["id", "mpn", "manufacturer", "supplier", "supplierPn", "rank", "status", "note"]);
  const OPT_FIELDS = [["manufacturer", 120, "manufacturer name"], ["supplier", 80, "supplier name"], ["supplierPn", 120, "supplier part number"], ["note", 500, "note"]];

  function cleanEntry(e, index, lenient = false) {
    if (!plain(e)) fail("each part choice must be an object.");
    const out = {};
    if (lenient) {
      for (const [k, v] of Object.entries(e)) if (!ALLOWED.has(k)) out[k] = v;
    } else {
      for (const k of Object.keys(e)) if (!ALLOWED.has(k)) fail("unsupported field " + k + ".");
    }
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
    const raw = item?.partChoices?.length ? item.partChoices : def?.partChoices?.length ? def.partChoices : null;
    return Array.isArray(raw) ? normalise(raw.map((e, i) => cleanEntry(e, i, true))) : [];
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
    if (options.existingOnly && (!target.parameters || typeof target.parameters !== "object")) return false;
    if (!target.parameters || typeof target.parameters !== "object") target.parameters = {};
    const {FIELD_KEYS: fk, paramKey} = globalThis.Waffle?.partParameters || {};
    const normKey = paramKey || (k => k.toUpperCase().replace(/[_\s]+/g, " "));
    const FIELDS = [
      ["mpn", fk?.mpn || /^MPN$|^MANUFACTURER PART NUMBER$/, "Manufacturer Part Number"],
      ["manufacturer", fk?.manufacturer || /^MANUFACTURER$/, "Manufacturer"],
      ["supplier", fk?.supplier || /^SUPPLIER$/, "Supplier"],
      ["supplierPn", fk?.supplierPn || /^SUPPLIER PART NUMBER$/, "Supplier Part Number"]
    ];
    let synced = false;
    const keys = Object.keys(target.parameters);
    for (const [f, re, fallback] of FIELDS) {
      const matches = keys.filter(k => re.test(normKey(k)));
      if (matches.length) {
        for (const k of matches) {
          if (top[f]) target.parameters[k] = top[f];
          else delete target.parameters[k];
        }
        synced = true;
      } else if (!options.existingOnly && top[f]) {
        target.parameters[fallback] = top[f];
        synced = true;
      }
    }
    return synced;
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

  const idxOf = (cur, id) => (typeof id === "number" ? id : cur.findIndex(c => c.id === id));

  function remove(target, indexOrId, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? normalise(target.partChoices) : [];
    const idx = idxOf(cur, indexOrId);
    if (idx < 0 || idx >= cur.length) fail("no part choice at that position.");
    cur.splice(idx, 1);
    return set(target, cur, options);
  }

  function move(target, fromIdxOrId, toIdx, options = {}) {
    const cur = Array.isArray(target?.partChoices) ? normalise(target.partChoices) : [];
    const fromIdx = idxOf(cur, fromIdxOrId);
    if (fromIdx < 0 || fromIdx >= cur.length || toIdx < 0 || toIdx >= cur.length) return cur;
    const [item] = cur.splice(fromIdx, 1);
    cur.splice(toIdx, 0, item);
    return set(target, cur.map((c, i) => ({...c, rank: i + 1})), options);
  }

  const promote = (target, indexOrId, options = {}) => move(target, indexOrId, 0, options);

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

    if (list.length) {
      const ol = el("ol", null, "pc-list");
      list.forEach((c, idx) => {
        const li = el("li", null, "pc-row");
        const rankBadge = K.count("#" + c.rank, {tone: c.rank === 1 && c.status !== "do-not-use" ? "accent" : ""});
        const main = el("div", null, "pc-main");
        const mpnLine = el("div", null, "pc-mpn-line");
        mpnLine.append(el("strong", c.mpn, "pc-mpn"));
        if (c.manufacturer) mpnLine.append(el("span", c.manufacturer, "pc-mfr"));
        mpnLine.append(K.badge(STATUS_LABELS[c.status] || c.status, STATUS_TONES[c.status]));
        main.append(mpnLine);
        if (c.supplier || c.supplierPn || c.note) main.append(el("span", [c.supplier, c.supplierPn, c.note].filter(Boolean).join(" · "), "pc-sub"));
        const acts = el("div", null, "pc-actions");
        if (!compact) {
          const stSel = el("select", null, "ui-compact-field pc-status-sel", {"aria-label": "Status for " + c.mpn});
          for (const st of STATUSES) stSel.add(new Option(STATUS_LABELS[st], st));
          stSel.value = c.status;
          stSel.onchange = () => onSave(list.map((x, i) => i === idx ? {...x, status: stSel.value} : x), "update status for " + c.mpn);
          acts.append(stSel);
        }
        const moveBtn = dir => {
          const disabled = dir < 0 ? idx === 0 : idx >= list.length - 1;
          const b = K.iconButton("chevron", "Move " + c.mpn + (dir < 0 ? " up" : " down"), {
            size: "sm", disabled, doc, run: () => {
              if (disabled) return;
              const next = list.slice(), j = idx + dir;
              [next[j], next[idx]] = [next[idx], next[j]];
              onSave(next.map((x, i) => ({...x, rank: i + 1})), "move " + c.mpn + (dir < 0 ? " up" : " down"));
            }
          });
          b.classList.add(dir < 0 ? "pc-move-up" : "pc-move-down");
          return b;
        };
        acts.append(moveBtn(-1), moveBtn(1), K.button("Remove", {
          variant: "quiet", size: "sm", title: "Remove this part choice",
          run: () => onSave(list.filter((_, i) => i !== idx).map((x, i) => ({...x, rank: i + 1})), "remove " + c.mpn)
        }));
        li.append(rankBadge, main, acts);
        ol.append(li);
      });
      wrap.append(ol);
    } else {
      wrap.append(el("p", "No ranked part choices saved yet. Add one or more manufacturer part numbers below.", "ui-empty"));
    }

    // Inline add form
    const form = el("form", null, "pc-add-form");
    const fields = [
      ["mpn", "pc-in-mpn", "MPN (e.g. RC0603FR-0710KL)", "Manufacturer part number", "120"],
      ["manufacturer", "pc-in-mfr", "Manufacturer", "Manufacturer", "120"],
      ...(compact ? [] : [["supplier", "pc-in-sup", "Supplier", "Supplier", "80"], ["supplierPn", "pc-in-sku", "Supplier SKU", "Supplier part number", "120"]])
    ];
    const inputs = Object.fromEntries(fields.map(([k, cls, placeholder, aria, maxlength]) =>
      [k, el("input", null, "ui-field " + cls, {type: "text", placeholder, "aria-label": aria, maxlength})]));
    const addBtn = Object.assign(K.button("Add choice", {size: "sm"}), {type: "submit"});
    form.onsubmit = e => {
      e.preventDefault();
      const mpn = clean(inputs.mpn.value);
      if (!mpn) { inputs.mpn.focus(); return; }
      const entry = {
        id: makeId(), mpn,
        manufacturer: clean(inputs.manufacturer.value) || undefined,
        supplier: clean(inputs.supplier?.value) || undefined,
        supplierPn: clean(inputs.supplierPn?.value) || undefined,
        rank: list.length + 1, status: list.length === 0 ? "preferred" : "alternate"
      };
      onSave([...list, entry], "add part choice " + mpn);
    };
    form.append(...Object.values(inputs), addBtn);
    wrap.append(form);

    // Optional one-click import from def.related alternates not already in partChoices
    const existingKeys = new Set(list.map(c => normMpn(c.mpn)));
    const importable = (relatedAlternates || []).filter(r => r?.kind === "alternate" && r.mpn && !existingKeys.has(normMpn(r.mpn)));
    if (importable.length) {
      wrap.append(K.button("Import " + importable.length + " from related components", {
        variant: "quiet", size: "sm", run: () => {
          const added = importable.map((r, i) => ({
            id: makeId(), mpn: r.mpn, manufacturer: r.manufacturer || undefined,
            rank: list.length + i + 1, status: "alternate", note: r.note || undefined
          }));
          onSave([...list, ...added], "import alternates from related components");
        }
      }));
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
