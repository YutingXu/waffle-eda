"use strict";
// Shared Design Query Language filter adapter for every object-filtering UI surface.
// Evaluates native and classic Design Queries through WaffleQuery.run (one code path)
// with automatic plain-text substring fallback, autocomplete (WaffleQueryComplete),
// and live lint feedback (WaffleQueryLint).
if (typeof module !== "undefined" && typeof require === "function") {
  if (!globalThis.WaffleQuery) require("./query.js");
  if (!globalThis.WaffleQueryLint) require("./query-lint.js");
}

globalThis.WaffleQueryFilter = (() => {
  const G = globalThis;
  const lower = s => String(s ?? "").trim().toLowerCase();
  const EMPTY_SET = Object.freeze(new Set());

  // Classic Altium predicates/functions (case-sensitive CamelCase or explicit classic call `Fn(...)` to avoid false positives on plain words).
  const CLASSIC_PRED_RE = /\b(?:Is(?:Track|Via|Pad|Pin|Component|Part|Polygon|Wire|NetLabel|Port|Power|PowerPort|SheetSymbol|Junction|Arc|Region|Fill|Text|Graphic|SMD|SMDPad|THPad|ThruHole|ThroughHole|Locked|DiffPair|DifferentialPair|Teardrop|Keepout|Room|Bus|Harness|TopLayer|BottomLayer|SOIC|LCC|BGA)|In(?:Net|NetClass|Component|ComponentClass|Room|NamedPolygon|PolygonNamed|AnyPolygon|DifferentialPair|DifferentialPairClass|DiffPair|DiffPairClass|AnyDifferentialPair|Signal|SignalName|xSignal|xSignalClass|AnyNet|Polygon)|On(?:Layer|Top|Bottom|TopLayer|BottomLayer|Mid|Outside|MultiLayer|Signal|Sheet|Document)|Has(?:Footprint|Pad|Tag)|WithinRoom)\b/;
  const NATIVE_CLAUSE_TAIL_RE = /^\s+(?:where|in|on|near)\b/i;
  const BARE_SPECIFIC_KINDS = new Set(["resistor", "capacitor", "inductor", "led", "via", "track", "pad", "polygon", "keepout", "room", "arc", "region", "wire", "bus", "port", "power"]);
  const KNOWN_OP_FIELDS = new Set(["width", "length", "holesize", "hole", "holediameter", "diameter", "size", "x", "y", "rotation", "angle", "value", "comment", "designator", "ref", "footprint", "layer", "net", "name", "text", "side", "locked", "plated", "padisplated", "pinnumber", "pincount", "signal", "polarity"]);
  const FIELD_COMPARE_RE = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(?:>=|<=|!=|==|[<>]|=|\blike\b)\s*\S/i;

  function parserKinds() {
    return G.WaffleDesignQueryParser?.kinds || BARE_SPECIFIC_KINDS;
  }

  function looksLikeQuery(raw, domain = "items") {
    const s = String(raw ?? "").trim();
    if (!s) return false;
    if (s[0] === "=" || s[0] === "?") return s.length > 1;
    if (CLASSIC_PRED_RE.test(s)) return true;
    const head = /^([A-Za-z]+)(.*)$/s.exec(s);
    if (head) {
      const k = head[1].toLowerCase();
      if (parserKinds().has(k)) {
        if (NATIVE_CLAUSE_TAIL_RE.test(head[2])) return true;
        if (!head[2] && domain !== "nets" && BARE_SPECIFIC_KINDS.has(k)) return true;
      }
    }
    const cmp = FIELD_COMPARE_RE.exec(s);
    if (cmp && KNOWN_OP_FIELDS.has(cmp[1].toLowerCase())) return true;
    return false;
  }

  function stripExplicitPrefix(raw) {
    const s = String(raw ?? "").trim();
    return (s[0] === "=" || s[0] === "?") ? s.slice(1).trim() : s;
  }

  function collectItemNets(project, doc, item, nets, schNetsCache) {
    if (!item) return;
    if (item.net) nets.add(lower(item.net));
    if ((item.kind === "netlabel" || item.kind === "power" || item.kind === "port" || item.kind === "offsheet") && (item.text || item.name)) {
      nets.add(lower(item.text || item.name));
    }
    if (item.pinNets && typeof item.pinNets === "object") {
      for (const n of Object.values(item.pinNets)) if (n) nets.add(lower(n));
    }
    if (doc?.kind === "schematic" && item.kind === "wire") {
      let sn = schNetsCache.get(doc);
      if (sn === undefined) {
        try {
          const defs = new Map((project?.library || []).map(d => [d.id, d]));
          sn = G.WaffleHierarchy && project ? G.WaffleHierarchy.sheetNets(project, doc, defs) : G.Waffle?.connectivity?.(doc, defs);
        } catch { sn = null; }
        schNetsCache.set(doc, sn);
      }
      const wn = sn?.byWire?.get?.(item.id);
      if (wn) nets.add(lower(wn));
    }
  }

  function emptyMatcher() {
    return Object.freeze({
      active: false,
      mode: "empty",
      text: "",
      expr: "",
      error: null,
      lint: null,
      ids: EMPTY_SET,
      subKeys: EMPTY_SET,
      nets: EMPTY_SET,
      refs: EMPTY_SET,
      count: 0,
      matchesItem: () => true,
      matchesPart: () => true,
      matchesNet: () => true,
      matchesPin: () => true,
      matchesText: () => true
    });
  }

  function textMatcher(trimmed) {
    const q = trimmed.toLowerCase();
    const has = v => v != null && String(v).toLowerCase().includes(q);
    return Object.freeze({
      active: true,
      mode: "text",
      text: q,
      expr: trimmed,
      error: null,
      lint: null,
      ids: EMPTY_SET,
      subKeys: EMPTY_SET,
      nets: EMPTY_SET,
      refs: EMPTY_SET,
      count: 0,
      matchesItem(item, fallback) {
        if (fallback !== undefined) return has(fallback);
        if (!item) return false;
        return has(item.ref) || has(item.value) || has(item.name) || has(item.text) || has(item.net) || has(item.kind) || has(item.layer);
      },
      matchesPart(partOrRef, fallback) {
        if (fallback !== undefined) return has(fallback);
        if (typeof partOrRef === "string") return has(partOrRef);
        if (!partOrRef) return false;
        return has(partOrRef.ref || partOrRef.designator) || has(partOrRef.value) || has(partOrRef.footprint) || has(partOrRef.description);
      },
      matchesNet(netName, fallback) {
        return fallback !== undefined ? has(fallback) : has(netName);
      },
      matchesPin(partId, pin, net, fallback) {
        return fallback !== undefined ? has(fallback) : has(pin) || has(net);
      },
      matchesText: has
    });
  }

  // Single-entry memoization prevents double compilation on the same keystroke (e.g. picker + table).
  let lastCache = null;

  function compile(raw, project, doc, opts = {}) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) return emptyMatcher();
    const domain = typeof opts.domain === "function" ? opts.domain() : (opts.domain || "items");
    const explicit = trimmed[0] === "=" || trimmed[0] === "?";
    if (!looksLikeQuery(trimmed, domain)) return textMatcher(trimmed);

    const expr = stripExplicitPrefix(trimmed);
    const Q = G.WaffleQuery;
    if (!expr || !Q?.run) return textMatcher(trimmed);

    const rev = opts.revision ?? G.WaffleNavHost?.revision?.() ?? null;
    if (lastCache && rev != null && lastCache.raw === trimmed && lastCache.project === project && lastCache.doc === doc &&
        lastCache.rev === rev && lastCache.domain === domain && !opts.docs) {
      return lastCache.result;
    }

    const rawDocs = Array.isArray(opts.docs) && opts.docs.length
      ? opts.docs
      : doc && doc.kind !== "panel"
        ? [doc]
        : (project?.documents || []).filter(d => d && (d.kind === "pcb" || d.kind === "schematic"));

    const ids = new Set();
    const subKeys = new Set();
    const nets = new Set();
    const refs = new Set();
    const schNetsCache = new WeakMap();
    let count = 0;
    let firstError = null;
    let sawNetQuery = false;
    let sawSubsOnly = false;
    let anySucceeded = false;

    for (const d of rawDocs) {
      if (!d || d.kind === "panel") continue;
      try {
        const res = Q.run(project, d, expr, {
          defs: opts.defs,
          revision: opts.revision,
          timeLimit: opts.timeLimit ?? 80
        });
        anySucceeded = true;
        count += res.count || 0;
        if (res.kind === "net") {
          sawNetQuery = true;
          for (const id of res.ids || []) {
            if (typeof id === "string" && id.startsWith("net/")) nets.add(lower(id.slice(4)));
          }
        } else {
          const byId = new Map();
          for (const it of d.items || []) byId.set(it.id, it);
          for (const id of res.ids || []) {
            ids.add(id);
            const it = byId.get(id);
            if (!it) continue;
            if (it.kind === "part" && it.ref) refs.add(lower(it.ref));
            if (domain === "nets") collectItemNets(project, d, it, nets, schNetsCache);
          }
        }
        if ((res.subs || []).length && !(res.ids || []).length) sawSubsOnly = true;
        for (const sub of res.subs || []) {
          if (sub.ownerId) {
            ids.add(sub.ownerId);
            if (sub.pin != null) subKeys.add(sub.ownerId + "/" + String(sub.pin));
          }
          if (sub.part?.ref) refs.add(lower(sub.part.ref));
          if (domain === "nets" && sub.net) nets.add(lower(sub.net));
        }
      } catch (e) {
        firstError ||= e?.message || String(e);
      }
    }

    if (!anySucceeded && firstError) {
      // Only lock into zero-match error mode when the user explicitly requested query mode (`=`/`?`).
      // Unprefixed strings that fail to compile fall back smoothly to plain-text filtering.
      if (!explicit) return textMatcher(trimmed);
      const errResult = Object.freeze({
        active: true,
        mode: "error",
        text: trimmed.toLowerCase(),
        expr,
        error: firstError,
        lint: null,
        ids: EMPTY_SET,
        subKeys: EMPTY_SET,
        nets: EMPTY_SET,
        refs: EMPTY_SET,
        count: 0,
        matchesItem: () => false,
        matchesPart: () => false,
        matchesNet: () => false,
        matchesPin: () => false,
        matchesText: () => false
      });
      if (rev != null && !opts.docs) lastCache = {raw: trimmed, project, doc, rev, domain, result: errResult};
      return errResult;
    }

    const result = Object.freeze({
      active: true,
      mode: "query",
      text: trimmed.toLowerCase(),
      expr,
      error: null,
      lint: null,
      ids,
      subKeys,
      nets,
      refs,
      count,
      matchesItem(item) {
        if (!item) return false;
        if (ids.has(item.id)) return true;
        if (sawNetQuery) {
          const n = item.net || ((item.kind === "netlabel" || item.kind === "power" || item.kind === "port" || item.kind === "offsheet") ? (item.text || item.name) : "");
          if (n && nets.has(lower(n))) return true;
          if (item.pinNets && typeof item.pinNets === "object") {
            for (const pn of Object.values(item.pinNets)) if (pn && nets.has(lower(pn))) return true;
          }
        }
        return false;
      },
      matchesPart(partOrRef) {
        if (!partOrRef) return false;
        if (typeof partOrRef === "string") return refs.has(lower(partOrRef));
        if (partOrRef.id && ids.has(partOrRef.id)) return true;
        const ref = partOrRef.ref || partOrRef.designator;
        if (ref && refs.has(lower(ref))) return true;
        if (sawNetQuery && partOrRef.pinNets) {
          for (const n of Object.values(partOrRef.pinNets)) if (n && nets.has(lower(n))) return true;
        }
        return false;
      },
      matchesNet(netName) {
        return !!netName && nets.has(lower(netName));
      },
      matchesPin(partId, pin, netName) {
        if (sawSubsOnly && partId && pin != null) return subKeys.has(partId + "/" + String(pin));
        if (partId && ids.has(partId)) return true;
        if (netName && nets.has(lower(netName))) return true;
        return false;
      },
      matchesText() {
        return false;
      }
    });
    if (rev != null && !opts.docs) lastCache = {raw: trimmed, project, doc, rev, domain, result};
    return result;
  }

  const attachedFilters = new WeakMap();
  function attach(input, opts = {}) {
    if (!input) return Object.freeze({dispose() {}, isQuery: () => false, completer: null});
    attachedFilters.get(input)?.dispose?.();
    input.dataset.queryFilter = "true";
    const baseTitle = input.getAttribute("title");
    const resolveDomain = () => typeof opts.domain === "function" ? opts.domain() : (opts.domain || "items");
    const resolveProject = () => typeof opts.project === "function" ? opts.project() : (opts.project || G.WaffleNavHost?.project?.());
    const resolveDoc = () => typeof opts.doc === "function" ? opts.doc() : (opts.doc || G.WaffleNavHost?.doc?.());

    const completer = opts.complete !== false && G.WaffleQueryComplete?.attach
      ? G.WaffleQueryComplete.attach(input, {
          container: opts.container || null,
          floating: opts.floating !== undefined ? opts.floating : !opts.container,
          shouldSuggest: opts.onlyWhenQuery === false ? null : val => {
            const s = String(val ?? "");
            if (!s) return false;
            if (s[0] === "=" || s[0] === "?") return true;
            if (looksLikeQuery(s, resolveDomain())) return true;
            const head = /^([A-Za-z]+)\s/.exec(s);
            return !!(head && parserKinds().has(head[1].toLowerCase())) || /^(?:Is|In|On|Has)[A-Z]/.test(s.trim());
          },
          project: resolveProject,
          label: opts.label || "Query suggestions",
          limit: opts.limit ?? 8,
          onAccept: () => { opts.onAccept?.(); }
        })
      : null;

    const ac = new AbortController();
    let lintTimer = 0;
    const runLintFeedback = () => {
      const val = input.value || "";
      const isQ = looksLikeQuery(val, resolveDomain());
      input.dataset.queryActive = isQ ? "true" : "false";
      if (!isQ) {
        input.removeAttribute("aria-invalid");
        if (baseTitle == null) input.removeAttribute("title"); else input.title = baseTitle;
        if (opts.status) { opts.status.textContent = ""; delete opts.status.dataset.tone; }
        return;
      }
      const expr = stripExplicitPrefix(val);
      const lint = G.WaffleQueryLint?.lint?.(expr, {project: resolveProject(), doc: resolveDoc(), context: "read"});
      const first = lint?.issues?.[0] || null;
      if (first?.severity === "error") {
        input.setAttribute("aria-invalid", "true");
        input.title = first.message;
        if (opts.status) { opts.status.textContent = first.message; opts.status.dataset.tone = "danger"; }
      } else if (first) {
        input.removeAttribute("aria-invalid");
        input.title = first.message;
        if (opts.status) { opts.status.textContent = first.message; opts.status.dataset.tone = first.severity === "warning" ? "warning" : "info"; }
      } else {
        input.removeAttribute("aria-invalid");
        if (baseTitle == null) input.removeAttribute("title"); else input.title = baseTitle;
        if (opts.status) { opts.status.textContent = ""; delete opts.status.dataset.tone; }
      }
    };
    const updateFeedback = () => {
      clearTimeout(lintTimer);
      if (!looksLikeQuery(input.value || "", resolveDomain())) { runLintFeedback(); return; }
      lintTimer = setTimeout(runLintFeedback, 150);
    };
    input.addEventListener("input", updateFeedback, {signal: ac.signal});
    if (input.value) runLintFeedback();

    const api = Object.freeze({
      isQuery: () => looksLikeQuery(input.value, resolveDomain()),
      completer,
      dispose() {
        clearTimeout(lintTimer);
        ac.abort();
        if (attachedFilters.get(input) === api) attachedFilters.delete(input);
        completer?.dispose?.();
        delete input.dataset.queryFilter;
        delete input.dataset.queryActive;
      }
    });
    attachedFilters.set(input, api);
    return api;
  }

  return Object.freeze({looksLikeQuery, stripExplicitPrefix, compile, attach});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryFilter;
