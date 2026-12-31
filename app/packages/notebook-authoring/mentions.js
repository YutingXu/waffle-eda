"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
// Shared @mention completion, resolution, input popover and jump-and-highlight across notes,
// review comments and to-do lists. Pure model helpers work headless in Node tests.
globalThis.WaffleMentions = (() => {
  const G = globalThis;
  const TRIGGER = /(?:^|[^\w@])@([\p{L}\p{N}._-]*)$/u;
  const MENTION = /(^|[^\w@])@([\p{L}\p{N}][\p{L}\p{N}._-]{0,39})/gu;
  const lower = s => String(s ?? "").trim().toLowerCase();
  const cleanLine = s => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g, "").replace(/\s+/g, " ").trim();
  const natural = typeof Intl !== "undefined" ? new Intl.Collator("en", {numeric: true, sensitivity: "base"}) : {compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0)};

  function mentions(text) {
    const out = new Set();
    if (typeof text !== "string") return [];
    for (const m of text.matchAll(MENTION)) out.add(m[2].replace(/[._-]+$/, ""));
    return [...out];
  }

  function segments(text) {
    const s = typeof text === "string" ? text : "", out = [];
    let last = 0;
    for (const m of s.matchAll(MENTION)) {
      const name = m[2].replace(/[._-]+$/, ""), at = m.index + m[1].length;
      if (at > last) out.push({text: s.slice(last, at)});
      out.push({text: "@" + name, mention: name});
      last = at + 1 + name.length;
    }
    if (last < s.length) out.push({text: s.slice(last)});
    return out;
  }

  function orderedDocs(project, doc) {
    const docs = Array.isArray(project?.documents) ? project.documents : [];
    const cur = doc && docs.includes(doc) ? [doc] : doc?.id ? docs.filter(d => d.id === doc.id) : [];
    const rest = docs.filter(d => !cur.includes(d));
    const sch = rest.filter(d => d.kind === "schematic"), other = rest.filter(d => d.kind !== "schematic");
    return [...cur, ...sch, ...other];
  }

  function defsMap(project, host) {
    const hDefs = host?.defs?.();
    if (hDefs instanceof Map && hDefs.size) return hDefs;
    return new Map((project?.library || []).map(d => [d.id, d]));
  }

  function pinsOf(item, def, kind) {
    if (G.Waffle?.pins) return G.Waffle.pins(item, def, kind);
    return def?.symbol?.pins || def?.footprint?.pads || [];
  }

  function sheetNetsOf(project, doc, defs, host, cache) {
    if (cache?.has(doc)) return cache.get(doc);
    let nets = null;
    try { nets = G.Waffle?.sheetNets?.(project, doc, defs, host) || null; } catch { nets = null; }
    cache?.set(doc, nets);
    return nets;
  }

  function pinNetOf(project, doc, defs, item, pin, host, cache) {
    if (doc.kind === "pcb") return item.pinNets?.[pin.number] || pin.net || "";
    return sheetNetsOf(project, doc, defs, host, cache)?.byPin?.get(item.id + "/" + pin.number) || "";
  }

  function linkFor(project, objectId) {
    const L = G.WaffleLinkRecord;
    return L?.id?.(project?.id) && L?.id?.(objectId) ? L.format({projectId: project.id, objectId}) : null;
  }

  function collectNets(project, doc, defs, host, cache) {
    const nets = new Map();
    const put = (name, entry) => {
      const n = String(name || "").trim(), key = lower(n);
      if (!key) return;
      if (!nets.has(key)) nets.set(key, {name: n, ...entry});
      else {
        const prev = nets.get(key);
        if (!prev.signalId && entry.signalId) prev.signalId = entry.signalId;
        if (!prev.docId && entry.docId) { prev.docId = entry.docId; prev.itemId = entry.itemId; }
      }
    };
    for (const s of project?.signals?.signals || []) {
      put(s.name, {signalId: s.id, detail: s.intent?.confirmed && s.intent.voltage != null ? s.intent.voltage + " V · Signal" : "Signal"});
      for (const leg of s.legs || []) for (const n of leg.nets || []) put(n, {signalId: s.id, detail: "Signal"});
    }
    for (const d of orderedDocs(project, doc)) {
      for (const item of d.items || []) {
        if (G.Waffle.netTagName(item)) put(G.Waffle.netTagName(item), {docId: d.id, itemId: item.id, docName: d.name});
        else if (item.net) put(item.net, {docId: d.id, itemId: item.id, docName: d.name});
      }
      if (d.kind === "schematic" && G.Waffle?.sheetNets) {
        try {
          const sn = sheetNetsOf(project, d, defs, host, cache);
          for (const n of sn?.nets || []) put(n.name || n, {docId: d.id, docName: d.name});
        } catch {}
      }
    }
    return [...nets.values()];
  }

  function collectPeople(project) {
    const out = [], seen = new Set();
    const add = (rawName, detail) => {
      const name = cleanLine(String(rawName || "").replace(/^@+/, ""));
      if (!name) return;
      const k = lower(name);
      if (seen.has(k)) return;
      seen.add(k);
      out.push({name, detail});
    };
    for (const p of G.WaffleCollabPresence?.people?.() || []) add(p.name, p.detail || "Collaborator");
    const displayName = G.WafflePref?.get?.("collab.displayName", "");
    if (displayName) add(displayName, "You");
    const rcAuthor = G.WaffleReviewCommentsUI?.author?.();
    if (rcAuthor && rcAuthor !== "Reviewer") add(rcAuthor, "Reviewer");
    for (const rec of Object.values(project?.review?.records || {})) {
      if (rec?.author) add(rec.author, "Comment author");
      if (rec?.resolved?.by) add(rec.resolved.by, "Reviewer");
    }
    for (const d of project?.documents || []) {
      for (const i of d.items || []) {
        if (i.widget?.type !== "todo") continue;
        for (const r of i.widget.state?.rows || []) if (r?.assignee) add(r.assignee, "Assignee");
      }
    }
    return out;
  }

  function matchScore(q, keys) {
    if (!q) return 0;
    let best = Infinity;
    for (const raw of keys) {
      const k = lower(raw);
      if (!k) continue;
      if (k === q) best = Math.min(best, 0);
      else if (k.startsWith(q)) best = Math.min(best, 1);
      else if (k.includes("." + q) || k.includes("_" + q) || k.includes("-" + q) || k.includes(" " + q)) best = Math.min(best, 2);
      else if (k.includes(q)) best = Math.min(best, 3);
    }
    return best;
  }

  function complete(project, doc, query = "", {kinds = null, limit = 10, host = G.WaffleNavHost} = {}) {
    if (!project) return [];
    const q = lower(String(query ?? "").replace(/^@/, ""));
    const allow = kinds ? new Set(kinds) : null;
    const ok = k => !allow || allow.has(k);
    const defs = defsMap(project, host);
    const docs = orderedDocs(project, doc);
    const netCache = new Map();
    const dot = q.indexOf(".");
    const wantPin = dot >= 0;
    const candidates = [];
    const seenKeys = new Set();
    const pushScored = (row, m, local, priority) => {
      const dedupe = row.kind + "|" + lower(row.insert) + "|" + (row.binding?.docId || row.target?.docId || row.target?.objectId || "");
      if (seenKeys.has(dedupe)) return;
      seenKeys.add(dedupe);
      candidates.push({row, m, local: local ? 0 : 1, priority});
    };
    const push = (row, matchKeys, local, priority) => {
      const m = matchScore(q, matchKeys);
      if (Number.isFinite(m)) pushScored(row, m, local, priority);
    };

    const kindPri = wantPin
      ? {pin: 0, part: 1, net: 2, sheet: 3, view: 4, slide: 5, person: 6}
      : {part: 0, net: 1, person: 2, sheet: 3, view: 4, slide: 5, pin: 6};

    if (ok("part") || ok("pin")) {
      const seenRefs = new Set();
      for (const d of docs) {
        const local = doc && d.id === doc.id;
        for (const item of d.items || []) {
          if (item.kind !== "part" || !item.ref) continue;
          const ref = String(item.ref).trim();
          if (!ref) continue;
          const refKey = lower(ref);
          const def = defs.get(item.def);
          if (ok("part") && !seenRefs.has(refKey + "|" + d.id)) {
            seenRefs.add(refKey + "|" + d.id);
            push({
              kind: "part",
              name: ref,
              label: "@" + ref,
              insert: "@" + ref,
              detail: [item.value, d.name].filter(Boolean).join(" · "),
              binding: {scope: "item", docId: d.id, itemId: item.id, field: "designator"},
              target: {kind: "part", docId: d.id, itemId: item.id, ref, label: ref}
            }, [ref, item.value], local, kindPri.part);
          }
          if (ok("pin") && (wantPin || q.length >= 2 || allow?.has("pin"))) {
            const prefix = wantPin ? q.slice(0, dot) : "";
            if (wantPin && prefix && !refKey.startsWith(prefix)) continue;
            for (const pin of pinsOf(item, def, d.kind)) {
              const num = pin.number != null ? String(pin.number) : "";
              const pName = pin.name && pin.name !== num ? String(pin.name) : "";
              const pinToken = num || pName;
              if (!pinToken) continue;
              const matchKeys = [ref + "." + pinToken, pName ? ref + "." + pName : "", pName];
              const m = matchScore(q, matchKeys);
              if (!Number.isFinite(m)) continue;
              const expr = "@" + ref + "." + pinToken;
              const net = pinNetOf(project, d, defs, item, pin, host, netCache);
              pushScored({
                kind: "pin",
                name: ref + "." + pinToken,
                label: expr,
                insert: expr,
                detail: [pName, net, d.name].filter(Boolean).join(" · "),
                binding: {scope: "item", docId: d.id, itemId: item.id, field: "pin", pin: pinToken},
                target: {kind: "pin", docId: d.id, itemId: item.id, pin: pinToken, ref, net, label: ref + "." + pinToken}
              }, m, local, kindPri.pin);
            }
          }
        }
      }
    }

    if (ok("net")) {
      for (const n of collectNets(project, doc, defs, host, netCache)) {
        const binding = n.signalId
          ? {scope: "signal", signalId: n.signalId, field: "name"}
          : (n.docId && n.itemId ? {scope: "item", docId: n.docId, itemId: n.itemId, field: "net"} : null);
        push({
          kind: "net",
          name: n.name,
          label: "@" + n.name,
          insert: "@" + n.name,
          detail: [n.detail || "Net", n.docName].filter(Boolean).join(" · "),
          ...(binding ? {binding} : {}),
          target: {kind: "net", net: n.name, docId: n.docId, itemId: n.itemId, signalId: n.signalId, label: n.name}
        }, [n.name], doc && n.docId === doc.id, kindPri.net);
      }
    }

    if (ok("sheet")) {
      for (const d of docs) {
        if (!d.name) continue;
        push({
          kind: "sheet",
          name: d.name,
          label: "@" + d.name,
          insert: "@" + d.name,
          detail: d.kind === "pcb" ? "PCB" : d.kind === "drawing" ? "Drawing" : "Schematic",
          binding: {scope: "sheet", docId: d.id, field: "name"},
          target: {kind: "sheet", docId: d.id, label: d.name}
        }, [d.name], doc && d.id === doc.id, kindPri.sheet);
      }
    }

    if (ok("view")) {
      const views = project.savedViews ?? [];
      const docNames = views.length ? new Map((project.documents || []).map(d => [d.id, d.name || ""])) : null;
      for (const v of views) {
        if (!v?.name) continue;
        const docName = docNames.get(v.documentId) || "";
        const href = linkFor(project, v.id);
        push({
          kind: "view",
          id: v.id,
          name: v.name,
          label: "@" + v.name,
          insert: "@" + v.name,
          detail: ["Saved view", docName].filter(Boolean).join(" · "),
          ...(href ? {href} : {}),
          target: {kind: "savedView", objectId: v.id, docId: v.documentId, label: v.name, ...(href ? {href} : {})}
        }, [v.name], doc && v.documentId === doc.id, kindPri.view);
      }
    }

    if (ok("slide")) {
      const slides = G.WaffleSlides?.list?.(project) ?? project.slides ?? [];
      for (const s of slides) {
        if (!s?.name) continue;
        const docId = s.source?.documentId;
        const href = linkFor(project, s.id);
        push({
          kind: "slide",
          id: s.id,
          name: s.name,
          label: "@" + s.name,
          insert: "@" + s.name,
          detail: "Slide",
          ...(href ? {href} : {}),
          target: {kind: "slide", objectId: s.id, docId, label: s.name, ...(href ? {href} : {})}
        }, [s.name], false, kindPri.slide);
      }
    }

    if (ok("person")) {
      for (const person of collectPeople(project)) {
        push({
          kind: "person",
          name: person.name,
          label: "@" + person.name,
          insert: "@" + person.name,
          detail: person.detail || "Person",
          target: null
        }, [person.name], true, kindPri.person);
      }
    }

    candidates.sort((a, b) => a.m - b.m || a.local - b.local || a.priority - b.priority || natural.compare(a.row.name, b.row.name));
    return candidates.slice(0, limit).map(c => c.row);
  }

  // Scoped resolver for batch mention resolution (links index, todo widgets) without retaining stale caches.
  function createResolver(project, doc, host = G.WaffleNavHost) {
    if (!project) return () => null;
    const defs = defsMap(project, host);
    const docs = orderedDocs(project, doc);
    const netCache = new Map();
    let partsByRef = null, netsByKey = null, sheetsByKey = null, viewsByKey = null, slidesByKey = null;
    function ensureParts() {
      if (partsByRef) return partsByRef;
      partsByRef = new Map();
      for (const d of docs) for (const item of d.items || []) {
        if (item.kind !== "part") continue;
        const rk = lower(item.ref);
        let list = partsByRef.get(rk);
        if (!list) partsByRef.set(rk, list = []);
        list.push({d, item});
      }
      return partsByRef;
    }
    return function resolve(token) {
      const raw = String(token ?? "").replace(/^@+/, "").trim();
      if (!raw) return null;
      const key = lower(raw);
      const parts = ensureParts();

      // 1. Pin (e.g. U1.3 or U1.SDA)
      const dot = raw.lastIndexOf(".");
      if (dot > 0 && dot < raw.length - 1) {
        const refKey = lower(raw.slice(0, dot)), pinKey = lower(raw.slice(dot + 1));
        for (const {d, item} of parts.get(refKey) || []) {
          const pins = pinsOf(item, defs.get(item.def), d.kind);
          const pin = pins.find(p => lower(p.number) === pinKey) || pins.find(p => lower(p.name) === pinKey);
          if (pin) {
            const pinToken = pin.number != null ? String(pin.number) : String(pin.name);
            const net = pinNetOf(project, d, defs, item, pin, host, netCache);
            return {kind: "pin", docId: d.id, itemId: item.id, pin: pinToken, pinName: pin.name || "", ref: item.ref, net,
              label: item.ref + "." + pinToken, binding: {scope: "item", docId: d.id, itemId: item.id, field: "pin", pin: pinToken}};
          }
        }
      }

      // 2. Part (e.g. R1)
      const partHit = parts.get(key)?.[0];
      if (partHit) {
        const {d, item} = partHit;
        return {kind: "part", docId: d.id, itemId: item.id, ref: item.ref, label: item.ref,
          binding: {scope: "item", docId: d.id, itemId: item.id, field: "designator"}};
      }

      // 3. Net (e.g. VCC_3V3)
      if (!netsByKey) {
        netsByKey = new Map();
        for (const n of collectNets(project, doc, defs, host, netCache)) {
          const nk = lower(n.name);
          if (!netsByKey.has(nk)) netsByKey.set(nk, n);
        }
      }
      const netMatch = netsByKey.get(key);
      if (netMatch) {
        const binding = netMatch.signalId
          ? {scope: "signal", signalId: netMatch.signalId, field: "name"}
          : (netMatch.docId && netMatch.itemId ? {scope: "item", docId: netMatch.docId, itemId: netMatch.itemId, field: "net"} : null);
        return {kind: "net", net: netMatch.name, docId: netMatch.docId, itemId: netMatch.itemId, signalId: netMatch.signalId,
          label: netMatch.name, ...(binding ? {binding} : {})};
      }

      // 4. Sheet (e.g. PowerStage)
      if (!sheetsByKey) {
        sheetsByKey = new Map();
        for (const d of docs) {
          const dk = lower(d.name);
          if (!sheetsByKey.has(dk)) sheetsByKey.set(dk, d);
        }
      }
      const sheetMatch = sheetsByKey.get(key);
      if (sheetMatch) return {kind: "sheet", docId: sheetMatch.id, label: sheetMatch.name, binding: {scope: "sheet", docId: sheetMatch.id, field: "name"}};

      // 5. Saved views & slides
      if (!viewsByKey) {
        viewsByKey = new Map();
        for (const v of project.savedViews ?? []) {
          const vk = lower(v?.name);
          if (!viewsByKey.has(vk)) viewsByKey.set(vk, v);
        }
      }
      const view = viewsByKey.get(key);
      if (view) {
        const href = linkFor(project, view.id);
        return {kind: "savedView", objectId: view.id, docId: view.documentId, label: view.name, ...(href ? {href} : {})};
      }
      if (!slidesByKey) {
        slidesByKey = new Map();
        for (const s of G.WaffleSlides?.list?.(project) ?? project.slides ?? []) {
          const sk = lower(s?.name);
          if (!slidesByKey.has(sk)) slidesByKey.set(sk, s);
        }
      }
      const slide = slidesByKey.get(key);
      if (slide) {
        const href = linkFor(project, slide.id);
        return {kind: "slide", objectId: slide.id, docId: slide.source?.documentId, label: slide.name, ...(href ? {href} : {})};
      }
      return null;
    };
  }

  function resolveTarget(project, doc, token, host = G.WaffleNavHost) {
    return createResolver(project, doc, host)(token);
  }

  // ------------------------------------------------------------------ transient --accent target pulse (~450 ms)
  const PULSE_MS = 450;
  const rendererHosts = new WeakSet();
  let activePulse = null, pulseRaf = 0;

  function motionFull() {
    try { if (G.WaffleMotion?.level) return G.WaffleMotion.level() === "full"; } catch {}
    const m = G.document?.documentElement?.getAttribute?.("data-motion");
    if (m === "full") return true;
    if (m === "reduce" || m === "off") return false;
    try { return !G.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches; } catch { return true; }
  }

  function accentColor() {
    try {
      const v = G.document?.documentElement && G.getComputedStyle?.(G.document.documentElement)?.getPropertyValue("--accent")?.trim();
      return v || "#0a6ed1";
    } catch { return "#0a6ed1"; }
  }

  function paintPulse(ctx, info) {
    if (!activePulse) return;
    const t = ((G.performance?.now?.() ?? Date.now()) - activePulse.start) / PULSE_MS;
    if (t >= 1 || !motionFull()) { activePulse = null; return; }
    const ease = 1 - Math.pow(1 - t, 3), px = 1 / (info?.scale || 1);
    const [x0, y0, x1, y1] = activePulse.box;
    const pad = (3 + ease * 10) * px, r = Math.max(0, Math.min(4 * px, (x1 - x0 + 2 * pad) / 2, (y1 - y0 + 2 * pad) / 2));
    ctx.save();
    ctx.strokeStyle = accentColor();
    ctx.lineWidth = (2.2 * (1 - t) + 0.8) * px;
    ctx.globalAlpha = (1 - t) * 0.9;
    ctx.beginPath();
    if (G.WaffleReviewComments?.roundBox) G.WaffleReviewComments.roundBox(ctx, x0 - pad, y0 - pad, x1 + pad, y1 + pad, r);
    else ctx.rect(x0 - pad, y0 - pad, x1 - x0 + 2 * pad, y1 - y0 + 2 * pad);
    ctx.stroke();
    ctx.restore();
    if (!pulseRaf && typeof requestAnimationFrame === "function") {
      const host = activePulse.host;
      pulseRaf = requestAnimationFrame(() => {
        pulseRaf = 0;
        if (activePulse) host?.redrawOverlay ? host.redrawOverlay() : host?.redraw?.();
      });
    }
  }

  function pulse(host, docId, box) {
    if (!motionFull()) { activePulse = null; return false; }
    if (!host || !docId || !Array.isArray(box)) return false;
    if (!rendererHosts.has(host) && host.addRenderer) {
      rendererHosts.add(host);
      host.addRenderer(d => activePulse && d?.id === activePulse.docId ? {overlay: paintPulse} : null);
    }
    activePulse = {host, docId, box: box.slice(), start: G.performance?.now?.() ?? Date.now()};
    host.redrawOverlay ? host.redrawOverlay() : host.redraw?.();
    return true;
  }

  async function jump(host, target, opts = {}) {
    if (!host || !target) return false;
    const project = host.project?.();
    if (!project) return false;
    const current = G.WaffleProjectSession.capture(host);

    if (target.kind === "savedView" || target.kind === "slide") {
      const here = G.WaffleProjectSession.capture(host, {document:true});
      const feature = target.kind === "slide" ? "slides" : "savedViews";
      const featureEnabled = G.WaffleLabs?.butterEnabled?.(feature) ?? G.WafflePrefs?.get?.("butter." + feature) === true;
      if (G.WafflePrefs?.get?.("butter.links") === true && featureEnabled) {
        let linksDesktop = G.WaffleLinksDesktop;
        if (!linksDesktop && G.WaffleLazy?.need && (!G.WaffleLazy.modules || G.WaffleLazy.modules().includes("WaffleLinksDesktop"))) {
          try { linksDesktop = await G.WaffleLazy.need("WaffleLinksDesktop"); } catch {}
        }
        if (!here()) return false;
        if (linksDesktop?.reveal) {
          const res = await linksDesktop.reveal({
            kind: target.kind, projectId: project.id, objectId: target.objectId, documentId: target.docId, label: target.label
          }, host, {focus: opts.focus !== false});
          if (!res || res.status === "ready" || res.status === "partial") return current();
        }
      }
      if (!here()) return false;
      if (G.WafflePrefs?.get?.("butter." + feature) === true && G.WaffleLazy?.modules?.().includes("WaffleButterEditor")) {
        const be = G.WaffleButterEditor || await G.WaffleLazy.need("WaffleButterEditor");
        if (!here()) return false;
        const out = (await be.apply("butter." + feature + ".apply", {id: target.objectId}))?.result;
        if (out?.status === "ready" || out?.status === "partial") return current();
      }
      if (!here()) return false;
      const viewRecord = target.kind === "savedView"
        ? (G.WaffleSavedViews?.find?.(project, target.objectId) ?? project.savedViews?.find(v => v.id === target.objectId))
        : null;
      const docId = viewRecord?.documentId || target.docId;
      if (!docId) return false;
      await host.selectDocument?.(docId);
      if (!current() || host.currentId() !== docId) return false;
      if (viewRecord?.camera && G.WaffleSavedViews?.restore) {
        const cam = G.WaffleSavedViews.restore(viewRecord.camera);
        if (G.WaffleCamera?.flyTo) G.WaffleCamera.flyTo(cam);
        else host.view?.()?.restoreCamera?.(cam);
      }
      host.redraw?.();
      return true;
    }

    if (target.kind === "net") {
      const doc = project.documents?.find(d => d.id === (target.docId || host.currentId?.())) ||
        project.documents?.find(d => d.items?.some(i => i.net === target.net || i.text === target.net || i.name === target.net));
      if (doc) {
        const defs = defsMap(project, host);
        const netBox = G.WaffleCrossProbe?.netObjects?.(doc, defs, target.net)?.box;
        if (doc.id !== host.currentId?.()) await host.selectDocument?.(doc.id);
        if (!current() || host.doc() !== doc) return false;
        host.setHighlight?.(target.net);
        const item = target.itemId && doc.items?.find(i => i.id === target.itemId);
        const box = netBox || (item && G.WaffleNavCommon?.itemBox?.(doc, defs, item));
        const view = host.view?.(), canvas = host.canvas?.(), nav = G.WaffleNavCommon;
        if (box && view && canvas && nav) {
          const cam = nav.cameraFor(box, canvas.clientWidth, canvas.clientHeight, view.camera(), {maxFactor: 4});
          if (G.WaffleCamera?.flyTo) G.WaffleCamera.flyTo(cam, {view, canvas});
          else view.restoreCamera(cam);
        }
        host.redraw?.();
        if (box) pulse(host, doc.id, box);
        return true;
      }
      if (target.binding) return followField(host, {...target, raw: target.net, field: "net"});
      if (target.net) { host.setHighlight?.(target.net); return true; }
      return false;
    }

    return followField(host, {
      docId: target.docId,
      itemId: target.itemId,
      signalId: target.signalId,
      field: target.binding?.field || (target.kind === "pin" ? "pin" : target.kind === "part" ? "designator" : "name"),
      raw: target.label || target.ref,
      binding: target.binding
    });
  }

  function followField(host, result) {
    if (!host || result?.broken) return false;
    const project = host.project?.();
    let docId = result.docId, netHighlight = result.field === "net" && result.raw ? String(result.raw) : "";
    if (result.signalId) {
      const sig = project?.signals?.signals?.find(s => s.id === result.signalId);
      if (!sig) return false;
      const netName = sig.legs?.[0]?.nets?.[0] || sig.name;
      if (netName) netHighlight = netName;
      if (!docId) {
        const netDoc = project?.documents?.find(d => d.items?.some(i => i.net === netName || i.text === netName || i.name === netName));
        if (netDoc) docId = netDoc.id;
        else {
          host.act?.("signals-panel");
          if (netName) host.setHighlight?.(netName);
          return true;
        }
      }
    }
    const doc = project?.documents?.find(d => d.id === docId);
    if (!doc) return false;
    const move = () => {
      if (host.currentId?.() !== doc.id) host.selectDocument?.(doc.id);
      if (result.instanceId) G.WaffleConnectionPreview?.activateInstance?.(doc.id, result.instanceId);
      const nav = G.WaffleNavCommon, view = host.view?.(), canvas = host.canvas?.(), camera = /** @type {any} */ (G.WaffleCamera), defs = host.defs?.();
      let pulseBox = null;
      if (result.itemId) {
        host.select?.([result.itemId]);
        const item = doc.items.find(i => i.id === result.itemId);
        if (item && (result.field === "pin" || result.binding?.field === "pin") && result.binding?.pin != null) {
          const pinRef = String(result.binding.pin);
          const pins = G.Waffle?.pins?.(item, defs?.get?.(item.def), doc.kind) || [];
          const pin = pins.find(p => String(p.number) === pinRef) || pins.find(p => lower(p.name) === lower(pinRef));
          if (pin) {
            const r = Math.max(Number(pin.w) || 0, Number(pin.h) || 0, 1.2) * 1.5;
            pulseBox = [pin.at[0] - r, pin.at[1] - r, pin.at[0] + r, pin.at[1] + r];
          }
        }
        pulseBox ||= item && nav?.itemBox?.(doc, defs, item);
      } else if (netHighlight) {
        const netItem = doc.items?.find(i => i.net === netHighlight || i.text === netHighlight || i.name === netHighlight);
        pulseBox = G.WaffleCrossProbe?.netObjects?.(doc, defs, netHighlight)?.box || (netItem && nav?.itemBox?.(doc, defs, netItem));
      } else {
        pulseBox = G.Waffle?.docBounds?.(doc, defs);
      }
      if (netHighlight) host.setHighlight?.(netHighlight);
      if (pulseBox && view && canvas && nav) {
        const opts = result.itemId || netHighlight ? {maxFactor: 4} : undefined;
        const target = nav.cameraFor(pulseBox, canvas.clientWidth, canvas.clientHeight, view.camera(), opts);
        if (camera?.flyTo) camera.flyTo(target, {view, canvas}); else view.restoreCamera(target);
      }
      host.redraw?.();
      if (pulseBox) pulse(host, doc.id, pulseBox);
    };
    const camera = /** @type {any} */ (G.WaffleCamera);
    if (camera?.jump) camera.jump(doc.id, move); else move();
    return true;
  }

  // ------------------------------------------------------------------ shared input autocomplete popover
  let nextOptionId = 0;
  const attachedInputs = new WeakMap();
  function attachInput(el, opts = {}) {
    const doc = el?.ownerDocument || G.document;
    if (!el || !doc?.createElement) return () => {};
    attachedInputs.get(el)?.();
    const list = doc.createElement("div");
    list.className = "ui-select-list am-mention-list";
    list.dataset.completion = "";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", opts.label || "Mentions");
    list.id = "am-mention-list-" + (++nextOptionId);
    list.hidden = true;
    el.setAttribute("aria-autocomplete", "list");
    el.setAttribute("aria-controls", list.id);

    let items = [], active = 0, match = null, blurTimer = 0, picking = false, tracking = false, lintRequested = false, disposed = false;
    const baseTitle = el.getAttribute("title");
    const resolveProject = () => typeof opts.project === "function" ? opts.project() : (opts.project || opts.host?.project?.() || G.WaffleNavHost?.project?.());
    const resolveDoc = () => typeof opts.doc === "function" ? opts.doc() : (opts.doc || opts.host?.doc?.() || G.WaffleNavHost?.doc?.());

    const win = doc.defaultView || G;
    const onViewport = () => {
      if (list.hidden) return;
      if (!el.isConnected || (el.checkVisibility && !el.checkVisibility())) { hide(); return; }
      place();
    };
    const track = on => {
      if (on === tracking) return;
      tracking = on;
      const fn = on ? "addEventListener" : "removeEventListener";
      doc[fn]("scroll", onViewport, true);
      win[fn]?.("resize", onViewport);
    };

    function hide() {
      clearTimeout(blurTimer);
      track(false);
      list.hidden = true;
      list.replaceChildren();
      if (!el.isConnected) list.remove();
      items = [];
      match = null;
      el.removeAttribute("aria-activedescendant");
      el.setAttribute("aria-expanded", "false");
    }

    function place() {
      if (G.WaffleLayer?.attach) G.WaffleLayer.attach(list, el, {leave: hide});
      else if (!list.isConnected) doc.body.append(list);
      const r = el.getBoundingClientRect?.();
      if (!r) return;
      const vw = doc.documentElement?.clientWidth || win.innerWidth || 1200;
      const vh = doc.documentElement?.clientHeight || win.innerHeight || 800;
      const safeTop = 8 + (parseFloat(win.getComputedStyle?.(doc.documentElement)?.getPropertyValue("--window-caption-height")) || 0);
      if (r.bottom < safeTop || r.top > vh) { hide(); return; }
      list.style.minWidth = Math.min(260, Math.max(180, Math.round(r.width))) + "px";
      const below = vh - r.bottom - 10, above = r.top - safeTop - 4;
      const openBelow = 208 <= below || below >= above;
      list.style.maxHeight = Math.max(84, Math.min(208, Math.floor(openBelow ? below : above))) + "px";
      const lw = list.offsetWidth || 240, lh = list.offsetHeight || 160;
      const x = Math.max(8, Math.min(r.left, vw - lw - 8));
      const y = openBelow ? r.bottom + 2 : Math.max(safeTop, r.top - 2 - lh);
      if (G.WaffleLayer?.at) G.WaffleLayer.at(list, Math.round(x), Math.round(y));
      else { list.style.left = Math.round(x) + "px"; list.style.top = Math.round(y) + "px"; }
      track(true);
    }

    function setActive(i) {
      active = ((i % items.length) + items.length) % items.length;
      const children = list.children;
      for (let k = 0; k < children.length; k++) children[k].setAttribute("aria-selected", k === active ? "true" : "false");
      const sel = children[active];
      if (sel) {
        el.setAttribute("aria-activedescendant", sel.id);
        sel.scrollIntoView?.({block: "nearest"});
      }
    }

    function pick(i) {
      const row = items[i];
      if (!row || !match) return;
      const value = el.value || "";
      const insertText = row.insert;
      const start = match.start, end = match.end;
      const nextValue = value.slice(0, start) + insertText + value.slice(end);
      el.value = nextValue;
      const caret = start + insertText.length;
      if (typeof el.setSelectionRange === "function") el.setSelectionRange(caret, caret);
      hide();
      picking = true;
      try { const EventCtor = win.Event || Event; el.dispatchEvent(new EventCtor("input", {bubbles: true})); }
      finally { picking = false; }
      opts.onPick?.(row, el);
    }

    function updateLint() {
      if (disposed || opts.fields === false) return;
      const project = resolveProject(), currentDoc = resolveDoc();
      const textVal = el.value || "";
      if (!project || !textVal.includes(".")) {
        delete el.dataset.fieldLint;
        if (baseTitle == null) el.removeAttribute("title"); else el.title = baseTitle;
        return;
      }
      if (G.WaffleQueryLint?.lintInlineText) {
        const lint = G.WaffleQueryLint.lintInlineText(textVal, project, currentDoc);
        if (lint.issues.length) {
          el.dataset.fieldLint = lint.issues[0].severity;
          el.title = lint.issues.map(i => i.message).join(" · ");
        } else {
          delete el.dataset.fieldLint;
          if (baseTitle == null) el.removeAttribute("title"); else el.title = baseTitle;
        }
      } else if (!lintRequested && G.WaffleLazy?.need) {
        lintRequested = true;
        G.WaffleLazy.need("WaffleQueryLint").then(() => { if (!disposed && el.isConnected) updateLint(); }, () => {});
      }
    }

    function refresh() {
      if (disposed) return;
      updateLint();
      if (doc.activeElement !== el) { hide(); return; }
      const caret = el.selectionStart ?? (el.value || "").length;
      const before = (el.value || "").slice(0, caret);
      const project = resolveProject();
      const currentDoc = resolveDoc();
      const m = opts.mentions !== false ? TRIGGER.exec(before) : null;
      const dot = !m && opts.fields !== false && G.WaffleNoteFields?.dotTrigger ? G.WaffleNoteFields.dotTrigger(before) : null;
      if (!m && !dot) { hide(); return; }
      if (!project) { hide(); return; }
      const rows = m
        ? complete(project, currentDoc, m[1], {kinds: opts.kinds, limit: opts.limit ?? 10, host: opts.host || G.WaffleNavHost})
        : G.WaffleNoteFields.completeForOwner(project, currentDoc, dot.owner, dot.fieldPrefix, opts.limit ?? 12);
      if (!rows.length) { hide(); return; }
      match = {start: caret - (m ? m[1].length + 1 : dot.length), end: caret};
      items = rows;
      active = 0;
      list.replaceChildren(...rows.map((row, idx) => {
        const b = doc.createElement("button");
        b.type = "button";
        b.className = "ui-select-option";
        b.id = list.id + "-opt-" + idx;
        b.setAttribute("role", "option");
        b.setAttribute("aria-selected", idx === 0 ? "true" : "false");
        b.tabIndex = -1;
        b.append(doc.createTextNode(row.label));
        if (row.detail) {
          const small = doc.createElement("small");
          small.textContent = row.detail;
          b.append(small);
        }
        b.onpointerdown = e => e.preventDefault();
        b.onclick = () => pick(idx);
        return b;
      }));
      list.hidden = false;
      el.setAttribute("aria-expanded", "true");
      el.setAttribute("aria-activedescendant", list.firstElementChild.id);
      place();
    }

    const onInput = e => { if (!picking && !e?.isComposing) refresh(); };
    const onCompEnd = () => refresh();
    const onKeyDown = e => {
      if (list.hidden || !items.length) return;
      if (e.key === "ArrowDown") { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); setActive(active + 1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); setActive(active - 1); }
      else if ((e.key === "Enter" || e.key === "Tab") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); pick(active); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); hide(); }
    };
    const onBlur = () => { blurTimer = setTimeout(() => { if (doc.activeElement !== el && !list.contains(doc.activeElement)) hide(); }, 0); };

    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", onCompEnd);
    el.addEventListener("keydown", onKeyDown, true);
    el.addEventListener("blur", onBlur);
    if (el.value && el.value.includes(".")) updateLint();

    const destroy = () => {
      if (disposed) return;
      disposed = true;
      if (attachedInputs.get(el) === destroy) attachedInputs.delete(el);
      hide();
      list.remove();
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", onCompEnd);
      el.removeEventListener("keydown", onKeyDown, true);
      el.removeEventListener("blur", onBlur);
      el.removeAttribute("aria-autocomplete");
      el.removeAttribute("aria-controls");
      el.removeAttribute("aria-expanded");
      delete el.dataset.fieldLint;
      if (baseTitle == null) el.removeAttribute("title"); else el.title = baseTitle;
    };
    destroy.close = hide;
    destroy.sync = () => { hide(); updateLint(); };
    attachedInputs.set(el, destroy);
    return destroy;
  }

  const exported = Object.freeze({TRIGGER, MENTION, mentions, segments, complete, createResolver, resolveTarget, pulse, pulseState: () => activePulse ? {...activePulse} : null, jump, followField, attachInput});
  WaffleKernelHost.provide("mentions", exported);
  return exported;
})();
