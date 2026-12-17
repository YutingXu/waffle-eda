"use strict";

globalThis.WafflePrefsControls = (() => {
  const doc = globalThis.document;
  const t = WaffleI18n.define({
    "prefs.units_key_help": "Press {shortcut} on the canvas to switch units.",
    "prefs.ratsnest_key_help": "Press {shortcut} on the board to show or hide them.",
    "prefs.imported_settings": "Imported settings",
    "prefs.keep_off": "Keep off",
    "prefs.the_imported_file_also_asks_to_turn_on_these_set": "The imported file also asks to turn on these settings. They stay off unless you tick them.",
    "prefs.turn_on_ticked": "Turn on ticked",
    "prefs.turn_these_on": "Turn these on?"
  });
  // Help that names a key reads "Press [key] …" with the inline keycap. The plain sentence stays when no key is bound.
  const KEY_HELP = [
    ["#prf-general-units-help", "toggle-units", null, "prefs.units_key_help"],
    ["#prf-pcb-showRatsnest-help", "unrouted", "pcb", "prefs.ratsnest_key_help"],
  ];
  function keyHelp(help, action, kind, id) {
    if (!help) return;
    const binding = globalThis.WaffleKeymap?.hintKey(action, kind ?? globalThis.WaffleNavHost?.doc?.()?.kind);
    help.dataset.plain ??= help.textContent;
    if (!binding) { help.textContent = help.dataset.plain; return; }
    help.classList.add("no-i18n");
    const marker = "\uFFFC";
    const [before, after] = t(id, {shortcut:marker}).split(marker);
    help.replaceChildren(before, WaffleShortcut.render(binding, {variant:"inline-keycap"}), after ?? "");
  }
  const refreshKeyHelp = (root = doc.querySelector(".prf-dialog[open]")) => {
    if (root) for (const [selector, ...rest] of KEY_HELP) keyHelp(root.querySelector(selector), ...rest);
  };
  globalThis.WaffleKeymap?.onChange(() => refreshKeyHelp());
  new MutationObserver(() => refreshKeyHelp()).observe(doc.documentElement, {attributes:true, attributeFilter:["lang"]});

  // The confirmation for held switches (F8): unticked boxes; only ticked ones are turned on.
  async function chooseHeld(held) {
    const boxes = held.map(([key, label]) => {
      const row = doc.createElement("label"), box = doc.createElement("input"), caption = doc.createElement("span"), code = doc.createElement("code");
      row.className = "ui-checkbox-row";
      box.className = "ui-checkbox";
      box.type = "checkbox";
      // The preference key is inline source (.ui-code) after the label, not a second parenthesis inside it.
      code.className = "ui-code";
      code.textContent = key;
      caption.append(label + " ", code);
      row.append(box, caption);
      return row;
    });
    boxes[0].querySelector("input").autofocus = true;
    const note = doc.createElement("p"), accept = t("prefs.turn_on_ticked");
    note.className = "prf-note";
    note.textContent = t("prefs.the_imported_file_also_asks_to_turn_on_these_set");
    const dialog = WaffleShell.dialog({title:t("prefs.turn_these_on"), label:t("prefs.imported_settings"),
      className:"prf-held", body:[note, ...boxes],
      actions:[{label:t("prefs.keep_off")}, {label:accept, primary:true, default:false}]});
    if (await dialog.done !== accept) return [];
    return held.filter((_, index) => boxes[index].querySelector("input").checked).map(([key]) => key);
  }

  function download(name, text, host) {
    if (host?.exportFile) { try { return host.exportFile(name, text); } catch {} }
    const url = URL.createObjectURL(new Blob([text + "\n"], {type: "application/json"}));
    const link = doc.createElement("a");
    link.href = url;
    link.download = name;
    doc.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportSettingsFile(contents, {host, status}) {
    const saved = download("waffle-settings.json", contents, host);
    function done() {
      status("Exported waffle-settings.json: preferences, appearance, key map and panel layout (no API keys).");
      host?.info?.("Settings exported to waffle-settings.json");
    }
    if (saved?.then) return saved.then(ok => { if (ok !== false) done(); });
    done();
  }

  async function importSettingsFile(file, {importSettings, guarded, set, report}) {
    const text = file.text ? await file.text() : new TextDecoder().decode(await file.arrayBuffer());
    const result = importSettings(text);
    const message = "Imported " + file.name + ": " + result.applied.join(", ") +
      (result.skipped.length ? " · skipped " + result.skipped.join(", ") : "") +
      (result.notes.length ? " · " + result.notes.join(" ") : "") +
      (result.held?.length ? " · left off: " + result.held.join(", ") : "");
    report(message);
    if (!result.held?.length) return [];
    const keys = await chooseHeld(result.held.map(key => [key, guarded[key]]));
    for (const key of keys) set(key, true);
    return keys;
  }

  function enhance(container) {
    refreshKeyHelp(container);
    for (const [sel, cls] of [
      [".prf-group", "ui-settings-group"], [".prf-heading", "ui-settings-group-title"],
      [".prf-row", "ui-settings-row"], [".prf-label", "ui-settings-label"],
      [".prf-help", "ui-settings-help"], [".prf-control", "ui-settings-control"],
      [".prf-reset", "ui-settings-reset"],
    ]) for (const node of container.querySelectorAll(sel)) node.classList.add(cls);
    for (const input of container.querySelectorAll('.prf-control > input[type="number"]')) {
      if (doc.activeElement === input) {
        input.addEventListener("blur", () => enhance(container), {once:true});
        continue;
      }
      const control = input.parentElement, unit = control.querySelector(".prf-unit");
      const label = (input.labels?.[0] || control.closest(".prf-row")?.querySelector("label"))?.textContent.trim() || input.getAttribute("aria-label");
      if (input.placeholder && input.dataset.defaultValue) {
        input.title = input.placeholder;
        input.placeholder = input.dataset.defaultValue;
      }
      const abbreviate = unit?.textContent === "connections";
      const box = WaffleUIKit.adoptStepper(input, {
        unit: abbreviate ? null : unit,
        label,
        boxClass: "prf-stepper",
        valueClass: "prf-step-value",
        buttonClass: "prf-step-button"
      });
      if (abbreviate) {
        const description = doc.createElement("span");
        description.className = "visually-hidden";
        description.textContent = unit.textContent;
        description.id = input.id + "-unit";
        unit.title = unit.textContent;
        unit.textContent = "conn.";
        unit.setAttribute("aria-hidden", "true");
        unit.classList.add("ui-field-unit");
        const described = (input.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
        if (!described.includes(description.id)) input.setAttribute("aria-describedby", [description.id, ...described].join(" "));
        box.querySelector(".ui-stepper-value").append(description, unit);
      }
    }
  }
  function makeMovable(dialog, handle) {
    const roundWithCSS = CSS.supports("top","round(1px,1px)");
    function center() {
      for (const axis of ["x","y"]) dialog.style.removeProperty("--prf-window-" + axis);
      if (roundWithCSS) return;
      const style = getComputedStyle(dialog);
      for (const [axis,edge] of [["x","left"],["y","top"]]) {
        dialog.style.removeProperty("--prf-center-" + axis);
        const value = parseFloat(style[edge]);
        if (Number.isFinite(value)) dialog.style.setProperty("--prf-center-" + axis, Math.round(value) + "px");
      }
    }
    center();
    handle.addEventListener("pointerdown", event => {
      if (!event.isPrimary || event.pointerType === "touch" || event.button !== 0 || event.target.closest("button")) return;
      event.preventDefault();
      const {left,top,width,height} = dialog.getBoundingClientRect(), x = event.clientX, y = event.clientY, id = event.pointerId;
      const move = event => {
        if (event.pointerId !== id) return;
        const constrain = (value, space) => Math.round(Math.max(8, Math.min(space - 8, value)));
        dialog.style.setProperty("--prf-window-x", constrain(left + event.clientX - x, innerWidth - width) + "px");
        // Never under the title bar and its window controls (--window-caption-height in the native apps).
        const safeTop = Math.max(8, (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0) + 8);
        dialog.style.setProperty("--prf-window-y", Math.max(safeTop, constrain(top + event.clientY - y, innerHeight - height)) + "px");
      };
      globalThis.WafflePointerDrag.follow(handle, event, {move});
    });
    globalThis.addEventListener("resize", center);
  }
  async function confirmDefaults(title) {
    const WaffleI18n = globalThis.WaffleI18n, t = WaffleI18n.define({
      "prefs.restore.prompt": "Restore defaults for {page}?",
      "prefs.restore.explanation": "This restores the default preferences for {page}.",
      "prefs.restore.action": "Restore Defaults",
      "prefs.restore.complete": "Restored the defaults for {page}."
    });
    const page = WaffleI18n.text(title, ["prefs"]);
    const content = doc.createElement("p");
    content.textContent = t("prefs.restore.explanation", {page});
    const accept = t("prefs.restore.action");
    const warning = WaffleShell.dialog({title:t("prefs.restore.prompt", {page}), body:[content],
      actions:[{label:WaffleI18n.text("Cancel", ["common"]), default:false}, {label:accept, variant:"danger", default:false}]});
    return (await warning.done) === accept ? t("prefs.restore.complete", {page}) : null;
  }
  return Object.freeze({enhance, makeMovable, confirmDefaults, exportSettingsFile, importSettingsFile});
})();
