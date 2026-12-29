"use strict";
// Schematic placement (Altium-style, clean-room): repeat placement with auto-increment,
// the Tab properties popover for the object on the cursor, net label placement without a
// prompt per click, and rotate, Mirror X and Mirror Y for everything on a sheet.
//
// The editor calls in while a tool is active:
//   beginPart(def)                      a new Place Component session (resets the template)
//   ghostPart(def, project)             {ref, value, mirror} for the floating part
//   decorate(part, def, project)        applies the template to a part about to be placed
//   placeLabel(p, ctx) / labelGhost(p)  net label tool on schematics
//   placed(mode, opts)                  sch-objects.js after each power port, port or off sheet
//   popover(ctx)                        Tab: the non-modal properties popover
//   transformItems(doc, defs, ids, by, ...)  turns or mirrors objects in place
//   transformCommand(action, ctx)       rotate-cw, rotate-ccw, mirror-x and mirror-y, for what is held or selected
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
  // Auto-increment is a preference; the key above holds the step (and both where there are no preferences).
  function setAutoIncrement(v) {
    if (globalThis.WafflePref) WafflePref.set("general.autoIncrement", v); else setPrefs({autoIncrement:v});
    return prefs().autoIncrement;
  }
  const toggleAutoIncrement = () => setAutoIncrement(!prefs().autoIncrement);

  // ------------------------------------------------------------------ names
  // The trailing number steps: R1 -> R2, D0 -> D1, NET_A1 -> NET_A2, D09 -> D10. Names
  // without a trailing number, and bus names such as D[0..7], are returned unchanged.
  function increment(text, step = 1) {
    const s = String(text ?? ""), m = /^(.*?)(\d+)$/.exec(s);
    if (!m || /\]$/.test(s)) return s;
    const n = Math.max(0, +m[2] + step), digits = String(n);
    return m[1] + (m[2].length > 1 && m[2][0] === "0" ? digits.padStart(m[2].length, "0") : digits);
  }
  const refsIn = project => new Set(Waffle.everyDocument(project).flatMap(d => d.items.filter(i => i.kind === "part" && i.ref).map(i => i.ref.toUpperCase())));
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
    for (const d of Waffle.everyDocument(project)) {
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
    // Generic parts (generic-parts-ui.js): the per-part ratings and description go with the value.
    if (plan.packagePart) Waffle.joinGate(item, plan.packagePart, {value: part.value ?? undefined, parameters: part.parameters});
    else {
      if (part.value != null) item.value = part.value;
      if (part.parameters) item.parameters = JSON.parse(JSON.stringify(part.parameters));
    }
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

  // ------------------------------------------------------------------ power, ports, labels
  const POWER_PRESETS = [["GND", "gnd"], ["VCC", "bar"], ["+3V3", "bar"], ["+5V", "bar"], ["+12V", "bar"], ["AGND", "signal"], ["EARTH", "earth"]];
  let lastPower = {text:"GND", style:"gnd"}, names = {port:"PORT1", offsheet:"NET1"}, label = "NetLabel1", labelAngle = 0;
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
  function labelGhost(p) {return {id:"preview", kind:"netlabel", x:p[0], y:p[1], text:label, ...(labelAngle && {angle:labelAngle})};}
  function placeLabel(p, ctx) {
    const item = {...labelGhost(p), id:Waffle.id()};
    ctx.edit(() => ctx.doc().items.push(item), undefined, [item]);
    const was = label;
    if (prefs().autoIncrement) label = increment(label, prefs().step);
    ctx.info(was + " placed. Click to place " + label + ".[ {tool-properties} edits the name.] Escape or right-click ends.");
    return item;
  }

  // ------------------------------------------------------------------ turn and mirror
  // `by` is degrees clockwise, or "x" / "y" to mirror about the vertical / horizontal line through the centre.
  const r6 = v => +v.toFixed(6), norm = a => r6((a % 360 + 360) % 360) % 360;
  const pointMap = (by, [cx, cy]) => by === "x" ? ([x, y]) => [r6(2 * cx - x), y] : by === "y" ? ([x, y]) => [x, r6(2 * cy - y)]
    : ([x, y]) => {const q = Waffle.rotate([x - cx, y - cy], by); return [r6(cx + q[0]), r6(cy + q[1])];};
  // The angle of what points along +x at 0°.
  const turned = (angle, by) => norm(by === "x" ? 180 - (angle || 0) : by === "y" ? -(angle || 0) : (angle || 0) + by);
  // A component's, whose mirror flag flips its symbol before it turns.
  const partAngle = (angle, by) => typeof by === "number" ? turned(angle, by) : norm((by === "x" ? 360 : 540) - (angle || 0));
  const powerDirection = (d, by) => [0, 90, 180, 270].findIndex(a => a === norm(-turned(-90 * d, by)));
  const SIDES = ["right", "bottom", "left", "top"], sideOf = (side, by) => SIDES[turned(90 * SIDES.indexOf(side), by) / 90];
  const setAngle = (i, angle) => {if (norm(i.angle || 0) !== angle) i.angle = angle;};
  // Why an object cannot turn by `by`, or "".
  function stays(i, by) {
    const S = globalThis.WaffleSchObjects;
    if (typeof by !== "number") return "";
    if (by % 90 && i.kind !== "part") return "only components turn by other than 90°";
    return !S?.upright(i) ? "" : i.kind === "image" ? "an embedded image can't turn" : S.isFrame(i) ? "a frame can't turn" : "a text frame can't turn";
  }
  // Turns or mirrors one object, its points mapped by `to`; returns what it could not do.
  function transformItem(i, by, to) {
    const S = globalThis.WaffleSchObjects, turn = typeof by === "number", why = stays(i, by);
    if (why) return why;
    if (i.points) {
      const o = to([0, 0]), along = v => to(v).map((n, k) => r6(n - o[k]));
      i.points = i.points.map(to);
      if (i.ellipse) i.ellipse = {...i.ellipse, a:along(i.ellipse.a), b:along(i.ellipse.b)};
      if (i.bezier) i.bezier = {...i.bezier, controlPoints:i.bezier.controlPoints.map(along)};
      if (i.kind === "blanket") {const b = Waffle.bounds(i.points); Object.assign(i, {x:b[0], y:b[1], w:r6(b[2] - b[0]), h:r6(b[3] - b[1])});}
      return "";
    }
    if (i.kind === "image" && i.asset) {
      const at = to([i.x + i.w / 2, i.y + i.h / 2]);
      Object.assign(i, {x:r6(at[0] - i.w / 2), y:r6(at[1] - i.h / 2)});
      setAngle(i, turn ? norm((i.angle || 0) + by) : norm(-(i.angle || 0)));
    } else if (Number.isFinite(i.w)) {
      const H = i.kind === "harnessconnector" ? globalThis.WaffleSchHarness : null, at = H ? H.entryPoint : S?.entryPoint;
      const b = Waffle.bounds([to([i.x, i.y]), to([i.x + i.w, i.y + i.h])]);
      const place = (point, side) => {const q = to(point), k = side === "left" || side === "right" ? 1 : 0; return {side, offset:r6(q[k] - b[k])};};
      const entries = i.entries?.map(e => ({...e, ...place(at(i, e), sideOf(e.side || (H ? H.oppositeSide(H.pinSide(i)) : "left"), by))}));
      if (H) Object.assign(i, place(H.pinPoint(i), sideOf(H.pinSide(i), by)));
      Object.assign(i, {x:b[0], y:b[1], w:r6(b[2] - b[0]), h:r6(b[3] - b[1])}, entries && {entries});
    } else if (Number.isFinite(i.x)) [i.x, i.y] = to([i.x, i.y]);
    else return "some objects can't be turned or mirrored";
    if (i.kind === "part") {
      setAngle(i, partAngle(i.angle, by));
      if (!turn) {if (i.mirror) delete i.mirror; else i.mirror = true;}
    } else if (i.kind === "power") {
      const d = powerDirection(i.direction || 0, by);
      if (d !== (i.direction || 0)) i.direction = d;
    } else if (["port", "offsheet", "directive"].includes(i.kind)) setAngle(i, turned(i.angle, by));
    else if (i.kind === "busentry") setAngle(i, turn ? turned(i.angle, by) : norm((by === "x" ? 270 : 90) - (i.angle || 0)));
    else if (["label", "netlabel"].includes(i.kind) && turn) setAngle(i, turned(i.angle, by));
    return i.kind === "image" && !turn ? "an image's picture is not mirrored" : "";
  }
  // The centre a selection turns or mirrors about: one object's own origin, else the middle of the box around the
  // origin or points of every object that can turn. A turn needs a grid point or the middle of a grid cell to keep
  // the grid, so it takes the nearest; of equally near ones, the one nearest the objects in document order.
  function centreOf(doc, items, by) {
    const free = typeof by === "number" ? items.filter(i => !globalThis.WaffleSchObjects?.upright(i)) : items;
    if (free.length) items = free;
    const anchors = items.flatMap(i => i.points || (Number.isFinite(i.w) ? [[i.x, i.y], [i.x + i.w, i.y + i.h]] : [[i.x, i.y]]));
    if (anchors.length === 1) return anchors[0].slice();
    const b = Waffle.bounds(anchors), c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    if (typeof by !== "number") return c;
    const g = doc.grid || 1.27, far = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]), options = [];
    for (const half of [0, g / 2]) {
      const at = c.map(v => Math.floor((v - half) / g + 1e-6) * g + half);
      for (const dx of [0, g]) for (const dy of [0, g]) options.push([r6(at[0] + dx), r6(at[1] + dy)]);
    }
    let best = options;
    for (const anchor of [c, ...anchors]) {
      const near = Math.min(...best.map(p => far(p, anchor)));
      best = best.filter(p => far(p, anchor) < near + 1e-6);
      if (best.length === 1) break;
    }
    return best[0];
  }
  const differs = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].some(k => a[k] !== b[k] && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  // What puts an object at `pose` ({x, y, angle, mirror}; what is left out stays): its turns about its own origin, the
  // mirror first, and where the origin goes. {vertex: [index, at]} moves one vertex of a wire, which may join what it
  // lands on, as a dragged one does, but not both ends of a part. `others`: what is on the sheet with it.
  function posing(i, pose, others = []) {
    const origin = WaffleEditSelection.originOf(i);
    if (pose.vertex) {
      const [index, at] = pose.vertex, from = i.points[index], points = i.points.map((p, n) => n === index ? at.slice() : p);
      // What met the vertex goes along, unless the wire has another vertex there or still runs over a pin or symbol.
      const stays = points.some(p => Waffle.same(p, from)) || Waffle.wireArms(from, points) && !others.some(o => o !== i && o.kind === "wire" && Waffle.wireArms(from, o.points));
      return {turns:[null, {by:0, to:(p, n) => points[n] || (!stays && Waffle.same(p, from) ? at : p)}], at:points[0], joins:true};
    }
    const was = i.kind === "offsheet" ? Waffle.offsheetAngle(i) : i.angle || 0, flips = "mirror" in pose && !!pose.mirror !== !!i.mirror;
    const axis = norm(was) % 180 === 90 ? "y" : "x", by = norm((pose.angle ?? was) - (flips ? partAngle(was, axis) : was));
    return {turns:[flips && axis, by].map(by => by ? {by, to:pointMap(by, origin)} : null), at:[pose.x ?? origin[0], pose.y ?? origin[1]]};
  }
  // Puts one object at `pose` and touches nothing else; returns what it could not do.
  function put(i, pose) {
    const {turns, at} = posing(i, pose), origin = WaffleEditSelection.originOf(i);
    for (const t of turns) if (t) {const why = transformItem(i, t.by, t.to); if (why) return why;}
    Waffle.moveItem(i, at[0] - origin[0], at[1] - origin[1]);
    if (!i.points) [i.x, i.y] = at;
    return "";
  }
  // The one way objects turn, mirror or take a typed place on a sheet. `by` turns or mirrors the objects among `ids`
  // as one group about `pivot` (default: centreOf); a Map of id -> pose (posing) gives each object its own instead
  // (stay: id -> why it cannot take it), and a frame that moves takes its contents.
  // Wires that are not among the objects keep their ends on what moved, and a net tag alone on a pin goes with it.
  // Nothing changes when a net would (refused says why), but a lone part without connections that gets a place on a
  // wire in line goes into it, as one dropped there does (inserted). Locked objects stay, unless locked:true.
  // split:true lets a lone part cut a wire it lands across; false keeps every wire whole.
  // trial:true leaves the sheet as it was, for apply(touched) to carry out.
  // -> {items: the objects that change, kept: why others do not, stay, refused, wired: what the wire finish changed, inserted, apply}
  function transformItems(doc, defs, ids, by, pivot, touched, {split = /** @type {boolean | null} */ (null), locked = false, trial = false, query = null} = {}) {
    const A = Waffle, set = new Set(ids), WE = globalThis.WaffleWireEdit, kept = new Set(), stay = new Map(), wired = [];
    const chosen = doc.items.filter(i => set.has(i.id) && i.kind !== "imageMarkup"), poses = by instanceof Map ? new Map() : null;
    const held = locked ? [] : chosen.filter(A.locks.is).map(i => [i, {...i}]);
    let items = locked ? chosen : chosen.filter(i => !A.locks.is(i));
    if (poses) {
      for (const i of items) {
        const pose = posing(i, by.get(i.id), doc.items), why = stays(i, pose.turns[1]?.by);
        if (why) stay.set(i.id, why); else poses.set(i, pose);
      }
      items = [...poses.keys()];
    }
    // (A locked wire follows the pins it is on.)
    const heldStay = () => {if (held.some(([i, was]) => !differs(was, i))) kept.add("locked objects stay");};
    const result = {items:[], kept, stay, refused:"", wired, inserted:null, apply(touched) {heldStay();}};
    if (!items.length) {heldStay(); return result;}
    const before = items.map(i => ({...i})), all = poses && [...poses.values()], routes = {};
    const group = poses ? null : {by, to:pointMap(by, pivot || centreOf(doc, items, by))};
    const shift = i => {const origin = WaffleEditSelection.originOf(i); return poses.get(i).at.map((v, k) => r6(v - origin[k]));};
    const together = !poses || items.length === 1 || all.every(p => !p.turns.some(Boolean)) && new Set(items.map(i => shift(i) + "")).size === 1;
    const typed = !!all?.some(p => p.joins); // (a wire's vertex)
    const lone = poses && split == null && items.length === 1 && !!WE?.loose?.(doc, defs, items[0]);
    let session, beforePolys, count = -1, insert = false;
    // A net tag where a wire ends on the pin stays, unless that would change a net.
    for (const wiredTags of [false, true]) {
      const tags = new Map(items.flatMap(i => i.kind === "part" ? A.pinTags(doc, defs, i, set, query, wiredTags).map(t => [t, i]) : []));
      if (tags.size === count) break;
      count = tags.size;
      session = WaffleEditSelection.translation(doc, defs, [...items, ...tags.keys()], {frameOnly:!poses, apart:!together, query, routes});
      beforePolys = WE?.wireSnapshot?.(doc, defs, session.affected, query) || [];
      const turn = find => session.turn(i => {
        const t = find(i);
        if (!t) return;
        if (tags.has(i)) [i.x, i.y] = t.to([i.x, i.y]);
        else {const why = transformItem(i, t.by, t.to); if (why) kept.add(why);}
      }, (at, i) => find(i)?.to(at) ?? at);
      if (poses) {
        // Wires between the pins of what moves as one go along with it.
        const leader = i => poses.has(i) ? i : tags.get(i) || (together ? items[0] : null);
        for (const n of [0, 1]) if (all.some(p => p.turns[n])) turn(i => poses.get(leader(i))?.turns[n]);
        const steps = new Map(items.map(i => [i, shift(i)]));
        session.apply(i => steps.get(leader(i)));
      } else turn(() => group);
      result.refused = session.conflict({joins:!!split || typed, shorts:!typed});
      insert = lone && session.landed && !session.conflict({joins:true}) && WE.inserts(doc, defs, session.affected, beforePolys);
      if (insert) result.refused = "";
      if (!result.refused) break;
      session.restore();
    }
    if (result.refused) return result;
    if (poses) for (const [i, p] of poses) if (!i.points) [i.x, i.y] = p.at;
    result.items = items.filter((i, n) => differs(before[n], i));
    result.apply = touched => {
      if (trial) session.settle();
      session.finish();
      const changed = [...result.items, ...session.affected.filter(i => !items.includes(i))];
      wired.push(...WE?.finish?.(doc, defs, changed, {allowSplit:(!!split || insert) && items.length === 1, forceSplit:!!split, beforePolys, query}) || []);
      result.inserted = wired.find(i => i.kind === "part") || null;
      for (const item of [...changed, ...wired]) touched?.add(item);
      heldStay();
    };
    if (trial) session.restore(); else result.apply(touched);
    return result;
  }
  const sentence = text => text[0].toUpperCase() + text.slice(1) + ".";
  function report({items, kept, refused = ""}, by) {
    const done = by === "x" ? "mirrored horizontally" : by === "y" ? "mirrored vertically" : "rotated";
    if (refused) return "Not " + done + ": " + refused + ". Move or select the wires too.";
    return [items.length ? items.length + (items.length === 1 ? " object " : " objects ") + done + "."
      : kept.size ? "" : "Nothing changes when this selection is " + done + ".", ...[...kept].map(sentence)].filter(Boolean).join(" ");
  }
  // Turns or mirrors the object on the cursor of a Place tool; false when it looks the same either way.
  function transformFloating(by) {
    const s = WaffleSchObjects.floating();
    if (s.mode === "power") {
      const was = s.direction ?? (["gnd", "signal", "earth"].includes(s.opts.style || "gnd") ? 3 : 1);
      s.direction = powerDirection(was, by);
      return s.direction !== was;
    }
    if (s.mode === "text" && typeof by !== "number") return false;
    const item = {kind:s.mode === "text" ? "label" : s.mode, x:0, y:0, angle:s.angle || 0}, was = item.angle;
    transformItem(item, by, p => p);
    s.angle = item.angle;
    return s.angle !== was;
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
  // Place › Directives › No ERC on unused pins: the selected parts, or the whole sheet.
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
  let K = null;
  function popover(ctx) {
    const switching = !!pop;
    closePopover(ctx, false, true);
    const tool = ctx.tool(), floating = globalThis.WaffleSchObjects?.floating?.();
    const kind = tool === "place" ? "part" : tool === "label" ? "label" : tool === "sch-place" ? floating?.mode : null;
    if (!kind) return false;
    // The first one of a session waits for the kit (prefetched at idle, so rarely), then opens.
    if (!K) { WaffleLazy.need("WaffleUIKit").then(kit => { K = kit; popover(ctx); }, error => ctx.info?.(error.message)); return true; }
    // Library prop rows in a section: fields and selects fill the value column, the options that apply at once are
    // switches at its start, and Resume is the section's one small primary.
    const box = el("div", null, "sp-pop"); box.setAttribute("role", "dialog"); box.setAttribute("aria-label", "Placement properties");
    const form = el("form", null, "ui-dialog-body"), section = K.section("Placement", {}); form.append(section); box.append(form);
    const redraw = () => ctx.draw();
    const row = (labelText, control) => {section.append(K.propRow(labelText, control)); return control;};
    const text = (labelText, value, set, placeholder) => {
      const i = K.field({value: value ?? "", placeholder, label: labelText}); i.autocomplete = "off"; i.spellcheck = false;
      i.oninput = () => {set(i.value); redraw();}; return row(labelText, i);
    };
    const select = (labelText, value, options, set) => row(labelText, K.select(options, {value, label: labelText, onChange: v => {set(v); redraw();}}));
    const check = (labelText, value, set) => row(labelText, K.switchRow(labelText, {checked: !!value, hideLabel: true, onChange: on => {set(on); redraw();}}));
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
        let net;
        const presets = POWER_PRESETS.map(([t, style]) => K.chip(t, {pressed: floating.opts.text === t, onToggle: () => {
          floating.opts.text = t; floating.opts.style = style; floating.direction = undefined; lastPower = {text:t, style}; chosen = false; delete floating.opts.styleChosen;
          net.value = t; styleSel.value = style;
          for (const c of quick.children) c.setAttribute("aria-pressed", String(c.textContent === t));
          ctx.info("Click to place " + t + ". Enter resumes."); redraw();
        }}));
        const quick = K.chips(presets, "Power net presets"); quick.classList.add("sp-presets");
        section.append(quick);
        // Typing a net name picks the matching glyph (GND -> ground, +3V3 -> bar) until the
        // user chooses a style here; a preset button sets both and re-arms following.
        let chosen = !!floating.opts.styleChosen;
        net = text("Net", floating.opts.text, v => {
          if (!v.trim()) return;
          floating.opts.text = v.trim(); lastPower.text = v.trim();
          const auto = chosen ? null : WaffleSchObjects.powerStyleFor(v);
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
    section.querySelector(".ui-section-title").textContent = title;
    check("Auto-increment", prefs().autoIncrement, setAutoIncrement);
    const go = K.button("Resume", {variant: "primary", size: "sm"}); go.type = "submit";
    row("", go);
    // The keys while placing, in inline keycaps: Enter resumes as the button does.
    const hint = el("p", null, "ui-section-note"), flips = !["label", "text"].includes(kind);
    hint.append(...WaffleNavCommon.shortcutParts("{enter} resumes[ · {rotate-ccw} rotates]" + (flips ? "[ · {mirror-x} / {mirror-y} mirror]" : ""), {enter:"Enter"}, {variant: "inline-keycap"}));
    section.append(hint);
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

  const ACTIONS = {"rotate-cw":90, "rotate-ccw":-90, "mirror-x":"x", "mirror-y":"y"};
  function transformCommand(action, {doc, defs, tool, pending, paste, drag, field, ghostAngle, setGhostAngle, liftDrag, unlocked, query,
    edit, invalidateViews, draw, info}) {
    const by = ACTIONS[action], turn = typeof by === "number", done = report({items:[], kept:new Set()}, by).replace(/^.* is /, "").replace(".", "");
    const say = changed => {info(changed ? sentence(done) : "This object looks the same mirrored."); draw();};
    if (field) {if (turn) field(by); else info("A component's text does not mirror."); return;}
    if (tool === "place" && pending) {
      if (!turn) part.mirror = !part.mirror;
      setGhostAngle(partAngle(ghostAngle, by)); say(true);
      return;
    }
    if (tool === "sch-place") {
      if (globalThis.WaffleSchObjects?.floatingTurns()) say(transformFloating(by));
      else info("This object can't be " + done + " while it is being placed.");
      return;
    }
    if (tool === "label") {if (turn) labelAngle = norm(labelAngle + by); say(turn); return;}
    if (tool === "paste" && paste) {
      const result = transformItems({kind:"schematic", grid:doc().grid, items:paste.items}, paste.defs, paste.items.map(i => i.id), by, [0, 0]);
      paste.bounds = Waffle.docBounds({...doc(), outline:[], items:paste.items}, paste.defs);
      info(report(result, by)); draw();
      return;
    }
    if (drag) {
      if (drag.kind !== "move" || drag.segment) {info("Finish the drag first."); return;}
      if (!drag.before && !liftDrag()) return;
      const items = drag.translation.affected.filter(i => drag.ids.has(i.id)), before = new Map(items.map(i => [i, {...i}])), kept = new Set();
      // Its centre before the move, which the move then adds.
      const to = pointMap(by, centreOf(doc(), items, by).map((v, k) => r6(v - (drag.lastDelta?.[k] || 0))));
      drag.translation.turn(i => {const why = transformItem(i, by, to); if (why) kept.add(why);}, to);
      invalidateViews(doc());
      info(report({items:items.filter(i => differs(before.get(i), i)), kept}, by)); draw();
      return;
    }
    const free = unlocked(); if (!free) return;
    const result = transformItems(doc(), defs(), free.items.map(i => i.id), by, undefined, undefined, {trial:true, query});
    if (result.items.length) {const touched = new Set(); if (edit(() => result.apply(touched), undefined, touched) === false) return;}
    info(report(result, by) + (result.refused ? free.blame : free.kept));
  }

  return Object.freeze({prefs, setPrefs, toggleAutoIncrement, increment, nextFree, prefixOf, refsIn, beginPart, ghostPart, decorate, setTemplate,
    power, unusedPins, noErcUnused, noErcCommand, lastName, placed, labelGhost, placeLabel, label:() => label, setLabel:t => {label = String(t);}, POWER_PRESETS,
    put, transformItems, transformCommand, report, popover, closePopover:() => closePopover(null, false), isOpen:() => !!pop?.isConnected});
})();
// Place › Auto-increment on placement toggle, registered once the navigation host exists.
globalThis.WaffleNavHost?.registerAction?.("sch-auto-increment", () => {
  const on = WaffleSchPlace.toggleAutoIncrement();
  WaffleNavHost.info("Auto-increment on placement " + (on ? "on: designators and labels step after each click." : "off: each copy keeps the same name."));
});
