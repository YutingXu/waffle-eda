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

  const NATIVE_CLAUSE_TAIL_RE = /^\s+(?:where|in|on|near)\b/i;
  const FIELD_COMPARE_RE = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(?:>=|<=|!=|==|[<>]|=|\blike\b)\s*\S/i;
  const FALLBACK_KINDS = new Set(["object", "part", "component", "resistor", "capacitor", "inductor", "led", "track", "arc", "via", "pad", "pin", "hole", "net", "polygon", "region", "fill", "keepout", "room", "wire", "bus", "port", "power"]);

  let cachedClassicRe = null, cachedClassicSource = null;
  function classicPredicateRe() {
    const names = G.WaffleQueryExchange?.reader?.names?.();
    if (cachedClassicRe && cachedClassicSource === G.WaffleQueryExchange) return cachedClassicRe;
    const words = names
      ? [...names.predicates.filter(p => p !== "All"), ...names.functions]
      : ["IsTrack", "IsVia", "IsPad", "IsPin", "IsComponent", "IsPolygon", "IsWire", "IsNetLabel", "IsPort", "IsPowerPort", "IsArc", "IsRegion", "IsFill", "IsText", "IsKeepout", "IsSMD", "IsSMDPad", "IsTHPad", "IsThruHole", "IsLocked", "IsDiffPair", "IsTeardrop", "InNet", "InNetClass", "InComponent", "InComponentClass", "OnLayer", "OnTop", "OnBottom", "InRoom", "HasFootprint", "HasPad", "HasTag", "InSignal", "InDifferentialPair", "InPolygon", "InAnyNet"];
    cachedClassicSource = G.WaffleQueryExchange || null;
    cachedClassicRe = new RegExp("\\b(?:" + words.join("|") + ")\\b");
    return cachedClassicRe;
  }

  let cachedOpFields = null, cachedFieldsOwner = null;
  function knownOpFields() {
    if (cachedOpFields && cachedFieldsOwner === G.WaffleQueryFields) return cachedOpFields;
    const set = new Set(["width", "length", "holesize", "hole", "holediameter", "diameter", "size", "x", "y", "rotation", "angle", "value", "comment", "designator", "ref", "footprint", "layer", "net", "name", "text", "side", "locked", "plated", "padisplated", "pinnumber", "pincount", "signal", "polarity"]);
    const F = G.WaffleQueryFields;
    if (F?.complete) {
      for (const f of F.complete(null, {kind: "object"})) {
        if (f?.id) set.add(f.id.toLowerCase());
        for (const k of f?.keys || []) set.add(k.toLowerCase());
      }
    }
    const props = G.WaffleQueryExchange?.reader?.names?.()?.properties;
    if (props) for (const p of props) set.add(p.toLowerCase());
    cachedFieldsOwner = F || null;
    cachedOpFields = set;
    return set;
  }

  function parserKinds() {
    return G.WaffleDesignQueryParser?.kinds || FALLBACK_KINDS;
  }

  function looksLikeQuery(raw) {
    const s = String(raw ?? "").trim();
    if (!s) return false;
    if (s[0] === "=" || s[0] === "?") return s.length > 1;
    if (classicPredicateRe().test(s)) return true;
    const head = /^([A-Za-z]+)(.*)$/s.exec(s);
    if (head && parserKinds().has(head[1].toLowerCase()) && NATIVE_CLAUSE_TAIL_RE.test(head[2])) {
      return true;
    }
    const cmp = FIELD_COMPARE_RE.exec(s);
    if (cmp && knownOpFields().has(cmp[1].toLowerCase())) return true;
    return false;
  }

  function stripExplicitPrefix(raw) {
    const s = String(raw ?? "").trim();
    return (s[0] === "=" || s[0] === "?") ? s.slice(1).trim() : s;
  }

  function getSheetNets(project, doc, cache) {
    let sn = cache.get(doc);
    if (sn === undefined) {
      try {
        const defs = new Map((project?.library || []).map(d => [d.id, d]));
        sn = G.WaffleHierarchy && project ? G.WaffleHierarchy.sheetNets(project, doc, defs) : G.Waffle?.connectivity?.(doc, defs);
      } catch { sn = null; }
      cache.set(doc, sn);
    }
    return sn;
  }

  function collectItemNets(project, doc, item, nets, schNetsCache) {
    if (!item) return;
    if (item.net) nets.add(lower(item.net));
    if (item.pinNets && typeof item.pinNets === "object") {
      for (const n of Object.values(item.pinNets)) if (n) nets.add(lower(n));
    }
    if (doc?.kind === "schematic") {
      const n = G.Waffle.itemNet(doc, item, () => getSheetNets(project, doc, schNetsCache));
      if (n) nets.add(lower(n));
    }
  }

  function emptyMatcher() {
    return Object.freeze({
      active: false,
      mode: "empty",
      text: "",
      expr: "",
      error: null,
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

  // Small bounded LRU cache keyed by project -> Map<key, {result, defs}>.
  const filterCache = new WeakMap();
  function cacheStamp(project, rawDocs, opts) {
    const rev = opts.revision ?? G.WaffleNavHost?.revision?.() ?? null;
    const store = opts.store || (G.WaffleJournal?.root?.() === project ? G.WaffleJournal : null);
    const dragStore = opts.store ?? G.WaffleJournal;
    if (store?.unrecorded?.()) return null;
    let hasVersion = rev != null;
    const parts = [rev ?? "", store?.libraryVersion?.() ?? (project.library?.length || 0),
      project.signals?.signals?.length || 0, project.signals?.tags?.length || 0, project.rules?.list?.length || 0];
    for (const d of rawDocs) {
      if (dragStore?.dragging?.(d)) return null;
      const v = store?.documentVersions?.(d, project);
      if (v) { hasVersion = true; parts.push(d.id, v.seq, v.floor, v.outer, v.project, v.parameters, v.library); }
      else parts.push(d.id, d.items?.length ?? 0);
    }
    if (!hasVersion) return null;
    return parts.join("|");
  }

  function compile(raw, project, doc, opts = {}) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) return emptyMatcher();
    const domain = typeof opts.domain === "function" ? opts.domain() : (opts.domain || "items");
    const explicit = trimmed[0] === "=" || trimmed[0] === "?";
    if (!looksLikeQuery(trimmed, domain)) return textMatcher(trimmed);

    const expr = stripExplicitPrefix(trimmed);
    const Q = G.WaffleQuery;
    if (!expr || !Q?.run) return textMatcher(trimmed);

    let rawDocs = Array.isArray(opts.docs) && opts.docs.length
      ? opts.docs.filter(d => d && d.kind !== "panel")
      : doc && doc.kind !== "panel"
        ? [doc]
        : (project?.documents || []).filter(d => d && (d.kind === "pcb" || d.kind === "schematic"));

    // Skip incompatible document kinds when searching across multiple documents.
    if (rawDocs.length > 1) {
      const parsedKind = G.WaffleDesignQueryParser?.parse?.(expr)?.kind;
      if (parsedKind && G.WaffleQueryFields.PCB_ONLY_KINDS.has(parsedKind)) {
        const pcbs = rawDocs.filter(d => d.kind === "pcb");
        if (pcbs.length) rawDocs = pcbs;
      } else if (parsedKind && G.WaffleQueryFields.SCH_ONLY_KINDS.has(parsedKind)) {
        const schs = rawDocs.filter(d => d.kind === "schematic");
        if (schs.length) rawDocs = schs;
      }
    }

    const stamp = project && !opts.strict ? cacheStamp(project, rawDocs, opts) : null;
    const cacheKey = stamp != null ? trimmed + "\0" + domain + "\0" + stamp : null;
    if (cacheKey) {
      const bucket = filterCache.get(project);
      const hit = bucket?.get(cacheKey);
      if (hit && hit.defs === opts.defs) return hit.result;
    }

    const storeCache = result => {
      if (!cacheKey) return result;
      let bucket = filterCache.get(project);
      if (!bucket) filterCache.set(project, bucket = new Map());
      if (bucket.size >= 16) bucket.delete(bucket.keys().next().value);
      bucket.set(cacheKey, {result, defs: opts.defs});
      return result;
    };

    const ids = new Set();
    const subOwnerIds = new Set();
    const subKeys = new Set();
    const nets = new Set();
    const refs = new Set();
    const schNetsCache = new WeakMap();
    let count = 0;
    let firstError = null;
    let sawNetQuery = false;
    let sawSubsOnly = false;
    let anySucceeded = false;

    const effectiveRevision = opts.revision ?? G.WaffleNavHost?.revision?.() ?? undefined;
    for (const d of rawDocs) {
      if (!d || d.kind === "panel") continue;
      try {
        const res = Q.run(project, d, expr, {
          defs: opts.defs,
          revision: effectiveRevision,
          ...(opts.store ? {store: opts.store} : null),
          timeLimit: opts.timeLimit ?? 80,
          onMatch(row) {
            if (row.sub) return;
            const it = row.item;
            if (!it) return;
            if (it.kind === "part" && it.ref) refs.add(lower(it.ref));
            if (domain === "nets") collectItemNets(project, d, it, nets, schNetsCache);
          }
        });
        if (opts.strict && !res.complete) throw Error(res.diagnostics?.[0]?.message || "The design query could not finish.");
        anySucceeded = true;
        count += res.count || 0;
        if (res.kind === "net") {
          sawNetQuery = true;
          const docNets = new Set();
          for (const id of res.ids || []) {
            if (typeof id === "string" && id.startsWith("net/")) {
              const ln = lower(id.slice(4));
              nets.add(ln);
              docNets.add(ln);
            }
          }
          // Populate refs of parts connected to matched nets so matchesPart("R1") works too.
          if (docNets.size && domain !== "nets") {
            const sn = d.kind === "schematic" ? getSheetNets(project, d, schNetsCache) : null;
            let snHitParts = null;
            if (sn?.byPin) {
              const partIds = new Set();
              let hasSlashId = false;
              for (const it of d.items || []) {
                if (it.kind !== "part" || !it.ref || it.id == null) continue;
                const sid = String(it.id);
                partIds.add(sid);
                if (sid.includes("/")) hasSlashId = true;
              }
              snHitParts = new Set();
              for (const [k, n] of sn.byPin) {
                if (!n || !docNets.has(lower(n))) continue;
                for (let pos = k.indexOf("/"); pos !== -1; pos = k.indexOf("/", pos + 1)) {
                  const id = k.slice(0, pos);
                  if (partIds.has(id)) snHitParts.add(id);
                  if (!hasSlashId) break;
                }
              }
            }
            for (const it of d.items || []) {
              if (it.kind !== "part" || !it.ref) continue;
              let hit = !!(snHitParts && snHitParts.has(String(it.id)));
              if (!hit && it.pinNets) {
                for (const n of Object.values(it.pinNets)) if (n && docNets.has(lower(n))) { hit = true; break; }
              }
              if (hit) refs.add(lower(it.ref));
            }
          }
        } else {
          for (const id of res.ids || []) ids.add(id);
        }
        if ((res.subs || []).length && !(res.ids || []).length) sawSubsOnly = true;
        for (const sub of res.subs || []) {
          if (sub.ownerId) {
            subOwnerIds.add(sub.ownerId);
            if (sub.pin != null) subKeys.add(sub.ownerId + "/" + String(sub.pin));
          }
          if (sub.part?.ref) refs.add(lower(sub.part.ref));
          if (domain === "nets" && sub.net) nets.add(lower(sub.net));
        }
      } catch (e) {
        if (opts.strict) throw e;
        firstError ||= e?.message || String(e);
      }
    }

    if (!anySucceeded && firstError) {
      // Only lock into zero-match error mode when the user explicitly requested query mode (`=`/`?`).
      // Unprefixed strings that fail to compile fall back smoothly to plain-text filtering.
      if (!explicit) return storeCache(textMatcher(trimmed));
      return storeCache(Object.freeze({
        active: true,
        mode: "error",
        text: trimmed.toLowerCase(),
        expr,
        error: firstError,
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
      }));
    }

    return storeCache(Object.freeze({
      active: true,
      mode: "query",
      text: trimmed.toLowerCase(),
      expr,
      error: null,
      ids,
      subKeys,
      nets,
      refs,
      count,
      matchesItem(item) {
        if (!item) return false;
        if (ids.has(item.id)) return true;
        if (sawNetQuery) {
          const n = item.net || G.Waffle.netTagName(item);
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
        if (partOrRef.id && (ids.has(partOrRef.id) || subOwnerIds.has(partOrRef.id))) return true;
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
        if (partId && pin != null && subKeys.has(partId + "/" + String(pin))) return true;
        if (sawSubsOnly && !ids.size && !sawNetQuery) return false;
        if (partId && ids.has(partId)) return true;
        if (netName && nets.has(lower(netName))) return true;
        return false;
      },
      matchesText() {
        return false;
      }
    }));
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
          doc: resolveDoc,
          label: opts.label || "Query suggestions",
          limit: opts.limit ?? 8,
          onAccept: () => { opts.onAccept?.(); }
        })
      : null;

    const ac = new AbortController();
    let lintTimer = 0;
    const runLintFeedback = () => {
      const val = input.value || "";
      const trimmed = val.trim();
      const explicit = trimmed[0] === "=" || trimmed[0] === "?";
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
        // Only mark aria-invalid on explicit query mode (`=`/`?`); unprefixed incomplete queries fall back to plain-text mode.
        if (explicit) input.setAttribute("aria-invalid", "true");
        else input.removeAttribute("aria-invalid");
        input.title = first.message;
        if (opts.status) { opts.status.textContent = first.message; opts.status.dataset.tone = explicit ? "danger" : "info"; }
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
