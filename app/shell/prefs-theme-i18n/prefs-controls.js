"use strict";

globalThis.WafflePrefsControls = (() => {
  const doc = globalThis.document;
  const t = WaffleI18n.define({
    "prefs.units_key_help": "[Press {toggle-units} on the canvas to switch units.]",
    "prefs.ratsnest_key_help": "[Press {unrouted} on the board to show or hide them.]",
    "prefs.routing.conflict_help": "Last used remembers conflict mode changes for this session.[ {route-conflict} changes the mode.]",
    "prefs.routing.key_help": "[While routing, {route-bend} flips the corner.][ {route-mode} cycles its style.]",
    "prefs.imported_settings": "Imported settings",
    "prefs.keep_off": "Keep off",
    "prefs.the_imported_file_also_asks_to_turn_on_these_set": "The imported file also asks to turn on these settings. They stay off unless you tick them.",
    "prefs.turn_on": "Turn on",
    "prefs.turn_these_on": "Turn these on?"
  });
  // Help that names a key, drawn again when the keys or the language change. Without a key the plain help stays.
  const ROUTING = {kind:"pcb", facts:{tool:"route"}};
  const KEY_HELP = [["#prf-general-units-help", "prefs.units_key_help"], ["#prf-pcb-showRatsnest-help", "prefs.ratsnest_key_help", {kind:"pcb"}],
    ["#prf-routing-conflictMode-help", "prefs.routing.conflict_help", ROUTING], ["#prf-routing-spaceCyclesCorner-help", "prefs.routing.key_help", ROUTING]];
  const refreshKeyHelp = (root = doc.querySelector(".prf-dialog[open]")) => {
    if (root) for (const [selector, id, at] of KEY_HELP) {
      const help = root.querySelector(selector); if (!help) continue;
      const plain = help.dataset.plain ??= help.textContent, parts = WaffleNavCommon.shortcutParts(t(id), {}, {variant:"inline-keycap", ...at});
      help.classList.toggle("no-i18n", !!parts.length); help.replaceChildren(...parts.length ? parts : [plain]);
    }
  };
  globalThis.WaffleKeymap?.onChange(() => refreshKeyHelp());
  new MutationObserver(() => refreshKeyHelp()).observe(doc.documentElement, {attributes:true, attributeFilter:["lang"]});

  // The confirmation for held switches (F8): unticked boxes; only ticked ones are turned on. Each option is the setting's
  // name with its preference key as inline source on the muted line under it.
  async function chooseHeld(held) {
    const K = WaffleUIKit, boxes = held.map(([key, label]) => {
      const row = K.checkbox(label, {detail: ""}), code = doc.createElement("code");
      code.className = "ui-code";
      code.textContent = key;
      row.querySelector(".ui-row-detail").append(code);
      return row;
    });
    boxes[0].querySelector("input").autofocus = true;
    const note = doc.createElement("p"), accept = t("prefs.turn_on");
    note.className = "prf-note";
    note.textContent = t("prefs.the_imported_file_also_asks_to_turn_on_these_set");
    const dialog = WaffleShell.dialog({scope:"app", title:t("prefs.turn_these_on"), label:t("prefs.imported_settings"),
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
    let map = null;
    const result = importSettings(text, {keys: found => { map = WaffleKeymap.readMap(found); return []; }});
    if (map) {
      const problems = await WaffleKeymap.importAsked(map);
      if (problems) result.notes.push(...problems);
      else { result.applied.splice(result.applied.indexOf("key map"), 1); result.skipped.push("key map (your shortcuts are kept)"); }
    }
    const message = "Imported " + file.name + ": " + result.applied.join(", ") +
      (result.skipped.length ? " · skipped " + result.skipped.join(", ") : "") +
      (result.notes.length ? " · " + result.notes.join(" ") : "") +
      (result.held?.length ? " · left off: " + result.held.join(", ") : "");
    report(message);
    if (!result.held?.length) return;
    const keys = await chooseHeld(result.held.map(key => [key, guarded[key]]));
    for (const key of keys) set(key, true);
  }

  function enhance(container) {
    refreshKeyHelp(container);
    for (const input of container.querySelectorAll('.ui-settings-control > input[type="number"]')) {
      if (doc.activeElement === input) {
        input.addEventListener("blur", () => enhance(container), {once:true});
        continue;
      }
      const control = input.parentElement, unit = control.querySelector(".ui-field-unit");
      const label = (input.labels?.[0] || control.closest(".ui-settings-row")?.querySelector("label"))?.textContent.trim() || input.getAttribute("aria-label");
      if (input.placeholder && input.dataset.defaultValue) {
        input.title = input.placeholder;
        input.placeholder = input.dataset.defaultValue;
      }
      const box = WaffleUIKit.adoptStepper(input, {unit, label, boxClass: "prf-stepper", valueClass: "prf-step-value", buttonClass: "prf-step-button"});
      // A unit longer than a symbol (connections) gets the stepper's wider width, its word whole inside the field.
      if (unit?.textContent.length > 4) box.dataset.wide = "";
    }
  }
  // The shown page is drawn again when the keys change, and when a setting it shows changes by other means than its own
  // controls: in another window, by a key, a menu or code. What is being pressed or typed on it is finished first, and so
  // is a field that does not take what was typed. A page or section that keeps itself current is registered with `follows`.
  function follow(main, {on, shown, shows, redraw}) {
    const K = globalThis.WaffleKeymap, revision = () => K?.table().bindingRevision;
    let keys = revision(), acting = false, pressed = false, typed = null, stale = false, timer = 0;
    function draw() {
      if (!shown()) { stale = false; return; }
      if (pressed || typed || globalThis.WaffleSelectPopup?.isOpen() || main.querySelector("[aria-invalid=true]")) return;
      stale = false;
      const {scrollTop} = main;
      WaffleUIKit.keepFocus(main, () => redraw(false, false, true)); // (render: the same page again)
      main.scrollTop = scrollTop;
    }
    const later = () => { stale = true; clearTimeout(timer); timer = setTimeout(draw, 30); };
    for (const type of ["input", "change", "click"]) main.addEventListener(type, e => {
      acting = true; setTimeout(() => { acting = false; }, 0);
      typed = type === "input" && e.target.matches?.("input:not([type=checkbox],[type=radio],[type=range],[type=color]),textarea") ? e.target : null;
    }, true);
    main.addEventListener("pointerdown", () => { pressed = true; }, true);
    for (const type of ["pointerup", "pointercancel", "keyup", "focusout"]) doc.addEventListener(type, () => {
      if (type.startsWith("pointer")) pressed = false; else if (type === "focusout") typed = null;
      if (stale) later();
    }, true);
    on(e => { const page = shown(); if (page && (e.remote || !acting && !pressed) && shows(page, e.key)) later(); });
    K?.onChange(() => { const now = revision(); if (now !== keys) { keys = now; if (shown()) later(); } });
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
  async function confirmDefaults({id, title}) {
    const WaffleI18n = globalThis.WaffleI18n, t = WaffleI18n.define({
      "prefs.restore.prompt": "Restore defaults for {page}?",
      "prefs.restore.explanation": "Every setting on the {page} page returns to its default. Your projects and the other pages are not changed.",
      "prefs.restore.keyboard": "Every setting on the {page} page returns to its default, with the default key preset. Your custom shortcuts are kept, and your projects and the other pages are not changed.",
      "prefs.restore.action": "Restore defaults",
      "prefs.restore.complete": "Restored the defaults for {page}."
    });
    const page = WaffleI18n.text(title, ["prefs"]);
    const content = doc.createElement("p");
    content.textContent = t(id === "keyboard" ? "prefs.restore.keyboard" : "prefs.restore.explanation", {page});
    const accept = t("prefs.restore.action");
    const warning = WaffleShell.dialog({scope:"app", title:t("prefs.restore.prompt", {page}), body:[content],
      actions:[{label:WaffleI18n.text("Cancel", ["common"]), default:false}, {label:accept, variant:"danger", default:false}]});
    return (await warning.done) === accept ? t("prefs.restore.complete", {page}) : null;
  }
  return Object.freeze({enhance, follow, makeMovable, confirmDefaults, exportSettingsFile, importSettingsFile});
})();
