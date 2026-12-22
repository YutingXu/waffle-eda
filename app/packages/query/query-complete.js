"use strict";
// Dual-syntax query autocomplete (native Design Query + classic Altium expressions).
// Pure suggestion engine (suggest) plus an in-flow UI widget (attach) reusing .ui-select-list[data-completion].
globalThis.WaffleQueryComplete = (() => {
  const G = globalThis;
  let serial = 0;

  // Common PCB/schematic kinds ranked first so typing a prefix surfaces practical scopes first.
  const PRIORITY_KINDS = [
    "object", "track", "via", "pad", "part", "component", "arc", "polygon", "region", "fill",
    "keepout", "room", "net", "hole", "text", "label", "resistor", "capacitor", "inductor",
    "wire", "pin", "netlabel", "port", "power", "bus", "sheetsymbol", "junction"
  ];
  const NATIVE_KEYWORDS = [
    "where", "and", "or", "not", "in net", "in class", "in component", "in component class",
    "in pair", "in pair class", "in signal", "in tag", "in room", "in polygon", "on layer", "near", "like"
  ];
  const NATIVE_CLAUSE_RELATIONS = [
    "in net", "in class", "in component", "in component class",
    "in pair", "in pair class", "in signal", "in tag", "in room", "in polygon", "on layer", "near", "not"
  ];
  const NATIVE_IN_FAMILIES = [
    "net", "class", "component", "component class", "pair", "pair class",
    "signal", "tag", "room", "polygon", "differential pair", "differential pair class"
  ];
  const CLASSIC_OPERATORS = ["And", "Or", "Not", "Like"];
  const CLASSIC_LENGTH_PROPS = new Set(["Width", "HoleSize", "Diameter", "X", "Y", "Length"]);

  const CLASSIC_FN_FAMILY = {
    innet: "nets",
    innetclass: "netClasses",
    incomponent: "components",
    inpart: "components",
    incomponentclass: "componentClasses",
    onlayer: "layers",
    indifferentialpair: "diffPairs",
    indiffpair: "diffPairs",
    indifferentialpairclass: "diffPairClasses",
    indiffpairclass: "diffPairClasses",
    inroom: "rooms",
    withinroom: "rooms",
    insignal: "signals",
    insignalname: "signals",
    inxsignal: "signals",
    inxsignalclass: "tags",
    hastag: "tags",
    intag: "tags",
    innamedpolygon: "polygons",
    inpolygonnamed: "polygons",
    onsheet: "sheets",
    ondocument: "sheets",
    hasfootprint: "footprints"
  };

  // Ordered longest-first so "in component class" matches before "in component".
  const NATIVE_REL_PATTERNS = [
    {re: /\bin\s+component\s+class\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "componentClasses"},
    {re: /\bin\s+(?:differential\s+)?pair\s+class\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "diffPairClasses"},
    {re: /\bin\s+(?:differential\s+)?pair\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "diffPairs"},
    {re: /\bin\s+component\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "components", allowKeyword: "class"},
    {re: /\bin\s+net\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "nets"},
    {re: /\bin\s+class\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "netClasses"},
    {re: /\bon\s+layer\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "layers"},
    {re: /\bin\s+room\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "rooms"},
    {re: /\bin\s+signal\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "signals"},
    {re: /\bin\s+tag\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "tags"},
    {re: /\bin\s+polygon\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "polygons"},
    {re: /\bnear\s+origin\s+of\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "components", isNear: true},
    {re: /\bnear\s+(?:"([^"]*)|([^\s()"']*))$/i, family: "components", isNear: true, allowKeyword: "origin of"}
  ];

  const FAMILY_DETAIL = {
    nets: "net",
    netClasses: "net class",
    components: "component",
    componentClasses: "component class",
    layers: "layer",
    diffPairs: "diff pair",
    diffPairClasses: "diff pair class",
    rooms: "room",
    signals: "signal",
    tags: "tag",
    polygons: "polygon",
    sheets: "sheet",
    footprints: "footprint"
  };

  function dedupe(list) {
    const seen = new Set(), out = [];
    for (const raw of list || []) {
      if (typeof raw !== "string") continue;
      const v = raw.trim();
      if (!v) continue;
      const k = v.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(v);
    }
    return out;
  }

  function resolveEntityFamily(opts = {}, family) {
    let list;
    const rawEntities = typeof opts.entities === "function" ? opts.entities() : opts.entities;
    if (rawEntities && Object.hasOwn(rawEntities, family)) {
      list = rawEntities[family] || [];
    } else if (opts.project && G.WaffleQueryLint?.entityFamily) {
      const fam = G.WaffleQueryLint.entityFamily(opts.project, opts.doc || null, family);
      list = fam?.set ? [...fam.set] : [];
    } else {
      list = family === "layers" ? ["Top", "Bottom", "Multi"] : [];
    }
    const working = opts.working || null;
    if (family === "netClasses") {
      return dedupe([...list, ...Object.keys(working?.netClasses || {}), "All Nets"]);
    }
    if (family === "diffPairs") {
      return dedupe([...list, ...((working?.diffPairs || []).map(p => p?.name).filter(Boolean))]);
    }
    if (family === "diffPairClasses") {
      return dedupe([...list, ...Object.keys(working?.diffPairClasses || {}), "All Differential Pairs"]);
    }
    if (family === "componentClasses") {
      return dedupe([...list, "All Components"]);
    }
    if (family === "nets") {
      return dedupe([
        ...list,
        ...((working?.diffPairs || []).flatMap(p => [p?.positive, p?.negative])),
        ...Object.values(working?.netClasses || {}).flat()
      ]);
    }
    return dedupe(list);
  }
  const quoteNative = name => G.WaffleDesignQueryRecord?.quote?.(String(name)) ?? ('"' + String(name).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"');

  function nativeKindsList() {
    const parserKinds = G.WaffleDesignQueryParser?.kinds;
    const all = parserKinds ? [...parserKinds] : PRIORITY_KINDS;
    const priority = new Map(PRIORITY_KINDS.map((k, i) => [k, i]));
    return all.slice().sort((a, b) => {
      const pa = priority.has(a) ? priority.get(a) : 999;
      const pb = priority.has(b) ? priority.get(b) : 999;
      return pa - pb || a.localeCompare(b);
    });
  }

  function classicNames() {
    const names = G.WaffleQueryExchange?.reader?.names?.();
    if (names) return names;
    return {
      predicates: ["All", "IsTrack", "IsArc", "IsVia", "IsPad", "IsComponent", "IsPolygon", "IsRegion", "IsFill", "IsText", "IsKeepout", "OnTop", "OnBottom"],
      functions: ["InNet", "InNetClass", "InComponent", "InComponentClass", "OnLayer", "InDifferentialPair", "InDifferentialPairClass", "InRoom", "InSignal", "HasTag", "InNamedPolygon", "HasFootprint", "HasPad"],
      properties: ["Width", "HoleSize", "Diameter", "Layer", "Net", "Designator", "Comment", "Footprint", "Name", "Text", "X", "Y", "Rotation", "Length", "Kind", "Locked", "Side", "PadIsPlated", "CompPinCount"]
    };
  }

  function insideUnclosedQuote(before) {
    let quote = null;
    for (let i = 0; i < before.length; i++) {
      const ch = before[i];
      if (!quote) {
        if (ch === "'" || ch === '"') quote = ch;
      } else if (ch === quote) {
        if (before[i + 1] === quote) { i++; continue; }
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < before.length) {
        i++;
      }
    }
    return quote;
  }

  function rankAndFilter(candidates, prefix, limit) {
    const p = prefix || "", pl = p.toLowerCase();
    const seen = new Set();
    const exactCase = [], foldedPrefix = [], contains = [];
    for (const item of candidates) {
      if (!item || !item.label) continue;
      const key = item.label.toLowerCase() + "\0" + (item.insert || "");
      if (seen.has(key)) continue;
      seen.add(key);
      const ll = item.label.toLowerCase();
      if (pl && ll === pl && !item.keepExact) continue;
      if (!pl) {
        foldedPrefix.push(item);
      } else if (item.label.startsWith(p)) {
        exactCase.push(item);
      } else if (ll.startsWith(pl)) {
        foldedPrefix.push(item);
      } else if (item.allowContains && ll.includes(pl)) {
        contains.push(item);
      }
    }
    const merged = [...exactCase, ...foldedPrefix, ...contains];
    return merged.slice(0, limit);
  }
  function rankNames(names, prefix, limit, keepExact) {
    const p = prefix || "", pl = p.toLowerCase();
    const exactCase = [], foldedPrefix = [], contains = [];
    for (const name of names) {
      if (!name) continue;
      const ll = name.toLowerCase();
      if (pl && ll === pl && !keepExact) continue;
      if (!pl) {
        foldedPrefix.push(name);
        if (foldedPrefix.length >= limit) break;
      } else if (name.startsWith(p)) {
        exactCase.push(name);
      } else if (ll.startsWith(pl)) {
        foldedPrefix.push(name);
      } else if (ll.includes(pl)) {
        contains.push(name);
      }
    }
    return [...exactCase, ...foldedPrefix, ...contains].slice(0, limit);
  }

  function classicCandidates(names) {
    const out = [];
    for (const fn of names.functions) {
      out.push({label: fn, insert: fn + "('", detail: "function", syntax: "classic", keepExact: true});
    }
    for (const pred of names.predicates) {
      out.push({label: pred, insert: pred + " ", detail: "predicate", syntax: "classic"});
    }
    for (const prop of names.properties) {
      const unit = CLASSIC_LENGTH_PROPS.has(prop) ? "mm" : prop === "Rotation" ? "deg" : "";
      out.push({label: prop, insert: prop + " ", detail: unit ? "property · " + unit : "property", syntax: "classic"});
    }
    out.push({label: "Not", insert: "Not ", detail: "operator", syntax: "classic"});
    return out;
  }

  function fieldCandidates(project, kind, prefix) {
    const F = G.WaffleQueryFields;
    if (!F?.complete) return [];
    const list = F.complete(project, {kind: kind || "object", prefix: prefix || "", definitions: project?.library});
    return list.map(f => ({
      label: f.id,
      insert: f.id + " ",
      detail: [f.label && f.label !== f.id ? f.label : null, f.unit || (f.type === "boolean" ? "boolean" : null)].filter(Boolean).join(" · "),
      syntax: "native"
    }));
  }

  function escapeClassicQuote(name, quoteChar) {
    return quoteChar + String(name).replaceAll(quoteChar, quoteChar + quoteChar) + quoteChar;
  }

  function suggest(text, caret = typeof text === "string" ? text.length : 0, opts = {}) {
    if (typeof text !== "string") return null;
    const pos = Math.max(0, Math.min(text.length, Number.isInteger(caret) ? caret : text.length));
    const before = text.slice(0, pos), after = text.slice(pos);
    const limit = opts.limit ?? 10;
    const explicit = !!opts.explicit;
    const finish = (start, end, options) => {
      if (!options.length) return null;
      if (text[end] === " ") {
        options = options.map(o => o.insert.endsWith(" ") ? {...o, insert: o.insert.slice(0, -1)} : o);
      }
      return {start, end, options};
    };

    // 1. Classic / Altium function argument: InNet('GN, InNetClass('Pow, OnLayer('To, etc.
    const fnMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(?:(['"])([^'"]*)|([A-Za-z0-9_.*+\-/]*))$/.exec(before);
    if (fnMatch && !insideUnclosedQuote(before.slice(0, fnMatch.index))) {
      const fnLower = fnMatch[1].toLowerCase();
      const family = CLASSIC_FN_FAMILY[fnLower];
      if (family) {
        const openQuote = fnMatch[2] || "";
        const prefix = openQuote ? fnMatch[3] : (fnMatch[4] || "");
        const quoteChar = openQuote || "'";
        const hasCloseQuote = !!openQuote && after[0] === openQuote;
        const afterQuote = hasCloseQuote ? after.slice(1) : after;
        const hasCloseParen = afterQuote[0] === ")";
        const start = pos - prefix.length - (openQuote ? 1 : 0);
        const end = pos + (hasCloseQuote ? 1 : 0) + (hasCloseParen ? 1 : 0);
        const names = resolveEntityFamily(opts, family);
        const keepExact = !hasCloseQuote || !hasCloseParen;
        const matched = rankNames(names, prefix, limit, keepExact);
        const items = matched.map(name => ({
          label: name,
          insert: escapeClassicQuote(name, quoteChar) + ")",
          detail: FAMILY_DETAIL[family] || "",
          syntax: "classic",
          allowContains: true,
          keepExact
        }));
        return finish(start, end, items);
      }
      return null;
    }

    // 2. Native Design Query relation value: in net "GN, in class "Pow, on layer "Top, near U1...
    for (const pat of NATIVE_REL_PATTERNS) {
      const m = pat.re.exec(before);
      if (!m || insideUnclosedQuote(before.slice(0, m.index))) continue;
      const quoted = m[1] !== undefined;
      const prefix = quoted ? m[1] : (m[2] || "");
      const hasCloseQuote = quoted && after[0] === '"';
      const start = pos - prefix.length - (quoted ? 1 : 0);
      const end = pos + (hasCloseQuote ? 1 : 0);
      const names = resolveEntityFamily(opts, pat.family);
      const tail = pat.isNear ? " within " : " ";
      const items = [];
      if (!quoted && pat.allowKeyword) {
        items.push({label: pat.allowKeyword, insert: pat.allowKeyword + " ", detail: "keyword", syntax: "native"});
      }
      const matched = rankNames(names, prefix, limit, !hasCloseQuote);
      for (const name of matched) {
        items.push({
          label: name,
          insert: quoteNative(name) + tail,
          detail: FAMILY_DETAIL[pat.family] || "",
          syntax: "native",
          allowContains: true,
          keepExact: !hasCloseQuote
        });
      }
      return finish(start, end, items.length > limit || (!quoted && pat.allowKeyword) ? rankAndFilter(items, prefix, limit) : items);
    }

    // Do not pop up keyword/identifier completions inside arbitrary string literals.
    if (insideUnclosedQuote(before)) return null;

    // 3. Identifier / keyword / field completion.
    const wordMatch = /[\p{L}_][\p{L}\p{N}_.]*$/u.exec(before);
    const word = wordMatch ? wordMatch[0] : "";
    const prefixBefore = before.slice(0, pos - word.length);
    const trimmed = prefixBefore.trim();
    const start = pos - word.length, end = pos;

    // 3a. Start of input: offer both native kinds and classic predicates/functions/properties.
    if (!trimmed) {
      if (!word && !explicit) return null;
      const kinds = nativeKindsList().map(k => ({label: k, insert: k + " ", detail: "kind", syntax: "native"}));
      const classic = classicCandidates(classicNames());
      return finish(start, end, rankAndFilter([...kinds, ...classic], word, limit));
    }

    // Detect whether the expression started with a native Design Query kind.
    const headMatch = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
    const head = headMatch?.[1] || "";
    const headLower = head.toLowerCase();
    const isNative = !!(head && (G.WaffleDesignQueryParser?.kinds?.has(headLower) || (!G.WaffleDesignQueryParser?.kinds && G.WaffleQueryExchange?.nativeInput?.(head))));

    if (isNative) {
      const prevTok = /(\S+)\s*$/.exec(trimmed)?.[1] || "";
      const prevLower = prevTok.toLowerCase();

      // Right after "in" -> membership family names.
      if (prevLower === "in") {
        const items = NATIVE_IN_FAMILIES.map(f => ({label: f, insert: f + " ", detail: "relation", syntax: "native"}));
        return finish(start, end, rankAndFilter(items, word, limit));
      }
      // Right after "on" -> "layer".
      if (prevLower === "on") {
        const items = [{label: "layer", insert: "layer ", detail: "relation", syntax: "native"}];
        return finish(start, end, rankAndFilter(items, word, limit));
      }
      // Right after where / and / or / not / ( -> fields + relation/not keywords.
      if (["where", "and", "or", "not", "("].includes(prevLower) || trimmed.endsWith("(")) {
        const fields = fieldCandidates(opts.project, headLower, word);
        const rels = NATIVE_CLAUSE_RELATIONS.map(k => ({label: k, insert: k + " ", detail: "keyword", syntax: "native"}));
        return finish(start, end, rankAndFilter([...fields, ...rels], word, limit));
      }
      // After kind or after a complete clause: only show when typing a word or explicitly requested.
      if (!word && !explicit) return null;
      const hasWhere = /\bwhere\b/i.test(trimmed);
      const kws = (hasWhere ? NATIVE_KEYWORDS.filter(k => k !== "where") : NATIVE_KEYWORDS)
        .map(k => ({label: k, insert: k + " ", detail: "keyword", syntax: "native"}));
      return finish(start, end, rankAndFilter(kws, word, limit));
    }

    // 3b. Classic / Altium syntax.
    const prevClassic = /([A-Za-z_][A-Za-z0-9_]*|[()=!<>|&]+)$/.exec(trimmed)?.[1] || "";
    const prevClassicLower = prevClassic.toLowerCase();
    const afterConnector = ["and", "or", "not", "&&", "||", "!", "("].includes(prevClassicLower) || trimmed.endsWith("(");
    if (afterConnector) {
      return finish(start, end, rankAndFilter(classicCandidates(classicNames()), word, limit));
    }
    if (!word && !explicit) return null;
    const ops = CLASSIC_OPERATORS.map(op => ({label: op, insert: op + " ", detail: "operator", syntax: "classic"}));
    return finish(start, end, rankAndFilter(ops, word, limit));
  }

  const activeAttachments = new WeakMap();
  function attach(input, options = {}) {
    activeAttachments.get(input)?.dispose?.();
    const doc = input.ownerDocument;
    const ac = new AbortController(), {signal} = ac;
    const listId = "query-complete-" + (++serial);
    const list = doc.createElement("div");
    list.className = "ui-select-list query-complete-list";
    list.dataset.completion = "";
    list.id = listId;
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", options.label || "Query suggestions");
    list.hidden = true;

    const floating = !!options.floating;
    if (floating) list.dataset.floating = "";
    if (!floating) {
      if (options.container) options.container.append(list);
      else input.after(list);
    }

    const prevAutocomplete = input.getAttribute("aria-autocomplete");
    const prevControls = input.getAttribute("aria-controls");
    const prevExpanded = input.getAttribute("aria-expanded");
    // aria-expanded belongs to a combobox. A search or text field keeps its own role (filters are found and
    // announced as search fields) and describes its list with aria-autocomplete, aria-controls and the active option.
    const combobox = input.getAttribute("role") === "combobox";
    input.setAttribute("aria-autocomplete", "list");
    // An inline list is always in the page; a floating one joins it when it opens, so it is named only while shown.
    if (floating) input.removeAttribute("aria-controls");
    else input.setAttribute("aria-controls", listId);
    if (combobox) input.setAttribute("aria-expanded", "false");

    let offer = null, chosen = 0, composing = false, disposed = false, debounceTimer = 0, tracking = false;
    const debounceMs = options.debounceMs ?? 80;
    const cancelDebounce = () => { if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = 0; } };
    const win = doc.defaultView || G;
    const onViewport = () => {
      if (!offer || list.hidden) return;
      if (!input.isConnected || (input.checkVisibility && !input.checkVisibility())) { dismiss(); return; }
      positionFloating();
    };
    const trackViewport = on => {
      if (!floating || on === tracking) return;
      tracking = on;
      const fn = on ? "addEventListener" : "removeEventListener";
      doc[fn]("scroll", onViewport, true);
      win[fn]?.("resize", onViewport);
    };

    function positionFloating() {
      if (!floating) return;
      if (G.WaffleLayer?.attach) G.WaffleLayer.attach(list, input, {leave: dismiss});
      else if (!list.isConnected) doc.body.append(list);
      const r = input.getBoundingClientRect?.();
      if (!r) return;
      const vw = doc.documentElement?.clientWidth || win.innerWidth || 1200;
      const vh = doc.documentElement?.clientHeight || win.innerHeight || 800;
      const safeTop = 8 + (parseFloat(win.getComputedStyle?.(doc.documentElement)?.getPropertyValue("--window-caption-height")) || 0);
      if (r.bottom < safeTop || r.top > vh) { dismiss(); return; }
      list.style.position = "fixed";
      list.style.minWidth = Math.min(340, Math.max(200, Math.round(r.width))) + "px";
      list.style.maxWidth = Math.min(440, Math.max(240, Math.round(vw - 16))) + "px";
      const below = vh - r.bottom - 10, above = r.top - safeTop - 4;
      const openBelow = 180 <= below || below >= above;
      list.style.maxHeight = Math.max(84, Math.min(220, Math.floor(openBelow ? below : above))) + "px";
      const lw = list.offsetWidth || 260, lh = list.offsetHeight || 160;
      const x = Math.max(8, Math.min(r.left, vw - lw - 8));
      const y = openBelow ? r.bottom + 2 : Math.max(safeTop, r.top - 2 - lh);
      if (G.WaffleLayer?.at) G.WaffleLayer.at(list, Math.round(x), Math.round(y));
      else { list.style.left = Math.round(x) + "px"; list.style.top = Math.round(y) + "px"; }
      trackViewport(true);
    }

    function paint() {
      if (disposed) return;
      const open = !!(offer && offer.options.length);
      list.hidden = !open;
      if (combobox) input.setAttribute("aria-expanded", String(open));
      if (floating) {
        if (open) input.setAttribute("aria-controls", listId);
        else input.removeAttribute("aria-controls");
      }
      if (!open) {
        trackViewport(false);
        list.replaceChildren();
        input.removeAttribute("aria-activedescendant");
        return;
      }
      chosen = Math.max(0, Math.min(chosen, offer.options.length - 1));
      list.replaceChildren(...offer.options.map((opt, i) => {
        const row = doc.createElement("div");
        row.className = "ui-select-option";
        row.id = listId + "-opt-" + i;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === chosen));
        const label = doc.createElement("span");
        label.className = "query-complete-label";
        label.textContent = opt.label;
        row.append(label);
        if (opt.detail) {
          const detail = doc.createElement("span");
          detail.className = "query-complete-detail";
          detail.textContent = opt.detail;
          row.append(detail);
        }
        row.addEventListener("pointerdown", e => {
          if (e.button !== 0) return;
          e.preventDefault();
          accept(i);
        });
        row.addEventListener("pointerenter", () => {
          if (chosen === i) return;
          chosen = i;
          updateActive();
        });
        return row;
      }));
      input.setAttribute("aria-activedescendant", listId + "-opt-" + chosen);
      if (floating) positionFloating();
    }

    function updateActive() {
      if (!offer) return;
      const nodes = list.children;
      for (let i = 0; i < nodes.length; i++) {
        nodes[i].setAttribute("aria-selected", String(i === chosen));
      }
      const active = nodes[chosen];
      if (active) {
        input.setAttribute("aria-activedescendant", active.id);
        active.scrollIntoView?.({block: "nearest"});
      }
    }

    function dismiss() {
      cancelDebounce();
      if (!offer) {
        if (floating && !input.isConnected && list.isConnected) list.remove();
        return;
      }
      offer = null;
      chosen = 0;
      paint();
      if (floating && !input.isConnected && list.isConnected) list.remove();
    }

    // Reads the text as it is now, so a refresh still waiting for typing to pause has nothing to add:
    // run later, it would put the chosen row back to the first.
    function refresh({explicit = false} = {}) {
      cancelDebounce();
      if (disposed || composing || input.hidden || input.disabled) { dismiss(); return; }
      const caret = input.selectionStart ?? input.value.length;
      if (input.selectionEnd != null && input.selectionEnd !== caret && !explicit) { dismiss(); return; }
      if (!explicit && typeof options.shouldSuggest === "function" && !options.shouldSuggest(input.value, caret)) { dismiss(); return; }
      const rawVal = input.value;
      const offset = (rawVal[0] === "=" || rawVal[0] === "?") ? 1 : 0;
      const next = suggest(offset ? rawVal.slice(1) : rawVal, Math.max(0, caret - offset), {
        project: typeof options.project === "function" ? options.project() : options.project,
        doc: typeof options.doc === "function" ? options.doc() : options.doc,
        working: typeof options.working === "function" ? options.working() : options.working,
        entities: options.entities,
        limit: options.limit ?? 10,
        explicit
      });
      if (!next?.options?.length) { dismiss(); return; }
      offer = offset ? {...next, start: next.start + offset, end: next.end + offset} : next;
      chosen = 0;
      paint();
    }

    function accept(index = chosen) {
      const opt = offer?.options?.[index];
      if (!opt) return;
      const {start, end} = offer;
      offer = null;
      chosen = 0;
      paint();
      input.focus();
      input.setRangeText(opt.insert, start, end, "end");
      const EventCtor = doc.defaultView?.Event || Event;
      input.dispatchEvent(new EventCtor("input", {bubbles: true}));
      options.onAccept?.(opt);
      // Chain into argument / value completion when inserting a function opener or relation keyword.
      if (/(?:\(['"]?|(?:\b(?:in\s+(?:net|class|component(?:\s+class)?|(?:differential\s+)?pair(?:\s+class)?|signal|tag|room|polygon)|on\s+layer|near(?:\s+origin\s+of)?|where))\s+)$/i.test(input.value.slice(0, input.selectionStart ?? input.value.length))) {
        refresh();
      }
    }

    input.addEventListener("compositionstart", () => { composing = true; dismiss(); }, {signal});
    input.addEventListener("compositionend", () => { composing = false; refresh(); }, {signal});
    input.addEventListener("input", e => {
      if (composing || e?.isComposing) return;
      cancelDebounce();
      if (debounceMs <= 0) { refresh(); return; }
      debounceTimer = setTimeout(refresh, debounceMs);
    }, {signal});
    input.addEventListener("keydown", e => {
      if (composing || e.isComposing) return;
      if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === " " || e.code === "Space")) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        refresh({explicit: true});
        return;
      }
      if (!offer || list.hidden) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        chosen = (chosen + 1) % offer.options.length;
        updateActive();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        chosen = (chosen - 1 + offer.options.length) % offer.options.length;
        updateActive();
      } else if ((e.key === "Tab" || e.key === "Enter") && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        accept(chosen);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        dismiss();
      }
    }, {signal, capture: true});
    input.addEventListener("blur", () => dismiss(), {signal});
    input.addEventListener("click", () => { if (offer) refresh(); }, {signal});

    function dispose() {
      if (disposed) return;
      disposed = true;
      cancelDebounce();
      trackViewport(false);
      if (activeAttachments.get(input) === api) activeAttachments.delete(input);
      ac.abort();
      offer = null;
      list.remove();
      input.removeAttribute("aria-activedescendant");
      if (prevAutocomplete != null) input.setAttribute("aria-autocomplete", prevAutocomplete);
      else input.removeAttribute("aria-autocomplete");
      if (prevControls != null) input.setAttribute("aria-controls", prevControls);
      else input.removeAttribute("aria-controls");
      if (prevExpanded != null) input.setAttribute("aria-expanded", prevExpanded);
      else input.removeAttribute("aria-expanded");
    }

    const api = Object.freeze({
      refresh,
      dismiss,
      accept,
      isOpen: () => !!(offer && !list.hidden),
      list,
      dispose
    });
    activeAttachments.set(input, api);
    return api;
  }

  return Object.freeze({suggest, attach});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleQueryComplete;
