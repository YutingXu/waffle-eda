"use strict";

globalThis.WafflePCBTextInspector = (() => {
  // Inspector: Altium-style String properties.
  // inspector(container, item, apply, units, {layers:[[value, label]], info})
  // apply(fn) must run fn(item) inside an undoable edit.
  const FAMILIES = ["Arial", "Helvetica", "Helvetica Neue", "Verdana", "Tahoma", "Trebuchet MS", "Futura", "Avenir", "Gill Sans", "Segoe UI",
    "DejaVu Sans", "Liberation Sans", "Times New Roman", "Georgia", "Palatino", "Courier New", "Menlo", "Consolas", "sans-serif", "serif", "monospace"];
  const DEFAULT_LAYERS = [["Silk", "Top Overlay"], ["Bottom silk", "Bottom Overlay"], ["Top", "Top Layer"], ["Bottom", "Bottom Layer"],
    ["Top mask", "Top Solder"], ["Bottom mask", "Bottom Solder"], ["Mechanical", "Mechanical 1"]];
  let familyList = null;
  const layersOf = o => o.layers || DEFAULT_LAYERS.map(([v, t]) => [v, WaffleLayers.name(v) || t]);
  // Which controls a text has (its make-up): they follow its font, its lines, its frame, its barcode and a
  // layer the list does not offer. Two texts of one make-up have the same controls; only their values differ.
  function makeUp(item, o = {}) {
    const p = globalThis.WafflePCBText.props(item, item.layer), cur = item.layer || "Silk";
    return JSON.stringify([p.font, o.layers === false ? null : layersOf(o).some(([v]) => v === cur) ? "" : cur,
      p.font === "truetype" && typeof globalThis.queryLocalFonts === "function" && !familyList,
      p.font === "barcode" ? p.barcode.type : null, p.inverted, p.frame, String(item.text).includes("\n")]);
  }
  // Returns {makeUp, show(next)}: show gives every control the values of another text of the same make-up,
  // and makes the notes under them again; the controls then act on that text.
  function fill(root, item, apply, units, o) {
    const {props, layoutItem, JUSTIFY} = globalThis.WafflePCBText;
    const doc = root.ownerDocument || document, U = globalThis.Waffle?.units;
    const unit = U ? U.normal(units) : "mm";
    const el = (tag, text, cls) => WaffleNavCommon.elementIn(doc, tag, text, cls);
    let p = props(item, item.layer);
    // What each control does when the form shows another text: it is given that text's value.
    const shows = [];
    const set = fn => apply(fn);
    const show = mm => U ? String(U.value(mm, unit)) : String(+mm.toFixed(4));
    // Property rows (docs/ui-library.md › Property rows): a unit sits inside its field, a check is a switch.
    function row(label, control, unit, tag = "label") {
      const l = el(tag, null, "ui-prop-row");
      if (control.matches("input,select,textarea")) control.classList.add("ui-field");
      l.append(el("span", label), unit ? WaffleNavCommon.measure(control, unit) : control); root.append(l); return control;
    }
    // (A numeric entry is stored on the text shown: it is wired again for the next.)
    function register(input,path,spec) {
      const wire = () => { const h=globalThis.WaffleNavHost;
        globalThis.WaffleLazy?.numericField?.(input,{...spec,target:path && h?.currentId?.() ? {scope:"item",documentId:h.currentId(),itemId:item.id,path} : undefined}); };
      wire(); if (path) shows.push(wire);
    }
    function length(label, value, update, min = 0, path) {
      const i = el("input"); i.type = "text"; i.inputMode = "decimal"; i.autocomplete = "off"; i.spellcheck = false; i.dataset.unit = unit;
      register(i,path,{unit,storageUnit:"mm",nanometres:true,min,max:1000});
      i.value = show(value()); i.setAttribute("aria-label", label + " (" + unit + ")"); i.title = "Value in " + unit + ". Suffixes such as mil, mm or in are accepted.";
      shows.push(() => { i.value = show(value()); });
      i.onchange = () => {
        const v = U ? U.parse(i.value, unit) : Number(i.value);
        if (!Number.isFinite(v) || v < min || v > 1000) { i.value = show(value()); o.info?.("Enter a length of at least " + show(min) + " " + unit + "."); return; }
        set(it => update(it, v));
      };
      return row(label, i, unit);
    }
    /** @param {{min?:number, max?:number, step?:number|string, unit?:string, path?:string[], period?:number, positiveWrap?:boolean, omitZero?:boolean}} [limits] */
    function number(label, value, update, limits = {}) {
      const {min = -Infinity, max = Infinity, step = "any"} = limits;
      const i = el("input"); i.type = "number"; i.step = String(step); i.value = String(value()); i.setAttribute("aria-label", label);
      register(i,limits.path,{unit:limits.unit || "",min,max,integer:step===1,
        period:limits.period,positiveWrap:limits.positiveWrap,omitZero:limits.omitZero});
      shows.push(() => { i.value = String(value()); });
      i.onchange = () => { const v = Number(i.value); if (!i.value || !Number.isFinite(v) || v < min || v > max) { i.value = String(value()); return; } set(it => update(it, v)); };
      const m = / \(([^()]{1,4})\)$/.exec(label);
      return m ? row(label.slice(0, m.index), i, limits.unit === "deg" ? "°" : m[1]) : row(label, i);
    }
    function select(label, values, value, update) {
      const s = el("select"); s.setAttribute("aria-label", label);
      for (const [v, t] of values) s.add(new Option(t, v));
      s.value = value(); s.onchange = () => set(it => update(it, s.value));
      shows.push(() => { s.value = value(); });
      return row(label, s);
    }
    function check(label, value, update) {
      const box = WaffleNavCommon.appendSwitchRow(root, label, !!value(), on => set(it => update(it, on)));
      shows.push(() => { box.checked = !!value(); });
      return box;
    }
    // Text (multiline).
    const ta = el("textarea"), lines = () => Math.min(5, Math.max(1, String(item.text).split("\n").length));
    ta.rows = lines(); ta.value = item.text ?? "";
    ta.setAttribute("aria-label", "Text"); ta.spellcheck = false;
    ta.onchange = () => { if (!ta.value.trim()) { ta.value = item.text; return; } set(it => { it.text = ta.value; }); };
    ta.onkeydown = e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ta.blur(); } };
    let disposeFields = null, disposed = false;
    shows.push(() => { ta.rows = lines(); ta.value = item.text ?? ""; disposeFields?.sync?.(); });
    row("Text", ta);
    globalThis.WaffleLazy?.need?.("WaffleMentions").then(M => {
      if (!disposed && ta.isConnected) disposeFields = M.attachInput(ta, {mentions:false, fields:true, project:o.project, doc:o.doc, label:"Part fields"});
    }, () => {});
    // Font type.
    const kinds = el("div", null, "pcbtext-segment ui-segmented"); kinds.setAttribute("role", "radiogroup"); kinds.setAttribute("aria-label", "Font type");
    for (const [k, t] of [["stroke", "Stroke"], ["truetype", "TrueType"], ["barcode", "BarCode"]]) {
      const b = el("button", t, "ui-segment"); b.type = "button"; b.dataset.size = "sm";
      b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(p.font === k)); b.tabIndex = p.font === k ? 0 : -1;
      b.onclick = () => { if (p.font !== k) set(it => { if (k === "stroke") delete it.font; else it.font = k;
        if (k === "barcode") { it.barcode = it.barcode || {type: "code128"}; if (!(it.size >= 2)) it.size = 4; } }); };
      kinds.append(b);
    }
    row("Font type", kinds, "", "div");
    if (o.layers !== false) {
      const layerName = v => WaffleLayers.name(v);
      const base = layersOf(o);
      const cur = item.layer || "Silk";
      const list = base.some(([v]) => v === cur) ? base : [...base, [cur, layerName(cur)]];
      const layer = select("Layer", list, () => item.layer || "Silk", () => {});
      layer.onchange = () => o.setField(item, "layer", layer.value);
    }
    if (p.font === "stroke") {
      const fonts = [["default", "Default"], ["sans", "Sans Serif"], ["serif", "Serif"], ["kicad", "KiCad Newstroke"]];
      const strokeFont = select("Stroke font", fonts, () => p.strokeFont, (it, v) => {
        if (v === "default") delete it.strokeFont;
        else it.strokeFont = v;
      });
      strokeFont.querySelector('option[value="kicad"]').setAttribute("translate", "no");
    }
    if (p.font === "truetype") {
      const f = el("input"); f.type = "text"; f.value = p.family; f.setAttribute("aria-label", "Font family"); f.autocomplete = "off";
      const listId = "pcbtext-families"; f.setAttribute("list", listId);
      if (!doc.getElementById(listId)) { const dl = el("datalist"); dl.id = listId; for (const name of familyList || FAMILIES) dl.append(new Option(name, name)); doc.body.append(dl); }
      f.onchange = () => { const v = f.value.trim(); if (!v) { f.value = p.family; return; } set(it => { it.family = v; }); };
      shows.push(() => { f.value = p.family; });
      row("Font", f);
      if (typeof globalThis.queryLocalFonts === "function" && !familyList) {
        const more = el("button", "Load system font list", "pcbtext-font-load"); more.type = "button";
        globalThis.WaffleUI?.button(more, "secondary");
        more.onclick = async () => {
          try { const fonts = await globalThis.queryLocalFonts(); familyList = [...new Set(fonts.map(x => x.family))].sort();
            const dl = doc.getElementById(listId); dl.replaceChildren(...familyList.map(n => new Option(n, n))); more.remove(); }
          catch (e) { o.info?.("System fonts are unavailable: " + e.message); }
        };
        root.append(more);
      }
    }
    if (p.font !== "barcode") { check("Bold", () => p.bold, (it, v) => { if (v) it.bold = true; else delete it.bold; }); check("Italic", () => p.italic, (it, v) => { if (v) it.italic = true; else delete it.italic; }); }
    length(p.font === "barcode" ? (p.barcode.type === "qr" ? "Size" : "Bar height") : "Text height", () => p.height, (it, v) => { it.size = v; }, .05,["size"]);
    if (p.font === "stroke" || p.frame) length("Stroke width", () => p.width, (it, v) => { it.width = v; }, .01,["width"]);
    number("Rotation (°)", () => +(item.angle || 0).toFixed(3), (it, v) => { it.angle = ((v % 360) + 360) % 360; if (!it.angle) delete it.angle; },{unit:"deg",path:["angle"],period:360,positiveWrap:true,omitZero:true});
    // Justification: 3 x 3 anchor grid.
    const grid = el("div", null, "pcbtext-justify"); grid.setAttribute("role", "radiogroup"); grid.setAttribute("aria-label", "Justification");
    for (const j of JUSTIFY) {
      const b = el("button", null, "ui-choice ui-choice-tinted ui-choice-marker"); b.type = "button"; b.title = j.replace("-", " "); b.setAttribute("aria-label", b.title);
      b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(p.justify === j));
      b.onclick = () => set(it => { it.justify = j; delete it.align; });
      shows.push(() => { b.setAttribute("aria-checked", String(p.justify === j)); });
      grid.append(b);
    }
    row("Justification", grid, "", "div");
    select("Mirror", [["auto", "Auto (bottom side)"], ["on", "Mirrored"], ["off", "Not mirrored"]], () => typeof item.mirrored === "boolean" ? (item.mirrored ? "on" : "off") : "auto",
      (it, v) => { if (v === "auto") delete it.mirrored; else it.mirrored = v === "on"; });
    if (String(item.text).includes("\n")) number("Line spacing (×)", () => +p.lineSpacing.toFixed(3), (it, v) => { it.lineSpacing = v; }, {min: .5, max: 10, step: .05,path:["lineSpacing"]});
    if (p.font === "barcode") {
      const b = () => p.barcode, type = b().type;
      select("Barcode", [["code128", "Code 128"], ["code39", "Code 39"], ["qr", "QR code"]], () => b().type, (it, v) => { it.barcode = {...(it.barcode || {}), type: v}; delete it.barcode.module; delete it.barcode.quiet; });
      if (type !== "qr") length("Narrow bar", () => b().module, (it, v) => { it.barcode = {...it.barcode, module: v}; }, .05,["barcode","module"]);
      if (type === "code39") number("Wide ratio", () => b().ratio, (it, v) => { it.barcode = {...it.barcode, ratio: v}; }, {min: 2, max: 3, step: .1,path:["barcode","ratio"]});
      if (type === "qr") select("Error correction", [["L", "L (7%)"], ["M", "M (15%)"], ["Q", "Q (25%)"], ["H", "H (30%)"]], () => b().ecc, (it, v) => { it.barcode = {...it.barcode, ecc: v}; });
      number("Quiet zone (modules)", () => b().quiet, (it, v) => { it.barcode = {...it.barcode, quiet: v}; }, {min: 0, max: 40, step: 1,path:["barcode","quiet"]});
      if (type !== "qr") check("Show text", () => b().text, (it, v) => { it.barcode = {...it.barcode, text: v}; });
    }
    check("Inverted", () => p.inverted, (it, v) => { if (v) it.inverted = true; else delete it.inverted; });
    if (!p.inverted) check("Frame", () => p.frame, (it, v) => { if (v) it.frame = true; else delete it.frame; });
    if (p.inverted || p.frame) length(p.inverted ? "Inverted margin" : "Frame margin", () => p.margin, (it, v) => { it.margin = v; }, 0,["margin"]);
    // Summary and warnings.
    let said = [];
    const notes = () => {
      const made = [];
      try {
        const l = layoutItem(item, item.layer), texts = [];
        texts.push(WaffleI18n.plural(l.strokes.length, "stroke") + " · " + WaffleI18n.plural(l.polygons.length, "region") + " · " + WaffleI18n.plural(l.vertices, "vertex", "vertices"));
        if (l.unsupported) texts.push(l.unsupported + " character" + (l.unsupported === 1 ? " is" : "s are") + " not in the stroke font and plot as \"?\".");
        if (l.fallback) texts.push(l.fallback);
        if (p.font === "stroke" && p.width < .1) texts.push("Stroke width is below " + Waffle.units.format(.1, unit) + "; check the fabricator's minimum silkscreen line.");
        if (p.font !== "barcode" && p.height < .6) texts.push("Text height is below " + Waffle.units.format(.6, unit) + " and may not be legible.");
        for (const n of texts) made.push(el("p", n, "side-note pcbtext-note"));
      } catch (e) { made.push(el("p", e.message, "side-note pcbtext-note")); }
      for (const n of said) n.remove();
      root.append(...made); said = made;
    };
    notes();
    return {makeUp: makeUp(item, o), show(next) { item = next; p = props(next, next.layer); for (const f of shows) f(); notes(); }, dispose() { disposed = true; disposeFields?.(); }};
  }

  return {fill, makeUp};
})();
