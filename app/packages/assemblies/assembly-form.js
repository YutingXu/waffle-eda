"use strict";
// What the dialogs, lists and fields of the Assembly tab share.
globalThis.WaffleAssemblyForm = (() => {
  const G = globalThis, K = G.WaffleUIKit;
  const t = G.WaffleI18n.define({
    "assembly.form.need": "{label}: enter a number.",
    "assembly.form.need_whole": "{label}: enter a whole number.",
    "assembly.form.range": "{label}: enter a number from {min} to {max}.",
    "assembly.form.range_whole": "{label}: enter a whole number from {min} to {max}.",
    "assembly.form.optional": "Optional"
  });
  const plural = (n, one, many) => G.WaffleI18n.plural(n, one, many);
  const small = (label, opts = {}) => K.button(label, {size: "sm", variant: "quiet", ...opts});
  // The one name of a command (commands.json), on its button and, without the ellipsis, as the title of its dialog.
  const named = action => G.WaffleNavCommon.commandName(action), titled = action => named(action).replace(/…$/, "");
  const severityOf = sev => G.WaffleFindings.SEVERITY[String(sev).toLowerCase()], severityWord = sev => G.WaffleI18n.text(severityOf(sev).word, "messages");
  const severityDot = sev => K.dot(severityOf(sev).tone, {label: severityWord(sev)});
  const OPTIONAL = t("assembly.form.optional");
  /** One notice for a surface, whatever it has to say: the most severe comes first and gives its tone and its actions. */
  function oneNotice(list) {
    const [first, ...rest] = ["danger", "warning", "info"].flatMap(tone => list.filter(n => n && n.tone === tone));
    return first ? [K.notice({...first, items: rest.map(n => [n.title, n.text].filter(Boolean).join(" "))})] : [];
  }
  const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, {numeric: true});
  const metaOf = (...kids) => {
    const list = kids.filter(Boolean);
    if (!list.length) return null;
    const span = K.el("span", "ui-row-meta");
    list.forEach((k, i) => { if (i) span.append(typeof k === "string" && typeof list[i - 1] === "string" ? " · " : " "); span.append(k); });
    return span;
  };

  const waiting = new WeakMap();
  /** Whether a menu of the box is open. Drawing the box again would take the menu with its button, so draw() follows when it closes; the last one given counts. */
  function menuOpen(box, draw) {
    const button = box.querySelector("[aria-expanded=true]");
    waiting.get(box)?.disconnect();
    if (!button) return false;
    const closed = new MutationObserver(() => { closed.disconnect(); draw(); });
    closed.observe(button, {attributes: true, attributeFilter: ["aria-expanded"]});
    waiting.set(box, closed);
    return true;
  }

  function wanted({label, min, max, integer}) {
    if (min === undefined || max === undefined) return integer ? t("assembly.form.need_whole", {label}) : t("assembly.form.need", {label});
    return integer ? t("assembly.form.range_whole", {label, min, max}) : t("assembly.form.range", {label, min, max});
  }
  // The number in a field, or undefined for an empty optional one. Anything else is refused with the name of the field and what it takes.
  function numberIn(input, rules) {
    const {min, max, integer, optional} = rules, text = input.value.trim(), n = Number(text);
    if (!text && optional && !input.validity?.badInput) return undefined;
    if (!text || !Number.isFinite(n) || integer && !Number.isInteger(n) || n < (min ?? -Infinity) || n > (max ?? Infinity)) throw Error(wanted(rules));
    return n;
  }

  /** One number field, a stepper with spec.stepper. set gets each number that fits, as it is entered. -> {el, input, rules} */
  function numberField({stepper, value, key, integer = !!stepper, optional, onError, ...spec}, set) {
    const el = stepper ? K.stepper({...spec, value: value ?? ""}) : K.field({...(optional && {placeholder: OPTIONAL}), ...spec, type: "number", value: value ?? ""});
    const input = el.input || el.querySelector?.("input") || el, rules = {...spec, integer, optional};
    if (!stepper) {
      input.step = integer ? "1" : "any";
      if (spec.min !== undefined) input.min = String(spec.min);
      if (spec.max !== undefined) input.max = String(spec.max);
    }
    if (key) input.dataset.key = key;
    if (optional || onError) G.WaffleLazy.numericField(input, {...(optional && {optional}), ...(onError && {onError: line => { if (line) onError(wanted(rules)); }})});
    input.addEventListener("change", () => {
      let n;
      try { n = numberIn(input, rules); } catch { return; } // silent: probe. The field is marked, and its owner names it.
      set(n);
    });
    return {el, input, rules};
  }

  /** The number fields of a dialog. field(spec, set) draws one, and read() sets all that are shown, or throws at the first that does not fit. */
  function numbers() {
    const fields = new Set();
    return {
      field(spec, set) { const one = numberField(spec, set); fields.add({...one, set}); return one.el; },
      read() {
        for (const one of fields) {
          if (!one.input.isConnected) { fields.delete(one); continue; }
          try { one.set(numberIn(one.input, one.rules)); }
          catch (error) { one.input.setAttribute("aria-invalid", "true"); one.input.focus(); throw error; }
        }
      }
    };
  }

  /** A number field outside a dialog. commit(number) gets each number that fits. What does not fit stays, marked, and is told to the host. */
  const inlineNumber = ({commit, host, ...spec}) => numberField({...spec, onError: text => host.info(text)}, commit).el;

  const showError = (d, error) => d.update({status: K.statusLine(error?.message || String(error), {tone: "danger"})});
  /** Runs what a dialog's action does, once its number fields are read. A refusal goes to the status line and the dialog stays. */
  async function runChecked(d, fn, fields) {
    try {
      if (fields) { await G.WaffleLazy.finishNumericEdits(); fields.read(); }
      return await fn();
    } catch (error) {
      if (error?.name !== "AbortError" && !error?.cancelled) showError(d, error);
      return false;
    }
  }

  return Object.freeze({OPTIONAL, named, titled, severityOf, severityWord, severityDot, oneNotice, plural, small, byName, metaOf, menuOpen, numbers, inlineNumber, showError, runChecked});
})();
