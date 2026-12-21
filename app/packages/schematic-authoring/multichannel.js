"use strict";
// Multichannel design: one schematic sheet instantiated several times, each instance a
// channel with its own designators, nets, board footprints and room.
//
// Channels come from the sheet hierarchy (hierarchy.js):
//   - a sheet symbol named Repeat(CH,1,4) (or with symbol.repeat) instantiates its child
//     sheet once per channel, labelled CH1..CH4;
//   - several sheet symbols pointing at one child sheet are one channel each, labelled by
//     the symbol's name (U_AmpL, U_AmpR -> U_AmpL, U_AmpR).
// decorate() runs on the hierarchy's instance list (hierarchy.js calls it) and gives every
// instance inside a channel a suffix (_CH1, _U_AmpL_CH2 when nested), a channelScope (the
// innermost channel's instance id) and a designator(part) function following the project's
// channel naming:
//   project.multichannel = {naming:"suffix"|"index"|"custom", template?, digits?, margin?}
//     suffix  R1 -> R1_CH1, R1_CH2 (default; the hierarchy's own convention)
//     index   R1 -> R101, R201 (prefix, channel index, number padded to `digits`)
//     custom  template with {ref} {prefix} {num} {num0} {gate} {ch} {path} {n} {alpha}
// Net labels inside a channel name per-channel nets in every net identifier scope; ports
// and power ports stay shared (hierarchy.js applies channelScope).
//
// Board side: each channel's footprints are separate board parts linked to the schematic
// part and the sheet instance:
//   part.link = schematicLink + "@" + instanceId, part.sourceLink = schematicLink,
//   part.channel = channelScope (the room's channel)
// Inline channel groups (channels.js, repeated on one sheet; inlineChannels()) reach the board
// through ECO: each copy is its own schematic part, so its footprint keeps a plain link and
// carries part.channel and part.channelGroup; its room carries the same two.
// syncPlan()/applySync() add missing channel footprints with their nets, update
// designators, values and nets, and create one room per channel (rooms.js).
// replicatePlan()/applyReplicate() copy a reference room's placement and routing to the
// other rooms of the same sheet (Altium's Copy Room Formats), as one edit, turned and mirrored
// per room as its outline shows or as the caller gives (detectTurn).
// sheetParts(), ercParts() and netlist() give ECO, ERC, BOM and the netlist the expanded
// channels. Everything except the dialogs is DOM-free and runs headless.
if (!globalThis.WaffleSpatial && typeof require === "function") require("../../kernel/model/spatial.js");
globalThis.WaffleMultichannel = (() => {
  const A = () => globalThis.Waffle, H = () => globalThis.WaffleHierarchy, R = () => globalThis.WaffleRooms, PE = () => globalThis.WafflePCBEdit;
  const NAMING = {suffix:"Designator then channel (R1_CH1)", index:"Channel index then number (R101, R201)", custom:"Custom template"};
  const natural = new Intl.Collator("en", {numeric:true}).compare;
  const isPart = i => i.kind === "part";
  const plural = (n, one, many = one + "s") => globalThis.WaffleI18n?.plural?.(n, one, many) ?? n + " " + (n === 1 ? one : many);
  // Every inline channel as {doc, group, channel, name}. name is the channel's room name: the sheet
  // and the channel label, with the group's number on the sheet when an earlier group there uses the
  // same prefix (so two groups, or a group beside a Repeat sheet, never share a room name).
  function inlineChannels(project) {
    const out = [];
    for (const doc of project?.documents || []) {
      if (doc.kind !== "schematic" || !Array.isArray(doc.channelGroups)) continue;
      doc.channelGroups.forEach((group, k) => {
        const tag = doc.channelGroups.slice(0, k).some(g => g.prefix === group.prefix) ? " (group " + (k + 1) + ")" : "";
        for (const channel of group.channels || []) out.push({doc, group, channel, name:doc.name + " " + channel.label + tag});
      });
    }
    return out;
  }

  // The inline channel groups an edit made outside the editor leaves out of step. The editor keeps a
  // group's linked channels in step with its Master as part of every edit (channels.js, settle). The MCP
  // server, scripts and merges do not run that step, and a later edit in the editor compares with the design
  // as it then is, so it never copies the change over. changes: [{document, id, value?}], the items an edit
  // set or removed by id, and the items it added (value: the new item).
  // -> [{document, sheet, master, channels: [linked labels], edited: [labels of the channels changed]}]
  function unsettled(project, changes) {
    const out = [], at = i => Array.isArray(i?.points) ? i.points[0] : [i?.x, i?.y];
    for (const doc of project?.documents || []) {
      if (doc.kind !== "schematic" || !Array.isArray(doc.channelGroups) || !doc.channelGroups.length) continue;
      const mine = changes.filter(c => c.document === doc.id);
      if (!mine.length) continue;
      const byId = new Map(doc.items.map(i => [i.id, i])), ids = new Set(mine.map(c => c.id));
      const inside = (frame, p) => !!frame && p?.[0] >= frame.x && p[0] <= frame.x + frame.w && p[1] >= frame.y && p[1] <= frame.y + frame.h;
      for (const group of doc.channelGroups) {
        const tied = (group.channels || []).filter(c => c.role === "master" || c.role === "linked"), master = tied.find(c => c.role === "master");
        if (!master || tied.length < 2) continue;
        const edited = tied.filter(c => c.frameId && ids.has(c.frameId) || Object.values(c.members || {}).some(id => ids.has(id)) ||
          mine.some(m => m.value && inside(byId.get(c.frameId), at(m.value))));
        if (edited.length) out.push({document:doc.id, sheet:doc.name, master:master.label, channels:tied.filter(c => c !== master).map(c => c.label), edited:edited.map(c => c.label)});
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ settings
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  function cleanOverrides(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out = {};
    for (const [instId, map] of Object.entries(raw)) {
      if (!instId || FORBIDDEN_KEYS.has(instId) || !map || typeof map !== "object" || Array.isArray(map)) continue;
      const inner = {};
      for (const [k, v] of Object.entries(map)) {
        if (!k || FORBIDDEN_KEYS.has(k) || typeof v !== "string") continue;
        const ref = v.trim();
        if (ref && ref.length <= 64) inner[k] = ref;
      }
      if (Object.keys(inner).length) out[instId] = inner;
    }
    return out;
  }
  function settings(project) {
    const raw = project?.multichannel || {};
    const template = typeof raw.template === "string" && /\{(ref|num|num0)\}/.test(raw.template) ? raw.template : "{ref}_{path}";
    return {naming:Object.hasOwn(NAMING, raw.naming) ? raw.naming : "suffix", template,
      digits:Number.isInteger(raw.digits) && raw.digits >= 1 && raw.digits <= 4 ? raw.digits : 2,
      margin:typeof raw.margin === "number" && raw.margin >= 0 && raw.margin <= 50 ? raw.margin : 1,
      overrides:cleanOverrides(raw.overrides)};
  }
  // lenient: a file from a newer version (model.js): an unknown naming scheme is kept as written and
  // channels are named with the default (settings()) until that version opens the file again.
  function validate(v, lenient) {
    const bad = () => {throw Error("This file is not a supported Waffle project.");};
    if (!v || typeof v !== "object" || Array.isArray(v)) bad();
    if (v.naming != null && !Object.hasOwn(NAMING, v.naming) && !(lenient && typeof v.naming === "string" && v.naming.length <= 64)) bad();
    if (v.template != null && (typeof v.template !== "string" || v.template.length > 80 || !/\{(ref|num|num0)\}/.test(v.template))) bad();
    if (v.digits != null && !(Number.isInteger(v.digits) && v.digits >= 1 && v.digits <= 4)) bad();
    if (v.margin != null && !(typeof v.margin === "number" && v.margin >= 0 && v.margin <= 50)) bad();
    if (v.overrides != null) {
      if (typeof v.overrides !== "object" || Array.isArray(v.overrides)) bad();
      for (const [instId, map] of Object.entries(v.overrides)) {
        if (!instId || FORBIDDEN_KEYS.has(instId) || !map || typeof map !== "object" || Array.isArray(map)) bad();
        for (const [k, ref] of Object.entries(map)) {
          if (!k || FORBIDDEN_KEYS.has(k) || typeof ref !== "string" || !ref.trim() || ref.length > 64) bad();
        }
      }
    }
    return v;
  }
  // The stored form keeps only what differs from the defaults.
  function store(project, value) {
    const s = {...settings({multichannel:value})}, was = project.multichannel && typeof project.multichannel === "object" ? project.multichannel : {};
    // Settings a newer Waffle stored (other keys, a naming scheme this build doesn't know) stay as they are.
    const out = Object.fromEntries(Object.entries(was).filter(([k]) => !["naming", "template", "digits", "margin", "overrides"].includes(k)));
    if (typeof was.naming === "string" && !Object.hasOwn(NAMING, was.naming) && (value?.naming == null || value.naming === was.naming || value.naming === settings(project).naming)) { out.naming = was.naming; if (was.template != null) out.template = was.template; }
    else if (s.naming !== "suffix") out.naming = s.naming;
    if (s.naming === "custom" && out.naming === "custom") out.template = s.template;
    if (s.digits !== 2) out.digits = s.digits;
    if (s.margin !== 1) out.margin = s.margin;
    const ov = value && Object.hasOwn(value, "overrides") ? cleanOverrides(value.overrides) : cleanOverrides(was.overrides);
    if (Object.keys(ov).length) out.overrides = ov;
    if (Object.keys(out).length) project.multichannel = out; else delete project.multichannel;
    return out;
  }
  const overrideKey = part => typeof part === "string" ? part : (part?.link || part?.id || "");
  const pick = (...vals) => vals.map(v => typeof v === "string" ? v.trim() : "").find(Boolean) || "";
  function overrideOf(project, inst, part) {
    const instId = typeof inst === "string" ? inst : inst?.id;
    if (!instId || !part) return "";
    const map = project?.multichannel?.overrides?.[instId];
    const ir = part.instanceRefs && typeof part.instanceRefs === "object" ? part.instanceRefs : null;
    return pick(
      typeof part === "string" && map?.[part],
      part.link && map?.[part.link],
      part.id && map?.[part.id],
      ir?.[instId],
      inst?.symbol?.id && ir?.[inst.symbol.id]
    );
  }
  function formulaDesignator(project, part, inst) {
    return designator(settings(project), part?.ref, inst);
  }
  function setOverride(project, instOrId, partOrKey, ref) {
    const instId = typeof instOrId === "string" ? instOrId : instOrId?.id;
    const key = overrideKey(partOrKey);
    if (!instId || !key || FORBIDDEN_KEYS.has(instId) || FORBIDDEN_KEYS.has(key)) return false;
    const ov = cleanOverrides(project.multichannel?.overrides);
    const trimmed = typeof ref === "string" ? ref.trim() : "";
    const existing = ov[instId] ? {...ov[instId]} : {};
    if (trimmed) {
      existing[key] = trimmed;
      if (typeof partOrKey === "object" && partOrKey?.link && partOrKey?.id && partOrKey.id !== key) delete existing[partOrKey.id];
      ov[instId] = existing;
    } else {
      delete existing[key];
      if (typeof partOrKey === "object" && partOrKey?.id) delete existing[partOrKey.id];
      if (Object.keys(existing).length) ov[instId] = existing;
      else delete ov[instId];
    }
    store(project, {...(project.multichannel || {}), overrides: ov});
    return true;
  }
  function clearOverrides(project, instId = null) {
    if (!project?.multichannel?.overrides) return 0;
    const ov = cleanOverrides(project.multichannel.overrides);
    let removed = 0;
    if (instId) {
      removed = Object.keys(ov[instId] || {}).length;
      delete ov[instId];
    } else {
      for (const m of Object.values(ov)) removed += Object.keys(m).length;
    }
    if (removed) store(project, {...(project.multichannel || {}), overrides: instId ? ov : {}});
    return removed;
  }
  function overrideRows(project, insts = instances(project).instances) {
    decorate(project, insts);
    const out = [];
    for (const inst of insts) {
      if (!inst.suffix) continue;
      for (const part of inst.doc.items) {
        if (!isPart(part)) continue;
        const formula = formulaDesignator(project, part, inst);
        const override = overrideOf(project, inst, part);
        out.push({
          instanceId: inst.id,
          channel: inst.suffix.slice(1),
          sheetId: inst.doc.id,
          sheetName: inst.doc.name,
          partId: part.id,
          partKey: overrideKey(part),
          logicalRef: part.ref,
          formula,
          override,
          effective: override || formula
        });
      }
    }
    return out.sort((a, b) => natural(a.channel, b.channel) || natural(a.logicalRef, b.logicalRef));
  }

  // ------------------------------------------------------------------ naming
  const clean = s => String(s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  function alpha(n) {let s = ""; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s;}
  function designator(cfg, ref, inst) {
    ref = String(ref ?? "");
    if (!inst?.suffix) return ref;
    const m = /^([A-Za-z_]*?)(\d+)([A-Za-z]*)$/.exec(ref);
    if (!m || cfg.naming === "suffix") return ref + inst.suffix;
    const n = inst.ordinal || 1, num = m[2], num0 = num.padStart(cfg.digits, "0");
    if (cfg.naming === "index") return m[1] + n + num0 + m[3];
    const tokens = {ref, prefix:m[1], num, num0, gate:m[3], ch:inst.channelLabel || "", path:inst.suffix.slice(1), n:String(n), alpha:alpha(n)};
    return cfg.template.replace(/\{(\w+)\}/g, (x, k) => tokens[k] ?? x);
  }
  // Called by WaffleHierarchy.instances on its preorder instance list (parents first).
  function decorate(project, insts) {
    if (!Array.isArray(insts) || insts.mcDecorated) return insts;
    const cfg = settings(project), byDoc = new Map();
    for (const i of insts) {if (!byDoc.has(i.doc.id)) byDoc.set(i.doc.id, []); byDoc.get(i.doc.id).push(i);}
    for (const list of byDoc.values()) {
      // Several sheet symbols on one child sheet: each symbol is a channel.
      const symbols = new Set(list.map(i => i.symbol?.id).filter(Boolean));
      if (symbols.size > 1) {
        const used = new Set();
        list.forEach((i, k) => {
          if (i.channel || !i.symbol) return;
          let label = clean(i.symbol.name) || "CH" + (k + 1);
          if (used.has(label)) {let n = 2; while (used.has(label + "_" + n)) n++; label += "_" + n;}
          used.add(label); i.mcLabel = label;
        });
      }
      list.forEach((i, k) => {i.ordinal = k + 1;});
    }
    for (const i of insts) {
      const own = i.channel ? i.channel.label : i.mcLabel || "";
      i.channelLabel = own || null;
      i.suffix = (i.parent?.suffix || "") + (own ? "_" + own : "");
      i.channelScope = own ? i.id : i.parent?.channelScope || "";
      i.designator = i.suffix ? part => overrideOf(project, i, part) || designator(cfg, part.ref, i) : null;
    }
    Object.defineProperty(insts, "mcDecorated", {value:true});
    return insts;
  }
  function instances(project) {
    const r = H().instances(project);
    decorate(project, r.instances);
    return r;
  }
  const hasChannels = insts => insts.some(i => i.suffix);
  const chLink = (link, inst) => link && inst?.suffix ? link + "@" + inst.id : link;
  const baseLink = link => typeof link === "string" ? link.split("@")[0] : link;
  // Channels: instances that are themselves a channel (Repeat or a shared child sheet).
  function channels(project, insts = instances(project).instances) {
    decorate(project, insts);
    return insts.filter(i => i.channelLabel).map(i => ({id:i.id, label:i.suffix.slice(1), sheet:i.doc.id, sheetName:i.doc.name,
      ordinal:i.ordinal, symbol:i.symbol?.name || "", instance:i}));
  }

  // ------------------------------------------------------------------ expanded parts
  // A view of a schematic part as one channel's component: ref and link are the channel's,
  // every other field reads and writes the schematic part.
  function virtual(part, inst, project) {
    if (!inst?.suffix) return part;
    const ref = inst.designator(part), link = chLink(part.link, inst);
    return new Proxy(A().partParameters.appliedChannel(project, part, link), {
      get(t, k) {return k === "ref" ? ref : k === "link" ? link : k === "mcInstance" ? inst : k === "mcSource" ? t : k === "channel" ? inst.channelScope : t[k];},
      set(t, k, v) {if (k !== "ref" && k !== "link") t[k] = v; return true;}
    });
  }
  // The parts of one sheet across all its instances, or null when the sheet is not part
  // of a channel (callers then use the sheet's own parts).
  function sheetParts(project, sheet, hier) {
    const all = decorate(project, hier?.instances || H()?.instances(project).instances || []);
    const insts = all.filter(i => i.doc === sheet || i.doc.id === sheet.id);
    if (!insts.some(i => i.suffix)) return null;
    const parts = sheet.items.filter(isPart), out = [];
    for (const inst of insts) for (const p of parts) out.push(virtual(p, inst, project));
    return out;
  }
  function ercParts(project, sheets, cached = false) {
    if (!H()) return null;
    const all = (cached ? H().instancesCached(project) : instances(project)).instances;
    if (!hasChannels(all)) return null;
    return sheets.flatMap(s => (sheetParts(project, s, {instances:all}) || s.items.filter(isPart)).map(i => ({i, doc:s})));
  }
  // JSON netlist over every channel (the format of WaffleAPI's netlist, plus channel).
  function netlist(project, defs = new Map(project.library.map(d => [d.id, d]))) {
    if (!H() || !hasChannels(instances(project).instances)) return null;
    const hier = H().compile(project, {defs}), insts = decorate(project, hier.instances);
    const comps = [], nets = new Map();
    for (const inst of insts) {
      const map = hier.byInstance.get(inst.id);
      for (const item of inst.doc.items) {
        if (!isPart(item)) continue;
        const v = virtual(item, inst), def = defs.get(item.def);
        const pins = (A().geometries(def, "schematic")?.pins || []).filter(pin => !pin.hidden || pin.net);
        const rows = pins.map(pin => {
          const net = map?.byPin.get(item.id + "/" + pin.number) || pin.net || "NC_" + v.ref + "_" + pin.number;
          if (!nets.has(net)) nets.set(net, []);
          nets.get(net).push(v.ref + "." + pin.number);
          return {number:String(pin.number), name:pin.name || "", net, ...(typeof pin.fn === "string" && pin.fn ? {fn:pin.fn} : {}), ...(pin.part ? {unit:pin.part} : {})};
        }).sort((a, b) => natural(a.number, b.number));
        comps.push({id:item.id, ref:v.ref, value:item.value || "", definition:def?.name || "", footprint:Waffle.placedFootprint(defs, item)?.name || null, sheet:inst.doc.id,
          channel:inst.suffix ? inst.suffix.slice(1) : null, pins:rows});
      }
    }
    comps.sort((a, b) => natural(a.ref, b.ref));
    return {project:project.name, components:comps, nets:[...nets].map(([name, pins]) => ({name, pins})).sort((a, b) => a.name.localeCompare(b.name))};
  }

  // ------------------------------------------------------------------ board sync
  function bboxOf(points) {return R().bbox(points);}
  // Footprint extent at the origin, unrotated.
  function footprintBox(def) {
    const b = bboxOf(A().itemPoints({kind:"part", x:0, y:0, angle:0}, def, "pcb"));
    return b || [-.5, -.5, .5, .5];
  }
  // Rows of footprints for a channel with no placed reference: returns offsets and size.
  function arrange(entries, defs) {
    const boxes = entries.map(e => footprintBox(defs.get(e.item.def)));
    const area = boxes.reduce((s, b) => s + (b[2] - b[0] + 1) * (b[3] - b[1] + 1), 0), width = Math.max(8, Math.sqrt(area) * 1.6);
    let x = 0, y = 0, row = 0, w = 0;
    const at = [];
    boxes.forEach(b => {
      const bw = b[2] - b[0], bh = b[3] - b[1];
      if (x > 0 && x + bw > width) {x = 0; y += row + 1; row = 0;}
      at.push([x - b[0], y - b[1]]); x += bw + 1; row = Math.max(row, bh); w = Math.max(w, x - 1);
    });
    return {at, size:[w, y + row]};
  }
  // ECO rooms (rooms.js ecoRoom): pack each channel's newly added footprints into its own
  // block, in schematic order so every channel has the same arrangement, with one room per
  // channel. Returns the rooms made, or null when none of the footprints is in a channel.
  function placeBlock(entries, ar, base) {
    entries.forEach((e, n) => {
      e.item.x = Math.round((base[0] + ar.at[n][0]) * 100) / 100;
      e.item.y = Math.round((base[1] + ar.at[n][1]) * 100) / 100;
    });
  }
  function ecoRooms(project, board, ids, bounds, {name, sheet} = {}) {
    if (!H()) return null;
    const insts = instances(project).instances, byId = new Map(insts.map(i => [i.id, i])), want = new Set(ids);
    const groups = new Map(), rest = [];
    for (const p of board.items) {
      if (!isPart(p) || !want.has(p.id)) continue;
      const at = typeof p.link === "string" ? p.link.indexOf("@") : -1, inst = at >= 0 ? byId.get(p.link.slice(at + 1)) : null;
      if (!inst?.channelScope) {rest.push(p); continue;}
      p.channel = inst.channelScope; p.sourceLink = p.link.slice(0, at);
      if (!groups.has(inst.channelScope)) groups.set(inst.channelScope, []);
      groups.get(inst.channelScope).push({item:p, inst});
    }
    if (!groups.size) return null;
    const defs = new Map(project.library.map(d => [d.id, d])), cfg = settings(project), made = [];
    const have = new Set(R().list(board).map(r => r.channel).filter(Boolean));
    const blocks = [...groups].filter(([scope]) => !have.has(scope)).map(([scope, entries]) => {
      const order = new Map();
      for (const e of entries) e.inst.doc.items.filter(isPart).forEach((sp, k) => order.set(e.inst.id + "|" + sp.link, e.inst.order * 1e5 + k));
      entries.sort((a, b) => (order.get(a.inst.id + "|" + a.item.sourceLink) ?? 0) - (order.get(b.inst.id + "|" + b.item.sourceLink) ?? 0));
      return {scope, inst:byId.get(scope), entries, ar:arrange(entries, defs)};
    }).sort((a, b) => (a.inst?.order ?? 0) - (b.inst?.order ?? 0));
    const o = Array.isArray(bounds) && bounds.length === 4 ? [bounds[0], bounds[1]] : [0, 0];
    if (blocks.length) {
      const cols = Math.ceil(Math.sqrt(blocks.length)), cw = Math.max(...blocks.map(b => b.ar.size[0])) + 2 * cfg.margin + 2, ch = Math.max(...blocks.map(b => b.ar.size[1])) + 2 * cfg.margin + 2;
      blocks.forEach((b, k) => {
        const base = [o[0] + cfg.margin + (k % cols) * cw, o[1] + cfg.margin + Math.floor(k / cols) * ch];
        placeBlock(b.entries, b.ar, base);
        const points = R().around(b.entries.map(e => e.item), defs, cfg.margin);
        if (!points) return;
        const room = R().make({name:R().uniqueName(board, b.inst ? b.inst.suffix.slice(1) : name || "Room"), points, channel:b.scope, sheet:b.inst?.doc.id || sheet});
        (board.rooms ||= []).push(room); made.push(room);
      });
    }
    if (rest.length) {
      const points = R().around(rest, defs, cfg.margin);
      if (points) {const r = R().make({name:R().uniqueName(board, name || "Room"), points, sheet, members:rest.map(p => p.id)}); (board.rooms ||= []).push(r); made.push(r);}
    }
    return made;
  }
  function boardFor(project, boardId) {
    const board = boardId ? project.documents.find(d => d.id === boardId && d.kind === "pcb") : project.documents.find(d => d.kind === "pcb");
    if (!board) throw Error("Choose a board layout from this project.");
    return board;
  }
  // The rooms whose channel the schematic no longer has: inline channels' rooms (room.channelGroup) not
  // in inlineChannels() and, given the hierarchy's instances, other channel rooms no instance has.
  function staleRooms(project, board, insts = null) {
    const live = new Set(inlineChannels(project).map(e => e.channel.id));
    return (Array.isArray(board.rooms) ? board.rooms : []).filter(r => r.channel && (r.channelGroup ? !live.has(r.channel) : !!insts && !insts.some(i => i.id === r.channel)));
  }
  function syncPlan(project, boardId, defs = new Map(project.library.map(d => [d.id, d])), opts = {}) {
    if (!H()) throw Error("The sheet hierarchy is not loaded.");
    const board = boardFor(project, boardId), cfg = settings(project);
    const hier = H().compile(project, {defs}), insts = decorate(project, hier.instances);
    const netMoves = new Map();
    const plan = {board:board.id, add:[], update:[], rooms:[], renames:[], issues:[], channels:insts.filter(i => i.channelLabel).length};
    if (!hasChannels(insts)) {plan.issues.push("This project has no channels. Give a sheet symbol a Repeat(CH,1,4) designator, or point several sheet symbols at one sheet."); return plan;}
    const parts = board.items.filter(isPart), byLink = new Map(), claimed = new Set(), expected = new Set();
    for (const p of parts) if (p.link && !byLink.has(p.link)) byLink.set(p.link, p);
    const scopes = new Map(); // channel scope -> {inst, adds:[]}
    const scopeOf = id => insts.find(i => i.id === id);
    for (const inst of insts) {
      if (!inst.suffix) continue;
      const map = hier.byInstance.get(inst.id);
      for (const p of inst.doc.items) {
        if (!isPart(p)) continue;
        const link = chLink(p.link, inst), ref = inst.designator(p);
        if (!p.link) {plan.issues.push(inst.doc.name + " / " + p.ref + " has no component link."); continue;}
        expected.add(link);
        let bp = byLink.get(link);
        // A board laid out before channels existed: its footprints become channel 1.
        if (!bp && inst.ordinal === 1) {const legacy = byLink.get(p.link); if (legacy && !legacy.channel && !claimed.has(legacy.id)) bp = legacy;}
        const def = defs.get(p.def), footprint = Waffle.placedFootprint(defs, p), pads = footprint?.pads || [];
        const nets = {};
        for (const pad of pads) if (pad.number !== "") nets[pad.number] = map?.byPin.get(p.id + "/" + pad.number) || "";
        if (bp) {
          claimed.add(bp.id);
          const set = {};
          if (bp.link !== link) set.link = link;
          if (bp.sourceLink !== p.link) set.sourceLink = p.link;
          if (bp.channel !== inst.channelScope) set.channel = inst.channelScope;
          if (bp.ref !== ref) {if (bp.designatorLocked === true) plan.issues.push(bp.ref + " is locked and keeps its designator (channel name " + ref + ")."); else set.ref = ref;}
          if (p.value != null && bp.value !== p.value) set.value = p.value;
          const pinNets = {...(bp.pinNets || {})};let netChange = false;
          for (const [k, v] of Object.entries(nets)) if (pinNets[k] !== v) {
            if (pinNets[k] && v) {if (!netMoves.has(pinNets[k])) netMoves.set(pinNets[k], new Set()); netMoves.get(pinNets[k]).add(v);}
            pinNets[k] = v; netChange = true;
          }
          if (netChange) set.pinNets = pinNets;
          if (Object.keys(set).length) plan.update.push({id:bp.id, ref:bp.ref, set});
        } else if (!footprint) plan.issues.push(ref + " has no footprint.");
        else {
          const item = {id:A().id(), kind:"part", def:def.id, ref, value:p.value ?? def.value ?? def.name, link, sourceLink:p.link, channel:inst.channelScope, x:0, y:0, angle:0, pinNets:nets};
          const scope = inst.channelScope;
          if (!scopes.has(scope)) scopes.set(scope, {inst:scopeOf(scope), adds:[]});
          scopes.get(scope).adds.push({item, source:p});
          plan.add.push(item);
        }
      }
    }
    // Inline channel footprints (part.channelGroup) are ECO's.
    for (const p of parts) if ((p.channel && !p.channelGroup || /@/.test(p.link || "")) && !expected.has(p.link) && !claimed.has(p.id))
      plan.issues.push(p.ref + " belongs to a channel that is no longer in the schematic.");
    // Copper on a net that became a channel net follows it (VIN -> VIN_CH1), when the old
    // net is left on no pad and maps to one channel net.
    const updates = new Map(plan.update.map(u => [u.id, u.set])), after = new Map(parts.map(p => [p.id, {...p, ...(updates.get(p.id) || {})}]));
    const padNets = new Set();
    for (const p of [...after.values(), ...plan.add]) for (const v of Object.values(p.pinNets || {})) if (v) padNets.add(v);
    for (const [from, to] of netMoves) if (to.size === 1 && !padNets.has(from)) plan.renames.push({from, to:[...to][0]});
    const members = scope => [...after.values()].filter(p => p.channel === scope);
    const occupied = [];
    if (board.outline?.length) occupied.push(...board.outline);
    for (const i of board.items) {const b = bboxOf(A().itemPoints(i, defs.get(i.def), "pcb")); if (b) occupied.push([b[0], b[1]], [b[2], b[3]]);}
    for (const r of R().list(board)) occupied.push(...r.points);
    const occ = bboxOf(occupied) || [0, 0, 0, 0];
    const fresh = [];
    for (const [scope, s] of scopes) {
      const have = members(scope);
      if (have.length) {
        // Missing parts of a channel already on the board go in a row under it.
        const b = bboxOf(have.flatMap(p => R().partPoints(p, defs.get(p.def)))) || [0, 0, 0, 0];
        const ar = arrange(s.adds, defs);
        s.adds.forEach((e, k) => {e.item.x = b[0] + ar.at[k][0]; e.item.y = b[3] + 2 + ar.at[k][1];});
        continue;
      }
      // A new channel: a packed block in schematic order, so every channel's block has the
      // same arrangement (Copy Room Formats then lays them out like the reference).
      fresh.push({scope, s, ar:arrange(s.adds, defs)});
    }
    if (fresh.length) {
      const cols = Math.ceil(Math.sqrt(fresh.length)), gap = 2 * cfg.margin + 2;
      // Leave room for a channel laid out like one already on the board (its room, or its
      // parts), so copying that layout later does not make rooms overlap.
      const laid = [0, 0];
      for (const scope of new Set([...after.values()].filter(p => !p.channelGroup).map(p => p.channel).filter(Boolean))) {
        const room = R().list(board).find(r => r.channel === scope), have = members(scope);
        const b = room ? bboxOf(room.points) : have.length ? bboxOf(have.flatMap(p => R().partPoints(p, defs.get(p.def)))) : null;
        if (b) {laid[0] = Math.max(laid[0], b[2] - b[0] + (room ? 0 : 2 * cfg.margin)); laid[1] = Math.max(laid[1], b[3] - b[1] + (room ? 0 : 2 * cfg.margin));}
      }
      const cw = Math.max(laid[0] + 2, ...fresh.map(f => f.ar.size[0] + gap)), ch = Math.max(laid[1] + 2, ...fresh.map(f => f.ar.size[1] + gap));
      fresh.sort((a, b) => (a.s.inst?.order ?? 0) - (b.s.inst?.order ?? 0));
      fresh.forEach((f, k) => {
        placeBlock(f.s.adds, f.ar, [occ[2] + 6 + (k % cols) * cw, occ[1] + Math.floor(k / cols) * ch]);
      });
    }
    // One room per channel with components.
    const all = [...after.values(), ...plan.add];
    const roomed = new Set(R().list(board).map(r => r.channel).filter(Boolean));
    for (const inst of insts) {
      if (!inst.channelLabel || roomed.has(inst.id)) continue;
      const mine = all.filter(p => p.channel === inst.id);
      if (!mine.length) continue;
      const points = R().around(mine, defs, cfg.margin);
      plan.rooms.push(R().make({name:inst.suffix.slice(1), points, channel:inst.id, sheet:inst.doc.id}));
    }
    for (const r of staleRooms(project, board, insts)) plan.issues.push("Room " + r.name + " belongs to a channel that is no longer in the schematic.");
    if (opts.renameOnly) {plan.add = []; plan.rooms = []; plan.renames = []; plan.update = plan.update.filter(u => u.set.ref).map(u => ({...u, set:{ref:u.set.ref}}));}
    return plan;
  }
  // touched (optional): a list that receives what the call changed, as the undo journal's hints: the
  // board's footprints it updated or added, the copper it renamed, and the rooms and poured regions.
  function applySync(project, plan, touched) {
    const board = project.documents.find(d => d.id === plan.board), byId = new Map(board.items.map(i => [i.id, i]));
    const items = [], fields = [];
    A().locks.automatic("synced");
    for (const u of plan.update) {const i = byId.get(u.id); if (i) {Object.assign(i, A().clone(u.set)); items.push(i);}}
    for (const i of plan.add) {const made = A().clone(i); board.items.push(made); items.push(made);}
    if (plan.rooms.length) {board.rooms ||= []; board.rooms.push(...A().clone(plan.rooms)); fields.push("rooms");}
    const renames = new Map((plan.renames || []).map(r => [r.from, r.to]));
    if (renames.size) {
      for (const i of board.items) if (!isPart(i) && renames.has(i.net)) {i.net = renames.get(i.net); items.push(i);}
      for (const r of board.pcbDrawing?.pours || []) if (renames.has(r.net)) r.net = renames.get(r.net);
      fields.push("pcbDrawing.pours");
    }
    if (items.length || fields.length) touched?.push({doc:board, items, fields});
    return plan.add.length + plan.update.length + plan.rooms.length + renames.size;
  }
  // Channel designators on the board follow renamed schematic parts (annotate.js calls this
  // inside its edit, after the schematic changes).
  // touched (optional): a list that receives what the call changed (applySync).
  function renameChannels(project, boards = "*", touched) {
    if (!H() || !hasChannels(instances(project).instances)) return 0;
    let n = 0;
    for (const b of project.documents) {
      if (b.kind !== "pcb" || !(boards === "*" || boards === true || boards === b.id || Array.isArray(boards) && boards.includes(b.id))) continue;
      try {n += applySync(project, syncPlan(project, b.id, undefined, {renameOnly:true}), touched);} catch {}
    }
    return n;
  }
  function syncSummary(plan) {
    const parts = [];
    if (plan.add.length) parts.push(plural(plan.add.length, "footprint") + " added");
    if (plan.update.length) parts.push(plural(plan.update.length, "footprint") + " updated");
    if (plan.rooms.length) parts.push(plural(plan.rooms.length, "room") + " created");
    if (plan.renames?.length) parts.push(plural(plan.renames.length, "net") + " renamed on copper");
    return (parts.join(", ") || "Board already matches the channels") + (plan.issues.length ? " · " + plural(plan.issues.length, "issue") : "") + ".";
  }

  // ------------------------------------------------------------------ copy room formats
  const COPY_FIELDS = ["designator", "refAt", "valueAt", "showRef", "showValue"];
  function findRoom(rooms, key) {
    if (key == null) return null;
    const k = String(key), lower = k.toLowerCase();
    return rooms.find(r => r.id === k) || rooms.find(r => r.name === k) || rooms.find(r => r.name.toLowerCase() === lower) || rooms.find(r => r.channel === k) || null;
  }
  // The room with the most copper among the given rooms: the likely reference.
  function referenceGuess(board, rooms) {
    let best = rooms[0] || null, n = -1;
    const copper = R().roomCopper(board);
    for (const r of rooms) {const c = copper.get(r).owned.length * 1000 + R().members(board, r).length; if (c > n) {n = c; best = r;}}
    return best;
  }
  // A target room's turn: rotation in a part angle's sense (90 takes +X to +Y: clockwise on screen, Y down) and
  // mirror, which flips X first and moves the copy to the other side; both about the reference room's
  // bounding-box centre, which lands on the target's (Waffle.boardTransform). The identity keeps the
  // top-left anchoring (WaffleRooms.origin). TURNS is in order of preference.
  const TURNS = [false, true].flatMap(mirror => [0, 90, 180, 270].map(rotation => ({rotation, mirror})));
  const centre = points => {const b = R().bbox(points); return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];};
  const turnOf = (ref, room, t, inner = 0) => A().boardTransform(centre(ref.points), centre(room.points), t.rotation, t.mirror, inner);
  // The turns under which a room's outline is the reference's (every corner within tol mm), preferred first.
  // Outlines compare by their corners (WaffleRooms.corners), so extra straight-run or closing vertices do not count.
  function outlineTurns(ref, room, tol = .005) {
    const near = (p, q) => Math.abs(p[0] - q[0]) <= tol && Math.abs(p[1] - q[1]) <= tol, from = R().corners(ref.points), pts = R().corners(room.points);
    if (from.length !== pts.length) return [];
    return TURNS.filter(t => {const moved = from.map(turnOf(ref, room, t).at); return moved.every(p => pts.some(q => near(p, q))) && pts.every(q => moved.some(p => near(p, q)));});
  }
  // The turn a room's outline shows: the identity when it matches, else the smallest rotation, unmirrored first; null when
  // none does. matches > 1: other turns fit the outline too (a rectangle, a square, a symmetric shape).
  function detectTurn(ref, room) {const m = outlineTurns(ref, room); return m.length ? {rotation:m[0].rotation, mirror:m[0].mirror, matches:m.length} : null;}
  function givenTurns(rooms, given) {
    const out = new Map();
    for (const [k, v] of given instanceof Map ? given : Object.entries(given || {})) {
      const r = findRoom(rooms, k); if (!r) throw Error("There is no room " + k + ".");
      const rotation = v?.rotation ?? 0;
      if (![0, 90, 180, 270].includes(rotation)) throw Error("Rotation for " + r.name + " must be 0, 90, 180 or 270 degrees.");
      out.set(r.id, {rotation, mirror:v?.mirror === true});
    }
    return out;
  }
  const sideOf = p => p.layer === "Bottom" ? "Bottom" : "Top", otherSide = s => s === "Top" ? "Bottom" : "Top";
  // Rooms showing the same circuit: an inline group's channel rooms by group, other rooms by sheet.
  const sameChannelGroup = (a, b) => a.channelGroup && b.channelGroup
    ? a.channelGroup === b.channelGroup
    : (!a.channelGroup && !b.channelGroup && !!a.sheet && a.sheet === b.sheet);
  // Why Copy Room Formats leaves a room out by default: its inline channel is unlinked, or gone (staleRooms).
  function idleWhy(project) {
    const roles = new Map(inlineChannels(project).map(e => [e.channel.id, e.channel.role]));
    return r => !r.channelGroup ? "" : !roles.has(r.channel) ? "not in the schematic" : roles.get(r.channel) === "unlinked" ? "unlinked" : "";
  }
  // A footprint's counterpart in another room: the same schematic part (link without its channel), or for an
  // inline channel's footprint the same master part, which its schematic part's sourceLink names (channels.js).
  function pairKey(project) {
    const master = new Map();
    for (const d of project.documents) if (d.kind === "schematic") for (const p of d.items) if (isPart(p) && p.channelGroup && p.link && p.sourceLink) master.set(p.link, p.sourceLink);
    return p => (p.channelGroup && master.get(p.link)) || p.sourceLink || baseLink(p.link) || p.id;
  }
  function replicatePlan(project, boardId, defs = new Map(project.library.map(d => [d.id, d])), o = {}) {
    const board = boardFor(project, boardId), rooms = R().list(board);
    if (!rooms.length) throw Error("This board has no rooms. Update the board from the channels first.");
    const idle = idleWhy(project), keyOf = pairKey(project);
    const ref = o.reference != null ? findRoom(rooms, o.reference) : referenceGuess(board, rooms.filter(r => r.sheet && !idle(r)));
    if (!ref) throw Error("There is no room " + o.reference + ". Rooms: " + rooms.map(r => r.name).join(", ") + ".");
    const opt = {routing:o.routing !== false, replaceRouting:o.replaceRouting !== false, skipLocked:o.skipLocked !== false, copyShape:o.copyShape !== false};
    let targets;
    if (o.targets?.length) targets = o.targets.map(t => findRoom(rooms, t) || (() => {throw Error("There is no room " + t + ".");})());
    else targets = rooms.filter(r => r !== ref && sameChannelGroup(ref, r) && !idle(r));
    targets = targets.filter(t => t !== ref);
    if (!targets.length) throw Error("No other room shows the same sheet as " + ref.name + ".");
    const given = givenTurns(rooms, o.transforms);
    for (const id of given.keys()) if (!targets.some(t => t.id === id)) throw Error("Room " + rooms.find(r => r.id === id).name + " is not a target.");
    const refParts = R().members(board, ref);
    if (!refParts.length) throw Error("Room " + ref.name + " has no components.");
    const o0 = R().origin(ref), refByKey = new Map(refParts.map(p => [keyOf(p), p])), copies = [];
    const baseDef = id => defs.get(id)?.mirrorOf || id;
    // Nets of the reference: a net whose pads are all in the reference room is channel-local.
    const refIds = new Set(refParts.map(p => p.id)), outside = new Set();
    for (const p of board.items) if (isPart(p) && !refIds.has(p.id)) for (const n of Object.values(p.pinNets || {})) if (n) outside.add(n);
    // The reference's own copper is copied. Not copied: another channel's copper in it (foreign, a problem) and the
    // routing that leaves it (leaves: tracks over its outline, shared-net copper joined to copper outside).
    const copper = opt.routing ? R().roomCopper(board, {defs, project}) : null, refOwn = copper?.get(ref) || {owned:[], foreign:[], leaving:[], crossing:[]}, refCopper = refOwn.owned;
    const plan = {board:board.id, reference:ref.id, referenceName:ref.name, options:opt, moves:[], remove:[], add:[], shapes:[], rooms:[],
      foreign:refOwn.foreign.map(where), leaves:[...refOwn.leaving, ...refOwn.crossing].map(where)};
    // A mirrored copy needs the flip (pcb-edit.js) and a stack whose layers it can mirror (stackup.js).
    let mirrorWhy;
    // Without the stack module the stack cannot be read, and a mirrored copy does not guess it.
    const mirrorProblem = () => mirrorWhy ??= !PE() ? "the board editing module (pcb-edit.js) is not loaded"
      : !globalThis.WaffleStackup?.mirrorProblem ? "the layer stack module (stackup.js) is not loaded, so the layer stack cannot be read"
      : globalThis.WaffleStackup.mirrorProblem(board, defs, {
        layers:[...new Set(refCopper.map(i => i.layer).filter(Boolean))],
        spans:refCopper.filter(i => i.kind === "via" && (i.fromLayer || i.toLayer)).map(i => [i.fromLayer || "Top", i.toLayer || "Bottom"]),
        backdrills:refCopper.filter(i => i.kind === "via" && i.backdrill)}) || "";
    for (const t of targets) {
      const rep = {room:t.id, name:t.name, placed:0, locked:[], unmatched:[], extra:[], footprints:[], tracks:0, vias:0, polygons:0, removed:0,
        unmappedNets:[], conflicts:[], foreign:[], leaving:[], crossing:[], collisions:[], skipped:null, rotation:0, mirror:false, turn:"none", ambiguous:false};
      plan.rooms.push(rep);
      if (t.locked && opt.skipLocked) {rep.skipped = "Room " + t.name + " is locked."; continue;}
      // turn: "given" (the caller's), "outline" (detected; ambiguous when other turns fit it too) or "none" (no outline
      // match: copied unturned, as before turns existed).
      const seen = given.has(t.id) ? null : detectTurn(ref, t), turn = given.get(t.id) || seen || TURNS[0];
      Object.assign(rep, {rotation:turn.rotation, mirror:turn.mirror, turn:given.has(t.id) ? "given" : seen ? "outline" : "none", ambiguous:(seen?.matches || 0) > 1});
      if (turn.mirror && mirrorProblem()) {rep.skipped = "Room " + t.name + " cannot take a mirrored copy: " + mirrorProblem() + "."; continue;}
      const o1 = R().origin(t), dx = o1[0] - o0[0], dy = o1[1] - o0[1];
      const T = turn.rotation || turn.mirror ? turnOf(ref, t, turn, turn.mirror ? PE().innerCount(board, defs) : 0) : null;
      const at = T ? T.at : ([x, y]) => [x + dx, y + dy];
      const tParts = R().members(board, t), tByKey = new Map(tParts.map(p => [keyOf(p), p])), mates = [];
      for (const rp of refParts) {
        const tp = tByKey.get(keyOf(rp));
        if (!tp) {rep.unmatched.push(rp.ref); continue;}
        mates.push([rp, tp]);
        if (opt.skipLocked && tp.locked === true) {rep.locked.push(tp.ref); continue;}
        const [x, y] = at([rp.x, rp.y]), set = {x, y, angle:T ? T.angle(rp.angle) : rp.angle || 0}, unset = [], same = baseDef(rp.def) === baseDef(tp.def);
        // A part changes side only through the flip (pcb-edit.js placePlan), which keeps its definition, text and label
        // rows on that side: pre flips it to the reference's side before set takes the reference's state there (set's
        // layer then only normalises how that side is written); side flips it afterwards, for a mirrored copy. A part
        // with another footprint keeps its own text positions and only changes side when a mirrored copy needs it to.
        const move = {id:tp.id, set, unset};
        if (same) {
          set.def = rp.def; if (rp.layer != null) set.layer = rp.layer; else unset.push("layer");
          if (sideOf(tp) !== sideOf(rp)) move.pre = sideOf(rp);
          if (turn.mirror) move.side = otherSide(sideOf(rp));
        } else {
          rep.footprints.push(tp.ref);
          if (turn.mirror && sideOf(tp) === sideOf(rp)) move.side = otherSide(sideOf(rp));
        }
        if (same || !turn.mirror) for (const k of COPY_FIELDS) if (rp[k] !== undefined) set[k] = A().clone(rp[k]); else if (tp[k] !== undefined) unset.push(k);
        if ((move.pre || move.side) && !PE()) throw Error("Copy Room Formats needs the board editing module (pcb-edit.js) to move " + tp.ref + " to the other side.");
        plan.moves.push(move); rep.placed++;
      }
      const matched = new Set(mates.map(m => m[1].id));
      for (const tp of tParts) if (!matched.has(tp.id)) rep.extra.push(tp.ref);
      if (opt.copyShape) plan.shapes.push({id:t.id, points:ref.points.map(at)});
      if (!opt.routing) continue;
      // Reference net -> target net, from the pads of matched parts.
      const netMap = new Map();
      for (const [rp, tp] of mates) for (const [pad, net] of Object.entries(rp.pinNets || {})) {
        if (!net) continue;
        if (!netMap.has(net)) netMap.set(net, new Set());
        const tn = tp.pinNets?.[pad]; if (tn) netMap.get(net).add(tn);
      }
      const unmapped = new Set(), conflicts = new Set();
      const resolve = net => {
        if (!net) return net ?? null;
        const s = netMap.get(net);
        if (s?.size === 1) return [...s][0];
        if (s?.size > 1) {conflicts.add(net + " → " + [...s].join(" / ")); return undefined;}
        if (outside.has(net)) return net; // shared or global net (GND, VDD)
        unmapped.add(net); return undefined;
      };
      // The target's own copper is replaced; other nets' copper in it and the tracks over its outline are left untouched.
      const own = copper.get(t);
      rep.foreign = own.foreign.map(where); rep.leaving = own.leaving.map(where); rep.crossing = own.crossing.map(where);
      if (opt.replaceRouting) for (const i of own.owned) {
        if (opt.skipLocked && i.locked === true) continue;
        plan.remove.push(i.id); rep.removed++;
      }
      for (const i of refCopper) {
        const net = resolve(i.net);
        if (net === undefined) continue;
        const copy = T ? A().transformItem(A().clone(i), T) : A().clone(i);
        copy.id = A().id(); delete copy.locked;
        if (i.net != null) copy.net = net;
        if (!T) A().moveItem(copy, dx, dy);
        copies.push([copy, rep]);
      }
      rep.unmappedNets = [...unmapped].sort(natural); rep.conflicts = [...conflicts].sort(natural);
    }
    for (const [copy, rep] of screen(project, board, defs, plan, copies)) {
      plan.add.push(copy);
      if (copy.kind === "track") rep.tracks++; else if (copy.kind === "via") rep.vias++; else rep.polygons++;
    }
    // problems: what could not be done as asked. The copper left untouched (foreign, crossing, leaves) is reported apart.
    plan.totals = {rooms:plan.rooms.filter(r => !r.skipped).length, placed:plan.rooms.reduce((n, r) => n + r.placed, 0), copper:plan.add.length, removed:plan.remove.length,
      problems:plan.foreign.length +
        plan.rooms.reduce((n, r) => n + r.unmatched.length + r.locked.length + r.unmappedNets.length + r.conflicts.length + r.footprints.length + r.collisions.length + (r.skipped ? 1 : 0), 0)};
    return plan;
  }
  // Where a piece of copper is, for the report: {id, net, kind, at} (a via's centre, a track's or pour's first point).
  const where = i => ({id:i.id, net:i.net || "", kind:i.kind, at:i.kind === "via" ? [i.x, i.y] : [...i.points[0]]});
  // The copies ([copy, room report]) that keep clear of the copper of other nets that stays (Clearance rules, measured
  // with the DRC's features and gaps, WaffleRules.kit); a copy that would touch or come nearer is left out and noted in
  // its room's collisions. Copied pours are refilled around what is there.
  function screen(project, board, defs, plan, copies) {
    const routed = copies.filter(([c]) => c.kind === "track" || c.kind === "via").map(([c]) => c);
    if (!routed.length) return copies;
    const RU = globalThis.WaffleRules;
    if (!RU?.resolver) throw Error("Copy room formats needs the design rules module (rules.js) to keep copied routing clear of the copper that stays.");
    const K = RU.kit, rules = RU.resolver(board, {project}), reach = rules.clearanceMax, far = r => [r.box[0] - reach, r.box[1] - reach, r.box[2] + reach, r.box[3] + reach];
    // The copies' copper features, and the copper that stays near them: tracks and vias not removed, pads of parts that do not move.
    const made = K.extract({...board, items:routed}, defs, {copperOnly:true}).copper, near = WaffleSpatial.create(made, far);
    const gone = new Set([...plan.remove, ...plan.moves.map(m => m.id)]);
    const box = i => {const b = A().bounds(i.kind === "part" ? R().partPoints(i, defs.get(i.def)) : R().itemPoints(i)), w = (i.width || 0) / 2; return b && [b[0] - w, b[1] - w, b[2] + w, b[3] + w];};
    const stays = board.items.filter(i => (i.kind === "track" || i.kind === "via" || i.kind === "part" || i.kind === "pad") && !gone.has(i.id) && (b => b && near.query(b).length)(box(i)));
    const index = WaffleSpatial.create(K.extract({...board, items:stays}, defs, {copperOnly:true}).copper, f => f.box);
    // (a rule that cannot be read yet asks for the widest gap; no rule, for none)
    const need = (f, o) => {const v = rules.clearanceBetween(f, o); return v === undefined ? reach : v || 0;};
    const meets = (f, o) => {if (o.net === f.net || o.span[1] < f.span[0] || f.span[1] < o.span[0]) return false; const d = K.pieceGap(f, o, reach).d; return d <= 0 || d < need(f, o);};
    const hits = new Map();
    for (const f of made) if (!hits.has(f.id)) {const hit = index.query(far(f)).find(o => meets(f, o)); if (hit) hits.set(f.id, hit);}
    return copies.filter(([c, rep]) => {
      const hit = hits.get(c.id);
      if (hit) rep.collisions.push({net:c.net || "", kind:c.kind, at:where(c).at, with:hit.net, other:hit.id});
      return !hit;
    });
  }
  // touched (optional): a list that receives what the call changed, as the undo journal's hints: the
  // objects it moved, removed and added, the board's fields (rooms, poured regions, label rows) and the
  // library definitions a flip made or refreshed (mirrored footprints).
  function applyReplicate(project, plan, defs = new Map(project.library.map(d => [d.id, d])), touched) {
    if (!plan.options.skipLocked) A().locks.automatic("asked");
    const board = project.documents.find(d => d.id === plan.board), byId = new Map(board.items.map(i => [i.id, i]));
    // Every side change is a flip (replicatePlan): it makes or refreshes mirrored definitions in this edit and mirrors
    // the part's text and label rows. pre runs where the part stands; side runs at its new place.
    const library = [];
    const flip = steps => { if (!steps.length) return; const p = PE().placePlan(board, defs, steps); PE().applyTransform(board, project, p, defs); library.push(...p.library); };
    const moves = plan.moves.map(m => [m, byId.get(m.id)]).filter(([, i]) => i);
    flip(moves.filter(([m]) => m.pre).map(([m, i]) => ({id:i.id, to:{side:m.pre, angle:(-(i.angle || 0) % 360 + 360) % 360, x:i.x, y:i.y}})));
    const items = moves.map(([, i]) => i);
    for (const [m, i] of moves) {Object.assign(i, A().clone(m.set)); for (const k of m.unset) delete i[k];}
    flip(moves.filter(([m]) => m.side).map(([m, i]) => ({id:i.id, to:{side:m.side, angle:m.set.angle, x:m.set.x, y:m.set.y}})));
    const gone = new Set(plan.remove);
    if (gone.size) {
      for (let k = board.items.length - 1; k >= 0; k--) if (gone.has(board.items[k].id)) {items.push(board.items[k]); board.items.splice(k, 1);}
      const pours = board.pcbDrawing?.pours;
      if (Array.isArray(pours)) {const kept = pours.filter(r => !gone.has(r.polygon)); if (kept.length) board.pcbDrawing.pours = kept; else delete board.pcbDrawing.pours;}
    }
    for (const i of plan.add) {const made = A().clone(i); board.items.push(made); items.push(made);}
    const rooms = new Map(R().list(board).map(r => [r.id, r]));
    for (const s of plan.shapes) {const r = rooms.get(s.id); if (r) r.points = s.points.map(p => [...p]);}
    const polys = plan.add.filter(i => i.kind === "polygon").map(i => i.id);
    if (polys.length) R().repour(board, defs, polys);
    touched?.push({doc:board, items, fields:true}, {library});
    return plan.moves.length + plan.add.length + plan.remove.length;
  }
  function replicateSummary(plan) {
    const t = plan.totals;
    return "Copied " + plan.referenceName + " to " + plural(t.rooms, "room") + ": " + plural(t.placed, "component") + " placed" +
      (plan.options.routing ? ", " + plural(t.copper, "copper object") + " copied" + (t.removed ? ", " + t.removed + " replaced" : "") : "") +
      (t.problems ? " · " + plural(t.problems, "item") + " could not be mapped or copied" : "") + ".";
  }
  // Copper in a report line: its kinds and nets, at most eight.
  const copperText = list => list.slice(0, 8).map(c => c.kind + " " + (c.net || "(no net)") + " at " + c.at.map(v => +v.toFixed(3)).join(", ")).join("; ") + (list.length > 8 ? "; …" : "");
  // How a target room's copy was turned ("" for none): "turned 90°", "mirrored", "turned 90° and mirrored".
  const turnText = r => [r.rotation ? "turned " + r.rotation + "°" : "", r.mirror ? "mirrored" : ""].filter(Boolean).join(" and ");
  // Plain-text lines of how each room was turned, of what could not be mapped or copied, and of the copper left untouched.
  function replicateIssues(plan) {
    const out = [];
    for (const r of plan.rooms) {
      if (r.skipped) {out.push(r.skipped); continue;}
      const fits = r.ambiguous ? " (other turns fit this outline too)" : "";
      if (turnText(r)) out.push(r.name + ": " + turnText(r) + (r.turn === "outline" ? " to match its outline" + fits : ""));
      else if (r.ambiguous) out.push(r.name + ": not turned" + fits);
      if (r.unmatched.length) out.push(r.name + ": no counterpart for " + r.unmatched.join(", "));
      if (r.locked.length) out.push(r.name + ": locked, left in place: " + r.locked.join(", "));
      if (r.footprints.length) out.push(r.name + ": different footprint, position only: " + r.footprints.join(", "));
      if (r.extra.length) out.push(r.name + ": not in the reference room: " + r.extra.join(", "));
      if (r.unmappedNets.length) out.push(r.name + ": nets with no counterpart (copper not copied): " + r.unmappedNets.join(", "));
      if (r.conflicts.length) out.push(r.name + ": nets that map to more than one net (copper not copied): " + r.conflicts.join("; "));
      if (r.collisions.length) out.push(r.name + ": copies too near other nets' copper, not copied: " + copperText(r.collisions.map(c => ({...c, net:c.net + " (near " + c.with + ")"}))));
      const untouched = [r.foreign.length ? plural(r.foreign.length, "copper object") + " of other channels" : "",
        r.leaving.length ? plural(r.leaving.length, "copper object") + " of shared nets joined to copper outside" : "", r.crossing.length ? plural(r.crossing.length, "track") + " over the outline" : ""];
      if (untouched.some(Boolean)) out.push(r.name + ": left untouched: " + untouched.filter(Boolean).join(", "));
    }
    if (plan.foreign.length) out.push(plural(plan.foreign.length, "copper object") + " of other channels in the reference room, not copied: " + copperText(plan.foreign));
    if (plan.leaves.length) out.push(plural(plan.leaves.length, "copper object") + " of routing that leaves the reference room left uncopied.");
    return out;
  }

  // ------------------------------------------------------------------ dialogs
  let HOST = null;
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function button(parent, text, fn, primary) {const b = el("button", text); b.type = "button"; b.onclick = fn; if (primary) b.classList.add("is-primary"); parent.append(b); return b;}
  // The dialogs' stylesheet loads with the first dialog, not at startup.
  function stylesheet() {
    if (document.querySelector('link[href="packages/schematic-authoring/multichannel.css"]')) return;
    const l = el("link"); l.rel = "stylesheet"; l.href = "packages/schematic-authoring/multichannel.css"; document.head.append(l);
  }
  function dialog(title, cls) {
    stylesheet();
    document.querySelectorAll("dialog.mc-dialog").forEach(d => d.close());
    const d = el("dialog", null, "work-dialog mc-dialog " + (cls || "")), h = el("h2", title);
    h.id = "mc-title-" + A().id(); d.setAttribute("aria-labelledby", h.id); d.append(h);
    document.body.append(d); d.addEventListener("close", () => d.remove(), {once:true});
    return d;
  }
  function check(parent, text, on, disabled) {
    const l = el("label", null, "mc-check"), c = el("input"); c.type = "checkbox"; c.checked = !!on; c.disabled = !!disabled;
    l.append(c, el("span", text)); parent.append(l); return c;
  }
  const boardOf = () => {
    const h = HOST, p = h.project(), d = h.doc();
    return d.kind === "pcb" ? d : globalThis.Waffle?.preferredDocument?.(p, "pcb", h.currentId?.()) || p.documents.find(x => x.kind === "pcb") || null;
  };
  function runSync() {
    const h = HOST, p = h.project(), board = boardOf();
    if (!board) {h.info("Add a board layout first."); return null;}
    let plan;
    try {plan = syncPlan(p, board.id, h.defs());} catch (e) {h.info(e.message); return null;}
    if (!plan.channels) {h.info(plan.issues[0]); return plan;}
    if (plan.add.length || plan.update.length || plan.rooms.length || plan.renames.length) {
      if (h.doc().id !== board.id) h.selectDocument(board.id);
      const touched = [];
      h.edit(() => applySync(h.project(), plan, touched), undefined, () => touched);
    }
    h.info(syncSummary(plan) + (plan.issues.length ? " " + plan.issues[0] : ""));
    return plan;
  }
  // A plain dialog: Channel naming (its Template and Number width when they apply) with the scope note as its help,
  // the naming preview, and the channels as a table under a quiet Channels head; messages in the footer status.
  async function openManager() {
    const h = HOST, p = h.project();
    let isCurrent = WaffleProjectSession.capture(h, {document:true});
    const K = await WaffleLazy.need("WaffleUIKit");
    if (!isCurrent()) return;
    const cfg = settings(p), state = {...cfg};
    const naming = K.select(Object.entries(NAMING), {value:cfg.naming, label:"Channel naming"});
    const template = K.field({value:cfg.template, label:"Naming template"}); template.spellcheck = false;
    const digits = K.select([1, 2, 3, 4].map(n => [n, n + " digit" + (n > 1 ? "s" : "")]), {value:cfg.digits});
    const namingRow = K.propRow("Channel naming", naming, {help:"Net labels inside a channel are local to it; ports and power ports are shared."});
    const tRow = K.propRow("Template", template, {help:"Template tokens: {ref}, {prefix}, {num}, {num0}, {gate}, {ch}, {path}, {n}, {alpha}."});
    const dRow = K.propRow("Number width", digits);
    const form = el("div"), preview = el("p"), roomsNote = el("p", "Design › Update PCB document creates a room for each channel.");
    form.append(namingRow, tRow, dRow);
    const channelsBody = el("div");
    let d = null, message = "";
    function current() {return {...h.project(), multichannel:{naming:state.naming, template:state.template, digits:state.digits}};}
    function paint() {
      let list = [], insts = [];
      const cp = current();
      try {insts = decorate(cp, H().instances(cp).instances); list = channels(cp, insts);} catch (e) {message = e.message;}
      const inlineList = inlineChannels(cp);
      const inlineOnly = !list.length && inlineList.length > 0;
      form.hidden = inlineOnly;
      tRow.hidden = inlineOnly || state.naming !== "custom";
      dRow.hidden = inlineOnly || state.naming !== "index";
      // Channels repeated on a sheet get their rooms from the ECO, not from this dialog.
      roomsNote.hidden = !inlineOnly;
      const first = insts.find(i => i.suffix && i.doc.items.some(isPart));
      const sample = first ? first.doc.items.find(isPart) : null;
      preview.textContent = sample
        ? sample.ref + " → " + insts.filter(i => i.doc === first.doc).slice(0, 4).map(i => i.designator(sample)).join(", ") + (insts.filter(i => i.doc === first.doc).length > 4 ? ", …" : "")
        : inlineOnly ? plural(inlineList.length, "channel") + " active (" + inlineList.slice(0, 4).map(x => x.channel.label).join(", ") + (inlineList.length > 4 ? ", …" : "") + ")." : "";
      preview.hidden = !preview.textContent;
      applyNaming.button.hidden = syncBoard.button.hidden = inlineOnly;
      d?.update({status:message});
      const board = boardOf();
      if (!list.length && !inlineList.length) {channelsBody.replaceChildren(K.empty({text:"This project has no channels. Give a sheet symbol a Repeat(CH,1,4) designator, point several sheet symbols at one sheet, or use Edit › Repeat as channels."})); return;}
      const table = el("table", null, "ui-table"), head = el("tr"), body = el("tbody"), thead = el("thead");
      for (const [t, cls] of [["Channel"], ["Sheet"], ["Parts", "is-number"], ["On board", "is-number"], ["Room"]]) head.append(el("th", t, cls));
      thead.append(head); table.append(thead, body);
      const row = (label, sheet, parts, id) => {
        const placed = board ? board.items.filter(i => isPart(i) && i.channel === id).length : 0, room = board ? R().list(board).find(r => r.channel === id) : null;
        const tr = el("tr");
        tr.append(el("td", label), el("td", sheet), el("td", String(parts), "is-number"), el("td", board ? placed + " / " + parts : "—", "is-number"), el("td", room ? room.name : "—"));
        body.append(tr);
      };
      for (const c of list) row(c.label, c.sheetName, insts.filter(i => i.channelScope === c.id).reduce((n, i) => n + i.doc.items.filter(isPart).length, 0), c.id);
      for (const {channel: ch, doc: sdoc} of inlineList) {
        const memberIds = new Set(Object.values(ch.members || {}));
        row(ch.role === "master" ? ch.label + " (Master)" : ch.role === "unlinked" ? ch.label + " (Unlinked)" : ch.label, sdoc.name,
          sdoc.items.filter(i => isPart(i) && memberIds.has(i.id)).length, ch.id);
      }
      channelsBody.replaceChildren(table);
    }
    naming.onchange = () => {state.naming = naming.value; paint();};
    template.oninput = () => {if (/\{(ref|num|num0)\}/.test(template.value)) {state.template = template.value; paint();}};
    digits.onchange = () => {state.digits = +digits.value; paint();};
    const applyNaming = {label:"Apply naming", run:() => {
      if (!isCurrent()) return;
      const touched = [{fields:["multichannel"]}];
      h.edit(() => {store(h.project(), state); renameChannels(h.project(), "*", touched);}, undefined, () => touched);
      message = "Channel naming saved; board designators follow it."; paint();
      return false;
    }};
    const syncBoard = {label:"Update board from channels", role:"primary", run:() => {
      if (!isCurrent()) return;
      if (JSON.stringify(settings(h.project())) !== JSON.stringify({...settings(h.project()), ...state})) h.edit(() => store(h.project(), state), undefined, [{fields:["multichannel"]}]);
      const plan = runSync();
      if (plan) {
        // Sync can select this project's board. Subsequent actions belong to it.
        isCurrent = WaffleProjectSession.capture(h, {document:true});
        message = syncSummary(plan) + (plan.issues.length ? " " + plan.issues.slice(0, 3).join(" ") : "");
        paint();
      }
      return false;
    }};
    const board = boardOf(), actions = [applyNaming, {label:"Close", role:"dismiss"}, syncBoard];
    if (board && R().list(board).length) actions.unshift({label:"Copy room formats…", role:"utility", run:() => {
      queueMicrotask(() => isCurrent() && h.act("room-replicate"));
    }});
    d = WaffleShell.dialog({title:"Multichannel", labelWidth:120, body:[form, preview, roomsNote, K.section("Channels", {quiet:true}, channelsBody)], actions});
    paint();
    return d;
  }
  function openReplicate() {
    const h = HOST, board = boardOf();
    if (!board) {h.info("Add a board layout first."); return;}
    if (h.doc().id !== board.id) h.selectDocument(board.id);
    const current = WaffleProjectSession.capture(h, {document:true});
    const rooms = R().list(board);
    if (!rooms.length) {h.info("This board has no rooms. Use Design → Update board from channels to create channel rooms."); return;}
    const d = dialog("Copy room formats", "mc-replicate");
    const picked = R().roomFor(board, {selection: h.selection()});
    const form = el("div", null, "work-form mc-form"), refSel = el("select"); refSel.setAttribute("aria-label", "Reference room");
    const copper = R().roomCopper(board);
    for (const r of rooms) refSel.add(new Option(r.name + " (" + R().members(board, r).length + " parts, " + copper.get(r).owned.length + " copper)", r.id));
    const idle = idleWhy(h.project());
    refSel.value = (picked || referenceGuess(board, rooms.filter(r => r.channel && !idle(r))) || rooms[0]).id;
    const l = el("label"); l.append(el("span", "Reference room"), refSel); form.append(l); d.append(form);
    const targetsBox = el("fieldset", null, "mc-targets"); targetsBox.append(el("legend", "Apply to")); d.append(targetsBox);
    const opts = el("fieldset", null, "mc-options"); opts.append(el("legend", "Copy"));
    check(opts, "Component placement (turned and mirrored per room)", true, true);
    const routing = check(opts, "Routing: tracks, vias and polygon pours", true);
    const replace = check(opts, "Replace existing routing in the target rooms", true);
    const locked = check(opts, "Skip locked rooms, components and copper", true);
    const shape = check(opts, "Room shape", true);
    d.append(opts);
    const report = el("div", null, "mc-report"); report.setAttribute("role", "status"); d.append(report);
    let boxes = [];
    // One row per room: whether to copy to it, its rotation and mirror, preset from its outline (detectTurn).
    function targets() {
      targetsBox.querySelectorAll(":scope > :not(legend)").forEach(n => n.remove()); boxes = [];
      const ref = rooms.find(r => r.id === refSel.value);
      for (const r of rooms) {
        if (r === ref) continue;
        const same = sameChannelGroup(ref, r), why = idle(r);
        const c = check(targetsBox, r.name + (r.locked ? " (locked)" : "") + (why ? " (" + why + ")" : same ? "" : " · another sheet"), same && !why);
        const seen = detectTurn(ref, r) || TURNS[0], rot = el("select"); rot.setAttribute("aria-label", "Rotation of " + r.name);
        for (const a of [0, 90, 180, 270]) rot.add(new Option(a + "°", a));
        rot.value = String(seen.rotation); targetsBox.append(rot);
        const mir = check(targetsBox, "Mirror", seen.mirror); mir.setAttribute("aria-label", "Mirror " + r.name);
        c.dataset.room = r.id; boxes.push({c, rot, mir, seen});
      }
      if (!boxes.length) targetsBox.append(el("p", "No other rooms.", "work-note"));
    }
    // A turn the user left as detected stays the engine's to detect, so the report says where it came from.
    const options = () => {const on = boxes.filter(b => b.c.checked); return {reference:refSel.value, targets:on.map(b => b.c.dataset.room),
      transforms:Object.fromEntries(on.filter(b => +b.rot.value !== b.seen.rotation || b.mir.checked !== b.seen.mirror).map(b => [b.c.dataset.room, {rotation:+b.rot.value, mirror:b.mir.checked}])),
      routing:routing.checked, replaceRouting:replace.checked, skipLocked:locked.checked, copyShape:shape.checked};};
    function show(plan, done) {
      report.replaceChildren(el("p", (done ? "" : "Preview: ") + replicateSummary(plan)));
      const issues = replicateIssues(plan);
      if (issues.length) {const ul = el("ul"); for (const t of issues) ul.append(el("li", t)); report.append(ul);}
    }
    function plan() {
      if (!current()) {d.close(); return null;}
      const o = options(); if (!o.targets.length) {report.replaceChildren(el("p", "Choose at least one target room.")); return null;}
      try {return replicatePlan(h.project(), board.id, h.defs(), o);} catch (e) {report.replaceChildren(el("p", e.message)); return null;}
    }
    refSel.onchange = () => {targets(); report.replaceChildren();};
    const actions = el("div", null, "work-actions");
    button(actions, "Close", () => d.close());
    button(actions, "Preview", () => {const p = plan(); if (p) show(p, false);});
    button(actions, "Apply", () => {
      const p = plan(); if (!p) return;
      const touched = [];
      h.edit(() => applyReplicate(h.project(), p, h.defs(), touched), undefined, () => touched);
      show(p, true); h.info(replicateSummary(p));
    }, true);
    d.append(actions);
    globalThis.WaffleShell?.adoptDialog?.(d, {title:d.firstElementChild, body:[form,targetsBox,opts,report], actions});
    targets(); d.showModal();
  }
  const ACTIONS = {"multichannel":() => openManager(), "mc-sync":() => runSync(), "room-replicate":() => openReplicate()};
  let installed = false;
  function install(host) {
    HOST = host;
    for (const [a, f] of Object.entries(ACTIONS)) host.registerAction(a, () => {try {f();} catch (e) {host.info(e.message);}});
    if (installed) return;
    installed = true;
    const NC = globalThis.WaffleNavCommon;
    if (NC?.menuItem) {
      NC.menuItem("project", "multichannel", "Multichannel…", {after:"blocks"});
      NC.menuItem("design", "mc-sync", "Update board from channels", {separator:true});
      NC.menuItem("design", "room-replicate", "Rooms: Copy room formats…", {after:"mc-sync", scope:"pcb"});
    }
  }
  const boot = () => globalThis.WaffleNavCommon?.ready?.(install);
  if (globalThis.WaffleNavCommon) boot(); else if (globalThis.document?.addEventListener) document.addEventListener("DOMContentLoaded", boot, {once:true});

  return {NAMING, settings, validate, store, designator, formulaDesignator, overrideKey, overrideOf, setOverride, clearOverrides, overrideRows, decorate, instances, channels, inlineChannels, unsettled, staleRooms, chLink, baseLink, virtual, sheetParts, ercParts, netlist,
    ecoRooms, syncPlan, applySync, renameChannels, syncSummary, detectTurn, replicatePlan, applyReplicate, replicateSummary, replicateIssues, install};
})();
