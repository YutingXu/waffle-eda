"use strict";
// WaffleUIKit: small builders for the UI library (docs/ui-library.md). Each returns plain DOM that
// carries the library classes from shell/ui/controls.css and shell/ui/components.css, so a feature never writes
// its own control CSS. Lazy: `await WaffleLazy.need("WaffleUIKit")`. Static markup may use the same
// classes directly; the builders add the roles, states and keyboard behaviour that go with them.
// Dialogs stay with WaffleShell.dialog, dropdowns with a native <select> (WaffleSelectPopup opens
// it), menus with WaffleContextMenu, shortcuts with WaffleShortcut and toasts with WaffleToast.
globalThis.WaffleUIKit = (() => {
  const G = globalThis, doc = G.document;
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const isEl = n => G.WaffleHostDocuments?.isElement ? G.WaffleHostDocuments.isElement(n) : (!!n && n.nodeType === 1);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  /** @param {string} tag @param {string} [cls] @param {string|null} [text] */
  function el(tag, cls, text, targetDoc) {
    const n = (targetDoc || doc).createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  /** @param {string} name the icon-bank id without "i-" */
  function icon(name, targetDoc) {
    const ns = "http://www.w3.org/2000/svg", d = targetDoc || doc, svg = d.createElementNS(ns, "svg"), use = d.createElementNS(ns, "use");
    svg.setAttribute("class", "icon"); svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#i-" + name); svg.append(use);
    return svg;
  }
  const put = (node, child) => { if (child != null && child !== false) node.append(child); return node; };
  // The dialog builder (eager, shell/ui/dialog.js) owns the parts it draws a dialog with: the close button,
  // badge, spinner and status line.
  const closeButton = (run, label) => G.WaffleUI.closeButton(run, label);
  const badge = (text, toneName) => G.WaffleUI.badge(text, toneName);
  const spinner = options => G.WaffleUI.spinner(options);
  const statusLine = (text, options) => G.WaffleUI.statusLine(text, options);
  const tone = (node, value) => { if (value) node.dataset.tone = value; else delete node.dataset.tone; return node; };

  /** A text button. variant: "secondary" (default), "primary", "quiet" or "danger"; size "sm", "md" or "lg". */
  function button(label, {variant = "secondary", size, run, title, pressed, disabled, doc: targetDoc = doc} = {}) {
    return globalThis.WaffleUI.nativeButton(label, null, null, title, {variant, size, run, pressed, disabled, doc: targetDoc || doc});
  }
  /** A labelled button that opens a menu: a quiet small button with a down chevron. commands are the menu's entries
   *  (or a function that returns them), opened through WaffleNavCommon.actionMenu like every menu button. */
  function menuButton(label, commands, {variant = "quiet", size = "sm", title} = {}) {
    const b = button("", {variant, size, title});
    b.append(el("span", null, label), icon("chevron"));
    return G.WaffleNavCommon.actionMenu(b, commands);
  }
  /** A square icon-only button. The label is its accessible name and tooltip. */
  function iconButton(name, label, {size, run, pressed, disabled, doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const b = /** @type {HTMLButtonElement} */ (el("button", "ui-icon-button", null, d));
    b.type = "button"; b.setAttribute("aria-label", label); b.title = label; b.append(icon(name, d));
    if (size) b.dataset.size = size;
    if (pressed != null) b.setAttribute("aria-pressed", String(!!pressed));
    if (disabled) b.disabled = true;
    if (run) b.addEventListener("click", run);
    return b;
  }
  /** A counted overflow button: the » icon and how many tabs a strip has no room for. run(button) opens their list
   *  (WaffleContextMenu.dropdown); a count of 0 hides it. The node carries .setCount(n). */
  function overflowButton(count = 0, {run, noun = "tab", size = "sm"} = {}) {
    const b = /** @type {HTMLButtonElement & {setCount?: (n: number) => void}} */ (el("button", "ui-icon-button ui-overflow-button"));
    const n = el("span", "ui-overflow-n");
    b.type = "button"; b.dataset.size = size; b.setAttribute("aria-haspopup", "menu"); b.setAttribute("aria-expanded", "false");
    b.append(icon("chevrons"), n);
    b.setCount = c => { n.textContent = String(c); b.hidden = !c; const l = c + " more " + noun + (c === 1 ? "" : "s"); b.setAttribute("aria-label", l); b.title = l; };
    b.setCount(count);
    if (run) b.addEventListener("click", () => run(b));
    return b;
  }
  const SAFE_THUMB_URL = /^(?:data:image\/(?:png|jpeg|webp|gif|svg\+xml);|blob:)/i;
  /** A chip. With onToggle it is a toggle (aria-pressed); with onRemove it gets a remove button;
   *  optional icon (sprite id), thumb (safe data:image/ or blob: URL, or Node), onOpen (click action), and doc. */
  function chip(label, {pressed, onToggle, onRemove, onOpen, icon: iconName, thumb, title, invalid, doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const buttonRoot = !!onToggle || (!!onOpen && !onRemove);
    const c = el(buttonRoot ? "button" : "span", "ui-chip", null, d);
    let lead = null;
    if (thumb) {
      if (typeof thumb === "string") {
        if (SAFE_THUMB_URL.test(thumb)) {
          const img = /** @type {HTMLImageElement} */ (el("img", "ui-chip-thumb", null, d));
          img.src = thumb; img.alt = ""; img.width = 16; img.height = 16;
          lead = img;
        }
      } else if (thumb?.nodeType) {
        thumb.classList?.add("ui-chip-thumb");
        lead = thumb;
      }
    } else if (iconName) {
      lead = icon(iconName, d);
      lead.classList.add("ui-chip-icon");
    }
    // What opens is the chip itself, or a button in it beside the one that removes it.
    const act = /** @type {HTMLButtonElement} */ (onOpen && !buttonRoot ? el("button", "ui-chip-action", null, d) : c);
    if (act !== c) c.append(act);
    if (act.tagName === "BUTTON") act.type = "button";
    if (onOpen && !onToggle) act.addEventListener("click", () => onOpen(c));
    if (lead) act.append(lead);
    act.append(el("span", "ui-chip-label", label, d));
    if (title) c.title = title;
    if (invalid) c.dataset.invalid = "true";
    if (onToggle) {
      act.setAttribute("aria-pressed", String(!!pressed));
      act.addEventListener("click", () => {
        const on = act.getAttribute("aria-pressed") !== "true";
        act.setAttribute("aria-pressed", String(on)); onToggle(on, act);
      });
    } else if (pressed) c.classList.add("is-on");
    if (onRemove) {
      const x = /** @type {HTMLButtonElement} */ (el("button", "ui-chip-remove", "×", d));
      x.type = "button"; x.setAttribute("aria-label", "Remove " + label); x.title = "Remove";
      x.addEventListener("click", event => { event.stopPropagation(); onRemove(c); });
      c.append(x);
    }
    return c;
  }
  /** A wrapping row of chips. */
  const chips = (items, label) => { const n = el("div", "ui-chips"); if (label) { n.setAttribute("role", "group"); n.setAttribute("aria-label", label); } n.append(...items); return n; };
  /** A number beside a label. {strong:true} with tone "danger" gives the solid red count. */
  function count(n, {tone: toneName, strong, label} = {}) {
    const c = tone(el("span", "ui-count", String(n)), toneName);
    if (strong) c.dataset.strong = "";
    if (label) c.setAttribute("aria-label", label);
    return c;
  }
  /** A status dot; pulse adds a still halo for a live state (recording, connecting), size "sm" is 6 px. */
  function dot(toneName, {pulse, size, label, doc: targetDoc = doc} = {}) {
    const d = tone(el("span", "ui-dot", null, targetDoc || doc), toneName);
    if (pulse) d.dataset.pulse = "";
    if (size) d.dataset.size = size;
    if (label) { d.setAttribute("role", "img"); d.setAttribute("aria-label", label); } else d.setAttribute("aria-hidden", "true");
    return d;
  }
  /** An avatar: a person's initials or a monogram. hue 0-4 is an identity colour (a stable hash of the id);
   *  size sm (14 px) or lg (32 px); shape "square" for a monogram; state active, away or stale. */
  function avatar(text, {hue, size, shape, state, label} = {}) {
    const a = el("span", "ui-avatar", text);
    if (hue != null) a.dataset.hue = String(hue);
    if (size) a.dataset.size = size;
    if (shape) a.dataset.shape = shape;
    if (state) a.dataset.state = state;
    if (label) { a.setAttribute("role", "img"); a.setAttribute("aria-label", label); }
    return a;
  }
  /** A short label over artwork; put it inside the positioned artwork box. */
  const overlayLabel = text => el("span", "ui-overlay-label", text);
  /** A text field. type "number" gets the number width; unit adds the unit after it. short keeps a code of four
   *  characters or fewer (a revision letter, a prefix) in a short field instead of filling its column. */
  function field({type = "text", value = "", placeholder, label, unit, invalid, disabled, readOnly, short, onInput, doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const input = /** @type {HTMLInputElement} */ (el("input", "ui-field", null, d));
    input.type = type; input.value = String(value);
    if (short) input.dataset.short = "";
    if (placeholder) input.placeholder = placeholder;
    if (label) input.setAttribute("aria-label", label);
    if (invalid) input.setAttribute("aria-invalid", "true");
    if (disabled) input.disabled = true;
    if (readOnly) input.readOnly = true;
    if (onInput) input.addEventListener("input", () => onInput(input.value, input));
    if (!unit) return input;
    const row = el("span", "ui-field-measure", null, d);
    row.append(input, el("span", "ui-field-unit", unit, d));
    return row;
  }
  /** A field with one trailing control (an icon button, a button or a compact select) on the field's centre line:
   *  the field fills, the control keeps its width. run: what Enter in the field does, the button's own action. The row
   *  is then a form, as an edited number field answers Enter itself and reports it by submitting its form. */
  function fieldWith(fieldNode, control, {run} = {}) {
    const w = el(run ? "form" : "div", "ui-field-with");
    if (run) { w.noValidate = true; w.addEventListener("submit", e => { e.preventDefault(); run(); }); }
    w.append(fieldNode, control);
    return w;
  }
  let stepperUnits = 0;
  function stepNumeric(input, direction) {
    if (input.disabled || input.readOnly) return;
    const editing = input.type !== "number", N = globalThis.WaffleNumericFields;
    if (editing && N?.draft?.(input) && !Number.isFinite(Number(input.value))) {
      N.commitField(input).then(ok => { if (ok && input.isConnected) stepNumeric(input, direction); });
      return;
    }
    const d = docOf(input) || doc, w = winOf(d);
    const native = editing ? Object.assign(d.createElement("input"), {
      type: "number", min: input.min, max: input.max, step: input.step, value: input.value
    }) : input;
    const current = native.valueAsNumber, fallback = Number(input.dataset.defaultValue ?? 0);
    if (!Number.isFinite(current)) native.value = String(fallback);
    if (native.step === "any") {
      const increment = Number(input.dataset.increment) || 1;
      const lo = input.min === "" ? -Infinity : Number(input.min), hi = input.max === "" ? Infinity : Number(input.max);
      const next = Number((native.valueAsNumber + direction * increment).toPrecision(12));
      native.value = String(Math.max(lo, Math.min(hi, next)));
    } else if (direction > 0) native.stepUp();
    else native.stepDown();
    if (editing) input.value = native.value;
    input.dispatchEvent(new Event("input", {bubbles: true}));
    input.dispatchEvent(new Event("change", {bubbles: true}));
  }
  /** A numeric stepper: .ui-stepper holding .ui-stepper-value (number input + optional unit) and
   *  centred − / + .ui-stepper-button controls. Returns the wrapper with .input, .decrease, .increase. */
  function stepper({value = "", min, max, step = "1", increment, defaultValue, unit, label, placeholder,
    invalid, disabled, readOnly, onInput, onChange} = {}) {
    const input = /** @type {HTMLInputElement} */ (el("input", "ui-field"));
    input.type = "number"; input.value = String(value);
    if (min != null) input.min = String(min);
    if (max != null) input.max = String(max);
    if (step != null) input.step = String(step);
    if (increment != null) input.dataset.increment = String(increment);
    if (defaultValue != null) input.dataset.defaultValue = String(defaultValue);
    if (placeholder != null) input.placeholder = String(placeholder);
    if (label) input.setAttribute("aria-label", label);
    if (invalid) input.setAttribute("aria-invalid", "true");
    if (disabled) input.disabled = true;
    if (readOnly) input.readOnly = true;
    if (onInput) input.addEventListener("input", () => onInput(input.value, input), true);
    if (onChange) input.addEventListener("change", () => onChange(input.value, input));
    return adoptStepper(input, {unit, label});
  }
  /** Wrap an existing numeric input in .ui-stepper with optional unit and − / + buttons. */
  function adoptStepper(input, {unit, label, boxClass = "", valueClass = "", buttonClass = ""} = {}) {
    const d = docOf(input) || doc, w = winOf(d);
    const nativeLabel = () => {
      const labeled = input.labels?.[0]?.cloneNode(true);
      if (!labeled) return "";
      for (const child of labeled.querySelectorAll("input,select,textarea,button,.ui-field-unit")) child.remove();
      return labeled.textContent.trim();
    };
    const name = label || input.getAttribute("aria-label") || nativeLabel();
    const box = el("span", ("ui-stepper " + boxClass).trim(), null, d);
    const value = el("span", ("ui-stepper-value " + valueClass).trim(), null, d);
    if (input.parentNode) input.replaceWith(box);
    value.append(input);
    if (unit) {
      const unitNode = typeof unit === "string" ? el("span", "ui-field-unit", unit, d) : unit;
      unitNode.classList.add("ui-field-unit");
      if (!unitNode.id) unitNode.id = input.id ? input.id + "-unit" : "ui-stepper-unit-" + ++stepperUnits;
      const described = (input.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
      if (!described.includes(unitNode.id)) input.setAttribute("aria-describedby", [unitNode.id, ...described].join(" "));
      value.append(unitNode);
    }
    box.append(value);
    const buttons = [[-1, "minus", "Decrease"], [1, "plus", "Increase"]].map(([direction, iconName, action]) => {
      const b = G.WaffleUI.nativeButton(null, () => stepNumeric(input, direction),
        ("ui-stepper-button " + buttonClass).trim(), null, {
          variant: "quiet",
          ariaLabel: name ? action + " " + name : action,
          disabled: input.disabled || input.readOnly,
          doc: d
        });
      b.append(icon(String(iconName), d));
      box.append(b);
      return b;
    });
    const syncDisabled = () => {
      const locked = input.disabled || input.readOnly;
      for (const b of buttons) b.disabled = locked;
    };
    for (const prop of ["disabled", "readOnly"]) {
      const desc = Object.getOwnPropertyDescriptor(w.HTMLInputElement?.prototype || G.HTMLInputElement?.prototype || {}, prop);
      if (desc?.get && desc?.set) {
        Object.defineProperty(input, prop, {
          configurable: true,
          get() { return desc.get.call(this); },
          set(v) { desc.set.call(this, v); syncDisabled(); }
        });
      }
    }
    // The observer is referenced only from the node it observes, so it is collected with it, and it
    // keeps observing after adoptNode moves the field into a torn-off window's document.
    if (typeof G.MutationObserver === "function") new G.MutationObserver(syncDisabled).observe(input, {attributes: true, attributeFilter: ["disabled", "readonly"]});
    input.addEventListener("keydown", event => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || input.disabled || input.readOnly) return;
      if (event.key === "Enter") { input.dispatchEvent(new (winOf(input)?.Event || Event)("change", {bubbles: true})); return; }
      const direction = ({"+": 1, "-": -1, ArrowUp: 1, ArrowDown: -1})[event.key];
      const operator = event.key === "+" || event.key === "-";
      const allowsNegative = input.min === "" || Number(input.min) < 0;
      if (!direction || operator && globalThis.WaffleNumericFields?.draft?.(input) ||
        event.key === "-" && allowsNegative) return;
      event.preventDefault(); stepNumeric(input, direction);
    });
    return Object.assign(box, {input, decrease: buttons[0], increase: buttons[1]});
  }
  /** Nullable engineering number. Blank stays null, explicit zero stays 0, and the callback runs from onchange.
   *  length: the unit a length is shown and typed in ("mil"); the value and the callback stay in mm. */
  function nullableNumber(value, onValue, {label, unit, length, min, placeholder, doc: targetDoc} = {}) {
    const U = G.Waffle?.units, input = field({type: "number", value: value == null ? "" : length ? U.value(value, length) : value, placeholder, label, doc: targetDoc});
    input.step = "any";
    if (min != null) input.min = min;
    if (length || unit) input.dataset.numericUnit = length || unit;
    input.onchange = () => onValue(input.value === "" ? null : length ? U.toMm(+input.value, length) : +input.value);
    return input;
  }
  /** Tool-panel (.ui-tool-*) label and visible unit. A preset numericUnit is left in place. */
  function analysisField(label, input, unit, cls, {doc: targetDoc} = {}) {
    const d = targetDoc || docOf(input) || doc;
    const row = el("label", "ui-tool-field" + (cls ? " " + cls : ""), null, d);
    row.append(el("span", "ui-tool-label", label, d), input);
    if (input.type === "number" && unit && input.dataset.numericUnit == null)
      input.dataset.numericUnit = ({"W/m²K":"W/m²/K","W/m·K":"W/m/K","°C rise":"Δ°C","k":"","M":""})[unit] ?? unit;
    if (unit) row.append(el("span", "ui-tool-unit", unit, d));
    return row;
  }
  /** A dropdown: a native single-line <select>; WaffleSelectPopup opens its list. */
  function select(options, {value, label, onChange, disabled, native, doc: d} = {}) {
    const s = /** @type {HTMLSelectElement} */ (el("select", native ? null : "ui-field", null, d));
    for (const o of options) {
      const [v, text] = Array.isArray(o) ? o : [o, o];
      const opt = /** @type {HTMLOptionElement} */ (el("option", null, String(text), d)); opt.value = String(v); s.append(opt);
    }
    if (value != null) s.value = String(value);
    if (label) s.setAttribute("aria-label", label);
    if (disabled) s.disabled = true;
    if (onChange) s.addEventListener("change", () => onChange(s.value, s));
    return s;
  }
  /** label.ui-switch-row > text + input.ui-switch[role=switch]. The knob animates over --motion-toggle.
   *  hideLabel names the switch by aria-label only, for a switch beside its caption (a row's meta). */
  function switchRow(label, {checked, onChange, disabled, locked, hideLabel} = {}) {
    const row = el("label", "ui-switch-row"), input = /** @type {HTMLInputElement} */ (el("input", "ui-switch"));
    input.type = "checkbox"; input.setAttribute("role", "switch"); input.checked = !!checked;
    if (disabled || locked) input.disabled = true;
    // locked: a reason string (or true) for a setting something else controls; the knob shows a lock.
    if (locked) { row.dataset.locked = ""; if (typeof locked === "string") { row.title = locked; input.setAttribute("aria-description", locked); } }
    if (onChange) input.addEventListener("change", () => onChange(input.checked, input));
    if (hideLabel) { input.setAttribute("aria-label", label); row.append(input); } else row.append(el("span", null, label), input);
    return row;
  }
  // A checkbox or radio option's text. With a detail (a sentence under the label) or a meta (a badge or swatch at the
  // row's end) the label and its detail share .ui-option-text, and the box sits on the label's line.
  function optionText(row, label, detail, meta) {
    if (detail == null && meta == null) { row.append(el("span", null, String(label))); return; }
    const text = el("span", "ui-option-text");
    text.append(el("span", null, String(label)));
    if (detail != null) { text.append(el("span", "ui-row-detail", detail)); row.dataset.detail = ""; }
    row.append(text);
    if (meta != null) row.append(typeof meta === "string" ? el("span", "ui-row-meta", meta) : meta);
  }
  /** label.ui-checkbox-row > input.ui-checkbox + text; detail adds a muted sentence under the label, meta a badge or
   *  swatch at the row's end. hideLabel names the box by aria-label only, for a box in a column or beside its caption. */
  function checkbox(label, {checked, indeterminate, onChange, disabled, detail, meta, hideLabel} = {}) {
    const row = el("label", "ui-checkbox-row"), input = /** @type {HTMLInputElement} */ (el("input", "ui-checkbox"));
    input.type = "checkbox"; input.checked = !!checked; input.indeterminate = !!indeterminate;
    if (disabled) input.disabled = true;
    if (onChange) input.addEventListener("change", () => onChange(input.checked, input));
    row.append(input);
    if (hideLabel) input.setAttribute("aria-label", label); else optionText(row, label, detail, meta);
    return row;
  }
  // The sliders of one form end together: before they paint, each output takes the width of the form's widest value.
  function alignSliders(row) {
    const form = row.closest("dialog,.ui-tool-surface,.ui-popover,#inspector");
    if (!form) return;
    const rows = /** @type {HTMLElement[]} */ ([...form.querySelectorAll(".ui-slider-row")]);
    const width = Math.max(...rows.map(r => parseInt(r.style.getPropertyValue("--ui-slider-output"))));
    for (const r of rows) r.style.setProperty("--ui-slider-output", width + "ch");
  }
  /** A range slider: input.ui-slider[type=range] with a 4 px track and 14 px primary thumb. output shows its value
   *  beside it (true, or a function that formats the number): the node is then .ui-slider-row, with .input. */
  function slider({value = 0, min = 0, max = 100, step = 1, label, disabled, output, onInput, onChange} = {}) {
    const input = /** @type {HTMLInputElement} */ (el("input", "ui-slider"));
    input.type = "range"; input.min = String(min); input.max = String(max); input.step = String(step); input.value = String(value);
    if (label) input.setAttribute("aria-label", label);
    if (disabled) input.disabled = true;
    if (onInput) input.addEventListener("input", () => onInput(Number(input.value), input));
    if (onChange) input.addEventListener("change", () => onChange(Number(input.value), input));
    if (!output) return input;
    const row = el("div", "ui-slider-row"), out = /** @type {HTMLOutputElement} */ (el("output"));
    const text = v => String(typeof output === "function" ? output(v) : v);
    const show = () => { out.value = text(Number(input.value)); };
    input.addEventListener("input", show);
    show();
    // The output holds its widest value (the range's ends, plus 1ch for letters wider than a digit), so the track never
    // moves as the value changes and "100 %" or "100 mm" never overflows.
    row.style.setProperty("--ui-slider-output", Math.max(text(min).length, text(max).length) + 1 + "ch");
    row.append(input, out);
    requestAnimationFrame(() => alignSliders(row));
    return Object.assign(row, {input});
  }
  /** A compact color picker well matching field height and control radius. empty draws "No colour": the well with no
   *  fill and a dashed edge, until a colour is picked. */
  function colorWell({value = "#2563eb", label, disabled, empty, onInput, onChange} = {}) {
    const input = /** @type {HTMLInputElement} */ (el("input", "ui-color-well"));
    input.type = "color"; input.value = String(value);
    if (empty) { input.dataset.empty = ""; input.addEventListener("input", () => delete input.dataset.empty, {once: true}); }
    if (label) input.setAttribute("aria-label", label);
    if (disabled) input.disabled = true;
    if (onInput) input.addEventListener("input", () => onInput(input.value, input));
    if (onChange) input.addEventListener("change", () => onChange(input.value, input));
    return input;
  }
  let groups = 0;
  /** A radio group: fieldset.ui-radio-group of label.ui-radio-row > input.ui-radio. Each option is a value,
   *  [value, label, disabled], or {value, label, detail, meta, disabled} for an option that needs a sentence. */
  function radioGroup(options, {value, label, onChange, name = "ui-radio-" + ++groups} = {}) {
    const g = el("fieldset", "ui-radio-group");
    if (label) g.append(el("legend", "visually-hidden", label));
    for (const o of options) {
      const {value: v, label: text = v, detail, meta, disabled} = Array.isArray(o) ? {value: o[0], label: o[1], disabled: o[2]}
        : o && typeof o === "object" ? o : {value: o};
      const row = el("label", "ui-radio-row"), input = /** @type {HTMLInputElement} */ (el("input", "ui-radio"));
      input.type = "radio"; input.name = name; input.value = String(v); input.checked = String(v) === String(value);
      if (disabled) input.disabled = true;
      if (onChange) input.addEventListener("change", () => input.checked && onChange(input.value, input));
      row.append(input);
      optionText(row, text, detail, meta);
      g.append(row);
    }
    return g;
  }
  /** A segmented control: one of two to five short options, a radio group (role=radiogroup of button[role=radio]
   *  with aria-checked). It is one tab stop, the chosen segment; arrows, Home and End move the choice
   *  (shell/ui/dialog.js, the keyboard model every group of choices shares, on every document). The node's
   *  select(value) chooses from code without onChange. Each option may be a string, [value, label] or
   *  [value, label, {tone, strong}]. */
  function segmented(options, {value, label, onChange, size} = {}) {
    const g = el("div", "ui-segmented");
    g.setAttribute("role", "radiogroup"); if (label) g.setAttribute("aria-label", label);
    const buttons = options.map(o => {
      const [v, text, meta] = Array.isArray(o) ? o : [o, o, null];
      const b = /** @type {HTMLButtonElement} */ (el("button", "ui-segment", String(text)));
      b.type = "button"; b.value = String(v); b.setAttribute("role", "radio");
      if (size) b.dataset.size = size;
      if (meta && typeof meta === "object") {
        if (meta.tone) b.dataset.tone = meta.tone;
        if (meta.strong) b.dataset.strong = "";
      } else if (typeof meta === "string") b.dataset.tone = meta;
      b.addEventListener("click", () => { choose(b.value); onChange?.(b.value, b); });
      return b;
    });
    // The chosen segment is the tab stop; with none chosen, the first.
    const choose = chosen => {
      const on = buttons.find(b => b.value === String(chosen));
      for (const b of buttons) { b.setAttribute("aria-checked", String(b === on)); b.tabIndex = b === (on || buttons[0]) ? 0 : -1; }
    };
    choose(value);
    g.append(...buttons);
    /** @type {any} */ (g).select = v => choose(v);
    return g;
  }
  /** Tabs: a .ui-tabs tablist of .ui-tab buttons with a roving tabindex. strip: the filled band with a hairline.
   *  The node's select(value) selects a tab from code. */
  let tabIds = 0;
  function tabs(items, {value, label, onChange, strip, boxed, panel} = {}) {
    const list = el("div", "ui-tabs"), base = "ui-tabs-" + ++tabIds;
    if (strip) list.dataset.strip = "";
    if (boxed) list.dataset.boxed = "";
    list.setAttribute("role", "tablist"); if (label) list.setAttribute("aria-label", label);
    const buttons = items.map((o, i) => {
      const [v, text] = Array.isArray(o) ? o : [o, o];
      const b = /** @type {HTMLButtonElement} */ (el("button", "ui-tab", String(text)));
      b.type = "button"; b.value = String(v); b.setAttribute("role", "tab");
      if (panel) { b.id = base + "-" + i; b.setAttribute("aria-controls", panel.id ||= base + "-panel"); }
      const on = String(v) === String(value);
      b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
      b.addEventListener("click", () => {
        list.select(b.value);
        onChange?.(b.value, b);
      });
      return b;
    });
    list.append(...buttons);
    // From code (another view opens the page on a tab): no onChange.
    list.select = value => {
      for (const b of buttons) {
        const on = b.value === String(value); b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
        if (on && panel) panel.setAttribute("aria-labelledby", b.id);
      }
    };
    if (panel) { panel.setAttribute("role", "tabpanel"); list.select(value); }
    return list;
  }
  /** A search field: magnifier, native search input, optional match count and a clear button.
   *  The node carries .input and .setCount(text); an empty text hides the count. */
  function search({placeholder = "Search", label, value = "", onInput, count: matches} = {}) {
    const input = /** @type {HTMLInputElement} */ (el("input", "ui-field"));
    input.placeholder = placeholder; input.value = value;
    return adoptSearch(input, {label: label || placeholder, onInput, count: matches});
  }
  /** Upgrade an existing input (static markup) to the library search field, in place: it is wrapped in
   *  .ui-search (or keeps its .ui-search parent) and gains the magnifier, the clear button and, with
   *  count, a match count. Idempotent. Escape clears the text first and only then reaches the surface. */
  function adoptSearch(input, {label, onInput, count: matches} = {}) {
    const d = docOf(input) || doc;
    let wrap = /** @type {HTMLElement & {input?:HTMLInputElement, setCount?:(text:any)=>void}} */ (input.parentElement);
    if (wrap?.matches?.(".ui-search") && wrap.setCount) { if (matches != null) wrap.setCount(matches); return wrap; }
    if (!wrap?.matches?.(".ui-search")) { const w = el("div", "ui-search", null, d); input.replaceWith(w); w.append(input); wrap = w; }
    input.classList.add("ui-field"); input.type = "search";
    if (label && !input.hasAttribute("aria-label") && !input.labels?.length) input.setAttribute("aria-label", label);
    if (!wrap.querySelector(":scope > .icon")) wrap.prepend(icon("search", d));
    // Static markup may already hold the count; the clear button is always the kit's (it needs the handler).
    const out = wrap.querySelector(":scope > .ui-search-count") || el("span", "ui-search-count", null, d);
    out.setAttribute("aria-live", "polite");
    const clear = iconButton("close", "Clear search", {size: "sm", doc: d, run: () => {
      input.value = ""; input.dispatchEvent(new (winOf(input).Event || Event)("input", {bubbles: true})); input.focus();
    }});
    // Panels side by side each have a search: the button says which it clears.
    const field = input.getAttribute("aria-label") || input.labels?.[0]?.textContent.trim() || input.placeholder;
    if (field) clear.setAttribute("aria-label", "Clear search, " + field);
    clear.classList.add("ui-search-clear");
    wrap.querySelector(":scope > .ui-search-clear")?.remove();
    wrap.append(out, clear);
    const setCount = text => {
      out.textContent = text == null ? "" : String(text);
      wrap.style.setProperty("--ui-search-count-w", out.textContent.length + "ch");
    };
    setCount(matches ?? (out.textContent || null));
    if (onInput) input.addEventListener("input", () => onInput(input.value, input));
    input.addEventListener("keydown", event => { if (event.key === "Escape" && input.value && !event.isComposing) { event.stopPropagation(); event.preventDefault(); clear.click(); } });
    return Object.assign(wrap, {input, setCount});
  }
  /** A section: heading row with its actions, hairline, then the content. collapsible makes the head a disclosure
   *  (details.ui-section, open unless open:false); foot holds small buttons that act on the selected rows of the list
   *  or table above them (.ui-section-foot). */
  function section(title, {actions = [], count: total, note, quiet, level = 3, collapsible, open = true, foot = []} = {}, ...content) {
    const s = el(collapsible ? "details" : "section", "ui-section");
    const head = el(collapsible ? "summary" : "div", "ui-section-head" + (collapsible ? " ui-disclosure-marker" : "")), h = el("h" + level, "ui-section-title", title);
    if (collapsible) {
      /** @type {HTMLDetailsElement} */ (s).open = open;
      G.WaffleUI.labelBy(h, s, head);
    }
    if (quiet) head.dataset.quiet = "";
    head.append(h);
    if (total != null) h.append(" ", isEl(total) ? total : count(total));
    if (actions.length) { const a = el("div", "ui-section-actions"); a.append(...actions); head.append(a); }
    s.append(head);
    if (note) s.append(el("p", "ui-section-note", note));
    s.append(...content);
    G.WaffleUI.nameTables(s, h);
    if (foot.length) { const f = el("div", "ui-section-foot"); f.append(...foot); s.append(f); }
    return s;
  }
  let propertyIds = 0;
  /** A property row: caption and value or control. A string value is read-only text (one line with clip; cut short,
   *  its full text is the tooltip, tooltip.js). A field (with or without its unit) makes the row its label.
   *  help is one sentence about the field, under it in the value column (an error takes its place); top keeps the
   *  caption on the first line of a value that stacks several; headline and code are faces of a read-only value. */
  function propRow(caption, value, {error, help, stacked, clip, top, headline, code} = {}) {
    const control = typeof value === "string" ? el("span", "ui-prop-value ui-selectable", value) : value;
    const row = el(isEl(control) && control.matches("input,select,textarea,.ui-field-measure") ? "label" : "div", "ui-prop-row");
    if (stacked) row.dataset.stacked = "";
    if (clip) row.dataset.clip = "";
    if (top) row.dataset.top = "";
    if (typeof value === "string" && headline) control.dataset.headline = "";
    if (typeof value === "string" && code) control.dataset.code = "";
    // A checkbox has its own label. Associate the caption too, without nesting labels.
    const check = caption && isEl(control) && control.matches(".ui-checkbox-row") && control.querySelector("input");
    const name = el(check ? "label" : "span", null, caption);
    if (check) name.setAttribute("for", check.id ||= "ui-property-" + ++propertyIds);
    row.append(name, control);
    const note = error ? el("span", "ui-prop-error", error) : help ? el("span", "ui-prop-help", help) : null;
    if (error) control.setAttribute?.("aria-invalid", "true");
    // The note goes where the segments go: beside the caption, or under it where they need the whole row (components.css).
    if (note && isEl(control) && control.matches(".ui-segmented")) { const box = el("div", "ui-segmented-help"); control.dataset.fill = ""; control.replaceWith(box); box.append(control, note); }
    else if (note) row.append(note);
    return row;
  }
  /** A hairline-separated settings group with a heading, optional quiet buttons on its heading row and intro note. */
  function settingGroup(title, {actions = [], note, level = 3} = {}, ...rows) {
    const sec = el("section", "ui-settings-group");
    const h = el("h" + level, "ui-settings-group-title", title);
    if (actions.length) {
      const head = el("div", "ui-settings-group-head"), box = el("div", "ui-section-actions");
      box.append(...actions);
      head.append(h, box);
      sec.append(head);
    } else sec.append(h);
    if (note) sec.append(el("p", "ui-settings-note", note));
    sec.append(...rows);
    return sec;
  }
  /** A settings row: caption + optional help on the start side, trailing control on the end side,
   *  optional modified dot and hover-revealed quiet Reset button. badge puts a state badge after the caption ([text,
   *  tone] or a node); the control column fits a lone switch, checkbox or button, and any control with fit; depends
   *  indents a row that applies only when the row above is on; stack puts a field and its button (control: [field,
   *  button]) under each other. */
  function settingRow(caption, control, {id, help, modified, onReset, badge: mark, fit, depends, stack} = {}) {
    const row = el("div", "ui-settings-row");
    if (modified) row.dataset.modified = "";
    if (fit ?? (isEl(control) && control.matches(".ui-switch-row,.ui-checkbox,.ui-checkbox-row,.ui-button"))) row.dataset.fit = "";
    if (depends) row.dataset.depends = "";
    const label = el(id ? "label" : "span", "ui-settings-label", caption);
    if (id) label.setAttribute("for", id);
    if (mark) label.append(Array.isArray(mark) ? badge(mark[0], mark[1]) : mark);
    row.append(label);
    if (help) row.append(el("span", "ui-settings-help", help));
    if (control) {
      const slot = el("div", "ui-settings-control");
      if (stack) slot.dataset.stack = "";
      slot.append(...[].concat(control));
      row.append(slot);
    } else row.dataset.note = "";
    if (onReset) {
      const rst = button("Reset", {variant: "quiet", size: "sm", run: onReset});
      rst.classList.add("ui-settings-reset");
      rst.setAttribute("aria-label", "Reset " + caption);
      if (!modified) rst.hidden = true;
      row.append(rst);
      return Object.assign(row, {
        setModified(on) {
          if (on) row.dataset.modified = ""; else delete row.dataset.modified;
          rst.hidden = !on;
        }
      });
    }
    return row;
  }
  // A row the focus can come back to (after its menu, after naming it): a div row takes tabindex -1, so focus never
  // falls to the document body, outside the dialog. A row the list already makes focusable keeps its tabindex.
  const focusable = r => { if (r.tagName !== "BUTTON" && !r.hasAttribute("tabindex")) r.tabIndex = -1; return r; };
  // A row's context menu: a right-click or a touch hold (the contextmenu event) opens it at the pointer, the menu key or
  // Shift+F10 under the row, through WaffleContextMenu.popup, which hands the focus back to the row.
  function rowMenu(r, menu, heading) {
    const open = (event, pointer) => {
      event.preventDefault();
      const box = r.getBoundingClientRect(), x = pointer ? event.clientX : box.left + 8, y = pointer ? event.clientY : box.bottom;
      G.WaffleLazy.need("WaffleContextMenu").then(m => m.popup({host: G.WaffleNavHost}, typeof menu === "function" ? menu() : menu, heading, x, y, r, {pointer}),
        error => G.WaffleNavHost.info(error.message));
    };
    focusable(r);
    r.addEventListener("contextmenu", event => open(event, true));
    r.addEventListener("keydown", event => {
      if (!event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) open(event, false);
    });
  }
  /** A list row. Pass selected for the selection fill, checked for a radio-like choice (role "radio",
   *  aria-checked), depth/expanded for a tree row. press marks a row whose run is a command (its title in the
   *  accent ink), not a choice. menu gives the row a context menu (the entries of WaffleContextMenu.dropdown, or a
   *  function that returns them), headed by its title: Rename, Duplicate, Delete live there, not as glyphs. lead puts a
   *  checkbox or a status dot in the icon's place (the row's one leading item), at its own size. */
  function row({title, detail, icon: iconName, lead, meta, actions = [], selected, checked, current, depth, expanded, state, role = "option", reveal = true, run, press, menu, doc: d} = {}) {
    const tree = depth != null || expanded != null;
    const r = el(run ? "button" : "div", "ui-row" + (tree ? " ui-tree-row" : ""), null, d);
    if (run) { /** @type {HTMLButtonElement} */ (r).type = "button"; r.addEventListener("click", run); }
    else if (role) r.setAttribute("role", tree ? "treeitem" : role);
    if (press) r.dataset.press = "";
    if (menu) rowMenu(r, menu, title);
    if (depth) r.style.setProperty("--ui-depth", String(depth));
    if (expanded != null) r.setAttribute("aria-expanded", String(!!expanded));
    if (selected != null) r.setAttribute(run ? "aria-pressed" : "aria-selected", String(!!selected));
    if (current) r.setAttribute("aria-current", "true");
    if (checked != null) { r.setAttribute("role", "radio"); r.setAttribute("aria-checked", String(!!checked)); }
    if (state) r.dataset.state = state;
    if (tree) r.append(el("span", "ui-disclosure", null, d));
    if (lead) { lead.classList.add("ui-row-icon", "ui-row-lead"); r.append(lead); }
    else if (iconName) { const i = typeof iconName === "string" ? icon(iconName, d) : iconName; i.classList.add("ui-row-icon"); r.append(i); }
    const text = el("span", "ui-row-text", null, d);
    text.append(el("span", "ui-row-title", title, d));
    if (detail) text.append(el("span", "ui-row-detail", detail, d));
    r.append(text);
    if (meta != null) r.append(typeof meta === "string" ? el("span", "ui-row-meta", meta, d) : meta);
    if (actions.length) { const a = el("span", "ui-row-actions", null, d); if (reveal) a.dataset.reveal = reveal === "hover" ? reveal : ""; a.append(...actions); r.append(a); }
    return r;
  }
  /** Edit a list row's name in place: its title becomes a field holding value (the title by default), its text
   *  selected. Enter, or leaving the field, commits a name; Escape, or an empty name, cancels. validate(name) returns
   *  why a name is refused (taken, too long): Enter then keeps the field open, invalid, with the reason as its tooltip
   *  and description, and leaving it cancels. Resolves with the name, or null on cancel; the row gets its title back
   *  (the name, or the old title) and the focus. New item: append a K.row for it, name it, remove it on null. */
  let nameErrors = 0;
  function nameRow(row, {value, label, validate} = {}) {
    const title = row.querySelector(":scope > .ui-row-text > .ui-row-title"), before = title.textContent;
    const input = /** @type {HTMLInputElement} */ (field({value: value ?? before, label, doc: docOf(row) || doc}));
    focusable(row).dataset.editing = "";
    title.replaceWith(input);
    input.focus(); input.select();
    // Leaving the field keeps the name, but a press on the dialog's Close or Cancel is no answer: it comes before the blur.
    const dialog = row.closest("dialog");
    const leave = event => { if (event.target.closest?.("[data-ui-dismiss],.ui-close")) close(null); };
    let close;
    dialog?.addEventListener("pointerdown", leave, true);
    return new Promise(resolve => {
      let open = true;
      close = name => {
        if (!open) return;
        open = false;
        dialog?.removeEventListener("pointerdown", leave, true);
        title.textContent = name ?? before;
        input.replaceWith(title);
        line?.remove();
        delete row.dataset.editing;
        if (row.isConnected) row.focus({preventScroll: true});
        resolve(name);
      };
      // A refused name shows why on the field's error line, under the field inside the row, while the field is open
      // (STANDARD: an error about one field takes its error line); the row grows by that line and shrinks back.
      let line = null;
      const refuse = why => {
        input.setAttribute("aria-invalid", "true");
        line ||= el("span", "ui-prop-error", null, docOf(row) || doc);
        line.id ||= "ui-name-error-" + ++nameErrors;
        line.textContent = why; input.after(line); input.setAttribute("aria-describedby", line.id);
      };
      const commit = keepOpen => {
        const name = input.value.trim(), why = name && validate?.(name);
        if (!name || !why) close(name || null);
        else if (keepOpen) refuse(why);
        else close(null);
      };
      input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); input.removeAttribute("aria-describedby"); line?.remove(); });
      // Keys and presses stay in the field: the list's own keys (arrows, type-ahead) and the row's selection wait.
      input.addEventListener("keydown", event => {
        event.stopPropagation();
        if ((event.key !== "Enter" && event.key !== "Escape") || event.isComposing) return;
        event.preventDefault(); // neither the dialog's default action nor its dismiss
        if (event.key === "Enter") commit(true); else close(null);
      });
      for (const type of ["click", "pointerdown", "dblclick"]) input.addEventListener(type, event => event.stopPropagation());
      // A list drawn again takes the field away: that is no answer, so it cancels. (Its blur comes before it is gone.)
      input.addEventListener("blur", () => queueMicrotask(() => { if (input.isConnected) commit(false); else close(null); }));
    });
  }
  /** A list container for rows (listbox or tree). It lends its rows its columns (data-columns), so their meta and
   *  actions line up. fixed gives a picker's list its fixed height of eight rows, which scrolls inside the dialog's body. */
  function list(rows, {label, role = "listbox", fixed, onSelect, search, multi, followFocus, doc: d} = {}) {
    if (multi && role !== "listbox") throw Error(`K.list "${label || ""}": multi needs role listbox.`);
    const l = el("div", "ui-list", null, d); l.setAttribute("role", role); if (label) l.setAttribute("aria-label", label);
    l.dataset.columns = "";
    if (fixed) l.dataset.fixed = "";
    if (multi) l.setAttribute("aria-multiselectable", "true");
    l.append(...rows);
    if (role === "listbox" || role === "radiogroup") choices(l, {onSelect, search, multi, followFocus});
    return l;
  }
  /* The keyboard model of a K.list of choices (role listbox or radiogroup; a list, a tree or a group keeps its own).
     The list is one tab stop: the selected (checked) row, else the first; only that row's actions take Tab, and
     leaving the list puts the stop back on the selected row. Rows added or removed later join the order.
       - radiogroup (rows K.row({checked})): ↑/↓ wrap, Home, End move the choice as native radios do, by clicking the
         row, so its run or press fires as a click's; Space chooses the focused row. A click checks the row.
       - listbox: ↑/↓, Home, End move the focus; Enter or Space activates the row as a click does. With onSelect
         (a picker), a click or that key picks the row: aria-selected moves to it and onSelect(row) runs.
       - listbox, multi (aria-multiselectable), as a native <select multiple> (main's choosers): ↑/↓, Home, End
         select that row alone; Shift extends the range from the anchor; Ctrl or ⌘ with them moves the focus only;
         Space toggles the focused row; Ctrl or ⌘+A selects all. A click selects the row alone, Shift+click the
         range, Ctrl or ⌘+click toggles. onSelect(rows) gets the selected rows after each change.
     The keys are read on the document, after the list's and the rows' own handlers: a feature that handles a key
     itself (it calls preventDefault) keeps it, so the two never both step. A list the caller makes focusable itself
     (tabindex on the list, an active-descendant list) and a reorderable list (K.reorderable owns ↑/↓ there) keep
     their own keys and tab stops. A row being named (K.nameRow) keeps its keys in its field; keys on a row's own
     controls are theirs; the context-menu key still opens a row's menu. No type-ahead: no library list has one.
     search: ArrowDown hands the focus in, typing returns to the field. followFocus picks as the arrows move. */
  const keyedLists = new WeakMap();
  function choices(l, {onSelect, search, multi, followFocus}) {
    l.dataset.keys = "";
    if (onSelect && !multi) l.dataset.select = "";
    const radio = l.getAttribute("role") === "radiogroup", state = radio ? "aria-checked" : "aria-selected";
    const items = () => [...l.children].filter(r => r.matches(radio ? "[role=radio]" : "[role=option]") && r.getAttribute("aria-disabled") !== "true");
    const stop = () => items().find(r => r.getAttribute(state) === "true") || items()[0];
    const own = () => l.hasAttribute("tabindex") || "reorder" in l.dataset;
    // The tab stop, and its row's own actions: Tab goes from the row to its actions and then out of the list.
    // Written only when it changes: settle() runs from the list's own mutation observer, and a DOM that reports an
    // attribute write there (the node suites' one does) would otherwise call it again without end.
    const tab = (n, v) => { if (n.getAttribute("tabindex") !== String(v)) /** @type {HTMLElement} */ (n).tabIndex = v; };
    const settle = (at = stop()) => { if (own()) return; for (const r of items()) { tab(r, r === at ? 0 : -1);
      for (const c of r.querySelectorAll(".ui-row-actions :is(button,a,input,select)")) tab(c, r === at ? 0 : -1); } };
    let anchor = null;
    const selected = () => items().filter(r => r.getAttribute("aria-selected") === "true");
    // Multi: set the selection to rows, keep the anchor, tell the caller.
    const selectRows = (rows, keepAnchor) => {
      for (const r of items()) r.setAttribute("aria-selected", String(rows.includes(r)));
      if (!keepAnchor) anchor = rows.at(-1) || null;
      onSelect?.(selected());
    };
    const range = to => { const all = items(), from = all.includes(anchor) ? all.indexOf(anchor) : all.indexOf(to), i = all.indexOf(to);
      return all.slice(Math.min(from, i), Math.max(from, i) + 1); };
    const toggle = r => { r.setAttribute("aria-selected", String(r.getAttribute("aria-selected") !== "true")); anchor = r; onSelect?.(selected()); };
    const pick = r => {
      if (radio) { for (const o of items()) o.setAttribute("aria-checked", String(o === r)); return; }
      if (multi || !onSelect) return;
      for (const o of items()) o.setAttribute("aria-selected", String(o === r));
      onSelect(r);
    };
    keyedLists.set(l, {items, radio, state, multi, search, followFocus, settle, selectRows, range, toggle});
    l.addEventListener("focusin", e => { const r = /** @type {Element} */ (e.target).closest?.("[role=option],[role=radio]"); if (r?.parentElement === l) settle(r); });
    l.addEventListener("focusout", e => { if (!l.contains(/** @type {Node} */ (e.relatedTarget))) settle(); });
    l.addEventListener("click", e => {
      const target = /** @type {Element} */ (e.target), r = target.closest?.("[role=option],[role=radio]"), inner = target.closest?.("button,input,select,a");
      // A click on a control inside the row (a row action) is that control's, not a pick.
      if (!r || r.parentElement !== l || r.getAttribute("aria-disabled") === "true" || (inner && inner !== r) || !items().includes(r)) return;
      const me = /** @type {MouseEvent} */ (e);
      if (multi) {
        if (me.shiftKey) selectRows(range(r), true);
        else if (me.ctrlKey || me.metaKey) toggle(r);
        else selectRows([r]);
      } else pick(r);
      if (r.isConnected) { settle(r); r.focus(); }
    });
    if (typeof G.MutationObserver === "function") new G.MutationObserver(() => settle()).observe(l, {childList:true});
    settle();
    search?.addEventListener("keydown", e => { if (e.key === "ArrowDown" && !e.altKey) { const at = stop(); if (at) { e.preventDefault(); at.focus(); } } });
  }
  function onListKey(e) {
    if (e.defaultPrevented || e.isComposing || e.altKey) return;
    const row = /** @type {HTMLElement} */ (e.target), l = row.parentElement, api = l && keyedLists.get(l);
    if (!api || !row.matches?.("[role=option],[role=radio]") || l.hasAttribute("tabindex") || "reorder" in l.dataset) return;
    const all = api.items(), at = all.indexOf(row), mod = e.ctrlKey || e.metaKey;
    if (at < 0) return;
    const step = ({ArrowDown:1, ArrowUp:-1})[e.key] || 0;
    const to = step ? (api.radio ? (at + step + all.length) % all.length : Math.max(0, Math.min(all.length - 1, at + step)))
      : e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : -1;
    const go = r => { api.settle(r); r.focus(); };
    // Move before the browser delivers the typed character, preserving selection and native editing.
    if (api.search && !mod && e.key.length === 1 && e.key !== " " && !api.search.disabled) {
      api.search.focus();
      return;
    }
    if (api.multi) {
      if (to >= 0) { if (!mod) { if (e.shiftKey) api.selectRows(api.range(all[to]), true); else api.selectRows([all[to]]); } go(all[to]); }
      else if (e.key === " " && !e.shiftKey) api.toggle(row);
      else if (mod && !e.shiftKey && e.key.toLowerCase() === "a") api.selectRows(all, true);
      else return;
    } else if (e.shiftKey || mod) return;
    else if (to >= 0) {
      if (!api.radio && !api.followFocus) go(all[to]);
      else {
        all[to].click();
        // The click may redraw the rows. Focus the chosen row, falling back to the same position.
        const live = api.items(), target = live.find(r => r.getAttribute(api.state) === "true") || live[to];
        if (target) go(target);
      }
    // A row that is a button (K.row with run) is clicked by Space and Enter natively.
    } else if ((e.key === " " || (e.key === "Enter" && !api.radio)) && row.localName !== "button") row.click();
    else return;
    e.preventDefault();
  }
  /** Engineering result table. renderRow returns each data row. An empty list is one cell spanning
   *  every column. Null rows leave the body empty so the caller can fill it. */
  function analysisTable(cols, rows, renderRow, {wrapClass, tableClass, labelledBy, empty = "Nothing to report.", emptyClass, doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const host = el("div", wrapClass, null, d), table = el("table", tableClass, null, d), head = el("thead", null, null, d), hr = el("tr", null, null, d), body = el("tbody", null, null, d);
    if (labelledBy) G.WaffleUI.labelBy(labelledBy, table);
    for (const label of cols) {
      const th = el("th", null, label, d);
      th.setAttribute("scope", "col");
      hr.append(th);
    }
    head.append(hr); table.append(head, body); host.append(table);
    if (rows != null && !rows.length) {
      const tr = el("tr", null, null, d), td = el("td", emptyClass, empty, d);
      td.setAttribute("colspan", String(cols.length));
      tr.append(td); body.append(tr);
    } else if (rows != null) {
      for (const row of rows) body.append(renderRow(row));
    }
    return host;
  }
  /** A field with its caption in a toolbar or toolbar band: label.ui-toolbar-field > caption + field. */
  function toolbarField(caption, control) {
    const l = el("label", "ui-toolbar-field");
    l.append(el("span", null, caption), control);
    return l;
  }
  /** A toolbar. Pass "|" for a separator and "->" for a flexible spacer. */
  function toolbar(items, {label, floating, wrap} = {}) {
    const t = el("div", "ui-toolbar"); t.setAttribute("role", "toolbar"); if (label) t.setAttribute("aria-label", label);
    if (floating) t.dataset.floating = floating === true ? "" : floating;
    if (wrap) t.dataset.wrap = ""; // items flow onto a second line where the row is too narrow
    for (const item of items) t.append(item === "|" ? el("span", "ui-toolbar-sep") : item === "->" ? el("span", "ui-toolbar-spacer") : item);
    return t;
  }
  /** An inline notice. tone: info, success, warning, danger or none. */
  function notice({tone: toneName, title, text, items, details, open, actions = [], live, floating, doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const n = tone(el("div", "ui-notice", null, d), toneName);
    if (floating) n.dataset.floating = ""; // a banner over the canvas: solid surface under the tint, --elev-2
    if (live) n.setAttribute("role", toneName === "danger" ? "alert" : "status");
    n.append(dot(toneName, {doc: d}));
    const body = el("div", "ui-notice-text", null, d), said = details?.length ? el("span", null, null, d) : body, list = el("ul", null, null, d);
    if (title) said.append(el("span", "ui-notice-title", title, d), text ? d.createTextNode(" ") : "");
    if (text) said.append(text);
    for (const item of (details?.length ? details : items) || []) list.append(el("li", null, item, d));
    if (said !== body) {
      const fold = /** @type {HTMLDetailsElement} */ (el("details", null, null, d)), head = el("summary", "ui-disclosure-marker", null, d);
      fold.open = !!open; G.WaffleUI.labelBy(said, fold, head); head.append(said); fold.append(head, list); body.append(fold);
    } else if (list.firstChild) body.append(list);
    n.append(body);
    if (actions.length) { const a = el("div", "ui-notice-actions", null, d); a.append(...actions); n.append(a); }
    return n;
  }
  /** An empty state: what is missing, why, and the action that fills it. */
  function empty({title, text, actions = [], centred} = {}) {
    const e = el("div", "ui-empty");
    if (centred) e.dataset.centred = "";
    if (title) e.append(el("p", "ui-empty-title", title));
    if (text) e.append(el("p", null, text));
    if (actions.length) { const a = el("div", "ui-empty-actions"); a.append(...actions); e.append(a); }
    return e;
  }
  /** A progress bar. value null = indeterminate. Returns the element with set(value, text). */
  function progress({value = null, max = 1, label, detail} = {}) {
    const wrap = el("div", "ui-progress-row"), name = el("span", "ui-progress-label", label || ""), out = el("span", "ui-progress-value");
    const bar = el("div", "ui-progress"); bar.setAttribute("role", "progressbar");
    if (label) bar.setAttribute("aria-label", label);
    const set = (v, text) => {
      if (v == null) { bar.dataset.indeterminate = ""; bar.removeAttribute("aria-valuenow"); }
      else {
        const f = Math.max(0, Math.min(1, v / max));
        delete bar.dataset.indeterminate; bar.style.setProperty("--ui-progress", String(f));
        bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", String(max)); bar.setAttribute("aria-valuenow", String(v));
      }
      out.textContent = text ?? (v == null ? "" : Math.round(100 * Math.max(0, Math.min(1, v / max))) + " %");
    };
    set(value, detail);
    wrap.append(name, out, bar);
    return Object.assign(wrap, {set});
  }
  /** Shows a running job (a WaffleJobHost handle) at a status line: nothing for a second, then a spinner with what the
   *  job does, and from three seconds a progress row and Cancel, which is said once. They take the place of all that is
   *  in the footer the status line is in, a tool's or a dialog's, at its height; whatever is drawn there meanwhile shows
   *  when the job ends. Outside a footer they take the status line's place. words(progress) names the job; its progress
   *  is {done, total}, with within, 0 to 1, for how far the step under way is. At the end
   *  the status line is as it was, for the caller to say what came of it.
   *  from is the button that started the job, if the keyboard was on it: disabled now, it leaves the keyboard to
   *  Cancel. The function returned gives the keyboard back to a button, unless the user has moved on.
   *  A dialog (WaffleShell.dialog) gives its status as a K.statusLine and calls this in the action's run, which awaits
   *  job.done; the dialog then holds its actions and gives the keyboard back itself. Its own Cancel or Close is covered
   *  too, so on "close", which Escape still does, it cancels the job. */
  function jobProgress(status, job, words, from) {
    const text = status.querySelector(".ui-status-text"), was = text.textContent, busy = spinner({size: "sm"}), row = progress(), cancel = button("Cancel", {variant: "quiet", size: "sm", run: () => job.cancel()});
    const name = row.querySelector(".ui-progress-label"), bar = row.querySelector(".ui-progress"), said = el("span", "visually-hidden"), box = el("div", "ui-foot-job");
    const foot = status.closest(".ui-split-foot,.ui-tool-foot,.ui-dialog-actions,.work-actions");
    said.setAttribute("role", "status"); (foot || status.parentNode).append(said);
    let last = null, held = !!from;
    // Is the keyboard where this job left it: on the disabled button, on Cancel or nowhere, with no press elsewhere?
    const d = status.ownerDocument, press = e => { if (e.target !== cancel) held = false; };
    const left = () => { const at = d.activeElement; return held && (!at || at === d.body || at === from || at === cancel); };
    d.addEventListener("pointerdown", press, true);
    const paint = () => {
      if (!last) return;
      const label = words(last), {done, total, within = 0} = last;
      if (busy.isConnected) text.textContent = label + "…";
      name.textContent = label; bar.setAttribute("aria-label", label);
      if (total > 1) row.set((done + within) / total, done + " of " + total); else row.set(null);
    };
    const show = () => {
      const lost = left();
      box.append(row, cancel);
      if (foot) { foot.append(box); foot.dataset.job = ""; } else { status.after(box); status.hidden = true; }
      said.textContent = name.textContent + "…";
      if (lost) cancel.focus();
    };
    const timers = [setTimeout(() => { delete status.dataset.tone; status.prepend(busy); paint(); }, 1000), setTimeout(show, 3000)];
    job.subscribe(p => { last = p; paint(); });
    const end = () => {
      held = left(); d.removeEventListener("pointerdown", press, true); timers.forEach(clearTimeout);
      for (const n of [busy, box, said]) n.remove();
      if (foot) delete foot.dataset.job; else status.hidden = false;
      text.textContent = was;
    };
    job.done.then(end, end);
    return button => { if (held) button.focus(); };   // held: as the job ended, whatever the caller painted since
  }
  /** The same in the window's status bar, for a command without a surface of its own. The job stands beside the bar's
   *  message, which goes on saying what the tools say. (message: the gallery's own bar.) */
  function statusJob(job, words, message = doc.getElementById("status")) {
    const line = statusLine(""), end = () => line.remove();
    message.after(line);
    jobProgress(line, job, words);
    job.done.then(end, end);
  }
  /** A thumbnail tile. state: pending, failed or none; art: an <img>, <canvas> or nothing yet. face "print" is a
   *  printed page, white paper in every theme. */
  function thumb({label, art, current, state, face, run} = {}) {
    const t = el(run ? "button" : "div", "ui-thumb"), box = el("span", "ui-thumb-art");
    if (run) { /** @type {HTMLButtonElement} */ (t).type = "button"; t.addEventListener("click", run); }
    if (current) t.setAttribute("aria-current", "true");
    if (state) t.dataset.state = state;
    if (face) t.dataset.face = face;
    if (art) box.append(art);
    t.append(box, el("span", "ui-thumb-label", label));
    return t;
  }
  /** A pager: previous, "3 of 12" (or editable "[ 3 ] / 12"), next. One way to step pages, slides,
   *  views, matches and history. onStep(delta) runs for the buttons and for ←/→, PageUp/PageDown inside
   *  the group; Home/End pass -Infinity/Infinity. With editable:true, renders a numeric input that calls
   *  onJump(index) (0-based) on Enter or valid blur. Returns the group with set(index, count, text). */
  function pager({index = 0, count = 0, unit = "page", label, onStep, onJump, editable = false, size = "sm"} = {}) {
    const p = el("div", "ui-pager"); p.setAttribute("role", "group"); p.setAttribute("aria-label", label || "Step " + unit + "s");
    const prev = iconButton("chevron", "Previous " + unit, {size, run: () => onStep?.(-1)});
    const next = iconButton("chevron", "Next " + unit, {size, run: () => onStep?.(1)});
    const out = el("output", "ui-pager-position"); out.setAttribute("aria-live", "polite");
    let input = null, curIndex = 0, curCount = 0;
    if (editable) {
      p.dataset.editable = "";
      input = el("input", "ui-field ui-pager-input");
      input.type = "number"; input.min = "1"; input.step = "1"; input.inputMode = "numeric";
      input.setAttribute("aria-label", unit.charAt(0).toUpperCase() + unit.slice(1) + " number");
      const parse = () => {
        const raw = input.value.trim(), n = Number(raw);
        return raw !== "" && Number.isInteger(n) && n >= 1 && n <= curCount ? n : null;
      };
      const commit = revertOnInvalid => {
        if (!curCount) return;
        const n = parse();
        if (n != null) {
          input.value = String(n);
          input.removeAttribute("aria-invalid");
          if (n - 1 !== curIndex) onJump?.(n - 1);
        } else if (revertOnInvalid) {
          input.value = String(curIndex + 1);
          input.removeAttribute("aria-invalid");
        } else {
          input.setAttribute("aria-invalid", "true");
        }
      };
      input.addEventListener("input", () => {
        if (!input.value.trim()) { input.removeAttribute("aria-invalid"); return; }
        if (parse() == null) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
      });
      input.addEventListener("keydown", event => {
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); commit(false); }
        // Escape reverts an uncommitted edit and keeps the focus in the field, its number selected as on focus; with
        // nothing to revert it is not the field's: it reaches the surface (a dialog closes), as on main.
        else if (event.key === "Escape" && !event.isComposing) {
          const shown = curCount ? String(curIndex + 1) : "";
          if (input.value === shown && !input.hasAttribute("aria-invalid")) return;
          event.preventDefault(); event.stopPropagation();
          input.value = shown;
          input.removeAttribute("aria-invalid");
          input.select();
        }
      });
      input.addEventListener("blur", () => commit(true));
      p.append(prev, input, out, next);
    } else {
      p.append(prev, out, next);
    }
    const set = (i, n, text) => {
      curIndex = i; curCount = n;
      if (input) {
        input.max = n > 0 ? String(n) : "1";
        input.disabled = !n;
        p.style.setProperty("--ui-pager-digits", Math.max(2, String(n || 1).length) + "ch");
        if ((docOf(input) || doc).activeElement !== input) {
          input.value = n ? String(i + 1) : "";
          input.removeAttribute("aria-invalid");
        }
        out.textContent = text ?? (n ? "/ " + n : "–");
      } else {
        out.textContent = text ?? (n ? (i + 1) + " of " + n : "–");
      }
      prev.disabled = !n || i <= 0; next.disabled = !n || i >= n - 1;
      if (n && i >= n - 1) p.dataset.state = "end"; else delete p.dataset.state;
    };
    p.addEventListener("keydown", event => {
      if (input && event.target === input) return;
      const d = {ArrowLeft: -1, ArrowRight: 1, PageUp: -1, PageDown: 1, Home: -Infinity, End: Infinity}[event.key];
      if (!d || event.altKey || event.metaKey || event.ctrlKey) return;
      event.preventDefault(); onStep?.((winOf(p).getComputedStyle || G.getComputedStyle)?.(p).direction === "rtl" && Math.abs(d) === 1 && event.key.startsWith("Arrow") ? -d : d);
    });
    set(index, count);
    return Object.assign(p, {set, prev, next, position: out, ...(input ? {input} : {})});
  }
  /** Ordered steps. Each: {title, state: pending|running|done|skipped|failed, result, detail, open, onToggle}. */
  function steps(items, {doc: targetDoc = doc} = {}) {
    const d = targetDoc || doc;
    const ol = el("ol", "ui-steps", null, d);
    for (const s of items) {
      const li = el("li", "ui-step", null, d); if (s.state) li.dataset.state = s.state;
      if (s.detail != null) {
        li.dataset.expandable = "";
        const details = /** @type {HTMLDetailsElement} */ (el("details", "ui-step-disclosure", null, d));
        if (s.open) details.open = true;
        const summary = el("summary", "ui-step-summary", null, d);
        const chev = icon("chevron", d); chev.classList.add("ui-step-chevron");
        summary.append(chev, el("span", "ui-row-title", s.title, d), el("span", "ui-step-result", s.result || "", d));
        const detail = el("div", "ui-step-detail", null, d);
        detail.append(s.detail?.nodeType ? s.detail : codeBlock(s.detail, {wrap: true, doc: d}));
        details.append(summary, detail);
        if (s.onToggle) details.addEventListener("toggle", () => s.onToggle(details.open, details));
        li.append(details);
      } else {
        li.append(el("span", "ui-row-title", s.title, d), el("span", "ui-step-result", s.result || "", d));
      }
      ol.append(li);
    }
    return ol;
  }
  /** Code or a log: a scrolling block in one soft well, 11 px mono; the surface sets its height. wrap breaks long lines. */
  function codeBlock(text, {wrap, doc: targetDoc = doc} = {}) {
    const pre = el("pre", "ui-code-block ui-selectable", [].concat(text).join("\n"), targetDoc || doc);
    if (wrap) pre.dataset.wrap = "";
    return pre;
  }
  /** A change, addition or removal. An absent side needs neither an arrow nor a placeholder. */
  function diff(before, after) {
    const d = el("span", "ui-diff");
    const missing = v => ["", "—"].includes(String(v ?? "").trim());
    if (!missing(before)) {
      d.append(el("del", "ui-diff-before", before));
      if (missing(after)) return d;
      const arrow = el("span", "ui-diff-arrow", "→");
      arrow.setAttribute("aria-hidden", "true");
      d.append(arrow);
    }
    d.append(el("ins", "ui-diff-after", after));
    return d;
  }
  /** A splitter between two panes. onResize(deltaPx) runs during the drag and for arrow keys. */
  function splitter({orientation = "vertical", label = "Resize", onResize} = {}) {
    const s = el("div", "ui-splitter"); s.setAttribute("role", "separator"); s.setAttribute("aria-orientation", orientation);
    s.setAttribute("aria-label", label); s.tabIndex = 0;
    const along = orientation === "vertical" ? "clientX" : "clientY";
    s.addEventListener("pointerdown", event => {
      if (event.button) return;
      event.preventDefault(); s.classList.add("is-dragging");
      let last = event[along];
      const w = winOf(s);
      let stop;
      const onWinEnd = ev => { if (ev.pointerId === event.pointerId) stop?.(); };
      if (w && w !== G) for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) w.addEventListener(type, onWinEnd, true);
      // The drag ends with its capture (released, cancelled or taken), never on a later hover.
      stop = G.WafflePointerDrag.follow(s, event, {move: e => { const d = e[along] - last; last = e[along]; if (d) onResize?.(d); },
        end: () => {
          if (w && w !== G) for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) w.removeEventListener(type, onWinEnd, true);
          s.classList.remove("is-dragging");
        }});
    });
    s.addEventListener("keydown", event => {
      const keys = orientation === "vertical" ? {ArrowLeft: -1, ArrowRight: 1} : {ArrowUp: -1, ArrowDown: 1};
      const k = keys[/** @type {"ArrowLeft"} */ (event.key)];
      if (k) { event.preventDefault(); onResize?.(k * (event.shiftKey ? 64 : 16)); }
    });
    return s;
  }
  /** A drag handle (six dots, arrow cursor). */
  const dragHandle = (label = "Drag to reorder", targetDoc = doc) => { const h = el("span", "ui-drag-handle", null, targetDoc || doc); h.setAttribute("aria-hidden", "true"); h.title = label; return h; };
  /** Mark a node as a drop target. state: ready, over, denied, busy, or null to clear. */
  function dropState(node, state) {
    node.classList.add("ui-drop-target");
    if (state) node.dataset.drop = state; else delete node.dataset.drop;
    return node;
  }
  /** Runs rebuild(), which draws what is in `container` again, and leaves the keyboard there: on the same control, else on
   *  the one now in its place, else on the container. The same control has the same name (its data-key, label or text) in the
   *  same row (the nearest [data-key] or [data-command] around it). A focus that rebuild() sets itself stays. Returns what
   *  rebuild() returns. A surface with text fields in it draws through redraw(). */
  const keepFocus = (container, rebuild) => refocus(container, () => G.WaffleNavCommon.keepPress(container, rebuild, placeOf));
  // text: what was typed in the focused field and is typed again in the one that takes its place. late: a control that is
  // not there at once may still come (a section that loads); until then the keyboard waits on the container.
  function refocus(container, rebuild, {text, late} = {}) {
    const d = container.ownerDocument, from = d?.activeElement;
    if (!from || from === container || !container.contains(from)) return G.WaffleContextMenu ? G.WaffleContextMenu.keep(container, rebuild, placeOf) : rebuild();
    const place = placeOf(container, from), {selectionStart, selectionEnd} = from, out = rebuild();
    if (d.activeElement && d.activeElement !== d.body) return out;
    const again = () => {
      const same = place.find(); same?.focus({preventScroll: true});
      if (!same || d.activeElement !== same) return false;
      // (Typed, not set: the field then gives it on Enter or when it is left, as it would have.)
      if (text != null && same.value !== text) { same.select(); d.execCommand(text ? "insertText" : "delete", false, text); }
      if (selectionStart != null) same.setSelectionRange?.(selectionStart, selectionEnd);
      return true;
    };
    if (again()) return out;
    const next = !late && place.next() || container;
    if (next === container && !container.hasAttribute("tabindex")) container.tabIndex = -1;
    next.focus(late ? {preventScroll: true} : undefined);
    if (late) arriving(container, () => d.activeElement !== container || again());
    return out;
  }
  // Where a control stands in its container, asked before that is drawn again. find() is the same control after it, and
  // next() the tab stop now in its place or after it, else the last one. key names it; among(control): what it is told from.
  /** @param {(n: Element) => any} [among] */
  function placeOf(container, from, among = n => n.getClientRects().length) {
    const ROW = "[data-key],[data-command]", keyOf = n => n.localName + "\n" + (n.dataset.key ?? n.dataset.command);
    const rowOf = n => { const r = n.parentElement.closest(ROW); return r !== container && container.contains(r) ? r : null; };
    const nameOf = n => n.dataset.key != null ? keyOf(n) : [n.localName, n.type === "number" ? "text" : n.type, n.getAttribute("aria-label") || (n.labels?.[0] || n).textContent].join("\n");
    const controls = within => [...within.querySelectorAll("button,a[href],input,select,textarea,summary,[tabindex]")].filter(n => !n.disabled && among(n));
    const row = rowOf(from), rowKey = row && keyOf(row), name = nameOf(from), inRow = row && controls(row).indexOf(from), inAll = controls(container).indexOf(from);
    // (Controls with one name in no row are told by their order while none came or went; one that was off, if its name is its own.)
    const alike = (list, row) => list.filter(n => nameOf(n) === name && (row || !rowOf(n))), twins = alike(controls(row || container), row), nth = twins.indexOf(from);
    const rowNow = () => row && [...container.querySelectorAll(ROW)].find(r => keyOf(r) === rowKey);
    const near = (list, place) => { const stops = list.filter(n => n.tabIndex >= 0 && G.getComputedStyle(n).visibility !== "hidden"); return stops.find(n => list.indexOf(n) >= place) || stops.at(-1); };
    return {
      key: [rowKey, name, nth].join("\n"),
      find() { const at = rowNow(), now = alike(controls(at || container), at); return nth < 0 ? twins.length || now.length > 1 ? null : now[0] : twins.length < 2 || now.length === twins.length ? now[nth] : null; },
      next() { const at = rowNow(); return at && near(controls(at), inRow) || near(controls(container), inAll); }
    };
  }
  // Asks done() as each part of a container that is drawn late arrives, until it says so or for `limit` ms (0: until the
  // caller disconnects what this returns).
  function arriving(container, done, limit = 3000) {
    const added = new MutationObserver(() => { if (done()) added.disconnect(); });
    added.observe(container, {childList: true, subtree: true}); if (limit) setTimeout(() => added.disconnect(), limit);
    return added;
  }

  // The hold of redraw() on a container: the field with text not given yet, a press or a composition in progress, what was
  // drawn last (shown) and in which units, where it is scrolled, and the draw that is owed.
  const holds = new WeakMap(), TYPED = "textarea,input:not([type=checkbox],[type=radio],[type=button])";
  // (A closed project is not kept for what was drawn of it.)
  const note = x => x && typeof x === "object" ? {ref: new WeakRef(x)} : {value: x}, is = (was, x) => was.ref ? was.ref.deref() === x : was.value === x;
  const unitsNow = () => G.WaffleNavHost.units();
  const inForm = (container, n) => !!n?.form && container.contains(n.form);
  // Notes what each form in the container holds for its own button: until form.reset(), whatever its fields were not drawn
  // with. A field that is not there (its section is folded) keeps what was noted of it.
  function noteDrafts(container, drafts) {
    for (const n of container.querySelectorAll(TYPED)) if (inForm(container, n)) {
      const {key, find} = placeOf(container, n, n => inForm(container, n));
      if (n.value !== n.defaultValue) drafts.set(key, {text: n.value, find}); else drafts.delete(key);
    }
  }
  // Puts them back in the fields that are there now. Returns whether all are.
  function fillDrafts(drafts) {
    for (const [key, {text, find}] of drafts) { const n = find(); if (n) { drafts.delete(key); if (n.value === n.defaultValue) n.value = text; } }
    return !drafts.size;
  }
  const entering = i => G.WaffleNumericFields ? G.WaffleNumericFields.entering(i) : !!i?.waffleNumericEdited;
  const refused = i => i.getAttribute("aria-invalid") === "true" && entering(i) && !G.WaffleNumericFields?.inFlight().length;
  function holdOf(container) {
    if (holds.has(container)) return holds.get(container);
    const active = container.ownerDocument.activeElement, on = (type, run, capture = true) => container.addEventListener(type, run, capture);
    // (A field that already has the keyboard may have been typed in before this listens.)
    const s = {typed: container.contains(active) && active.matches(TYPED) ? active : null, shown: null, units: unitsNow(), busy: false, press: null, composing: false, scrolled: new Set(), drafts: new Map(), awaited: null, owed: null, pay};
    function pay() {
      setTimeout(async () => {
        s.busy = !!s.press;
        if (!s.owed || s.busy) return;
        const given = await G.WaffleLazy.finishNumericEdits(), [draw, subject, options] = s.owed || [];
        // (A number that is refused stays, with its reason, to be put right, also when it was refused before this asked.)
        const stays = given === false || [...container.querySelectorAll("input")].some(refused);
        if (draw && !stays && container.isConnected) redraw(container, draw, subject, {...options, read: true});
      });
    }
    // (Only the field with the keyboard is being typed in: a number that was left sends its events once it has been read.)
    on("input", e => { if (e.target === container.ownerDocument.activeElement) s.typed = e.target; });
    on("compositionstart", () => { s.composing = true; }); on("compositionend", () => { s.composing = false; });
    // (A value given as the browser moves the keyboard on is drawn once it has moved.)
    on("change", e => { if (s.typed === e.target) s.typed = null; s.busy ||= e.isTrusted && e.target.matches(TYPED); pay(); });
    on("keydown", e => { if ((e.key === "Enter" || e.key === "Escape") && !e.isComposing) { s.typed = null; pay(); } });
    on("focusout", pay);
    on("scroll", e => { s.scrolled.add(e.target); });
    // A press that leaves a field is for the control under it, which stays until its click. (A click that comes later than
    // that finds no press: what it changes is drawn at once.)
    on("pointerdown", () => {
      s.press?.abort(); s.press = new AbortController(); s.busy = true;
      const w = winOf(container), at = {capture: true, signal: s.press.signal}, end = () => { s.press?.abort(); s.press = null; };
      w.addEventListener("click", () => { end(); s.busy = false; }, at);
      for (const type of ["pointerup", "pointercancel", "keydown", "blur"]) w.addEventListener(type, e => { if (type !== "blur" || e.target === w) setTimeout(() => { end(); s.busy = false; pay(); }); }, at);
    }, false);
    holds.set(container, s);
    return s;
  }
  /** The one way a surface with fields in it is drawn again: draw() builds what is in `container`, and nobody who is typing
   *  there loses a letter. subject() returns what the fields are for, named by its IDs, then each object their handlers
   *  write to or read: [doc.id + item.id, project, doc].
   *  - The same objects, and a field with text that was not given yet (or a press or a composition in progress): the draw is
   *    owed. It runs once, when the value is given, cancelled or left. Returns false.
   *  - Other objects under the same name (a refresh from another window): it runs now, and what was typed is typed again in
   *    the new field, whose handlers know the live project. Another name, or other units (the number would be another
   *    length): the text goes with its field.
   *  - What the fields of a <form> hold for its button stays in them too, also while their section is folded (no
   *    lengths: the units may be others then).
   *  The old field gives nothing as it goes. Focus, caret and scroll stay (keepFocus). Returns true.
   *  A search field acts on each key, so it holds nothing: draw it with its text. An open K.nameRow holds for as long as the
   *  name stays: what follows it reads the live project. late: controls may come after draw() returns. keep(control, alike):
   *  whether the focused control gets the keyboard back (always, without it). stays(control): whether draw() keeps that
   *  field itself, with its text, so that what is around it need not wait for it; what its forms hold is then draw()'s too. */
  function redraw(container, draw, subject, options = {}) {
    const s = holdOf(container), d = container.ownerDocument, from = container.contains(d.activeElement) ? d.activeElement : null;
    const {late, keep, stays, read} = options, [of, ...reads] = subject(), alike = !s.shown || s.shown[0] === of, units = unitsNow();
    const same = alike && s.units === units && (!s.shown || s.shown.length === reads.length + 1 && reads.every((x, i) => is(s.shown[i + 1], x)));
    const typed = !!from && (s.typed === from || entering(from));
    // (A number that was just left is read before it is given. One refused before this was asked shows as refused again.)
    const unread = same && !read && [...container.querySelectorAll("input")].some(i => i !== from && entering(i) && !refused(i));
    if (alike && from?.closest("[data-editing]") || same && (s.busy || unread || typed && (s.composing || from.type !== "search" && !stays?.(from)))) {
      s.owed = [draw, subject, options];
      if (unread) s.pay();
      return false;
    }
    s.owed = s.typed = null;
    s.awaited?.disconnect();
    if (alike && !stays) noteDrafts(container, s.drafts); else s.drafts.clear();
    const inner = alike ? [...s.scrolled].filter(n => n !== container && container.contains(n)).map(n => [n.getAttribute("class"), [...container.getElementsByClassName(n.getAttribute("class"))].indexOf(n), n.scrollTop, n.scrollLeft]) : [];
    const outer = []; for (let n = alike && from && container; n; n = n.parentElement) if (n.scrollTop) outer.push([n, n.scrollTop]);
    const w = winOf(container), quiet = e => { if (e.target === from) e.stopImmediatePropagation(); }, types = from ? ["change", "blur", "focusout"] : [];
    for (const type of types) w.addEventListener(type, quiet, true);
    try {
      if (from ? !keep || keep(from, alike) : alike) refocus(container, alike ? () => G.WaffleNavCommon.keepPress(container, draw, placeOf) : draw, {late, text: alike && (!stays && inForm(container, from) || typed && s.units === units) ? from.value : undefined}); else draw();
    } finally { for (const type of types) w.removeEventListener(type, quiet, true); }
    if (typed && container.contains(from)) s.typed = from;
    if (!fillDrafts(s.drafts)) { if (late) s.awaited = arriving(container, () => fillDrafts(s.drafts), 0); else s.drafts.clear(); }
    // (Asked again: drawing may choose what is shown.)
    const [name, ...now] = subject(); s.shown = [name, ...now.map(note)]; s.units = units;
    s.scrolled.clear();
    for (const [cls, at, top, left] of inner) { const n = container.getElementsByClassName(cls)[at]; if (n) { n.scrollTop = top; n.scrollLeft = left; s.scrolled.add(n); } }
    for (const [n, top] of outer) if (n.scrollTop !== top) {
      n.scrollTop = top;
      // (As far down as it goes until the last section is in, unless it is scrolled meanwhile.)
      let at = n.scrollTop;
      if (late && at < top) arriving(container, () => { if (n.scrollTop !== at) return true; n.scrollTop = top; at = n.scrollTop; return at >= top; });
    }
    return true;
  }
  /** Make a list's rows reorderable (approved 2026-11-27): Alt+↑/↓ moves the focused row, ↑/↓ move
   *  focus, and a row's .ui-drag-handle drags it with a mouse, pen or finger (lifted row, insertion
   *  line, denied target). onMove(from, to) gets row indices and redraws the rows in this same list;
   *  canMove(from, to) may refuse a target. Give touch users Move Up/Down actions as well. */
  function reorderable(list, {onMove, canMove = () => true} = {}) {
    list.dataset.reorder = "";
    const rows = () => [...list.children].filter(n => n.matches(".ui-row"));
    const roving = active => { for (const r of rows()) r.tabIndex = r === active ? 0 : -1; };
    // onMove may return where the moved row is after the list redraws (rows can change around it); focus goes there.
    const focusAt = (at, i) => queueMicrotask(() => { const all = rows(), r = all[Math.min(Number.isInteger(at) && at >= 0 ? at : i, all.length - 1)]; if (r) { roving(r); r.focus(); } });
    const prepare = () => {
      const curDoc = docOf(list) || doc;
      const all = rows();
      for (const r of all) {
        r.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
        if (!r.querySelector(":scope > .ui-drag-handle")) r.prepend(dragHandle(undefined, curDoc));
      }
      if (all.length && !all.some(r => r.tabIndex === 0)) roving(all[0]);
    };
    prepare();
    if (typeof G.MutationObserver === "function") new G.MutationObserver(prepare).observe(list, {childList: true});
    list.addEventListener("focusin", e => { const r = /** @type {Element} */ (e.target).closest?.(".ui-row"); if (r?.parentElement === list) roving(r); });
    list.addEventListener("keydown", e => {
      const row = /** @type {HTMLElement} */ (e.target);
      if (!row.matches?.(".ui-row") || row.parentElement !== list) return;
      const all = rows(), i = all.indexOf(row), step = ({ArrowUp: -1, ArrowDown: 1})[e.key];
      const jump = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : null;
      if (step && e.altKey) {
        e.preventDefault();
        if (i + step >= 0 && i + step < all.length && canMove(i, i + step)) focusAt(onMove(i, i + step), i + step);
      } else if (step || jump != null) {
        e.preventDefault();
        const r = all[jump ?? i + step];
        if (r) { roving(r); r.focus(); }
      }
    });
    list.addEventListener("pointerdown", e => {
      const handle = /** @type {HTMLElement} */ (e.target).closest?.(".ui-drag-handle"), row = handle?.closest(".ui-row");
      if (!row || row.parentElement !== list || e.button !== 0) return;
      e.preventDefault();
      const curDoc = docOf(list) || doc;
      const all = rows(), from = all.indexOf(row), line = el("div", "ui-drop-line", null, curDoc);
      let to = from, ok = true, denied = null;
      row.classList.add("ui-drag-lift");
      const move = ev => {
        let at = all.findIndex(r => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
        if (at < 0) at = all.length;
        to = at > from ? at - 1 : at;
        ok = to === from || canMove(from, to);
        if (denied) dropState(denied, null);
        denied = ok ? null : dropState(all[Math.min(at, all.length - 1)], "denied");
        if (!ok || to === from) line.remove(); else list.insertBefore(line, all[at] || null);
      };
      let stop;
      // The drag ends however its capture ends (a release, a cancel, the list removed mid-drag); only a release commits.
      const end = ev => {
        curDoc.removeEventListener("keydown", escape, true);
        row.classList.remove("ui-drag-lift"); line.remove(); if (denied) dropState(denied, null);
        if (ev?.type === "pointerup" && ok && to !== from) focusAt(onMove(from, to), to);
      };
      stop = G.WafflePointerDrag.follow(handle, e, {move, end});
      const escape = ev => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); stop(); } };
      curDoc.addEventListener("keydown", escape, true);
    });
    return list;
  }
  /** A transcript turn. role: user, assistant or tool. body: text or nodes. */
  function turn(role, body, {label} = {}) {
    const t = el("article", "ui-turn"); t.dataset.role = role;
    t.append(el("span", "ui-turn-role", label || (role === "user" ? "You" : role === "tool" ? "Tool" : "Assistant")));
    const b = el("div", "ui-turn-body ui-selectable"); b.append(...[].concat(body)); t.append(b);
    return t;
  }
  /** A numbered citation marker inside an answer. */
  function cite(n, {run, label} = {}) {
    const c = /** @type {HTMLButtonElement} */ (el("button", "ui-cite", String(n))); c.type = "button";
    c.setAttribute("aria-label", label || "Source " + n); if (run) c.addEventListener("click", run);
    return c;
  }
  /** The recording indicator: a danger dot with a halo and a short state; size "sm" is the status-bar dot. */
  function recording(text = "Recording", {size} = {}) {
    const r = el("span", "ui-recording"); r.setAttribute("role", "status");
    r.append(dot("danger", {pulse: true, size}), el("span", null, text));
    return r;
  }
  /** A popover: the head with its title and × (onClose runs on the × and on Escape inside it; an outside press is the
   *  feature's), the body, and for a popover that commits, the footer groups: status at the start, actions (its
   *  buttons, never a Cancel) at the end. table lets a popover whose body is a table grow from 340 to 480 px. The
   *  feature places it. Without onClose, closing removes it and gives the focus back to its opener: the element that
   *  had the focus when it was built, or opener. */
  function popover({title, badge, body = [], headActions = [], actions = [], footStart = [], status, table, labelWidth, onClose, opener = doc.activeElement} = {}) {
    const p = el("div", "ui-popover"), head = el("div", "ui-section-head ui-popover-head"), h = el("h2", "ui-section-title", title);
    const close = onClose || (() => { p.remove(); if (opener?.isConnected) opener.focus({preventScroll: true}); });
    p.setAttribute("role", "dialog");
    p.addEventListener("keydown", event => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault(); event.stopPropagation(); close(event);
    });
    G.WaffleUI.labelBy(h, p);
    if (table) p.dataset.table = "";
    // The caption column of its property rows, as the builder's labelWidth: 96, 120 or 160 px.
    if (labelWidth) { if (![96, 120, 160].includes(labelWidth)) throw Error(`labelWidth ${labelWidth} is not 96, 120 or 160`); p.dataset.labelWidth = String(labelWidth); }
    const tail = el("div", "ui-section-actions");
    tail.append(...headActions, closeButton(close, "Close " + title));
    head.append(h);
    if (badge) head.append(badge);
    head.append(tail);
    p.append(head, ...body);
    G.WaffleUI.nameTables(p, h);
    if (actions.length || status || footStart.length) {
      const foot = el("div", "ui-dialog-actions"), start = el("div", "ui-split-foot-start"), end = el("div", "ui-split-foot-end");
      start.append(...footStart);
      if (status) start.append(typeof status === "string" ? statusLine(status) : status);
      end.append(...actions);
      foot.append(...[start, end].filter(group => group.childNodes.length));
      p.append(foot);
    }
    return p;
  }
  /** A panel: heading (title + actions), scrolling body and optional footer. */
  function panel({title, actions = [], body = [], foot} = {}) {
    const p = el("section", "ui-panel"), head = el("header", "ui-panel-head"), b = el("div", "ui-panel-body");
    head.append(el("h2", "ui-panel-title", title || ""), ...actions);
    b.append(...[].concat(body)); p.append(head, b);
    if (foot) { const f = el("footer", "ui-panel-foot"); f.append(...[].concat(foot)); p.append(f); }
    return Object.assign(p, {body: b});
  }

  // Static markup (.ui-search > input) gains the clear button, the count and Escape when first focused.
  // lazy.js prefetches the kit at idle, so a field focused later is already adopted when typing starts.
  const adoptFocused = (/** @type {any} */ t) => { if (t?.matches?.(".ui-search > input")) adoptSearch(t); };

  // Segmented controls slide the raised face from the old choice to the new one, for every .ui-segmented
  // (built here or in feature markup). The pointer or key that starts a change records the old choice; the
  // click or change that follows slides a ::before thumb between them, then the new segment's own face takes
  // over. WaffleMotionUI decides whether travel is allowed (Reduced, Off, efficiency, keyboard intent).
  // The high-contrast themes keep outlined segments and never slide.
  const SEGMENT_ON = ".ui-segment:is([aria-pressed=true],[aria-checked=true],:has(input:checked))";
  const segmentOn = g => [...g.children].find(n => n.matches?.(SEGMENT_ON)) || null;
  const segmentFrom = new WeakMap();
  const segFill = n => (winOf(n).getComputedStyle || G.getComputedStyle)(n).getPropertyValue("--ui-seg-fill").trim();
  const segmentPrime = event => {
    const g = event.target?.closest?.(".ui-segmented");
    const from = g && segmentOn(g);
    if (g && from) segmentFrom.set(g, {el: from, bg: segFill(from)});
  };
  function segmentSlide(event) {
    const g = event.target?.closest?.(".ui-segmented");
    if (!g || !segmentFrom.has(g)) return;
    const {el: from, bg: fromBg} = segmentFrom.get(g), to = segmentOn(g);
    if (to === from) return; // a label's click comes before its radio's change
    segmentFrom.delete(g);
    const d = docOf(g) || doc, w = winOf(d), root = d.documentElement;
    // (the thumb is as tall as the group, so it slides along one line of segments only)
    if (!from || !to || !from.isConnected || g.firstElementChild.offsetTop !== g.lastElementChild.offsetTop || root.matches("[data-theme=hc],[data-theme-id=hc-light],[data-hc]") ||
      !G.WaffleMotionUI?.moves?.(event)) return;
    const toBg = segFill(to);
    const box = g.getBoundingClientRect(), a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
    const place = r => { g.style.setProperty("--ui-thumb-x", (r.left - box.left - g.clientLeft) + "px"); g.style.setProperty("--ui-thumb-w", r.width + "px"); };
    if (fromBg) g.style.setProperty("--ui-thumb-bg", fromBg);
    clearTimeout(segmentTimers.get(g));
    place(a); g.dataset.sliding = "";
    void g.offsetWidth; // the thumb starts on the old choice
    place(b); if (toBg) g.style.setProperty("--ui-thumb-bg", toBg); g.dataset.sliding = "go";
    const done = () => { delete g.dataset.sliding; g.style.removeProperty("--ui-thumb-x"); g.style.removeProperty("--ui-thumb-w"); g.style.removeProperty("--ui-thumb-bg"); };
    const ms = parseFloat((w.getComputedStyle || G.getComputedStyle)(root).getPropertyValue("--motion-toggle")) || 0;
    segmentTimers.set(g, setTimeout(done, ms + 40));
  }
  const segmentTimers = new WeakMap();
  const docCleanups = new WeakMap();
  onDoc(({type, doc: d}) => {
    if (!d?.addEventListener) return;
    if (type === "detach") {
      docCleanups.get(d)?.();
      docCleanups.delete(d);
      return;
    }
    if (docCleanups.has(d)) return;
    const onFocusIn = event => adoptFocused(event.target);
    d.addEventListener("focusin", onFocusIn, true);
    d.addEventListener("pointerdown", segmentPrime, true);
    d.addEventListener("keydown", segmentPrime, true);
    d.addEventListener("keydown", onListKey);
    d.addEventListener("click", segmentSlide);
    d.addEventListener("change", segmentSlide);
    adoptFocused(d.activeElement);
    docCleanups.set(d, () => {
      d.removeEventListener("focusin", onFocusIn, true);
      d.removeEventListener("pointerdown", segmentPrime, true);
      d.removeEventListener("keydown", segmentPrime, true);
      d.removeEventListener("keydown", onListKey);
      d.removeEventListener("click", segmentSlide);
      d.removeEventListener("change", segmentSlide);
    });
  });
  G.WaffleLazy?.need?.("WaffleMotionUI")?.catch?.(e => G.WaffleNavHost.info(e.message));

  return {el, icon, button, menuButton, iconButton, overflowButton, closeButton, chip, chips, badge, count, dot, field, fieldWith, stepper, adoptStepper, nullableNumber, analysisField, select, switchRow, checkbox, slider, colorWell, radioGroup,
    segmented, tabs, search, adoptSearch, section, propRow, settingGroup, settingRow, row, list, analysisTable, toolbar, toolbarField, notice, empty, progress, jobProgress, statusJob, spinner, statusLine, thumb, pager, steps, codeBlock, diff,
    avatar, overlayLabel,
    splitter, dragHandle, dropState, keepFocus, placeOf, redraw, reorderable, nameRow, turn, cite, recording, popover, panel};
})();
