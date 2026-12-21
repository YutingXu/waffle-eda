"use strict";
if (!globalThis.WaffleLibraryPairing && typeof require === "function") require("./library-pairing.js");
// Project library: a DOM-free core shared by the editors, the MCP server and extensions,
// a small UI kit (dialog shell, zoomable preview stage) and the Library dock panel.
//
// Core (no DOM):
//   validateDef(def)            -> {ok, errors[], warnings[]}  (model validator + library checks)
//   checkFootprint(fp)          -> [{level, code, message, pads?, at?}]  live DRC-lite
//   pinsFromTable(text)         -> [{number, name, electrical, side?, part?, hidden?}]  CSV/TSV/paste
//   symbolFromPins(rows, opts)  -> {pins, shapes} editor model, grouped left/right/top/bottom
//   buildSymbol(model)          -> {symbol, schDrawing}  pin lines, decorations and pin text
//   symbolModel(symbol, def?)   -> editor model; with def, the pin text it shows on the sheet decides hideName/hideNumber
//   symbolForFootprint(fp)      -> {symbol, schDrawing?}  a default symbol for a footprint
//   usage(project, id), duplicate(project, def), remove(project, id)
//   replaceDef(project, def)    -> report; stores an edited def and runs updateParts
//   updateParts(project, def, {oldDef, sources}) -> {parts, rewired, retargeted, dropped}
//   search(library, query)      -> defs; "prefix:U pins>8 has:footprint pkg:SOIC value:10k"
//
// Symbol model extensions (all optional, ignored by older readers):
//   pin.electrical 0..7 (Altium order), pin.hidden, pin.length, pin.orientation
//   ("left"|"right"|"up"|"down", the way the pin points away from the body),
//   pin.inverted, pin.clock, pin.part (gate 1..n, 0 = every gate), shape.part,
//   shape.alt (true: De Morgan view only, false: normal view only), symbol.parts (gate
//   count), symbol.alternate (has a De Morgan view), shape.pinArt (derived from pins).
//   placed item.part / item.alt choose the gate and view (Waffle.gate filters them).
//   pin.<format>Electrical (e.g. kicadElectrical "power_out"): an importer's finer type
//   that the 0..7 enum folds away; it is valid only for the electrical type the importer
//   wrote, so setPinElectrical drops it whenever the user sets a type.
globalThis.WaffleLibrary = (() => {
  const A = globalThis.Waffle;
  const ELECTRICAL = ["Input", "I/O", "Output", "Open Collector", "Passive", "HiZ", "Open Emitter", "Power"];
  const r6 = v => Math.round(v * 1e6) / 1e6 + 0;
  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const GRID = 2.54;

  // ------------------------------------------------------------------ pins and names
  const POWER = /^(v(cc|dd|bat|in|bus|io|ref|aa|cca|dda|ddio|ddq|ddcore|ddio\d*|cc\d*|dd\d*|s?\+?)|[ad]?vdd\w*|[ad]?vcc\w*|\+?\d+v\d*|\d+v\d+|v\+|vpp|pvdd\w*|vm|vs\+?)$/i;
  const GROUND = /^([adpc]?gnd\w*|vss\w*|[ad]?vss|v-|vee|0v|ep|epad|pad|thermal|com)$/i;
  const INPUTS = /^(n?(rst|reset|en|enable|cs|ss|ce|oe|we|wr|rd|clk|sck|sclk|scl|xin|xtal1|osc_?in|in\w*|rx\w*|sdi|mosi|din|addr\w*|a\d+|sel\w*|mode\w*|boot\w*|trig\w*|shdn|sd|nsleep|sleep|ctrl\w*|pwm\w*|sync))$/i;
  const OUTPUTS = /^(n?(out\w*|tx\w*|sdo|miso|dout|int\w*|irq\w*|pg|pgood|rdy|ready|busy|fault|flt|alert|xout|xtal2|osc_?out|q\d*|led\w*|status))$/i;
  const NC = /^(nc|n\/c|dnc|nic|-)$/i;
  function electricalCode(text, name = "") {
    if (Number.isInteger(text) && text >= 0 && text <= 7) return text;
    const t = String(text ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
    const map = {input: 0, in: 0, i: 0, io: 1, "i/o": 1, inout: 1, bidi: 1, bidirectional: 1, b: 1, output: 2, out: 2, o: 2,
      "open collector": 3, oc: 3, "open drain": 3, od: 3, passive: 4, p: 4, pas: 4, hiz: 5, "tri state": 5, tristate: 5, "3 state": 5, z: 5,
      "open emitter": 6, oe: 6, "open source": 6, power: 7, pwr: 7, "power in": 7, "power out": 7, w: 7, supply: 7, ground: 7, gnd: 7, nc: 4, "no connect": 4};
    if (t && t in map) return map[t];
    if (/^\d$/.test(t) && +t <= 7) return +t;
    return inferElectrical(name);
  }
  // The user set a pin's type: store it and drop every format's import-only type hint
  // (pin.<format>Electrical, also inside an editor-model pin's `extra`).
  const ELECTRICAL_HINT = /^[a-z][a-zA-Z0-9]*Electrical$/;
  function setPinElectrical(pin, code) {
    pin.electrical = code;
    for (const o of [pin, pin.extra]) if (isObj(o)) for (const k of Object.keys(o)) if (ELECTRICAL_HINT.test(k)) delete o[k];
    if (isObj(pin.extra) && !Object.keys(pin.extra).length) delete pin.extra;
    return pin;
  }
  function inferElectrical(name) {
    const n = String(name || "").trim().replace(/^[~!/]|[#*]$|_?n$/i, m => m === "_n" || m === "_N" ? "" : "").replace(/^~/, "");
    if (!n) return 4;
    if (POWER.test(n) || GROUND.test(n)) return 7;
    if (NC.test(n)) return 4;
    if (OUTPUTS.test(n)) return 2;
    if (INPUTS.test(n)) return 0;
    if (/^(p[a-k]\d+|gpio\w*|io\w*|d\d+|sda|swdio|usb_?d[pm+-]|d[pm+-]|dq\w*|ad\d+)$/i.test(n)) return 1;
    return 4;
  }
  const kindOf = row => {
    const n = String(row.name || "").replace(/^~/, "");
    if (row.electrical === 7 || POWER.test(n) || GROUND.test(n)) return GROUND.test(n) ? "ground" : POWER.test(n) || row.electrical === 7 ? "power" : "ground";
    if (NC.test(n)) return "nc";
    return ["input", "io", "output", "oc", "passive", "hiz", "oe", "power"][row.electrical ?? 4];
  };

  // ------------------------------------------------------------------ tables
  function parseTable(text) {
    const src = String(text ?? "").replace(/\r\n?/g, "\n");
    const lines = src.split("\n");
    const sample = lines.slice(0, 20).join("\n");
    const delim = sample.includes("\t") ? "\t" : (sample.match(/;/g) || []).length > (sample.match(/,/g) || []).length ? ";" : ",";
    const rows = [];
    let row = [], cell = "", quoted = false;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (quoted) {
        if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
        else cell += c;
      } else if (c === '"' && !cell.trim()) { quoted = true; cell = ""; }
      else if (c === delim) { row.push(cell.trim()); cell = ""; }
      else if (c === "\n") { row.push(cell.trim()); rows.push(row); row = []; cell = ""; }
      else cell += c;
    }
    row.push(cell.trim()); rows.push(row);
    return rows.filter(r => r.some(c => c !== ""));
  }
  const HEAD = {
    number: /^(pin\s*(no\.?|number|num|#)?|no\.?|number|num|#|pad|ball|designator|pin\s*designator)$/i,
    name: /^(name|signal|pin\s*name|function|net|display\s*name)$/i,
    electrical: /^(type|electrical(\s*type)?|elec\w*|dir(ection)?|i\/o|pin\s*type)$/i,
    side: /^(side|position|edge|location|orientation)$/i,
    part: /^(part|gate|unit)$/i,
    hidden: /^(hidden|hide)$/i,
    length: /^(length|len)$/i,
    swapGroup: /^(swap|pin\s*swap(\s*group)?|swap\s*group|swapidpin)$/i,
    partSwapGroup: /^(part\s*swap(\s*group)?|gate\s*swap(\s*group)?|swapidpart)$/i,
    partSwapSeq: /^(part\s*swap\s*seq\w*|swap\s*seq\w*)$/i,
    description: /^(desc\w*|comment|notes?)$/i
  };
  // Paste from a datasheet, spreadsheet or CSV. A header row is optional; without one the
  // columns are number, name, type, side. A number cell may list several pins ("5, 10, 15").
  function pinsFromTable(text) {
    const rows = parseTable(text);
    if (!rows.length) return [];
    let cols = null;
    const first = rows[0], mapped = {};
    first.forEach((c, i) => { for (const [k, re] of Object.entries(HEAD)) if (mapped[k] == null && re.test(c)) { mapped[k] = i; break; } });
    if (mapped.number != null || mapped.name != null) { cols = mapped; rows.shift(); }
    else if (rows.every(r => r.length === 1)) cols = {name: 0};
    else {
      // Name-first tables ("VDD, 1") are recognised when the second column is numeric.
      const numericSecond = rows.every(r => /^\d+$/.test(r[1] || "")) && !rows.every(r => /^\d+$/.test(r[0] || ""));
      cols = numericSecond ? {name: 0, number: 1, electrical: 2, side: 3} : {number: 0, name: 1, electrical: 2, side: 3};
    }
    const out = [];
    let auto = 1;
    for (const r of rows) {
      const get = k => cols[k] != null ? String(r[cols[k]] ?? "").trim() : "";
      const name = get("name"), numbers = cols.number != null ? get("number").split(/\s*[,;/]\s*|\s+(?=\S)/).filter(Boolean) : [String(auto)];
      if (!numbers.length && !name) continue;
      if (!numbers.length) numbers.push(String(auto));
      const typeText = get("electrical"), sideText = get("side").toLowerCase();
      const side = /^(l|left|w|west)/.test(sideText) ? "left" : /^(r|right|e|east)/.test(sideText) ? "right" : /^(t|top|n|north|up)/.test(sideText) ? "top" : /^(b|bottom|s|south|down)/.test(sideText) ? "bottom" : undefined;
      const part = cols.part != null ? (/^[A-Z]$/i.test(get("part")) ? get("part").toUpperCase().charCodeAt(0) - 64 : parseInt(get("part"), 10)) : undefined;
      const sg = get("swapGroup"), psg = get("partSwapGroup"), pss = get("partSwapSeq");
      const cleanSg = sg && sg !== "0" ? sg : "";
      const cleanPsg = psg && psg !== "0" ? psg : "";
      const cleanPss = cleanPsg && pss && pss !== "0" ? pss : "";
      for (const number of numbers) {
        const row = {number, name, electrical: electricalCode(typeText, name)};
        if (side) row.side = side;
        if (Number.isInteger(part) && part >= 0) row.part = part;
        if (/^(y|yes|true|1|x)$/i.test(get("hidden"))) row.hidden = true;
        const len = Number(get("length")); if (len > 0) row.length = len;
        if (cleanSg) row.swapGroup = cleanSg;
        if (cleanPsg) row.partSwapGroup = cleanPsg;
        if (cleanPss) row.partSwapSeq = cleanPss;
        out.push(row);
        auto = (parseInt(number, 10) || auto) + 1;
      }
    }
    return out;
  }
  function tableFromPins(pins, parts = 1) {
    const hasSwap = pins.some(p => p.swapGroup || p.partSwapGroup || p.partSwapSeq);
    const lines = [hasSwap ? "Number\tName\tType\tSide\tPart\tPin Swap\tPart Swap\tHidden" : "Number\tName\tType\tSide\tPart\tHidden"];
    for (const p of pins) lines.push(
      (hasSwap
        ? [p.number, p.name || "", ELECTRICAL[p.electrical ?? 4], sideOf(p), p.part ?? (parts > 1 ? 0 : ""), p.swapGroup || "", p.partSwapGroup || "", p.hidden ? "yes" : ""]
        : [p.number, p.name || "", ELECTRICAL[p.electrical ?? 4], sideOf(p), p.part ?? (parts > 1 ? 0 : ""), p.hidden ? "yes" : ""]).join("\t")
    );
    return lines.join("\n");
  }
  const sideOf = p => ({left: "left", right: "right", up: "top", down: "bottom"}[p.orientation] || (p.x < 0 ? "left" : "right"));

  // ------------------------------------------------------------------ symbol generation
  const naturalKey = s => String(s).replace(/\d+/g, d => d.padStart(8, "0")).toLowerCase();
  const busKey = n => { const m = /^(.*?)(\d+)$/.exec(String(n || "")); return m && m[1] ? m[1].toUpperCase() : null; };
  const textWidth = s => String(s || "").length * 2.032 * .6;
  // Smart quick-create: power on top, ground at the bottom, inputs left, outputs right,
  // buses kept together in index order, the rest balanced. Every pin tip lies on 2.54 mm.
  function symbolFromPins(rows, opts = {}) {
    const g = opts.grid || GRID, len = opts.pinLength || 2 * GRID;
    const sides = {left: [], right: [], top: [], bottom: []}, loose = [];
    const groups = new Map();
    rows.forEach((r, i) => {
      const row = {...r, number: String(r.number), name: String(r.name ?? ""), electrical: r.electrical ?? inferElectrical(r.name), order: i};
      if (row.side && sides[row.side]) { sides[row.side].push([row]); return; }
      const k = kindOf(row);
      const target = k === "power" ? "top" : k === "ground" ? "bottom" : k === "input" ? "left" : k === "output" || k === "oc" || k === "oe" || k === "hiz" ? "right" : null;
      const key = (target || "loose") + "|" + (busKey(row.name) || "#" + (k === "nc" ? "nc" : row.name.toUpperCase() || row.number));
      if (!groups.has(key)) groups.set(key, {target, kind: k, rows: [], first: i});
      groups.get(key).rows.push(row);
    });
    for (const grp of groups.values()) {
      grp.rows.sort((a, b) => naturalKey(a.name).localeCompare(naturalKey(b.name)) || naturalKey(a.number).localeCompare(naturalKey(b.number)));
      if (grp.target) sides[grp.target].push(grp.rows); else loose.push(grp);
    }
    // Power and ground pins that share a name stay as separate pins (each needs a wire).
    const count = s => sides[s].reduce((n, grp) => n + grp.length, 0) + Math.max(0, sides[s].length - 1) * (sides[s].some(x => x.length > 1) ? 1 : 0);
    loose.sort((a, b) => (a.kind === "nc") - (b.kind === "nc") || a.first - b.first);
    for (const grp of loose) (count("left") <= count("right") ? sides.left : sides.right).push(grp.rows);
    // Too many power pins for the top edge? Overflow to the sides.
    const flat = list => list.flat();
    const slots = list => {
      const out = [];
      list.forEach((grp, i) => { if (i && (grp.length > 1 || list[i - 1].length > 1)) out.push(null); out.push(...grp); });
      return out;
    };
    let L = slots(sides.left), R = slots(sides.right), T = flat(sides.top), B = flat(sides.bottom);
    const lw = Math.max(0, ...L.filter(Boolean).map(p => textWidth(p.name))), rw = Math.max(0, ...R.filter(Boolean).map(p => textWidth(p.name)));
    const tw = Math.max(0, ...T.map(p => textWidth(p.name))), bw = Math.max(0, ...B.map(p => textWidth(p.name)));
    const rowsN = Math.max(L.length, R.length, 1);
    let width = Math.max(4 * g, lw + rw + 2 * g, (Math.max(T.length, B.length) + 1) * g);
    width = Math.ceil(width / (2 * g)) * 2 * g;
    // Top and bottom pin names run vertically inside the body: keep the side rows clear of them.
    const band = (list, w) => list.length ? Math.ceil((w + .8) / g) * g : 0;
    const topBand = band(T, tw), bottomBand = band(B, bw);
    const height = (rowsN + 1) * g + topBand + bottomBand;
    const x0 = -width / 2, x1 = width / 2, y0 = -Math.round(height / 2 / g) * g, y1 = y0 + height;
    const pins = [];
    const add = (p, x, y, orientation) => pins.push({number: p.number, name: p.name, x: r6(x), y: r6(y), electrical: p.electrical, orientation, length: p.length || len,
      ...(p.hidden ? {hidden: true} : {}), ...(p.hideName ? {hideName: true} : {}), ...(p.hideNumber ? {hideNumber: true} : {}),
      ...(p.inverted ? {inverted: true} : {}), ...(p.clock ? {clock: true} : {}), ...(p.part != null ? {part: p.part} : {})});
    const start = n => y0 + topBand + g + Math.floor((rowsN - n) / 2) * g;
    L.forEach((p, i) => p && add(p, x0 - (p.length || len), start(L.length) + i * g, "left"));
    R.forEach((p, i) => p && add(p, x1 + (p.length || len), start(R.length) + i * g, "right"));
    const across = n => -Math.floor((n - 1) / 2) * g;
    T.forEach((p, i) => add(p, across(T.length) + i * g, y0 - (p.length || len), "up"));
    B.forEach((p, i) => add(p, across(B.length) + i * g, y1 + (p.length || len), "down"));
    const shapes = [{kind: "path", style: "body", closed: true, fill: true, points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(p => p.map(r6))}];
    if (opts.title) shapes.push({kind: "text", text: opts.title, x: r6(x0), y: r6(y0 - .6), size: 1.5, align: "left", style: "body"});
    return {pins, shapes, parts: 1};
  }
  const ORIENT_ALIASES = {left: "left", right: "right", up: "up", top: "up", down: "down", bottom: "down"};
  function normalizeOrientation(v) {
    if (typeof v === "number" && Number.isFinite(v)) {
      const a = ((Math.round(v / 90) * 90) % 360 + 360) % 360;
      return {0: "right", 90: "up", 180: "left", 270: "down"}[a] || null;
    }
    if (typeof v === "string") return ORIENT_ALIASES[v.trim().toLowerCase()] || null;
    return null;
  }
  // Infer a pin's orientation and length from its drawn line when the model lacks them.
  function pinGeometry(p, shapes) {
    const orient = normalizeOrientation(p.orientation ?? p.side);
    if (orient && A.PIN_DIR[orient]) return {dir: A.PIN_DIR[orient], length: p.length ?? 2 * GRID};
    const line = (shapes || []).find(s => s.kind === "path" && s.points?.length === 2 && A.same(s.points[0], [p.x, p.y]) && (p.alt == null || s.alt == null || !!s.alt === !!p.alt));
    if (line) {
      const [t, b] = line.points, dx = t[0] - b[0], dy = t[1] - b[1], l = Math.hypot(dx, dy) || 1;
      return {dir: Math.abs(dx) >= Math.abs(dy) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dy) || 1], length: r6(l), line};
    }
    return {dir: p.x < 0 ? [-1, 0] : [1, 0], length: p.length ?? 2 * GRID};
  }
  const orientationOf = d => d[0] < 0 ? "left" : d[0] > 0 ? "right" : d[1] < 0 ? "up" : "down";
  // Editor model {pins, shapes, parts, alternate, displayModes?, pinFont?} -> stored symbol and its pin text (schDrawing).
  function modeTagOf(x) {
    const dm = Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : (x?.alt === true ? 1 : x?.alt === false ? 0 : null);
    if (dm == null) return {};
    return dm === 0 ? {displayMode: 0, alt: false} : dm === 1 ? {displayMode: 1, alt: true} : {displayMode: dm};
  }
  function buildSymbol(model) {
    const modes = Array.isArray(model.displayModes) && model.displayModes.length > 1
      ? model.displayModes.map(s => String(s || "").trim()).filter(Boolean)
      : (model.alternate ? ["Normal", "De Morgan"] : null);
    const hasAlt = !!(model.alternate || (modes && modes.length > 1));
    const parts = Math.max(1, model.parts | 0 || 1), multi = parts > 1 || hasAlt;
    const body = (model.shapes || []).filter(s => !s.pinArt).map(s => {
      const copy = {...s};
      if (hasAlt) {
        const dm = Number.isInteger(copy.displayMode) && copy.displayMode >= 0 ? copy.displayMode : (copy.alt === true ? 1 : copy.alt === false ? 0 : null);
        if (dm == null) { delete copy.displayMode; delete copy.alt; }
        else if (dm === 0) { copy.displayMode = 0; copy.alt = false; }
        else if (dm === 1) { copy.displayMode = 1; copy.alt = true; }
        else { copy.displayMode = dm; delete copy.alt; }
      } else {
        delete copy.displayMode; delete copy.alt;
      }
      return copy;
    });
    const art = [], text = [], pins = [];
    for (const p of model.pins) {
      const {dir, length} = pinGeometry(p, model.shapes);
      const tip = [r6(p.x), r6(p.y)], base = [r6(p.x - dir[0] * length), r6(p.y - dir[1] * length)];
      const mTag = hasAlt ? modeTagOf(p) : {};
      const tag = {...(p.part > 0 ? {part: p.part} : {}), ...mTag};
      // p.extra: fields a newer Waffle stored on the pin (symbolModel), kept as they are.
      const pin = {...(p.extra && typeof p.extra === "object" ? p.extra : {}), number: String(p.number), name: String(p.name ?? ""), x: tip[0], y: tip[1], electrical: p.electrical ?? 4, length: r6(length), orientation: orientationOf(dir), ...tag};
      for (const k of ["id", "nativeId", "nativeIdOwner"]) if (p[k] != null) pin[k] = p[k];
      for (const k of ["hidden", "inverted", "clock"]) if (p[k]) pin[k] = true;
      // A Hide name / Hide number left as opened (p.opened, symbolModel) writes back the pin's own stored flag.
      for (const k of ["hideName", "hideNumber"]) if (p.opened && !!p[k] === p.opened[k] ? p.opened.stored[k] : p[k]) pin[k] = true;
      const cleanSwap = v => { const s = String(v ?? "").trim(); return s && s !== "0" ? s : ""; };
      const sg = cleanSwap(p.swapGroup), psg = cleanSwap(p.partSwapGroup), pss = psg ? cleanSwap(p.partSwapSeq) : "";
      if (sg) pin.swapGroup = sg; else delete pin.swapGroup;
      if (psg) pin.partSwapGroup = psg; else delete pin.partSwapGroup;
      if (pss) pin.partSwapSeq = pss; else delete pin.partSwapSeq;
      pins.push(pin);
      if (p.hidden) continue;
      art.push(...A.pinArt(p, dir, length, tag));
      // The sheet painter (sch-appearance.js pinText) places the text; gates and views keep their tags,
      // and an imported pin's own font and margins (p.textPaint, symbolModel) go back unchanged.
      text.push({start: base, end: tip, direction: dir, name: p.hideName ? "" : pin.name, number: p.hideNumber ? "" : pin.number,
        ...(p.textPaint && typeof p.textPaint === "object" ? p.textPaint : {}), ...(multi ? tag : {})});
    }
    const symbol = {...(model.extra && typeof model.extra === "object" ? model.extra : {}), pins, shapes: [...body, ...art]};
    if (parts > 1) symbol.parts = parts;
    if (hasAlt) symbol.alternate = true; else delete symbol.alternate;
    if (modes && modes.length > 1) symbol.displayModes = modes; else delete symbol.displayModes;
    // A part that stored no pin text (model.noPinText, symbolModel) and still shows none stores none.
    if (model.noPinText && text.every(t => !t.name && !t.number)) return {symbol, schDrawing: null};
    return {symbol, schDrawing: {...(model.pinFont ? {pinFont: model.pinFont} : {}), pins: text}};
  }
  // Which stored pin text shows each pin's name and number: a definition's text on the sheet
  // (Waffle.shownPinText, none for a part that stores none), or null for a gated symbol saved
  // before its pin text moved into schDrawing, whose pin flags still say what its text shapes show.
  const PIN_TEXT_PAINT = ["nameFont", "numberFont", "nameMargin", "numberMargin"];
  function storedPinText(symbol, def) {
    const shown = A.shownPinText(def);
    return shown.length || !(symbol?.shapes || []).some(s => s.pinArt && s.kind === "text") ? shown : null;
  }
  const textMode = x => Number.isInteger(x?.displayMode) && x.displayMode >= 0 ? x.displayMode : x?.alt == null ? null : x.alt ? 1 : 0;
  // The stored text of pin p: at its tip, in its gate and view, each text used once (pins stacked at one
  // tip, as Altium imports them, each keep their own): the one showing p's number, else one showing no number.
  function pinTextFor(p, text, used) {
    const m = textMode(p);
    const at = text.filter(t => !used.has(t) && A.same(t.end, [p.x, p.y]) && (t.part || 0) === (p.part || 0) && (m == null || textMode(t) == null || textMode(t) === m));
    const t = at.find(x => x.number === String(p.number)) || at.find(x => !x.number) || at[0];
    if (t) used.add(t);
    return t;
  }
  // Editor model from a stored symbol (any source: native, imported, catalogue).
  const PIN_KEYS = ["id", "nativeId", "nativeIdOwner", "number", "name", "x", "y", "electrical", "length", "orientation", "part", "alt", "displayMode", "swapGroup", "partSwapGroup", "partSwapSeq", "hidden", "inverted", "clock", "hideName", "hideNumber", "extra"];
  // def (the stored definition): the pin text it shows on the sheet sets each pin's hideName and
  // hideNumber (a pin with no name keeps its own Hide name, so a name typed later shows), and keeps an
  // imported pin's font and margins. The editor shows what the sheet shows, and saving an unedited
  // symbol changes nothing: pin.opened holds the flags as opened and as stored, and noPinText says the
  // part stored no pin text.
  function symbolModel(symbol, def) {
    const shapes = symbol?.shapes || [];
    const pinLines = new Set(), text = def ? storedPinText(symbol, def) : null, used = new Set();
    const pins = (symbol?.pins || []).map(p => {
      const {dir, length, line} = pinGeometry(p, shapes);
      if (line) pinLines.add(line);
      const extra = Object.fromEntries(Object.entries(p).filter(([k]) => !PIN_KEYS.includes(k)));
      const dm = Number.isInteger(p.displayMode) && p.displayMode >= 0 ? p.displayMode : (p.alt === true ? 1 : p.alt === false ? 0 : undefined);
      const pin = {...p, number: String(p.number), name: p.name ?? "", electrical: p.electrical ?? 4, length, orientation: orientationOf(dir), ...(dm != null ? {displayMode: dm} : {}), ...(Object.keys(extra).length ? {extra} : {})};
      if (text && !p.hidden) {
        const t = pinTextFor(p, text, used), paint = t && Object.fromEntries(PIN_TEXT_PAINT.filter(k => t[k] != null).map(k => [k, t[k]]));
        const stored = {hideName: !!p.hideName, hideNumber: !!p.hideNumber};
        const hide = {hideName: pin.name ? !t?.name : stored.hideName, hideNumber: pin.number ? !t?.number : stored.hideNumber};
        delete pin.hideName; delete pin.hideNumber; delete pin.textPaint;
        for (const k of ["hideName", "hideNumber"]) if (hide[k]) pin[k] = true;
        pin.opened = {...hide, stored};
        if (paint && Object.keys(paint).length) pin.textPaint = paint;
      }
      return pin;
    });
    const displayModes = Array.isArray(symbol?.displayModes) && symbol.displayModes.length > 1
      ? symbol.displayModes.map(s => String(s || "").trim()).filter(Boolean)
      : (symbol?.alternate ? ["Normal", "De Morgan"] : ["Normal"]);
    const alternate = !!(symbol?.alternate || displayModes.length > 1);
    // Fields this build doesn't know (a newer Waffle wrote them) ride along as `extra` and go back in buildSymbol.
    const extra = Object.fromEntries(Object.entries(symbol || {}).filter(([k]) => !["pins", "shapes", "parts", "alternate", "displayModes"].includes(k)));
    return {pins, shapes: shapes.filter(s => !s.pinArt && !pinLines.has(s)).map(s => {
      const dm = Number.isInteger(s.displayMode) && s.displayMode >= 0 ? s.displayMode : (s.alt === true ? 1 : s.alt === false ? 0 : undefined);
      return {...s, ...(dm != null ? {displayMode: dm} : {})};
    }), parts: symbol?.parts || 1, alternate, displayModes, ...(Object.keys(extra).length ? {extra} : {}),
      ...(text && def.schDrawing?.pinFont ? {pinFont: def.schDrawing.pinFont} : {}), ...(text && !def.schDrawing ? {noPinText: true} : {})};
  }
  // A default symbol for a footprint made by the wizard: the standard resistor or
  // capacitor for two-terminal R/C parts, otherwise a box with one pin per pad number.
  function symbolForFootprint(fp, o = {}) {
    const numbers = [...new Set((fp.pads || []).filter(p => !p.thermalVia && String(p.number ?? "") !== "").map(p => String(p.number)))].sort((a, b) => naturalKey(a).localeCompare(naturalKey(b)));
    if (!numbers.length) return null;
    const std = {R: "std-r", C: "std-c"}[o.prefix];
    if (std && numbers.length === 2 && globalThis.WaffleParts) {
      const d = WaffleParts.catalogue.find(x => x.id === std);
      if (d) return {symbol: JSON.parse(JSON.stringify(d.symbol)), schDrawing: d.schDrawing ? JSON.parse(JSON.stringify(d.schDrawing)) : null};
    }
    if (numbers.length <= 64) return buildSymbol(symbolFromPins(numbers.map(n => ({number: n, name: numbers.length <= 3 ? "" : n, electrical: 4}))));
    // Large parts (BGAs, big connectors): gates of up to 48 pins, whole ball rows kept together.
    const groups = [];
    for (const n of numbers) { const k = /^([A-Z]+)\d+$/i.exec(n)?.[1] || ""; if (!groups.length || groups.at(-1).key !== k || !k) groups.push({key: k, list: []}); groups.at(-1).list.push(n); }
    const gates = [];
    for (const g of groups) for (let i = 0; i < g.list.length; i += 48) {
      const part = g.list.slice(i, i + 48);
      if (gates.length && gates.at(-1).length + part.length <= 48) gates.at(-1).push(...part); else gates.push(part);
    }
    const rows = gates.flatMap((list, k) => list.map(n => ({number: n, name: n, electrical: 4, part: k + 1})));
    return buildSymbol(symbolFromGates(rows, gates.length));
  }

  // ------------------------------------------------------------------ footprint DRC-lite
  const padRect = p => {
    const a = (p.angle || 0) * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    const w = p.w * c + p.h * s, h = p.w * s + p.h * c;
    return [p.x - w / 2, p.y - h / 2, p.x + w / 2, p.y + h / 2];
  };
  const overlap = (a, b, gap = 0) => a[0] < b[2] + gap && a[2] + gap > b[0] && a[1] < b[3] + gap && a[3] + gap > b[1];
  const isCourtyard = s => /court|crtyd/i.test(s.layer || "") || /^mechanical\s*15$/i.test(s.layer || "") || s.style === "courtyard";
  const isSilk = s => s.style === "silk" || /silk|overlay/i.test(s.layer || "");
  function segDistRect(a, b, r) {
    // Distance from segment a-b to rectangle r (0 when they touch).
    const inside = p => p[0] >= r[0] && p[0] <= r[2] && p[1] >= r[1] && p[1] <= r[3];
    if (inside(a) || inside(b)) return 0;
    const corners = [[r[0], r[1]], [r[2], r[1]], [r[2], r[3]], [r[0], r[3]]];
    const cross = (p, q, u, v) => { const d = (q[0] - p[0]) * (v[1] - u[1]) - (q[1] - p[1]) * (v[0] - u[0]); if (!d) return false;
      const t = ((u[0] - p[0]) * (v[1] - u[1]) - (u[1] - p[1]) * (v[0] - u[0])) / d, s = ((u[0] - p[0]) * (q[1] - p[1]) - (u[1] - p[1]) * (q[0] - p[0])) / d; return t >= 0 && t <= 1 && s >= 0 && s <= 1; };
    for (let i = 0; i < 4; i++) if (cross(a, b, corners[i], corners[(i + 1) % 4])) return 0;
    let d = Infinity;
    for (let i = 0; i < 4; i++) { d = Math.min(d, A.nearSegment(corners[i], a, b), A.nearSegment(a, corners[i], corners[(i + 1) % 4]), A.nearSegment(b, corners[i], corners[(i + 1) % 4])); }
    return d;
  }
  // Edge gap between two pads (negative when they overlap). A round pad is its centre grown by its
  // radius, so its gap to the other pad's land (WaffleResolvedLand) is exact; other pairs are measured
  // between their boxes, exact for rectangles at right angles.
  function padGap(a, b, ra, rb) {
    const L = globalThis.WaffleResolvedLand;
    for (const [p, q] of [[a, b], [b, a]]) {
      const g = L?.geometry(p), other = g?.shape === "circle" && L.geometry(q);
      if (other) return L.distance(other, [p.x, p.y], [q.x, q.y]) - g.w / 2;
    }
    const sx = Math.max(ra[0] - rb[2], rb[0] - ra[2]), sy = Math.max(ra[1] - rb[3], rb[1] - ra[3]);
    return sx > 0 && sy > 0 ? Math.hypot(sx, sy) : Math.max(sx, sy);
  }
  // A uniform grid over rectangles; query(box) yields the indices whose cells meet the box.
  function rectGrid(rects) {
    let sum = 0;
    for (const r of rects) sum += Math.max(r[2] - r[0], r[3] - r[1]);
    const cell = Math.max(.5, rects.length ? 2 * sum / rects.length : 1), cells = new Map();
    const span = (a, b) => [Math.floor(a / cell), Math.floor(b / cell)];
    rects.forEach((r, i) => {
      const [x0, x1] = span(r[0], r[2]), [y0, y1] = span(r[1], r[3]);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 4096) { (cells.get("big") || cells.set("big", []).get("big")).push(i); return; }
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) { const k = x + "," + y; (cells.get(k) || cells.set(k, []).get(k)).push(i); }
    });
    return {query(b) {
      const out = new Set(cells.get("big") || []), [x0, x1] = span(b[0], b[2]), [y0, y1] = span(b[1], b[3]);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 65536) return rects.map((_, i) => i);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (const i of cells.get(x + "," + y) || []) out.add(i);
      return out;
    }};
  }
  // Live checks while a footprint is edited. Levels: error, warning, info.
  function checkFootprint(fp, o = {}) {
    const out = [], pads = fp?.pads || [], shapes = fp?.shapes || [];
    const silkGap = o.silkClearance ?? .1;
    if (!pads.length) out.push({level: "warning", code: "no-pads", message: "The footprint has no pads."});
    // Numbering: duplicates (allowed when the pads overlap or are thermal vias of one pad), gaps.
    const byNum = new Map();
    pads.forEach((p, i) => { const k = String(p.number ?? ""); if (!byNum.has(k)) byNum.set(k, []); byNum.get(k).push(i); });
    // Unplated mechanical holes (NPTH) carry no number on purpose.
    const blank = byNum.get("")?.filter(i => !(pads[i].plated === false && pads[i].drill > 0));
    if (blank?.length) out.push({level: "warning", code: "unnumbered", message: blank.length + " pad(s) have no number.", pads: blank});
    for (const [k, list] of byNum) {
      if (!k || list.length < 2) continue;
      const solid = list.filter(i => !pads[i].thermalVia);
      const joined = solid.every((i, n) => !n || overlap(padRect(pads[i]), padRect(pads[solid[0]])));
      if (solid.length > 1 && !joined) out.push({level: "warning", code: "duplicate", message: "Pad number " + k + " is used by " + solid.length + " separate pads.", pads: solid});
    }
    const ints = [...byNum.keys()].filter(k => /^\d+$/.test(k)).map(Number).sort((a, b) => a - b);
    if (ints.length > 1 && [...byNum.keys()].every(k => /^\d+$/.test(k) || !k)) {
      const missing = [];
      for (let n = ints[0]; n <= ints.at(-1) && missing.length < 20; n++) if (!byNum.has(String(n))) missing.push(n);
      if (missing.length) out.push({level: "warning", code: "gap", message: "Pad numbering skips " + missing.join(", ") + (missing.length === 20 ? "…" : "") + "."});
      if (ints[0] !== 1) out.push({level: "info", code: "start", message: "Pad numbering starts at " + ints[0] + "."});
    }
    // Pad geometry, paste and mask sanity.
    const padRing = p => {
      if (!(p.slotLength > p.drill)) return (Math.min(p.w, p.h) - p.drill) / 2;
      if (globalThis.WaffleRules?.kit?.slotRing) {
        const ring = globalThis.WaffleRules.kit.slotRing(A.drillCore(p, [p.x, p.y], p.angle || 0), p.drill / 2, [p], null);
        if (ring != null) return ring;
      }
      const L = globalThis.WaffleResolvedLand, land = L?.geometry?.(p);
      const axis = A.drillCore(p, [0, 0], 0);
      if (L && land) {
        const {core, r} = L.core(land, [0, 0], 0, false);
        if (core.length < 3) return r - Math.max(...axis.map(q => A.nearSegment(q, core[0], core.at(-1)))) - p.drill / 2;
        const inside = q => {
          let inP = false;
          for (let i = 0, j = core.length - 1; i < core.length; j = i++) {
            const a = core[j], b = core[i];
            if ((a[1] > q[1]) !== (b[1] > q[1]) && q[0] < (b[0] - a[0]) * (q[1] - a[1]) / (b[1] - a[1]) + a[0]) inP = !inP;
          }
          return inP;
        };
        let min = Infinity;
        for (const q of axis) {
          let d = Infinity;
          for (let i = 0; i < core.length; i++) d = Math.min(d, A.nearSegment(q, core[i], core[(i + 1) % core.length]));
          min = Math.min(min, r + (inside(q) ? d : -d) - p.drill / 2);
        }
        return min;
      }
      return Math.min(...axis.map(q => Math.min(p.w / 2 - Math.abs(q[0]), p.h / 2 - Math.abs(q[1])))) - p.drill / 2;
    };
    pads.forEach((p, i) => {
      const at = [p.x, p.y], label = "Pad " + (p.number ?? i + 1);
      if (!(p.w > 0 && p.h > 0)) out.push({level: "error", code: "size", message: label + " has no size.", pads: [i], at});
      const ring = p.drill > 0 && p.w > 0 && p.h > 0 && p.plated !== false ? padRing(p) : null;
      if (ring != null && ring <= 1e-9) out.push({level: "error", code: "annular", message: label + ": the hole is as large as the copper (no annular ring).", pads: [i], at});
      else if (ring != null && ring < .1 - 1e-9 && !p.thermalVia) out.push({level: "warning", code: "annular", message: label + ": annular ring under 0.10 mm.", pads: [i], at});
      // noPaste: fiducials, test pads and net ties shrink the paste to nothing on purpose.
      if (Number.isFinite(p.pasteExpansion) && p.pasteExpansion * 2 <= -Math.min(p.w, p.h) && !p.noPaste) out.push({level: "error", code: "paste", message: label + ": the paste expansion removes the whole opening.", pads: [i], at});
      if (p.drill > 0 && Number.isFinite(p.pasteExpansion) && p.pasteExpansion > 0) out.push({level: "warning", code: "paste", message: label + ": a through-hole pad has a paste opening.", pads: [i], at});
      if (Number.isFinite(p.maskExpansion) && p.maskExpansion > .3 && !p.fiducial) out.push({level: "warning", code: "mask", message: label + ": solder mask expansion over 0.3 mm.", pads: [i], at});
      if (Number.isFinite(p.maskExpansion) && p.maskExpansion < 0 && !p.thermalVia && p.maskExpansion * 2 <= -Math.min(p.w, p.h)) out.push({level: "warning", code: "mask", message: label + ": the mask covers the whole pad.", pads: [i], at});
    });
    // Pad pairs within reach, through a uniform grid (near O(n) for BGAs and big connectors).
    const rects = pads.map(padRect), minGap = o.minCopperGap ?? .1;
    const web = o.maskWeb ?? .1, maskDefault = o.maskExpansion ?? .05, reach = Math.max(minGap, web + 2 * Math.max(maskDefault, .05)) + 1e-6;
    const grid = rectGrid(rects);
    const shorts = [], close = [];
    let sliver = null;
    rects.forEach((ra, i) => {
      const a = pads[i];
      if (a.thermalVia) return;
      for (const j of grid.query([ra[0] - reach, ra[1] - reach, ra[2] + reach, ra[3] + reach])) {
        if (j <= i) continue;
        const b = pads[j];
        if (b.thermalVia || String(a.number) === String(b.number)) continue;
        // SMD pads on opposite copper layers (card-edge fingers) cannot short.
        if (!(a.drill > 0) && !(b.drill > 0) && (a.layer || "Top") !== (b.layer || "Top") && /^(Top|Bottom)$/.test(a.layer || "Top") && /^(Top|Bottom)$/.test(b.layer || "Top")) continue;
        const gap = padGap(a, b, ra, rects[j]);
        if (gap <= 1e-9) shorts.push([i, j, gap]);
        else if (gap < minGap - 1e-9) close.push([i, j, gap]);
        else if (!sliver) {
          const ea = Number.isFinite(a.maskExpansion) ? a.maskExpansion : maskDefault, eb = Number.isFinite(b.maskExpansion) ? b.maskExpansion : maskDefault;
          if (gap - ea - eb < web && gap - ea - eb > -gap) sliver = [i, j];
        }
      }
    });
    const mid = (i, j) => [(pads[i].x + pads[j].x) / 2, (pads[i].y + pads[j].y) / 2];
    for (const [i, j, gap] of shorts.slice(0, 6)) out.push({level: "error", code: "short", message: "Pads " + pads[i].number + " and " + pads[j].number + (gap < -1e-9 ? " overlap." : " touch (no copper gap)."), pads: [i, j], at: mid(i, j)});
    if (shorts.length > 6) out.push({level: "error", code: "short", message: (shorts.length - 6) + " more pad pairs overlap or touch."});
    for (const [i, j, gap] of close.slice(0, 6)) out.push({level: "warning", code: "clearance", message: "Copper gap between pads " + pads[i].number + " and " + pads[j].number + " is " + (Math.round(gap * 1000) / 1000) + " mm, under " + minGap + " mm.", pads: [i, j], at: mid(i, j)});
    if (close.length > 6) out.push({level: "warning", code: "clearance", message: (close.length - 6) + " more pad pairs are closer than " + minGap + " mm."});
    if (sliver) out.push({level: "info", code: "mask-web", message: "Solder mask web between pads " + pads[sliver[0]].number + " and " + pads[sliver[1]].number + " is under " + web + " mm (gang relief).", pads: sliver});
    // Silkscreen over copper: only pads near each silk shape are measured.
    let silkHits = 0;
    for (const s of shapes) {
      if (!isSilk(s) || silkHits > 8) continue;
      const half = (s.width ?? .12) / 2, m = silkGap + half;
      const sb = s.kind === "circle" ? [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r] : s.kind === "text" ? (() => { const sz = s.size || .8, w = String(s.text || "").length * sz * .7; return [s.x - w, s.y - sz, s.x + w, s.y]; })() : A.bounds(s.points || []);
      if (!sb) continue;
      for (const i of grid.query([sb[0] - m, sb[1] - m, sb[2] + m, sb[3] + m])) {
        const p = pads[i], r = rects[i];
        let d = Infinity;
        if (s.kind === "path" && s.points?.length) {
          const pts = s.closed ? [...s.points, s.points[0]] : s.points;
          if (pts.length === 1) d = segDistRect(pts[0], pts[0], r);
          for (let k = 1; k < pts.length; k++) d = Math.min(d, segDistRect(pts[k - 1], pts[k], r));
        } else if (s.kind === "circle") d = Math.max(0, Math.hypot(Math.max(r[0] - s.x, 0, s.x - r[2]), Math.max(r[1] - s.y, 0, s.y - r[3])) - s.r);
        else if (s.kind === "text") { const sz = s.size || .8, w = String(s.text || "").length * sz * .7; d = overlap([s.x - (s.align === "center" ? w / 2 : 0), s.y - sz, s.x + w, s.y], r) ? 0 : 1; }
        if (d - half < silkGap) { silkHits++; out.push({level: "warning", code: "silk-pad", message: "Silkscreen " + (d - half <= 0 ? "over" : "within " + silkGap + " mm of") + " pad " + p.number + ".", pads: [i], at: [p.x, p.y]}); }
      }
    }
    const yard = shapes.filter(isCourtyard);
    if (!yard.length) out.push({level: "warning", code: "courtyard", message: "No courtyard (Mechanical 15). Placement checks need one."});
    else {
      const cb = A.bounds(yard.flatMap(s => s.points || (s.kind === "circle" ? [[s.x - s.r, s.y - s.r], [s.x + s.r, s.y + s.r]] : [])));
      const outside = [];
      rects.forEach((r, i) => { if (cb && (r[0] < cb[0] - 1e-6 || r[1] < cb[1] - 1e-6 || r[2] > cb[2] + 1e-6 || r[3] > cb[3] + 1e-6)) outside.push(i); });
      if (outside.length) out.push({level: "warning", code: "courtyard", message: outside.length + " pad(s) extend outside the courtyard.", pads: outside});
    }
    if (!shapes.some(isSilk) && pads.length) out.push({level: "info", code: "silk", message: "No silkscreen outline or pin-1 marker."});
    return out;
  }

  // ------------------------------------------------------------------ validation
  const validated = new WeakMap();
  // Panel rows re-render often; defs are replaced, not mutated, when edited, so cache per object.
  function cachedValidate(def) {
    let v = validated.get(def);
    const version = globalThis.WaffleUndoStore?.definitionVersion?.(def);
    if (!v || v.version !== version || v.state !== def?.state) { v = {version, state: def?.state, result: validateDef(def)}; validated.set(def, v); }
    return v.result;
  }
  const LIFECYCLE_STATES = ["draft", "review", "released", "deprecated", "obsolete"];
  function validateDef(def, o = {}) {
    const errors = [], warnings = [];
    if (!isObj(def)) return {ok: false, errors: ["A definition must be an object."], warnings};
    if (typeof def.name !== "string" || !def.name.trim()) errors.push("Give the component a name.");
    if (def.prefix != null && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(String(def.prefix))) errors.push("Use a designator prefix beginning with a letter.");
    if (!def.symbol && !def.footprint) errors.push("Add a symbol or a footprint.");
    if (def.state != null) {
      const st = typeof def.state === "string" ? def.state.trim().toLowerCase() : "";
      if (!LIFECYCLE_STATES.includes(st)) errors.push("Unknown lifecycle state " + JSON.stringify(def.state) + ".");
      else if (st === "obsolete") warnings.push("This component is obsolete and cannot be placed.");
      else if (st === "deprecated") warnings.push("This component is deprecated; prefer a newer replacement.");
    }
    try {
      const copy = JSON.parse(JSON.stringify({...def, id: def.id || "check"}));
      A.validate({format: "atrium", version: 1, name: "check", library: [copy], documents: [A.sheet("schematic", "s")]});
    } catch (e) { errors.push("The definition does not match the Waffle model: " + e.message.replace("This file is not a supported Waffle project.", "check pins, pads and shapes.")); }
    const sym = def.symbol, fp = def.footprint;
    if (sym) {
      const seen = new Map();
      const modeCount = Math.max(Array.isArray(sym.displayModes) ? sym.displayModes.length : 0, sym.alternate ? 2 : 1);
      const allModes = Array.from({length: modeCount}, (_, i) => i);
      for (const p of sym.pins || []) {
        if (Number.isInteger(p.electrical) && p.electrical > 7 && p.electrical < 64) warnings.push("Pin " + p.number + " has an electrical type from a newer version of Waffle; it is kept and ERC does not check it here.");
        else if (p.electrical != null && !(Number.isInteger(p.electrical) && p.electrical >= 0 && p.electrical <= 7)) errors.push("Pin " + p.number + " has an unknown electrical type.");
        const dm = Number.isInteger(p.displayMode) && p.displayMode >= 0 ? p.displayMode : (p.alt === true ? 1 : p.alt === false ? 0 : null);
        const k = String(p.number) + "|" + (p.part || 0), views = dm == null ? allModes : [dm];
        if (views.some(v => seen.has(k + "|" + v))) errors.push("Pin number " + p.number + " appears twice" + (p.part ? " in gate " + p.part : "") + ".");
        for (const v of views) seen.set(k + "|" + v, p);
      }
      const tips = new Map();
      for (const p of sym.pins || []) {
        const dm = Number.isInteger(p.displayMode) && p.displayMode >= 0 ? p.displayMode : (p.alt === true ? 1 : p.alt === false ? 0 : null);
        const k = A.pointKey([p.x, p.y]) + "|" + (p.part || 0) + "|" + (dm == null ? "" : dm);
        if (tips.has(k) && !p.hidden && !tips.get(k).hidden) warnings.push("Pins " + tips.get(k).number + " and " + p.number + " share a connection point.");
        tips.set(k, p);
      }
      if ((sym.parts || 1) > 1) for (let g = 1; g <= sym.parts; g++) if (!(sym.pins || []).some(p => p.part === g)) warnings.push("Gate " + String.fromCharCode(64 + g) + " has no pins.");
    }
    if (fp) for (const x of checkFootprint(fp, o)) if (x.level === "error") errors.push(x.message); else if (x.level === "warning" && o.footprintWarnings !== false) warnings.push(x.message);
    if (Array.isArray(def.footprints) && def.footprints.length) {
      const seenFp = new Set();
      for (const alt of def.footprints) {
        if (!isObj(alt)) continue;
        const k = String(alt.name || "").trim().toUpperCase();
        if (k && seenFp.has(k)) warnings.push("Footprint " + alt.name + " appears more than once on this component.");
        else if (k) seenFp.add(k);
        if (alt !== fp && o.footprintWarnings !== false) {
          for (const x of checkFootprint(alt, o)) if (x.level === "error") errors.push((alt.name ? alt.name + ": " : "") + x.message);
        }
      }
    }
    if (sym && fp) {
      const pins = new Set((sym.pins || []).map(p => String(p.number)));
      const warnDiff = (target, map, tag = "") => {
        const pads = new Set((target.pads || []).map(p => String(p.number)));
        const {noPad, noPin} = globalThis.WaffleLibraryPairing.difference(pins, pads, map);
        if (noPad.length) warnings.push(tag + "Pins without a pad: " + noPad.slice(0, 12).join(", ") + (noPad.length > 12 ? "…" : "") + ".");
        if (noPin.length) warnings.push(tag + "Pads without a pin: " + noPin.slice(0, 12).join(", ") + (noPin.length > 12 ? "…" : "") + ".");
      };
      warnDiff(fp, fp.pinMap || def.pinMap);
      if (Array.isArray(def.footprints) && o.footprintWarnings !== false) {
        const activeKey = String(fp.name || "").trim().toUpperCase();
        for (const alt of def.footprints) {
          if (!isObj(alt) || alt === fp || (activeKey && String(alt.name || "").trim().toUpperCase() === activeKey)) continue;
          warnDiff(alt, alt.pinMap, alt.name ? alt.name + ": " : "");
        }
      }
    }
    return {ok: !errors.length, errors, warnings};
  }

  // ------------------------------------------------------------------ project operations
  // The parts placed with the definitions `ids`, [[document, part], …] in document order. The undo journal's
  // item projections answer it when they can (WaffleUndoStore.partsOf: the items changed since they were
  // last read, not every document); inside an edit, `left` names the definitions the edit has moved parts
  // away from so far. Otherwise every document is read.
  function partsUsing(project, ids, left) {
    const known = globalThis.WaffleUndoStore?.partsOf?.(project, ids, left);
    if (known) return known;
    const want = new Set(ids), out = [];
    for (const d of project.documents || []) for (const i of d.items || []) if (i.kind === "part" && want.has(i.def)) out.push([d, i]);
    return out;
  }
  function usage(project, id) {
    const out = [];
    for (const [d, i] of partsUsing(project, [id])) out.push({doc: d, item: i});
    const mirror = (project.library || []).find(x => x.mirrorOf === id);
    if (mirror) for (const [d, i] of partsUsing(project, [mirror.id])) out.push({doc: d, item: i, mirrored: true});
    // Assembly variants that fit this def as an alternate part (variants.js) also use it.
    for (const v of Array.isArray(project.variants) ? project.variants : []) for (const [key, e] of Object.entries(v?.parts || {}))
      if (e?.alternate?.def === id) out.push({variant: v.name || v.id, item: {ref: key}});
    return out;
  }
  function uniqueName(project, base) {
    const names = new Set((project.library || []).map(d => d.name));
    if (!names.has(base)) return base;
    let i = 2; while (names.has(base + " " + i)) i++;
    return base + " " + i;
  }
  function duplicate(project, def) {
    const copy = JSON.parse(JSON.stringify(A.pcbMirror.standalone(def, new Map(project.library.map(d => [d.id, d])))));
    copy.id = A.id(); copy.name = uniqueName(project, def.name + " copy");
    copy.state = "draft";
    delete copy.verified; delete copy.releaseNote;
    delete copy.sourceName; delete copy.libraryRef;
    project.library.push(copy);
    return copy;
  }
  // Removes the definition and its mirrored copies; returns the definitions removed.
  function remove(project, id) {
    const used = usage(project, id);
    const placed = used.filter(u => !u.variant), variants = used.filter(u => u.variant);
    if (placed.length) throw Error("This component is placed " + placed.length + " time" + (placed.length === 1 ? "" : "s") + " (" + [...new Set(placed.map(u => u.item.ref))].slice(0, 6).join(", ") + "). Delete or replace those parts first.");
    if (variants.length) throw Error("Variant " + [...new Set(variants.map(u => u.variant))].slice(0, 3).join(", ") + " fits this component as an alternate (" + [...new Set(variants.map(u => u.item.ref))].slice(0, 6).join(", ") + "). Change the variant first.");
    const i = project.library.findIndex(d => d.id === id);
    if (i < 0) throw Error("That component is not in the library.");
    const removed = project.library.splice(i, 1);
    for (let k = project.library.length - 1; k >= 0; k--) if (project.library[k].mirrorOf === id) removed.push(...project.library.splice(k, 1));
    globalThis.WaffleComponentFamilies?.forget(project, id);
    return removed;
  }
  // Wire endpoints that sat on a moved pin follow it via Waffle.schematicAttachments (preserving
  // T-junctions, sheet entries, power ports, net labels, junctions and other parts' pins via stubs).
  // moved: pointKey(old) -> new point; froms: pointKey(old) -> old point.
  // o.touched (optional): a list that receives the wires and dots the call moved, added or removed.
  function rewire(doc, moved, o = {}) {
    const defs = o.defs || new Map(), stationary = o.stationary || new Set(), skip = o.skip || new Set();
    const terminals = [];
    const origin = k => o.froms?.get(k) || k.split(",").map(Number);
    for (const k of moved.keys()) if (!stationary.has(k)) terminals.push(origin(k));
    const edges = terminals.length ? A.schematicAttachments(doc, defs, terminals, skip) : null;
    const before = new Set(doc.items), endsBefore = new Map();
    if (edges) {
      for (const item of edges.affected) if (item.kind === "wire" && !A.isImplicitWire?.(item)) endsBefore.set(item, [item.points[0].slice(), item.points.at(-1).slice()]);
      edges.apply(at => { const p = moved.get(A.pointKey(at)); return p && !A.same(p, at) ? p : null; });
      edges.finish();
      o.touched?.push(...edges.affected);
    }
    let n = 0, stubs = 0;
    for (const [wire, [s0, s1]] of endsBefore) {
      if (moved.has(A.pointKey(s0)) && !A.same(wire.points[0], s0)) n++;
      if (moved.has(A.pointKey(s1)) && !A.same(wire.points.at(-1), s1)) n++;
    }
    for (const item of doc.items) if (!before.has(item)) stubs++;
    for (const k of stationary) {
      const from = origin(k), to = moved.get(k);
      if (!from || !to || A.same(from, to)) continue;
      const stub = {id: A.id(), kind: "wire", points: A.pathBetween(from, to)};
      doc.items.push(stub); o.touched?.push(stub);
      stubs++;
    }
    return o.detail ? {wires: n, stubs} : n;
  }
  const gated = (g, item, def) => A.gate ? A.gate(g, item, def) : g;
  function uniquePinsByNumber(pins) {
    const unique = new Map();
    for (const pin of pins) {
      const number = String(pin.number);
      unique.set(number, unique.has(number) ? null : pin);
    }
    return unique;
  }
  function joinedNets(before, after) {
    const groups = new Map();
    for (const side of ["byWire", "byPin"]) for (const [id, previous] of before[side]) {
      const now = after[side].get(id);
      if (!now) continue;
      if (!groups.has(now)) groups.set(now, new Set());
      groups.get(now).add(previous);
    }
    return [...groups.values()].filter(names => names.size > 1).map(names => [...names].sort());
  }
  // Re-sync placed parts with an edited def. Parts placed from `sources` (older copies)
  // are retargeted; schematic wires follow pins that moved (matched by number); pin nets
  // of pads that no longer exist are dropped; values that matched the old default follow
  // the new one. Run inside one undo step.
  // o.touched (optional): a list that receives what the call changed, as the undo journal's hints: per
  // document the parts it rewrote and the wires that followed them, the library when a mirrored copy
  // or an older copy changed, and the component families when a removed copy leaves one.
  function updateParts(project, def, o = {}) {
    const report = {parts: 0, rewired: 0, stubs: 0, retargeted: 0, dropped: 0, values: 0, disconnected: [], lostNets: [], joinedNets: []};
    // The definitions by id, made when a document's connections or an older copy are read.
    let indexed = null;
    const defsById = () => indexed ??= new Map(project.library.map(d => [d.id, d]));
    const sources = new Set(o.sources || []);
    const oldDef = o.oldDef || project.library.find(d => d.id === def.id), mirror = project.library.find(x => x.mirrorOf === def.id);
    let beforeIndexed = null;
    const beforeDefs = () => beforeIndexed ??= oldDef ? new Map(defsById()).set(def.id, oldDef) : defsById();
    // The parts to update, by document: those of the definition, of its mirrored copy and of the older
    // copies; inside the edit they may have been placed with the old definition or its mirrored copy.
    const oldMirror = oldDef && oldDef !== def ? project.library.find(x => x.mirrorOf === oldDef.id) : null;
    const ids = [def.id, ...sources, ...(mirror ? [mirror.id] : [])];
    const byDoc = new Map();
    for (const [d, i] of partsUsing(project, ids, [oldDef?.id, oldMirror?.id].filter(Boolean))) { if (!byDoc.has(d)) byDoc.set(d, []); byDoc.get(d).push(i); }
    for (const d of project.documents) {
      const parts = byDoc.get(d);
      if (!parts) continue;
      const moved = new Map(), froms = new Map(), touched = new Set(), stationary = new Set(), branches = new Map(), droppedPins = [], repinned = [];
      const changed = []; // the parts rewritten, and the wires that followed their pins
      const targets = parts.some(i => i.def === def.id || sources.has(i.def));
      const before = targets && d.kind === "schematic" ? A.connectivity(d, beforeDefs()) : null;
      // The parts' wires and pins as they were, read before a retargeted part takes the new definition.
      const WE = d.kind === "schematic" ? globalThis.WaffleWireEdit : null, partPolys = WE ? WE.wireSnapshot(d, beforeDefs(), parts) : [];
      for (const item of parts) {
        const mirrored = d.kind === "pcb" && mirror && item.def === mirror.id;
        if (item.kind !== "part" || (!mirrored && item.def !== def.id && !sources.has(item.def))) continue;
        const before = mirrored || item.def === def.id ? oldDef : defsById().get(item.def);
        if (!mirrored && item.def !== def.id) { item.def = def.id; report.retargeted++; }
        report.parts++; touched.add(item.id); changed.push(item);
        if (d.kind === "schematic" && before?.symbol && def.symbol) {
          const pins = A.pins(item, def, "schematic");
          const identity = pin => pin.id ?? pin.nativeId;
          const gateKey = pin => JSON.stringify([String(pin.number), pin.part || 0]);
          const byIdentity = new Map(pins.filter(pin => identity(pin) != null).map(pin => [identity(pin), pin.at]));
          const byGate = new Map(pins.map(pin => [gateKey(pin), pin.at]));
          const previous = gated(before.symbol, item, before).pins || [];
          const byNumber = uniquePinsByNumber(pins), oldNumbers = uniquePinsByNumber(previous);
          const now = new Set(pins.map(pin => A.pointKey(pin.at)));
          if (previous.length !== pins.length || previous.some(p => !now.has(A.pointKey(A.world([p.x, p.y], item))))) repinned.push(item);
          for (const p of previous) {
            const number = String(p.number), at = A.world([p.x, p.y], item);
            const next = byIdentity.get(identity(p)) ?? byGate.get(gateKey(p)) ??
              (oldNumbers.get(number) === p ? byNumber.get(number)?.at : undefined);
            if (!next) { droppedPins.push(at); continue; }
            const key = A.pointKey(at);
            if (A.same(at, next)) { stationary.add(key); continue; }
            if (moved.has(key) && !A.same(moved.get(key), next)) branches.set(key + "/" + A.pointKey(next), [moved.get(key), next]);
            else { moved.set(key, next); froms.set(key, at); }
          }
        }
        if (item.footprintName && A.footprintsOf) {
          const want = String(item.footprintName).trim().toUpperCase();
          if (!A.footprintsOf(def).some(f => String(f?.name || "").trim().toUpperCase() === want)) {
            delete item.footprintName;
          }
        }
        const resolvedFp = A.resolveFootprint ? A.resolveFootprint(def, item) : def.footprint;
        if (item.pinNets && resolvedFp) {
          const itemPads = new Set((resolvedFp.pads || []).map(p => String(p.number)));
          for (const k of Object.keys(item.pinNets)) if (!itemPads.has(k)) { delete item.pinNets[k]; report.dropped++; }
        }
        if (before && before.value != null && item.value === before.value && def.value != null && def.value !== before.value) { item.value = def.value; report.values++; }
      }
      if (droppedPins.length && A.isImplicitWire && A.implicitExclusive) {
        const dropAt = new Map();
        for (const at of droppedPins) {
          const k = A.pointKey(at);
          if (!stationary.has(k) && !moved.has(k)) dropAt.set(k, at);
        }
        if (dropAt.size) {
          const dropWires = new Set();
          for (const o of d.items) {
            if (!A.isImplicitWire(o)) continue;
            const k = A.pointKey(o.points[0]);
            if (dropAt.has(k) && A.implicitExclusive(d, beforeDefs(), o.points[0], touched, null, 0)) dropWires.add(o.id);
          }
          if (dropWires.size) {
            changed.push(...d.items.filter(i => dropWires.has(i.id)));
            d.items = d.items.filter(i => !dropWires.has(i.id));
          }
        }
      }
      const beforePolys = [...partPolys, ...droppedPins.map(at => [at.slice(), at.slice()])], rewired = [];
      if (moved.size) {
        const r = rewire(d, moved, {froms, skip: touched, stationary, defs: beforeDefs(), detail: true, touched: rewired});
        report.rewired += r.wires; report.stubs += r.stubs;
        for (const [from, to] of branches.values()) {
          const stub = {id: A.id(), kind: "wire", points: A.pathBetween(from, to)};
          d.items.push(stub); rewired.push(stub); report.stubs++;
        }
        changed.push(...rewired);
      }
      // The parts whose pins moved go too: a pin that moved onto a wire's interior joins it and gets its dot.
      if (WE && (rewired.length || beforePolys.length)) {
        changed.push(...WE.finish(d, defsById(), [...rewired, ...repinned], {beforePolys}));
      }
      A.locks.automatic("definitions", changed);
      if (changed.length) o.touched?.push({doc: d, items: changed});
      if (before) {
        const after = A.connectivity(d, defsById());
        for (const item of d.items) if (touched.has(item.id)) {
          for (const [key, net] of before.byPin) if (key.startsWith(item.id + "/") && !after.byPin.has(key)) {
            const pin = key.slice(item.id.length + 1);
            report.disconnected.push(item.ref + "." + pin);
            report.lostNets.push({ref: item.ref, pin, net, doc: d.name});
          }
        }
        for (const nets of joinedNets(before, after)) report.joinedNets.push({doc: d.name, nets});
      }
    }
    // Mirrored bottom-side copies regenerate from the edited footprint.
    if (!o.schematicPreview && globalThis.WafflePCBEdit?.counterpart && mirror) {
      const library = [];
      WafflePCBEdit.counterpart(project, def, null, {library});
      o.touched?.push({library});
    }
    for (const id of sources) if (id !== def.id && o.removeSources && !usage(project, id).length) {
      const k = project.library.findIndex(x => x.id === id);
      if (k >= 0) {const [gone] = project.library.splice(k, 1); globalThis.WaffleComponentFamilies?.forget(project, id); o.touched?.push({library: [gone]}, {fields: ["componentFamilies"]});}
    }
    return report;
  }
  // Store an edited def (new or replacing the one with the same id) and update its parts.
  // o.touched (optional): a list that receives what the call changed, as the undo journal's hints: the
  // definition (the one it replaced as well), the 3D models stored once (project.blobs) and what
  // updateParts reports.
  function replaceDef(project, def, o = {}) {
    globalThis.WaffleLibraryStore?.syncActiveFootprint?.(def);
    const check = validateDef(def, {footprintWarnings: false});
    if (!check.ok) throw Error(check.errors[0]);
    const k = project.library.findIndex(d => d.id === def.id);
    const oldDef = k >= 0 ? project.library[k] : null;
    if (k >= 0) project.library[k] = def; else project.library.push(def);
    const hoisted = globalThis.WaffleLibraryStore?.hoist(project, def); // an embedded STEP model is stored once (project.blobs)
    o.touched?.push({library: oldDef ? [oldDef, def] : [def]});
    if (hoisted) o.touched?.push({fields: ["blobs"]});
    const report = oldDef ? updateParts(project, def, {oldDef, sources: o.sources, touched: o.touched}) : {parts: 0, rewired: 0, stubs: 0, retargeted: 0, dropped: 0, values: 0, disconnected: []};
    return {...report, added: !oldDef, warnings: check.warnings};
  }
  // Older copies of a def, linked by provenance only: the same library entry (libraryRef) or the
  // same imported source symbol (sourceName). Duplicates made with Duplicate are never included.
  function similar(project, def) {
    const ref = def.libraryRef, src = String(def.sourceName || "").trim().toLowerCase();
    const members = globalThis.WaffleComponentFamilies?.memberships(project);
    const packageName = d => d.footprint?.name || d.footprintName || "";
    return project.library.filter(d => {
      if (d.id === def.id || d.mirrorOf || members?.has(def.id) && members.has(d.id)) return false;
      if (ref || d.libraryRef) return !!(ref && d.libraryRef && d.libraryRef.id === ref.id && (ref.library || ref.name) === (d.libraryRef.library || d.libraryRef.name));
      return src && String(d.sourceName || "").trim().toLowerCase() === src && d.name === def.name && packageName(d) === packageName(def);
    });
  }

  // ------------------------------------------------------------------ search
  function facts(def) {
    const pins = def.symbol?.pins?.length || 0, pads = def.footprint?.pads?.filter(p => !p.thermalVia).length || 0;
    const params = isObj(def.parameters) ? def.parameters : {}, param = re => Object.entries(params).find(([k, v]) => re.test(k) && typeof v !== "object" && String(v).trim())?.[1] ?? "";
    // The package as the catalogue reads it (a Package / Case parameter, def.package) as well as the footprint name.
    const pkg = [param(/^(package|case|package \/ case)$/i), def.package, def.footprint?.name || def.footprintName].filter(Boolean).join(" ");
    const state = globalThis.WaffleLibraryStore?.lifecycleOf ? WaffleLibraryStore.lifecycleOf(def) : (typeof def.state === "string" ? def.state : "draft");
    const altFootprints = Array.isArray(def.footprints) ? def.footprints.map(f => f?.name).filter(Boolean) : [];
    return {pins, pads, prefix: def.prefix || "", pkg, altFootprints, value: def.value || param(/^value$/i) || "", category: def.category || "",
      params, height: def.footprint?.height || def.height || 0, state};
  }
  function search(library, query, o = {}) {
    // One matcher with Place › Component and the catalogue view once the catalogue is loaded;
    // the fallback below reads the same fields for the keys it knows.
    const C = globalThis.WaffleCatalogue;
    if (C?.matches) return library.filter(def => (!def.mirrorOf || o.mirrors) && C.matches(def, query));
    const terms = String(query || "").trim().split(/\s+/).filter(Boolean);
    return library.filter(def => {
      if (def.mirrorOf && !o.mirrors) return false;
      const f = facts(def);
      // Folded (WaffleParts.fold): "D-" finds "D−", "uF" finds "µF", "ohm" finds "Ω"; pin names count too.
      const hay = fold([def.name, def.category, f.pkg, ...(f.altFootprints || []), f.value, f.prefix, def.description, ...Object.entries(f.params).map(([k, v]) => k + " " + v),
        ...(def.symbol?.pins || []).map(p => p.name)].join(" ")), tight = hay.replace(/\s+/g, "");
      for (const raw of terms) {
        const t = fold(raw);
        let m;
        if ((m = /^(pins|pads|height)([<>]=?|=)(\d+(?:\.\d+)?)$/.exec(t))) {
          const v = f[m[1]], n = +m[3], op = m[2];
          if (!(op === ">" ? v > n : op === ">=" ? v >= n : op === "<" ? v < n : op === "<=" ? v <= n : v === n)) return false;
          continue;
        }
        if ((m = /^has:(symbol|footprint|model|3d)$/.exec(t))) {
          const ok = m[1] === "symbol" ? !!def.symbol : m[1] === "footprint" ? !!def.footprint : !!(def.model3d || def.footprint?.model3d || def.footprint?.bodies3d?.length);
          if (!ok) return false; continue;
        }
        if ((m = /^(state|lifecycle):(.+)$/.exec(t))) {
          const st = fold(f.state || "");
          if (st !== m[2] && !st.includes(m[2])) return false; continue;
        }
        if ((m = /^(prefix|pkg|package|footprint|fp|value|val|category|cat):(.+)$/.exec(t))) {
          const key = {pkg: "pkg", package: "pkg", footprint: "pkg", fp: "pkg", val: "value", cat: "category"}[m[1]] || m[1];
          const val = key === "pkg" ? [f.pkg, ...(f.altFootprints || [])].join(" ") : f[key];
          if (!fold(val).includes(m[2])) return false; continue;
        }
        if ((m = /^([^:]+):(.+)$/.exec(t)) && Object.keys(f.params).length) {
          const hit = Object.entries(f.params).some(([k, v]) => fold(k) === m[1] && fold(v).includes(m[2]));
          if (hit) continue;
        }
        if (!hay.includes(t) && !tight.includes(t)) return false;
      }
      return true;
    });
  }
  const fold = s => (globalThis.WaffleParts?.fold || (x => String(x ?? "").toLowerCase()))(s);

  // ------------------------------------------------------------------ gates
  // Quick-create for multi-gate parts: each gate gets its own body; pins with part 0
  // (shared, usually power) appear once and show on every gate.
  function symbolFromGates(rows, parts, opts) {
    const n = Math.max(1, parts | 0 || Math.max(1, ...rows.map(r => r.part || 1)));
    if (n <= 1) return symbolFromPins(rows, opts);
    const out = {pins: [], shapes: [], parts: n}, shared = new Set(rows.filter(r => r.part === 0).map(r => String(r.number)));
    for (let g = 1; g <= n; g++) {
      const sub = symbolFromPins(rows.filter(r => (r.part || 1) === g || r.part === 0), opts);
      for (const p of sub.pins) { if (shared.has(p.number)) { if (g === 1) out.pins.push({...p, part: 0}); } else out.pins.push({...p, part: g}); }
      out.shapes.push(...sub.shapes.map(s => ({...s, part: g})));
    }
    return out;
  }
  const gateLetter = u => u > 0 && u <= 26 ? String.fromCharCode(64 + u) : u > 26 ? "#" + u : "";

  // ------------------------------------------------------------------ MCP / extension entry points
  // createFootprint(project, {family, preset, density, dims, name, prefix, value, parameters, add_symbol,
  //   footprint (raw {pads, shapes, height}), replace_def_id}) -> {def, report, issues}
  function checkMcpLifecycle(a) {
    if (!a || !(a._mcp || a.actor === "mcp")) return;
    if (a.verified !== undefined) throw Error("MCP cannot set a component's verified record. Only a person in the UI can verify a component.");
    if (a.state != null && String(a.state).trim().toLowerCase() === "released") {
      throw Error("MCP cannot set a component's lifecycle state to released. Only a person in the UI can release a component.");
    }
  }
  function createFootprint(project, a = {}) {
    checkMcpLifecycle(a);
    let def;
    if (a.family) {
      if (!globalThis.WaffleFootprintWizard) throw Error("The footprint wizard is not loaded.");
      WaffleFootprintWizard.checkPreset(a.family, a.preset);
      def = WaffleFootprintWizard.generate({family: a.family, ...(a.preset ? {preset: a.preset} : {}), density: a.density || "B", ...(a.dims || {}), symbol: a.add_symbol !== false});
    } else if (isObj(a.footprint)) {
      const fp = JSON.parse(JSON.stringify(a.footprint));
      const finite = n => typeof n === "number" && Number.isFinite(n);
      const LAYER_HINTS = {
        "crtyd": "Mechanical 15", "f.crtyd": "Mechanical 15", "b.crtyd": "Mechanical 16", "courtyard": "Mechanical 15",
        "fab": "Mechanical 13", "f.fab": "Mechanical 13", "b.fab": "Mechanical 14",
        "f.silks": "Silk", "b.silks": "Bottom silk", "f.cu": "Top", "b.cu": "Bottom",
        "edge.cuts": "Keepout",
      };
      const PAD_SHAPES = new Set(["rect", "roundrect", "round", "oval", "circle", "obround", "ellipse", "octagon", "custom"]);
      const SHAPE_KINDS = new Set(["path", "circle", "text"]);
      if (fp.pads != null && !Array.isArray(fp.pads)) throw Error("footprint.pads must be an array of pad objects.");
      if (fp.shapes != null && !Array.isArray(fp.shapes)) throw Error("footprint.shapes must be an array of shape objects (kind: path, circle, or text).");
      for (let i = 0; i < (fp.pads || []).length; i++) {
        const p = fp.pads[i], at = "footprint.pads[" + i + "]";
        if (!isObj(p)) throw Error(at + " must be an object.");
        if ("hole" in p && !("drill" in p)) throw Error(at + ".hole: unknown pad field \"hole\" — use \"drill\" (mm) with layer \"Multi\" for a through-hole pad.");
        if (!finite(p.x) || !finite(p.y)) throw Error(at + ": numeric x and y coordinates (mm) are required.");
        if (!finite(p.w) || p.w <= 0 || !finite(p.h) || p.h <= 0) throw Error(at + ": positive numeric w and h dimensions (mm) are required.");
        if (p.shape != null && !PAD_SHAPES.has(p.shape)) {
          const hint = p.shape === "polygon" ? " (use \"custom\" with poly: [[x, y], ...])" : "";
          throw Error(at + ".shape: unsupported pad shape " + JSON.stringify(p.shape) + hint + " (allowed: " + [...PAD_SHAPES].join(", ") + ").");
        }
        if (p.shape === "custom" && (!Array.isArray(p.poly) || p.poly.length < 3 || p.poly.some(pt => !Array.isArray(pt) || pt.length !== 2 || !finite(pt[0]) || !finite(pt[1])))) {
          throw Error(at + ".poly: custom pad shape requires poly: [[x, y], ...] with at least 3 finite vertices in mm.");
        }
        if (p.drill != null && (!finite(p.drill) || p.drill < 0)) throw Error(at + ".drill must be a non-negative number in mm.");
        if (p.slotLength != null && (!finite(p.slotLength) || !(p.drill > 0) || p.slotLength < p.drill)) throw Error(at + ".slotLength must be >= drill > 0.");
        if (p.roundrectRadiusRatio != null && (!finite(p.roundrectRadiusRatio) || p.roundrectRadiusRatio < 0 || p.roundrectRadiusRatio > 0.5)) throw Error(at + ".roundrectRadiusRatio must be between 0 and 0.5.");
        if (p.layer != null && typeof p.layer === "string") {
          const hint = LAYER_HINTS[p.layer.toLowerCase()];
          if (hint) throw Error(at + ".layer: unsupported layer " + JSON.stringify(p.layer) + " (use " + JSON.stringify(hint) + " or \"Multi\" for through-hole pads).");
        }
      }
      for (let i = 0; i < (fp.shapes || []).length; i++) {
        const s = fp.shapes[i], at = "footprint.shapes[" + i + "]";
        if (!isObj(s)) throw Error(at + " must be an object.");
        if (!SHAPE_KINDS.has(s.kind)) {
          throw Error(at + ".kind: unsupported shape kind " + JSON.stringify(s.kind) + " (allowed: \"path\", \"circle\", \"text\"; represent lines/rects as kind \"path\" with points: [[x, y], ...]).");
        }
        if (s.kind === "path" && (!Array.isArray(s.points) || !s.points.length || s.points.some(pt => !Array.isArray(pt) || pt.length !== 2 || !finite(pt[0]) || !finite(pt[1])))) {
          throw Error(at + ".points: path shape requires a non-empty array of [x, y] coordinate pairs in mm.");
        }
        if (s.kind === "circle" && (!finite(s.x) || !finite(s.y) || !finite(s.r) || s.r <= 0)) {
          throw Error(at + ": circle shape requires numeric x, y and positive r in mm.");
        }
        if (s.kind === "text" && (!finite(s.x) || !finite(s.y) || typeof s.text !== "string")) {
          throw Error(at + ": text shape requires numeric x, y and string text.");
        }
        if (s.width != null && (!finite(s.width) || s.width < 0)) throw Error(at + ".width must be a non-negative number in mm.");
        if (s.layer != null && typeof s.layer === "string") {
          const hint = LAYER_HINTS[s.layer.toLowerCase()];
          if (hint) throw Error(at + ".layer: unsupported layer " + JSON.stringify(s.layer) + " (use " + JSON.stringify(hint) + "; canonical layers: Silk, Bottom silk, Top, Bottom, Mechanical 13, Mechanical 15, Keepout).");
        }
      }
      fp.pads = (fp.pads || []).map(p => ({drill: 0, angle: 0, shape: "roundrect", ...p, number: String(p.number ?? "")}));
      fp.shapes = fp.shapes || [];
      def = {id: A.id(), name: a.name || fp.name || "Footprint", prefix: a.prefix || "U", value: "", category: "Footprints", footprint: fp};
      if (!fp.name) fp.name = def.name;
      if (a.add_symbol) { const s = symbolForFootprint(fp, {prefix: def.prefix}); if (s) { def.symbol = s.symbol; if (s.schDrawing) def.schDrawing = s.schDrawing; } }
    } else throw Error("Pass a package family (with preset or dims) or a footprint.");
    if (a.name) def.name = String(a.name);
    if (a.footprint_name) def.footprint.name = String(a.footprint_name);
    if (a.prefix) def.prefix = String(a.prefix);
    if (a.value != null) def.value = String(a.value);
    if (isObj(a.parameters)) def.parameters = {...a.parameters};
    const isMcp = !!(a._mcp || a.actor === "mcp");
    if (a.replace_def_id) {
      const old = project.library.find(d => d.id === a.replace_def_id) || (() => { throw Error("The library has no definition " + a.replace_def_id + "."); })();
      def.id = old.id;
      if (old.symbol && !a.add_symbol) { def.symbol = old.symbol; if (old.schDrawing) def.schDrawing = old.schDrawing; else delete def.schDrawing; }
      if (!a.name) def.name = old.name;
      const keep = ["prefix", "value", "category", "parameters", "description", "model3d", "libraryRef", "footprints", "activeFootprint", "pinMap", "spiceModel", "ibisModel", "models", "partChoices", ...(isMcp ? [] : ["state", "verified", "releaseNote"])];
      for (const k of keep) if (a[k] == null && old[k] != null) def[k] = typeof old[k] === "object" ? JSON.parse(JSON.stringify(old[k])) : old[k];
      if (Array.isArray(def.footprints) && old.footprint?.name && !def.activeFootprint) def.activeFootprint = old.footprint.name;
      globalThis.WaffleLibraryStore?.syncActiveFootprint?.(def);
      if (isMcp) {
        delete def.verified;
        delete def.releaseNote;
        def.state = "draft";
      }
    } else {
      def.state = "draft";
    }
    if (a.state != null) {
      const S = globalThis.WaffleLibraryStore;
      if (S?.setLifecycle) S.setLifecycle(def, a.state, {mcp: isMcp});
      else def.state = String(a.state).trim().toLowerCase();
    }
    const report = replaceDef(project, def);
    return {def, report, issues: checkFootprint(def.footprint)};
  }
  // createSymbol(project, {name, prefix, value, pins: text | rows, gates, def_id, footprint_def_id, footprint_name, shapes, parameters}) -> {def, report}
  function createSymbol(project, a = {}) {
    checkMcpLifecycle(a);
    const rows = typeof a.pins === "string" ? pinsFromTable(a.pins) : (a.pins || []).map(r => {
      const side = String(r.side || "").toLowerCase();
      const hasX = r.x != null, hasY = r.y != null;
      if (hasX !== hasY || (hasX && (!Number.isFinite(r.x) || !Number.isFinite(r.y))))
        throw Error("Pin " + r.number + " requires both finite numeric x and y.");
      const orient = r.orientation != null ? normalizeOrientation(r.orientation) : null;
      if (r.orientation != null && !orient) throw Error("Pin " + r.number + " has unknown orientation " + r.orientation + ".");
      return {number: String(r.number), name: String(r.name ?? ""), electrical: electricalCode(r.type ?? r.electrical, r.name),
        ...(["left", "right", "top", "bottom"].includes(side) ? {side} : {}),
        ...(orient ? {orientation: orient} : {}),
        ...(hasX ? {x: r.x, y: r.y} : {}),
        ...(Number.isFinite(r.length) && r.length > 0 ? {length: r.length} : {}),
        ...(Number.isInteger(r.part) ? {part: r.part} : {}),
        ...(r.hidden ? {hidden: true} : {}),
        ...(r.hideName ? {hideName: true} : {}),
        ...(r.hideNumber ? {hideNumber: true} : {}),
        ...(r.inverted ? {inverted: true} : {}),
        ...(r.clock ? {clock: true} : {})};
    });
    if (!rows.length) throw Error("Give at least one pin.");
    const anyXY = rows.some(r => r.x != null), allXY = rows.every(r => r.x != null && r.y != null);
    if (anyXY && !allXY) throw Error("Give numeric x and y on every pin when using custom pin coordinates.");
    const parts = Math.max(1, (a.gates | 0) || rows.reduce((m, r) => Math.max(m, r.part || 0), 1));
    let model;
    if (allXY || Array.isArray(a.shapes)) {
      const shapes = (a.shapes || []).map(s => ({...s}));
      const pins = allXY ? rows : symbolFromGates(rows, parts).pins;
      model = {pins, shapes, parts};
    } else {
      model = symbolFromGates(rows, a.gates);
    }
    const built = buildSymbol(model);
    const isMcp = !!(a._mcp || a.actor === "mcp");
    const base = a.def_id ? project.library.find(d => d.id === a.def_id) || (() => { throw Error("The library has no definition " + a.def_id + "."); })() : null;
    const def = base ? JSON.parse(JSON.stringify(base)) : {id: A.id(), name: a.name || "Component", prefix: a.prefix || "U", value: a.value || "", category: "Project components", state: "draft"};
    if (base && isMcp) {
      delete def.verified;
      delete def.releaseNote;
      def.state = "draft";
    }
    if (a.name) def.name = String(a.name);
    if (a.prefix) def.prefix = String(a.prefix);
    if (a.value != null) def.value = String(a.value);
    if (isObj(a.parameters)) def.parameters = {...a.parameters};
    if (a.state != null) {
      const S = globalThis.WaffleLibraryStore;
      if (S?.setLifecycle) S.setLifecycle(def, a.state, {mcp: isMcp});
      else def.state = String(a.state).trim().toLowerCase();
    }
    def.symbol = built.symbol;
    if (built.schDrawing) def.schDrawing = built.schDrawing; else delete def.schDrawing;
    delete def.sourceSymbolShapes;
    if (a.footprint_def_id) {
      const f = project.library.find(d => d.id === a.footprint_def_id);
      if (!f?.footprint) throw Error("Definition " + a.footprint_def_id + " has no footprint.");
      def.footprint = JSON.parse(JSON.stringify(f.footprint));
    }
    if (a.footprint_name) def.footprintName = String(a.footprint_name);
    const report = replaceDef(project, def);
    return {def, report};
  }

  // ------------------------------------------------------------------ library files (.atrlib)
  // {format:"atrium-library", version:1, name, description, defs:[...]} — plain JSON, shareable
  // between projects. Values under keys that look like credentials are never written or read.
  const SECRET = /(api[_-]?key|token|secret|password|passwd|credential|auth(?!or(?:$|s$|name$|email$|edby$|ship$))|cookie|session)/i;
  const AUTHOR_FIELD = /^(?:author (?:email|name)|authored by)$/i;
  function scrub(v, removed = []) {
    if (Array.isArray(v)) return v.map(x => scrub(x, removed));
    if (!isObj(v)) return v;
    const o = {};
    for (const [k, x] of Object.entries(v)) { if (SECRET.test(k) && !AUTHOR_FIELD.test(k)) { removed.push(k); continue; } o[k] = scrub(x, removed); }
    return o;
  }
  const stable = v => Array.isArray(v) ? "[" + v.map(stable).join(",") + "]" : isObj(v) ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}" : JSON.stringify(v);
  // Content hash of a def, ignoring its id and library provenance (FNV-1a, 52-bit).
  // A library entry's readable revision (rev) is bookkeeping, not content.
  // A 3D model stored once in project.blobs counts as its STEP text, so the project copy and the
  // library entry (which keeps the text inline) still agree: pass the project for such defs.
  function defHash(def, project, portableModels = false) {
    const S = globalThis.WaffleLibraryStore;
    if (!portableModels && project && S?.hoisted(def)) def = S.inflate(project, def);
    const {id, libraryRef, mirrorOf, mirrorSig, rev, ...rest} = def || {};
    void id; void libraryRef; void mirrorOf; void mirrorSig; void rev;
    const content = scrub(rest);
    const s = stable(portableModels && S ? S.portableModels(project, content) : content);
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = Math.imul(h2 ^ c, 2246822519) >>> 0; }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }
  function kiCadCredit(kind, licenceText, ref) {
    const project = "https://gitlab.com/kicad/libraries/kicad-" + kind;
    return {credit: "KiCad library contributors", licence: "CC-BY-SA-4.0 WITH KiCad-libraries-exception",
      sourceUrl: project + "/-/tree/" + (ref || "master"),
      licenceUrl: ref ? project + "/-/blob/" + ref + "/LICENSE.md" : "https://www.kicad.org/libraries/license/",
      ...(licenceText ? {licenceText} : {})};
  }
  function portableSource(def, notices = {}) {
    const official = def.libraryRef?.library === "kicad-official"; // older registered download copies
    const src = def.source || (official ? {kind: def.symbol ? "kicad-symbol" : "kicad-footprint"} : undefined);
    function credited(part) {
      const kind = part?.kind === "kicad-symbol" ? "symbols" : part?.kind === "kicad-footprint" ? "footprints" : null;
      if (!kind || part.attribution) return part;
      const credit = notices[kind] || (official ? kiCadCredit(kind) : null);
      return credit ? {...part, attribution: {...credit, modified: true}} : part;
    }
    const primary = credited(src), footprint = credited(src?.footprint);
    return footprint && footprint !== src.footprint ? {...primary, footprint} : primary;
  }
  function portableDefinition(project, def, removed) {
    const S = globalThis.WaffleLibraryStore;
    const {libraryRef, mirrorSig, ...rest} = def;
    void libraryRef; void mirrorSig;
    if (def.source || def.libraryRef?.library === "kicad-official") rest.source = portableSource(def);
    const entry = scrub(rest, removed);
    return S ? S.portableModels(project, entry) : entry;
  }
  function libraryFile(lib, project) {
    const removed = [];
    const defs = (lib.defs || []).filter(d => !d.mirrorOf).map(d => {
      const entry = portableDefinition(project, d, removed);
      if (d.stub || globalThis.WaffleLibraryStore?.hoisted(entry)) throw Error("Load the library geometry and its referenced STEP data before exporting " + (d.name || d.id) + ".");
      return entry;
    });
    const out = {format: "atrium-library", version: 1, name: String(lib.name || "Library"), description: String(lib.description || ""), defs};
    if (typeof lib.id === "string" && lib.id) out.id = lib.id;
    // Deleted entries (WaffleLibraryStore.tombstone): a peer that still has one learns it was removed.
    const gone = tombstonesOf(lib).filter(t => !defs.some(d => d.id === t.id));
    if (gone.length) out.tombstones = gone;
    if (lib.componentFamilies !== undefined) {
      const families = globalThis.WaffleComponentFamilies.forLibrary(lib, defs);
      if (families.length) out.componentFamilies = scrub(families, removed);
    }
    return {text: JSON.stringify(out, null, 2) + "\n", removed: [...new Set(removed)]};
  }
  function readLibraryFile(text, fileName = "", onEntry) {
    let data;
    try { data = JSON.parse(String(text).replace(/^﻿/, "")); } catch { throw Error("This is not a Waffle library file (.atrlib JSON)."); }
    if (!isObj(data) || data.format !== "atrium-library" || data.version !== 1 || !Array.isArray(data.defs)) throw Error("This is not a Waffle library file (format atrium-library, version 1).");
    const warnings = [], defs = [], ids = new Set(), removed = [];
    for (const [index,raw] of data.defs.entries()) {
      const def = scrub(raw, removed);
      if (!isObj(def) || typeof def.id !== "string" || !def.id || ids.has(def.id)) { const reason = "Skipped an entry without a unique id."; warnings.push(reason); onEntry?.(index,raw,false,reason); continue; }
      const v = validateDef(def, {footprintWarnings: false});
      if (!v.ok) { warnings.push((def.name || def.id) + ": " + v.errors[0]); onEntry?.(index,raw,false,v.errors[0]); continue; }
      ids.add(def.id); defs.push(def); onEntry?.(index,def,true);
    }
    const families = data.componentFamilies === undefined ? [] :
      globalThis.WaffleComponentFamilies.forLibrary({componentFamilies: scrub(data.componentFamilies, removed)}, defs, warnings);
    if (removed.length) warnings.push("Ignored credential-like fields: " + [...new Set(removed)].join(", ") + ".");
    const tombstones = tombstonesOf(data);
    return {...(typeof data.id === "string" && data.id ? {id: data.id} : {}), ...(families.length ? {componentFamilies: families} : {}), ...(tombstones.length ? {tombstones} : {}),
      name: typeof data.name === "string" && data.name.trim() ? data.name.trim() : String(fileName).replace(/\.atrlib$/i, "") || "Library",
      description: typeof data.description === "string" ? data.description : "", defs, warnings};
  }
  const tombstonesOf = lib => (Array.isArray(lib?.tombstones) ? lib.tombstones : []).filter(t => isObj(t) && typeof t.id === "string" && t.id && Number.isInteger(t.rev))
    .map(t => ({id: t.id, rev: t.rev, deleted: true, ...(typeof t.date === "string" ? {date: t.date.slice(0, 40)} : {})}));
  // Human-readable differences between two defs (a = current, b = incoming).
  const LAND_FIELDS = ["w", "h", "shape", "drill", "angle", "plated", "layer", "maskExpansion", "pasteExpansion",
    "noPaste", "stackMode", "padStack", "holeShape", "slotLength", "slotAngle", "cornerRadius", "roundRectRatio"];
  function padValue(p, k) {
    if (k === "plated") return p.plated !== false;
    if (k === "drill" || k === "angle") return p[k] || 0;
    return p[k] ?? null;
  }
  function compareLands(a, b) {
    const added = [], removed = [], moved = [], resized = [], groups = new Map();
    const signature = p => stable([p.x, p.y, ...LAND_FIELDS.map(k => padValue(p, k))]);
    for (const [fp, side] of [[a, 0], [b, 1]]) for (const pad of fp?.pads || []) {
      const key = String(pad.number ?? "") + (pad.thermalVia ? "|via" : "|land");
      if (!groups.has(key)) groups.set(key, [[], []]);
      groups.get(key)[side].push(pad);
    }
    const compare = (before, pad) => {
      if (!before) { added.push(pad); return; }
      if (!pad) { removed.push(before); return; }
      const by = Math.hypot(before.x - pad.x, before.y - pad.y);
      if (by > .01) moved.push({before, pad, by: Math.round(by * 1000) / 1000});
      const fields = LAND_FIELDS.filter(k => {
        const left = padValue(before, k), right = padValue(pad, k);
        return left !== right && (typeof left !== "object" || stable(left) !== stable(right));
      });
      if (fields.length) resized.push({before, pad, fields});
    };
    const order = (p, q) => p.x - q.x || p.y - q.y || signature(p).localeCompare(signature(q));
    for (const [old, next] of groups.values()) {
      if (old.length <= 1 && next.length <= 1) { compare(old[0], next[0]); continue; }
      const exact = new Map(), changed = [];
      for (const p of old) {
        const key = signature(p);
        if (!exact.has(key)) exact.set(key, []);
        exact.get(key).push(p);
      }
      // Equivalent lands can occur in a different record order or on coincident layers.
      for (const p of next) if (!exact.get(signature(p))?.pop()) changed.push(p);
      const remaining = [...exact.values()].flat().sort(order); changed.sort(order);
      for (let i = 0; i < Math.max(remaining.length, changed.length); i++) compare(remaining[i], changed[i]);
    }
    return {added, removed, moved, resized};
  }
  function landChanges(change) {
    const {before, pad, fields} = change, text = [];
    if (fields.includes("w") || fields.includes("h")) text.push("size " + before.w + "×" + before.h + " → " + pad.w + "×" + pad.h);
    for (const k of fields) if (k !== "w" && k !== "h") {
      const label = k.replace(/[A-Z]/g, s => " " + s.toLowerCase());
      const pretty = v => v == null ? "default" : typeof v === "object" ? stable(v) : String(v);
      text.push(label + " " + pretty(padValue(before, k)) + " → " + pretty(padValue(pad, k)));
    }
    return text;
  }
  function modelChange(a, b) {
    const sig = d => {
      const fp = d?.footprint, m = d?.model3d || fp?.model3d;
      if (!m && !fp?.bodies3d?.length && !fp?.bodyModels?.length) return null;
      const digest = text => text && (globalThis.WaffleLibraryStore?.sha256(text) || text);
      const model = m && {...m, stepText: undefined, sha256: m.sha256 || digest(m.stepText)};
      const assets = (fp?.bodyModels || []).map(p => [p.id, p.file, p.assetId, digest(p.zlib), digest(p.stepText)]).sort();
      return stable([model || null, fp?.bodies3d || [], assets]);
    };
    const before = sig(a), after = sig(b);
    return before === after ? null : !before ? "added" : !after ? "removed" : "changed";
  }
  function sourceChanges(a, b) {
    const value = (def, side) => {
      const source = def?.source;
      return side === "Symbol" ? (def?.symbol && source?.kind !== "kicad-footprint" ? source : null) :
        source?.footprint || (!def?.symbol ? source : null);
    };
    const changes = [];
    for (const side of ["Symbol", "Footprint"]) {
      const left = value(a, side), right = value(b, side);
      for (const [label, old, next] of [["source file", left?.file, right?.file], ["source entry", left?.entry, right?.entry],
        ["credit", left?.attribution?.credit, right?.attribution?.credit], ["licence", left?.attribution?.licence, right?.attribution?.licence],
        ["source URL", left?.attribution?.sourceUrl, right?.attribution?.sourceUrl]]) {
        if ((old || "") !== (next || "")) changes.push({key: side + " " + label, before: old || "", after: next || ""});
      }
    }
    return changes;
  }
  function diffDefs(a, b) {
    const out = [], fmt = v => v == null || v === "" ? "—" : typeof v === "object" ? JSON.stringify(v) : String(v);
    for (const k of ["name", "prefix", "value", "category", "description", "state"]) if ((a?.[k] ?? "") !== (b?.[k] ?? "")) out.push(k + ": " + fmt(a?.[k]) + " → " + fmt(b?.[k]));
    const pa = a?.parameters || {}, pb = b?.parameters || {};
    for (const k of new Set([...Object.keys(pa), ...Object.keys(pb)])) if (pa[k] !== pb[k]) out.push("parameter " + k + ": " + fmt(pa[k]) + " → " + fmt(pb[k]));
    const sa = a?.symbol, sb = b?.symbol;
    if (!!sa !== !!sb) out.push(sb ? "symbol added" : "symbol removed");
    else if (sa) {
      const ma = new Map((sa.pins || []).map(p => [String(p.number) + "|" + (p.part || 0) + "|" + (p.alt == null ? "" : p.alt ? "a" : "n"), p])), mb = new Map((sb.pins || []).map(p => [String(p.number) + "|" + (p.part || 0) + "|" + (p.alt == null ? "" : p.alt ? "a" : "n"), p]));
      for (const [k, p] of mb) {
        const q = ma.get(k), label = "pin " + p.number + (p.part ? " (gate " + gateLetter(p.part) + ")" : "");
        if (!q) { out.push(label + " added (" + (p.name || "") + ")"); continue; }
        if ((q.name || "") !== (p.name || "")) out.push(label + " name " + fmt(q.name) + " → " + fmt(p.name));
        if ((q.electrical ?? 4) !== (p.electrical ?? 4)) out.push(label + " type " + ELECTRICAL[q.electrical ?? 4] + " → " + ELECTRICAL[p.electrical ?? 4]);
        if (!A.same([q.x, q.y], [p.x, p.y])) out.push(label + " moved " + q.x + "," + q.y + " → " + p.x + "," + p.y);
        if (!!q.hidden !== !!p.hidden) out.push(label + (p.hidden ? " hidden" : " shown"));
      }
      for (const [k, q] of ma) if (!mb.has(k)) out.push("pin " + q.number + " removed");
      if ((sa.parts || 1) !== (sb.parts || 1)) out.push("gates " + (sa.parts || 1) + " → " + (sb.parts || 1));
      const art = s => stable((s.shapes || []).filter(x => !x.pinArt && x.style !== "pin"));
      if (art(sa) !== art(sb)) out.push("symbol drawing changed (" + (sa.shapes || []).length + " → " + (sb.shapes || []).length + " shapes)");
    }
    const fa = a?.footprint, fb = b?.footprint;
    if (!!fa !== !!fb) out.push(fb ? "footprint added" : "footprint removed");
    else if (fa) {
      if ((fa.name || "") !== (fb.name || "")) out.push("footprint " + fmt(fa.name) + " → " + fmt(fb.name));
      const changes = compareLands(fa, fb), label = p => "pad " + (p.number || "(unnumbered)");
      for (const p of changes.added) out.push(label(p) + " added");
      for (const p of changes.removed) out.push(label(p) + " removed");
      for (const {before, pad} of changes.moved) out.push(label(pad) + " moved " + before.x + "," + before.y + " → " + pad.x + "," + pad.y);
      for (const changed of changes.resized) for (const field of landChanges(changed)) out.push(label(changed.pad) + " " + field);
      if (stable(fa.shapes || []) !== stable(fb.shapes || [])) out.push("footprint graphics changed (" + (fa.shapes || []).length + " → " + (fb.shapes || []).length + " shapes)");
      if ((fa.height ?? null) !== (fb.height ?? null)) out.push("height " + fmt(fa.height) + " → " + fmt(fb.height));
    }
    const m3 = modelChange(a, b);
    if (m3) out.push("3D model " + m3);
    if (stable(a?.pinMap || null) !== stable(b?.pinMap || null)) out.push("pin map changed");
    for (const f of sourceChanges(a, b)) out.push(f.key + " " + fmt(f.before) + " → " + fmt(f.after));
    return out;
  }
  // A copy of a library def for a project, remembering where it came from.
  // The provenance a project copy keeps: the library and entry, the entry's content fingerprint and
  // readable revision, and per-side fingerprints so a review can say "footprint changed, symbol not".
  const sourcePositions = new WeakMap();
  function sourceEntry(lib, ref) {
    if (!Array.isArray(lib?.defs)) return null;
    if (lib.kind === "folder" && globalThis.WaffleLibrarySources) return WaffleLibrarySources.findEntry(lib, ref.id, ref.hash);
    let index = sourcePositions.get(lib.defs);
    if (!index || index.size !== lib.defs.length || index.has(ref.id) && lib.defs[index.get(ref.id)]?.id !== ref.id) {
      index = new Map(lib.defs.map((d, i) => [d.id, i])); sourcePositions.set(lib.defs, index);
    }
    return lib.defs[index.get(ref.id)];
  }
  function libraryRefFor(lib, src) {
    const S = globalThis.WaffleLibraryStore, ref = {library: lib.id || lib.name, name: lib.name, id: src.id, hash: defHash(src), rev: Number.isInteger(src.rev) && src.rev > 0 ? src.rev : 1};
    if (lib.kind === "folder") {
      const revision = globalThis.WaffleLibrarySources?.revision(lib, src);
      if (revision) ref.folderRevision = revision;
    }
    if (lib.kind === "group" && lib.revisionKeys?.has(src.id)) ref.groupRevision = lib.revisionKeys.get(src.id);
    if (S) for (const side of ["symbol", "footprint"]) if (src[side]) ref[side] = {hash: S.sideHash(src, side)};
    return ref;
  }
  function fromLibrary(lib, libDef, project) {
    const def = JSON.parse(JSON.stringify(libDef));
    def.libraryRef = libraryRefFor(lib, libDef);
    def.id = A.id(); delete def.rev;
    void project;
    return def;
  }
  // Old files could use the library name as their id. Two modern sources may
  // share a display name and an entry id while containing different components.
  function legacyName(lib, ref) {
    return (!ref.library || ref.library === ref.name) && ref.name === lib.name;
  }
  function sameLibrary(lib, ref) {
    if (!lib || !ref) return false;
    // A project copy linked to a signed head may only resolve against the installed group.
    if (ref.groupRevision) return lib.kind === "group" && lib.id === ref.library;
    if (lib.id && lib.id === ref.library) return true;
    if (!legacyName(lib, ref) || !ref.hash) return false;
    const entry = sourceEntry(lib, ref);
    return !!entry && (entry.stub?.hash || (!entry.stub && defHash(entry))) === ref.hash;
  }
  const linksEntry = (lib, ref, id) => sameLibrary(lib, ref) && (ref.id === id || sourceEntry(lib, ref)?.id === id);
  function addFromLibrary(lib, libDef, project) {
    const existing = project.library.find(d => linksEntry(lib, d.libraryRef, libDef.id));
    if (existing) return existing;
    const def = fromLibrary(lib, libDef, project);
    const F = globalThis.WaffleComponentFamilies;
    const groups = lib.componentFamilies === undefined ? null : F.copiedFamilies(lib, libDef.id, project, def.id, true);
    project.library.push(def);
    globalThis.WaffleLibraryStore?.hoist(project, def);
    if (groups) F.store(project, groups);
    return def;
  }
  // The library def a project def came from, and whether either side changed since.
  function libraryStatus(def, libs, project) {
    const ref = def?.libraryRef;
    if (!ref) return null;
    let lib = libs.find(l => l.id && l.id === ref.library && (!ref.groupRevision || l.kind === "group"));
    if (!lib && !ref.groupRevision) {
      const named = libs.filter(l => legacyName(l, ref));
      // A sole legacy source can report legitimate upstream edits. With
      // multiple candidates only an unambiguous content fingerprint identifies it.
      const candidates = named.length > 1 ? named.filter(l => sameLibrary(l, ref)) : named;
      if (candidates.length === 1) lib = candidates[0];
    }
    const src = sourceEntry(lib, ref);
    if (!src) return lib?.unopened || lib?.scan ? {lib, pending: true, state: "pending"} : {lib, src: null, missing: true};
    const folder = lib.kind === "folder" && globalThis.WaffleLibrarySources;
    const folderRevision = folder && folder.revision(lib, src);
    let libHash;
    if (src.stub) {
      if (src.stub.hash) libHash = src.stub.hash;
      else if (ref.folderRevision && folderRevision) libHash = ref.folderRevision === folderRevision ? ref.hash : null;
      else if (folder && folder.matchesProvenance(lib, def, src)) libHash = ref.hash;
      else return {lib, src, pending: true, state: "pending"};
    } else {
      // Import dates are observations. Preserve them in the project and signed events while
      // comparing old references against the date under which that project copy was linked.
      const date = def.source?.date;
      const imported = folder && date && src.source && /^(altium-|kicad-)/.test(src.source.kind);
      libHash = ref.folderRevision && folderRevision === ref.folderRevision ? ref.hash :
        defHash(imported ? {...src, source: {...src.source, date}} : src);
    }
    const ownHash = defHash(def, project);
    // A linked native copy can still name the embedded STEP by its original full path.
    const portableHash = ownHash !== ref.hash && ownHash !== libHash && (def.model3d || def.footprint?.model3d)
      ? defHash(def, project, true) : ownHash;
    const newHead = !!ref.groupRevision && lib.kind === "group" && lib.revisionKeys?.get(ref.id) !== ref.groupRevision;
    const libraryChanged = newHead || libHash !== ref.hash, projectChanged = ownHash !== ref.hash && portableHash !== ref.hash,
      same = !newHead && (libHash === ownHash || libHash === portableHash);
    // current | update (the library moved ahead) | edited (here) | diverged (both changed)
    const state = same ? "current" : libraryChanged && projectChanged ? "diverged" : libraryChanged ? "update" : "edited";
    return {lib, src, libraryChanged, projectChanged, same, state, fromRev: Number.isInteger(ref.rev) ? ref.rev : 1, toRev: Number.isInteger(src.rev) ? src.rev : 1};
  }
  // Apply a library def to the project def (keeping its id) and re-sync its parts.
  function checkUpdate(project, def, src, refs) {
    if (!src || src.stub) throw Error("Read the source component before updating the project.");
    const v = validateDef(src, {footprintWarnings: false});
    if (!v.ok) throw Error(v.errors[0]);
    if ((!def.symbol || src.symbol) && (!def.footprint || src.footprint)) return;
    for (const u of usage(project, def.id)) {
      if (refs && !refs.includes(u.item.ref)) continue;
      const kind = u.variant ? "pcb" : u.doc.kind;
      if (kind === "pcb" && def.footprint && !src.footprint) throw Error("This update would remove the footprint used by " + u.item.ref + ". Choose a component with a footprint.");
      if (kind === "schematic" && def.symbol && !src.symbol) throw Error("This update would remove the symbol used by " + u.item.ref + ". Choose a component with a symbol.");
    }
  }
  function updateFromLibrary(project, def, lib, src, o = {}) {
    checkUpdate(project, def, src);
    const next = JSON.parse(JSON.stringify(src));
    next.id = def.id; delete next.rev;
    next.libraryRef = libraryRefFor(lib, src);
    return replaceDef(project, next, {touched: o.touched});
  }
  // Store a project def in a library (by its library id, else a new id). Returns the library entry.
  function saveToLibrary(lib, def, project, portable = def) {
    const ref = sameLibrary(lib, def.libraryRef) ? def.libraryRef.id : null;
    const entry = portableDefinition(project, portable);
    entry.id = ref || def.id;
    const F = globalThis.WaffleComponentFamilies;
    const groups = project && (project.componentFamilies !== undefined || lib.componentFamilies !== undefined)
      ? F.copiedFamilies(project, def.id, lib, entry.id, false) : null;
    const k = lib.defs.findIndex(d => d.id === entry.id);
    // The readable revision goes up by one each time the stored content changes.
    const was = k >= 0 ? lib.defs[k] : null, wasRev = Number.isInteger(was?.rev) && was.rev > 0 ? was.rev : 1;
    entry.rev = !was ? 1 : defHash(was) === defHash(entry) ? wasRev : wasRev + 1;
    if (k >= 0) lib.defs[k] = entry; else lib.defs.push(entry);
    if (Array.isArray(lib.tombstones)) lib.tombstones = lib.tombstones.filter(t => t?.id !== entry.id);
    if (groups) F.store(lib, groups);
    def.libraryRef = libraryRefFor(lib, entry);
    return entry;
  }
  // Library sources (Settings → Library sources): kept per browser. Each holds the file
  // name or host path and a cached copy of its defs, since a page cannot re-read a path.
  const SOURCES = "atrium.libraries.v1";
  let sourceText, sourceList = [];
  const parseSources = raw => { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter(l => isObj(l) && Array.isArray(l.defs)) : []; };
  const originals = new WeakMap();
  const sourceStore = {
    sources() {
      try {
        const raw = globalThis.localStorage?.getItem(SOURCES) || "[]";
        if (raw !== sourceText) { sourceList = parseSources(raw); sourceText = raw; }
        return sourceList;
      } catch { return []; }
    },
    list() {
      try {
        const raw = globalThis.localStorage?.getItem(SOURCES) || "[]", list = parseSources(raw);
        originals.set(list, raw); return list;
      } catch { return []; }
    },
    save(list) { try { if (!globalThis.localStorage) return false;
      if (originals.has(list) && originals.get(list) !== (globalThis.localStorage.getItem(SOURCES) || "[]")) return false;
      globalThis.localStorage.setItem(SOURCES, JSON.stringify(list.map(l => ({id: l.id, name: l.name, path: l.path || "", description: l.description || "", defs: l.defs, componentFamilies: l.componentFamilies, tombstones: l.tombstones, added: l.added, modified: !!l.modified}))));
      globalThis.dispatchEvent?.(new Event("waffle-library-sources"));
      return true; } catch { return false; } }
  };

  // Browser windows share the source registry. Serialize its explicit user writes, and
  // compare the selected source against the exact snapshot the dialog showed.
  const writeSources = fn => globalThis.navigator?.locks?.request ?
    navigator.locks.request("waffle-library-file-sources", () => fn(sourceStore.list())) : Promise.resolve().then(() => fn(sourceStore.list()));
  const sameSource = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
  function storeSources(list) {
    if (!sourceStore.save(list)) throw Error("The library could not be saved. Its sources changed or browser storage is unavailable.");
  }
  const changedSource = () => Error("This library changed in another window. Review its current contents before saving.");
  // ------------------------------------------------------------------ UI kit
  const mono = 'ui-monospace, "SFMono-Regular", Menlo, monospace';
  const ui = {
    mono,
    el(tag, text, cls) { return WaffleNavCommon.el(tag, text, cls); },
    button(text, fn, cls, variant = "") {
      const b = ui.el("button", text, cls);
      b.type = "button"; if (fn) b.onclick = fn;
      // Filter and gate toggles are library chips, not buttons (docs/ui-library.md › Chips).
      if (b.classList.contains("lib-chip")) { b.classList.add("ui-chip"); return b; }
      const size = b.classList.contains("lib-mini") ? "sm" : undefined;
      if (globalThis.WaffleUI) return WaffleUI.button(b, variant, size);
      b.classList.add("ui-button");
      if (size) b.dataset.size = size;
      if (variant) b.dataset.variant = variant;
      return b;
    },
    shortcut(control, text, key, suffix) { WaffleNavCommon.shortcutTitle(control, text, key, suffix); return control; },
    editorTool(text, key, fn) {
      const b = ui.button(text, fn, "fe-tool", "quiet");
      b.setAttribute("aria-label", text);
      b.append(WaffleShortcut.render(key, {variant:"inline"}));
      return ui.shortcut(b, text, key);
    },
    editorKeys(rotate) {
      const group = ui.el("span", null, "fe-keys");
      for (const [text, key] of [["Save", "Mod+S"], ["Undo", "Mod+Z"], [rotate, "Space"], ["Fit", "F"], ["Cancel tool", "Escape"]]) {
        const pair = ui.el("span", text + " ");
        pair.append(WaffleShortcut.render(key));
        group.append(pair);
      }
      return group;
    },
    activationKey(e) {
      return (e.key === "Enter" || e.key === " ") && !e.altKey && !e.ctrlKey && !e.metaKey &&
        e.target.matches?.("button, summary, a[href]");
    },
    pickFiles({accept, multiple = true, directory = false} = {}) {
      return new Promise(resolve => {
        const input = document.createElement("input");
        input.type = "file"; input.multiple = !!multiple; input.hidden = true;
        if (accept) input.accept = accept;
        if (directory) { input.webkitdirectory = true; input.setAttribute("webkitdirectory", ""); }
        const finish = files => { input.remove(); resolve(files); };
        input.onchange = () => finish([...(input.files || [])]);
        input.addEventListener("cancel", () => finish(null));
        document.body.append(input); input.click();
      });
    },
    label(text, control, cls = "lib-field") { const l = ui.el("label", null, cls); l.append(ui.el("span", text), control); if (!control.getAttribute("aria-label")) control.setAttribute("aria-label", text); return l; },
    rejectField(input, rejected) {
      if (rejected) input.dataset.editRejected = "ink";
      else delete input.dataset.editRejected;
    },
    propertyFields(grid) {
      return (parent, label, value, write, o = {}) => {
        let input;
        if (o.values) { input = ui.el("select", null, "ui-field"); for (const v of o.values) { const [val, text] = Array.isArray(v) ? v : [v, v]; input.add(new Option(text, val)); } input.value = value ?? ""; input.onchange = () => write(input.value); }
        else if (o.check) { input = ui.el("input", null, "ui-checkbox"); input.type = "checkbox"; input.checked = !!value; input.onchange = () => write(input.checked); }
        else {
          input = ui.el("input", null, "ui-field"); input.value = value ?? ""; input.spellcheck = false;
          if (o.placeholder) input.placeholder = o.placeholder;
          if (o.number && grid) {input.inputMode="decimal";globalThis.WaffleLazy?.numericField?.(input,
            {unit:o.unit ?? "mm",integer:!!o.integer,nanometres:o.unit==null,min:o.min,optional:o.optional});}
          input.onchange = () => {
            if (!o.number) { write(input.value); return; }
            if (grid && o.optional && input.value.trim() === "") { write(undefined); return; }
            const v = grid && o.unit != null ? Number(input.value) : A.units.parse(input.value, "mm");
            const rejected = !Number.isFinite(v) || (o.min != null && v < o.min);
            ui.rejectField(input, rejected);
            if (!rejected) write(r6(v));
          };
          if (grid) input.onkeydown = e => { if (o.number && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); const v = Number(input.value) || 0, st = grid() * (e.shiftKey ? 10 : 1); input.value = r6(v + (e.key === "ArrowUp" ? st : -st)); input.onchange(); } };
        }
        const row = ui.label(label, input, "ui-prop-row fe-field");
        if (o.title) row.title = o.title;
        if (grid && o.unit) {
          input.classList.add("ui-field-number");
          const measurement = ui.el("span", null, "ui-field-measure");
          input.replaceWith(measurement);
          measurement.append(input, ui.el("span", o.unit, "ui-field-unit"));
        }
        parent.append(row);
        return input;
      };
    },
    editorSection(parent, title) {
      const section = ui.el("section", null, "ui-section fe-section");
      const head = ui.el("div", null, "ui-section-head");
      head.dataset.quiet = "";
      head.append(ui.el("h3", title, "ui-section-title"));
      section.append(head);
      parent.append(section);
      return section;
    },
    // Host an editor in a shared WaffleDocViews editor tab (Design B) or fall back to ui.dialog.
    // The tab holds a non-modal <dialog open>, as the Rules editor's tab does (rules-editor.js), so code that looks
    // for the open library dialog (the canvas input, the palette, the camera) finds it.
    editorSurface(title, cls = "", {tabId, icon = "book", hostTab = false} = {}) {
      if (!hostTab || !globalThis.WaffleDocViews) return ui.dialog(title, cls);
      const wrap = ui.el("dialog", null, "ui-panel lib-editor-surface " + cls);
      wrap.setAttribute("aria-label", title);
      const head = ui.el("header", null, "lib-dialog-head");
      const h2 = ui.el("h2", title);
      head.append(h2);
      wrap.append(head);
      wrap.heading = head;
      wrap._tabId = tabId || ("lib-editor-" + A.id());
      wrap._tabIcon = icon;
      wrap._isTab = true;
      return wrap;
    },
    // An editor tab asked for (asTab) that is already open: shown, and its editor returned, so open() builds no
    // second editor. A modal open (the dock, the wizard's "Open in Footprint Editor" with a new draft) still builds.
    showOpenTab(tabId, asTab) {
      const V = globalThis.WaffleDocViews;
      if (!asTab || !V?.isOpen(tabId)) return null;
      V.show(tabId);
      return document.getElementById("doc-view-" + tabId)?.querySelector(":scope > dialog")?.editor || {};
    },
    showSurface(surface) {
      if (!surface._isTab) return; // the modal fallback (ui.dialog) is open already
      const V = globalThis.WaffleDocViews, id = surface._tabId;
      // The editors ask showOpenTab first; an editor built anyway releases its canvas input (on "close").
      if (V.isOpen(id)) { surface.dispatchEvent(new Event("close")); V.show(id); return; }
      const title = surface.heading?.querySelector("h2")?.textContent || surface.getAttribute("aria-label") || "Editor";
      // createHistory registers the editor for a project switch or restart, with its live name.
      // Registering the same draft here would hide that name behind the tab's opening title.
      surface.addEventListener("close", () => { if (surface.isConnected) V.close(id); surface.remove(); }, {once: true});
      V.open(id, {
        title,
        icon: surface._tabIcon,
        mount: box => { box.replaceChildren(surface); },
        // The tab's ×, middle click and Delete ask the editor, which closes itself unless unsaved changes are kept.
        canClose: () => { if (!Object.hasOwn(surface, "requestClose")) return true; surface.requestClose(); return false; },
        onClose: () => { if (surface.open) surface.close(); }
      });
      if (!surface.open) surface.show();
    },
    // The editors' modal frame when no document view can host their tab (editorSurface): the builder's workspace dialog,
    // opened at once, its × and Escape asking the editor (d.requestClose) when it has unsaved work to protect. The editor
    // mounts its own split body and footer beside the head (as in its tab), so the builder's empty body region stays hidden.
    dialog(title, cls = "") {
      const d = WaffleShell.dialog({title, className: cls, size: "workspace", actions: [], close: true});
      const ask = event => { if (!Object.hasOwn(d, "requestClose")) return; event.preventDefault(); event.stopImmediatePropagation(); d.requestClose(); };
      const closer = d.querySelector(":scope > .ui-split-head .ui-close");
      ui.shortcut(closer, "Close", "Escape", " with no active tool or selection");
      d.addEventListener("click", event => { if (event.target.closest?.(".ui-close") === closer) ask(event); }, true);
      d.addEventListener("cancel", ask);
      d.querySelector(":scope > .ui-dialog-body").hidden = true;
      d.heading = d.querySelector(":scope > .ui-split-head");
      return d;
    },
    // Each library editor has its own coordinates, draft and undo history.
    paletteSurface(dialog, kind, canvas, stage, actions) {
      let pointer = null;
      const toWorld = (x, y) => {
        const box = canvas.getBoundingClientRect();
        return stage.toLocal([x - box.left, y - box.top]);
      };
      for (const type of ["pointermove", "pointerdown"]) canvas.addEventListener(type, event => {
        pointer = toWorld(event.clientX, event.clientY);
      }, {passive: true});
      const surface = {
        kind, canvas, dialog, toWorld, units: "mm",
        point: () => pointer?.slice() || stage.toLocal([canvas.clientWidth / 2, canvas.clientHeight / 2]),
        centerOn(at) {
          const screen = stage.toScreen(at);
          stage.pan(canvas.clientWidth / 2 - screen[0], canvas.clientHeight / 2 - screen[1]);
          canvas.focus();
        },
        commands: () => [
          ...(actions.commands?.() || []),
          {key: "cmd:" + kind + ":fit", kind: "command", label: "Fit all objects", detail: "View", run: () => {stage.fit(); canvas.focus();}}
        ],
        objects: () => (actions.pins?.() || []).map((p, i) => ({
          key: kind + ":pin:" + i, kind: "pin", label: (kind === "symbol" ? "Pin " : "Pad ") + p.number + (p.name && p.name !== p.number ? " · " + p.name : ""),
          detail: kind === "symbol" ? "Symbol Editor" : kind === "ipc" ? "Footprint Wizard" : "Footprint Editor",
          run: () => {actions.select?.(i); surface.centerOn([p.x, p.y]);}
        })),
        ...Object.fromEntries(Object.entries(actions).filter(([name]) => !["commands", "pins", "select"].includes(name)))
      };
      dialog.addEventListener("keydown", e => {
        if (e.isComposing || e.repeat || e.defaultPrevented) return;
        const field = e.target.isContentEditable || e.target.closest?.("input, textarea, select, [role=textbox]");
        const slash = !field && e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey;
        if (!slash && e.key !== "F1" && !(e.key.toLowerCase() === "p" && e.shiftKey && (e.metaKey || e.ctrlKey))) {
          if (!field) globalThis.WaffleExtensionPalette?.surfaceShortcut(e, surface);
          return;
        }
        e.preventDefault(); e.stopPropagation();
        globalThis.WaffleNavCommon.openPaletteAction(slash ? "insert-palette" : "command-palette", null, {target:e.target});
      }, true);
      const launcher = document.querySelector("#editor-panes > .palette-insert-launch").cloneNode(true);
      launcher.removeAttribute("title");
      canvas.after(launcher); // on the canvas's corner (nav.css), clear of the editor's footer
      dialog.paletteSurface = surface;
      return surface;
    },
    // A zoomable canvas showing one def exactly as the board or sheet draws a placed part.
    stage(canvas, o) {
      const view = WaffleCanvas.create(canvas), sch = o.kind === "schematic";
      const O = sch ? [190.5, 190.5] : [0, 0];
      const doc = {id: "library-stage", kind: o.kind, name: "Library", grid: o.grid || (sch ? 2.54 : .05), items: [], notes: [],
        outline: sch ? [] : [[-80, -80], [80, -80], [80, 80], [-80, 80]]};
      if (sch) doc.schDrawing = {width: 406.4, height: 406.4, grid: 2.54, frame: [], border: false};
      const part = {id: "library-stage-part", kind: "part", def: "library-stage-def", ref: "", value: "", x: O[0], y: O[1], angle: 0, pinNets: {}, showRef: false, showValue: false};
      doc.items.push(part);
      let defs = new Map(), observer = null, queued = 0, painted = null;
      const bounds = () => {
        if (!canvas.isConnected) return null;
        const r = canvas.getBoundingClientRect();
        return r.width && r.height ? r : null;
      };
      function paint(r) {
        view.render(doc, defs, {grid: o.grid !== false, layer: o.layer?.() || "Top", hidden: o.hidden?.() || new Set(), origin: !sch, ...(o.options?.() || {})}, r);
        painted = r;
        if (o.overlay) {
          const c = canvas.getContext("2d"), dpr = canvas.width / r.width || 1;
          c.save(); c.setTransform(dpr, 0, 0, dpr, 0, 0); o.overlay(c, s); c.restore();
        }
      }
      const owner = canvas.closest("dialog");
      function dispose() {
        observer?.disconnect();
        observer = null;
        if (queued) (globalThis.cancelAnimationFrame || clearTimeout)(queued);
        globalThis.WaffleCamera?.stopWheel?.(view);
        view.dispose();
      }
      owner?.addEventListener("close", dispose, {once: true});
      const s = {
        doc, part, view, O,
        toScreen: p => view.worldToScreen([p[0] + O[0], p[1] + O[1]]),
        toLocal: p => { const w = view.screenToWorld(p); return [w[0] - O[0], w[1] - O[1]]; },
        scale: () => view.scale(),
        defs: () => defs,
        sync() {
          const def = o.def() || {name: "", symbol: {pins: [], shapes: []}, footprint: {pads: [], shapes: []}};
          // Editors change the def's footprint and symbol in place, and the board renderer keys its
          // paint boxes and level-of-detail caches on their identity: a fresh shallow copy per frame
          // makes every edit (a quick-add courtyard, a moved pad) repaint instead of reusing them.
          defs = new Map([[part.def, {...def, id: part.def,
            ...(def.footprint ? {footprint: {...def.footprint}} : {}), ...(def.symbol ? {symbol: {...def.symbol}} : {})}]]);
          if (o.item) Object.assign(part, o.item());
          view.invalidate(doc);
        },
        render(r = bounds()) {
          if (!r) return;
          s.sync();
          paint(r);
        },
        schedule() { if (!queued) queued = (globalThis.requestAnimationFrame ? requestAnimationFrame : setTimeout)(() => { queued = 0; s.render(); }); },
        fit(r = bounds()) {
          if (!r) return;
          globalThis.WaffleCamera?.stopWheel?.(view);
          s.sync();
          const outline = doc.outline;
          doc.outline = [];
          try { view.fit(doc, defs, undefined, r); }
          finally { doc.outline = outline; }
          paint(r);
        },
        zoom(f, at) { globalThis.WaffleCamera?.stopWheel?.(view); view.zoom(f, at); s.render(); },
        pan(dx, dy) { globalThis.WaffleCamera?.stopWheel?.(view); view.pan(dx, dy); s.render(); },
        observe(refit) {
          if (observer) return;
          if (!owner) canvas.closest("dialog")?.addEventListener("close", dispose, {once: true});
          if (!globalThis.ResizeObserver) { if (!refit || !painted) s.fit(); return; }
          let first = !refit;
          observer = new ResizeObserver(() => {
            const r = bounds();
            if (!r || (!first && r.width === painted?.width && r.height === painted?.height)) return;
            if (first || refit?.()) s.fit(r);
            else s.render(r);
            first = false;
          });
          observer.observe(canvas);
        }
      };
      globalThis.WaffleCanvasInput?.library(canvas,s,o.input);
      // Preview handles the library stage locally; Labs handles it through the canvas capture.
      const stageWheel = e => e.shiftKey && !e.ctrlKey ? {pan:[-e.deltaY,0]} :
        {zoom:Math.exp(-e.deltaY*(e.ctrlKey ? .01 : .0018)),at:"pointer"};
      canvas.addEventListener("wheel", e => {
        e.preventDefault();
        const r = canvas.getBoundingClientRect(), at = [e.clientX - r.left, e.clientY - r.top];
        globalThis.WaffleCamera.wheel(e, view, at, canvas, s.schedule, stageWheel);
      }, {passive: false});
      let panFrom = null;
      canvas.addEventListener("pointerdown", e => {
        if (e.button === 1 || e.button === 2 || (e.button === 0 && s.spaceDown)) { panFrom = [e.clientX, e.clientY]; canvas.setPointerCapture?.(e.pointerId); e.preventDefault(); e.stopImmediatePropagation(); }
      });
      canvas.addEventListener("pointermove", e => { if (!panFrom) return; s.pan(e.clientX - panFrom[0], e.clientY - panFrom[1]); panFrom = [e.clientX, e.clientY]; e.stopImmediatePropagation(); });
      canvas.addEventListener("pointerup", e => { if (panFrom) { panFrom = null; e.stopImmediatePropagation(); } });
      for (const type of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(type, () => { panFrom = null; });
      canvas.addEventListener("contextmenu", e => e.preventDefault());
      return s;
    }
  };

  // ------------------------------------------------------------------ panel
  let panel = null;
  function panelApi() {
    return {
      SOURCES, STATE_MARK, STATE_TONE, ui, sourceStore,
      sameLibrary, sourceEntry, linksEntry, addFromLibrary, libraryStatus, stateText, stateLabel, diffDefs,
      cachedValidate, facts, usage, duplicate, remove, updateParts, similar, search,
      togglePanel, openLibraryFile, manageLibraries, checkLibrary, saveToLibraryDialog, addAlternateFootprintDialog, replaceDef,
      openSymbolEditor, openFootprintEditor, openWizard, chooseCopies, groupUI, folderUI, restoreGroups
    };
  }
  function mountPanel(ctx) {
    if (panel?.node?.isConnected) { if (ctx) panel.ctx = ctx; return panel; }
    panel?.dispose();
    if (!globalThis.WaffleLibraryDockUI) throw Error("Library panel UI module is not loaded.");
    // mounted() runs before the first show, which can subscribe to folder and group changes through `panel`.
    return WaffleLibraryDockUI.mount(ctx, {...panelApi(), mounted: P => { panel = P; }});
  }
  function groupUI(fn) {
    const ready = globalThis.WaffleGroupLibraryUI ? Promise.resolve(globalThis.WaffleGroupLibraryUI) : globalThis.WaffleLazy?.need("WaffleGroupLibraryUI");
    ready?.then(u => {
      if (panel && !panel.groupSub) panel.groupSub = globalThis.WaffleGroupLocal.onChange((_id, _added, _from, installed) => { if (installed !== false) panel?.render?.(); });
      return fn(u);
    }).catch(e => panel?.ctx?.info?.(e.message));
  }
  // Group libraries kept on this computer, restored when the dock or the Library tab first shows (fn: before restore).
  function restoreGroups(fn) {
    try { if (globalThis.localStorage?.getItem("atrium.group-library.v1")) groupUI(u => { fn?.(); return u.restore(); }); } catch { /* opened explicitly when storage is unavailable */ }
  }
  // Folder libraries and KiCad import (library-sources.js, library-sources-ui.js): loaded on first use, or at
  // panel start when folders are registered (onlyIfUsed).
  function folderUI(fn, onlyIfUsed = false) {
    if (onlyIfUsed) { let used = false; try { used = (globalThis.localStorage?.getItem("atrium.library-folders.v1") || "[]") !== "[]"; } catch { /* storage blocked */ } if (!used) return; }
    const go = () => {
      // Scans and removals re-render the panel (it defers while hidden).
      if (panel && !panel.folderSub) panel.folderSub = globalThis.WaffleLibrarySources.onChange((kind, id) =>
        kind === "progress" ? panel?.folderProgress?.(id) : panel?.render?.());
      try { fn(globalThis.WaffleLibrarySourcesUI); } catch (e) { panel?.ctx?.info?.(e.message); }
    };
    if (globalThis.WaffleLibrarySourcesUI) go();
    else if (globalThis.WaffleLazy) WaffleLazy.need("WaffleLibrarySourcesUI").then(go, e => panel?.ctx?.info?.(e.message));
    else panel?.ctx?.info?.("Library folders are unavailable in this build.");
  }
  const count = (k, one, many = one + "s") => k + " " + (k === 1 ? one : many);
  // Older copies linked by provenance; none is retargeted unless ticked.
  function chooseCopies(def, older, done) {
    const K = WaffleUIKit, picks = older.map(o => [o, K.checkbox(o.name + (o.value ? " · " + o.value : "") + (o.libraryRef ? " (from " + (o.libraryRef.name || "library") + ")" : o.sourceName ? " (" + o.sourceName + ")" : ""))]);
    WaffleShell.dialog({title: "Update parts from " + def.name,
      body: [ui.el("p", "Placed parts of " + def.name + " are re-synced. Parts placed from these linked copies can also be moved to " + def.name + ":"), ...picks.map(([, box]) => box)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Update", role: "primary", run: () => { done(picks.filter(([, box]) => box.querySelector("input").checked).map(([o]) => o.id)); }}]});
  }
  // ------------------------------------------------------------------ status and health
  const STATE_MARK = {update: "●", edited: "✎", diverged: "◆", missing: "○"};
  const STATE_TONE = {update: "accent", diverged: "warning"};
  function stateText(s) {
    const revs = "rev " + s.fromRev + (s.toRev !== s.fromRev ? " → rev " + s.toRev : "");
    if (s.state === "missing" || s.missing) return "Library " + (s.ref?.name || "source") + " is not registered on this computer. The project copy still works.";
    if (s.pending) return (s.lib?.name || "The library") + " is not read yet, so this copy is not compared with it.";
    if (s.state === "update") return "Update available from " + s.lib.name + " (" + revs + ")";
    if (s.state === "edited") return "Edited in this project since it came from " + s.lib.name + " (" + revs + ")";
    if (s.state === "diverged") return "Changed here and in " + s.lib.name + " (" + revs + ")";
    return "Same as " + s.lib.name;
  }
  // The short badge for a libraryStatus() state; stateText() is its sentence (the badge's tooltip).
  const STATE_LABEL = {current: "Current", update: "Update", edited: "Edited", diverged: "Diverged", missing: "Missing", pending: "Not read"};
  const stateLabel = s => STATE_LABEL[s?.missing ? "missing" : s?.state] || "";
  // Library › Check: health checks of the project library or a library source (WaffleLibraryStore.health), in one
  // banded dialog: a folder library's unloaded entries load first under a progress row, which the result replaces.
  // o.current: whether the host that asked still shows `lib` (default: the dock); o.reveal(id): show a project def.
  const LEVEL = {error: ["Error", "danger"], warning: ["Warning", "warning"], info: ["Note", "info"]};
  function checkLibrary(ctx, lib, checked, o = {}) {
    const S = globalThis.WaffleLibraryStore;
    if (!S) { ctx.info?.("Library checks are unavailable in this build."); return null; }
    const K = WaffleUIKit, project = ctx.currentProject ? ctx.currentProject() : ctx.project;
    const title = "Check " + (lib ? lib.name : "project library");
    if (lib?.kind === "folder" && !checked && lib.defs.some(d => d.stub)) {
      const rows = lib.defs, bar = K.progress({value: 0, max: rows.length, label: "Checking components", detail: "0 of " + rows.length});
      const d = WaffleShell.dialog({title, frame: "banded", body: [bar], actions: [{label: "Cancel", role: "dismiss", variant: "secondary"}]});
      const source = globalThis.WaffleLibrarySources;
      const shown = o.current || (() => !panel || panel.lib === lib && !panel.node.hidden);
      const current = () => d.open && (!ctx.currentProject || ctx.currentProject() === project) && shown() && source.library(lib.folder) === lib;
      const found = new Map();
      // A duplicate-name check needs a content hash only for a repeated name/package.
      const seen = new Set(), repeated = new Set(), key = row => JSON.stringify([row.name?.trim().toLowerCase(), row.footprint?.name || row.package || ""]);
      for (const row of rows) { const k = key(row); if (seen.has(k)) repeated.add(k); seen.add(k); }
      (async () => {
        let last = -Infinity;
        for (let i = 0; i < rows.length && current(); i++) {
          if (performance.now() - last > 12) {
            bar.set(i, i + " of " + rows.length);
            await new Promise(resolve => setTimeout(resolve, 0)); last = performance.now();
          }
          if (!current()) break;
          const row = rows[i];
          try {
            const full = await source.load(lib, row.id);
            found.set(row.id, {issues: S.health([full]).issues, hash: repeated.has(key(row)) ? S.contentHash(full) : null});
          } catch (e) {
            found.set(row.id, {issues: [{level: "error", code: "unavailable", def: row.id, name: row.name, message: e.message}]});
          }
        }
        if (current()) d.update(checkResult(ctx, () => d, K, lib, project, S.health(lib.defs, {checked: found}), o));
        else if (d.open) d.close();
      })().catch(e => { if (d.open) d.close(); ctx.info?.(e.message); });
      return d;
    }
    let d = null;
    const result = checkResult(ctx, () => d, K, lib, project, S.health(lib ? lib.defs : project.library, lib ? {checked} : {project}), o);
    return d = WaffleShell.dialog({title, frame: "banded", ...result});
  }
  // The result's body, status and actions: one list row per issue, the component with the problem under it and its
  // severity at the end; a project component's row shows it in the library (a press, Enter or Space on the row, or its
  // book button). The counts are the status line; Close, the primary, has the focus (STANDARD: Initial focus).
  function checkResult(ctx, dialog, K, lib, project, r, o) {
    const S = globalThis.WaffleLibraryStore, reveal = x => { dialog().close(); if (o.reveal) o.reveal(x.def); else if (panel) { panel.source = "project"; panel.selected = x.def; panel.render?.(); } };
    const shows = x => x.def && !lib;
    const rows = r.issues.slice(0, 500).map(x => {
      const [word, tone] = LEVEL[x.level] || [x.level, null];
      // The book's press reaches the row, whose click shows the component.
      const row = K.row({title: x.name, detail: x.message, meta: K.badge(word, tone), reveal: false,
        actions: shows(x) ? [K.iconButton("book", "Show " + x.name + " in the library", {size: "sm"})] : []});
      if (shows(x)) row.addEventListener("click", () => reveal(x));
      return row;
    });
    const total = (lib ? lib.defs : project.library).filter(x => !x.mirrorOf).length;
    const counts = [["error", "error"], ["warning", "warning"], ["info", "note"]].filter(([k]) => r.counts[k]).map(([k, word]) => count(r.counts[k], word));
    const store = !lib && r.issues.some(x => x.code === "inline-3d" || x.code === "unused-3d") && S.hoistAll ? [{label: "Store 3D models once", role: "utility", run: () => {
      let out;
      try {
        if (ctx.edit(() => {
          out = S.hoistAll(project);
          out.pruned = S.pruneBlobs(project);
        }, "Store 3D models once", () => [{library: out.defs}, {fields: ["blobs"]}]) === false) return false;
      } catch (e) { ctx.info?.(e.message); return false; }
      ctx.info?.(out.models + " 3D model(s) now stored once" + (out.saved ? " · " + Math.round(out.saved / 1024) + " KB of duplicates removed" : "") + (out.pruned ? " · " + out.pruned + " unused removed" : ""));
    }}] : [];
    return {body: [rows.length ? K.list(rows, {label: "Issues"}) : K.empty({text: "No issues found."})],
      status: (counts.length ? counts.join(" · ") + " in " : "") + count(total, "component"),
      actions: [...store, {label: "Close", role: "dismiss", focus: true}]};
  }
  // ------------------------------------------------------------------ library file dialogs
  async function readPortable(f,{signal}={}) {
    const bytes = typeof f.bytes === "function" ? await f.bytes() : f.bytes || new Uint8Array(await f.arrayBuffer());
    const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
    const r = await client.import([{name:f.name,bytes}],{translator:"waffle-library",signal});
    const projection = globalThis.WaffleTranslatorProvenance || await WaffleLazy.need("WaffleTranslatorProvenance");
    // Registered portable files retain their draft metadata and per-asset licence notices.
    const model = projection.toLegacy(r.model,r.provenance);
    return {result:r,read:{...r.provenance.portableLibrary,defs:model.library,componentFamilies:model.componentFamilies}};
  }
  // Open and reload share this registry projection. Each caller passes its own path.
  function projectOpenedRegistry(lib, read, path) {
    Object.assign(lib, {name: read.name, description: read.description, defs: read.defs, path, modified: false});
    if (read.componentFamilies) lib.componentFamilies = read.componentFamilies; else delete lib.componentFamilies;
    if (read.tombstones) lib.tombstones = read.tombstones; else delete lib.tombstones;
  }
  function reportCurrentSession(session, result, fileName) {
    if (session === globalThis.WaffleNavHost?.fileSession?.()) return globalThis.WaffleNavHost?.showImportReport?.(result,[],[fileName],{adopt:false});
  }
  async function openPortableFiles(files) {
    if (files.length !== 1) throw Error("Open one portable library at a time.");
    return await openLibraryFile(globalThis.WaffleNavHost || {},files[0]);
  }
  async function openLibraryFile(ctx, selected) {
    try {
      const session = globalThis.WaffleNavHost?.fileSession?.(), before = sourceStore.sources();
      const f = selected || await (ctx.pickFile || (() => Promise.resolve(null)))([".atrlib", ".json"]);
      if (!f) return null;
      const {result,read} = await readPortable(f);
      const match = l => read.id ? l.id === read.id : l.path === (f.path || f.name);
      const opened = await writeSources(list => {
        const existing = list.find(match);
        if (!sameSource(existing, before.find(match))) throw changedSource();
        const lib = existing || {id: read.id || A.id(), added: new Date().toISOString()};
        projectOpenedRegistry(lib, read, f.path || f.name);
        if (!existing) list.push(lib);
        storeSources(list);
        ctx.info?.("Opened " + lib.name + ": " + read.defs.length + " component(s)" + (read.warnings.length ? " · " + read.warnings[0] : ""));
        return lib;
      });
      await reportCurrentSession(session, result, f.name);
      return opened;
    } catch (e) { ctx.info?.(e.message); return null; }
  }
  // native-library-reload: desktop builds re-read a library file the user opened before (WaffleHost.readFile).
  // Absolute paths only: /… on macOS and Linux; C:\… or \\server\share\… on Windows.
  const canReload = lib => typeof globalThis.WaffleHost?.readFile === "function" && /^(?:\/|[A-Za-z]:\\|\\\\[^\\?.])/.test(String(lib?.path || ""));
  async function reloadLibraryFile(ctx, lib) {
    const session = globalThis.WaffleNavHost?.fileSession?.();
    try {
      if (!canReload(lib)) throw Error("Open the library file again to refresh it.");
      if (lib.modified && globalThis.WaffleShell?.confirm && !await globalThis.WaffleShell.confirm("Reload " + lib.name + " from disk? Unsaved changes to this library are lost.", {title: "Reload library", confirmLabel: "Reload", danger: true})) return null;
      const f = await globalThis.WaffleHost.readFile(lib.path);
      const {result,read} = await readPortable(f);
      const opened = await writeSources(list => {
        const l = list.find(x => x.id === lib.id);
        if (!sameSource(l, lib)) throw changedSource();
        if (read.id && read.id !== l.id) throw Error("This path now contains a different library. Open it as a separate source.");
        projectOpenedRegistry(l, read, f.path || l.path);
        storeSources(list);
        ctx.info?.("Reloaded " + l.name + ": " + read.defs.length + " component(s)" + (read.warnings.length ? " · " + read.warnings[0] : ""));
        return l;
      });
      await reportCurrentSession(session, result, f.name);
      return opened;
    } catch (e) { ctx.info?.(e.message); return null; }
  }
  async function exportLibrary(ctx, lib) {
    try {
      const {name,id,description,tombstones} = lib, model = A.project(name);
      model.documents = []; model.library = lib.defs;
      if (lib.componentFamilies) model.componentFamilies = lib.componentFamilies;
      const fileName = String(lib.path || name).split(/[\\/]/).pop();
      const snapshot = JSON.stringify(lib);
      const client = globalThis.WaffleTranslatorClient || await WaffleLazy.need("WaffleTranslatorClient");
      const r = await client.export("waffle-library",model,{library:{id,name,description,tombstones,fileName}});
      const f = r.files[0], removed = r.details.removed;
      const ok = !!(await ctx.exportFile?.(f.name,f.text));
      if (ok) await writeSources(list => {
        const entry = list.find(l => l.id === id);
        if (entry?.modified && JSON.stringify(entry) === snapshot) { entry.modified = false; storeSources(list); }
      }).catch(e => ctx.info?.(e.message));
      ctx.info?.(ok ? "Saved " + f.name + (removed.length ? " · left out credential-like fields " + removed.join(", ") : "") : "The library was not saved.");
      return ok;
    } catch (e) { ctx.info?.(e.message); return false; }
  }
  async function saveToLibraryDialog(ctx, def, done) {
    const owner = ctx.currentProject ? ctx.currentProject() : ctx.project, revision = ctx.revision?.();
    const provenance = globalThis.WaffleImportReports?.provenance();
    let portable = def;
    if (provenance?.length) {
      try {
        const projection = globalThis.WaffleTranslatorProvenance || await WaffleLazy.need("WaffleTranslatorProvenance");
        if (ctx.currentProject && ctx.currentProject() !== owner || revision !== ctx.revision?.()) return;
        portable = projection.toLegacy({documents:[],library:[def]},provenance).library[0];
      } catch (e) { ctx.info?.(e.message); return; }
    }
    const list = sourceStore.list(), K = WaffleUIKit;
    const sel = K.select([...list.map(l => [l.id, l.name + " (" + l.defs.length + ")"]), ["@new", "New library"]], {label: "Target library"});
    if (def.libraryRef && list.some(l => l.id === def.libraryRef.library)) sel.value = def.libraryRef.library;
    const name = K.field({value: "My parts", label: "New library name"}), rows = [K.propRow("Library", sel), K.propRow("Library name", name)];
    let reviewed;
    const target = () => sel.value === "@new" ? null : sourceStore.sources().find(l => l.id === sel.value);
    // The body for the chosen library: a new entry is one sentence; a library's own copy lists what saving changes in it.
    function body() {
      rows[1].hidden = sel.value !== "@new";
      const lib = target(), ref = def.libraryRef, old = lib?.defs.find(x => x.id === (sameLibrary(lib, ref) ? ref.id : def.id));
      reviewed = lib;
      return [...rows, old ? K.section("Changes to the library's copy", {quiet: true}, K.list(diffDefs(old, portable).slice(0, 300).map(c => K.row({title: c, role: "listitem"})), {role: "list", label: "Changes"}))
        : ui.el("p", "Adds " + def.name + " to " + (lib ? lib.name : "a new library") + ".")];
    }
    const show = () => d.update({body: body()});
    sel.addEventListener("change", show);
    const d = WaffleShell.dialog({title: "Save " + def.name + " to a library", labelWidth: 120, body: body(),
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Save and export…", role: "primary", run: async () => {
        try {
          const lib = await writeSources(all => {
            if (!d.open || ctx.currentProject && ctx.currentProject() !== owner || revision !== ctx.revision?.() ||
                owner.library.find(x => x.id === def.id) !== def) throw Error("The project changed. Reopen Save to library for the current component.");
            const create = sel.value === "@new";
            let lib = create ? null : all.find(l => l.id === sel.value);
            if (!create && (!lib || !sameSource(lib, reviewed))) { show(); throw changedSource(); }
            if (create) { lib = {id: A.id(), name: name.value.trim() || "Library", description: "", defs: [], path: "", added: new Date().toISOString()}; all.push(lib); }
            let saved = false;
            ctx.edit(() => {
              saveToLibrary(lib, def, owner, portable);
              lib.modified = true; storeSources(all); saved = true;
            }, undefined, [{library: [def]}]);   // the project's copy records the library entry it now follows
            return saved ? lib : null;
          });
          if (!lib) return false;
          d.close(); await exportLibrary(ctx, lib); done?.();
        } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
      }}]});
  }
  // Settings → Library sources: the library files this browser knows, with their paths.
  function manageLibraries(ctx, done) {
    const K = WaffleUIKit, files = ui.el("div");
    // After a change the focus stays in the list: on the row at `at`, or on Open library file… when none is left.
    function render(at) {
      const list = sourceStore.list();
      const rows = list.map(l => K.row({title: l.name + (l.modified ? " •" : ""), detail: l.path || "Not saved", meta: count(l.defs.length, "part"), actions: [
        ...(canReload(l) ? [K.button("Reload", {size: "sm", run: () => reloadLibraryFile(ctx, l).then(() => { render(list.indexOf(l)); done?.(); })})] : []), // native-library-reload-button
        K.button("Save…", {size: "sm", run: () => exportLibrary(ctx, l).then(() => render(list.indexOf(l)))}),
        K.button("Remove", {size: "sm", run: () => writeSources(all => {
          const i = all.findIndex(x => x.id === l.id);
          if (!sameSource(all[i], l)) throw changedSource();
          all.splice(i, 1); storeSources(all); render(i); done?.();
        }).catch(e => ctx.info?.(e.message))})]}));
      files.replaceChildren(rows.length ? K.list(rows, {label: "Library files"}) : K.empty({text: "No library files yet. Open a .atrlib file, or use Save to library on a project component."}));
      if (at != null) queueMicrotask(() => (rows[Math.min(at, rows.length - 1)] || open).focus());
    }
    const open = K.button("Open library file…", {variant: "quiet", size: "sm", run: () => openLibraryFile(ctx).then(() => { render(); done?.(); })});
    const create = K.button("New empty library", {variant: "quiet", size: "sm", run: () => writeSources(list => {
      list.push({id: A.id(), name: WaffleLibrary.uniqueName({library: list}, "New library"), defs: [], path: "", added: new Date().toISOString(), modified: true});
      storeSources(list); render(list.length - 1); done?.();
    }).catch(e => ctx.info?.(e.message))});
    render();
    WaffleShell.dialog({title: "Library sources", frame: "banded",
      body: [K.section("Library files", {actions: [open, create]}, files),
        ui.el("p", "Each source keeps its file name or path and a copy of its components in this browser. Re-open a file to refresh it after it changes on disk. Library files never store API keys, tokens or passwords.")],
      actions: [...(globalThis.WaffleHost?.chooseLibraryFolder || globalThis.showDirectoryPicker ? [{label: "KiCad 3D model folders…", role: "utility", run: () => { folderUI(u => u.modelFolders()); return false; }}] : []),
        {label: "Close", role: "dismiss", focus: true}]}); // STANDARD: Initial focus, the primary
  }
  function focusPanel(ctx) {
    const p = togglePanel(ctx, true);
    globalThis.WaffleDock?.reveal?.("library");
    p.focusSearch();
    return p;
  }
  function togglePanel(ctx, show) {
    const fresh = !panel?.node?.isConnected, p = mountPanel(ctx);
    const visible = show ?? (fresh || p.node.hidden);
    p.node.hidden = !visible;
    document.body.classList.toggle("library-panel-open", visible);
    if (visible && !globalThis.WaffleDock) document.body.classList.remove("hide-right");
    p.toggled(visible);
    return p;
  }
  // Commit helpers shared by the editors and the wizard.
  function commitDef(ctx, def, o = {}) {
    return commitDefs(ctx, [def], o)?.[0] || null;
  }
  function commitDefs(ctx, defs, o = {}) {
    let reports;
    const project = ctx.currentProject ? ctx.currentProject() : ctx.project;
    const touched = [];
    try {
      if (ctx.edit(() => { reports = defs.map(def => replaceDef(project, def, {...o, touched})); }, undefined, () => touched) === false) return null;
    } catch (e) { ctx.info?.(e.message); return null; }
    if (!reports) return null;
    const [report] = reports;
    ctx.info?.(defs.length === 1 ? updateMessage(defs[0], report) + (report.warnings.length ? " · " + report.warnings[0] : "") :
      defs.length + " footprints added to the library");
    panel?.render?.();
    return reports;
  }
  // What a save did to placed parts, including connections it could not keep.
  function updateMessage(def, r) {
    if (r.added) return def.name + " added to the library";
    let m = def.name + " saved";
    if (r.parts) m += " · " + r.parts + " placed part(s) updated" + (r.rewired ? ", " + r.rewired + " wire end(s) followed" : "") + (r.stubs ? ", " + r.stubs + " wire stub(s) added to keep connections" : "");
    if (r.disconnected?.length) m += " · ⚠ now unconnected: " + r.disconnected.slice(0, 8).join(", ") + (r.disconnected.length > 8 ? "…" : "");
    return m;
  }
  function addAlternateFootprintDialog(ctx, def, done) {
    const project = ctx.currentProject ? ctx.currentProject() : ctx.project;
    const S = globalThis.WaffleLibraryStore;
    if (!S || !def) return;
    const existingNames = new Set(S.footprintsOf(def).map(f => String(f.name || "").trim().toUpperCase()));
    const choices = [];
    const seen = new Set();
    for (const d of project.library || []) {
      if (!d || d.mirrorOf) continue;
      for (const fp of S.footprintsOf(d)) {
        const name = String(fp?.name || d.name || "").trim();
        if (!name) continue;
        const key = name.toUpperCase() + "|" + (fp.pads || []).length;
        if (existingNames.has(name.toUpperCase()) || seen.has(key)) continue;
        seen.add(key);
        const pads = (fp.pads || []).filter(p => !p.thermalVia).length;
        choices.push({id: d.id + "::" + name, fp, name, label: name + " · " + pads + (pads === 1 ? " pad" : " pads") + (d.id !== def.id && d.name !== name ? " (" + d.name + ")" : "")});
      }
    }
    choices.sort((a, b) => a.label.localeCompare(b.label, "en", {numeric: true, sensitivity: "base"}));
    if (!choices.length) { ctx.info?.("No other footprints are available in the project library to attach."); return; }
    const K = WaffleUIKit;
    const sel = K.select(choices.map(c => [c.id, c.label]), {value: choices[0].id, label: "Footprint"});
    const makeActive = K.checkbox("Set as default footprint", {checked: false});
    const d = WaffleShell.dialog({title: "Add alternate footprint to " + def.name, labelWidth: 120,
      body: [K.propRow("Footprint", sel), K.propRow("", makeActive)],
      actions: [{label: "Cancel", role: "dismiss"}, {label: "Add footprint", role: "primary", run: () => {
        const pick = choices.find(c => c.id === sel.value);
        try {
          const live = project.library.find(x => x.id === def.id);
          if (!live) throw Error("This component is no longer in the project library.");
          const next = JSON.parse(JSON.stringify(live));
          S.addFootprint(next, pick.fp, {activate: makeActive.querySelector("input").checked});
          if (!commitDef(ctx, next)) return false;
        } catch (e) { d.update({status: K.statusLine(e.message, {tone: "danger"})}); return false; }
        done?.();
      }}]});
  }
  const finishEditorCommit = (ctx, kind) => (made, place) => {
    if (!commitDef(ctx, made)) return false;
    if (panel) panel.selected = made.id;
    if (place) ctx.placeDef?.(made, kind);
    return true;
  };
  function openWizard(ctx, def) {
    const commit = finishEditorCommit(ctx, "pcb"), host = globalThis.WaffleNavHost;
    const owner = ctx.currentProject?.() || ctx.project;
    const capture = () => host?.project && host.project() === owner ?
      WaffleProjectSession.capture(host, {document: true, revision: !!def}) : () => !ctx.currentProject || ctx.currentProject() === owner;
    let current = capture();
    function commitBatch(defs) {
      if (!current()) return false;
      // Batch rows always create new components, even when started from an existing footprint.
      for (const row of defs) {
        if (row.footprint.wizard.id != null) { delete row.footprint.wizard.id; row.id = A.id(); }
        row.state = "draft";
      }
      if (!commitDefs(ctx, defs)) return false;
      current = capture();
      return true;
    }
    return WaffleFootprintWizard.open({commitBatch, spec: def?.footprint?.wizard ? {...def.footprint.wizard, id: def.id} : undefined, info: ctx.info, commit: (made, place, edit) => {
      if (!current()) { ctx.info?.("Return to the original project and document to save the footprint."); return false; }
      if (def) {
        made.id = def.id;
        if (def.symbol) { made.symbol = def.symbol; if (def.schDrawing) made.schDrawing = def.schDrawing; else delete made.schDrawing; }
        made.name = def.name === def.footprint?.name ? made.name : def.name;
        for (const k of ["prefix", "value", "category", "parameters", "model3d", "description", "libraryRef", "state", "verified", "releaseNote", "footprints", "activeFootprint", "pinMap", "spiceModel", "ibisModel", "models", "partChoices"]) if (def[k] != null) made[k] = JSON.parse(JSON.stringify(def[k]));
        if (Array.isArray(made.footprints) && def.footprint?.name && !made.activeFootprint) made.activeFootprint = def.footprint.name;
        globalThis.WaffleLibraryStore?.syncActiveFootprint?.(made);
      } else {
        made.state = "draft";
      }
      // "Open in Footprint Editor" commits nothing yet: the editor's Save does, Cancel leaves the library alone.
      return edit ? (openFootprintEditor(ctx, made), true) : commit(made, place);
    }});
  }
  // Symbol and Footprint tabs edit copies of the same component. Apply just this
  // editor's changes to the live copy, keeping each geometry or list atomic.
  function editorContext(ctx, def, opts, kind) {
    const project = () => ctx.currentProject ? ctx.currentProject() : ctx.project;
    const owner = project(), S = WaffleLibraryStore, host = globalThis.WaffleNavHost;
    const held = host?.project?.() === owner && WaffleProjectSession.holdDraft(host);
    const currentDraft = () => held ? held()?.id === host.activeProjectId() && host.project() === project() : project() === owner;
    // Compare inline STEP data and stored model references by the same digest.
    const fields = d => new Map(Object.entries(S.normalised(d))
      .filter(([, v]) => v !== undefined).map(([k, v]) => [k, S.canonical(v)]));
    const original = def && owner.library.find(d => d.id === def.id);
    const base = original && fields(original);
    function reconcile(draft) {
      if (!currentDraft()) throw Error("Return to the original project and board revision to save this draft.");
      if (!base) return draft;
      const current = project().library.find(d => d.id === draft.id);
      if (!current) throw Error("This component was removed from the library. Your draft is still open.");
      const saved = fields(current), edits = fields(draft), merged = A.clone(current);
      for (const k of new Set([...base.keys(), ...edits.keys()])) {
        if (edits.get(k) === base.get(k)) continue;
        if (saved.get(k) !== base.get(k) && saved.get(k) !== edits.get(k))
          throw Error("“" + k + "” changed elsewhere. Undo your change to this field or match the saved value, then save again.");
        if (edits.has(k)) merged[k] = draft[k];
        else delete merged[k];
      }
      return merged;
    }
    if (kind === "pcb" && def && S.hoisted(def)) def = S.inflate(owner, def);
    return {def, asTab: !!opts?.asTab, info: ctx.info, library: owner.library, reconcile, commit: finishEditorCommit(ctx, kind), currentDraft};
  }
  function openFootprintEditor(ctx, def, opts) {
    return WaffleFootprintEditor.open({...editorContext(ctx, def, opts, "pcb"), reopenWizard: d => openWizard(ctx, d)});
  }
  function openSymbolEditor(ctx, def, opts) {
    return WaffleSymbolEditor.open(editorContext(ctx, def, opts, "schematic"));
  }
  // editor.js workflow() modules: the editor passes its context to open(ctx).
  const workflows = {
    "library-panel": {open: ctx => togglePanel(ctx)},
    // Place › Component (P P, P C): the Library panel comes to the front with its search focused, as Altium's Components panel.
    "library-place": {open: ctx => focusPanel(ctx)},
    "library-sources": {open: ctx => manageLibraries(ctx, () => panel?.render?.())},
    "footprint-wizard": {open: ctx => openWizard(ctx)},
    "footprint-editor": {open: ctx => { const sel = selectedDef(ctx); openFootprintEditor(ctx, sel?.footprint ? sel : null); }},
    "symbol-editor": {open: ctx => { const sel = selectedDef(ctx); openSymbolEditor(ctx, sel?.symbol ? sel : null); }},
    "edit-footprint": {open: ctx => { const sel = selectedDef(ctx); if (sel?.footprint) openFootprintEditor(ctx, sel); else ctx.info?.("Select a placed part to edit its footprint."); }},
    "edit-symbol": {open: ctx => { const sel = selectedDef(ctx); if (sel?.symbol) openSymbolEditor(ctx, sel); else ctx.info?.("Select a placed part to edit its symbol."); }}
  };
  function selectedDef(ctx) {
    const p = ctx.currentProject ? ctx.currentProject() : ctx.project, ids = ctx.selection?.() || [];
    for (const d of p.documents) for (const i of d.items) if (ids.includes(i.id) && i.kind === "part") return p.library.find(x => x.id === i.def);
    if (panel?.selected && panel.source === "project" && panel.node && !panel.node.hidden) return p.library.find(x => x.id === panel.selected) || null;
    return null;
  }
  if (globalThis.WaffleLazy?.register) {
    WaffleLazy.register("WaffleLibraryView", {
      scripts: ["packages/library/library-workspace.js"],
      css: ["packages/library/library-workspace.css"],
      deps: ["WaffleDocViews", "WaffleWindowedTable", "WaffleCatalogue"]
    });
  }
  globalThis.WaffleNavCommon?.ready?.(host => {
    host.registerAction("library-workspace", () => {
      if (globalThis.WaffleLibraryView) { WaffleLibraryView.open(); return; }
      globalThis.WaffleLazy?.need?.("WaffleLibraryView").then(v => v.open(), e => host.info?.(e.message));
    });
  });

  return Object.freeze({ELECTRICAL, electricalCode, setPinElectrical, inferElectrical, parseTable, pinsFromTable, tableFromPins, symbolFromPins, symbolFromGates, buildSymbol, symbolModel, symbolForFootprint,
    createFootprint, createSymbol, gateLetter, scrub, defHash, kiCadCredit, portableSource, portableDefinition, libraryFile, readLibraryFile, compareLands, landChanges, sourceChanges, modelChange, diffDefs, libraryRefFor, fromLibrary, sameLibrary, addFromLibrary, libraryStatus, checkUpdate, updateFromLibrary, saveToLibrary, sourceStore,
    pinGeometry, checkFootprint, validateDef, usage, duplicate, remove, rewire, updateParts, replaceDef, similar, search, facts, uniqueName,
    ui, workflows, panelApi, mountPanel, togglePanel, focusPanel, reveal: (def, source) => panel?.reveal(def, source), commitDef, checkLibrary, stateText, openLibraryFile, openPortableFiles, readPortable, exportLibrary, manageLibraries, addAlternateFootprintDialog, openWizard, openFootprintEditor, openSymbolEditor});
})();
