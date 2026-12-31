"use strict";

// Compare painted glyphs in live WebKit controls. A zero-size inline marker
// can supply the caption's baseline when the label and value have different
// characters. The reference ink sits outside layout and never styles the field.
// Each field type (text, number with its unit inside, stepper, select, search)
// is read against its caption in a dialog's property row, a Preferences row, a
// toolbar band, a tool, a table cell and the Inspector, and an input against a
// select side by side, at 1× and 2× in light and dark (controls.css,
// --field-text-lift: one baseline for every field type).
globalThis.__uiProbes = (() => {
  const post = (op, data = {}) => webkit.messageHandlers.harness.postMessage({op, ...data});
  const log = (ok, name, detail) => post("log", {ok, name, detail});
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const host = () => WaffleNavHost;
  const canvas = document.createElement("canvas").getContext("2d");
  const box = element => element.getBoundingClientRect();
  const bounds = element => JSON.stringify(box(element).toJSON());
  const value = field => field.tagName === "SELECT" ? field.selectedOptions[0]?.textContent : field.value;

  async function until(get, message) {
    const end = performance.now() + 5000;
    do { const result = get(); if (result) return result; await wait(30); } while (performance.now() < end);
    throw Error(message);
  }
  function live(selector, root = document) {
    return until(() => {
      const element = root.querySelector(selector);
      return element && box(element).height > 0 && element;
    }, "Visible control not found: " + selector);
  }
  async function click(element) {
    const r = box(element);
    return post("mouse", {x:r.x + r.width / 2, y:r.y + r.height / 2});
  }
  function range(element, offset = 0, length = element.firstChild.length) {
    const node = element.firstChild, text = document.createRange();
    text.setStart(node, offset); text.setEnd(node, offset + length);
    return text.getBoundingClientRect();
  }
  function color(element) {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = getComputedStyle(element).color;
    canvas.fillRect(0, 0, 1, 1);
    return [...canvas.getImageData(0, 0, 1, 1).data.slice(0, 3)];
  }
  function mask(element, left, top, right, bottom) {
    return {rect:[left, top, right - left, bottom - top], ink:color(element)};
  }
  function textWidth(css, text) {
    canvas.font = [css.fontStyle, css.fontWeight, css.fontSize, css.fontFamily].join(" ");
    if ("letterSpacing" in canvas) canvas.letterSpacing = css.letterSpacing === "normal" ? "0px" : css.letterSpacing;
    return canvas.measureText(text).width;
  }
  async function readMasks(regions, text) {
    const scale = devicePixelRatio;
    const receipt = await post("ink-raster", {regions, scale});
    if (receipt.error) throw Error(JSON.stringify({...receipt, scale, viewport:[innerWidth, innerHeight], regions}));
    const [left, right] = receipt.masks;
    if ([left, right].some(m => m.count < 8 * scale || m.contrast < 30))
      throw Error("Missing visible glyph ink: " + JSON.stringify({text, receipt}));
    return {baseline:(right.last - left.last) / scale, top:(right.first - left.first) / scale, left, right, text};
  }
  function fieldMask(field, text, sample = text) {
    const css = getComputedStyle(field), r = box(field), start = text.indexOf(sample);
    if (start < 0 || !sample) throw Error("Missing field text: " + sample);
    const left = r.left + parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft);
    const right = r.right - parseFloat(css.borderRightWidth) - parseFloat(css.paddingRight);
    const align = css.textAlign, width = textWidth(css, text), rtl = css.direction === "rtl";
    const rightAligned = align === "right" || (rtl ? align === "start" : align === "end");
    const origin = rightAligned ? right - width : align === "center" ? (left + right - width) / 2 : left;
    const x1 = origin + textWidth(css, text.slice(0, start));
    const x2 = origin + textWidth(css, text.slice(0, start + sample.length));
    // Inset the vertical mask past borders and curves, and horizontally past
    // neighbouring glyphs of a sampled suffix or any select adornment.
    return mask(field, x1 - (sample === text ? 1 : 0), r.top + 3, Math.min(right + 1, x2 + 1), r.bottom - 3);
  }
  function baselineMarker() {
    const marker = document.createElement("span");
    marker.style.cssText = "all:initial;display:inline-block;width:0;height:0;vertical-align:baseline;overflow:hidden";
    marker.setAttribute("aria-hidden", "true");
    return marker;
  }
  function reference(caption, field, text, help) {
    const marker = baselineMarker(), end = baselineMarker();
    const copy = document.createElement("span"), css = getComputedStyle(field);
    const surface = caption.closest("dialog[open]") || document.body;
    const title = range(caption), r = box(field), surfaceBox = box(surface);
    // Keep the reference on a separate line so a long sample cannot cover the
    // live value or caption. An integer shift preserves the backing-pixel grid.
    const offset = r.top - Math.max(0, surfaceBox.top) > 64 ? -36 : 36;
    const captionBefore = JSON.stringify(title.toJSON()), fieldBefore = bounds(field);
    copy.style.cssText = "all:initial;position:fixed;display:block;z-index:2147483647;white-space:pre;pointer-events:none;background:#fff;color:#000;padding:6px 16px";
    copy.style.font = css.font;
    copy.style.fontVariantNumeric = css.fontVariantNumeric;
    copy.style.letterSpacing = css.letterSpacing;
    copy.style.left = Math.max(6, surfaceBox.left + 6) + "px";
    copy.style.top = r.top + "px";
    copy.setAttribute("aria-hidden", "true");
    copy.append(text, end);
    caption.append(marker);
    surface.append(copy);
    try {
      let baseline = box(marker).top;
      if (help) {
        // Preferences centres the value on the caption and its help as a group. A caption alone beside the value would
        // be centred on its capitals (the library's rule), so the intended baseline is the group's centre plus half
        // the caption's cap height, read from the engine's own trimmed text box.
        const label = box(caption), detail = box(help), cap = document.createElement("span");
        cap.style.cssText = "all:initial;position:fixed;top:0;left:0;display:block;text-box:trim-both cap alphabetic;line-height:normal";
        const face = getComputedStyle(caption);
        for (const name of ["fontFamily", "fontSize", "fontWeight", "fontStyle"]) cap.style[name] = face[name];
        cap.textContent = "H";
        document.body.append(cap);
        const capHeight = box(cap).height;
        cap.remove();
        baseline = (Math.min(label.top, detail.top) + Math.max(label.bottom, detail.bottom) + capHeight) / 2;
      }
      copy.style.top = (r.top + baseline - box(end).top + offset) + "px";
      if (bounds(field) !== fieldBefore || JSON.stringify(range(caption).toJSON()) !== captionBefore)
        throw Error("Reference changed live caption or control geometry");
      const ink = range(copy);
      return {mask:mask(copy, ink.left - 2, ink.top - 1, ink.right + 2, ink.bottom + 1), offset,
        remove() { marker.remove(); copy.remove(); }};
    } catch (error) {
      marker.remove(); copy.remove();
      throw error;
    }
  }

  async function compare(field, caption, options = {}) {
    const text = value(field);
    if (!text) throw Error("Live field value was empty: " + field.getAttribute("aria-label"));
    let ref;
    try {
      if (options.suffix) {
        const offset = caption.textContent.indexOf(options.suffix);
        if (offset < 0) throw Error("Caption lost matching glyphs: " + options.suffix);
        const r = range(caption, offset, options.suffix.length);
        ref = {mask:mask(caption, r.left, r.top, r.right, r.bottom)};
      } else {
        ref = reference(caption, field, text, options.help);
      }
      await wait(36);
      const result = await readMasks([ref.mask, fieldMask(field, text, options.suffix)], text);
      const offset = ref.offset || 0;
      return {...result, baseline:result.baseline + offset, top:result.top + offset};
    } finally {
      ref?.remove?.();
    }
  }
  async function check(scene, label, measure, expected = 0) {
    let result;
    try {
      result = await measure();
      if (result.baseline !== expected) {
        const name = scene.toLowerCase().replace(/\W+/g, "-") + "-" + label.toLowerCase().replace(/\W+/g, "-");
        await post("shot", {name:"field-text-" + name});
      }
      await log(result.baseline === expected, scene + " " + label, {expected, ...result});
    } catch (error) {
      await log(false, scene + " " + label, {error:String(error)});
    }
  }
  async function shifted(field, measure, offset) {
    const saved = field.style.cssText, original = bounds(field), css = getComputedStyle(field);
    const top = parseFloat(css.paddingTop), bottom = parseFloat(css.paddingBottom);
    try {
      // With an explicit border-box height, moving a pixel of padding from one side of the text's line to the other
      // moves only the native text, by that pixel, whether the field centres its line (an input) or tops it (a select).
      if (Math.min(top, bottom) < 1) throw Error("Regression control needs a pixel of padding on both sides: " + top + " " + bottom);
      field.style.paddingTop = top + offset + "px";
      field.style.paddingBottom = bottom - offset + "px";
      if (bounds(field) !== original) throw Error("Regression control displaced the field box: " + original + " → " + bounds(field));
      return await measure();
    } finally { field.style.cssText = saved; }
  }

  // One of each field type, made by the library, with a caption of flat-bottomed letters: a text field, a number with
  // its unit inside the box, a stepper, a select and a search field. Returns [kind, caption, node, field].
  const kinds = K => [
    ["text field", "Limit", () => { const f = K.field({value:"Hint", label:"Limit"}); return [f, f]; }],
    ["number with unit", "Lift", () => { const n = K.field({type:"number", value:"14", unit:"mm", label:"Lift"}); return [n, n.querySelector("input")]; }],
    ["stepper", "Unit", () => { const s = K.stepper({value:"14", unit:"min", label:"Unit"}); return [s, s.input]; }],
    ["select", "Kind", () => { const s = K.select(["Hint", "Mint"], {value:"Hint", label:"Kind"}); return [s, s]; }],
    ["search", "Find", () => { const s = K.search({value:"Hint", label:"Find"}); return [s, s.input]; }],
  ].map(([kind, caption, make]) => [kind, caption, ...make()]);
  const propRows = (K, pairs) => kinds(K).map(([kind, caption, node, field]) => {
    const row = K.propRow(caption, node);
    pairs.push({kind, caption:row.firstElementChild, field});
    return row;
  });
  // The six places a field sits beside its caption: each builds its fields in the real frame and returns the pairs.
  const contexts = {
    async "Dialog row"(K) {
      const pairs = [], d = WaffleShell.dialog({title:"Field text", body:propRows(K, pairs), actions:[]});
      return {pairs, done:() => d.close()};
    },
    async "Preferences row"(K) {
      const pairs = [], prefs = WafflePrefs.open("general");
      await wait(120);
      // Rows as Preferences builds them (shell/prefs-theme-i18n/prefs.js, setting()).
      const rows = kinds(K).map(([kind, caption, node, field], i) => {
        field.id = "field-text-probe-" + i;
        const row = K.settingRow(caption, node, {id:field.id});
        row.classList.add("prf-row");
        for (const part of ["label", "control"]) row.querySelector(".ui-settings-" + part).classList.add("prf-" + part);
        pairs.push({kind, caption:row.querySelector(".ui-settings-label"), field});
        return row;
      });
      const group = K.settingGroup("Field text", {}, ...rows);
      (await live(".ui-settings-group", prefs)).before(group);
      group.scrollIntoView({block:"start"});
      return {pairs, done:() => { group.remove(); WafflePrefs.close(); }};
    },
    async "Toolbar band"(K) {
      const pairs = [], items = kinds(K).map(([kind, caption, node, field]) => {
        const item = K.toolbarField(caption, node);
        if (!node.matches(".ui-stepper,.ui-field-measure")) node.style.inlineSize = "92px";
        pairs.push({kind, caption:item.firstElementChild, field});
        return item;
      });
      const d = WaffleShell.dialog({title:"Field text", size:"large", toolbar:items, body:[K.el("p", null, "Band")], actions:[]});
      return {pairs, done:() => d.close()};
    },
    async "Tool"(K) {
      const T = await WaffleLazy.need("WaffleToolSurface"), pairs = [], body = K.el("div");
      body.append(...propRows(K, pairs));
      const handle = T.open({id:"field-text-probe", isCurrent:() => true, title:"Field text", defaultSize:{w:560, h:420}, rememberPosition:false, build:() => ({content:body})});
      await wait(300);
      return {pairs, done:() => handle.close()};
    },
    async "Table cell"(K) {
      const pairs = [], table = K.el("table", "ui-table"), rows = K.el("tbody");
      table.innerHTML = "<thead><tr><th>Name</th><th>Value</th></tr></thead>";
      for (const [kind, caption, node, field] of kinds(K)) {
        const tr = K.el("tr"), name = K.el("td", null, caption), cell = K.el("td");
        cell.append(node); tr.append(name, cell); rows.append(tr);
        pairs.push({kind, caption:name, field});
      }
      table.append(rows);
      const d = WaffleShell.dialog({title:"Field text", body:[table], actions:[]});
      return {pairs, done:() => d.close()};
    },
    async "Inspector"(K) {
      // The part's own rows, then one of each type beside them.
      const pairs = [], inspector = await live("#inspector");
      // A round-bottomed glyph (the 3 of "3.8") reads its overshoot row in one theme and not the other: the two
      // inputs show flat-bottomed text of the same kind while they are measured, with no edit applied.
      const saved = [];
      for (const [label, kind, text] of [["Designator", "Designator field", "H1"], ["X (mm)", "X number", "14"], ["Lifecycle state", "Lifecycle select"]]) {
        const field = await live(`[aria-label="${label}"]`, inspector);
        if (text) { saved.push([field, field.value]); field.value = text; }
        pairs.push({kind, caption:field.closest(".ui-prop-row").firstElementChild, field});
      }
      const rows = propRows(K, pairs);
      pairs[0].field.closest(".ui-prop-row").before(...rows);
      return {pairs, done:() => { for (const row of rows) row.remove(); for (const [field, text] of saved) field.value = text; }};
    },
  };

  async function exercise(scene) {
    const K = await WaffleLazy.need("WaffleUIKit"), part = host().doc().items.find(item => item.kind === "part");
    host().select([part.id]);
    // Properties rebuilds for the selection, on a slow machine more than once: measure the row that is there now.
    await wait(1200);
    // Where it was built again during a measurement, the row that has gone has no text: the new one is measured.
    const measureLifecycle = async offset => {
      for (let again = 0; ; again++) {
        const field = await live('#inspector select[aria-label="Lifecycle state"]');
        const read = () => compare(field, field.closest(".ui-prop-row").firstElementChild);
        const done = await (offset ? shifted(field, read, offset) : read()).then(result => ({result}), error => ({error}));
        if (!field.isConnected && again < 4) continue;
        if (done.error) throw done.error;
        return again ? {...done.result, again} : done.result;
      }
    };
    await check(scene, "Inspector Lifecycle select", () => measureLifecycle(0));
    for (const offset of [-1, 1]) await check(scene, "Inspector text-only " + offset, () => measureLifecycle(offset), offset);

    for (const [context, build] of Object.entries(contexts)) {
      let built;
      try {
        built = await build(K);
        await wait(80);
        if (built.pairs.some(pair => !pair.field.isConnected)) throw Error(context + " was rebuilt under the probe");
        for (const {kind, caption, field} of built.pairs) {
          field.blur();
          field.scrollIntoView({block:"nearest"});
          await check(scene, context + " " + kind, () => compare(field, caption));
        }
        if (context === "Toolbar band") await check(scene, "Toolbar band input and select side by side", async () => {
          const [input, select] = ["text field", "select"].map(kind => built.pairs.find(pair => pair.kind === kind).field);
          return readMasks([fieldMask(select, value(select)), fieldMask(input, value(input))], value(input));
        });
      } catch (error) {
        await log(false, scene + " " + context, {error:String(error)});
      } finally { built?.done(); await wait(120); }
    }
    host().select([]);

    const preferences = WafflePrefs.open("general");
    try {
      // Opening Settings may first paint an interim page while lazy providers
      // register. Let the requested page settle before measuring its rows.
      await wait(120);
      for (const [id, label] of [
        ["prf-general-language", "Preferences Language select"],
        ["prf-general-autosaveMinutes", "Preferences Autosave number"]
      ]) {
        const measure = async offset => {
          const field = await live("#" + id, preferences);
          const caption = await live("label[for=" + id + "]", preferences);
          const help = await live("#" + id + "-help", preferences);
          field.scrollIntoView({block:"nearest"});
          const read = () => compare(field, caption, {help});
          return offset ? shifted(field, read, offset) : read();
        };
        await check(scene, label, () => measure(0));
        for (const offset of [-1, 1]) await check(scene, label + " text-only " + offset, () => measure(offset), offset);
      }
    } finally { WafflePrefs.close(); }

    host().act("find-replace");
    const find = await live('[data-tool-surface="find-replace"]');
    try {
      await check(scene, "Find and Replace text field", async () => {
        const field = await live(".fr-find", find);
        field.blur();
        field.value = "Sensor";
        return compare(field, field.closest("label").querySelector("span"));
      });
      await check(scene, "Find and Replace Scope select", async () => {
        const field = await live("select", find);
        return compare(field, field.closest("label").querySelector("span"));
      });
    } finally { WaffleToolSurface.get("find-replace")?.close(); }

    host().act("footprint-wizard");
    const wizard = await live(".fw-dialog[open]");
    try {
      await check(scene, "Footprint wizard combobox and preset", async () => {
        const combo = await live('[role="combobox"]', wizard);
        const preset = await live('select[aria-label="Preset"]', wizard);
        combo.blur();
        // The family field sits on its own row above Preset. Match the displayed
        // text in both real controls without applying any form edit, and compare
        // each one's ink with its own box (the rows' offset taken out).
        combo.value = value(preset);
        const text = value(preset), shift = box(combo).top - box(preset).top;
        if (!text || box(combo).height !== box(preset).height) throw Error("Fixture controls differ in height");
        const read = await readMasks([fieldMask(preset, text), fieldMask(combo, text)], text);
        return {...read, baseline:read.baseline - shift, top:read.top - shift};
      });
    } finally { wizard.close(); }
  }

  async function run() {
    const nativeScale = devicePixelRatio, settings = WaffleTheme.get();
    let tested = 0;
    try {
      await WaffleI18n.setLocale("en");
      await click(await live("dialog.sp-dialog[open] [data-start-action=demo]"));
      await until(() => host().project().name === "Sensor interface" && !document.querySelector("dialog.sp-dialog[open]"), "Try the demo did not open");
      if (host().doc().kind !== "pcb") await click(await live('#document-tabs [data-kind="pcb"]'));
      await until(() => host().doc().kind === "pcb", "Sensor board did not open");
      for (const theme of ["light", "dark"]) {
        WaffleTheme.set({preset:theme, followSystem:false, motion:"off"}, {persist:false});
        for (const scale of [1, 2]) {
          const scene = theme + " " + scale + "×";
          if (devicePixelRatio !== scale && !await post("ink-raster-scale", {scale})) {
            await post("note", {text:scene + " WebKit backing scale unavailable (native scale " + nativeScale + ")"});
            continue;
          }
          await until(() => devicePixelRatio === scale, "WebKit devicePixelRatio did not reach " + scale);
          await exercise(scene);
          tested++;
        }
      }
      if (!tested) throw Error("No WebKit raster scale was tested");
    } catch (error) {
      await log(false, "WebKit field text raster ran", {error:String(error?.stack || error)});
    } finally {
      await post("ink-raster-scale", {scale:0});
      WaffleTheme.set(settings, {persist:false});
    }
  }
  return {run};
})();
