"use strict";
// Schematic placement (Altium-style, clean-room): repeat placement with auto-increment,
// the Tab properties popover for the object on the cursor, net label placement without a
// prompt per click, and Mirror X / Mirror Y for parts, wires and graphics.
//
// The editor calls in while a tool is active:
//   beginPart(def)                      a new Place Component session (resets the template)
//   ghostPart(def, project)             {ref, value, mirror} for the floating part
//   decorate(part, def, project)        applies the template to a part about to be placed
//   mirrorGhost(axis, angle)            X/Y while placing a part -> the new ghost angle
//   mirrorFloating(axis)                X/Y while placing a power port, port, off sheet or bus entry
//   placeLabel(p, ctx) / labelGhost(p)  net label tool on schematics
//   placed(mode, opts)                  sch-objects.js after each power port, port or off sheet
//   popover(ctx)                        Tab: the non-modal properties popover
//   mirrorItems(doc, defs, ids, axis, pivot?)  mirror objects in place; returns the count
// A part stores mirroring as `mirror: true` (a flip of the symbol's local X before its
// rotation), which model.js honours in Waffle.world(), so pins, wires and nets follow.
globalThis.WaffleSchPlace = (() => {
  const KEY = "atrium-sch-place";
  let memory = {};
  function readPrefs() {
    try {const raw = globalThis.localStorage?.getItem(KEY); if (raw) return JSON.parse(raw) || {};} catch {}
    return memory;
  }
  function prefs() {
    const p = readPrefs();
    return {autoIncrement:(globalThis.WafflePref ? WafflePref.get("general.autoIncrement", p.autoIncrement !== false) : p.autoIncrement) !== false, step:Number.isInteger(p.step) && p.step !== 0 && Math.abs(p.step) < 1000 ? p.step : 1};
  }
  function setPrefs(change) {
    const next = {...readPrefs(), ...change}; memory = next;
    try {globalThis.localStorage?.setItem(KEY, JSON.stringify(next));} catch {}
    return prefs();
  }
  const toggleAutoIncrement = () => { const v = !prefs().autoIncrement; if (!globalThis.WafflePref) return setPrefs({autoIncrement:v}).autoIncrement; WafflePref.set("general.autoIncrement", v); return prefs().autoIncrement; };

  // ------------------------------------------------------------------ names
  // The trailing number steps: R1 -> R2, D0 -> D1, NET_A1 -> NET_A2, D09 -> D10. Names
  // without a trailing number, and bus names such as D[0..7], are returned unchanged.
  function increment(text, step = 1) {
    const s = String(text ?? ""), m = /^(.*?)(\d+)$/.exec(s);
    if (!m || /\]$/.test(s)) return s;
    const n = Math.max(0, +m[2] + step), digits = String(n);
    return m[1] + (m[2].length > 1 && m[2][0] === "0" ? digits.padStart(m[2].length, "0") : digits);
  }
  const refsIn = project => new Set((project?.documents || []).flatMap(d => d.items.filter(i => i.kind === "part" && i.ref).map(i => i.ref.toUpperCase())));
  // The first free name from `name`, stepping its trailing number (or appending 1).
  function nextFree(name, used, step = 1) {
    let n = String(name || "U1");
    if (!/\d$/.test(n)) n += "1";
    for (let guard = 0; used.has(n.toUpperCase()) && guard < 100000; guard++) n = increment(n, step > 0 ? step : 1);
    return n;
  }
  const prefixOf = ref => /^(.*?)\d+$/.exec(String(ref || ""))?.[1] ?? String(ref || "").replace(/\?$/, "");

  // ------------------------------------------------------------------ parts
  let part = {def:null, ref:"", value:null, mirror:false, unit:null, displayMode:0, pkgRef:"", sheetId:null};
  function beginPart(def) {part = {def:def?.id || null, ref:"", value:null, mirror:false, unit:null, displayMode:0, pkgRef:"", sheetId:null};}
  const sameDef = def => part.def === (def?.id || null);
  function parseGate(raw, count) {
    const p = Waffle.parseGateRef(raw, count);
    if (!p.explicit) return {ref:String(raw || "").trim(), unit:count > 1 ? 1 : null, explicit:false};
    return p.outOfRange ? {...p, unit:Math.min(count, Math.max(1, p.unit)), outOfRange:false} : p;
  }
  function scanProject(project, targetKey) {
    const used = new Set(), same = [];
    for (const d of project?.documents || []) {
      const sch = d.kind === "schematic";
      for (const i of d.items) {
        if (i.kind !== "part" || !i.ref || String(i.ref).includes("?")) continue;
        const k = i.ref.toUpperCase();
        used.add(k);
        if (sch && targetKey && k === targetKey) same.push(i);
      }
    }
    return {used, same};
  }
  function joinPackage(same, def, count, wantUnit, autoUnit) {
    if (!same.length || same.some(i => i.def !== def.id)) return null;
    const units = new Set();
    for (const i of same) {
      const u = Waffle.unitOf(i) || 1;
      if (units.has(u)) return null;
      units.add(u);
    }
    if (units.size >= count) return null;
    let u = 0;
    if (wantUnit && !units.has(wantUnit) && wantUnit <= count) u = wantUnit;
    else if (autoUnit) for (let k = 1; k <= count; k++) if (!units.has(k)) {u = k; break;}
    return u ? {ref:same[0].ref, unit:u, packagePart:same[0], hasMore:units.size + 1 < count} : null;
  }
  function planPart(def, project, doc = null) {
    const count = Waffle.unitCount(def), multi = count > 1;
    const prefix = Waffle.designatorPrefix("", def), auto = prefs().autoIncrement;
    if (!auto) {
      if (!part.ref) return {ref:prefix + "?", unit:null, packagePart:null, hasMore:false};
      if (part.ref.includes("?")) return {ref:part.ref, unit:null, packagePart:null, hasMore:false};
      const parsed = parseGate(part.ref, count);
      const same = multi ? scanProject(project, parsed.ref.toUpperCase()).same : [];
      const pkgPart = same.length && same.every(i => i.def === def.id) ? same[0] : null;
      return {ref:parsed.ref, unit:parsed.unit, packagePart:pkgPart, hasMore:false};
    }
    if (part.ref && part.ref.includes("?")) return {ref:part.ref, unit:null, packagePart:null, hasMore:false};
    const step = prefs().step;
    if (part.ref) {
      const parsed = parseGate(part.ref, count), numbered = /\d$/.test(parsed.ref);
      const targetKey = multi && numbered ? parsed.ref.toUpperCase() : "";
      const {used, same} = scanProject(project, targetKey);
      if (multi) {
        if (numbered) {
          const joined = joinPackage(same, def, count, parsed.unit, !parsed.explicit);
          if (joined) return joined;
        }
        const ref = numbered && !used.has(targetKey) ? parsed.ref : nextFree(parsed.ref, used, step);
        return {ref, unit:parsed.unit, packagePart:null, hasMore:true};
      }
      return {ref:nextFree(part.ref, used, step), unit:null, packagePart:null, hasMore:false};
    }
    const continueRun = multi && part.pkgRef && (!doc || !part.sheetId || part.sheetId === doc.id);
    const {used, same} = scanProject(project, continueRun ? part.pkgRef.toUpperCase() : "");
    const forcedUnit = multi && Number.isInteger(part.unit) && part.unit >= 1 && part.unit <= count ? part.unit : null;
    if (continueRun) {
      const joined = joinPackage(same, def, count, forcedUnit || 1, !forcedUnit);
      if (joined) return joined;
    }
    return {ref:nextFree(prefix + "1", used, 1), unit:multi ? (forcedUnit || 1) : null, packagePart:null, hasMore:multi};
  }
  function ghostPart(def, project, doc = null) {
    if (!sameDef(def)) beginPart(def);
    const plan = planPart(def, project, doc);
    const out = {ref:plan.ref, mirror:part.mirror};
    if (plan.unit != null) out.unit = plan.unit;
    if (part.displayMode > 0) { out.displayMode = part.displayMode; if (part.displayMode === 1) out.alt = true; }
    const val = part.value != null ? part.value : plan.packagePart?.value;
    if (val != null) out.value = val;
    return out;
  }
  function decorate(item, def, project, doc = null) {
    if (!sameDef(def)) beginPart(def);
    const plan = planPart(def, project, doc);
    item.ref = plan.ref;
    if (plan.unit != null) {item.unit = plan.unit; delete item.part;}
    else delete item.unit;
    if (part.displayMode > 0) { item.displayMode = part.displayMode; if (part.displayMode === 1) item.alt = true; else delete item.alt; }
    else { delete item.displayMode; delete item.alt; }
    if (part.value != null) item.value = part.value;
    else if (plan.packagePart?.value != null) item.value = plan.packagePart.value;
    if (plan.packagePart?.link) item.link = plan.packagePart.link;
    // Generic parts (generic-parts-ui.js): the per-part ratings and description go with the value.
    if (part.parameters) item.parameters = JSON.parse(JSON.stringify(part.parameters));
    if (part.mirror) item.mirror = true;
    // The next copy continues from this one (R10 -> R11) once a designator was typed,
    // or completes remaining gates of the current placement run's multi-part package.
    if (prefs().autoIncrement && !String(item.ref || "").includes("?")) {
      if (plan.unit != null) {
        part.pkgRef = plan.hasMore ? item.ref : "";
        part.sheetId = plan.hasMore ? (doc?.id || null) : null;
        part.unit = null;
      }
      if (part.ref) part.ref = plan.hasMore ? item.ref : increment(item.ref, prefs().step);
    }
    return item;
  }
  // The popover's template: {ref, value, mirror, unit, displayMode}; ref "" means the next free designator.
  function setTemplate(change) {
    for (const k of ["ref", "value", "mirror", "parameters", "unit", "displayMode"]) if (change && k in change) {
      part[k] = k === "ref" ? String(change.ref || "").trim() : change[k];
      if (k === "ref") {part.pkgRef = ""; part.sheetId = null;}
    }
  }
  function mirrorGhost(axis, angle = 0) {
    part.mirror = !part.mirror;
    return axis === "x" ? (360 - angle) % 360 : (540 - angle) % 360;
  }

  // ------------------------------------------------------------------ power, ports, labels
  const POWER_PRESETS = [["GND", "gnd"], ["VCC", "bar"], ["+3V3", "bar"], ["+5V", "bar"], ["+12V", "bar"], ["AGND", "signal"], ["EARTH", "earth"]];
  // The power-port glyph a net name implies (Altium's convention, and the MCP add_power_port
  // default): returns -> ground styles, negative rails -> arrow, other supplies -> bar.
  // null when the name says nothing, so the current style stays.
  function powerStyleFor(name) {
    const n = String(name ?? "").trim().toUpperCase().replace(/\u2212/g, "-").replace(/[\s_]+/g, "");
    if (!n) return null;
    if (/^(EARTH|PE|FG|PROTECTIVEEARTH)$|^(CHASSIS|CHGND|SHIELD|FRAME)/.test(n)) return "earth";
    if (/^(AGND|GNDA|SGND|GNDS|ANALOGGROUND|SIGNALGROUND)$/.test(n)) return "signal";
    if (/^(GND|VSS|0V$|COM$|GROUND|DGND|PGND)/.test(n)) return "gnd";
    if (/^-|^VEE|^VNEG|^VBB/.test(n)) return "arrow";
    if (/^\+|^\d+(\.\d+)?V|^\d+V\d|^V(CC|DD|BAT|BUS|IN|OUT|REF|SYS|IO|PP|CORE|MOT|AUX|\d)/.test(n)) return "bar";
    return null;
  }

  let lastPower = {text:"GND", style:"gnd"}, names = {port:"PORT1", offsheet:"NET1"}, label = "NetLabel1";
  const power = () => ({...lastPower});
  const lastName = kind => names[kind] || "NET1";
  // After each placement: power ports remember the net; ports and off sheet connectors step.
  function placed(mode, o) {
    if (mode === "power") {lastPower = {text:o.text, style:o.style, ...(o.styleChosen ? {styleChosen:true} : {})}; return o;}
    if (mode === "port" || mode === "offsheet") {
      if (prefs().autoIncrement) o.text = increment(o.text, prefs().step);
      names[mode] = o.text;
    }
    return o;
  }
  function labelGhost(p) {return {id:"preview", kind:"netlabel", x:p[0], y:p[1], text:label};}
  function placeLabel(p, ctx) {
    const item = {id:Waffle.id(), kind:"netlabel", x:p[0], y:p[1], text:label};
    ctx.edit(() => ctx.doc().items.push(item), undefined, [item]);
    const was = label;
    if (prefs().autoIncrement) label = increment(label, prefs().step);
    ctx.info(was + " placed. Click to place " + label + ". Tab edits the name; Escape or right-click ends.");
    return item;
  }

  // ------------------------------------------------------------------ mirror
  const norm = a => ((Math.round(a) % 360) + 360) % 360;
  function mirrorable(i, kind) {
    if (kind !== "schematic") return false;
    return i.kind === "part" || !!i.points || ["netlabel", "label", "junction", "power", "port", "offsheet", "busentry", "noerc", "directive", "sheetsymbol", "textframe", "image", "compilemask", "blanket"].includes(i.kind);
  }
  function refPoint(i) {return i.points ? i.points[0] : [i.x, i.y];}
  function pivotOf(doc, defs, items) {
    if (items.length === 1 && !items[0].points) return refPoint(items[0]).slice();
    const pts = [];
    for (const i of items) {const b = Waffle.bounds(Waffle.itemPoints(i, defs.get?.(i.def), "schematic")); if (b) pts.push([b[0], b[1]], [b[2], b[3]]);}
    const b = Waffle.bounds(pts) || [0, 0, 0, 0], g = (doc.grid || 1.27) / 2;
    return [Waffle.snap((b[0] + b[2]) / 2, g), Waffle.snap((b[1] + b[3]) / 2, g)];
  }
  // Mirror the objects among `ids` about a vertical (axis "x") or horizontal ("y") line
  // through `pivot` (default: a single object's origin, or the selection's centre). Wires
  // that are not mirrored themselves keep their ends on the moved pins, and a power port, port
  // or net label sitting on a pin alone (Waffle.pinTags) goes with it; avoidPinShorts: false
  // leaves both to the plain wire stretch. split: false (mid-drag) leaves cutting a wire under a lone
  // part to the drop; wired collects what the wire finish changed.
  function mirrorItems(doc, defs, ids, axis, pivot, touched, {avoidPinShorts = true, detach = false, split = true, wired = null} = {}) {
    const A = Waffle, set = ids instanceof Set ? ids : new Set(ids);
    const items = doc.items.filter(i => set.has(i.id) && mirrorable(i, doc.kind || "schematic"));
    if (!items.length) return 0;
    const WE = globalThis.WaffleWireEdit;
    const beforePolys = WE?.wireSnapshot?.(doc, defs, items) || [];
    const changed = new Set(items);
    if (touched) for (const item of items) touched.add(item);
    const c = pivot || pivotOf(doc, defs, items), fx = axis === "x";
    const m = v => +(2 * (fx ? c[0] : c[1]) - v).toFixed(6);
    const P = ([x, y]) => fx ? [m(x), y] : [x, m(y)];
    const regularWires = detach ? [] : doc.items.filter(i => i.kind === "wire" && !set.has(i.id) && !A.isImplicitWire?.(i));
    const tagsPlan = new Map(), partTags = new Set();
    if (avoidPinShorts && !detach) {
      for (const i of items) if (i.kind === "part") {
        const list = A.pinTags(doc, defs, i, set);
        tagsPlan.set(i, list);
        for (const t of list) partTags.add(t.id);
      }
    }
    const implicitPlan = new Map();
    const allImplicit = detach ? [] : doc.items.filter(i => A.isImplicitWire?.(i) && !set.has(i.id));
    if (allImplicit.length) {
      const pinTargets = new Map();
      for (const i of items) if (i.kind === "part") {
        const a = i.angle || 0, at = P([i.x, i.y]), def = defs.get(i.def);
        const beforePins = A.pins(i, def, "schematic");
        const afterPins = A.pins({...i, x:at[0], y:at[1], angle:fx ? norm(360 - a) : norm(540 - a), mirror:!i.mirror}, def, "schematic");
        for (let k = 0; k < beforePins.length; k++) {
          if (!A.same(beforePins[k].at, afterPins[k].at)) pinTargets.set(A.pointKey(beforePins[k].at), i);
        }
      }
      const singleArm = new Map();
      for (const w of regularWires) {
        if (!w.points || w.points.length < 2 || w.points.every(p => A.same(p, w.points[0]))) continue;
        for (const end of [w.points[0], w.points.at(-1)]) {
          const k = A.pointKey(end);
          if (!pinTargets.has(k) || A.wireArms(end, w.points) !== 1) continue;
          if (!singleArm.has(k)) singleArm.set(k, new Set());
          singleArm.get(k).add(w.id);
        }
      }
      for (const w of allImplicit) {
        const k = A.pointKey(w.points[0]), owner = pinTargets.get(k);
        if (!owner) continue;
        const movingAt = new Set([...set, ...partTags, ...(singleArm.get(k) || [])]);
        if (A.implicitExclusive(doc, defs, w.points[0], movingAt, null, 0)) {
          if (!implicitPlan.has(owner)) implicitPlan.set(owner, []);
          implicitPlan.get(owner).push(w);
        }
      }
    }
    const movedIds = new Set(set);
    for (const i of items) {
      if (i.kind === "part") {
        const a = i.angle || 0, at = P([i.x, i.y]), def = defs.get(i.def);
        const old = A.pins(i, def, "schematic").map(q => q.at), keys = new Set(old.map(A.pointKey));
        const attached = regularWires.filter(w => !w.points.every(p => A.same(p, w.points[0])) && (keys.has(A.pointKey(w.points[0])) || keys.has(A.pointKey(w.points.at(-1)))));
        const saved = attached.map(w => w.points.map(q => q.slice()));
        const tags = avoidPinShorts ? (tagsPlan.get(i) || []) : [];
        const before = attached.length || tags.length ? A.pinGroups(doc.items, defs) : null;
        const partImplicit = implicitPlan.get(i) || [];
        const moved = A.transformPart({kind:"schematic", items:doc.items, grid:doc.grid}, i, def, {x:at[0], y:at[1], angle:fx ? norm(360 - a) : norm(540 - a), mirror:!i.mirror}, [...regularWires, ...partImplicit, ...tags], {defs, avoidPinShorts, selected: movedIds});
        for (const obj of moved) { movedIds.add(obj.id); changed.add(obj); if (touched) touched.add(obj); }
        if (!i.mirror) delete i.mirror;
        // Pins that swapped sides drag their wires across each other; when that would join or
        // split nets, each wire leaves its pin outward and loops around instead, if that keeps them.
        if (before && !A.sameGroups(before, A.pinGroups(doc.items, defs))) {
          const routed = attached.map(w => w.points);
          attached.forEach((w, n) => {w.points = saved[n];});
          detour(doc, defs, i, def, old, attached, saved, before);
          if (A.sameGroups(before, A.pinGroups(doc.items, defs))) {for (const wire of attached) {changed.add(wire); if (touched) touched.add(wire);}}
          else attached.forEach((w, n) => {w.points = routed[n];});
        }
        continue;
      }
      if (i.points) {
        i.points = i.points.map(P);
        if (i.kind === "blanket" && i.points.length >= 3) {
          const b = A.bounds(i.points);
          i.x = b[0]; i.y = b[1]; i.w = b[2] - b[0]; i.h = b[3] - b[1];
        }
        continue;
      }
      switch (i.kind) {
        case "sheetsymbol": {
          // Wires that are not mirrored themselves keep their ends on the moved entries, unless
          // their new routes would join or split nets; then they stay where they were.
          const follow = detach ? null : globalThis.WaffleSchObjects?.entryWires(doc, defs, i, set);
          const held = (follow?.affected || []).map(o => [o, o.points, o.x, o.y]);
          const nets = () => {const c = A.connectivity({kind:"schematic", items:doc.items}, defs); return held.map(([o]) => c.byWire.get(o.id) || "");};
          const before = held.length ? {nets:nets(), pins:A.pinGroups(doc.items, defs)} : null;
          if (fx) i.x = m(i.x + i.w); else i.y = m(i.y + i.h);
          for (const e of i.entries || []) {
            if (fx) {if (e.side === "left" || e.side === "right") e.side = e.side === "left" ? "right" : "left"; else e.offset = +(i.w - e.offset).toFixed(6);}
            else if (e.side === "top" || e.side === "bottom") e.side = e.side === "top" ? "bottom" : "top"; else e.offset = +(i.h - e.offset).toFixed(6);
          }
          if (!follow) break;
          follow.apply(); follow.finish();
          if (before && (shorted(before.nets, nets()) || !A.sameGroups(before.pins, A.pinGroups(doc.items, defs)))) {
            const added = new Set(follow.affected.filter(o => !held.some(([h]) => h === o)));
            for (const [o, points, x, y] of held) if (points) o.points = points; else [o.x, o.y] = [x, y];
            let n = 0;
            for (const o of doc.items) if (!added.has(o)) doc.items[n++] = o;
            doc.items.length = n;
          } else for (const obj of follow.affected) {changed.add(obj); if (touched) touched.add(obj);}
          break;
        }
        case "textframe": case "image": case "compilemask": case "blanket": {
          const x0 = Math.min(i.x, i.x + i.w), y0 = Math.min(i.y, i.y + i.h), w = Math.abs(i.w), h = Math.abs(i.h);
          i.x = fx ? m(x0 + w) : x0; i.y = fx ? y0 : m(y0 + h); i.w = w; i.h = h;
          break;
        }
        default: {
          const at = P([i.x, i.y]); i.x = at[0]; i.y = at[1];
          if (i.kind === "power") {
            const d = i.direction || 0;
            if (fx && (d === 0 || d === 2)) i.direction = 2 - d;
            if (!fx && (d === 1 || d === 3)) i.direction = 4 - d;
          } else if (i.kind === "port" || i.kind === "offsheet" || i.kind === "directive") i.angle = fx ? norm(180 - (i.angle || 0)) : norm(-(i.angle || 0));
          else if (i.kind === "busentry") i.angle = fx ? norm(270 - (i.angle || 0)) : norm(90 - (i.angle || 0));
        }
      }
    }
    if (WE?.finish) {
      const finished = WE.finish(doc, defs, changed, {allowSplit: split && items.length === 1 && items[0].kind === "part", beforePolys});
      if (touched) for (const j of finished) touched.add(j);
      wired?.push(...finished);
    }
    return items.length;
  }
  // True when two wires on different nets (or unconnected) now share one.
  function shorted(before, after) {
    for (let x = 0; x < after.length; x++) for (let y = x + 1; y < after.length; y++)
      if (after[x] && after[x] === after[y] && before[x] !== before[y]) return true;
    return false;
  }
  // Re-route each wire end from its old pin position to the pin's new one. The wire is cut
  // back one step from the old pin (which the other pin now occupies), or to the nearest
  // T-join before that, keeping the T-joins along it, and reconnected with a side step
  // (alternating sides, widening).
  function detour(doc, defs, part, def, old, attached, saved, before) {
    const A = Waffle, now = A.pins(part, def, "schematic").map(q => q.at), g = Math.max(doc.grid || 1.27, 1.27) * 2;
    const moved = new Map(old.map((q, n) => [A.pointKey(q), now[n]]));
    const r6 = q => q.map(c => +c.toFixed(6)), moving = new Set([part.id]);
    const xs = [...now.map(q => q[0]), part.x], ys = [...now.map(q => q[1]), part.y];
    const bx0 = Math.min(...xs), bx1 = Math.max(...xs), by0 = Math.min(...ys), by1 = Math.max(...ys);
    const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
    const ends = [];
    for (let wi = 0; wi < attached.length; wi++) {
      const w = attached[wi], base = saved ? saved[wi] : w.points;
      for (const end of [0, 1]) {
        const pts = end ? base.slice().reverse() : base.slice(), O = pts[0], T = moved.get(A.pointKey(O));
        if (!T || A.same(T, O) || pts.length < 2) continue;
        ends.push({wi, w, end, pts, O, T});
      }
    }
    const attempts = [];
    for (const bypassAll of [false, true]) for (const step of [g, g / 2, g / 4, g * 1.5]) for (const sideSign of [1, -1]) attempts.push([step, sideSign, bypassAll]);
    for (const [step, sideSign, bypassAll] of attempts) {
      if (saved) attached.forEach((w, n) => { w.points = saved[n].map(q => q.slice()); });
      // Compute raw tap clearance and edge grouping for each wire end.
      const edgeLists = new Map(), oEdgeLists = new Map();
      const info = ends.map(item => {
        const {w, end, O, T} = item;
        const pts = end ? w.points.slice().reverse() : w.points.slice();
        const horizontal = Math.abs(T[0] - cx) >= Math.abs(T[1] - cy);
        const dir = horizontal ? (T[0] >= cx ? 1 : -1) : (T[1] >= cy ? 1 : -1);
        const eKey = (horizontal ? "h" : "v") + dir;
        if (!edgeLists.has(eKey)) edgeLists.set(eKey, []);
        edgeLists.get(eKey).push(item);
        const oHoriz = Math.abs(O[0] - cx) >= Math.abs(O[1] - cy);
        const oDir = oHoriz ? (O[0] >= cx ? 1 : -1) : (O[1] >= cy ? 1 : -1);
        const oKey = (oHoriz ? "h" : "v") + oDir;
        if (!oEdgeLists.has(oKey)) oEdgeLists.set(oKey, []);
        oEdgeLists.get(oKey).push(item);
        const adj = pts[1], len = Math.hypot(adj[0] - O[0], adj[1] - O[1]);
        const maxTap = Math.min(step, len * 0.75, ...A.wireTaps(doc.items, defs, {id: w.id, points: [O, adj]}, moving).map(p => Math.hypot(p[0] - O[0], p[1] - O[1])));
        return {item, pts, horizontal, dir, eKey, oKey, adj, len, maxTap, tap: 0};
      });
      const oRank = new Map();
      for (const [, list] of oEdgeLists) {
        const n = list.length;
        list.forEach((it, idx) => oRank.set(it, {idx, n}));
      }
      // Reserve [0, minGap/2) for outward P1 lanes and [minGap/2, minGap] for staggered R0 drops
      // so no outward pin turn overlaps any drop corner or surviving wire segment.
      const minGap = new Map();
      for (const row of info) {
        const {item, len, maxTap, oKey} = row;
        const {idx, n} = oRank.get(item);
        const frac = 0.55 + 0.4 * (n - idx) / (n + 1);
        row.tap = len > 1e-6 && maxTap > 1e-6 ? Math.max(Math.min(maxTap, 0.2), maxTap * frac) : 0;
        if (row.tap > 0) minGap.set(oKey, Math.min(minGap.get(oKey) ?? Infinity, maxTap * 0.5));
      }
      const edgeCounts = new Map();
      let bypassIdx = 0;
      for (const row of info) {
        const {item, pts, horizontal, dir, eKey, adj, len, tap} = row;
        const {w, end, O, T} = item;
        const edgeIdx = edgeCounts.get(eKey) || 0, edgeTotal = edgeLists.get(eKey).length;
        edgeCounts.set(eKey, edgeIdx + 1);
        const rest = len > tap && tap > 0 ? [r6([O[0] + (adj[0] - O[0]) / len * tap, O[1] + (adj[1] - O[1]) / len * tap]), ...pts.slice(1)] : pts.slice(1);
        const avail = minGap.get(eKey);
        const laneStep = avail ? avail / (edgeTotal + 1) : step / 2;
        const outDist = (horizontal ? (dir > 0 ? bx1 - T[0] : T[0] - bx0) : (dir > 0 ? by1 - T[1] : T[1] - by0)) + (edgeIdx + 1) * laneStep;
        const P1 = horizontal ? [T[0] + dir * outDist, T[1]] : [T[0], T[1] + dir * outDist], R0 = rest[0];
        const collinear = horizontal ? Math.abs(P1[1] - R0[1]) < 1e-6 : Math.abs(P1[0] - R0[0]) < 1e-6;
        const sameSide = (collinear || !bypassAll) && (horizontal ? (dir > 0 ? R0[0] >= bx1 - 1e-6 : R0[0] <= bx0 + 1e-6) : (dir > 0 ? R0[1] >= by1 - 1e-6 : R0[1] <= by0 + 1e-6));
        let mid;
        if (sameSide) {
          mid = [P1, horizontal ? [P1[0], R0[1]] : [R0[0], P1[1]]];
        } else {
          const s = sideSign * (bypassIdx % 2 ? -1 : 1), bOff = (1 + (bypassIdx >> 1)) * step;
          bypassIdx++;
          if (horizontal) {
            const by = s > 0 ? by1 + bOff : by0 - bOff;
            mid = [P1, [P1[0], by], [R0[0], by]];
          } else {
            const bx = s > 0 ? bx1 + bOff : bx0 - bOff;
            mid = [P1, [bx, P1[1]], [bx, R0[1]]];
          }
        }
        const route = [T, ...mid, ...rest].map(r6);
        const clean = route.filter((q, n) => !n || !A.same(q, route[n - 1]));
        w.points = end ? clean.reverse() : clean;
      }
      if (!before || A.sameGroups(before, A.pinGroups(doc.items, defs))) return;
    }
  }
  // X / Y on a power port, port, off sheet connector or bus entry on the cursor.
  function mirrorFloating(axis) {
    const s = globalThis.WaffleSchObjects?.floating?.(), fx = axis === "x";
    if (!s) return false;
    if (s.mode === "power") {
      const d = s.direction ?? (["gnd", "signal", "earth"].includes(s.opts.style || "gnd") ? 3 : 1);
      if (fx && (d === 0 || d === 2)) s.direction = 2 - d; else if (!fx && (d === 1 || d === 3)) s.direction = 4 - d; else s.direction = d;
      return true;
    }
    if (s.mode === "port" || s.mode === "offsheet" || s.mode === "directive") {s.angle = fx ? norm(180 - (s.angle || 0)) : norm(-(s.angle || 0)); return true;}
    if (s.mode === "busentry") {s.angle = fx ? norm(270 - (s.angle || 0)) : norm(90 - (s.angle || 0)); return true;}
    return false;
  }

  // ------------------------------------------------------------------ No ERC on unused pins
  // Pins ERC would report as unconnected or floating (visible, not No Connect, on no net and
  // not on a sheet entry) on `doc`, limited to the parts in `ids` when given. Uses ERC's own
  // connectivity graph when erc.js is loaded, so the two always agree.
  function unusedPins(doc, defs, ids) {
    const E = globalThis.WaffleERC, only = ids ? new Set(ids) : null, out = [];
    if (E?.graph) {
      const g = E.graph(doc, defs);
      for (const c of g.contacts) {
        if ((only && !only.has(c.i.id)) || c.pin.hidden || c.pin.noConnect || g.noErc.has(c.key)) continue;
        if (g.netOf(c.key)?.name || g.entryGroups.has(g.physicalOf(c.key))) continue;
        out.push({part:c.i, pin:c.pin, at:c.pin.at});
      }
      return out;
    }
    const nets = Waffle.connectivity(doc, defs), marked = new Set(doc.items.filter(i => i.kind === "noerc").map(i => Waffle.pointKey([i.x, i.y])));
    for (const i of doc.items) {
      if (i.kind !== "part" || (only && !only.has(i.id))) continue;
      for (const q of Waffle.pins(i, defs.get(i.def), "schematic"))
        if (!q.hidden && !q.noConnect && !nets.byPin.get(i.id + "/" + q.number) && !marked.has(Waffle.pointKey(q.at))) out.push({part:i, pin:q, at:q.at});
    }
    return out;
  }
  // Place a Generic No ERC marker on each unused pin: returns the new items (already in doc).
  function noErcUnused(doc, defs, ids) {
    const seen = new Set(), items = [];
    for (const u of unusedPins(doc, defs, ids)) {
      const k = Waffle.pointKey(u.at);
      if (seen.has(k)) continue;
      seen.add(k); items.push({id:Waffle.id(), kind:"noerc", x:u.at[0], y:u.at[1]});
    }
    doc.items.push(...items);
    return items;
  }
  // Place › Directives › No ERC on Unused Pins: the selected parts, or the whole sheet.
  function noErcCommand(h) {
    const doc = h.doc();
    if (doc?.kind !== "schematic") {h.info("Open a schematic sheet first."); return 0;}
    const sel = new Set(h.selection?.() || []), parts = doc.items.filter(i => i.kind === "part" && sel.has(i.id));
    const ids = parts.length ? parts.map(i => i.id) : null;
    let added = [];
    if (unusedPins(doc, h.defs(), ids).length) h.edit(() => {added = noErcUnused(doc, h.defs(), ids);}, undefined, () => [{doc, items:added}]);
    const where = parts.length ? (parts.length === 1 ? parts[0].ref || "the selected part" : parts.length + " selected parts") : doc.name;
    h.info(added.length ? "Placed " + added.length + " No ERC marker" + (added.length === 1 ? "" : "s") + " on unused pins of " + where + ". Undo removes them." : "No unused pins on " + where + ".");
    h.redraw?.();
    return added.length;
  }

  // ------------------------------------------------------------------ Tab popover
  let pop = null;
  function el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); }
  function closePopover(ctx, focus = true, instant = false) {
    if (!pop) return;
    const box = pop, surface = globalThis.WaffleSurfaceMotion;
    pop = null;
    if (surface && box.classList.contains("ui-popover")) surface.popover(box, false, {instant, done:() => box.remove()});
    else box.remove();
    if (focus) ctx?.canvas?.focus?.();
  }
  // ctx: {tool(), pending(), project(), doc(), draw(), info(), canvas}
  function popover(ctx) {
    const switching = !!pop;
    closePopover(ctx, false, true);
    const tool = ctx.tool(), floating = globalThis.WaffleSchObjects?.floating?.();
    const kind = tool === "place" ? "part" : tool === "label" ? "label" : tool === "sch-place" ? floating?.mode : null;
    if (!kind) return false;
    const box = el("div", null, "sp-pop"); box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Placement properties");
    const form = el("form", null, "ui-dialog-body"); box.append(form);
    const redraw = () => ctx.draw();
    const row = (labelText, input) => {const l = el("label", null, "sp-row ui-field-row"); l.append(el("span", labelText), input); input.setAttribute("aria-label", labelText); form.append(l); return input;};
    const text = (labelText, value, set, placeholder) => {
      const i = el("input", null, "ui-field"); i.type = "text"; i.value = value ?? ""; i.autocomplete = "off"; i.spellcheck = false; if (placeholder) i.placeholder = placeholder;
      i.oninput = () => {set(i.value); redraw();}; return row(labelText, i);
    };
    const select = (labelText, value, options, set) => {
      const s = el("select", null, "ui-field"); for (const [v, t] of options) s.add(new Option(t, v)); s.value = value; s.onchange = () => {set(s.value); redraw();}; return row(labelText, s);
    };
    const check = (labelText, value, set) => {const i = el("input", null, "ui-checkbox"); i.type = "checkbox"; i.checked = !!value; i.onchange = () => {set(i.checked); redraw();}; return row(labelText, i);};
    const S = globalThis.WaffleSchObjects;
    let title = "Placement";
    switch (kind) {
      case "part": {
        const def = ctx.pending(); if (!sameDef(def)) beginPart(def);
        title = "Component · " + (def?.name || "");
        const ghost = ghostPart(def, ctx.project(), ctx.doc?.());
        text("Designator", part.ref, v => {setTemplate({ref:v});}, Waffle.gateLabel(ghost, def).ref);
        text("Comment", part.value ?? def?.value ?? def?.name ?? "", v => {part.value = v;});
        const gates = Waffle.unitCount?.(def) || 1;
        if (gates > 1) {
          const gateName = u => u <= 26 ? String.fromCharCode(64 + u) : "#" + u;
          const opts = [["", "Auto (next gate)"], ...Array.from({length: gates}, (_, idx) => [String(idx + 1), "Gate " + gateName(idx + 1)])];
          select("Gate", part.unit ? String(part.unit) : "", opts, v => { part.unit = v ? +v : null; });
        }
        const modes = def?.symbol && Waffle.displayModesOf ? Waffle.displayModesOf(def.symbol) : ["Normal"];
        if (modes.length > 1) {
          select("Display mode", String(Math.min(part.displayMode || 0, modes.length - 1)), modes.map((m, idx) => [String(idx), m]), v => { part.displayMode = Math.max(0, +v || 0); });
        }
        check("Mirrored", part.mirror, v => {part.mirror = v;});
        break;
      }
      case "label": title = "Net label"; text("Net name", label, v => {if (v.trim()) label = v.trim();}); break;
      case "power": {
        title = "Power port";
        const quick = el("div", null, "sp-quick");
        let net;
        for (const [t, style] of POWER_PRESETS) {
          const b = el("button", t, "ui-button sp-quick-button"); b.type = "button"; b.dataset.size = "sm";
          b.onclick = () => {floating.opts.text = t; floating.opts.style = style; floating.direction = undefined; lastPower = {text:t, style}; chosen = false; delete floating.opts.styleChosen; net.value = t; styleSel.value = style; ctx.info("Click to place " + t + ". Enter continues."); redraw();};
          quick.append(b);
        }
        form.append(quick);
        // Typing a net name picks the matching glyph (GND -> ground, +3V3 -> bar) until the
        // user chooses a style here; a preset button sets both and re-arms following.
        let chosen = !!floating.opts.styleChosen;
        net = text("Net", floating.opts.text, v => {
          if (!v.trim()) return;
          floating.opts.text = v.trim(); lastPower.text = v.trim();
          const auto = chosen ? null : powerStyleFor(v);
          if (auto && auto !== floating.opts.style) {floating.opts.style = auto; floating.direction = undefined; lastPower.style = auto; styleSel.value = auto;}
        });
        const styleSel = select("Style", floating.opts.style || "gnd", Object.entries(S?.POWER_TITLES || {gnd:"Power ground"}), v => {floating.opts.style = v; floating.direction = undefined; lastPower.style = v; chosen = floating.opts.styleChosen = lastPower.styleChosen = true;});
        check("Show net name", floating.opts.showName !== false, v => {floating.opts.showName = v;});
        break;
      }
      case "port": case "offsheet": {
        title = kind === "port" ? "Port" : "Off sheet connector";
        text("Name", floating.opts.text, v => {if (v.trim()) {floating.opts.text = v.trim(); names[kind] = v.trim();}});
        select("I/O type", Waffle.offsheetIO(floating.opts.io), (S?.IO || ["unspecified"]).map(v => [v, v[0].toUpperCase() + v.slice(1)]), v => {floating.opts.io = v;});
        break;
      }
      case "text": title = "Text string"; text("Text", floating.opts.text, v => {if (v) floating.opts.text = v;}); break;
      case "directive": {
        const dk = floating.opts.directiveKind || "parameterSet";
        title = {netClass:"Net class directive", diffPair:"Differential pair directive", rule:"PCB rule directive"}[dk] || "Directive";
        select("Directive", dk, [["netClass","Net class"],["diffPair","Differential pair"],["rule","PCB rule"],["parameterSet","Parameter set"]], v => {floating.opts.directiveKind = v; popover(ctx);});
        text("Label", floating.opts.text || "", v => {if (v.trim()) floating.opts.text = v.trim(); else delete floating.opts.text;}, "Auto");
        if (dk === "netClass" || dk === "parameterSet") {
          text("Net class", floating.opts.netClass || "", v => {if (v.trim()) floating.opts.netClass = v.trim(); else delete floating.opts.netClass;}, "e.g. Power");
        }
        if (dk === "diffPair" || dk === "parameterSet") {
          text("Diff pair", floating.opts.diffPair || "", v => {if (v.trim()) floating.opts.diffPair = v.trim(); else delete floating.opts.diffPair;}, "Auto from net");
          const polOpts = globalThis.WaffleSchObjectInspector?.POLARITY_OPTS || [["","Auto"],["1","+ (positive)"],["-1","− (negative)"]];
          select("Polarity", floating.opts.polarity === 1 ? "1" : floating.opts.polarity === -1 ? "-1" : "", polOpts, v => {if (v) floating.opts.polarity = +v; else delete floating.opts.polarity;});
        }
        if (dk === "rule" || dk === "parameterSet") {
          const specs = globalThis.WaffleSchObjectInspector?.DIRECTIVE_RULE_SPECS;
          const fallback = {
            width:["Track width", {min:0.25, preferred:0.5, max:1}], clearance:["Clearance", {gap:0.25}],
            diffPairsRouting:["Diff pair routing", {widthMin:0.12, widthPreferred:0.15, widthMax:0.25, gapMin:0.12, gapPreferred:0.15, gapMax:0.25}],
            viaStyle:["Via style", {diameterMin:0.5, diameterPreferred:0.6, holeMin:0.25, holePreferred:0.3}],
            length:["Length", {min:0, max:50}], matchedLengths:["Matched lengths", {tolerance:0.254}]
          };
          const makeRule = k => specs?.[k]?.def ? specs[k].def() : {type:k in fallback ? k : "width", ...(fallback[k] || fallback.width)[1]};
          const r0 = (floating.opts.rules ||= [makeRule("width")])[0];
          const ruleOpts = specs ? Object.entries(specs).map(([k, s]) => [k, k === "width" ? "Track width" : s.title])
            : Object.entries(fallback).map(([k, [label]]) => [k, label]);
          select("Rule type", r0.type || "width", ruleOpts, v => { floating.opts.rules = [makeRule(v)]; });
        }
        break;
      }
      default: return false;
    }
    // Net names complete as they are typed, in the project's style: Tab takes the faint suggestion (naming.js).
    const named = {label:"netlabel", power:"power", port:"port", offsheet:"offsheet"}[kind], nameField = named && form.querySelector("input[type=text]");
    if (nameField) globalThis.WaffleLazy?.need?.("WaffleNaming").then(N => N.attach(nameField, {kind:named, project:ctx.project}), () => {});
    form.prepend(el("h3", title, "ui-dialog-title"));
    check("Auto-increment", prefs().autoIncrement, v => {setPrefs({autoIncrement:v});});
    const go = el("button", "Continue placing", "ui-button"); go.type = "submit"; go.dataset.variant = "primary";
    const actions = el("div", null, "ui-dialog-actions sp-actions"); actions.append(go); form.append(actions);
    form.append(el("p", "Enter continues · Space rotates · X/Y mirror", "sp-note"));
    form.onsubmit = e => {e.preventDefault(); closePopover(ctx); ctx.info("Click to place. Escape or right-click ends.");};
    box.addEventListener("keydown", e => {if (e.key === "Escape") {e.preventDefault(); e.stopPropagation(); closePopover(ctx);}});
    // Tab while placing shows the floating object's properties in the Properties pane, as Tab while
    // routing does on boards (no popover over the canvas). Without the pane (headless), it floats.
    // The next Properties refresh (a placement click, a selection) replaces it, as it ends the popover.
    const pane = document.getElementById("inspector");
    if (pane) {
      box.classList.add("sp-docked", "inspect-section"); box.setAttribute("role", "region");
      globalThis.WaffleWorkbench?.revealPanel?.("properties");
      // Settle deferred Properties before adding the temporary placement controls.
      globalThis.WaffleNavHost?.flushChrome?.(); globalThis.WaffleNavHost?.revealInspector?.();
      pane.prepend(box); pane.scrollTop = 0;
    } else {
      const r = ctx.canvas?.getBoundingClientRect?.() || {left:0, top:0};
      box.classList.add("ui-popover");
      box.style.left = Math.round(r.left + 14) + "px"; box.style.top = Math.round(r.top + 14) + "px";
      document.body.append(box);
      globalThis.WaffleSurfaceMotion?.popover(box, true, {instant:switching});
    }
    pop = box;
    // Placing again (a click on the canvas) closes the popover; the click still places.
    ctx.canvas?.addEventListener?.("pointerdown", () => closePopover(ctx, false), {once:true});
    const first = form.querySelector("input[type=text],select"); first?.focus(); first?.select?.();
    return true;
  }

  function mirrorCommand(action,{doc,defs,pcb,tool,pending,paste,drag,movingObject,pointer,selection,ghostAngle,
    setGhostAngle,edit,invalidateViews,makeTranslation,draw,info}) {
    const axis = action === "mirror-x" ? "x" : "y", word = axis === "x" ? "horizontally" : "vertically";
    if (pcb()) {info("Mirror X/Y is for schematics. On boards, L flips a component to the other side."); return;}
    if (tool === "place" && pending) {setGhostAngle(mirrorGhost(axis,ghostAngle)); info("Mirrored " + word + "."); draw(); return;}
    if (tool === "sch-place") {info(mirrorFloating(axis) ? "Mirrored " + word + "." : "This object does not mirror."); draw(); return;}
    if (tool === "paste" && paste) {
      mirrorItems({kind:"schematic",grid:doc().grid,items:paste.items},paste.defs,new Set(paste.items.map(item => item.id)),axis,[0,0]);
      paste.bounds = Waffle.docBounds({...doc(),outline:[],items:paste.items},paste.defs);
      draw();
      return;
    }
    if (drag?.kind === "move" && drag.before && !drag.segment) {
      const touched = drag.mirrorItems ??= new Set();
      for (const item of drag.translation.affected) touched.add(item);
      drag.translation.apply(0,0);
      drag.translation.finish();
      mirrorItems(doc(),defs(),selection,axis,drag.anchor,touched,{avoidPinShorts:true,detach:!!drag.detach,split:false});
      invalidateViews(doc());
      drag.lastDelta = null;
      drag.translation = makeTranslation(drag.frameOnly, drag.detach);
      const nextPolys = globalThis.WaffleWireEdit?.wireSnapshot?.(doc(), defs(), drag.translation.affected) || [];
      drag.beforePolys = drag.beforePolys ? [...drag.beforePolys, ...nextPolys] : nextPolys;
      if (pointer) drag.translation.apply(...drag.anchor.map((v,k) => Waffle.snap(v+pointer[k]-drag.origin[k],Waffle.snapStep(doc()))-v));
      invalidateViews(doc());
      info("Mirrored " + word + ".");
      draw();
      return;
    }
    const ids = tool === "move-object" && movingObject ? new Set([movingObject.item.id]) : selection;
    if (!ids.size) {info("Select parts, wires or graphics to mirror. While placing or dragging, press X or Y."); return;}
    const touched = new Set();
    let count = 0;
    edit(() => {count = mirrorItems(doc(),defs(),ids,axis,undefined,touched,{avoidPinShorts:true});},undefined,touched);
    info(count ? count + (count === 1 ? " object" : " objects") + " mirrored " + word + "." : "Nothing in the selection mirrors.");
  }

  return Object.freeze({prefs, setPrefs, toggleAutoIncrement, increment, nextFree, prefixOf, refsIn, beginPart, ghostPart, decorate, setTemplate, mirrorGhost,
    power, powerStyleFor, unusedPins, noErcUnused, noErcCommand, lastName, placed, labelGhost, placeLabel, label:() => label, setLabel:t => {label = String(t);}, POWER_PRESETS,
    mirrorItems, mirrorFloating, mirrorCommand, popover, closePopover:() => closePopover(null, false), isOpen:() => !!pop?.isConnected});
})();
// Edit › Auto-increment toggle, registered once the navigation host exists.
globalThis.WaffleNavHost?.registerAction?.("sch-auto-increment", () => {
  const on = WaffleSchPlace.toggleAutoIncrement();
  WaffleNavHost.info("Auto-increment on placement " + (on ? "on: designators and labels step after each click." : "off: each copy keeps the same name."));
});
