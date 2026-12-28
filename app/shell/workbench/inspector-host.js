"use strict";
// WaffleInspectorHost: Properties panel builder, retained form reuse (showForm / showPlaced),
// disclosure persistence, numeric-field edit holding, overview memoization, and selection rendering.
globalThis.WaffleInspectorHost = (() => {
  const G = globalThis;

  function create(h) {
    const $ = id => document.getElementById(id);
    const {el, appendPropertyRow: row, measure, button: navButton, icon} = G.WaffleNavCommon;
    const btn = (text, act, cls) => { const n = el("button", text, cls); n.type = "button"; if (typeof act === "function") n.onclick = act; else n.dataset.action = act; return n; };
    const inspectorButton = (text, act, cls) => { const n = btn(text, act, cls); return G.WaffleUI?.button(n, "secondary") ?? n; };
    const expanded = new Set();
    let visible = true, dirty = false, stamp = null;
    let watched = null, given = null, moved = false;
    const forms = new Map(), FORMS = 32;
    let formShown = null, formBuilding = null, overviewAside = null, selectionBuilt = null, linkIndex = null;

    function disclosure(parent, title, build) {
      const details = el("details", null, "inspector-disclosure");
      const summary = el("summary", title, "ui-disclosure-marker");
      const body = el("div", null, "inspector-disclosure-body");
      summary.dataset.t = title;
      const collapse = el("div", null, "ui-collapse"), content = el("div", null, "ui-collapse-content");
      content.append(body); collapse.append(content);
      const projKey = () => h.project()?.id || h.project()?.name || "";
      const makeKey = () => projKey() + "/" + h.doc().id + "/" + (h.selected() || "document") + "/" + title;
      let key = makeKey(), populated = false;
      details.dataset.disclosureKey = h.doc().id + "/" + title;
      details._key = () => key;
      function populate() { if (!populated) { build(body); populated = details._built = true; } }
      details.append(summary, collapse);
      details.open = expanded.has(key);
      if (details.open) populate();
      details.ontoggle = () => { if (!details.isConnected) return; if (details.open) { expanded.add(key); populate(); } else expanded.delete(key); };
      details._retitle = text => { if (text !== title) { title = text; summary.textContent = text; summary.dataset.t = text; details.dataset.disclosureKey = h.doc().id + "/" + title; } };
      details._rekey = () => { key = makeKey(); if (expanded.has(key) && !details.open) { details.open = true; populate(); } };
      formBuilding?.folds.push(details);
      parent.append(details);
      return details;
    }

    function section(parent, title) {
      const s = el("section", null, "inspect-section");
      s.append(el("h3", title));
      parent.append(s);
      return s;
    }

    const optionSets = new Map();
    function optionsOf(values) {
      const key = JSON.stringify(values);
      let made = optionSets.get(key);
      if (!made) {
        made = document.createDocumentFragment();
        for (const entry of values) { const [v, t] = Array.isArray(entry) ? entry : [entry, entry]; made.append(new Option(t, v)); }
        if (optionSets.size >= 256) optionSets.clear();
        optionSets.set(key, made);
      }
      return made.cloneNode(true);
    }

    function field(parent, label, value, update, opt = {}) {
      const U = h.unitsUtil, unit = h.unit;
      const m = / \(([^()]{1,4})\)$/.exec(label), u = opt.values ? "" : opt.length ? unit() : m?.[1];
      const l = el("label", null, "ui-prop-row"), inp = el(opt.values ? "select" : "input", null, "ui-field");
      const c = el("span", m ? label.slice(0, m.index) : label);
      l.append(c);
      if (opt.values) {
        inp.append(optionsOf(opt.values));
      } else if (opt.length) {
        inp.type = "text"; inp.inputMode = "decimal"; inp.autocomplete = "off"; inp.spellcheck = false;
        inp.dataset.unit = unit(); inp.title = "Value in " + unit() + ". Suffixes such as mil, mm or in are accepted.";
        value = value == null ? "" : String(U.value(value, unit()));
      } else {
        inp.type = opt.number ? "number" : "text";
        if (opt.number) inp.step = String(opt.step || "any");
        if (opt.min != null) inp.min = String(opt.min);
        if (opt.max != null) inp.max = String(opt.max);
      }
      inp.value = value ?? "";
      inp.setAttribute("aria-label", label);
      inp._show = v => { v ??= opt.or; value = opt.length ? v == null ? "" : String(U.value(v, unit())) : v; inp.value = value ?? ""; };
      if (opt.key) inp._shows = opt.key;
      if (opt.length || opt.number || opt.numericUnit) {
        const wire = () => {
          const item = h.active(), d = h.doc(), defs = h.defs();
          const nu = opt.length ? unit() : (typeof opt.numericUnit === "function" ? opt.numericUnit() : opt.numericUnit) || "";
          if (!opt.length && !opt.number && !nu) { delete inp.waffleNumeric; return; }
          const target = opt.key && item ? {scope: "item", documentId: d.id, itemId: item.id, path: [opt.key]} : undefined;
          G.WaffleLazy?.numericField?.(inp, {
            unit: nu, storageUnit: opt.length ? "mm" : nu, nanometres: !!opt.length,
            declaration: opt.valueUnit ? {kind: "part", item, definition: defs.get(item.def), field: "value", documentId: d.id} : undefined,
            min: opt.min, max: opt.max ?? (opt.length || opt.number ? 1e7 : undefined), period: opt.period,
            optional: !!opt.allowEmpty, integer: opt.step === 1, target, textValue: !!opt.valueUnit, allowText: !!opt.valueUnit,
            locals: () => G.WaffleNumericFields.geometryLocals(item, d.id)
          });
        };
        wire(); inp._rewire = wire;
      }
      inp.onchange = () => {
        if (opt.length) {
          if (opt.allowEmpty && !inp.value.trim()) { if (update(null) === false) inp.value = value ?? ""; return; }
          const v = U.parse(inp.value, unit());
          if (!Number.isFinite(v) || Math.abs(v) > 1e7 || v < (opt.min ?? -Infinity) || v > (opt.max ?? Infinity)) {
            inp.value = value ?? "";
            h.info(!Number.isFinite(v) ? "Enter a length such as 0.25mm or 10mil." : Math.abs(v) > 1e7 ? "This length is too large." : opt.minMessage || "Enter a length of at least " + h.len(opt.min) + ".");
            return;
          }
          if (update(v) === false) inp.value = value ?? ""; return;
        }
        const raw = inp.value.trim(), v = opt.number ? Number(raw) : opt.values ? inp.value : raw;
        if ((opt.number && (!raw || !Number.isFinite(v) || Math.abs(v) > 1e7 || v < (opt.min ?? -Infinity) || v > (opt.max ?? Infinity))) || (!opt.number && !v && !opt.allowEmpty)) {
          inp.value = value ?? ""; return;
        }
        if (update(v) === false) inp.value = value ?? "";
      };
      l.append(u ? measure(inp, u) : inp);
      parent.append(l);
      return inp;
    }

    function watch(panel) {
      if (watched === panel) return;
      watched = panel;
      // Without it a rebuild leaves the keyboard on the page, as before the kit is loaded.
      panel.addEventListener("focusin", () => G.WaffleLazy.need("WaffleUIKit").catch(() => { /* silent: optional-cache */ }), {once: true});
      // Until something is typed in a field the keyboard was brought back to, Undo there is the design's (editor-keys.js).
      panel.addEventListener("focusin", e => { given = null; if (moved) e.target.dataset.editorHistory = "field"; moved = false; });
      panel.addEventListener("input", e => { if (e.isTrusted) delete e.target.dataset.editorHistory; }, true);
      panel.addEventListener("change", e => { given = e.target.form ? null : e.target; }, true); // (A form gives at its button.)
    }
    // A field that Tab moved on to keeps the keyboard, not the one whose value made this edit: after Enter or a click the
    // keys are the drawing's again. Another object's fields do not take over what is typed for this one.
    const keepsKeyboard = (from, alike) => (moved = alike && from !== given) || from.matches("[data-selection-kind],[data-keepout-restriction],[data-planned]");

    function revealInspector(launch = false) {
      if (dirty && $("inspector")?.getClientRects().length) { visible = true; inspect(false, launch); }
    }

    const own = n => !n.classList?.contains("intel-links") && !n.classList?.contains("blame-line");
    function atRest(nodes, panel) {
      const N = G.WaffleNumericFields, busy = i => i === document.activeElement || N?.draft?.(i) || N?.attached?.(i);
      if (panel) {
        for (const x of panel.getElementsByTagName("details")) if ((x.open || x._built) && !x.classList.contains("intel-links")) return false;
        for (const tag of ["input", "select", "textarea"]) for (const i of panel.getElementsByTagName(tag)) if (busy(i)) return false;
        return true;
      }
      for (const n of nodes) {
        if (n.nodeType !== 1) continue;
        for (const x of n.matches("details") ? [n] : n.querySelectorAll("details")) if (x.open || x._built) return false;
        for (const i of n.querySelectorAll("input,select,textarea")) if (busy(i)) return false;
      }
      return true;
    }
    const forget = form => {
      if (form === formShown) formShown = null;
      const list = forms.get(form.kind), at = list ? list.indexOf(form) : -1;
      if (at >= 0) list.splice(at, 1);
    };
    function setAside(panel, overviewStamp) {
      const form = formShown; formShown = null;
      if (!overviewStamp && !form) return;
      const nodes = [...panel.childNodes].filter(own), whole = nodes.length && atRest(nodes);
      if (overviewStamp) overviewAside = whole ? {stamp: overviewStamp, nodes} : null;
      else if (whole && form.mark?.parentNode === panel) form.nodes = nodes;
      else forget(form);
    }
    // The project changed: nothing built for the last one is reused. A hidden Properties panel is emptied
    // as well, as it is not rebuilt until it shows, and its forms hold the last project's objects (a closed
    // project would stay alive until then). A shown panel is rebuilt by the next inspect().
    function dropForms() {
      forms.clear(); formShown = null; overviewAside = null; stamp = null; selectionBuilt = null;
      const panel = $("inspector");
      if (panel?.firstChild && !panel.getClientRects().length) retire(panel);
    }

    const SELECTION_OWN = 2;
    function changedKeys(a, b) {
      const keys = [];
      for (const k in a) if (!(k in b)) keys.push(k);
      for (const k in b) {
        if (!(k in a)) { keys.push(k); continue; }
        const u = a[k], v = b[k];
        if (u !== v && k !== "id" && !(u && v && typeof u === "object" && typeof v === "object" && JSON.stringify(u) === JSON.stringify(v))) keys.push(k);
      }
      return keys;
    }
    const selectionInputs = () => [h.selectionVersion(), h.selected(), h.tool(), h.unit(), h.defs(), h.currentLayers(), G.WafflePCBLayerBar?.otherLayers(h.navHost()), h.layer(), [...h.hidden()].join("\n"),
      JSON.stringify(G.WafflePCBEdit?.filters?.pcb), G.WaffleComponentClasses?.filterValue?.(), G.WaffleComponentClasses?.names?.(h.doc(), h.project()).join("\n"),
      h.pcbEdit(), G.WafflePCBSelectionInspector, G.WaffleViaStack, G.WafflePartInspector, G.WaffleSupportPlaceUI, G.WafflePCBDrawUI,
      G.WafflePCBText, G.WaffleSchObjects, G.WaffleLength, G.WaffleViaFence, G.WaffleDocumentInspector, G.WaffleRules, G.WaffleStackup,
      G.WaffleSchObjectInspector, G.WaffleMultichannel, G.WaffleLibraryStore, G.WaffleGenericPartsUI, G.WafflePCBTextInspector];
    function selectionStamp(d) {
      const E = G.WaffleEditSummary;
      if (!E || !h.pcb() || h.tool() !== "select" || !h.selectedIds().size || G.WafflePCBDrawUI?.session) return null;
      const items = h.selectedItems(), tuned = !!d.lengthTuning?.meanders?.length;
      let hasPart = false;
      for (let k = 0; k < items.length; k++) {
        const i = items[k];
        if (i.unionId || i.groupId || tuned && i.kind === "track") return null;
        if (i.kind === "part") hasPart = true;
      }
      const project = h.project(), defs = h.defs(), cursor = E.cursor(d, {project, defs});
      return cursor?.stamp ? {doc: d, project, cursor, inputs: selectionInputs(), items, hasPart} : null;
    }
    const PLACED = new Set(["x", "y", "angle"]);
    function placedOnly(a, b) {
      const keys = [];
      for (const k in a) if (!(k in b)) return null;
      for (const k in b) {
        if (!(k in a)) return null;
        const u = a[k], v = b[k];
        if (u === v) continue;
        if (PLACED.has(k) && typeof u === "number" && typeof v === "number") keys.push(k);
        else if (!(u && v && typeof u === "object" && typeof v === "object" && JSON.stringify(u) === JSON.stringify(v))) return null;
      }
      return keys;
    }
    function showPlaced(panel, item, keys) {
      if (!keys.length) return true;
      if (h.project().numericExpressions?.length) return false;
      const N = G.WaffleNumericFields, inputs = [...panel.querySelectorAll("input")], todo = [];
      for (const k of keys) {
        const shown = inputs.filter(i => i._shows === k);
        if (shown.length !== 1 || shown[0] === document.activeElement || N?.draft?.(shown[0])) return false;
        todo.push([shown[0], item[k]]);
      }
      for (const [input, value] of todo) input._show(value);
      return true;
    }
    function selectionStands(panel, d) {
      const built = selectionBuilt, E = G.WaffleEditSummary, project = h.project(), defs = h.defs();
      if (!built || !E || built.doc !== d || built.project !== project || panel.querySelector("details[open]:not(.intel-links)")) return false;
      const inputs = selectionInputs();
      if (inputs.length !== built.inputs.length || inputs.some((value, i) => value !== built.inputs[i])) return false;
      const S = E.of(d, built.cursor, {project, defs});
      if (!S?.outside || S.outside.any || S.outside.pours) return false;
      const items = h.selectedItems(), selectedIds = h.selectedIds();
      if (items !== built.items && (items.length !== built.items.length || items.some((item, k) => item !== built.items[k]))) return false;
      let placed = null;
      if (selectedIds.size === 1) {
        const id = selectedIds.values().next().value, x = S.objects.get(id);
        if (x) {
          const keys = x.was && x.now && x.now.item === items[0] ? placedOnly(x.was.item, x.now.item) : null;
          if (!keys) return false;
          placed = keys;
        }
      } else if (selectedIds.size <= S.objects.size) {
        for (const id of selectedIds) if (S.objects.has(id)) return false;
      } else {
        for (const id of S.objects.keys()) if (selectedIds.has(id)) return false;
      }
      if (built.hasPart) for (const x of S.objects.values()) {
        if (x.was?.kind !== "part" && x.now?.kind !== "part") continue;
        if (!x.was || !x.now || !placedOnly(x.was.item, x.now.item)) return false;
      }
      if (placed && !showPlaced(panel, items[0], placed)) return false;
      built.cursor = S.cursor; return true;
    }
    function showForm(panel, d, same, overviewStamp) {
      const E = G.WaffleEditSummary, project = h.project(), defs = h.defs();
      if (!E || h.selectedIds().size !== 1 || !h.pcb() || h.tool() !== "select" || G.WafflePCBDrawUI?.session || project.numericExpressions?.length) return false;
      const next = h.selectedItems()[0], list = next && forms.get(next.kind);
      if (!list?.length) return false;
      let inputs = null;
      for (const form of [...list]) {
        const built = form.built, was = built.items[0], there = form === formShown;
        if (built.doc !== d || built.project !== project || there && form.mark?.parentNode !== panel) { forget(form); continue; }
        if (was === next && there && !same) continue;
        let changed = null, serves = true;
        for (const b of form.binders) {
          const free = typeof b.free === "function" ? b.free() : b.free;
          if (free !== "*" && (changed ??= changedKeys(was, next)).some(k => !free.includes(k)) || b.can && !b.can(next)) { serves = false; break; }
        }
        if (!serves) continue;
        inputs ||= selectionInputs();
        let stands = inputs.length === built.inputs.length;
        for (let i = SELECTION_OWN; stands && i < inputs.length; i++) stands = inputs[i] === built.inputs[i];
        const S = stands ? E.of(d, built.cursor, {project, defs}) : null;
        if (!S?.outside || S.outside.any || S.outside.pours || S.objects.has(was.id) || !(there ? atRest(null, panel) : form.nodes && atRest(form.nodes))) { forget(form); continue; }
        if (!there) { setAside(panel, overviewStamp); G.WaffleTooltip?.standing?.(form.nodes); panel.replaceChildren(...form.nodes); form.nodes = null; formShown = form; }
        else panel.querySelector(":scope > .intel-links")?.remove();
        for (const b of form.binders) b.to(next);
        for (const tag of ["input", "select"]) for (const i of panel.getElementsByTagName(tag)) { const k = i._shows; if (k && next[k] !== was[k]) i._show(next[k]); i._rewire?.(); }
        for (const fold of form.folds) fold._rekey();
        if (list[0] !== form) { list.splice(list.indexOf(form), 1); list.unshift(form); }
        built.items = [next]; built.cursor = S.cursor; built.inputs = inputs; selectionBuilt = built;
        gitBlameLine(); h.navEmit?.("properties");
        return true;
      }
      return false;
    }
    function overviewFacts(d) {
      const counts = h.documentItems(d)?.counts; if (!counts) return null;
      const parts = counts.get("part") || 0, project = h.project();
      return [parts, counts.get("track") || 0,
        !parts && project.documents.some(x => x.kind === "schematic" && x.items.some(i => i.kind === "part")),
        G.WaffleComponentClasses?.names?.(d, project).join("\n") ?? ""];
    }
    function linkedObjects(d, item) {
      if (!item.link) return [];
      const M = G.WaffleMultichannel, E = G.WaffleEditSummary, project = h.project(), defs = h.defs();
      const base = l => M?.baseLink ? M.baseLink(l) : String(l || "").split("@")[0], want = base(item.link);
      if (E?.index && (!linkIndex || linkIndex.M !== M)) linkIndex = {M, index: E.index({keys: (i, x, f, add) => { if (i.link) add(base(i.link)); }, outside: () => false})};
      const channel = item.link.includes("@"), exact = [], all = [];
      for (const x of project.documents) {
        if (x.kind === d.kind) continue;
        const list = E?.index ? linkIndex.index.read(x, {project, defs}).get(want) : x.items.filter(y => y.link && base(y.link) === want);
        for (const y of list) { if (channel && y.link === item.link) exact.push([x, y]); if (want) all.push([x, y]); }
      }
      return exact.length ? exact : all;
    }
    function gitBlameLine() {
      const H = G.WaffleHost, L = G.WaffleLazy;
      if (!(H?.gitQuery && H.folderGitGrant || H?.historyQuery && H.historyPath) || !L || h.selectedIds().size > 1) return;
      const item = h.active(), panel = $("inspector");
      if (!item || !panel) return;
      (G.WaffleBlame ? Promise.resolve() : L.need("WaffleBlame")).then(() => {
        if (h.active() === item && panel.isConnected) G.WaffleBlame?.inspector(panel, h.navHost(), item);
      }, () => {});
    }
    function documentControls(panel, title, render) {
      disclosure(panel, title, s => {
        if (G.WaffleDocumentInspector) render(G.WaffleDocumentInspector, s);
        else G.WaffleLazy?.appendOnLoad("WaffleDocumentInspector", s, render, h.info);
      });
    }

    // The selection filter changed, maybe in another window: what it takes out stays selected while a value is typed for it.
    let filtered = false;
    function selectionFiltered() { filtered = true; inspect(); }
    const prune = () => { if (filtered) { filtered = false; h.pruneSelection(); h.syncTools(); h.draw(); } };

    // The meander that the selected copper (items) belongs to. False when there is none.
    function inspectMeander(panel, d, items) {
      if (!d.lengthTuning?.meanders?.length || !G.WaffleLength?.meandersOfSelection(d, h.selectedIds(), items).length) return false;
      const show = (ui, target) => ui.inspectSelection(target, items);
      if (G.WaffleLengthUI) show(G.WaffleLengthUI, panel); else G.WaffleLazy.appendOnLoad("WaffleLengthUI", panel, show, h.info);
      return true;
    }
    let subjectVer = -1, subjectIds = "";
    const idsKey = ids => {
      const v = h.selectionVersion();
      if (v === subjectVer) return subjectIds;
      subjectVer = v;
      if (ids.size <= 32) return subjectIds = [...ids].join();
      let h1 = G.WaffleGeometry.fnv1a(String(ids.size)), h2 = G.WaffleGeometry.fnv1a(String(ids.size), 1);
      for (const id of ids) {
        const s = String(id);
        h1 = G.WaffleGeometry.fnv1a(",", G.WaffleGeometry.fnv1a(s, h1));
        h2 = G.WaffleGeometry.fnv1a(s, G.WaffleGeometry.fnv1a("|", h2));
      }
      return subjectIds = ids.size + ":" + h1.toString(36) + ":" + h2.toString(36);
    };
    function inspect(reuseOverview = false, launch = false) {
      h.onInspectStart?.();
      dirty = !visible || !h.viewportVisible() && !launch;
      if (dirty) return prune();
      const panel = $("inspector");
      if (!panel) return;
      watch(panel);
      // (Its sections get their headings before a field is typed in again: a field that moves gives its value.)
      const K = G.WaffleUIKit, draw = () => { const owed = dirty; dirty = false; prune(); drawInspector(panel, !owed && reuseOverview); G.WaffleShell?.decorateInspector?.(); };
      const subject = () => { const project = h.project(), d = h.doc(), ids = h.selectedIds(), k = idsKey(ids); return [project.id + "," + d.id + "," + h.tool() + (k ? "," + k : ""), project, d, ids.size ? h.active() : d.outline]; };
      if (K) dirty = !K.redraw(panel, draw, subject, {late: true, keep: keepsKeyboard});
      // (A field with the keyboard waits for the kit, which holds this for it.)
      else if (panel.contains(document.activeElement) && document.activeElement.matches("input:not([type=checkbox],[type=radio]),textarea")) {
        dirty = true; G.WaffleLazy.need("WaffleUIKit").then(() => { if (dirty) inspect(); }, draw);
      } else draw();
    }

    function drawInspector(panel, reuseOverview) {
      const d = h.doc(), selectedIds = h.selectedIds(), project = h.project();
      const overview = h.pcb() && h.tool() === "select" && !selectedIds.size && !G.WafflePCBDrawUI?.inspected;
      const facts = overview && overviewFacts(d), shown = stamp, aside = !shown && overviewAside || null;
      stamp = facts && G.WaffleJournal?.trackOverview?.(d, project, aside ? aside.stamp : shown,
        [h.unit(), G.WaffleBoardShape, G.WaffleComponentClasses, G.WaffleRooms,
          h.pcbEdit(), JSON.stringify(G.WafflePCBEdit?.filters?.pcb), ...facts],
        aside ? true : reuseOverview && !panel.querySelector("details[open]:not(.intel-links)"));
      if (stamp?.keep) {
        if (aside) { setAside(panel, null); overviewAside = null; G.WaffleTooltip?.standing?.(aside.nodes); panel.replaceChildren(...aside.nodes); selectionBuilt = null; }
        return;
      }
      if (!overview && reuseOverview === true && selectionStands(panel, d)) return;
      if (!overview && showForm(panel, d, reuseOverview === "selection", shown)) return;
      if (formShown && !overview && selectedIds.size === 1 && formShown.built.items[0] === h.selectedItems()[0]) forget(formShown);
      setAside(panel, shown);
      if (overview) overviewAside = null;
      const form = formBuilding = overview ? null : {binders: [], folds: [], moves: [], ok: true};
      try { inspectBody(panel); } finally { formBuilding = null; }
      for (const move of form?.moves || []) move();
      selectionBuilt = overview ? null : selectionStamp(d);
      if (form?.ok && form.binders.length && selectionBuilt && selectionBuilt.items.length === 1) {
        form.built = selectionBuilt; form.kind = selectionBuilt.items[0].kind;
        form.mark = panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)"); form.nodes = null;
        const list = forms.get(form.kind) || [];
        if (!list.length) forms.set(form.kind, list);
        list.unshift(formShown = form);
        if (list.length > FORMS) list.pop();
      }
      gitBlameLine();
      if (h.selected() && selectedIds.size === 1 && !h.pcb()) { G.WaffleConnectionPreview?.properties(panel, d, h.active()); G.WaffleSchChannels?.inspectItem?.(panel, d, h.active(), h.navHost()); }
    }

    function retire(panel) {
      // A disclosure set aside with the overview or a built form (setAside) keeps its toggle handler, so it
      // opens and fills again when it returns; every other one is retired and releases its handler.
      const held = overviewAside ? [...overviewAside.nodes] : [];
      for (const list of forms.values()) for (const form of list) if (form.nodes) held.push(...form.nodes);
      for (const details of panel.querySelectorAll("details[data-disclosure-key]")) {
        const key = details._key();
        if (G.WaffleUI.disclosed(details)) expanded.add(key); else expanded.delete(key);
        if (!held.some(node => node.contains(details))) details.ontoggle = null;
      }
      panel.replaceChildren();
    }
    function inspectBody(panel) {
      retire(panel);
      const A = G.Waffle, U = h.unitsUtil, navHost = h.navHost();
      let item = h.active(), last = null;
      const d = h.doc(), defs = h.defs(), project = h.project();
      const pcb = h.pcb(), pcbEdit = h.pcbEdit(), selectedIds = h.selectedIds();
      if (d.kind === "panel") { G.WafflePanel?.inspect(panel, navHost); return; }
      if (d.kind === "drawing" && G.WaffleDrawingUI) { G.WaffleDrawingUI.inspect(panel, navHost); return; }
      pcbEdit?.filterBar(panel);
      if (pcb && G.WafflePCBDrawUI?.inspectTool(panel)) return;
      const fieldSel = h.fieldSel();
      if (fieldSel && d.kind === "schematic" && h.SF()?.inspect(panel, {doc: h.doc, defs: h.defs, edit: (fn, touched) => h.edit(fn, undefined, touched), set: (part, key, v) => navHost.setField([part], key, v, {doc: d}), field, section, row, select: id => { h.choose(id); inspect(); h.syncTools(); h.draw(); }}, fieldSel)) return;
      if (d.kind === "schematic" && selectedIds.size === 1 && G.WaffleReviewNotes?.inspect(panel, item, navHost)) return;
      const availableCopper = () => h.currentLayers();
      if (selectedIds.size > 1) {
        const s = section(panel, selectedIds.size + " objects selected"), counts = new Map(), labels = h.propLabel(), items = h.selectedItems();
        for (const obj of items) { const k = G.WaffleSchObjects?.isFrame(obj) ? "frame" : obj.kind; counts.set(k, (counts.get(k) || 0) + 1); }
        for (const [kind, n] of counts) row(s, labels[kind] || kind, String(n));
        const fenceId = pcb && G.WaffleViaFence ? G.WaffleViaFence.fenceOfSelection(d, selectedIds, items) : null;
        if (fenceId) {
          const fence = (ui, target) => ui.inspector(target, {...h.fenceCtx(), fenceId});
          if (G.WaffleViaFenceUI) fence(G.WaffleViaFenceUI, panel);
          else G.WaffleLazy.appendOnLoad("WaffleViaFenceUI", panel, fence, h.info);
        } else if (!inspectMeander(panel, d, items)) {
          pcbEdit?.inspectMulti(panel, s);
          if (!pcb) s.append(inspectorButton(G.WaffleSchChannels?.managesGroup?.(d, h.defs(), [...selectedIds]) ? "Manage channel group…" : "Repeat as channels…", "sch-repeat-channels"));
        }
        return;
      }
      if ((h.routing() && pcb) || h.tool() === "via") {
        const hidden = h.hidden(), options = availableCopper().filter(name => !hidden.has(name));
        const changeLayer = v => h.changeRouteLayer(v);
        if (!options.includes(h.layer())) changeLayer(options[0] || "");
        const s = section(panel, h.toolName(h.tool()));
        field(s, "Copper layer", h.layer(), v => { changeLayer(v); h.syncLayerControl(); inspect(); h.draw(); }, {values: options}).disabled = !options.length;
        if (h.routing()) field(s, h.unitLabel("Width"), h.routeWidth(), v => h.setRouteWidth(v), {length: true, min: .001});
        field(s, "Net", h.routeNet(), v => h.setRouteNet(v), {allowEmpty: true});
      }
      if (item) {
        const titleOf = i => i.kind === "part" ? i.ref : G.WaffleSchObjects?.isFrame(i) ? "Frame" : i.calculation ? "Calculation" : h.propLabel()[i.kind] || "Object";
        const board = pcb && item.kind === "part", title = titleOf(item);
        const formed = pcb && (item.kind === "via" || item.kind === "track" || item.kind === "graphic" || item.kind === "polygon" || item.kind === "label" || item.kind === "pad" || board) && !item.calculation;
        const placed = "x" in item, arc = !!A.pathArc(item), whatNext = [];
        let def = defs.get(item.def);
        if (formBuilding) {
          if (formed) formBuilding.binders.push({
            free: "*",
            can: next => !next.calculation && ("x" in next) === placed && !!A.pathArc(next) === arc && (board ? !!defs.get(next.def) : titleOf(next) === title),
            to: next => { item = next; def = defs.get(item.def); for (const show of whatNext) show(); }
          });
          else formBuilding.ok = false;
        }
        const bound = fn => { const f = formBuilding; if (!f) { fn(); return; } const n = f.binders.length; fn(); if (f.binders.length === n) f.ok = false; };
        const editItem = (fn, label, touched) => h.edit(fn, label, touched ?? [item]);
        const set = (key, v) => navHost.setField([item], key, v, {doc: d});
        const s = section(panel, title);
        const order = board ? ["Placement", "Show on board", "3D body", "Parameters", "Web links"] : item.kind === "part" ? ["Web links"] : pcb && item.kind === "track" ? ["Mask expansion"] : [];
        const at = {};
        const group = (key, node) => {
          if (!order.includes(key)) return s;
          const g = at[key] ||= ((order.slice(0, order.indexOf(key)).reverse().map(k => at[k]).find(n => n && n.parentNode === s.parentNode) || s).after(node ||= section(document.createDocumentFragment(), key)), node);
          return g.querySelector(":scope > .ui-collapse > .ui-collapse-content") || g;
        };
        let linkedParts = null;
        if (item.kind === "part") {
          if (pcb && !G.WaffleSupportPlaceUI) G.WaffleLazy?.need?.("WaffleSupportPlaceUI").catch(() => {});
          if (!board) row(s, "Symbol", def.name);
          field(s, "Designator", item.ref, v => set("ref", v), {key: "ref"});
          field(s, "Comment", item.value, v => set("value", v), {
            allowEmpty: true, key: "value", valueUnit: true,
            numericUnit: () => ({R: "Ω", C: "F", L: "H"})[String(defs.get(item.def)?.prefix || item.ref || "").charAt(0).toUpperCase()]
          });
          if (board) {
            const activeFp = () => A.placedFootprint(defs, item, d);
            const footprint = parent => {
              const fp = activeFp(), fps = A.footprintsOf(def);
              if (fps.length > 1) {
                const fpSel = field(parent, "Footprint", fp?.name || fps[0].name, v => {
                  if (pcbEdit && !pcbEdit.guardLocked([item.id], "Change footprint")) { inspect(); return; }
                  editItem(() => {
                    const isDef = def.footprint && String(def.footprint.name || "").trim().toUpperCase() === String(v).trim().toUpperCase();
                    if (isDef) delete item.footprintName; else item.footprintName = v;
                    if (item.pinNets) { const next = A.resolveFootprint(def, item); const keep = new Set((next?.pads || []).map(p => String(p.number))); item.pinNets = Object.fromEntries(Object.entries(item.pinNets).filter(([k]) => keep.has(k))); }
                  });
                }, {values: fps.map(f => f.name)});
                fpSel.dataset.partFootprint = "1";
              } else row(parent, "Footprint", fp?.name || def.name);
              return parent.lastChild;
            };
            let shown = footprint(s), of = def, named = item.footprintName, choice = A.footprintsOf(def).length > 1;
            whatNext.push(() => {
              if (def === of && item.footprintName === named) return;
              const several = A.footprintsOf(def).length > 1;
              if (!several && !choice) G.WaffleNavCommon.setPropertyRow(shown, activeFp()?.name || def.name);
              else { const made = footprint(document.createDocumentFragment()); shown.replaceWith(made); shown = made; }
              of = def; named = item.footprintName; choice = several;
            });
          }
          let matches = linkedObjects(d, item);
          linkedParts = matches.map(([, y]) => y).filter(y => y.kind === "part");
          const go = async () => {
            const owner = h.doc(), version = h.selectionVersion();
            let probe = G.WaffleCrossProbe;
            try { probe ??= await G.WaffleLazy?.need("WaffleCrossProbe"); } catch { /* use the existing matched component */ }
            if (h.doc() !== owner || h.selectionVersion() !== version || probe?.probeSelection()) return;
            const [od, oi] = matches[0]; h.selectDocument(od.id); h.choose(oi.id, true);
          };
          if (board) {
            const head = s.firstChild, name = head.firstChild || head.appendChild(document.createTextNode(""));
            let heading = null;
            const probe = () => {
              if (!!matches.length === !!heading) return;
              if (heading) { heading.replaceWith(head); heading = null; return; }
              heading = el("div", null, "inspect-section-heading");
              const b = navButton("", go, "ui-icon-button", "Show in schematic"); b.append(icon("schematic"));
              head.replaceWith(heading); heading.append(head, b);
            };
            probe();
            whatNext.push(() => {
              name.data = String(item.ref ?? "");
              matches = linkedObjects(d, item); linkedParts = matches.map(([, y]) => y).filter(y => y.kind === "part"); probe();
            });
          }
          else if (matches.length) s.append(inspectorButton("Show on board", go));
          else if (!pcb) s.append(inspectorButton("Place footprint on board", () => h.placeLinkedFromInspector(item, def)));
        }
        if (G.WaffleSchObjects) {
          if (item.kind === "part") {
            if (!pcb) { if (formBuilding) formBuilding.ok = false; G.WaffleSchObjects.inspector(s, item, h.schCtx(editItem)); }
            bound(() => G.WaffleSchObjects.partParameters(panel, item, def, {...h.schCtx(editItem), linked: () => linkedParts, place: node => group("Web links", node), displace: () => { delete at["Web links"]; }}));
          } else if (!pcb) G.WaffleSchObjects.inspector(s, item, h.schCtx(editItem));
        } else if (board && formBuilding) formBuilding.ok = false;
        if (item.kind === "label" && pcb && G.WafflePCBText) bound(() => G.WafflePCBText.inspector(s, item, fn => editItem(() => fn(item)), h.unit(), {info: h.info, setField: (text, key, v) => navHost.setField([text], key, v, {doc: d})}));
        else if (item.kind === "label" || item.kind === "netlabel") { if (formBuilding) formBuilding.ok = false; field(s, "Text", item.text, v => set("text", v)); }
        if (!pcb) G.WaffleSchObjects?.directives?.(s, item, h.schCtx(editItem));
        if ("x" in item) {
          const p = group("Placement");
          for (const k of ["x", "y"]) field(p, h.unitLabel(k.toUpperCase()), item[k], v => {
            if (pcbEdit && !pcbEdit.guardLocked([item.id], "Move")) { inspect(); return; }
            set(k, v);
          }, {length: true, key: k});
          if (item.kind === "part") field(p, "Rotation (°)", item.angle || 0, v => {
            if (pcbEdit && !pcbEdit.guardLocked([item.id], "Rotate")) { inspect(); return; }
            set("angle", v);
          }, {number: true, numericUnit: "deg", key: "angle", or: 0, period: 360});
        }
        bound(() => { if (pcb) G.WafflePCBDrawUI?.inspectItem(s, item); });
        bound(() => pcbEdit?.inspectItem(s, item, group));
        if (item.kind === "track") inspectMeander(panel, d, [item]);
        if (item.kind === "part") {
          const extend = (inspector, target) => inspector.extend(target, item, def, {pcb, unit: h.unit(), edit: editItem, info: h.info, group, definition: i => defs.get(i.def)});
          if (G.WafflePartInspector) bound(() => extend(G.WafflePartInspector, s));
          else { if (formBuilding) formBuilding.ok = false; G.WaffleLazy?.appendOnLoad("WafflePartInspector", s, extend, h.info); }
          if (board) last = () => bound(() => G.WaffleSupportPlaceUI?.inspect?.(panel, item));
        }
        if (item.kind === "wire" && h.nets().byWire.has(item.id)) row(s, "Connected net", h.nets().byWire.get(item.id));
        if (item.points && ["wire", "track"].includes(item.kind) && !A.pathArc(item)) {
          disclosure(panel, "Vertices", vs => {
            item.points.forEach((pt, j) => {
              const g = el("div", null, "vertex-row"); vs.append(g);
              for (const [k, axis] of ["X", "Y"].entries()) field(g, axis + (j + 1), pt[k], v => item.kind === "wire" ? set("vertex", [j, item.points[j].with(k, v)]) : editItem(() => item.points[j][k] = v), {length: true});
            });
          });
        }
      } else {
        const s = section(panel, pcb ? "Board" : "Sheet");
        const b = A.bounds(d.outline);
        if (pcb && b) row(s, "Dimensions", U.value(b[2] - b[0], h.unit()) + " × " + h.len(b[3] - b[1]));
        const kind = pcb ? "track" : "wire", counts = h.documentItems(d)?.counts;
        let parts = counts?.get("part") || 0, lines = counts?.get(kind) || 0;
        if (!counts) for (const i of d.items) { if (i.kind === "part") parts++; else if (i.kind === kind) lines++; }
        row(s, "Components", String(parts));
        row(s, pcb ? "Tracks" : "Wires", String(lines));
        {
          const sch = pcb && !parts && project.documents.some(x => x.kind === "schematic" && x.items.some(i => i.kind === "part"));
          const next = pcb ? (!parts && sch ? ["This board has no components yet. Pull them in from the schematic.", "Update PCB Document (Design › Update PCB document…)", "eco"]
            : !parts ? ["Empty board. Place a component, or draw on a schematic first.", "Place component[ ({library})]", "library"]
            : !d.outline.length ? ["Set the board shape before routing.", "Define Board Shape…", "board-wizard"] : null)
            : !d.items.length ? ["Empty sheet. Place a component to start, then wire it up.", "Place component[ ({library})]", "library"] : null;
          if (next) s.append(el("p", next[0], "side-note empty-hint"), inspectorButton(G.WaffleKeymap.phrase(next[1]), next[2]));
        }
        if (pcb && !d.outline.length) {
          if (!parts) s.append(inspectorButton("Define Board Shape…", "board-wizard"));
          s.append(inspectorButton("Enter Coordinates…", () => h.outlineDialog(d)));
        }
        const parentSheet = !pcb && G.WaffleHierarchy?.parentOf(project, d.id);
        if (parentSheet) s.append(inspectorButton("Up to " + parentSheet.doc.name + " · " + parentSheet.symbol.name, "sch-hierarchy-up"));
      }
      if (!item && pcb && G.WaffleBoardShape && d.outline.length) {
        disclosure(panel, "Board shape", s => {
          s.classList.add("bsh-section");
          const ctx = {doc: d, project, edit: (fn, label, touched) => h.edit(fn, undefined, touched), info: h.info, lastInfo: navHost.lastInfo, pickPoint: h.pickPoint};
          const ui = WaffleLazy.pending("WaffleBoardShapeUI") ? null : G.WaffleBoardShapeUI;
          if (ui) ui.properties(s, ctx, {compact: true});
          else {
            s.replaceChildren();
            const current = WaffleProjectSession.capture(navHost, {document: true});
            WaffleLazy.need("WaffleBoardShapeUI").then(
              U => { if (s.isConnected !== false && current()) U.properties(s, ctx, {compact: true}); },
              e => { if (s.isConnected !== false && current()) h.info?.(e.message); }
            );
          }
        });
      }
      if (pcb) {
        documentControls(panel, "Layers", (ui, s) => ui.layers(s, {d, defs, view: h.view(), hidden: h.hidden(), availableCopper, btn, el, toggle(k, prune) {
          const hd = h.hidden();
          if (hd.has(k)) hd.delete(k); else hd.add(k);
          if (prune) { h.pruneSelection(); h.syncTools(); }
          inspect(); h.draw();
        }}));
      }
      if (!item && pcb) documentControls(panel, "Connectivity", (ui, s) => ui.connectivity(s, h.showUnrouted(), el, inspectorButton));
      if (!item && !pcb) {
        const conflicts = h.nets().nets.filter(n => n.conflict);
        if (conflicts.length) { const s = section(panel, "Connectivity"); s.append(el("p", conflicts.length + " connected net" + (conflicts.length === 1 ? " has" : "s have") + " conflicting labels.", "side-note")); }
      }
      if (!item) {
        documentControls(panel, "Document settings", (ui, s) => ui.settings(s, {d, project, pcb, field, edit: (fn, touched) => h.edit(fn, undefined, touched), unitLabel: h.unitLabel, btn: inspectorButton, el, outlineDialog: h.outlineDialog}));
        documentControls(panel, "Nets", (ui, s) => ui.netList(s, {d, pcb, nets: h.nets, highlight: h.highlight(), setHighlight: h.setHighlight, field, row}));
      }
      last?.();
    }

    return {
      inspect,
      selectionFiltered,
      revealInspector,
      dropForms,
      field,
      setVisible(v) { visible = !!v; if (visible && dirty) inspect(); },
      isDirty: () => dirty,
      ui: {section, row, field, disclosure, button: inspectorButton, rebinds: binder => { formBuilding?.binders.push(binder); },
        // Rows that belong after what is not built yet move when everything is; those that arrive late, once they are in.
        arrange: move => { if (formBuilding) formBuilding.moves.push(move); else queueMicrotask(move); }}
    };
  }

  return Object.freeze({create});
})();
