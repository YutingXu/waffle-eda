"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../../kernel/trace/kernel-host.js");
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
// Channeled schematics (single-sheet inline repeater): select a region, frame, or
// components/wires/nets on a schematic sheet and repeat them N times as self-contained
// channels — no separate child schematic sheet needed.
//
// Pure headless engine (works in Node/JSC without DOM):
//   collectSelection(doc, defs, seedIds, opts)
//   analyzeSelection(doc, defs, items)
//   buildPlan(project, doc, defs, seedIds, opts)
//   applyPlan(project, doc, plan, {defs})  (defs: finish the copies' wires; result.wired lists what that changed)
//
// Interactive UI & animation:
//   - Region Picker when invoked with empty selection (drag or click two corners)
//   - Floating .ui-popover live configuration card with live canvas ghost preview
//   - Two-phase WaffleMotion exploding animation on commit (origin shockwave, staggered
//     channel launch with trajectory beams & sparks, and landing frame lock-in pulse)
globalThis.WaffleSchChannels = (() => {
  const G = globalThis;
  const A = () => G.Waffle;
  const S = () => G.WaffleSchObjects;
  const M = () => G.WaffleMotion;
  const P = () => G.WafflePlacement;
  const MAX_CHANNELS = 64;

  // ------------------------------------------------------------------ pure geometry & selection
  function isFrame(item) { return !!S()?.isFrame?.(item); }

  function itemBox(doc, defs, item) {
    const a = A();
    if (!item) return null;
    if (isFrame(item)) return [item.x, item.y, item.x + item.w, item.y + item.h];
    if (item.kind === "imageMarkup") return null;
    try {
      const pts = a.itemPoints(item, defs?.get?.(item.def), doc?.kind || "schematic");
      const b = a.bounds(pts);
      if (b) return b;
    } catch {}
    if (S()?.KINDS?.has(item.kind)) return S().box(item);
    return Number.isFinite(item.x) && Number.isFinite(item.y) ? [item.x, item.y, item.x, item.y] : null;
  }

  function unionBox(boxes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const b of boxes) {
      if (!b) continue;
      if (b[0] < x0) x0 = b[0];
      if (b[1] < y0) y0 = b[1];
      if (b[2] > x1) x1 = b[2];
      if (b[3] > y1) y1 = b[3];
    }
    return x0 === Infinity ? null : [x0, y0, x1, y1];
  }

  const snapGrid = (v, g) => A().snap(v, g);
  const snapUpGrid = (v, g) => g > 0 ? Math.ceil((v - 1e-9) / g) * g : v;

  function pointOnSegment(p, a, b, eps = 1e-4) {
    return A().nearSegment(p, a, b) <= eps;
  }

  // Expand from seed parts/wires to directly attached junctions, net labels, power ports,
  // No-ERC markers, and internal bridge wires between selected items.
  function findAttachedIds(doc, defs, baseItems) {
    const a = A();
    const baseSet = new Set(baseItems.map(i => i.id));
    const anchorPts = [];
    const anchorKeys = new Set();
    const segs = [];
    let segIndex = null;
    const slack = (x, y) => Math.max(1e-9, (Math.abs(x) + Math.abs(y)) * 1e-12);
    const addWireSegs = w => {
      for (let idx = 1; idx < w.points.length; idx++) {
        const p0 = w.points[idx - 1], p1 = w.points[idx];
        const m = 1e-4 + slack(Math.max(Math.abs(p0[0]), Math.abs(p1[0])), Math.max(Math.abs(p0[1]), Math.abs(p1[1])));
        const seg = {a: p0, b: p1, box: [Math.min(p0[0], p1[0]) - m, Math.min(p0[1], p1[1]) - m, Math.max(p0[0], p1[0]) + m, Math.max(p0[1], p1[1]) + m]};
        segs.push(seg);
        if (segIndex) segIndex.insert(seg, segs.length - 1);
      }
      if (!segIndex && segs.length > 8) segIndex = WaffleSpatial.create(segs, s => s.box, 25.4);
    };
    const notePt = p => {
      const k = a.pointKey(p);
      if (!anchorKeys.has(k)) { anchorKeys.add(k); anchorPts.push(p); }
    };
    for (const i of baseItems) {
      if (i.kind === "part") {
        for (const pin of a.pins(i, defs?.get?.(i.def), "schematic")) notePt(pin.at);
      } else if (i.kind === "wire" && i.points?.length) {
        addWireSegs(i);
        for (const p of i.points) notePt(p);
      } else if (i.kind === "junction" || i.kind === "netlabel") {
        notePt([i.x, i.y]);
      } else if (S()?.hotspots) {
        for (const p of S().hotspots(i)) notePt(p);
      }
    }
    if (!anchorPts.length) return [];
    const touchesSegs = p => {
      if (anchorKeys.has(a.pointKey(p))) return true;
      const s = slack(p[0], p[1]);
      const cands = segIndex ? segIndex.query([p[0] - s, p[1] - s, p[0] + s, p[1] + s]) : segs;
      for (const seg of cands) if (pointOnSegment(p, seg.a, seg.b)) return true;
      return false;
    };
    const attached = [];
    const attachedSet = new Set();
    const attachedWires = [];
    const tagKinds = new Set(["junction", "netlabel", "power", "port", "offsheet", "noerc"]);
    for (const item of doc.items) {
      if (baseSet.has(item.id) || isFrame(item)) continue;
      if (item.kind === "wire" && item.points?.length >= 2) {
        if (touchesSegs(item.points[0]) && touchesSegs(item.points.at(-1))) {
          attached.push(item.id);
          attachedSet.add(item.id);
          attachedWires.push(item);
        }
      }
    }
    for (const w of attachedWires) addWireSegs(w);
    for (const item of doc.items) {
      if (baseSet.has(item.id) || attachedSet.has(item.id) || isFrame(item)) continue;
      if (tagKinds.has(item.kind) && touchesSegs([item.x, item.y])) {
        attached.push(item.id);
        attachedSet.add(item.id);
      }
    }
    return attached;
  }

  function collectSelection(doc, defs, seedIds, {includeAttached = false} = {}) {
    if (!doc || doc.kind !== "schematic") return {items: [], sourceFrame: null, attachedIds: [], bounds: null};
    const seeds = new Set(seedIds || []);
    const picked = new Set();
    let sourceFrame = null;
    for (const item of doc.items) {
      if (!seeds.has(item.id)) continue;
      if (isFrame(item)) {
        if (!sourceFrame) sourceFrame = item;
        if (S()?.frameContents) {
          for (const member of S().frameContents(doc, item, defs)) picked.add(member.id);
        }
      } else {
        picked.add(item.id);
      }
    }
    // Include imageMarkups paired with any selected image
    const imageIds = new Set(doc.items.filter(i => picked.has(i.id) && i.kind === "image").map(i => i.id));
    if (imageIds.size) {
      for (const item of doc.items) {
        if (item.kind === "imageMarkup" && imageIds.has(item.imageId)) picked.add(item.id);
      }
    }
    const baseItems = doc.items.filter(i => picked.has(i.id));
    const attachedIds = findAttachedIds(doc, defs, baseItems);
    if (includeAttached) for (const id of attachedIds) picked.add(id);
    const items = doc.items.filter(i => picked.has(i.id));
    const boxes = items.map(i => itemBox(doc, defs, i)).filter(Boolean);
    if (!boxes.length && sourceFrame) boxes.push(itemBox(doc, defs, sourceFrame));
    const bounds = unionBox(boxes);
    return {items, sourceFrame, attachedIds, bounds};
  }

  const NET_LABEL_KINDS = new Set(["netlabel", "port", "offsheet"]);
  function netSourceType(i) {
    if (G.WaffleHierarchy?.sourceType) return G.WaffleHierarchy.sourceType(i);
    if (i.kind === "power") return "power";
    if (i.kind === "port") return "port";
    if (i.kind === "offsheet") return "offsheet";
    if (i.kind === "netlabel") return i.schPaint?.offSheet ? "offsheet" : i.schPaint?.type === "power" ? "power" : i.schPaint?.type === "port" ? "port" : "label";
    return null;
  }
  function analyzeSelection(_doc, _defs, items) {
    const parts = [];
    const netMap = new Map();
    const powerSet = new Set();
    for (const i of items) {
      if (i.kind === "part") { parts.push(i); continue; }
      const st = netSourceType(i);
      if (st === "power" && i.text) {
        powerSet.add(i.text.trim());
      } else if (st && i.text) {
        const name = i.text.trim();
        if (!name) continue;
        const entry = netMap.get(name) || {name, kind: st, count: 0};
        entry.count++;
        netMap.set(name, entry);
      } else if (i.kind === "wire" && i.net) {
        const name = i.net.trim();
        if (!name) continue;
        const entry = netMap.get(name) || {name, kind: "wire", count: 0};
        entry.count++;
        netMap.set(name, entry);
      }
    }
    const collator = new Intl.Collator("en", {numeric: true});
    const nets = [...netMap.values()].sort((a, b) => collator.compare(a.name, b.name));
    const powerNets = [...powerSet].sort(collator.compare);
    return {parts, nets, powerNets};
  }

  // ------------------------------------------------------------------ naming & layout
  function cleanPrefix(raw) {
    const cleaned = String(raw || "").trim().replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    return cleaned || "CH";
  }

  function formatLabel(prefix, ordinal) {
    return cleanPrefix(prefix) + ordinal;
  }

  function stripChannelSuffix(name, prefix) {
    const p = cleanPrefix(prefix).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("_" + p + "\\d+$", "i");
    return re.test(name) ? name.replace(re, "") : name;
  }

  function defaultGap(doc) {
    const g = doc?.grid || 2.54;
    return snapUpGrid(Math.max(g * 4, 10.16), g);
  }

  function nextFreeRef(base, used) {
    let ref = base;
    for (let n = 2; used.has(ref.toUpperCase()); n++) ref = base + "_" + n;
    used.add(ref.toUpperCase());
    return ref;
  }

  // A designator's prefix, number (null for "?") and trailing gate/sheet suffix: "U12B" -> U, 12, B; "R1_A" -> R, 1, _A.
  function refParts(ref, prefixFallback) {
    const m = /^([^\d?]*?)(\d+|\?)(.*)$/.exec(String(ref || ""));
    return m ? {pre: m[1] || prefixFallback, num: m[2] === "?" ? null : m[2], gate: m[3]}
      : {pre: String(ref || "").replace(/[^A-Za-z_]+/g, "") || prefixFallback, num: null, gate: ""};
  }

  function sequentialRef(srcRef, used, prefixFallback = "U") {
    const {pre, num, gate} = refParts(srcRef, prefixFallback);
    let n = num ? +num : 1;
    while (used.has((pre + n + gate).toUpperCase())) n++;
    const ref = pre + n + gate;
    used.add(ref.toUpperCase());
    return ref;
  }

  function peekSequentialRef(srcRef, used, skipUpper = "", prefixFallback = "U") {
    const {pre, num, gate} = refParts(srcRef, prefixFallback);
    let n = num ? +num : 1;
    for (;;) {
      const ref = pre + n + gate, up = ref.toUpperCase();
      if (!used.has(up) || (skipUpper && up === skipUpper)) return ref;
      n++;
    }
  }

  function collectUsedRefCounts(project, doc) {
    const counts = new Map();
    for (const d of project ? A().everyDocument(project) : [doc]) {
      if (d?.kind !== "schematic") continue;
      for (const item of d.items || []) {
        if (item.kind === "part" && item.ref) {
          const k = item.ref.toUpperCase();
          counts.set(k, (counts.get(k) || 0) + 1);
        }
      }
    }
    return counts;
  }

  function refCounter(project, doc) {
    let counts = null;
    return {
      get: () => counts ||= collectUsedRefCounts(project, doc),
      rename(oldRef, newRef) {
        if (!counts) return;
        const oldUp = oldRef ? String(oldRef).toUpperCase() : "";
        const newUp = newRef ? String(newRef).toUpperCase() : "";
        if (oldUp === newUp) return;
        if (oldUp) {
          const n = (counts.get(oldUp) || 0) - 1;
          if (n > 0) counts.set(oldUp, n); else counts.delete(oldUp);
        }
        if (newUp) counts.set(newUp, (counts.get(newUp) || 0) + 1);
      }
    };
  }

  function docIndex(doc) {
    const byId = new Map((doc.items || []).map(i => [i.id, i]));
    return [byId, new Set(byId.keys())];
  }

  function baseIndexParts(srcRef, prefixFallback = "U", stripOrdinal = null) {
    const {pre, num, gate} = refParts(srcRef, prefixFallback);
    let rawNum = num ?? "01";
    if (stripOrdinal != null) {
      const ordStr = String(stripOrdinal);
      if (rawNum.length >= ordStr.length + 2 && rawNum.startsWith(ordStr)) rawNum = rawNum.slice(ordStr.length);
    }
    return {pre, num: rawNum.padStart(2, "0"), gate};
  }

  function indexedRef(srcRef, ordinal, used, prefixFallback = "U", stripOrdinal = null) {
    const {pre, num, gate} = baseIndexParts(srcRef, prefixFallback, stripOrdinal);
    return nextFreeRef(pre + ordinal + num + gate, used);
  }

  function channelNetName(name, label, ordinal, prefix, netMode, sharedSet) {
    if (!name || netMode === "shared" || sharedSet.has(name)) return name;
    const base = stripChannelSuffix(name, prefix);
    if (netMode === "indexed") return /\d$/.test(base) ? base + "_" + ordinal : base + ordinal;
    return base + "_" + label;
  }

  // The net name an item carries onto its net: a label, port or sheet entry's text, or a wire's named net.
  function netNameOf(i) {
    if (i.kind === "wire") return i.net?.trim() || "";
    return netSourceType(i) && typeof i.text === "string" ? i.text.trim() : "";
  }

  // Generated per-channel net names ([name, channel label]) that a net outside the channels
  // already uses: the channel would join that net. Names on every schematic sheet count.
  function netConflicts(project, doc, generated, skipIds) {
    if (!generated.length) return [];
    const taken = new Set();
    for (const d of project?.documents || [doc]) {
      if (d?.kind !== "schematic") continue;
      for (const i of d.items || []) if (!skipIds.has(i.id)) { const n = netNameOf(i); if (n) taken.add(n); }
    }
    const seen = new Set();
    return generated.filter(([name]) => taken.has(name) && !seen.has(name) && seen.add(name)).map(([name, channel]) => ({name, channel}));
  }

  function collectUsedRefs(project, doc, excludeIds = null) {
    const used = new Set();
    for (const d of project ? A().everyDocument(project) : [doc]) {
      if (d?.kind !== "schematic") continue;
      for (const item of d.items || []) {
        if (item.kind === "part" && item.ref && !(d === doc && excludeIds?.has(item.id))) {
          used.add(item.ref.toUpperCase());
        }
      }
    }
    return used;
  }

  function allocateChannelRef(srcRef, def, label, ordinal, prefix, designatorMode, usedRefs, isMaster, masterOrdinal = null) {
    const preFallback = def?.prefix || "U";
    const cleanRef = stripChannelSuffix(srcRef || preFallback + "?", prefix);
    if (designatorMode === "sequence") {
      if (isMaster && srcRef && !/\?$/.test(srcRef) && !usedRefs.has(srcRef.toUpperCase())) {
        usedRefs.add(srcRef.toUpperCase());
        return srcRef;
      }
      return sequentialRef(cleanRef, usedRefs, preFallback);
    }
    if (designatorMode === "index") return indexedRef(cleanRef, ordinal, usedRefs, preFallback, isMaster ? null : masterOrdinal);
    return nextFreeRef(cleanRef + "_" + label, usedRefs);
  }

  // Multi-unit package key within a channel: gates of the same package (same def and ref) share one ref & link.
  function multiUnitKey(src, defs) {
    if (src?.kind !== "part" || !src.ref) return null;
    const def = defs?.get?.(src.def);
    return (A().unitCount?.(def) || 1) > 1 ? src.def + "\0" + String(src.ref).trim().toUpperCase() : null;
  }

  function cloneMemberItem(src, newId, cfg) {
    const a = A();
    const target = a.clone(src);
    P().newInstance(target, newId);
    if (target.groupId != null) delete target.groupId;
    if (target.kind === "imageMarkup" && cfg.clonedImageIds?.has(src.imageId)) {
      target.imageId = cfg.clonedImageIds.get(src.imageId);
    }
    a.moveItem(target, cfg.dx, cfg.dy);
    if (src.kind === "part") {
      const def = cfg.defs?.get?.(src.def);
      const pk = multiUnitKey(src, cfg.defs);
      if (pk && cfg.pkgRefs?.has(pk)) {
        target.ref = cfg.pkgRefs.get(pk);
        if (cfg.pkgLinks?.has(pk)) target.link = cfg.pkgLinks.get(pk);
      } else {
        target.ref = allocateChannelRef(src.ref, def, cfg.label, cfg.ordinal, cfg.prefix, cfg.designatorMode, cfg.usedRefs, false, cfg.masterOrdinal);
        if (pk) { cfg.pkgRefs?.set(pk, target.ref); if (target.link) cfg.pkgLinks?.set(pk, target.link); }
      }
      target.sourceLink = src.sourceLink || src.link || src.id;
      target.channel = cfg.channelId;
      target.channelGroup = cfg.groupId;
    } else if (NET_LABEL_KINDS.has(src.kind) && netSourceType(src) !== "power" && src.text) {
      const nextText = channelNetName(src.text.trim(), cfg.label, cfg.ordinal, cfg.prefix, cfg.netMode, cfg.sharedSet);
      target.text = nextText;
      if (target.autoName) {
        if (nextText === src.text && cfg.partIdMap?.has(target.autoName.part)) {
          target.autoName = {...target.autoName, part: cfg.partIdMap.get(target.autoName.part)};
        } else {
          delete target.autoName;
        }
      }
    } else if (src.kind === "wire" && src.net) {
      target.net = channelNetName(src.net.trim(), cfg.label, cfg.ordinal, cfg.prefix, cfg.netMode, cfg.sharedSet);
    }
    return target;
  }

  // Copies of Master items for an existing channel, by Master item id. Parts and images get their
  // ids first so a copied image markup or auto-named label points at the channel's own copy.
  function cloneIntoChannel(srcItems, group, ch, defs, usedRefs) {
    const partIdMap = new Map(), clonedImageIds = new Map(), pkgRefs = new Map(), pkgLinks = new Map(), out = new Map();
    for (const src of srcItems) {
      if (src.kind === "part") partIdMap.set(src.id, A().id());
      if (src.kind === "image") clonedImageIds.set(src.id, A().id());
    }
    for (const src of srcItems) {
      out.set(src.id, cloneMemberItem(src, partIdMap.get(src.id) || clonedImageIds.get(src.id) || A().id(), {
        dx: ch.dx, dy: ch.dy, label: ch.label, ordinal: ch.ordinal, prefix: group.prefix,
        designatorMode: group.designatorMode, netMode: group.netMode, sharedSet: new Set(group.sharedNets || []),
        defs, usedRefs, partIdMap, clonedImageIds, pkgRefs, pkgLinks, channelId: ch.id, groupId: group.id, masterOrdinal: group.startIndex ?? 1
      }));
    }
    return out;
  }

  function buildPlan(project, doc, defs, seedIds, opts = {}) {
    if (!doc || doc.kind !== "schematic") throw Error("Open a schematic sheet to repeat channels.");
    const a = A();
    const grid = doc.grid || 2.54;
    const includeAttached = !!opts.includeAttached;
    const {items, sourceFrame, attachedIds, bounds} = collectSelection(doc, defs, seedIds, {includeAttached});
    if (!items.length || !bounds) throw Error("Select components, wires, or a region on the schematic first.");
    const owners = doc.channelGroups?.length ? ownerMap(doc) : null;
    if ((sourceFrame && owners?.has(sourceFrame.id)) || items.some(i => owners?.has(i.id) || (i.channel && i.channelGroup))) {
      throw Error("Selection already belongs to an existing channel group. Click its channel pill to adjust count or unlink it.");
    }

    const count = Math.max(2, Math.min(MAX_CHANNELS, Math.round(Number(opts.count) || 4)));
    const prefix = cleanPrefix(opts.prefix ?? "CH");
    const startIndex = Number.isInteger(opts.startIndex) ? opts.startIndex : 1;
    const layout = ["row", "col", "grid"].includes(opts.layout) ? opts.layout : "row";
    const columns = layout === "grid" ? Math.max(1, Math.min(count, Math.round(Number(opts.columns) || Math.ceil(Math.sqrt(count))))) : count;
    const gap = Number.isFinite(Number(opts.gap)) && Number(opts.gap) >= 0 ? Number(opts.gap) : defaultGap(doc);
    const designatorMode = ["suffix", "index", "sequence"].includes(opts.designatorMode) ? opts.designatorMode : "suffix";
    const netMode = ["per-channel", "indexed", "shared"].includes(opts.netMode) ? opts.netMode : "per-channel";
    const wrapFrames = opts.wrapFrames !== false;
    const sharedSet = new Set(opts.sharedNets || []);

    const analysis = analyzeSelection(doc, defs, items);

    // Frame geometry around Channel 1; if sourceFrame is smaller than combined selection, expand to fit
    const padX = snapGrid(grid, grid);
    const padTop = snapGrid(grid * 2, grid);
    const padBottom = snapGrid(grid, grid);
    const frame0 = sourceFrame
      ? {
          x: Math.min(sourceFrame.x, bounds[0] - padX),
          y: Math.min(sourceFrame.y, bounds[1] - padTop),
          w: Math.max(sourceFrame.x + sourceFrame.w, bounds[2] + padX) - Math.min(sourceFrame.x, bounds[0] - padX),
          h: Math.max(sourceFrame.y + sourceFrame.h, bounds[3] + padBottom) - Math.min(sourceFrame.y, bounds[1] - padTop)
        }
      : {
          x: bounds[0] - (wrapFrames ? padX : 0),
          y: bounds[1] - (wrapFrames ? padTop : 0),
          w: Math.max(grid * 2, (bounds[2] - bounds[0]) + (wrapFrames ? 2 * padX : 0)),
          h: Math.max(grid * 2, (bounds[3] - bounds[1]) + (wrapFrames ? padTop + padBottom : 0))
        };

    const stepX = snapUpGrid(frame0.w + gap, grid);
    const stepY = snapUpGrid(frame0.h + gap, grid);

    // Existing designators across schematic sheets (excluding source parts that may be renamed;
    // PCB footprints mirror schematic designators so they must not block Channel 1 refs).
    const sourcePartIds = new Set(items.filter(i => i.kind === "part").map(i => i.id));
    const usedRefs = collectUsedRefs(project, doc, sourcePartIds);

    const channelGroupId = a.id();
    const channels = [];
    const sourceUpdates = [];
    const additions = [];
    const clonedImageIds = new Map();
    const channelItemGroups = [];
    const generatedNets = [];

    for (let k = 0; k < count; k++) {
      const ordinal = startIndex + k;
      const label = formatLabel(prefix, ordinal);
      const channelId = channelIdFor(channelGroupId, ordinal);
      const col = layout === "col" ? 0 : layout === "grid" ? k % columns : k;
      const row = layout === "col" ? k : layout === "grid" ? Math.floor(k / columns) : 0;
      const dx = snapGrid(col * stepX, grid);
      const dy = snapGrid(row * stepY, grid);
      const frameRect = {x: frame0.x + dx, y: frame0.y + dy, w: frame0.w, h: frame0.h};

      const chItems = [];
      const partIdMap = new Map();
      const pkgRefs = new Map();
      const pkgLinks = new Map();
      const memberPairs = [];
      if (k > 0) {
        clonedImageIds.clear();
        for (const src of items) {
          const id = a.id();
          if (src.kind === "part") partIdMap.set(src.id, id);
          if (src.kind === "image") clonedImageIds.set(src.id, id);
        }
      }

      for (const src of items) {
        if (k === 0) {
          const patch = {};
          if (src.kind === "part") {
            const pk = multiUnitKey(src, defs);
            const nextRef = pk && pkgRefs.has(pk) ? pkgRefs.get(pk)
              : allocateChannelRef(src.ref, defs?.get?.(src.def), label, ordinal, prefix, designatorMode, usedRefs, true);
            if (pk && !pkgRefs.has(pk)) pkgRefs.set(pk, nextRef);
            const srcLink = src.sourceLink || src.link || src.id;
            if (nextRef !== src.ref) patch.ref = nextRef;
            if (src.sourceLink !== srcLink) patch.sourceLink = srcLink;
            if (src.channel !== channelId) patch.channel = channelId;
            if (src.channelGroup !== channelGroupId) patch.channelGroup = channelGroupId;
          } else if (NET_LABEL_KINDS.has(src.kind) && netSourceType(src) !== "power" && src.text) {
            const nextText = channelNetName(src.text.trim(), label, ordinal, prefix, netMode, sharedSet);
            if (nextText !== src.text) patch.text = nextText;
            if (nextText !== src.text && src.autoName) patch.deleteAutoName = true;
          } else if (src.kind === "wire" && src.net) {
            const nextNet = channelNetName(src.net.trim(), label, ordinal, prefix, netMode, sharedSet);
            if (nextNet !== src.net) patch.net = nextNet;
          }
          if (Object.keys(patch).length) sourceUpdates.push({item: src, patch});
          if (patch.text || patch.net) generatedNets.push([patch.text || patch.net, label]);
          memberPairs.push([src.id, src.id]);
        } else {
          const id = partIdMap.get(src.id) || clonedImageIds.get(src.id) || a.id();
          const target = cloneMemberItem(src, id, {
            dx, dy, label, ordinal, prefix, designatorMode, netMode, sharedSet,
            defs, usedRefs, partIdMap, clonedImageIds, pkgRefs, pkgLinks, channelId, groupId: channelGroupId
          });
          chItems.push(target);
          memberPairs.push([src.id, target.id]);
          const net = netNameOf(target);
          if (net && net !== netNameOf(src)) generatedNets.push([net, label]);
        }
      }

      let frameItem = null;
      let frameId = null;
      if (wrapFrames) {
        if (k === 0 && sourceFrame) {
          frameId = sourceFrame.id;
          if (sourceFrame.text !== label) sourceUpdates.push({item: sourceFrame, patch: {text: label}});
        } else {
          frameItem = {
            id: a.id(),
            kind: "textframe",
            role: "frame",
            x: frameRect.x,
            y: frameRect.y,
            w: frameRect.w,
            h: frameRect.h,
            text: label
          };
          frameId = frameItem.id;
          additions.push(frameItem);
        }
      }

      if (k > 0) {
        additions.push(...chItems);
        channelItemGroups.push({
          index: k,
          ordinal,
          label,
          dx,
          dy,
          frameRect,
          frameItem,
          items: frameItem ? [frameItem, ...chItems] : chItems
        });
      }

      channels.push({
        id: channelId,
        index: k,
        ordinal,
        label,
        role: k === 0 ? "master" : "linked",
        dx,
        dy,
        frameId,
        frameRect,
        center: [frameRect.x + frameRect.w / 2, frameRect.y + frameRect.h / 2],
        items: k === 0 ? items : chItems,
        memberPairs
      });
    }

    const allBounds = unionBox(channels.map(c => [c.frameRect.x, c.frameRect.y, c.frameRect.x + c.frameRect.w, c.frameRect.y + c.frameRect.h]));
    return {
      groupId: channelGroupId,
      docId: doc.id,
      count,
      prefix,
      startIndex,
      layout,
      columns,
      gap,
      designatorMode,
      netMode,
      sharedNets: [...sharedSet],
      wrapFrames,
      includeAttached,
      sourceFrame,
      sourceBounds: bounds,
      frame0,
      attachedIds,
      analysis,
      netConflicts: netConflicts(project, doc, generatedNets, new Set(items.map(i => i.id))),
      channels,
      sourceUpdates,
      additions,
      channelItemGroups,
      bounds: allBounds
    };
  }

  function applyPlan(_project, doc, plan, {defs} = {}) {
    if (!doc || !plan) return {addedIds: [], allIds: [], wired: []};
    for (const {item, patch} of plan.sourceUpdates) {
      if ("ref" in patch) item.ref = patch.ref;
      if ("sourceLink" in patch) item.sourceLink = patch.sourceLink;
      if ("channel" in patch) item.channel = patch.channel;
      if ("channelGroup" in patch) item.channelGroup = patch.channelGroup;
      if ("text" in patch) item.text = patch.text;
      if ("net" in patch) item.net = patch.net;
      if (patch.deleteAutoName) delete item.autoName;
    }
    const addedIds = [];
    for (const item of plan.additions) {
      doc.items.push(item);
      addedIds.push(item.id);
    }
    const group = {
      id: plan.groupId,
      prefix: plan.prefix,
      startIndex: plan.startIndex,
      layout: plan.layout,
      columns: plan.columns,
      gap: plan.gap,
      designatorMode: plan.designatorMode,
      netMode: plan.netMode,
      sharedNets: [...(plan.sharedNets || [])],
      wrapFrames: plan.wrapFrames,
      includeAttached: plan.includeAttached,
      channels: plan.channels.map(ch => ({
        id: ch.id,
        ordinal: ch.ordinal,
        label: ch.label,
        role: ch.role,
        dx: ch.dx,
        dy: ch.dy,
        ...(ch.frameId ? {frameId: ch.frameId} : {}),
        members: Object.fromEntries(ch.memberPairs)
      }))
    };
    doc.channelGroups = [...(doc.channelGroups || []), group];
    const wired = defs ? finishWires(doc, defs, [], plan.additions) : [];
    captureGroupBaseline(doc, group);
    const sourceIds = plan.channels[0]?.items.map(i => i.id) || [];
    return {addedIds, allIds: [...sourceIds, ...addedIds], group, wired};
  }

  // ------------------------------------------------------------------ first-class channel groups, live sync & overrides
  const ROLES = new Set(["master", "linked", "unlinked"]);
  const groupBaselines = new Map(); // groupId -> { masterFrame, masterItems: Map, channelItems: Map<chId, Map> }
  const groupsBefore = new WeakMap(); // doc -> its channelGroups as JSON when captureBaselines() ran
  const groupsText = doc => JSON.stringify(doc.channelGroups ?? null);

  // A channel's id: its group's id and ordinal, as WaffleHierarchy names a sheet symbol's channel
  // instances, so a channel removed and added again is the same channel to the board.
  function channelIdFor(groupId, ordinal) { return groupId + "#" + ordinal; }

  // Rules a strict open adds to the shape Waffle.validate checks for every file: unique ids, the
  // channel limit and known roles. A lenient (newer or read-only) file is held only to the shape.
  function validateGroups(groups, invalid = () => { throw Error("Invalid schematic channel group."); }) {
    const gIds = new Set(), cIds = new Set();
    for (const g of groups) {
      if (gIds.has(g.id) || !g.channels.length || g.channels.length > MAX_CHANNELS) invalid();
      gIds.add(g.id);
      if (g.collapsed != null && typeof g.collapsed !== "boolean") invalid();
      for (const ch of g.channels) {
        if (cIds.has(ch.id) || !ROLES.has(ch.role)) invalid();
        cIds.add(ch.id);
      }
    }
    return groups;
  }

  const channelGroupsOf = doc => Array.isArray(doc?.channelGroups) ? doc.channelGroups : [];
  // Channel edits that move, reset or drop sheet items finish the wires as every other schematic edit
  // does (WaffleWireEdit.finish, #364): a junction left on a bare crossing goes and a wire end on a wire
  // gets its junction. No wire is cut. `before` is wiresBefore() taken ahead of the change.
  const wiresBefore = (doc, defs, items) => G.WaffleWireEdit?.wireSnapshot(doc, defs, items) || [];
  function finishWires(doc, defs, before, items) {
    const WE = G.WaffleWireEdit;
    if (!WE || !before.length && !items.length) return [];
    const kept = new Set(doc.items);
    return WE.finish(doc, defs, items.filter(i => kept.has(i)), {beforePolys: before});
  }

  function ownerMap(doc) {
    const map = new Map();
    for (const group of channelGroupsOf(doc)) {
      for (const ch of group.channels) {
        if (ch.frameId && !map.has(ch.frameId)) map.set(ch.frameId, {group, channel: ch, masterId: null, isFrame: true});
        for (const [mId, cId] of Object.entries(ch.members || {})) {
          if (!map.has(cId)) map.set(cId, {group, channel: ch, masterId: mId, isFrame: false});
        }
      }
    }
    return map;
  }

  function findOwner(doc, itemId) {
    if (!doc || !itemId) return null;
    for (const group of channelGroupsOf(doc)) {
      for (const ch of group.channels) {
        if (ch.frameId === itemId) return {group, channel: ch, masterId: null, isFrame: true};
        for (const [mId, cId] of Object.entries(ch.members || {})) {
          if (cId === itemId) return {group, channel: ch, masterId: mId, isFrame: false};
        }
      }
    }
    return null;
  }

  function allInlineChannels(project) {
    const out = [];
    for (const doc of project?.documents || []) {
      if (doc.kind !== "schematic") continue;
      for (const group of channelGroupsOf(doc)) {
        for (const ch of group.channels) {
          out.push({group, channel: ch, doc});
        }
      }
    }
    return out;
  }

  function resolveChannelForPart(project, part) {
    if (!part?.channel) return null;
    for (const doc of project?.documents || []) {
      if (doc.kind !== "schematic") continue;
      for (const group of channelGroupsOf(doc)) {
        if (part.channelGroup && group.id !== part.channelGroup) continue;
        const ch = group.channels.find(c => c.id === part.channel);
        if (ch) return {group, channel: ch, doc};
      }
    }
    return null;
  }

  const sameVal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const cloneVal = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));

  function syncFieldsOf(item) {
    if (!item) return [];
    if (item.kind === "part") {
      return ["def", "value", "parameters", "paramShow", "angle", "pos", "ref",
        "mirror", "dnp", "excludeFromBOM", "refAt", "valueAt", "showRef", "showValue", "unit", "part"];
    }
    if (item.kind === "wire" || item.kind === "bus" || item.kind === "graphic") {
      const f = [];
      if (Array.isArray(item.points)) f.push("points");
      else f.push("pos", "w", "h", "r", "angle", "start", "end");
      f.push("width", "style", "fill", "filled", "closed");
      if (item.kind === "wire") f.push("net");
      return f;
    }
    if (NET_LABEL_KINDS.has(item.kind) || item.kind === "power" || item.kind === "label") {
      return ["pos", "text", "angle", "direction", "style", "io", "showName", "size", "mirror"];
    }
    return ["pos", "angle", "size", "w", "h", "text"];
  }

  function readField(item, field) {
    if (!item) return undefined;
    if (field === "pos") return [item.x ?? 0, item.y ?? 0];
    return cloneVal(item[field]);
  }

  function snapshotItem(item) {
    if (!item) return null;
    const out = {kind: item.kind};
    for (const f of syncFieldsOf(item)) out[f] = readField(item, f);
    return out;
  }

  // Single owner of channel-group designator naming (shared by deriveExpected and WaffleAnnotate).
  function stripTrailing(str, suffix) {
    if (!suffix) return {core: str, tail: ""};
    return str.toUpperCase().endsWith(suffix.toUpperCase())
      ? {core: str.slice(0, str.length - suffix.length), tail: suffix}
      : {core: str, tail: ""};
  }

  function deriveChannelRef(group, ch, masterRef, def, curRef, sheetSuffix = "") {
    const preFallback = def?.prefix || "U";
    const masterOrd = group.startIndex ?? 1;
    if (group.designatorMode === "suffix") {
      const base = stripChannelSuffix(masterRef || "", group.prefix);
      return base ? base + "_" + ch.label : curRef;
    }
    if (group.designatorMode === "index") {
      const cleanRef = stripChannelSuffix(masterRef || preFallback + "?", group.prefix);
      const {core, tail} = stripTrailing(cleanRef, sheetSuffix);
      const {pre, num, gate} = baseIndexParts(core, preFallback, masterOrd);
      return /\?/.test(String(masterRef || "")) ? pre + "?" : pre + ch.ordinal + num + gate + tail;
    }
    return null;
  }

  function masterChannelRef(group, master, baseRef, def, sheetSuffix = "") {
    const preFallback = def?.prefix || "U";
    if (group.designatorMode === "suffix") {
      const base = stripChannelSuffix(baseRef || "", group.prefix);
      return base ? base + "_" + master.label : baseRef;
    }
    if (group.designatorMode === "index") {
      const cleanRef = stripChannelSuffix(baseRef || preFallback + "?", group.prefix);
      const {core, tail} = stripTrailing(cleanRef, sheetSuffix);
      const {pre, num, gate} = baseIndexParts(core, preFallback, null);
      return /\?/.test(String(baseRef || "")) ? pre + "?" : pre + master.ordinal + num + gate + tail;
    }
    return baseRef;
  }

  function annotateInfo(doc, item) {
    if (!doc || !item || item.kind !== "part") return null;
    const own = findOwner(doc, item.id);
    if (!own || own.isFrame || !own.masterId || own.channel.role === "unlinked") return null;
    const master = own.group.channels.find(c => c.role === "master");
    if (!master) return null;
    return {
      group: own.group,
      channel: own.channel,
      master,
      role: own.channel.role,
      masterId: own.masterId,
      masterPartId: master.members?.[own.masterId] || null,
      mode: own.group.designatorMode || "suffix",
      overridden: own.channel.role === "linked" && !!own.channel.overrides?.[own.masterId]?.includes("ref")
    };
  }

  function deriveExpected(project, doc, defs, group, ch, masterItem, field, curChItem, usedRefs, ctx = null) {
    if (!masterItem) return undefined;
    const sharedSet = ctx?.sharedSet || new Set(group.sharedNets || []);
    if (field === "pos") return [(masterItem.x ?? 0) + ch.dx, (masterItem.y ?? 0) + ch.dy];
    if (field === "points") return (masterItem.points || []).map(p => [p[0] + ch.dx, p[1] + ch.dy]);
    if (field === "text") {
      if (NET_LABEL_KINDS.has(masterItem.kind) && netSourceType(masterItem) !== "power" && masterItem.text) {
        return channelNetName(masterItem.text.trim(), ch.label, ch.ordinal, group.prefix, group.netMode, sharedSet);
      }
      return masterItem.text;
    }
    if (field === "net") {
      return masterItem.net ? channelNetName(masterItem.net.trim(), ch.label, ch.ordinal, group.prefix, group.netMode, sharedSet) : masterItem.net;
    }
    if (field === "ref") {
      const def = defs?.get?.(masterItem.def);
      const preFallback = def?.prefix || "U";
      let candidate = deriveChannelRef(group, ch, masterItem.ref, def, curChItem?.ref);
      if (candidate == null) {
        // sequence mode: preserve channel ref unless Master prefix changed (e.g. R -> C)
        const mCurPre = /^([A-Za-z_]*)/.exec(String(curChItem?.ref || ""))?.[1] || "";
        const mNewPre = /^([A-Za-z_]*)/.exec(String(masterItem.ref || ""))?.[1] || "";
        if (!curChItem || (mCurPre && mNewPre && mCurPre.toUpperCase() !== mNewPre.toUpperCase())) {
          if (usedRefs) {
            candidate = peekSequentialRef(masterItem.ref, usedRefs, "", preFallback);
          } else if (ctx?.getRefCounts) {
            const counts = ctx.getRefCounts();
            const curUp = curChItem?.ref ? String(curChItem.ref).toUpperCase() : "";
            const skipUp = curUp && (counts.get(curUp) || 0) <= 1 ? curUp : "";
            candidate = peekSequentialRef(masterItem.ref, counts, skipUp, preFallback);
          } else {
            const tempUsed = collectUsedRefs(project, doc, curChItem ? new Set([curChItem.id]) : null);
            candidate = sequentialRef(masterItem.ref, tempUsed, preFallback);
          }
        } else {
          return curChItem.ref;
        }
      }
      if (candidate && curChItem && usedRefs && candidate.toUpperCase() !== String(curChItem.ref || "").toUpperCase()) {
        if (usedRefs.has(candidate.toUpperCase())) return curChItem.ref;
        usedRefs.delete(String(curChItem.ref || "").toUpperCase());
        usedRefs.add(candidate.toUpperCase());
      }
      return candidate ?? curChItem?.ref ?? masterItem.ref;
    }
    return cloneVal(masterItem[field]);
  }

  function writeField(item, field, value) {
    if (!item) return;
    if (field === "pos") {
      if (Array.isArray(value)) { item.x = value[0]; item.y = value[1]; }
      return;
    }
    if (field === "text" && item.kind === "netlabel" && item.text !== value && item.autoName) {
      delete item.autoName;
    }
    if (value === undefined) delete item[field];
    else item[field] = cloneVal(value);
  }

  // Drops member and frame references to items the sheet no longer has (a foreign or hand-edited
  // file, a delete that did not settle). The items a channel still has are kept; a linked
  // channel's member whose Master counterpart is gone stays on the sheet as a plain item.
  function pruneGroup(group, itemById) {
    const master = group.channels.find(c => c.role === "master");
    for (const ch of group.channels) {
      if (ch.frameId && !itemById.has(ch.frameId)) delete ch.frameId;
      for (const [mId, cId] of Object.entries(ch.members || {})) {
        if (!itemById.has(cId) || (ch.role === "linked" && !master?.members?.[mId])) {
          delete ch.members[mId];
          if (ch.overrides) delete ch.overrides[mId];
        }
      }
    }
  }

  // Inside an edit, which declares the group: what it no longer has goes, and the rest is the new baseline.
  function captureGroupBaseline(doc, group, itemById = null, itemIds = null) {
    if (!doc || !group) return null;
    const byId = itemById || new Map((doc.items || []).map(i => [i.id, i]));
    pruneGroup(group, byId);
    return readBaseline(doc, group, byId, itemIds);
  }

  // The group and its items as they are. Writes nothing to the sheet.
  function readBaseline(doc, group, itemById = null, itemIds = null) {
    const byId = itemById || new Map((doc.items || []).map(i => [i.id, i]));
    const master = group.channels.find(c => c.role === "master");
    if (!master) return null;
    const mf = master.frameId ? byId.get(master.frameId) : null;
    const masterFrame = mf ? {x: mf.x, y: mf.y, w: mf.w, h: mf.h} : null;
    const masterItems = new Map();
    for (const [mId, cId] of Object.entries(master.members || {})) {
      const snap = snapshotItem(byId.get(cId));
      if (snap) masterItems.set(mId, snap);
    }
    const channelFrames = new Map();
    const channelItems = new Map();
    for (const ch of group.channels) {
      if (ch.role === "master") continue;
      const cf = ch.frameId ? byId.get(ch.frameId) : null;
      if (cf) channelFrames.set(ch.id, {x: cf.x, y: cf.y, w: cf.w, h: cf.h});
      if (ch.role !== "linked") continue;
      const m = new Map();
      for (const [mId, cId] of Object.entries(ch.members || {})) {
        const snap = snapshotItem(byId.get(cId));
        if (snap) m.set(mId, snap);
      }
      channelItems.set(ch.id, m);
    }
    // itemIds: what the sheet held, so settle() tells items this edit added or deleted from the rest.
    const entry = {masterFrame, masterItems, channelFrames, channelItems, itemIds: itemIds || new Set(byId.keys())};
    groupBaselines.set(group.id, entry);
    return entry;
  }

  // Records every group's state before a change; settle() compares against it after. Writes nothing to
  // the sheet, so a gesture that may still be cancelled calls it ahead of its undo mark.
  function captureBaselines(doc) {
    if (!doc || doc.kind !== "schematic") return;
    groupsBefore.set(doc, groupsText(doc));
    const groups = channelGroupsOf(doc);
    if (!groups.length) return;
    const [itemById, itemIds] = docIndex(doc);
    for (const group of groups) readBaseline(doc, group, itemById, itemIds);
  }

  // The same at the start of an edit, which then works on groups without stale references: settle()
  // declares what goes here.
  function prepareSettle(doc) {
    if (!doc || doc.kind !== "schematic") return;
    groupsBefore.set(doc, groupsText(doc));
    const groups = channelGroupsOf(doc);
    if (!groups.length) return;
    claimOnce(doc);
    const [itemById, itemIds] = docIndex(doc);
    for (const group of groups) captureGroupBaseline(doc, group, itemById, itemIds);
  }

  // An item two groups claim stays with the first.
  function claimOnce(doc) {
    const claimed = new Set();
    for (const group of channelGroupsOf(doc)) {
      for (const ch of group.channels) {
        for (const [mId, cId] of Object.entries(ch.members || {})) {
          if (claimed.has(cId)) delete ch.members[mId]; else claimed.add(cId);
        }
        if (ch.frameId && claimed.has(ch.frameId)) delete ch.frameId; else if (ch.frameId) claimed.add(ch.frameId);
      }
    }
  }

  function itemOverrides(doc, itemId) {
    const own = findOwner(doc, itemId);
    if (!own || own.channel.role !== "linked" || !own.masterId) return [];
    return [...(own.channel.overrides?.[own.masterId] || [])];
  }

  function overrideSummary(doc) {
    const list = [];
    const itemById = new Map((doc?.items || []).map(i => [i.id, i]));
    for (const group of channelGroupsOf(doc)) {
      const master = group.channels.find(c => c.role === "master");
      if (!master) continue;
      for (const ch of group.channels) {
        if (ch.role !== "linked" || !ch.overrides) continue;
        for (const [mId, fields] of Object.entries(ch.overrides)) {
          const mItem = itemById.get(master.members?.[mId]);
          const cItem = itemById.get(ch.members?.[mId]);
          if (!mItem || !cItem) continue;
          for (const f of fields) {
            list.push({
              group,
              channel: ch,
              masterItem: mItem,
              item: cItem,
              field: f,
              masterValue: readField(mItem, f),
              value: readField(cItem, f)
            });
          }
        }
      }
    }
    return list;
  }

  // Brings the linked channels in line with what an edit did to the sheet, against the state
  // prepareSettle() or captureBaselines() recorded before it. Returns the items it changed;
  // `message`, when set, says which channels the edit unlinked.
  function settle(project, doc, defs) {
    const touched = [], notes = [], own = new Map(); // own: channel -> the fields this edit made its own
    if (!doc || doc.kind !== "schematic") return touched;
    const before = groupsBefore.get(doc) ?? groupsText(doc);
    groupsBefore.delete(doc);
    const wrote = () => globalThis.WaffleJournal?.wrote?.({doc, items: touched, ...(before !== groupsText(doc) && {fields: ["channelGroups"]})});
    if (!doc.channelGroups?.length) { wrote(); return touched; }
    claimOnce(doc);
    const touchedSet = new Set();
    const markTouched = item => { if (item && !touchedSet.has(item)) { touchedSet.add(item); touched.push(item); } };
    const wireBefore = [], moved = new Set();
    let itemById = new Map(doc.items.map(i => [i.id, i]));
    const ownedIds = new Set();
    for (const g of doc.channelGroups) {
      for (const ch of g.channels) {
        if (ch.frameId && itemById.has(ch.frameId)) ownedIds.add(ch.frameId);
        for (const id of Object.values(ch.members || {})) ownedIds.add(id);
      }
    }

    const emptyGroups = new Set();
    for (const group of doc.channelGroups) {
      const master = group.channels.find(c => c.role === "master");
      if (!master) continue;
      let base = groupBaselines.get(group.id);
      if (!base) base = captureGroupBaseline(doc, group, itemById);

      // Clean up dangling frameId references if user deleted a frame directly
      for (const ch of group.channels) {
        if (ch.frameId && !itemById.has(ch.frameId)) delete ch.frameId;
      }

      // 1. Sync frame resize & update dx/dy ONLY when members moved along with their frame (never Ctrl+drag frameOnly!)
      const curMF = master.frameId ? itemById.get(master.frameId) : null;
      const mfDx = curMF && base.masterFrame ? curMF.x - base.masterFrame.x : 0;
      const mfDy = curMF && base.masterFrame ? curMF.y - base.masterFrame.y : 0;
      const masterMoved = Math.abs(mfDx) > 1e-4 || Math.abs(mfDy) > 1e-4;
      const masterMemberMoved = masterMoved && Object.keys(master.members || {}).some(mId => {
        const it = itemById.get(master.members[mId]), b = base.masterItems.get(mId);
        if (!it || !b) return false;
        const p = readField(it, it.kind === "wire" ? "points" : "pos"), bp = it.kind === "wire" ? b.points : b.pos;
        const ax = Array.isArray(p?.[0]) ? p[0][0] : p?.[0], ay = Array.isArray(p?.[0]) ? p[0][1] : p?.[1];
        const bx = Array.isArray(bp?.[0]) ? bp[0][0] : bp?.[0], by = Array.isArray(bp?.[0]) ? bp[0][1] : bp?.[1];
        return Math.abs((ax - bx) - mfDx) < 1e-3 && Math.abs((ay - by) - mfDy) < 1e-3;
      });

      if (curMF && base.masterFrame) {
        const gridSnap = A().snapStep(doc);
        for (const ch of group.channels) {
          if (ch.role !== "linked") continue;
          const cf = ch.frameId ? itemById.get(ch.frameId) : null;
          if (!cf) continue;
          const bCF = base.channelFrames?.get(ch.id);
          const cfDx = bCF ? cf.x - bCF.x : 0, cfDy = bCF ? cf.y - bCF.y : 0;
          const cfMoved = Math.abs(cfDx) > 1e-4 || Math.abs(cfDy) > 1e-4;
          const chMemberMoved = cfMoved && Object.keys(ch.members || {}).some(mId => {
            const it = itemById.get(ch.members[mId]), b = base.channelItems.get(ch.id)?.get(mId);
            if (!it || !b) return false;
            const p = readField(it, it.kind === "wire" ? "points" : "pos"), bp = it.kind === "wire" ? b.points : b.pos;
            const ax = Array.isArray(p?.[0]) ? p[0][0] : p?.[0], ay = Array.isArray(p?.[0]) ? p[0][1] : p?.[1];
            const bx = Array.isArray(bp?.[0]) ? bp[0][0] : bp?.[0], by = Array.isArray(bp?.[0]) ? bp[0][1] : bp?.[1];
            return Math.abs((ax - bx) - cfDx) < 1e-3 && Math.abs((ay - by) - cfDy) < 1e-3;
          });
          if (chMemberMoved || (masterMemberMoved && !cfMoved)) {
            const nextDx = A().snap(cf.x - curMF.x, gridSnap);
            const nextDy = A().snap(cf.y - curMF.y, gridSnap);
            if (Math.abs(nextDx - ch.dx) > 1e-4) ch.dx = nextDx;
            if (Math.abs(nextDy - ch.dy) > 1e-4) ch.dy = nextDy;
          }
          if (Math.abs(curMF.w - base.masterFrame.w) > 1e-4 || Math.abs(curMF.h - base.masterFrame.h) > 1e-4) {
            cf.w = curMF.w;
            cf.h = curMF.h;
            markTouched(cf);
          }
        }
      }

      // 2. Master items this edit deleted leave the linked channels too. A reference that was
      //    already dangling before the edit is never followed (pruneGroup drops it).
      const deletedIds = new Set();
      for (const [mId, cId] of Object.entries(master.members || {})) {
        if (!itemById.has(cId) && base.itemIds.has(cId)) deletedIds.add(mId);
      }
      if (deletedIds.size) {
        const dropIds = new Set();
        for (const mId of deletedIds) delete master.members[mId];
        for (const ch of group.channels) {
          for (const mId of deletedIds) {
            const cId = ch.members?.[mId];
            if (ch.role === "linked" && cId) dropIds.add(cId);
            if (ch.members) delete ch.members[mId];
            if (ch.overrides) delete ch.overrides[mId];
          }
        }
        if (dropIds.size) {
          for (const id of dropIds) { const dit = itemById.get(id); if (dit) markTouched(dit); }
          wireBefore.push(...wiresBefore(doc, defs, doc.items.filter(i => dropIds.has(i.id))));
          doc.items = doc.items.filter(i => !dropIds.has(i.id));
          itemById = new Map(doc.items.map(i => [i.id, i]));
        }
      }
      if (!Object.keys(master.members || {}).length) {
        emptyGroups.add(group.id);
        continue;
      }

      // 3. Membership changes only through items this edit added or deleted; where an item sits
      //    never makes it a member. An item added inside the Master frame joins Master and is
      //    cloned into the linked channels. Adding or deleting in a linked channel diverges it from
      //    Master: the channel is unlinked in the same step.
      const box = f => f && [f.x, f.y, f.x + f.w, f.y + f.h];
      const inside = (b, x, y) => !!b && x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
      const linked = group.channels.filter(c => c.role === "linked");
      const diverged = new Set(linked.filter(ch => Object.values(ch.members || {}).some(id => !itemById.has(id) && base.itemIds.has(id))));
      const masterBox = box(curMF);
      const newMasterItems = [];
      // The wires and junctions the editor added to keep a channel's moved members connected (a
      // rubber-band stub): they stay as the channel's own items, and the move is an override.
      const joined = new Map();
      const joinedTo = ch => {
        if (joined.has(ch)) return joined.get(ch);
        const set = new Set(), bItems = base.channelItems.get(ch.id);
        joined.set(ch, set);
        const own = Object.entries(ch.members || {}).map(([mId, id]) => [bItems?.get(mId), itemById.get(id)]).filter(([, it]) => it);
        const geo = b => "points" in b ? "points" : "pos";
        if (!own.some(([b, it]) => b && !sameVal(readField(it, geo(b)), b[geo(b)]))) return set;
        const anchors = own.map(([, it]) => it);
        for (let grew = true; grew;) {
          grew = false;
          for (const id of findAttachedIds(doc, defs, anchors)) {
            const it = itemById.get(id);
            if (set.has(id) || base.itemIds.has(id) || ownedIds.has(id) || (it.kind !== "wire" && it.kind !== "junction")) continue;
            set.add(id); anchors.push(it); grew = true;
          }
        }
        return set;
      };
      for (const item of doc.items) {
        if (base.itemIds.has(item.id) || ownedIds.has(item.id) || isFrame(item) || item.kind === "imageMarkup") continue;
        const b = itemBox(doc, defs, item);
        if (!b) continue;
        const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
        if (inside(masterBox, cx, cy)) newMasterItems.push(item);
        else {
          const ch = linked.find(c => inside(box(itemById.get(c.frameId)), cx, cy));
          if (ch && !joinedTo(ch).has(item.id)) diverged.add(ch);
        }
      }
      for (const ch of diverged) {
        unlinkChannel(doc, group.id, ch.id);
        notes.push(ch.label + " unlinked because its contents changed. Relink restores it from " + master.label + ".");
      }
      if (newMasterItems.length) {
        const excludeMaster = new Set(newMasterItems.filter(i => i.kind === "part").map(i => i.id));
        const usedRefs = collectUsedRefs(project, doc, excludeMaster);
        const sharedSet = new Set(group.sharedNets || []);
        const masterOrd = group.startIndex ?? 1;
        for (const src of newMasterItems) {
          ownedIds.add(src.id);
          master.members[src.id] = src.id;
          if (src.kind === "part") {
            src.ref = allocateChannelRef(src.ref, defs?.get?.(src.def), master.label, master.ordinal, group.prefix, group.designatorMode, usedRefs, true, masterOrd);
            src.sourceLink = src.sourceLink || src.link || src.id;
            src.channel = master.id;
            src.channelGroup = group.id;
            markTouched(src);
          } else if (NET_LABEL_KINDS.has(src.kind) && netSourceType(src) !== "power" && src.text) {
            const nextText = channelNetName(src.text.trim(), master.label, master.ordinal, group.prefix, group.netMode, sharedSet);
            if (nextText !== src.text) { src.text = nextText; delete src.autoName; markTouched(src); }
          } else if (src.kind === "wire" && src.net) {
            const nextNet = channelNetName(src.net.trim(), master.label, master.ordinal, group.prefix, group.netMode, sharedSet);
            if (nextNet !== src.net) { src.net = nextNet; markTouched(src); }
          }
        }
        for (const ch of group.channels) {
          if (ch.role !== "linked") continue;
          for (const [srcId, clone] of cloneIntoChannel(newMasterItems, group, ch, defs, usedRefs)) {
            doc.items.push(clone);
            itemById.set(clone.id, clone);
            ownedIds.add(clone.id);
            ch.members[srcId] = clone.id;
            moved.add(clone);
            markTouched(clone);
          }
        }
      }

      // 4. Property/geometry sync & direct-edit auto-override detection
      const usedRefs = collectUsedRefs(project, doc);
      const refs = refCounter(project, doc);
      const expectCtx = {sharedSet: new Set(group.sharedNets || []), getRefCounts: refs.get};
      const toSnapshot = new Set(), pendingWrites = [];
      for (const mId of Object.keys(master.members || {})) {
        const mItem = itemById.get(master.members[mId]);
        if (!mItem) continue;
        const bMaster = base.masterItems.get(mId);
        if (!bMaster) continue;
        const fields = syncFieldsOf(mItem);
        const masterChanged = new Set();
        for (const f of fields) {
          if (!sameVal(readField(mItem, f), bMaster[f])) masterChanged.add(f);
        }

        for (const ch of group.channels) {
          if (ch.role !== "linked") continue;
          const cId = ch.members?.[mId];
          const cItem = cId ? itemById.get(cId) : null;
          if (!cItem) continue;
          const bCh = base.channelItems.get(ch.id)?.get(mId);
          const ovrSet = new Set(ch.overrides?.[mId] || []);

          // A field this edit set in the channel itself is the channel's (an override, unless it is
          // what Master gives), also when the same edit changed Master's: board-led designators
          // (PCB Annotate, Update Schematic from PCB) rename Master and its copies together.
          for (const f of fields) {
            const cur = readField(cItem, f);
            if (bCh && !fieldSame(f, cur, bCh[f])) {
              if (fieldSame(f, cur, deriveExpected(project, doc, defs, group, ch, mItem, f, cItem, null, expectCtx))) ovrSet.delete(f);
              else {
                if (!ovrSet.has(f)) own.set(ch, [...(own.get(ch) || []), (cItem.ref || cItem.text || cItem.kind) + " " + (FIELD_LABELS[f] || f).toLowerCase()]);
                ovrSet.add(f);
              }
            } else if (masterChanged.has(f) && !ovrSet.has(f)) {
              if (f === "ref" && cItem.designatorLocked === true) continue;
              const exp = deriveExpected(project, doc, defs, group, ch, mItem, f, cItem, usedRefs, expectCtx);
              if (!fieldSame(f, cur, exp)) {
                if (f === "ref") {
                  writeField(cItem, f, exp);
                  refs.rename(cur, exp);
                } else {
                  if (f === "pos" || f === "points") { toSnapshot.add(cItem); moved.add(cItem); }
                  pendingWrites.push([cItem, f, exp]);
                }
                markTouched(cItem);
              }
            }
          }

          if (ovrSet.size) (ch.overrides ||= {})[mId] = [...ovrSet];
          else if (ch.overrides) {
            delete ch.overrides[mId];
            if (!Object.keys(ch.overrides).length) delete ch.overrides;
          }
        }
      }
      if (toSnapshot.size) wireBefore.push(...wiresBefore(doc, defs, toSnapshot));
      for (const [cItem, f, exp] of pendingWrites) writeField(cItem, f, exp);

      captureGroupBaseline(doc, group, itemById);
    }
    const wired = finishWires(doc, defs, wireBefore, [...moved]);
    if (wired.length) {
      wired.forEach(markTouched);
      const [postById, postIds] = docIndex(doc);
      for (const group of doc.channelGroups) captureGroupBaseline(doc, group, postById, postIds);
    }
    if (emptyGroups.size) {
      doc.channelGroups = doc.channelGroups.filter(g => !emptyGroups.has(g.id));
      if (!doc.channelGroups.length) delete doc.channelGroups;
      for (const id of emptyGroups) groupBaselines.delete(id);
    }
    if (notes.length) touched.message = notes.join(" ");
    // (For the hosts with no view of the sheet; the editor marks an override on the object.)
    if (own.size) touched.overridden = [...own].map(([ch, fields]) => ch.label + " keeps its own " + fields.slice(0, 20).join(", ") + (fields.length > 20 ? " and " + (fields.length - 20) + " more" : "") +
      " from now on; the Master no longer sets " + (fields.length === 1 ? "it." : "them.")).join(" ");
    wrote();
    return touched;
  }

  const normVal = v => JSON.stringify(v ?? null, (_, x) => typeof x === "number" ? +x.toFixed(6) : x); // to the rounding of a saved position
  const fieldSame = (f, a, b) => f === "pos" || f === "points" ? normVal(a) === normVal(b) : sameVal(a, b);

  // Read-only drift inspection: fields (or missing members) where a linked channel differs from what its Master
  // gives it without a recorded override. Writes nothing to the sheet.
  function outOfStep(project, doc, defs, onlyGroup = null) {
    const out = [];
    if (!doc || doc.kind !== "schematic") return out;
    const groups = onlyGroup ? [onlyGroup] : channelGroupsOf(doc);
    if (!groups.length) return out;
    const byId = new Map((doc.items || []).map(i => [i.id, i]));
    const dMap = defs || new Map((project?.library || []).map(d => [d.id, d]));
    const refs = refCounter(project, doc);
    for (const group of groups) {
      const master = group.channels.find(c => c.role === "master");
      if (!master) continue;
      const expectCtx = {sharedSet: new Set(group.sharedNets || []), getRefCounts: refs.get};
      const members = Object.entries(master.members || {});
      for (const ch of group.channels) {
        if (ch.role !== "linked") continue;
        for (const [mId, id] of members) {
          const m = byId.get(id), c = byId.get(ch.members?.[mId]), own = ch.overrides?.[mId] || [];
          if (!m) continue;
          if (!c) { out.push({group, channel: ch, masterItem: m, item: null, field: null, missing: true}); continue; }
          for (const f of syncFieldsOf(m)) {
            if (own.includes(f) || (f === "ref" && c.designatorLocked === true)) continue;
            const exp = deriveExpected(project, doc, dMap, group, ch, m, f, c, null, expectCtx);
            const cur = readField(c, f);
            if (normVal(cur) !== normVal(exp)) out.push({group, channel: ch, masterItem: m, item: c, field: f, expected: exp, actual: cur});
          }
        }
      }
    }
    return out;
  }

  // Whether the linked channels of a group have all that their Master gives them, but for what they override.
  function inStep(project, doc, defs, group) {
    return outOfStep(project, doc, defs, group).length === 0;
  }

  // Plain-language warnings for any out-of-step linked channels across the project (or given docs / group). Never mutates.
  function driftNotes(project, defs = null, docs = null, onlyGroup = null) {
    if (!project) return [];
    const list = docs ? [docs].flat().filter(Boolean) : (project.documents || []);
    const dMap = defs || new Map((project.library || []).map(d => [d.id, d]));
    const notes = [];
    for (const doc of list) {
      if (doc?.kind !== "schematic" || !doc.channelGroups?.length) continue;
      const byCh = new Map();
      for (const d of outOfStep(project, doc, dMap, onlyGroup)) {
        const key = d.group.id + ":" + d.channel.id;
        if (!byCh.has(key)) byCh.set(key, {group: d.group, ch: d.channel, items: []});
        const name = d.item?.ref || d.masterItem?.ref || d.masterItem?.text || d.masterItem?.kind || "item";
        byCh.get(key).items.push(d.missing ? name + " missing" : name + " " + (FIELD_LABELS[d.field] || d.field).toLowerCase());
      }
      for (const {group, ch, items} of byCh.values()) {
        const master = group.channels.find(c => c.role === "master");
        const shown = items.slice(0, 4).join(", ") + (items.length > 4 ? " and " + (items.length - 4) + " more" : "");
        notes.push(ch.label + " on " + (doc.name || "schematic") + " is out of step with " + (master?.label || "Master") +
          " (" + shown + "). Open its channel pill to relink or review.");
      }
    }
    return notes;
  }

  // Non-commit arrival hook (WaffleCommit.arrived):
  // - Without `touched` (File Open, Format 2 open, Git merge replaceProject): never mutates the design; only
  //   refreshes read-only baselines so saved files open unchanged.
  // - With `touched` (collaborative peer patch): propagates a changed Master field to a linked channel ONLY when
  //   that linked field has no override, was untouched by the arriving patch, and was in step before the patch.
  //   Any concurrent override or pre-existing drift is preserved untouched (refuse rather than lose overrides).
  function reconcileArrived(project, touched, defs = null) {
    if (!project || G.WaffleRevisionRecord?.locked?.(project)) return [];
    const schDocs = (project.documents || []).filter(d => d?.kind === "schematic" && d.channelGroups?.length);
    if (!schDocs.length) return [];
    if (!touched) {
      for (const doc of schDocs) {
        const [byId, ids] = docIndex(doc);
        for (const group of doc.channelGroups) readBaseline(doc, group, byId, ids);
      }
      return [];
    }
    const hints = [touched].flat().filter(Boolean);
    const dMap = defs || new Map((project.library || []).map(d => [d.id, d]));
    const targets = new Set();
    for (const h of hints) {
      const doc = typeof h.doc === "string" ? project.documents.find(d => d.id === h.doc) : h.doc;
      if (doc?.kind === "schematic" && doc.channelGroups?.length) targets.add(doc);
    }
    const out = [];
    for (const doc of targets) {
      const changed = [], changedSet = new Set(), wireBefore = [], moved = new Set();
      const markChanged = it => { if (it && !changedSet.has(it)) { changedSet.add(it); changed.push(it); } };
      const [itemById, itemIds] = docIndex(doc);
      const usedRefs = collectUsedRefs(project, doc);
      const refs = refCounter(project, doc);
      for (const group of doc.channelGroups) {
        const master = group.channels.find(c => c.role === "master");
        if (!master) continue;
        const base = groupBaselines.get(group.id);
        if (!base) { readBaseline(doc, group, itemById, itemIds); continue; }
        const expectCtx = {sharedSet: new Set(group.sharedNets || []), getRefCounts: refs.get};
        const toSnapshot = new Set(), pendingWrites = [];
        for (const mId of Object.keys(master.members || {})) {
          const mItem = itemById.get(master.members[mId]), bMaster = base.masterItems.get(mId);
          if (!mItem || !bMaster) continue;
          const fields = syncFieldsOf(mItem).filter(f => !fieldSame(f, readField(mItem, f), bMaster[f]));
          if (!fields.length) continue;
          const baseMasterItem = {...mItem, ...bMaster, ...(Array.isArray(bMaster.pos) ? {x: bMaster.pos[0], y: bMaster.pos[1]} : {})};
          for (const ch of group.channels) {
            if (ch.role !== "linked") continue;
            const cItem = itemById.get(ch.members?.[mId]), bCh = base.channelItems.get(ch.id)?.get(mId);
            if (!cItem || !bCh) continue;
            const ovr = new Set(ch.overrides?.[mId] || []);
            const baseChItem = {...cItem, ...bCh, ...(Array.isArray(bCh.pos) ? {x: bCh.pos[0], y: bCh.pos[1]} : {})};
            for (const f of fields) {
              if (ovr.has(f) || (f === "ref" && cItem.designatorLocked === true)) continue;
              const cur = readField(cItem, f);
              if (!fieldSame(f, cur, bCh[f])) continue;
              const wasExp = deriveExpected(project, doc, dMap, group, ch, baseMasterItem, f, baseChItem, null, expectCtx);
              if (normVal(bCh[f]) !== normVal(wasExp)) continue;
              const exp = deriveExpected(project, doc, dMap, group, ch, mItem, f, cItem, usedRefs, expectCtx);
              if (fieldSame(f, cur, exp)) continue;
              if (f === "ref") {
                writeField(cItem, f, exp);
                refs.rename(cur, exp);
              } else {
                if (f === "pos" || f === "points") { toSnapshot.add(cItem); moved.add(cItem); }
                pendingWrites.push([cItem, f, exp]);
              }
              markChanged(cItem);
            }
          }
        }
        if (toSnapshot.size) wireBefore.push(...wiresBefore(doc, dMap, toSnapshot));
        for (const [cItem, f, exp] of pendingWrites) writeField(cItem, f, exp);
        readBaseline(doc, group, itemById, itemIds);
      }
      const wired = finishWires(doc, dMap, wireBefore, [...moved]);
      for (const w of wired) markChanged(w);
      if (wired.length) {
        const [postById, postIds] = docIndex(doc);
        for (const group of doc.channelGroups) readBaseline(doc, group, postById, postIds);
      }
      if (changed.length) out.push({doc, items: changed});
    }
    return out;
  }

  // Pin & gate swap channel-group peer resolution (WafflePinSwap):
  // Given a swap plan on a Master board footprint, returns eligible linked channels' board footprints to
  // swap together, skips linked channels with a full override on the swapped gates/connections, and refuses
  // (throws unless opts.throwOnRefusal === false) when a linked channel has a partial override, incompatible
  // definition, or locked footprint that would lose overrides or desync.
  function swapPeers(project, board, defs, plan, opts = {}) {
    const refuse = msg => { if (opts.throwOnRefusal === false) return {isMaster: true, peers: [], refused: msg}; throw Error(msg); };
    if (!project || !board || !plan?.partId) return {isMaster: false, peers: []};
    const bp = board.items.find(i => i.id === plan.partId && i.kind === "part");
    if (!bp) return {isMaster: false, peers: []};
    const dMap = defs || new Map((project.library || []).map(d => [d.id, d]));
    let schDoc = null, schParts = [];
    for (const d of project.documents || []) {
      if (d.kind !== "schematic" || !d.channelGroups?.length) continue;
      const matches = (d.items || []).filter(i => i.kind === "part" && (
        (bp.link && i.link === bp.link) ||
        (!bp.link && bp.channelGroup && i.channelGroup === bp.channelGroup && i.channel === bp.channel && i.ref === bp.ref)
      ));
      if (matches.length) { schDoc = d; schParts = matches; break; }
    }
    if (!schDoc || !schParts.length) return {isMaster: false, peers: []};
    const own = findOwner(schDoc, schParts[0].id);
    if (!own || own.isFrame || !own.masterId || own.channel.role !== "master") return {isMaster: false, peers: []};
    const {group, channel: master} = own;
    const itemById = new Map((schDoc.items || []).map(i => [i.id, i]));
    const masterIdOf = id => Object.entries(master.members || {}).find(([, cId]) => cId === id)?.[0] || null;
    const affected = [], partKeys = [];
    if (plan.kind === "gate") {
      for (const u of plan.units || []) {
        const g = schParts.find(p => (A().unitOf(p) || 1) === u);
        const mId = g && masterIdOf(g.id);
        if (mId) { affected.push([mId, "unit"]); partKeys.push(mId); }
      }
    } else if (plan.kind === "pin") {
      const eq = (p, q) => Math.abs(p[0] - q[0]) < 1e-4 && Math.abs(p[1] - q[1]) < 1e-4;
      const pinPts = [], partIds = new Set(schParts.map(p => p.id));
      for (const sp of schParts) {
        const mId = masterIdOf(sp.id);
        if (mId) partKeys.push(mId);
        const def = dMap.get(sp.def);
        const pinNums = new Set((plan.pairs || []).flat().map(n => def?.pinMap && A().pinForPad ? A().pinForPad(def, String(n)) : String(n)));
        for (const pin of A().pins(sp, def, "schematic")) if (pinNums.has(String(pin.number))) pinPts.push(pin.at);
      }
      for (const [mId, cId] of Object.entries(master.members || {})) {
        if (partIds.has(cId)) continue;
        const it = itemById.get(cId);
        if (!it) continue;
        if (it.kind === "wire" && it.points?.length > 1) {
          if (pinPts.some(pt => eq(it.points[0], pt) || eq(it.points.at(-1), pt))) affected.push([mId, "points"]);
        } else if (it.kind !== "part" && Number.isFinite(it.x) && Number.isFinite(it.y)) {
          if (pinPts.some(pt => eq([it.x, it.y], pt))) affected.push([mId, "pos"]);
        }
      }
    }
    const peers = [];
    for (const ch of group.channels) {
      if (ch.role !== "linked") continue;
      const ovCount = affected.filter(([mId, f]) => ch.overrides?.[mId]?.includes(f)).length;
      if (affected.length && ovCount === affected.length) continue;
      if (ovCount > 0) {
        return refuse("Cannot swap " + (plan.label || bp.ref) + ": " + ch.label + " has channel-specific overrides on some of the swapped " +
          (plan.kind === "gate" ? "gates" : "connections") + ". Reset the overrides or unlink " + ch.label + " first.");
      }
      const chSch = itemById.get(ch.members?.[own.masterId]);
      if (!chSch) continue;
      const defChanged = partKeys.some(mId => {
        const m = itemById.get(master.members?.[mId]), c = itemById.get(ch.members?.[mId]);
        return ch.overrides?.[mId]?.includes("def") || (m && c && m.def !== c.def);
      });
      const peerBp = board.items.find(i => i.kind === "part" && i !== bp && (
        (chSch.link && i.link === chSch.link) ||
        (i.channelGroup === group.id && i.channel === ch.id && i.ref === chSch.ref)
      ));
      if (!peerBp) {
        if (defChanged && opts.canSwapPeer && !opts.canSwapPeer(chSch, true)) {
          return refuse("Cannot swap " + (plan.label || bp.ref) + ": linked channel part " + (chSch.ref || ch.label) + " (" + ch.label + ") has an incompatible definition. Reset overrides or unlink " + ch.label + " first.");
        }
        continue;
      }
      if (opts.canSwapPeer && (!opts.canSwapPeer(peerBp, false) || !opts.canSwapPeer(chSch, true)) || defChanged && !opts.canSwapPeer) {
        return refuse("Cannot swap " + (plan.label || bp.ref) + ": linked channel part " + peerBp.ref + " (" + ch.label + ") has an incompatible or non-swappable definition. Reset overrides or unlink " + ch.label + " first.");
      }
      if (peerBp.locked) {
        return refuse("Cannot swap " + (plan.label || bp.ref) + ": linked channel footprint " + peerBp.ref + " (" + ch.label + ") is locked. Unlock it or unlink " + ch.label + " first.");
      }
      peers.push({channel: ch, part: peerBp});
    }
    return {isMaster: true, doc: schDoc, group, peers};
  }

  function resetOverride(project, doc, defs, itemId, field) {
    const own = findOwner(doc, itemId);
    if (!own || own.channel.role !== "linked" || !own.masterId) return false;
    const {group, channel, masterId} = own;
    const master = group.channels.find(c => c.role === "master");
    const mItem = doc.items.find(i => i.id === master?.members?.[masterId]);
    const cItem = doc.items.find(i => i.id === itemId);
    if (!mItem || !cItem) return false;
    const fields = field ? [field] : [...(channel.overrides?.[masterId] || [])], before = wiresBefore(doc, defs, [cItem]);
    for (const f of fields) {
      const exp = deriveExpected(project, doc, defs, group, channel, mItem, f, cItem);
      writeField(cItem, f, exp);
      const list = channel.overrides?.[masterId];
      if (list) {
        const next = list.filter(x => x !== f);
        if (next.length) channel.overrides[masterId] = next;
        else delete channel.overrides[masterId];
      }
    }
    if (channel.overrides && !Object.keys(channel.overrides).length) delete channel.overrides;
    finishWires(doc, defs, before, [cItem]);
    captureGroupBaseline(doc, group);
    return true;
  }

  function pushOverrideToAll(project, doc, defs, itemId, field) {
    const own = findOwner(doc, itemId);
    if (!own || own.channel.role !== "linked" || !own.masterId) return false;
    const {group, channel, masterId} = own;
    const master = group.channels.find(c => c.role === "master");
    const mItem = doc.items.find(i => i.id === master?.members?.[masterId]);
    const cItem = doc.items.find(i => i.id === itemId);
    if (!mItem || !cItem) return false;
    const copies = group.channels.map(ch => ch.role === "linked" && doc.items.find(i => i.id === ch.members?.[masterId])).filter(Boolean);
    const before = wiresBefore(doc, defs, [mItem, ...copies]);
    A().locks.automatic("synced", copies);
    if (field === "pos") {
      writeField(mItem, "pos", [(cItem.x ?? 0) - channel.dx, (cItem.y ?? 0) - channel.dy]);
    } else if (field === "points") {
      writeField(mItem, "points", (cItem.points || []).map(p => [p[0] - channel.dx, p[1] - channel.dy]));
    } else if (field === "text" || field === "net") {
      const raw = String(readField(cItem, field) || "");
      const root = stripChannelSuffix(raw, group.prefix);
      const sharedSet = new Set(group.sharedNets || []);
      writeField(mItem, field, channelNetName(root, master.label, master.ordinal, group.prefix, group.netMode, sharedSet));
    } else {
      writeField(mItem, field, readField(cItem, field));
    }
    const list = channel.overrides?.[masterId];
    if (list) {
      const next = list.filter(x => x !== field);
      if (next.length) channel.overrides[masterId] = next;
      else delete channel.overrides[masterId];
    }
    if (channel.overrides && !Object.keys(channel.overrides).length) delete channel.overrides;
    // Propagate Master value to all linked channels (including clearing the source channel)
    for (const ch of group.channels) {
      if (ch.role !== "linked") continue;
      const target = doc.items.find(i => i.id === ch.members?.[masterId]);
      if (!target) continue;
      if (ch.overrides?.[masterId]?.includes(field)) continue;
      writeField(target, field, deriveExpected(project, doc, defs, group, ch, mItem, field, target));
    }
    finishWires(doc, defs, before, [mItem, ...copies]);
    captureGroupBaseline(doc, group);
    return true;
  }

  function unlinkChannel(doc, groupId, channelId) {
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    const ch = group?.channels.find(c => c.id === channelId);
    if (!ch || ch.role !== "linked") return false;
    ch.role = "unlinked";
    delete ch.overrides;
    return true;
  }

  function relinkChannel(project, doc, defs, groupId, channelId) {
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    const master = group?.channels.find(c => c.role === "master");
    const ch = group?.channels.find(c => c.id === channelId);
    if (!group || !master || !ch || ch.role !== "unlinked") return false;
    const itemById = new Map(doc.items.map(i => [i.id, i]));
    const cf = ch.frameId ? itemById.get(ch.frameId) : null;
    const mf = master.frameId ? itemById.get(master.frameId) : null;
    if (cf && mf) {
      cf.w = mf.w; cf.h = mf.h;
      ch.dx = cf.x - mf.x; ch.dy = cf.y - mf.y;
    }
    ch.role = "linked";
    delete ch.overrides;
    const own = Object.values(ch.members || {}).map(id => itemById.get(id)).filter(Boolean), before = wiresBefore(doc, defs, own);
    A().locks.automatic("synced", own);
    const nextMembers = {}, missing = [];
    for (const [mId, masterItemId] of Object.entries(master.members || {})) {
      const mItem = itemById.get(masterItemId);
      if (!mItem) continue;
      const cItem = ch.members?.[mId] ? itemById.get(ch.members[mId]) : null;
      if (!cItem) { missing.push(mItem); continue; }
      for (const f of syncFieldsOf(mItem)) {
        if (f === "ref") continue; // keep existing channel ref if valid
        writeField(cItem, f, deriveExpected(project, doc, defs, group, ch, mItem, f, cItem));
      }
      if (cItem.kind === "part") {
        cItem.sourceLink = mItem.sourceLink || mItem.link || mItem.id;
        cItem.channel = ch.id;
        cItem.channelGroup = group.id;
      }
      nextMembers[mId] = cItem.id;
    }
    for (const [mId, cItem] of cloneIntoChannel(missing, group, ch, defs, collectUsedRefs(project, doc))) {
      doc.items.push(cItem);
      own.push(cItem);
      nextMembers[mId] = cItem.id;
    }
    ch.members = nextMembers;
    finishWires(doc, defs, before, own);
    captureGroupBaseline(doc, group);
    return true;
  }

  function channelOffsetFor(doc, group, masterFrame, index, totalCount) {
    const grid = doc.grid || 2.54;
    const w = masterFrame?.w || 20, h = masterFrame?.h || 20;
    const stepX = snapUpGrid(w + (group.gap ?? defaultGap(doc)), grid);
    const stepY = snapUpGrid(h + (group.gap ?? defaultGap(doc)), grid);
    const layout = group.layout || "row";
    const cols = layout === "grid" ? Math.max(1, Math.min(totalCount, group.columns || Math.ceil(Math.sqrt(totalCount)))) : totalCount;
    const col = layout === "col" ? 0 : layout === "grid" ? index % cols : index;
    const row = layout === "col" ? index : layout === "grid" ? Math.floor(index / cols) : 0;
    return [snapGrid(col * stepX, grid), snapGrid(row * stepY, grid)];
  }

  function relayoutGroup(doc, groupId, opts = {}) {
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    if (!group) return false;
    if (opts.layout) {
      group.layout = opts.layout;
      if (opts.layout === "grid" && opts.columns == null) group.columns = Math.ceil(Math.sqrt(group.channels.length));
      else if (opts.layout !== "grid" && opts.columns == null) group.columns = group.channels.length;
    }
    if (opts.columns != null) group.columns = Math.max(1, opts.columns);
    if (opts.gap != null) group.gap = Math.max(0, opts.gap);
    const itemById = new Map(doc.items.map(i => [i.id, i]));
    const master = group.channels.find(c => c.role === "master");
    if (!master) return false;
    const mf = master.frameId ? itemById.get(master.frameId) : null;
    const fallbackBox = unionBox(Object.values(master.members || {}).map(id => itemBox(doc, null, itemById.get(id))));
    const frameMetrics = mf || (fallbackBox ? {x: fallbackBox[0], y: fallbackBox[1], w: fallbackBox[2] - fallbackBox[0], h: fallbackBox[3] - fallbackBox[1]} : {x: 0, y: 0, w: 20, h: 20});
    // opts.defs: finish the wires of the channels that moved.
    const moved = opts.defs ? group.channels.slice(1).filter(ch => ch.role !== "unlinked").flatMap(ch => Object.values(ch.members || {}).map(id => itemById.get(id)).filter(Boolean)) : [];
    const before = moved.length ? wiresBefore(doc, opts.defs, moved) : [];
    group.channels.forEach((ch, idx) => {
      if (idx === 0 || ch.role === "unlinked") return;
      const [ndx, ndy] = channelOffsetFor(doc, group, frameMetrics, idx, group.channels.length);
      const ddx = ndx - ch.dx, ddy = ndy - ch.dy;
      if (Math.abs(ddx) < 1e-6 && Math.abs(ddy) < 1e-6) return;
      if (ch.frameId && itemById.has(ch.frameId)) A().moveItem(itemById.get(ch.frameId), ddx, ddy);
      for (const id of Object.values(ch.members || {})) {
        const item = itemById.get(id);
        if (item) A().moveItem(item, ddx, ddy);
      }
      ch.dx = ndx;
      ch.dy = ndy;
    });
    if (moved.length) finishWires(doc, opts.defs, before, moved);
    captureGroupBaseline(doc, group);
    return true;
  }

  // Adds or removes channels at the end of a group. Removing takes only the dropped channels'
  // members and frames, and refuses (returning `message`, changing nothing) while a dropped
  // channel holds its own changes: overrides, or unlinked contents. An added channel takes the id
  // the same ordinal had before. `netConflicts` lists new channel net names already in use.
  function setChannelCount(project, doc, defs, groupId, nextCount) {
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    if (!group) return null;
    const count = Math.max(2, Math.min(MAX_CHANNELS, Math.round(Number(nextCount) || 2)));
    const cur = group.channels.length;
    if (count === cur) return {added: []};
    const itemById = new Map(doc.items.map(i => [i.id, i]));
    if (count < cur) {
      const dropped = group.channels.slice(count);
      const own = dropped.filter(ch => ch.role !== "linked" || (ch.overrides && Object.keys(ch.overrides).length));
      if (own.length) {
        const labels = own.map(ch => ch.label).join(", ");
        return {added: [], message: labels + (own.length > 1 ? " have" : " has") + " channel-specific changes. Reset the overrides or relink before removing " + (own.length > 1 ? "them." : "it.")};
      }
      const dropIds = new Set(dropped.flatMap(ch => [...Object.values(ch.members || {}), ...(ch.frameId ? [ch.frameId] : [])]));
      const before = wiresBefore(doc, defs, doc.items.filter(i => dropIds.has(i.id)));
      doc.items = doc.items.filter(i => !dropIds.has(i.id));
      finishWires(doc, defs, before, []);
      group.channels = group.channels.slice(0, count);
      if (group.layout === "grid") relayoutGroup(doc, group.id, {columns: Math.ceil(Math.sqrt(count)), defs});
      else captureGroupBaseline(doc, group);
      return {added: [], removedCount: cur - count};
    }

    const master = group.channels.find(c => c.role === "master");
    if (!master) return null;
    const mf = master.frameId ? itemById.get(master.frameId) : null;
    const fallbackBox = unionBox(Object.values(master.members || {}).map(id => itemBox(doc, defs, itemById.get(id))));
    const frameMetrics = mf || (fallbackBox ? {x: fallbackBox[0], y: fallbackBox[1], w: fallbackBox[2] - fallbackBox[0], h: fallbackBox[3] - fallbackBox[1]} : {x: 0, y: 0, w: 20, h: 20});
    const usedRefs = collectUsedRefs(project, doc);
    const masterOrd = group.startIndex ?? 1;
    const masterItems = Object.values(master.members || {}).map(id => itemById.get(id)).filter(Boolean);
    const addedGroups = [], generatedNets = [];

    for (let k = cur; k < count; k++) {
      const ordinal = masterOrd + k;
      const label = formatLabel(group.prefix, ordinal);
      const [dx, dy] = channelOffsetFor(doc, group, frameMetrics, k, count);
      const ch = {id: channelIdFor(group.id, ordinal), ordinal, label, role: "linked", dx, dy, members: {}};
      const clones = cloneIntoChannel(masterItems, group, ch, defs, usedRefs);
      for (const [mId, clone] of clones) {
        doc.items.push(clone);
        ch.members[mId] = clone.id;
        const net = netNameOf(clone);
        if (net && net !== netNameOf(itemById.get(mId))) generatedNets.push([net, label]);
      }
      let frameItem = null;
      if (group.wrapFrames !== false || mf) {
        frameItem = {id: A().id(), kind: "textframe", role: "frame", x: frameMetrics.x + dx, y: frameMetrics.y + dy, w: frameMetrics.w, h: frameMetrics.h, text: label};
        doc.items.push(frameItem);
        ch.frameId = frameItem.id;
      }
      group.channels.push(ch);
      addedGroups.push({
        index: k,
        ordinal,
        label,
        dx,
        dy,
        frameRect: {x: frameMetrics.x + dx, y: frameMetrics.y + dy, w: frameMetrics.w, h: frameMetrics.h},
        frameItem,
        items: frameItem ? [frameItem, ...clones.values()] : [...clones.values()]
      });
    }
    if (group.layout === "grid") relayoutGroup(doc, group.id, {columns: Math.ceil(Math.sqrt(count)), defs});
    finishWires(doc, defs, [], addedGroups.flatMap(g => g.items));
    captureGroupBaseline(doc, group);
    const newIds = new Set(addedGroups.flatMap(g => g.items.map(i => i.id)));
    return {added: addedGroups, masterCenter: [frameMetrics.x + frameMetrics.w / 2, frameMetrics.y + frameMetrics.h / 2], frameMetrics,
      netConflicts: netConflicts(project, doc, generatedNets, newIds)};
  }

  // ------------------------------------------------------------------ host & canvas state
  let HOST = null;
  let picker = null;      // active region picker state
  let session = null;     // active floating UI + live preview state
  let explosion = null;   // active commit explosion animation state
  let rendererOff = null;
  let unbindEvents = null;
  let followReplace = null; // install's: the UI follows a same-project replace (cancel(replaced))

  const lastPrefs = {
    count: 4,
    prefix: "CH",
    layout: "row",
    designatorMode: "suffix",
    netMode: "per-channel",
    wrapFrames: true,
    fitView: true,
    includeAttached: false
  };

  // ------------------------------------------------------------------ canvas drawing
  function themeToken(name, fallback) {
    try {
      const v = G.getComputedStyle?.(G.document?.documentElement)?.getPropertyValue(name)?.trim();
      if (v) return v;
    } catch {}
    return fallback;
  }
  const themeAccent = () => themeToken("--accent", "#0a84ff");
  const tokenPx = (name, fallback) => { const v = parseFloat(themeToken(name, "")); return Number.isFinite(v) ? v : fallback; };
  const plural = (n, one, many) => globalThis.WaffleI18n?.plural?.(n, one, many) ?? n + " " + (n === 1 ? one : many || one + "s");

  // The UI font (--font-ui, semibold) at a size in CSS pixels, scaled like --fs-* by the font-size preference.
  function canvasFont(pxSize) {
    const scale = parseFloat(themeToken("--fs-scale", "1")) || 1;
    const family = themeToken("--font-ui", '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif');
    return `600 ${Math.round(pxSize * scale * 10) / 10}px ${family}`;
  }

  // The theme colours and pill metrics one paint uses, read once per paint. Labels drawn over the sheet are
  // pills with the chip's height and radius: --primary with --on-primary for a channel's own label, or the
  // overlay label face (--overlay, --ink). Cards drawn on the sheet use the sheet's own colour.
  function canvasLook() {
    const accent = themeAccent();
    return {
      accent,
      accentText: themeToken("--accent-text", accent),
      primary: themeToken("--primary", accent),
      onPrimary: themeToken("--on-primary", "#ffffff"),
      warning: themeToken("--warning", "#d97706"),
      overlay: themeToken("--overlay", "#ffffff"),
      ink: themeToken("--ink", "#1e293b"),
      muted: themeToken("--muted", "#64748b"),
      lineStrong: themeToken("--line-strong", themeToken("--line", "#94a3b8")),
      paper: G.WaffleSchAppearance?.paper || themeToken("--printed-paper", "#ffffff"),
      font: canvasFont(11),
      pillH: tokenPx("--chrome-pill-height", 22),
      pillR: tokenPx("--chrome-control-radius", 6),
      pillPad: tokenPx("--s-6", 6)
    };
  }

  function traceRoundedRect(ctx, x, y, w, h, r) {
    const cr = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.moveTo(x + cr, y);
    ctx.lineTo(x + w - cr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + cr);
    ctx.lineTo(x + w, y + h - cr);
    ctx.quadraticCurveTo(x + w, y + h, x + w - cr, y + h);
    ctx.lineTo(x + cr, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - cr);
    ctx.lineTo(x, y + cr);
    ctx.quadraticCurveTo(x, y, x + cr, y);
    ctx.closePath();
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    traceRoundedRect(ctx, x, y, w, h, r);
  }

  const pillWidth = (ctx, look, text) => { ctx.font = look.font; return Math.ceil(ctx.measureText(text).width) + 2 * look.pillPad; };

  // A pill in screen pixels with its top-left at (x, y). Returns its width.
  function drawPill(ctx, env, look, text, x, y, {fill, ink, line, lineWidth = 1, alpha = 1} = {}) {
    ctx.save();
    ctx.setTransform(env.dpr || 1, 0, 0, env.dpr || 1, 0, 0);
    ctx.globalAlpha = alpha;
    const w = pillWidth(ctx, look, text);
    drawRoundedRect(ctx, x, y, w, look.pillH, look.pillR);
    ctx.fillStyle = fill;
    ctx.fill();
    if (line) { ctx.strokeStyle = line; ctx.lineWidth = lineWidth; ctx.stroke(); }
    ctx.fillStyle = ink;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, x + look.pillPad, y + look.pillH / 2 + 0.5);
    ctx.restore();
    return w;
  }

  // A label shortened to fit maxW screen pixels: the middle goes first, so the channel number stays
  // ("VERY_LO…12"), then only the number. Null when not even the number fits.
  function fitLabel(ctx, look, text, maxW) {
    if (!(maxW > 0) || pillWidth(ctx, look, text) <= maxW) return text;
    const tail = /\d*$/.exec(text)[0];
    for (let head = text.slice(0, text.length - tail.length).slice(0, -1); head.length; head = head.slice(0, -1)) {
      if (pillWidth(ctx, look, head + "…" + tail) <= maxW) return head + "…" + tail;
    }
    return tail && pillWidth(ctx, look, tail) <= maxW ? tail : null;
  }

  // A channel's label above the world point (x, y): the master pill's face. With maxW (screen pixels,
  // the frame's width) a longer label is shortened so neighbouring labels do not overlap.
  function drawBadge(ctx, env, look, text, x, y, alpha = 1, maxW = 0) {
    const at = env.worldToScreen?.([x, y]), fitted = fitLabel(ctx, look, text, maxW);
    if (at && fitted) drawPill(ctx, env, look, fitted, at[0], at[1] - look.pillH - 3, {fill: look.primary, ink: look.onPrimary, alpha});
  }

  function drawChevron(ctx, x, y, angle, size, color, alpha) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = size * 0.28;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(-size * 0.7, -size * 0.55);
    ctx.lineTo(0, 0);
    ctx.lineTo(-size * 0.7, size * 0.55);
    ctx.stroke();
    ctx.restore();
  }

  // Deterministic pseudo-random helper so sparks keep stable trajectories across frames
  function hash01(seed) {
    const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function drawItemsAt(ctx, items, doc, defs, scale, alpha) {
    const art = G.WaffleCanvas?.schematicArtwork;
    if (!art?.draw) return;
    art.prepare?.();
    const project = A()?.projectOf?.(doc);
    const opts = {
      ...(project ? {project} : null),
      masked: art.masked?.(doc.items.includes(items[0]) ? doc : {...doc, items}, defs),   // Copies not placed yet stand with their own mask.
      scale,
      selected: false,
      selectedIds: null,
      highlight: "",
      hidden: null,
      reuseBase: true
    };
    ctx.save();
    ctx.globalAlpha = alpha;
    const ordered = art.order ? [...items].sort((a, b) => art.order(a) - art.order(b)) : items;
    for (const item of ordered) {
      try { art.draw(ctx, item, doc, defs, scale, opts, false); } catch {}
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ canvas renderer (picker + preview + explosion + group pills)
  let groupPopover = null;
  let lastPillBoxes = [];
  let hoveredPillKey = null;
  let popoverToken = 0;

  function groupFrameBox(doc, defs, group, ch, itemById) {
    if (ch.frameId && itemById.has(ch.frameId)) {
      const f = itemById.get(ch.frameId);
      return [f.x, f.y, f.x + f.w, f.y + f.h];
    }
    return unionBox(Object.values(ch.members || {}).map(id => itemBox(doc, defs, itemById.get(id))));
  }

  const chOverrideCount = ch => Object.values(ch?.overrides || {}).reduce((n, arr) => n + (arr?.length || 0), 0);
  const channelItems = (ch, itemById) => [ch.frameId, ...Object.values(ch.members || {})].map(id => itemById.get(id)).filter(Boolean);
  const channelSpan = group => group.channels[0].label + "–" + group.channels.at(-1).label;
  const restSpan = group => group.channels.length > 2 ? group.channels[1].label + "–" + group.channels.at(-1).label : group.channels[1].label;

  function hiddenItems(doc) {
    if (!doc || doc.kind !== "schematic") return null;
    let hide = null;
    if (explosion && explosion.docId === doc.id && explosion.hideSet?.size) {
      hide = new Set(explosion.hideSet);
    }
    const groups = channelGroupsOf(doc);
    if (groups.length) {
      let byId = null;
      for (const group of groups) {
        if (!group.collapsed || group.channels.length < 2) continue;
        byId ||= new Map((doc.items || []).map(i => [i.id, i]));
        for (let k = 1; k < group.channels.length; k++) {
          const ch = group.channels[k];
          if (ch.frameId && byId.has(ch.frameId)) (hide ||= new Set()).add(byId.get(ch.frameId));
          for (const id of Object.values(ch.members || {})) {
            if (byId.has(id)) (hide ||= new Set()).add(byId.get(id));
          }
        }
      }
    }
    return hide;
  }

  function hiddenIds(doc) {
    const items = hiddenItems(doc);
    if (!items?.size) return null;
    const ids = new Set();
    for (const item of items) {
      const id = typeof item === "string" ? item : item?.id;
      if (id) ids.add(id);
    }
    return ids;
  }

  function stackStepWorld(box, px) {
    const bw = Math.max(0, box[2] - box[0]), bh = Math.max(0, box[3] - box[1]);
    return Math.min(6.5 * px, Math.max(2 * px, Math.min(bw, bh) * 0.14));
  }

  function setGroupCollapsed(doc, groupId, collapsed) {
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    if (!group || group.channels.length < 2) return null;
    const next = !!collapsed;
    if (!!group.collapsed === next) return null;
    if (next) group.collapsed = true;
    else delete group.collapsed;
    return {group, collapsed: next};
  }

  function buildChannelAnimPlan(doc, defs, group, mode) {
    const itemById = new Map((doc.items || []).map(i => [i.id, i]));
    const master = group.channels.find(c => c.role === "master") || group.channels[0];
    if (!master) return null;
    const box0 = groupFrameBox(doc, defs, group, master, itemById);
    if (!box0) return null;
    const frame0 = {x: box0[0], y: box0[1], w: box0[2] - box0[0], h: box0[3] - box0[1]};
    const center0 = [frame0.x + frame0.w / 2, frame0.y + frame0.h / 2];
    const scale = HOST?.view?.()?.scale?.() || 1;
    const step = stackStepWorld(box0, 1 / scale);
    const channelItemGroups = [];
    const additions = [];
    for (let k = 1; k < group.channels.length; k++) {
      const ch = group.channels[k];
      const box = groupFrameBox(doc, defs, group, ch, itemById);
      if (!box) continue;
      const items = channelItems(ch, itemById);
      if (!items.length) continue;
      const stackIdx = Math.min(3, k);
      channelItemGroups.push({
        index: k,
        label: ch.label,
        stackIdx,
        fromOffset: [stackIdx * step, stackIdx * step],
        frameRect: {x: box[0], y: box[1], w: box[2] - box[0], h: box[3] - box[1]},
        items
      });
      additions.push(...items);
    }
    if (!channelItemGroups.length) return null;
    return {
      mode,
      frame0,
      channels: [{center: center0}],
      channelItemGroups,
      additions
    };
  }

  function ensureRenderer() {
    if (rendererOff || !HOST?.addRenderer) return;
    rendererOff = HOST.addRenderer((doc, info) => {
      const hasPick = !!(info?.active && picker && picker.docId === doc.id);
      const hasPreview = !!(info?.active && session && session.docId === doc.id && session.plan);
      const hasExplosion = !!(info?.active && explosion && explosion.docId === doc.id);
      const hasGroups = doc.kind === "schematic" && channelGroupsOf(doc).length > 0;
      if (!hasGroups && info?.active) lastPillBoxes = lastPillBoxes.filter(p => p.docId !== doc.id);
      if (!hasPick && !hasPreview && !hasExplosion && !hasGroups) return null;

      const out = {};
      const hide = hiddenItems(doc);
      if (hide?.size) out.hide = hide;
      if (hasExplosion) {
        if (explosion.hideChanged) out.noReuse = true;
        explosion.hideChanged = false;
      }
      out.overlay = (ctx, env) => {
        const look = canvasLook();
        if (hasGroups && !hasPreview) paintGroupChrome(ctx, env, look, doc, !!info?.active);
        if (hasPick) paintPicker(ctx, env, look, doc);
        if (hasPreview) paintPreview(ctx, env, look, doc);
        if (hasExplosion) paintExplosion(ctx, env, doc);
      };
      return out;
    });
  }

  function paintGroupChrome(ctx, env, look, doc, isActivePane) {
    const groups = channelGroupsOf(doc);
    if (!groups.length) {
      if (isActivePane) lastPillBoxes = [];
      return;
    }
    const pane = isActivePane ? activePane() : null;
    const view = pane?.view || HOST?.view?.();
    const defs = HOST?.defs?.();
    const sel = new Set(HOST?.selection?.() || []);
    const scale = env.scale || view?.scale?.() || 1;
    const px = 1 / scale;
    const {accent, warning, paper} = look;
    const itemById = new Map((doc.items || []).map(i => [i.id, i]));
    const hideSet = explosion?.docId === doc.id ? explosion.hideSet : null;
    const worldToScreen = env.worldToScreen || (view?.worldToScreen ? p => view.worldToScreen(p) : null);
    const pills = [];

    ctx.save();
    for (const group of groups) {
      const master = group.channels.find(c => c.role === "master");
      const masterSelected = !!master && (sel.has(master.frameId) || Object.values(master.members || {}).some(id => sel.has(id)));
      const collapsed = !!group.collapsed && group.channels.length > 1;
      const totalGroupOvr = group.channels.slice(1).reduce((n, c) => n + chOverrideCount(c), 0);
      const collapsingNow = explosion?.docId === doc.id && explosion.mode === "collapse" && explosion.groupId === group.id;

      // A stacked group: cards in the sheet's colour fan out behind the master, which stays on top.
      if (collapsed && master) {
        const mBox = groupFrameBox(doc, defs, group, master, itemById);
        const mFrame = master.frameId ? itemById.get(master.frameId) : null;
        if (mBox) {
          const pad = mFrame ? 0 : 4 * px;
          const bx = mBox[0] - pad, by = mBox[1] - pad;
          const bw = (mBox[2] - mBox[0]) + pad * 2, bh = (mBox[3] - mBox[1]) + pad * 2;
          const step = stackStepWorld(mBox, px);
          const layers = Math.min(3, group.channels.length - 1);
          const stackScale = collapsingNow && explosion.phase === 1 ? Math.max(0.25, explosion.t) : 1;
          const cardR = mFrame ? 0 : 3 * px;
          const borderInk = totalGroupOvr ? warning : accent;
          const reach = layers * step * stackScale;

          if (!mFrame) {
            ctx.save();
            ctx.strokeStyle = borderInk;
            ctx.globalAlpha = 0.55;
            ctx.lineWidth = 1.15 * px;
            drawRoundedRect(ctx, bx, by, bw, bh, cardR);
            ctx.stroke();
            ctx.restore();
          }

          for (let idx = layers; idx >= 1; idx--) {
            const curOff = idx * step * stackScale;
            const prevOff = (idx - 1) * step * stackScale;
            ctx.save();
            ctx.beginPath();
            ctx.rect(bx - 4 * px, by - 4 * px, bw + curOff + 8 * px, bh + curOff + 8 * px);
            traceRoundedRect(ctx, bx + prevOff, by + prevOff, bw, bh, cardR);
            ctx.clip("evenodd");
            drawRoundedRect(ctx, bx + curOff, by + curOff, bw, bh, cardR);
            ctx.fillStyle = paper;
            ctx.fill();
            ctx.strokeStyle = borderInk;
            ctx.globalAlpha = 0.85 - (idx - 1) * 0.18;
            ctx.lineWidth = 1.15 * px;
            ctx.stroke();
            ctx.restore();
          }

          // The master's own objects that reach past its frame lie over the cards, not under them.
          const own = channelItems(master, itemById);
          if (reach > 0 && own.length <= 450) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(bx, by, bw + reach, bh + reach);
            traceRoundedRect(ctx, bx, by, bw, bh, cardR);
            ctx.clip("evenodd");
            drawItemsAt(ctx, own, doc, defs, scale, 1);
            ctx.restore();
          }
        }
      }

      for (let chIdx = 0; chIdx < group.channels.length; chIdx++) {
        const ch = group.channels[chIdx];
        if (collapsed && chIdx > 0) continue;
        const box = groupFrameBox(doc, defs, group, ch, itemById);
        if (!box) continue;
        const chFrame = ch.frameId ? itemById.get(ch.frameId) : null;
        if (chFrame && hideSet?.has(chFrame)) continue;

        if (masterSelected && ch.role === "linked") {
          ctx.save();
          ctx.strokeStyle = accent;
          ctx.globalAlpha = 0.55;
          ctx.lineWidth = 1.5 * px;
          ctx.setLineDash([5 * px, 4 * px]);
          ctx.strokeRect(box[0] - 1.5 * px, box[1] - 1.5 * px, (box[2] - box[0]) + 3 * px, (box[3] - box[1]) + 3 * px);
          ctx.restore();
        }

        if (ch.role === "linked" && ch.overrides) {
          for (const mId of Object.keys(ch.overrides)) {
            const cItem = itemById.get(ch.members?.[mId]);
            const ib = cItem && !hideSet?.has(cItem) ? itemBox(doc, defs, cItem) : null;
            if (!ib) continue;
            ctx.save();
            ctx.fillStyle = warning;
            ctx.strokeStyle = paper;
            ctx.lineWidth = 1.5 * px;
            ctx.beginPath();
            ctx.arc(ib[2], ib[1], 3.5 * px, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }

        if (!worldToScreen) continue;
        const [sx, sy] = worldToScreen([box[0], box[1]]);
        const [ex, ey] = worldToScreen([box[2], box[3]]);
        const frameScreenW = Math.max(0, ex - sx);
        const nOvr = ch.role === "master" && collapsed ? totalGroupOvr : chOverrideCount(ch);
        const ovr = nOvr ? " · " + plural(nOvr, "override") : "";
        const fullText = ch.role === "master"
          ? collapsed
            ? "◆ " + ch.label + " · " + group.channels.length + " stacked" + ovr
            : "◆ " + ch.label + " · Master · " + group.channels.length
          : ch.role === "linked"
            ? "◇ " + ch.label + (nOvr ? ovr : " · Linked")
            : ch.label + " · Unlinked";
        const shortText = ch.role === "master" && collapsed
          ? "◆ " + ch.label + " · ×" + group.channels.length + (nOvr ? " · " + nOvr : "")
          : (ch.role === "master" ? "◆ " : ch.role === "linked" ? "◇ " : "") + ch.label + (nOvr ? " · " + nOvr : "");

        let text = fullText;
        if (frameScreenW > 0 && pillWidth(ctx, look, text) > frameScreenW + 6 && group.channels.length > 1) text = shortText;
        const ph = look.pillH, pw = pillWidth(ctx, look, text);
        const py = sy - ph - (chFrame ? 4 : 8);
        const key = group.id + ":" + ch.id;
        const hovered = isActivePane && hoveredPillKey === key;
        if (sx > (env.width || 4000) || py > (env.height || 4000) || sx + pw < 0 || py + ph < 0) continue;
        if (ch.role === "master") {
          drawPill(ctx, env, look, text, sx, py, {fill: look.primary, ink: look.onPrimary, line: hovered ? look.ink : null, lineWidth: 1.5});
        } else {
          drawPill(ctx, env, look, text, sx, py, {fill: look.overlay, ink: ch.role === "unlinked" ? look.muted : look.ink,
            line: hovered ? look.ink : nOvr ? warning : ch.role === "linked" ? accent : look.lineStrong, lineWidth: hovered ? 1.5 : 1});
        }
        const frame = [sx, py, Math.max(pw, ex - sx), ey - py];
        pills.push({docId: doc.id, groupId: group.id, channelId: ch.id, key, action: "popover", rect: [sx, py, pw, ph], frame});

        // The Stack / Expand toggle beside the master's pill.
        if (ch.role === "master" && group.channels.length > 1) {
          const toggleLabel = collapsed ? "Expand" : "Stack";
          const tx = sx + pw + 4;
          const toggleKey = key + ":collapse";
          const toggleHover = isActivePane && hoveredPillKey === toggleKey;
          const tw = drawPill(ctx, env, look, toggleLabel, tx, py, {fill: look.overlay, ink: collapsed ? look.accentText : look.ink,
            line: toggleHover ? look.ink : collapsed ? accent : look.lineStrong, lineWidth: toggleHover ? 1.5 : 1});
          pills.push({docId: doc.id, groupId: group.id, channelId: ch.id, key: toggleKey, action: "toggle-collapse", rect: [tx, py, tw, ph], frame});
        }
      }
    }
    ctx.restore();
    if (isActivePane) lastPillBoxes = pills;
  }

  function paintPicker(ctx, env, look, doc) {
    const s = picker;
    if (!s) return;
    const px = 1 / (env.scale || 1);
    const {accent} = look;
    const defs = HOST.defs();
    ctx.save();
    if (s.hits?.length) {
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.6 * px;
      ctx.globalAlpha = 0.85;
      const byId = new Map(doc.items.map(i => [i.id, i]));
      for (const id of s.hits) {
        const item = byId.get(id);
        const b = item && itemBox(doc, defs, item);
        if (!b) continue;
        ctx.strokeRect(b[0] - 2 * px, b[1] - 2 * px, b[2] - b[0] + 4 * px, b[3] - b[1] + 4 * px);
      }
    }
    if (s.a && s.b) {
      const x = Math.min(s.a[0], s.b[0]), y = Math.min(s.a[1], s.b[1]);
      const w = Math.abs(s.b[0] - s.a[0]), h = Math.abs(s.b[1] - s.a[1]);
      ctx.globalAlpha = 0.12;
      ctx.fillStyle = accent;
      ctx.fillRect(x, y, w, h);
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5 * px;
      ctx.setLineDash([6 * px, 4 * px]);
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
      if (s.hits?.length) drawBadge(ctx, env, look, plural(s.hits.length, "object") + " selected", x, y);
    }
    ctx.restore();
  }

  // Above this many channels the preview leaves out the rays from CH1 (a grid of 64 would draw 63 of them).
  const MAX_RAYS = 16;

  function paintPreview(ctx, env, look, doc) {
    const s = session, plan = s?.plan;
    if (!plan) return;
    const scale = env.scale || 1, px = 1 / scale;
    const {accent, warning} = look;
    const defs = HOST.defs();
    const c0 = plan.channels[0];
    const f0 = c0.frameRect;
    const srcCenter = c0.center;
    const easeT = s.morphT ?? 1;
    const rays = plan.channels.length <= MAX_RAYS;

    ctx.save();
    // Highlight Channel 1 source box
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.75 * px;
    ctx.globalAlpha = 0.9;
    drawRoundedRect(ctx, f0.x, f0.y, f0.w, f0.h, 3 * px);
    ctx.stroke();
    // Each label fits its frame's width, so labels never run into each other.
    const labelW = f0.w * scale;
    drawBadge(ctx, env, look, c0.label, f0.x, f0.y, 1, labelW);

    // Each new channel's ghost, and a ray from CH1 to it. A ghost that would land on other objects or past
    // the sheet's edge is drawn in the warning colour.
    for (let k = 1; k < plan.channels.length; k++) {
      const ch = plan.channels[k];
      const tint = s.issues?.has(ch.index) ? warning : accent;
      const prev = s.prevOffsets?.get(ch.index) || [0, 0];
      const curDx = prev[0] + (ch.dx - prev[0]) * easeT;
      const curDy = prev[1] + (ch.dy - prev[1]) * easeT;
      const fx = f0.x + curDx, fy = f0.y + curDy;
      const destCenter = [srcCenter[0] + curDx, srcCenter[1] + curDy];

      const dist = Math.hypot(destCenter[0] - srcCenter[0], destCenter[1] - srcCenter[1]);
      if (rays && dist > 4 * px) {
        const angle = Math.atan2(destCenter[1] - srcCenter[1], destCenter[0] - srcCenter[0]);
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.25 * px;
        ctx.globalAlpha = 0.45;
        ctx.setLineDash([4 * px, 4 * px]);
        ctx.beginPath();
        ctx.moveTo(srcCenter[0], srcCenter[1]);
        ctx.lineTo(destCenter[0], destCenter[1]);
        ctx.stroke();
        ctx.setLineDash([]);
        drawChevron(ctx, (srcCenter[0] + destCenter[0]) / 2, (srcCenter[1] + destCenter[1]) / 2, angle, 5.5 * px, accent, 0.72);
        ctx.restore();
      }

      ctx.save();
      ctx.globalAlpha = tint === accent ? 0.06 : 0.14;
      ctx.fillStyle = tint;
      drawRoundedRect(ctx, fx, fy, f0.w, f0.h, 3 * px);
      ctx.fill();
      ctx.globalAlpha = 0.72;
      ctx.strokeStyle = tint;
      ctx.lineWidth = 1.2 * px;
      ctx.setLineDash([5 * px, 3 * px]);
      drawRoundedRect(ctx, fx, fy, f0.w, f0.h, 3 * px);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      const deltaX = curDx - ch.dx, deltaY = curDy - ch.dy;
      ctx.save();
      ctx.translate(deltaX, deltaY);
      // Cap direct vector ghosting when huge to keep interactive previews snappy
      if (plan.additions.length <= 450) {
        drawItemsAt(ctx, ch.items, doc, defs, scale, 0.56);
      }
      ctx.restore();

      drawBadge(ctx, env, look, ch.label, fx, fy, 0.86, labelW);
    }
    ctx.restore();
  }

  function paintExplosion(ctx, env, doc) {
    const ex = explosion;
    if (!ex) return;
    const scale = env.scale || 1, px = 1 / scale;
    const accent = themeAccent();
    const defs = HOST.defs();
    const {f0, srcCenter, groups, phase, t} = ex;
    const isCollapse = ex.mode === "collapse";

    ctx.save();
    if (ex.reduced) {
      // Reduced motion: gentle fade-in (or fade-out on collapse) & accent pulse in place
      const alpha = isCollapse ? Math.max(0.05, 1 - t) : Math.max(0.05, t);
      for (const g of groups) {
        drawItemsAt(ctx, g.items, doc, defs, scale, alpha);
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.lineWidth = 1.6 * px;
        ctx.globalAlpha = 0.65 * (1 - t);
        drawRoundedRect(ctx, g.frameRect.x, g.frameRect.y, g.frameRect.w, g.frameRect.h, 3 * px);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
      return;
    }

    if (phase === 1) {
      // Phase 1: Shockwave + staggered radial explosion (or reverse 45-degree fold into stack)
      if (!isCollapse) {
        const shockP = Math.min(1, t / 0.65);
        if (shockP < 1) {
          const grow = 14 * px * shockP;
          ctx.save();
          ctx.strokeStyle = accent;
          ctx.lineWidth = (2.4 - 1.4 * shockP) * px;
          ctx.globalAlpha = 0.8 * (1 - shockP) * (1 - shockP);
          drawRoundedRect(ctx, f0.x - grow, f0.y - grow, f0.w + 2 * grow, f0.h + 2 * grow, (4 + 8 * shockP) * px);
          ctx.stroke();

          const rad = Math.hypot(f0.w, f0.h) * (0.28 + 0.55 * shockP);
          ctx.beginPath();
          ctx.arc(srcCenter[0], srcCenter[1], rad, 0, Math.PI * 2);
          ctx.globalAlpha = 0.42 * (1 - shockP);
          ctx.lineWidth = 1.5 * px;
          ctx.stroke();
          ctx.restore();
        }
        if (t < 0.55) {
          const flashA = 0.22 * (1 - t / 0.55);
          ctx.save();
          ctx.fillStyle = accent;
          ctx.globalAlpha = flashA;
          drawRoundedRect(ctx, f0.x, f0.y, f0.w, f0.h, 3 * px);
          ctx.fill();
          ctx.restore();
        }
      }

      const nGroups = groups.length;
      const maxStagger = Math.min(0.34, Math.max(0, nGroups - 1) * 0.055);
      const simplify = ex.totalItems > 420;

      for (let i = 0; i < nGroups; i++) {
        const g = groups[i];
        const delay = nGroups > 1 ? ((isCollapse ? nGroups - 1 - i : i) / (nGroups - 1)) * maxStagger : 0;
        const localT = Math.max(0, Math.min(1, (t - delay) / Math.max(0.25, 1 - delay)));
        const eased = M()?.ease?.("decelerate") ? M().ease("decelerate")(localT) : (1 - Math.pow(1 - localT, 3));
        const progress = isCollapse ? 1 - eased : eased;
        const originX = srcCenter[0] + (g.fromOffset?.[0] || 0);
        const originY = srcCenter[1] + (g.fromOffset?.[1] || 0);
        const destCenter = [g.frameRect.x + g.frameRect.w / 2, g.frameRect.y + g.frameRect.h / 2];

        const vx = destCenter[0] - originX, vy = destCenter[1] - originY;
        const dist = Math.hypot(vx, vy) || 1;
        const arcAmp = Math.min(dist * 0.06, 18 * px) * Math.sin(progress * Math.PI) * (i % 2 === 0 ? 1 : -1);
        const nx = -vy / dist, ny = vx / dist;

        const curCenterX = originX + vx * progress + nx * arcAmp;
        const curCenterY = originY + vy * progress + ny * arcAmp;

        if (localT > 0.02 && localT < 0.98) {
          const tailT = isCollapse ? Math.min(1, progress + 0.35 * progress) : Math.max(0, progress - 0.35 * (1 - progress));
          const tailX = originX + vx * tailT;
          const tailY = originY + vy * tailT;
          ctx.save();
          ctx.strokeStyle = accent;
          ctx.lineWidth = (2.2 * (1 - localT * 0.5)) * px;
          ctx.globalAlpha = 0.65 * Math.sin(localT * Math.PI);
          ctx.beginPath();
          ctx.moveTo(tailX, tailY);
          ctx.lineTo(curCenterX, curCenterY);
          ctx.stroke();
          ctx.restore();
        }

        const sc = 0.90 + 0.10 * progress;
        const alpha = isCollapse ? (0.18 + 0.82 * Math.max(0, 1 - localT * 1.15)) : (0.25 + 0.75 * Math.min(1, localT * 1.4));
        ctx.save();
        ctx.translate(curCenterX, curCenterY);
        ctx.scale(sc, sc);
        ctx.translate(-destCenter[0], -destCenter[1]);

        if (localT < 0.95) {
          ctx.save();
          ctx.globalAlpha = 0.1 * (1 - localT);
          ctx.fillStyle = accent;
          drawRoundedRect(ctx, g.frameRect.x, g.frameRect.y, g.frameRect.w, g.frameRect.h, 3 * px);
          ctx.fill();
          ctx.globalAlpha = 0.65 * (1 - localT * 0.6);
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.25 * px;
          drawRoundedRect(ctx, g.frameRect.x, g.frameRect.y, g.frameRect.w, g.frameRect.h, 3 * px);
          ctx.stroke();
          ctx.restore();
        }

        if (simplify) {
          ctx.save();
          ctx.globalAlpha = alpha * 0.45;
          ctx.fillStyle = accent;
          drawRoundedRect(ctx, g.frameRect.x, g.frameRect.y, g.frameRect.w, g.frameRect.h, 3 * px);
          ctx.fill();
          ctx.restore();
        } else {
          drawItemsAt(ctx, g.items, doc, defs, scale, alpha);
        }
        ctx.restore();

        if (!isCollapse) for (let sIdx = 0; sIdx < 4; sIdx++) {
          const seed = i * 13 + sIdx + 1;
          const spread = (hash01(seed) - 0.5) * 0.65;
          const speed = 0.45 + hash01(seed + 7) * 0.65;
          const baseAng = Math.atan2(vy, vx) + spread;
          const spDist = dist * speed * Math.min(1, localT * 1.25);
          const spX = originX + Math.cos(baseAng) * spDist;
          const spY = originY + Math.sin(baseAng) * spDist;
          const spAlpha = localT > 0.05 ? 0.85 * Math.pow(1 - localT, 1.3) : 0;
          if (spAlpha <= 0.02) continue;
          const r = (1.6 + hash01(seed + 3) * 1.6) * px * (1 - 0.5 * localT);
          ctx.save();
          ctx.globalAlpha = spAlpha;
          ctx.fillStyle = accent;
          ctx.strokeStyle = accent;
          if (sIdx % 2 === 0) {
            ctx.beginPath();
            ctx.arc(spX, spY, r, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.lineWidth = 1.1 * px;
            ctx.beginPath();
            ctx.moveTo(spX - r * 1.4, spY);
            ctx.lineTo(spX + r * 1.4, spY);
            ctx.moveTo(spX, spY - r * 1.4);
            ctx.lineTo(spX, spY + r * 1.4);
            ctx.stroke();
          }
          ctx.restore();
        }
      }
    } else if (phase === 2) {
      // Phase 2: Settled landing lock-in pulse around every channel frame (or stacked Master on collapse)
      const p = t;
      const expand = 5 * px * p;
      ctx.save();
      ctx.strokeStyle = accent;
      ctx.lineWidth = (2.0 - 1.0 * p) * px;
      ctx.globalAlpha = 0.8 * (1 - p) * (1 - p);
      if (isCollapse) {
        const layers = Math.min(3, groups.length);
        const step = stackStepWorld([f0.x, f0.y, f0.x + f0.w, f0.y + f0.h], px);
        const stackOff = layers * step;
        drawRoundedRect(ctx, f0.x - expand, f0.y - expand, f0.w + stackOff + 2 * expand, f0.h + stackOff + 2 * expand, (3 + 3 * p) * px);
        ctx.stroke();
      } else {
        for (const g of groups) {
          drawRoundedRect(ctx, g.frameRect.x - expand, g.frameRect.y - expand, g.frameRect.w + 2 * expand, g.frameRect.h + 2 * expand, (3 + 3 * p) * px);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ explosion driver
  function stopExplosion() {
    if (!explosion) return;
    const hadHidden = explosion.hideSet?.size > 0;
    explosion.track?.cancel?.();
    explosion = null;
    if (hadHidden) HOST?.invalidate?.();
    else HOST?.redrawOverlay?.();
  }

  function startExplosion(doc, plan) {
    stopExplosion();
    if (!plan?.channelItemGroups?.length) return;
    const motion = M();
    const policy = motion?.level?.() || "full";
    if (policy === "off") return;

    const isCollapse = plan.mode === "collapse";
    const hideSet = new Set();
    if (!isCollapse) {
      for (const g of plan.channelItemGroups) for (const item of g.items) hideSet.add(item);
    }

    const ex = explosion = {
      docId: doc.id,
      mode: isCollapse ? "collapse" : "explode",
      groupId: plan.groupId || null,
      f0: plan.frame0,
      srcCenter: plan.channels[0].center,
      groups: plan.channelItemGroups,
      totalItems: plan.additions.length,
      hideSet,
      hideChanged: true,
      reduced: policy === "reduced",
      phase: 1,
      t: 0,
      track: null
    };

    ensureRenderer();
    HOST.invalidate?.();

    if (motion?.animate) {
      // The flight takes --motion-base (a fade over --motion-fast with Reduced motion), the landing pulse --motion-instant.
      ex.track = motion.animate({
        duration: ex.reduced ? "fast" : "base",
        ease: "decelerate",
        kind: ex.reduced ? "fade" : "travel",
        fromInput: true,
        step(_e, t) {
          if (explosion !== ex) return;
          ex.t = t;
          HOST.redrawOverlay?.();
        },
        done() {
          if (explosion !== ex) return;
          ex.hideSet.clear();
          ex.hideChanged = true;
          ex.phase = 2;
          ex.t = 0;
          HOST.invalidate?.();
          if (ex.reduced) {
            explosion = null;
            HOST.redrawOverlay?.();
            return;
          }
          ex.track = motion.animate({
            duration: "instant",
            ease: "decelerate",
            kind: "fade",
            fromInput: true,
            step(_e, p) {
              if (explosion !== ex) return;
              ex.t = p;
              HOST.redrawOverlay?.();
            },
            done() {
              if (explosion !== ex) return;
              explosion = null;
              HOST.redrawOverlay?.();
            }
          });
        }
      });
    } else {
      ex.hideSet.clear();
      explosion = null;
      HOST.invalidate?.();
    }
  }

  // ------------------------------------------------------------------ region picker
  function activePane() { return HOST?.panes?.().find(p => p.active) || null; }
  function boxOf(a, b) { return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])]; }

  const sayPicker = () => HOST.info("Drag, or click two corners, around a schematic region to repeat as channels. Escape cancels.");
  function updatePickerHits() {
    if (!picker?.a) return;
    const d = HOST.doc(), defs = HOST.defs(), v = HOST.view();
    const b = boxOf(picker.a, picker.b);
    const items = v.enclosed ? v.enclosed(d, defs, b, {hidden: new Set()}) : [];
    picker.hits = items.filter(i => HOST.selectable?.(i) !== false).map(i => i.id);
    HOST.info(picker.hits.length
      ? plural(picker.hits.length, "object") + " in the region. Release, or click the second corner, to repeat them as channels."
      : "Drag, or click two corners, around the circuit to repeat as channels. Escape cancels.");
    HOST.redrawOverlay?.();
  }

  function stopPicker(apply) {
    const p = picker;
    if (!p) return;
    picker = null;
    HOST.clearCursor?.("sch-channels");
    const hits = apply && p.docId === HOST.currentId() ? (p.hits || []) : [];
    HOST.redrawOverlay?.();
    if (apply) {
      if (!hits.length) {
        HOST.info("No schematic objects enclosed in that region.");
        return;
      }
      HOST.select?.(hits, hits[0]);
      openDialog(hits);
    } else {
      HOST.info("Channel selection cancelled.");
    }
  }

  function startPicker() {
    closeSession();
    stopExplosion();
    const d = HOST.doc();
    if (!d || d.kind !== "schematic") { HOST.info("Open a schematic sheet to repeat channels."); return; }
    if (HOST.addLiveTool?.(pickerMode) === false) return;
    ensureRenderer();
    picker = {docId: d.id, a: null, b: null, hits: []};
    markPicker();
    sayPicker();
    HOST.redrawOverlay?.();
  }
  // Two corners, by a drag or by two clicks (editor.js liveTools).
  const pickerMode = {
    name: "channel region", mode: true, edits: true, live: () => !!picker, get drag() { return !!picker?.down; },
    press(p) {
      const second = !!picker.a;
      picker.a ||= p; picker.b = p; picker.down = !second;
      updatePickerHits();
      if (second) stopPicker(true);
      return true;
    },
    move(p) {
      if (!picker.a) return;
      picker.dragging = picker.down; picker.b = p;
      updatePickerHits();
    },
    drop(p) { picker.down = false; if (picker.dragging) pickerMode.press(p); },
    cancel() {
      if (!picker.down) { stopPicker(false); return; }
      picker = {docId: picker.docId, a: null, b: null, hits: []};
      sayPicker(); HOST.redrawOverlay?.();
    }
  };
  function markPicker() {
    const pane = activePane();
    if (pane) HOST.setCursor?.("sch-channels", "crosshair", {canvas: pane.canvas, layer: "mode"});
  }

  // ------------------------------------------------------------------ floating cards
  // The repeater and the channel group card are .ui-popover cards in the canvas stage (channels.css sizes them),
  // placed beside what they are about and clear of the canvas controls by the pane host (WafflePaneHost.placeCard).
  function activeStage() {
    return activePane()?.stage || G.document.getElementById("canvas-stage") || G.document.body;
  }
  const EDGE = 8;
  const placeCard = (card, anchor) => G.WafflePaneHost.placeCard(card, anchor);
  const watchCard = card => G.WafflePaneHost.watchCard(card, card.querySelector(":scope > .sch-channels-body") || card);

  // While the focus is in a card, the canvas's shortcuts are off (data-modal, editor.js keyState); when the
  // focus moves to another control (the dock, another pane, the canvas) they work there again. Focus that
  // goes nowhere (a press on the card's padding) keeps the card modal.
  function trackModal(card) {
    card.dataset.modal = "true";
    card.addEventListener("focusin", () => { card.dataset.modal = "true"; });
    card.addEventListener("focusout", e => { if (e.relatedTarget && !insideCard(card, e.relatedTarget)) delete card.dataset.modal; });
  }
  // Inside a card: the card, its open option list (appended to the page) or a dialog over it.
  const insideCard = (card, target) => card.contains(target) || !!G.WaffleSelectPopup?.element?.()?.contains(target) || !!target?.closest?.("dialog[open]");

  // The channel's frame (and its pill above it) in viewport pixels; a stacked group's master stands for it.
  function channelAnchor(group, ch) {
    const pane = activePane(), doc = HOST.doc();
    if (!pane?.view || !doc) return null;
    const box = groupFrameBox(doc, HOST.defs(), group, group.collapsed ? group.channels[0] : ch, new Map(doc.items.map(i => [i.id, i])));
    if (!box) return null;
    const cr = pane.canvas.getBoundingClientRect(), a = pane.view.worldToScreen([box[0], box[1]]), b = pane.view.worldToScreen([box[2], box[3]]);
    const above = tokenPx("--chrome-pill-height", 22) + EDGE;
    return {left: cr.left + Math.min(a[0], b[0]), top: cr.top + Math.min(a[1], b[1]) - above, right: cr.left + Math.max(a[0], b[0]) + EDGE, bottom: cr.top + Math.max(a[1], b[1]) + EDGE};
  }

  function dismissCard(card) {
    const surface = G.WaffleSurfaceMotion;
    if (surface?.popover) surface.popover(card, false, {done: () => card.remove()});
    else card.remove();
  }

  function restoreCanvasFocus() {
    try { activePane()?.canvas?.focus?.({preventScroll: true}); } catch {}
  }
  // Back to what had the focus when the card opened (an inspector button), else to the canvas.
  function returnFocus(opener) {
    if (opener?.isConnected && opener !== G.document.body && typeof opener.focus === "function") {
      opener.focus({preventScroll: true});
      opener.scrollIntoView?.({block: "nearest"});
    } else restoreCanvasFocus();
  }

  // A card rebuilt in place puts the focus back on the same control: the one with the same name, else the
  // one at the same place.
  const FOCUSABLE = "button:not(:disabled),input:not(:disabled),select:not(:disabled)";
  const focusKey = el => el.getAttribute("aria-label") || (el.closest(".ui-prop-row")?.firstElementChild?.textContent || "") + ":" + (el.value || el.textContent);
  function focusMark(card) {
    const el = G.document.activeElement;
    if (!el || el === card || !card.contains(el)) return null;
    return {index: [...card.querySelectorAll(FOCUSABLE)].indexOf(el), key: focusKey(el)};
  }
  function focusBack(card, mark) {
    const list = [...card.querySelectorAll(FOCUSABLE)];
    const near = el => Math.abs(list.indexOf(el) - mark.index);
    const same = list.filter(el => focusKey(el) === mark.key).sort((a, b) => near(a) - near(b));
    (same[0] || list[Math.max(0, Math.min(mark.index, list.length - 1))])?.focus({preventScroll: true});
  }

  function closeGroupPopover(restoreFocus = false) {
    ++popoverToken;
    if (!groupPopover) return;
    const pop = groupPopover;
    groupPopover = null;
    dismissCard(pop.card);
    if (restoreFocus) returnFocus(pop.opener);
  }

  function toggleGroupCollapse(groupId, nextState) {
    if (!HOST) return false;
    const doc = HOST.doc(), defs = HOST.defs();
    if (!doc || doc.kind !== "schematic") return false;
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    if (!group || group.channels.length < 2) return false;
    const target = nextState === undefined ? !group.collapsed : !!nextState;
    if (!!group.collapsed === target) return false;

    const animPlan = buildChannelAnimPlan(doc, defs, group, target ? "collapse" : "explode");
    if (animPlan) animPlan.groupId = group.id;

    // The stack is saved with the sheet, so it is an undo step of its own, named for what it did.
    let res = null;
    const ok = HOST.edit(() => {
      res = setGroupCollapsed(HOST.doc(), groupId, target);
    }, (target ? "Stack channels " : "Expand channels ") + restSpan(group));
    if (ok === false || !res) return false;

    if (target) {
      const hiddenSet = hiddenItems(doc);
      const selSet = new Set(HOST.selection?.() || []);
      if (hiddenSet && selSet.size && doc.items.some(i => selSet.has(i.id) && hiddenSet.has(i))) {
        const master = group.channels.find(c => c.role === "master");
        const nextIds = master ? (master.frameId ? [master.frameId] : Object.values(master.members || {}).slice(0, 1)) : [];
        HOST.select?.(nextIds, nextIds[0] || null);
      }
    }

    ensureRenderer();
    HOST.invalidate?.();
    if (animPlan) startExplosion(doc, animPlan);
    else HOST.redrawOverlay?.();

    HOST.info(target
      ? "Stacked " + restSpan(group) + " behind " + group.channels[0].label + "."
      : "Expanded " + restSpan(group) + ".");
    if (groupPopover?.groupId === groupId) openGroupPopover(groupId, groupPopover.channelId);
    return true;
  }

  // The group Stack or expand channels acts on: a selected channel's, the open popover's, or the sheet's only one.
  function groupToStack() {
    const doc = HOST.doc(), groups = doc?.kind === "schematic" ? channelGroupsOf(doc) : [];
    const owners = groups.length ? ownerMap(doc) : null;
    const own = owners && HOST.selection().map(id => owners.get(id)?.group).find(g => g?.channels.length > 1);
    return own ? own.id : groups.length && groupPopover?.groupId || (groups.length === 1 && groups[0].channels.length > 1 ? groups[0].id : "");
  }

  const FIELD_LABELS = {
    value: "Comment",
    def: "Symbol",
    parameters: "Parameters",
    paramShow: "Visible parameters",
    ref: "Designator",
    text: "Net name",
    net: "Wire net",
    pos: "Position",
    points: "Geometry",
    angle: "Rotation",
    mirror: "Mirrored",
    dnp: "DNP",
    excludeFromBOM: "Exclude from BOM"
  };

  function formatFieldValue(doc, defs, item, field, value) {
    if (value == null || value === "") return "—";
    if (field === "def") return defs?.get?.(value)?.name || String(value);
    if (field === "pos" && Array.isArray(value)) return value.map(n => A().units.value(n, HOST?.units?.() || "mm")).join(", ");
    if (field === "parameters") return Object.entries(value).map(([k, v]) => k + "=" + v).join(", ") || "—";
    return String(value);
  }

  const roleText = (group, ch) => {
    const master = group.channels.find(c => c.role === "master");
    return ch.role === "master" ? "Master" : ch.role === "linked" ? "Linked to " + (master?.label || "CH1") : "Unlinked";
  };
  // The names of an override's Reset and Push buttons say which field of which object in which channel.
  const overrideNames = (field, name, ch, masterLabel) => ({
    reset: "Reset " + field + " of " + name + " in " + ch + " to " + masterLabel,
    push: "Use " + field + " of " + name + " from " + ch + " in every channel"
  });

  async function openGroupPopover(groupId, channelId) {
    if (!HOST) return;
    const doc = HOST.doc(), project = HOST.project(), defs = HOST.defs(), cmd = WaffleProjectSession.command(HOST, {live: true});
    if (!doc || doc.kind !== "schematic") return;
    const group = channelGroupsOf(doc).find(g => g.id === groupId);
    const ch = group?.channels.find(c => c.id === channelId) || group?.channels[0];
    if (!group || !ch) { closeGroupPopover(); return; }

    closeSession();
    const reuse = groupPopover && groupPopover.docId === doc.id && groupPopover.groupId === group.id && groupPopover.card?.isConnected;
    const token = ++popoverToken;
    const opener = reuse ? groupPopover.opener : G.document.activeElement;

    const K = G.WaffleUIKit || await G.WaffleLazy?.need("WaffleUIKit");
    if (token !== popoverToken || !K || HOST.doc() !== doc || !cmd.isCurrent()) return;

    const liveGroup = channelGroupsOf(doc).find(g => g.id === groupId);
    const liveCh = liveGroup?.channels.find(c => c.id === ch.id) || liveGroup?.channels[0];
    if (!liveGroup || !liveCh) { closeGroupPopover(); return; }
    const master = liveGroup.channels.find(c => c.role === "master"), masterLabel = master?.label || "CH1";

    let card;
    if (reuse) {
      card = groupPopover.card;
      groupPopover.channelId = liveCh.id;
    } else {
      closeGroupPopover();
      popoverToken = token;
      card = K.el("section", "ui-popover sch-channels-card");
      trackModal(card);
      card.setAttribute("role", "dialog");
      activeStage().append(card);
      watchCard(card);
      groupPopover = {card, docId: doc.id, groupId: liveGroup.id, channelId: liveCh.id, opener};
    }
    card.setAttribute("aria-label", "Channels " + channelSpan(liveGroup));
    const mark = reuse ? focusMark(card) : null;
    const reopen = () => openGroupPopover(liveGroup.id, liveCh.id);

    // The group: how many channels, stacked or spread out, and how they are laid out.
    const stepper = K.stepper({
      value: liveGroup.channels.length,
      min: 2,
      max: MAX_CHANNELS,
      step: 1,
      label: "Channels",
      onChange: (v, input) => {
        const next = Math.max(2, Math.min(MAX_CHANNELS, Math.round(Number(v)) || liveGroup.channels.length));
        input.value = String(next);
        if (next === liveGroup.channels.length) return;
        const curIdx = Math.max(0, liveGroup.channels.findIndex(c => c.id === liveCh.id));
        let res = null;
        if (cmd.edit(() => {
          res = setChannelCount(HOST.project(), HOST.doc(), HOST.defs(), liveGroup.id, next);
        }, "Set channel count to " + next) === false) { input.value = String(liveGroup.channels.length); return; }
        // The engine refuses to drop a channel that has its own changes; the card says why and keeps the real
        // count. Nets that the new channels would join come first; each note is a line of its own.
        const nets = (res?.netConflicts || []).map(c => c?.name).filter(Boolean);
        const notes = [nets.length ? nameList(nets) + (nets.length === 1 ? " is" : " are") + " already used on this sheet." : "", ...sentences(res?.message)].filter(Boolean);
        if (notes.length) HOST.info(notes.join(" "));
        if (groupPopover) groupPopover.status = notes;
        if (res?.added?.length && !liveGroup.collapsed) {
          startExplosion(doc, {
            frame0: res.frameMetrics,
            channels: [{center: res.masterCenter}],
            channelItemGroups: res.added,
            additions: res.added.flatMap(g => g.items)
          });
        }
        HOST.invalidate?.();
        HOST.redrawOverlay?.();
        const nextCh = liveGroup.channels[Math.min(liveGroup.channels.length - 1, curIdx)] || liveGroup.channels[0];
        openGroupPopover(liveGroup.id, nextCh.id);
      }
    });
    const displaySeg = K.segmented([["expanded", "Expanded"], ["collapsed", "Stacked"]], {
      value: liveGroup.collapsed ? "collapsed" : "expanded",
      size: "sm",
      label: "Channel display",
      onChange: v => toggleGroupCollapse(liveGroup.id, v === "collapsed")
    });
    const layoutSeg = K.segmented([["row", "Row"], ["col", "Column"], ["grid", "Grid"]], {
      value: liveGroup.layout || "row",
      size: "sm",
      label: "Channel layout",
      onChange: v => {
        if ((liveGroup.layout || "row") === v && !liveGroup.collapsed) return;
        const wasCollapsed = !!liveGroup.collapsed;
        if (cmd.edit(() => {
          relayoutGroup(HOST.doc(), liveGroup.id, {layout: v, defs: HOST.defs()});
          if (wasCollapsed) setGroupCollapsed(HOST.doc(), liveGroup.id, false);
        }, "Change channel layout") === false) return;
        HOST.invalidate?.();
        if (wasCollapsed) {
          const animPlan = buildChannelAnimPlan(HOST.doc(), HOST.defs(), liveGroup, "explode");
          if (animPlan) startExplosion(HOST.doc(), animPlan);
        }
        HOST.redrawOverlay?.();
        reopen();
      }
    });
    const drift = driftNotes(project, defs, [doc], liveGroup);
    const status = [...(groupPopover.status || []), ...drift].map(text => warningLine(K, text));
    groupPopover.status = null;
    const sections = [K.section("Channels " + channelSpan(liveGroup), {actions: [K.closeButton(() => closeGroupPopover(true))]},
      K.propRow("Channels", stepper), ...status, K.propRow("Display", displaySeg), K.propRow("Layout", layoutSeg))];

    // The channel this card was opened for: its role, and what can change it.
    const actions = [];
    if (liveCh.role === "linked") {
      actions.push(
        K.button("Select " + masterLabel, {variant: "quiet", size: "sm", run: () => {
          if (!master) return;
          const ids = master.frameId ? [master.frameId, ...Object.values(master.members || {})] : Object.values(master.members || {});
          if (ids.length) HOST.select?.(ids, ids[0]);
          closeGroupPopover(true);
        }}),
        K.button("Unlink", {variant: "quiet", size: "sm", title: "Unlink " + liveCh.label, run: () => {
          if (cmd.edit(() => unlinkChannel(HOST.doc(), liveGroup.id, liveCh.id), "Unlink " + liveCh.label) === false) return;
          HOST.info(liveCh.label + " unlinked. Changes in " + liveCh.label + " stay in " + liveCh.label + ".");
          reopen();
        }}));
    } else if (liveCh.role === "unlinked") {
      actions.push(K.button("Relink", {variant: "quiet", size: "sm", title: "Relink " + liveCh.label + " to " + masterLabel, run: () => {
        if (cmd.edit(() => relinkChannel(HOST.project(), HOST.doc(), HOST.defs(), liveGroup.id, liveCh.id), "Relink " + liveCh.label) === false) return;
        HOST.info(liveCh.label + " relinked to " + masterLabel + ".");
        reopen();
      }}));
    }
    for (const b of actions) if (b.title) b.setAttribute("aria-label", b.title);
    const note = liveCh.role === "master" ? "Changes in " + liveCh.label + " update every linked channel."
      : liveCh.role === "unlinked" ? "Changes in " + liveCh.label + " stay in " + liveCh.label + "." : null;
    sections.push(K.section(liveCh.label + " · " + roleText(liveGroup, liveCh), {actions, note}));

    // Every override in the group, with the master's value first.
    const diffs = overrideSummary(doc).filter(d => d.group.id === liveGroup.id);
    if (diffs.length) {
      const rows = diffs.map(d => {
        const name = d.item.ref || d.masterItem.text || d.item.kind, field = FIELD_LABELS[d.field] || d.field;
        const detail = masterLabel + ": " + formatFieldValue(doc, defs, d.masterItem, d.field, d.masterValue) + " · " + d.channel.label + ": " + formatFieldValue(doc, defs, d.item, d.field, d.value);
        const names = overrideNames(field, name, d.channel.label, masterLabel);
        // A designator that already names the channel (R1_CH4) is not prefixed with it again.
        const title = (String(name).includes(d.channel.label) ? "" : d.channel.label + " · ") + name + " · " + field;
        const row = K.row({
          title,
          detail,
          reveal: false,
          actions: [
            G.WaffleUI.nativeButton("Reset", () => {
              if (cmd.edit(() => resetOverride(HOST.project(), HOST.doc(), HOST.defs(), d.item.id, d.field), "Reset override") === false) return;
              reopen();
            }, null, names.reset, {variant: "quiet", size: "sm", ariaLabel: names.reset}),
            G.WaffleUI.nativeButton("Push", () => {
              if (cmd.edit(() => pushOverrideToAll(HOST.project(), HOST.doc(), HOST.defs(), d.item.id, d.field), "Push override to all channels") === false) return;
              reopen();
            }, null, names.push, {variant: "quiet", size: "sm", ariaLabel: names.push})
          ]
        });
        row.dataset.cutTooltipHold = ""; // a hold shows a cut override (tooltip.js)
        return row;
      });
      sections.push(K.section("Overrides", {}, K.list(rows, {label: "Channel overrides"})));
    }

    card.replaceChildren(...sections);
    placeCard(card, channelAnchor(liveGroup, liveCh));
    if (mark) focusBack(card, mark);
    else if (!reuse) {
      G.WaffleSurfaceMotion?.popover?.(card, true);
      displaySeg.querySelector("[aria-checked=true]")?.focus({preventScroll: true});
    }
  }

  // Deleting or cutting objects of a linked channel: change every channel through the master, or unlink
  // this channel and change only it. Cancel has the focus, so Enter changes nothing.
  // free: what goes and what it says of the locked objects that stay (Waffle.locks.group).
  async function showDeleteGuard(doc, free, linkedOwners, {cut = false} = {}) {
    closeGroupPopover();
    if (!G.WaffleShell?.dialog || !HOST) return;
    const first = linkedOwners[0];
    const master = first.group.channels.find(c => c.role === "master"), masterLabel = master?.label || "CH1", chLabel = first.channel.label;
    const verb = cut ? "Cut" : "Delete";
    const targets = free.items, targetIds = new Set(targets.map(t => t.id));
    // Removes `gone` (ids) as one edit, after copying what is cut. What stays of the selection stays selected.
    const remove = (fn, label, gone, where = "") => {
      const chosen = [...HOST.selection()];
      if (cut) { HOST.select([...targetIds], null); HOST.act?.("copy"); }
      const done = HOST.edit(fn, label) !== false, here = new Set(HOST.doc().items.map(i => i.id));
      HOST.select(chosen.filter(id => here.has(id)), null);
      const n = gone.size, kept = done ? free.kept : "";
      if (kept || done && cut) HOST.info(n + (n === 1 ? " object " : " objects ") + (cut ? "cut" : "deleted") + where + kept);
    };
    let choice = null;
    const p = G.document.createElement("p");
    p.textContent = chLabel + " follows " + masterLabel + ". " + verb + " in every channel, or unlink " + chLabel + " and " + verb.toLowerCase() + " only here.";
    G.WaffleShell.dialog({
      title: chLabel + " is linked to " + masterLabel,
      body: [p],
      actions: [
        {label: "Cancel", role: "dismiss"},
        {label: "Unlink and " + verb.toLowerCase() + " here", role: "alternative", run: () => {
          choice = () => {
            remove(() => {
              for (const own of linkedOwners) {
                unlinkChannel(doc, own.group.id, own.channel.id);
                if (own.isFrame && own.channel.frameId && targetIds.has(own.channel.frameId)) delete own.channel.frameId;
              }
              const before = wiresBefore(doc, HOST.defs(), targets);
              doc.items = doc.items.filter(i => !targetIds.has(i.id));
              finishWires(doc, HOST.defs(), before, []);
            }, "Unlink " + chLabel + " and " + verb.toLowerCase(), targetIds);
          };
        }},
        {label: verb + " in all channels", role: "primary", run: () => {
          choice = () => {
            // A channel frame goes in every channel; any other object goes from the master and settles out of the rest.
            const dropIds = new Set();
            for (const own of linkedOwners) {
              const m = own.group.channels.find(c => c.role === "master");
              if (own.isFrame) { for (const c of own.group.channels) if (c.frameId) dropIds.add(c.frameId); }
              else if (own.masterId && m?.members?.[own.masterId]) dropIds.add(m.members[own.masterId]);
            }
            const owners = ownerMap(doc);
            for (const t of targets) {
              const o = owners.get(t.id);
              if (!o?.channel || o.channel.role !== "linked") dropIds.add(t.id);
            }
            remove(() => {
              const before = wiresBefore(doc, HOST.defs(), doc.items.filter(i => dropIds.has(i.id)));
              doc.items = doc.items.filter(i => !dropIds.has(i.id));
              finishWires(doc, HOST.defs(), before, []);
              settle(HOST.project(), doc, HOST.defs());
            }, verb + " across linked channels", dropIds, " in all channels");
          };
        }}
      ],
      onClose: () => { const run = choice; choice = null; run?.(); }
    });
  }

  // The linked channels that hold any of `targets`: their master decides what they hold.
  function linkedOwners(doc, targets) {
    if (!doc?.channelGroups?.length || !targets?.length) return [];
    const owners = ownerMap(doc), out = [];
    for (const i of targets) {
      const own = owners.get(i.id);
      if (own?.channel.role === "linked") out.push(own);
    }
    return out;
  }
  function guardDelete(doc, free, opts) {
    const owners = linkedOwners(doc, free.items);
    if (!owners.length) return false;
    showDeleteGuard(doc, free, owners, opts);
    return true;
  }

  // Properties: the channel of the selected object, its overrides and what can change them.
  function inspectItem(panel, doc, item, host) {
    if (!panel || !doc || doc.kind !== "schematic" || !item || !host?.ui) return;
    const own = findOwner(doc, item.id);
    if (!own) return;
    const {group, channel, masterId} = own, ui = host.ui, B = G.WaffleUI.nativeButton;
    const master = group.channels.find(c => c.role === "master"), masterLabel = master?.label || "CH1";
    const defs = host.defs?.();
    const stacked = group.collapsed && group.channels.length > 1;
    const sec = ui.section(panel, "Channel");
    ui.row(sec, channel.label, roleText(group, channel) + (channel.role === "master" ? " of " + plural(group.channels.length, "channel") : "") + (stacked ? " · stacked" : ""));

    const onSheet = () => [{doc, items: doc.items, fields: true}]; // a channel and the wires on it: this sheet only
    const ovrFields = channel.role === "linked" && masterId ? (channel.overrides?.[masterId] || []) : [];
    const mItem = master && masterId ? doc.items.find(i => i.id === master.members?.[masterId]) : null;
    if (ovrFields.length && mItem) {
      const list = G.document.createElement("div");
      list.className = "ui-list";
      list.setAttribute("role", "list");
      list.setAttribute("aria-label", "Overrides");
      const name = item.ref || item.text || item.kind;
      for (const f of ovrFields) {
        const field = FIELD_LABELS[f] || f, names = overrideNames(field, name, channel.label, masterLabel);
        const detail = masterLabel + ": " + formatFieldValue(doc, defs, mItem, f, readField(mItem, f));
        const row = G.document.createElement("div"), text = G.document.createElement("span"), title = G.document.createElement("span"), sub = G.document.createElement("span"), acts = G.document.createElement("span");
        row.className = "ui-row"; row.setAttribute("role", "listitem"); row.title = field + " overridden · " + detail;
        text.className = "ui-row-text"; title.className = "ui-row-title"; sub.className = "ui-row-detail"; acts.className = "ui-row-actions";
        title.textContent = field + " overridden";
        sub.textContent = detail;
        acts.append(
          B("Reset", () => host.edit(() => resetOverride(host.project(), doc, defs, item.id, f), "Reset channel override", onSheet), null, names.reset, {variant: "quiet", size: "sm", ariaLabel: names.reset}),
          B("Push", () => host.edit(() => pushOverrideToAll(host.project(), doc, defs, item.id, f), "Push override to all channels", onSheet), null, names.push, {variant: "quiet", size: "sm", ariaLabel: names.push}));
        text.append(title, sub);
        row.append(text, acts);
        list.append(row);
      }
      sec.append(list);
    }

    const actions = G.document.createElement("div");
    actions.className = "inspect-actions";
    if (channel.role === "linked") {
      if (mItem) actions.append(ui.button("Select " + masterLabel + " object", () => host.select?.([mItem.id], mItem.id)));
      actions.append(ui.button("Unlink " + channel.label, () => host.edit(() => unlinkChannel(doc, group.id, channel.id), "Unlink " + channel.label, [{doc, items: [], fields: true}])));
    } else if (channel.role === "unlinked") {
      actions.append(ui.button("Relink to " + masterLabel, () => host.edit(() => relinkChannel(host.project(), doc, defs, group.id, channel.id), "Relink " + channel.label, onSheet)));
    }
    if (group.channels.length > 1) actions.append(ui.button(group.collapsed ? "Expand channels" : "Stack channels", () => toggleGroupCollapse(group.id)));
    actions.append(ui.button("Manage channel group…", () => openGroupPopover(group.id, channel.id)));
    sec.append(actions);
  }

  // ------------------------------------------------------------------ the repeater card
  // The channels the objects belong to. Repeat as channels on one of them opens its group's card instead.
  function ownersOf(doc, items) {
    const owner = new Map();
    for (const group of channelGroupsOf(doc)) {
      for (const channel of group.channels) {
        if (channel.frameId) owner.set(channel.frameId, {group, channel});
        for (const id of Object.values(channel.members || {})) owner.set(id, {group, channel});
      }
    }
    return owner.size ? items.map(i => owner.get(i.id)).filter(Boolean) : [];
  }
  // The owner entry of the one channel group all these owners belong to, else null (none, or several groups).
  const soleOwner = owners => owners.length && owners.every(o => o.group === owners[0].group) ? owners[0] : null;
  // Whether Repeat as channels on these objects manages an existing channel group (opens its card), so its
  // menu entry and Properties button can say "Manage channel group…".
  function managesGroup(doc, defs, ids) {
    return doc?.kind === "schematic" && !!ids?.length && channelGroupsOf(doc).length > 0 && !!soleOwner(ownersOf(doc, collectSelection(doc, defs, ids).items));
  }
  // The menu label of Repeat as channels on these objects: the Edit menu here and the canvas menu (context-menu.js).
  function repeatLabel(doc, defs, ids, {frame = false} = {}) {
    return managesGroup(doc, defs, ids) ? "Manage channel group…" : frame ? "Repeat frame as channels…" : "Repeat as channels…";
  }

  // A longer prefix would crowd the channel labels on the canvas.
  const MAX_PREFIX = 12;
  // The card's choices outlast it: a card closed without repeating keeps them for the next one.
  function rememberPrefs(state) {
    for (const k of Object.keys(lastPrefs)) if (k in state) lastPrefs[k] = state[k];
  }

  function closeSession(restoreFocus = false) {
    if (!session) return;
    const s = session;
    session = null;
    s.morphTrack?.cancel?.();
    rememberPrefs(s.state);
    dismissCard(s.card);
    HOST?.redrawOverlay?.();
    if (restoreFocus) returnFocus(s.opener);
  }

  function animatePreview(s, nextPlan) {
    const prevOffsets = new Map();
    if (s.plan) {
      const curT = s.morphT ?? 1;
      for (const ch of s.plan.channels) {
        const old = s.prevOffsets?.get(ch.index) || [0, 0];
        prevOffsets.set(ch.index, [old[0] + (ch.dx - old[0]) * curT, old[1] + (ch.dy - old[1]) * curT]);
      }
    }
    s.prevOffsets = prevOffsets;
    s.plan = nextPlan;
    s.morphTrack?.cancel?.();
    const motion = M();
    if (!motion?.animate || !motion?.moves?.() || !prevOffsets.size) {
      s.morphT = 1;
      HOST?.redrawOverlay?.();
      return;
    }
    s.morphT = 0;
    s.morphTrack = motion.animate({
      duration: "fast",
      ease: "decelerate",
      kind: "travel",
      fromInput: true,
      step(e) {
        if (session !== s) return;
        s.morphT = e;
        HOST?.redrawOverlay?.();
      },
      done() {
        if (session !== s) return;
        s.morphT = 1;
        HOST?.redrawOverlay?.();
      }
    });
  }

  // The new channels that would land on other objects, or past the edge of a sheet of fixed size.
  function placementIssues(s, doc, defs, plan) {
    const key = plan.channels[0].items.map(i => i.id).join(",");
    if (s.obstacles?.key !== key) {
      const own = new Set(plan.channels[0].items.map(i => i.id));
      if (plan.sourceFrame) own.add(plan.sourceFrame.id);
      const boxes = doc.items.filter(i => !own.has(i.id)).map(i => itemBox(doc, defs, i)).filter(Boolean);
      const index = boxes.length > 16 ? WaffleSpatial.create(boxes, b => b, 25.4) : null;
      s.obstacles = {key, boxes, index};
    }
    const SA = G.WaffleSchAppearance, page = SA && !SA.isInfinite?.(doc) ? SA.pageBounds?.(doc, defs) : null;
    const overlap = [], offSheet = [], issues = new Set();
    for (const ch of plan.channels.slice(1)) {
      const r = ch.frameRect, b = [r.x, r.y, r.x + r.w, r.y + r.h];
      if (page && (b[0] < page[0] || b[1] < page[1] || b[2] > page[2] || b[3] > page[3])) { offSheet.push(ch.label); issues.add(ch.index); }
      const cands = s.obstacles.index ? s.obstacles.index.query(b) : s.obstacles.boxes;
      if (cands.some(o => o[0] < b[2] && o[2] > b[0] && o[1] < b[3] && o[3] > b[1])) { overlap.push(ch.label); issues.add(ch.index); }
    }
    return {overlap, offSheet, issues};
  }
  const nameList = names => names.length <= 3 ? names.join(", ") : names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " more";
  const sentences = text => String(text || "").replace(/\.\s+/g, ".\n").split("\n").filter(Boolean);
  // A card's warning: one note to a line, its full text in the tooltip when the card is too narrow for it (tooltip.js).
  function warningLine(K, text) { return K.statusLine(text, {tone: "warning"}); }

  // The free part of the canvas beside the repeater card, in canvas pixels.
  function freeArea() {
    const pane = activePane(), card = session?.card;
    if (!pane?.canvas) return null;
    const cr = pane.canvas.getBoundingClientRect(), kr = card?.getBoundingClientRect();
    return {pane, cr, width: kr ? Math.max(0, Math.min(cr.width, kr.left - cr.left - EDGE)) : cr.width};
  }
  function inFreeArea(box) {
    const f = freeArea();
    if (!f || !box) return true;
    const a = f.pane.view.worldToScreen([box[0], box[1]]), b = f.pane.view.worldToScreen([box[2], box[3]]);
    return Math.min(a[0], b[0]) >= 0 && Math.min(a[1], b[1]) >= 0 && Math.max(a[0], b[0]) <= f.width && Math.max(a[1], b[1]) <= f.cr.height;
  }
  // Fits the box into the free part of the canvas: widened to the card's side, so it lands beside the card.
  function fitBeside(box) {
    const f = freeArea();
    if (!f || !box) return;
    const share = f.cr.width ? Math.max(0.3, Math.min(1, f.width / f.cr.width)) : 1, z = [...box];
    if (share < 0.9) {
      const w = Math.max(z[2] - z[0], (z[3] - z[1]) * f.cr.width * share / Math.max(1, f.cr.height));
      z[0] = (z[0] + z[2]) / 2 - w / 2;
      z[2] = z[0] + w / share;
    }
    HOST.zoomTo?.(z, {margin: 0.14});
  }

  async function openDialog(seedIdsOverride) {
    if (!HOST) return;
    let doc = HOST.doc(), project = HOST.project(), defs = HOST.defs();
    const cmd = WaffleProjectSession.command(HOST, {live: true}), focusMoved = HOST.watchFocus();
    if (!doc || doc.kind !== "schematic") { HOST.info("Open a schematic sheet to repeat channels."); return; }

    const seedIds = seedIdsOverride || HOST.selection?.() || [];
    if (!seedIds.length) {
      startPicker();
      return;
    }

    stopPicker(false);
    stopExplosion();
    closeSession();
    ensureRenderer();
    const opener = G.document.activeElement;

    const [K] = await Promise.all([
      G.WaffleUIKit ? Promise.resolve(G.WaffleUIKit) : G.WaffleLazy?.need("WaffleUIKit"),
      !G.WaffleMotion ? G.WaffleLazy?.need("WaffleMotion").catch(() => null) : Promise.resolve(),
      !G.WaffleSurfaceMotion ? G.WaffleLazy?.need("WaffleSurfaceMotion").catch(() => null) : Promise.resolve()
    ]);
    if (!K || HOST.doc() !== doc || !cmd.isCurrent()) return;

    const unit = HOST.units?.() || "mm";
    const U = A().units;
    const initialCollect = collectSelection(doc, defs, seedIds, {includeAttached: false});
    if (!initialCollect.items.length) {
      startPicker();
      return;
    }
    // A selection inside one channel group opens that group's card instead.
    const owners = ownersOf(doc, initialCollect.items), owner = soleOwner(owners);
    if (owner) {
      openGroupPopover(owner.group.id, owner.channel.id);
      return;
    }
    if (owners.length) {
      HOST.info("Selection overlaps an existing channel group. Click its channel pill to manage or unlink it.");
      return;
    }
    const autoAttach = initialCollect.attachedIds.length > 0 && !initialCollect.items.some(i => i.kind === "wire");

    const state = {
      seedIds: [...seedIds],
      count: lastPrefs.count,
      prefix: lastPrefs.prefix,
      layout: lastPrefs.layout,
      gap: defaultGap(doc),
      designatorMode: lastPrefs.designatorMode,
      netMode: lastPrefs.netMode,
      wrapFrames: lastPrefs.wrapFrames,
      fitView: lastPrefs.fitView,
      includeAttached: autoAttach || lastPrefs.includeAttached,
      sharedNets: new Set()
    };

    // The body is a form, so Enter in a field repeats: WaffleNumericFields submits the form after it takes a typed count.
    const form = K.el("form", "sch-channels-body");
    form.noValidate = true;
    form.addEventListener("submit", e => { e.preventDefault(); commit(); });

    // The numeric field (WaffleNumericFields) rejects a count out of range and marks the field invalid;
    // Repeat stays disabled until the field holds a count it accepted.
    const countStepper = K.stepper({
      value: state.count, min: 2, max: MAX_CHANNELS, step: 1, label: "Channels",
      onChange: (v, input) => {
        const n = Math.max(2, Math.min(MAX_CHANNELS, Math.round(Number(v)) || state.count));
        input.value = String(n);
        state.count = n;
        recompute();
      }
    });
    const countInvalid = () => countStepper.input.getAttribute("aria-invalid") === "true";
    new MutationObserver(() => { goBtn.disabled = countInvalid() || !session?.plan; }).observe(countStepper.input, {attributes: true, attributeFilter: ["aria-invalid"]});
    const prefixInput = K.field({
      value: state.prefix,
      placeholder: "CH",
      label: "Channel prefix",
      onInput: v => {
        const cleaned = cleanPrefix(v);
        if (cleaned !== state.prefix) { state.prefix = cleaned; renderNets(); recompute(); }
      }
    });
    prefixInput.maxLength = MAX_PREFIX;
    const layoutSeg = K.segmented([["row", "Row"], ["col", "Column"], ["grid", "Grid"]], {
      value: state.layout,
      size: "sm",
      label: "Channel layout",
      onChange: v => { state.layout = v; recompute(); }
    });
    // A text field with unit parsing, so any unit and number is accepted without a step mismatch.
    const gapField = K.field({
      value: String(U.value(state.gap, unit)),
      unit,
      label: "Gap between channels",
      onInput: v => {
        const parsed = U.parse(v, unit);
        if (Number.isFinite(parsed) && parsed >= 0) { state.gap = parsed; recompute(); }
      }
    });
    gapField.querySelector("input").addEventListener("change", e => {
      const parsed = U.parse(e.target.value, unit);
      if (Number.isFinite(parsed) && parsed >= 0) e.target.value = String(U.value(parsed, unit));
    });
    const refSelect = K.select([
      ["suffix", "Suffix (R1_CH1…)"],
      ["index", "Index (R101, R201…)"],
      ["sequence", "Sequential (R1, R2…)"]
    ], {
      value: state.designatorMode,
      label: "Designator naming",
      onChange: v => { state.designatorMode = v; recompute(); }
    });
    const netModeSelect = K.select([
      ["per-channel", "Per channel (_CH1…)"],
      ["indexed", "Indexed (1, 2…)"],
      ["shared", "Keep all shared"]
    ], {
      value: state.netMode,
      label: "Net naming",
      onChange: v => { state.netMode = v; renderNets(); recompute(); }
    });
    const netChips = K.chips([], "Nets shared across channels");
    const netNote = K.el("p", "ui-section-note");
    // Options applied with Repeat: checkboxes that say what they do.
    const attachCount = initialCollect.attachedIds.length;
    const options = [
      ...attachCount ? [K.checkbox("Include " + plural(attachCount, "attached wire or label", "attached wires and labels"), {checked: state.includeAttached,
        onChange: on => { state.includeAttached = on; renderNets(); recompute(); }})] : [],
      K.checkbox("Wrap each channel in a frame", {checked: state.wrapFrames, onChange: on => { state.wrapFrames = on; recompute(); }}),
      K.checkbox("Fit the view to the channels after repeating", {checked: state.fitView, onChange: on => { state.fitView = on; }})
    ];

    const summary = K.statusLine("");
    // The warnings, one to a line above the footer: nets the channels would join first, as they change the circuit.
    const warnings = K.el("div");
    const goBtn = K.button("Repeat", {variant: "primary", run: () => commit()});

    // A popover that commits: its head with Show all channels and the ×, which cancel as Escape does; the body
    // scrolls when the stage is short, and the warnings, the count and Repeat stay in view below it.
    form.append(K.propRow("Channels", countStepper), K.propRow("Prefix", prefixInput), K.propRow("Layout", layoutSeg),
      K.propRow("Gap", gapField), K.propRow("Designators", refSelect),
      K.section("Nets", {}, K.propRow("Naming", netModeSelect), netChips, netNote),
      K.section("Options", {}, ...options));
    const card = K.popover({title: "Repeat as channels", body: [form, warnings], status: summary, actions: [goBtn], opener,
      headActions: [K.iconButton("fit", "Show all channels", {size: "sm", run: () => fitBeside(session?.plan?.bounds)})], onClose: () => closeSession(true)});
    card.classList.add("sch-channels-card");
    trackModal(card);
    activeStage().append(card);

    session = {docId: doc.id, card, state, opener, plan: null, prevOffsets: null, morphT: 1, morphTrack: null, issues: null, obstacles: null, follow};

    // The same project shown again (cancel(replaced)): the card reads its sheet again, with the objects it repeats
    // that are still there. Returns false when the sheet or all of them are gone.
    function follow() {
      const d = HOST.doc();
      if (d?.id !== doc.id) return false;
      const have = new Set(d.items.map(i => i.id)), seeds = state.seedIds.filter(id => have.has(id));
      if (!seeds.length) return false;
      doc = d; project = HOST.project(); defs = HOST.defs(); state.seedIds = seeds; session.obstacles = null;
      renderNets();
      recompute();
      return true;
    }

    function showSummary(text, tone) {
      summary.querySelector(".ui-status-text").textContent = text;
      if (tone) summary.dataset.tone = tone;
      else delete summary.dataset.tone;
    }

    function renderNets() {
      const col = collectSelection(doc, defs, state.seedIds, {includeAttached: state.includeAttached});
      const info = analyzeSelection(doc, defs, col.items);
      const perChannel = info.nets.length > 0 && state.netMode !== "shared";
      netChips.replaceChildren(...(perChannel ? info.nets.map(n => {
        const isShared = state.sharedNets.has(n.name);
        return K.chip(n.name + " · " + (isShared ? "shared" : state.prefix + "n"), {
          pressed: !isShared,
          title: isShared ? "Shared by every channel. Press to give each channel its own." : "Each channel has its own. Press to share it across channels.",
          onToggle: on => {
            if (on) state.sharedNets.delete(n.name);
            else state.sharedNets.add(n.name);
            renderNets();
            recompute();
          }
        });
      }) : []));
      netChips.hidden = !perChannel;
      netNote.textContent = info.powerNets.length ? "Power nets stay shared: " + info.powerNets.join(", ") + "."
        : perChannel ? "Press a net to share it across channels." : "";
      netNote.hidden = !netNote.textContent;
    }

    function recompute() {
      if (!session) return;
      let plan;
      try {
        plan = buildPlan(project, doc, defs, state.seedIds, state);
      } catch (e) {
        showSummary(e.message, "danger");
        warnings.replaceChildren();
        goBtn.disabled = true;
        return;
      }
      const added = plan.analysis.parts.length * (plan.count - 1);
      showSummary(plural(plan.count, "channel") + " · +" + (added ? plural(added, "part") : plural(plan.additions.length, "object")));
      const {overlap, offSheet, issues} = placementIssues(session, doc, defs, plan);
      const netNames = (plan.netConflicts || []).map(c => typeof c === "string" ? c : c?.name ?? c?.net).filter(Boolean);
      const notes = [
        netNames.length && (netNames.length === 1 ? netNames[0] + " is" : nameList(netNames) + " are") + " already used on this sheet.",
        overlap.length && nameList(overlap) + " would overlap other objects.",
        offSheet.length && nameList(offSheet) + " would run off the sheet."
      ].filter(Boolean);
      if (notes.join("\n") !== [...warnings.children].map(n => n.textContent).join("\n")) warnings.replaceChildren(...notes.map(text => warningLine(K, text)));
      session.issues = issues;
      goBtn.textContent = "Repeat " + plural(plan.count, "channel");
      goBtn.disabled = countInvalid();
      animatePreview(session, plan);
    }

    function commit() {
      const plan = session?.plan;
      if (!plan || goBtn.disabled || countInvalid()) return;
      const fitBounds = state.fitView ? plan.bounds : null;
      const touched = [...plan.sourceUpdates.map(u => u.item), ...plan.additions];

      let result;
      const ok = cmd.edit(() => {
        result = applyPlan(HOST.project(), HOST.doc(), plan, {defs: HOST.defs()});
      }, "Repeat " + plural(plan.count, "channel"), () => [...touched, ...(result?.wired || [])]);
      if (ok === false) return;
      closeSession(true);

      if (result?.allIds?.length) HOST.select?.(result.allIds, result.allIds[0]);
      if (fitBounds) HOST.zoomTo?.(fitBounds, {margin: 0.14});
      startExplosion(doc, plan);
      const hasPcb = HOST.project()?.documents?.some(d => d.kind === "pcb");
      HOST.info("Created " + plural(plan.count, "channel") + " (" + plan.channels.map(c => c.label).join(", ") + ")." + (hasPcb ? " Update PCB will create channel rooms for Copy room formats." : ""));
    }

    // Enter repeats from any field, as the Repeat button does.
    card.addEventListener("keydown", e => {
      if (e.key !== "Enter" || e.target?.closest?.("button,select")) return;
      e.preventDefault();
      commit();
    });

    renderNets();
    recompute();
    // Placed at its full height, with the summary and any warnings in it.
    placeCard(card);
    watchCard(card);
    if (session.plan && !inFreeArea(session.plan.bounds)) fitBeside(session.plan.bounds);
    G.WaffleSurfaceMotion?.popover?.(card, true);
    if (focusMoved()) return;
    countStepper.input.focus({preventScroll: true});
    countStepper.input.select();
  }

  // ------------------------------------------------------------------ pointer & keyboard wiring
  function install(host) {
    HOST = host;
    host.registerAction("sch-repeat-channels", () => openDialog());
    host.registerAction("sch-toggle-channel-collapse", () => toggleGroupCollapse(groupToStack()));

    if (unbindEvents) return;
    const NC = G.WaffleNavCommon;
    // follow: a replace of the same project (followReplace, from cancel(replaced)). The picker, the repeater and the
    // group card follow it onto the new project, else they end.
    const onDocChange = follow => {
      if (follow) {
        if (picker && picker.docId !== host.currentId?.()) stopPicker(false);
        else if (picker) { markPicker(); updatePickerHits(); }
        if (session && !session.follow()) closeSession();
        if (groupPopover && groupPopover.docId !== host.currentId?.()) closeGroupPopover(); // (else the change after it reopens it)
      } else {
        if (picker) stopPicker(false);
        if (session) closeSession();
        closeGroupPopover();
      }
      hoveredPillKey = null;
      lastPillBoxes = [];
      stopExplosion();
      const d = host.doc?.();
      if (d?.kind === "schematic" && channelGroupsOf(d).length) ensureRenderer();
    };
    const refreshBaselines = () => {
      groupBaselines.clear();
      for (const d of host.project?.()?.documents || []) {
        if (d?.kind !== "schematic" || !d.channelGroups?.length) continue;
        const [byId, ids] = docIndex(d);
        for (const g of d.channelGroups) readBaseline(d, g, byId, ids);
      }
    };
    const onChange = info => {
      if (info?.source === "undo") { stopExplosion(); refreshBaselines(); }
      if (groupPopover?.groupId) openGroupPopover(groupPopover.groupId, groupPopover.channelId);
    };
    // The Edit menu entry says what it does to the selection, as the canvas menu and Properties do.
    let labelQueued = false;
    const syncMenuLabel = () => {
      if (labelQueued) return;
      labelQueued = true;
      queueMicrotask(() => {
        labelQueued = false;
        NC?.setMenuLabel?.("sch-repeat-channels", repeatLabel(host.doc?.(), host.defs?.(), host.selection?.()));
      });
    };
    const offDoc = host.on?.("document", () => { onDocChange(); syncMenuLabel(); });
    const offChg = host.on?.("change", info => { onChange(info); syncMenuLabel(); });
    // A replace of the same project (a workspace window's refresh after every edit, a History branch switch, Save
    // As reopening its folder) keeps them, as it keeps Lasso, Annotate and the tool surfaces (#381): the editor's
    // reset after it calls cancel(replaced) once that project is current (a branch switch announces its replace
    // before), and they follow it there. Another project ends them here, before that reset.
    const offRep = host.on?.("replace", replaced => {
      if (!replaced?.sameProject) {
        onDocChange();
        refreshBaselines();
      }
      syncMenuLabel();
    });
    followReplace = () => { refreshBaselines(); onDocChange(true); };
    host.on?.("selection", syncMenuLabel);
    refreshBaselines();
    onDocChange();
    syncMenuLabel();

    if (typeof window !== "undefined") {
      const pillAt = e => {
        const pane = activePane(), d = HOST?.doc?.();
        if (!pane || e.target !== pane.canvas || !d || !lastPillBoxes.length) return null;
        const r = pane.canvas.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        const touch = e.pointerType === "touch";
        const padX = touch ? 12 : 2, padY = touch ? 13 : 2;
        return lastPillBoxes.find(p => p.docId === d.id && sx >= p.rect[0] - padX && sx <= p.rect[0] + p.rect[2] + padX && sy >= p.rect[1] - padY && sy <= p.rect[1] + p.rect[3] + padY) || null;
      };
      const onDown = e => {
        const pane = activePane(), onCanvas = !!pane && e.target === pane.canvas;
        if (onCanvas && explosion && !explosion.reduced) stopExplosion();
        const pill = pillAt(e), openCard = groupPopover?.card || session?.card;
        const took = NC.press(HOST, e, pill && (() => {
          if (pill.action === "toggle-collapse") toggleGroupCollapse(pill.groupId);
          else openGroupPopover(pill.groupId, pill.channelId);
        }));
        if (took) return;
        if (openCard && !insideCard(openCard, e.target)) {
          // A press that pans or zooms the canvas (another button, touch, the Pan tool or its key) leaves the card open.
          const panning = onCanvas && (HOST.panHeld?.() || e.button !== 0 || e.pointerType === "touch" || HOST.tool?.() === "pan");
          if (!panning) {
            if (groupPopover) closeGroupPopover();
            if (session) closeSession();
          }
        }
      };
      // Hovering a pill outlines it; the pointer stays the arrow (only links use the hand).
      const onMove = e => {
        if (!picker && !groupPopover) {
          const nextKey = e.pointerType !== "touch" && pillAt(e)?.key || null;
          if (nextKey !== hoveredPillKey) {
            hoveredPillKey = nextKey;
            HOST.redrawOverlay?.();
          }
        }
      };
      // Escape closes a card. An open option list or a dialog takes its own Escape first.
      const onKey = e => {
        if (e.key !== "Escape" || G.WaffleSelectPopup?.isOpen?.() || e.target?.closest?.("dialog[open]")) return;
        if (session) { e.preventDefault(); e.stopPropagation(); closeSession(true); }
        else if (groupPopover) { e.preventDefault(); e.stopPropagation(); closeGroupPopover(true); }
        else if (explosion) { stopExplosion(); }
      };
      window.addEventListener("pointerdown", onDown, true);
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("keydown", onKey, true);
      unbindEvents = () => {
        offDoc?.(); offChg?.(); offRep?.(); followReplace = null;
        window.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("keydown", onKey, true);
      };
    }
  }

  function cancel(replaced) {
    if (replaced?.sameProject && followReplace) { followReplace(); return; }
    if (picker) stopPicker(false);
    if (session) closeSession();
    closeGroupPopover();
    stopExplosion();
  }

  const boot = () => G.WaffleNavCommon?.ready?.(install);
  if (G.WaffleNavCommon) boot();
  else if (G.document?.addEventListener) G.document.addEventListener("DOMContentLoaded", boot, {once: true});

  WaffleKernelHost.when("model", W => W.registerValidator("schChannels", {
    document(d, {invalid, lenient}) { if (!lenient && d.channelGroups != null) validateGroups(d.channelGroups, invalid); }
  }), "validator:schChannels");

  return Object.freeze({
    collectSelection,
    analyzeSelection,
    formatLabel,
    defaultGap,
    buildPlan,
    applyPlan,
    validateGroups,
    channelGroupsOf,
    findOwner,
    allInlineChannels,
    resolveChannelForPart,
    prepareSettle,
    inStep,
    outOfStep,
    driftNotes,
    reconcileArrived,
    deriveChannelRef,
    masterChannelRef,
    annotateInfo,
    swapPeers,
    captureBaselines,
    settle,
    itemOverrides,
    overrideSummary,
    resetOverride,
    pushOverrideToAll,
    unlinkChannel,
    relinkChannel,
    setChannelCount,
    relayoutGroup,
    setGroupCollapsed,
    toggleGroupCollapse,
    groupToStack,
    hiddenItems,
    hiddenIds,
    openGroupPopover,
    managesGroup,
    repeatLabel,
    linkedOwners,
    guardDelete,
    inspectItem,
    open: openDialog,
    startPicker,
    explode: startExplosion,
    cancel,
    active: () => !!(picker || session || groupPopover),
    exploding: () => !!explosion,
    install
  });
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleSchChannels;
