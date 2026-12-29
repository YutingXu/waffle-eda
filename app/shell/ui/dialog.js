"use strict";

globalThis.WaffleUI = (() => {
  const G = globalThis, doc = G.document;
  const docOf = n => G.WaffleHostDocuments?.docOf ? G.WaffleHostDocuments.docOf(n) : (n?.ownerDocument || (n?.nodeType === 9 ? n : doc) || null);
  const winOf = n => G.WaffleHostDocuments?.winOf ? G.WaffleHostDocuments.winOf(n) : (docOf(n)?.defaultView || G.window || G);
  const onDoc = fn => {
    if (G.WaffleHostDocuments?.onDocument) return G.WaffleHostDocuments.onDocument(fn);
    if (doc) fn({type: "attach", doc, win: G.window || G});
    return () => {};
  };
  const FIELD = "input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=hidden],[type=file],[type=range],[type=color]),select";
  const FOCUSABLE = "button, a[href], input:not([type=hidden]), select, textarea, details > summary, [contenteditable=true], [tabindex]";
  const visible = n => !!(n?.getClientRects?.().length && (winOf(n)?.getComputedStyle || getComputedStyle)(n).visibility === "visible");
  const focusableFromMarkup = n => !n.matches(":disabled")
    && !n.closest("[hidden],[inert],[aria-hidden=true],details:not([open]) > :not(summary)");
  const available = n => visible(n) && focusableFromMarkup(n);
  // The option of a radio group that the keyboard enters it by: the chosen one, else the one given.
  const chosenOf = n => n?.type === "radio" && n.name && [...n.getRootNode().querySelectorAll("input[type=radio]:checked")]
    .find(other => other.name === n.name && other.form === n.form && available(other)) || n;
  // Whether a section is open to the user: one that a click closes keeps `open` until it has faded out (motion.js).
  const disclosed = details => details.open && !details.classList.contains("ui-detail-closing");
  const dialogOptions = new WeakMap();
  const t = G.WaffleI18n?.define?.({"shell.dialog_left": "“{title}” closed because another project or draft was opened."}) ||
    ((k, a) => "“" + a.title + "” closed because another project or draft was opened.");
  let id = 0;

  function button(node, variant, size) {
    node.classList.add("ui-button");
    if (variant) node.dataset.variant = variant;
    if (size) node.dataset.size = size;
    if (node.tagName === "BUTTON" && !node.hasAttribute("type") && !node.form) node.type = "button";
    return node;
  }
  // Native action button. PDN's local button is the donor; button() still owns class and variant.
  function nativeButton(text, act, cls, title, options = {}) {
    const targetDoc = options.doc || doc;
    const node = targetDoc.createElement("button");
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    node.type = "button";
    const mapped = cls === "is-primary" || cls === "fp-go" ? "primary" : cls === "vs-danger" ? "danger" : undefined;
    button(node, options.variant ?? mapped, options.size);
    if (node.matches(".ui-tab, .ui-segment")) node.classList.remove("ui-button");
    if (title) node.title = title;
    if (options.ariaLabel) node.setAttribute("aria-label", options.ariaLabel);
    if (options.pressed != null) node.setAttribute("aria-pressed", String(!!options.pressed));
    if (options.disabled) node.disabled = true;
    if (act) node.onclick = act;
    if (options.run) node.addEventListener("click", options.run);
    return node;
  }
  // The small parts a dialog is built from. WaffleUIKit (lazy) hands out the same builders.
  function make(targetDoc, tag, cls, text) {
    const n = targetDoc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  /** The dialog and panel close button: the shared close icon, "Close" for assistive technology. */
  function closeButton(run, label = "Close", targetDoc = doc) {
    const b = make(targetDoc, "button", "ui-close", "×");
    b.type = "button"; b.setAttribute("aria-label", label); b.title = label;
    if (run) b.addEventListener("click", run);
    return b;
  }
  /** A state label. tone: info, success, warning, danger, accent or none (neutral). */
  function badge(text, tone, targetDoc = doc) {
    const b = make(targetDoc, "span", "ui-badge", text);
    if (tone) b.dataset.tone = tone;
    return b;
  }
  /** A spinner for a short wait with no measurable progress. */
  function spinner({label = "Working", size, doc: targetDoc = doc} = {}) {
    const s = make(targetDoc, "span", "ui-spinner"); s.setAttribute("role", "status"); s.setAttribute("aria-label", label);
    if (size) s.dataset.size = size;
    return s;
  }
  /** One muted line of state. */
  function statusLine(text, {tone, busy, doc: targetDoc = doc} = {}) {
    const s = make(targetDoc, "div", "ui-status-line");
    if (tone) s.dataset.tone = tone;
    if (busy) s.append(spinner({size: "sm", label: text, doc: targetDoc}));
    s.append(make(targetDoc, "span", "ui-status-text", text));
    s.setAttribute("role", "status");
    return s;
  }

  const footerOf = d => [...d.querySelectorAll(".ui-dialog-actions,.work-actions")].filter(n => n.closest("dialog") === d).at(-1);
  // A row's actions are its buttons; the builder's row keeps them in its end group (its start group holds utilities).
  const buttonsOf = footer => [...(footer?.children || [])].flatMap(n => n.classList?.contains("ui-split-foot-end") ? [...n.children] : [n])
    .filter(n => n.tagName === "BUTTON");
  const preferred = b => b.dataset.variant ? b.dataset.variant === "primary" : b.matches(".is-primary,.lib-primary");
  const defaultButton = buttons => buttons.find(b => b.matches("[data-ui-default]:not([data-ui-default=false])"))
    || buttons.find(b => preferred(b) && b.dataset.uiDefault !== "false");

  function orderActions(footer, buttons = buttonsOf(footer)) {
    const primary = buttons.filter(b => preferred(b) || b.matches("[data-variant=danger][data-ui-default]:not([data-ui-default=false])"));
    if (!primary.length || primary.length === buttons.length) return;
    const secondary = buttons.filter(b => !primary.includes(b));
    // The primary action ends the row on every platform.
    const ordered = [...secondary, ...primary];
    if (ordered.every((b, i) => b === buttons[i])) return;
    const d = docOf(footer) || doc;
    const focused = buttons.find(b => b === d.activeElement);
    // Keep other footer content in its original slots.
    if (footer.children.length === buttons.length) footer.append(...ordered);
    else {
      const slots = buttons.map(b => { const slot = d.createComment(""); b.replaceWith(slot); return slot; });
      slots.forEach((slot, i) => slot.replaceWith(ordered[i]));
    }
    focused?.focus({preventScroll:true});
  }
  // An action row takes the dialog's button variants and standard order (the primary action last). A surface hosted outside a dialog
  // (a Library editor tab) adopts its row the same way, so its actions match the modal dialog's.
  function adoptActions(actions, {order = "standard"} = {}) {
    actions.classList.add("ui-dialog-actions");
    const buttons = buttonsOf(actions);
    for (const b of buttons) button(b, b.dataset.variant || (preferred(b) ? "primary" : "secondary"));
    if (order === "standard") orderActions(actions, buttons);
    return actions;
  }
  // Keep the visible heading as the name, including after a rename or a language change.
  function labelBy(title, ...nodes) {
    title.id ||= "ui-heading-" + ++id;
    for (const node of nodes) node.setAttribute("aria-labelledby", title.id);
  }
  // Inner builders run first. Leave their names, explicit labels and native captions intact.
  function nameTables(root, title) {
    for (const table of root.querySelectorAll("table:not([aria-label],[aria-labelledby])")) {
      if (!table.caption) labelBy(title, table);
    }
  }
  // Every dialog belongs to the project and draft in front when it is adopted or opened, and closes when they are left:
  // the next project has other objects under the same IDs, and a draft keeps even the objects. scope:"app" is for a
  // dialog that is not about the open project, or that follows it itself; scope:"project" for one that follows the draft
  // and closes with the project. The mark stays on it as data-ui-scope.
  const waits = new WeakSet();
  function closeWhenLeft(d) {
    const host = G.WaffleNavHost;
    if (d.dataset.uiScope === "app" || waits.has(d) || !host?.on || !host.session) return;
    const end = G.WaffleProjectSession.whenLeft(host, () => {
      waits.delete(d);
      if (!d.open) return;
      const title = d.getAttribute("aria-label") || d.querySelector("h1,h2")?.textContent, before = host.lastInfo?.();
      // Closing takes the focus out of a field, which would commit what was typed there.
      const types = ["change", "blur", "focusout"], drop = event => event.stopImmediatePropagation();
      for (const type of types) d.addEventListener(type, drop, true);
      const active = docOf(d).activeElement;
      if (d.contains(active)) active.blur();
      d.close();
      for (const type of types) d.removeEventListener(type, drop, true);
      // The switch reports itself first, and both stay. An action stopped here says nothing itself.
      setTimeout(() => {
        const said = host.lastInfo?.();
        host.info?.((said && said !== before ? said + " " : "") + t("shell.dialog_left", {title}));
      });
    }, d.dataset.uiScope === "project" ? G.WaffleProjectSession.capture(host, {draft: false, object: false}) : undefined);
    waits.add(d);
    d.addEventListener("close", function closed() {
      if (d.open) return;
      d.removeEventListener("close", closed);
      end();
      waits.delete(d);
    });
  }
  function adoptDialog(d, {title = d.querySelector("h2"), body, actions = footerOf(d), sheet, modeless, initialFocus,
    order = "standard", defaultAction = true, scope} = {}) {
    d.classList.add("ui-dialog");
    if (sheet) d.classList.add("ui-sheet");
    if (modeless) d.dataset.uiModeless = "";
    if (scope) d.dataset.uiScope = scope;
    if (title) {
      title.classList.add("ui-dialog-title");
      if (!d.hasAttribute("aria-label") && !d.hasAttribute("aria-labelledby")) labelBy(title, d);
      nameTables(d, title);
    }
    for (const section of [].concat(body || [])) section?.classList?.add("ui-dialog-body");
    if (actions) adoptActions(actions, {order});
    if (!dialogOptions.has(d)) d.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
      const input = event.target, options = dialogOptions.get(d);
      if (!options.defaultAction || !input.matches?.(FIELD + ",input[type=checkbox],input[type=radio]") || input.closest("dialog") !== d || input.closest("[role=combobox]") || input.matches?.('[data-query-filter]')) return;
      if (input.form?.querySelector("button[type=submit],input[type=submit],button:not([type])")) return;
      const primary = defaultButton(buttonsOf(options.actions));
      if (!available(primary)) return;
      event.preventDefault();
      primary.click();
    });
    dialogOptions.set(d, {actions, initialFocus, defaultAction});
    closeWhenLeft(d);
    return d;
  }

  // The open modals of each document, in the order they opened. Only the topmost paints a backdrop: each one
  // under it is marked data-ui-covered, whose backdrop is transparent (controls.css), so stacked modals darken
  // the window once. openDialog keeps the stack, and setupDialogs' toggle listener keeps it for a modal opened
  // with a bare showModal(). A modal keeps its place: its toggle event, a task later, does not move it up. An
  // open modal stays modal until it closes, and its close is heard on the dialog itself, which may have left the
  // document by then: beforetoggle as it starts to close, so the modal under it dims the window in the same
  // frame, and close where that event does not fire.
  const modalStacks = new WeakMap();
  function restack(d, {opened = false, closing = false} = {}) {
    const owner = docOf(d) || doc, stack = (modalStacks.get(owner) || []).filter(n => n.open && n.isConnected && !(closing && n === d));
    if (opened && d.open && d.isConnected && !stack.includes(d)) {
      stack.push(d);
      closeWhenLeft(d);
      const closed = event => {
        if (event.type === "beforetoggle" && event.newState !== "closed") return;
        d.removeEventListener("beforetoggle", closed); d.removeEventListener("close", closed);
        restack(d, {closing:true});
      };
      d.addEventListener("beforetoggle", closed); d.addEventListener("close", closed);
    }
    if (!stack.includes(d)) d.removeAttribute("data-ui-covered");
    stack.forEach((n, i) => n.toggleAttribute("data-ui-covered", i < stack.length - 1));
    modalStacks.set(owner, stack);
  }
  // beforeRemove still sees the connected dialog. onClose runs after it leaves the document.
  function openDialog(d, {onClose, beforeRemove, quiet, ...options} = {}) {
    adoptDialog(d, options);
    d.addEventListener("close", () => {
      beforeRemove?.();
      d.remove();
      onClose?.();
    }, {once:true});
    (docOf(d) || doc).body.append(d);
    if (quiet) d.setAttribute("open", ""); // open, without show()'s focus
    else if (options.modeless) d.show();
    else { d.showModal(); restack(d, {opened:true}); }
    return d;
  }

  const SIZES = ["small", "medium", "large", "workspace"];
  // "primary dismiss" is one action in both roles (a lone Resume): drawn once, in the primary's place, with its face.
  const ROLES = ["primary", "dismiss", "alternative", "utility", "back", "primary dismiss"];
  // The end group's order, the same on every platform: alternatives, the dismiss, Back, and the primary at the far end.
  const RANK = {alternative:0, dismiss:1, back:2, primary:3};
  const SPLIT = ".ui-split-manager,.ui-split-workspace,.ui-split";
  const roleOf = action => action.role || (action.primary ? "primary" : "alternative");
  const has = (action, role) => roleOf(action).split(" ").includes(role);
  const rankOf = action => has(action, "primary") ? RANK.primary : RANK[roleOf(action)];

  // The one builder for a modal (docs/ui-library.md › Dialogs). The frame is plain (title, body sections, action row)
  // or banded (a head, optional strip tabs and toolbar, one body region, a foot band); tabs, a toolbar, a split
  // layout or a large size make it banded. The footer has a start group (footStart, utilities, then the status line)
  // and an end group (alternatives, the dismiss, Back, the primary). Escape runs the dismiss action; without one it
  // closes the dialog, resolving null. A dialog without action buttons has a × in its head, unless close:false makes
  // it a blocking hold, which only its owner ends.
  // A run gets the dialog and an AbortSignal. A run that returns a promise holds the dialog busy until it settles:
  // the actions that have a run are held (inert) and the action row is aria-busy. The dismiss is never held: it, and
  // Escape, stop the run (its signal aborts) and then do their own work; the actions without a run stay live too.
  // Any close aborts the signal and resolves as that close would. A run that settles after its dialog closed is not
  // lost: a failure, or a status it wrote after the close with false as its result, goes to the app's status
  // line (WaffleNavHost.info); a run that stops on the abort reports nothing. `value` is what `done` resolves for an
  // action (its label by default).
  // The dialog closes, resolving null, when the project or draft it was opened on is left (closeWhenLeft above), unless
  // it says scope:"app" or, for the draft alone, scope:"project".
  function dialog({title, body = [], actions = [{label:"Close", role:"primary"}], status, footStart = [], initialFocus, className = "",
    label, onClose, sheet = false, size = sheet ? "small" : "medium", frame, badges = [], meta, headActions = [], close, tabs, toolbar,
    labelWidth, height, form = false, modeless = false, focusMoved, scope, place, doc: targetDoc = doc} = {}) {
    const fail = why => { throw Error(`Dialog "${title}": ${why}.`); };
    const el = (tag, cls, text) => make(targetDoc, tag, cls, text);
    frame ??= tabs || toolbar || size === "large" || size === "workspace" || (body.length === 1 && body[0]?.matches?.(SPLIT)) ? "banded" : "plain";
    const banded = frame === "banded";
    if (!SIZES.includes(size)) fail(`size "${size}" is not one of ${SIZES.join(", ")}`);
    if (!banded && frame !== "plain") fail(`frame "${frame}" is neither plain nor banded`);
    if (!banded && (meta || headActions.length || tabs || toolbar)) fail("meta, head actions, tabs and a toolbar need the banded frame");
    if (labelWidth && ![96, 120, 160].includes(labelWidth)) fail(`labelWidth ${labelWidth} is not 96, 120 or 160`);
    const check = list => {
      const count = role => list.filter(action => has(action, role)).length;
      const unknown = list.find(action => !ROLES.includes(roleOf(action)));
      if (unknown) fail(`action role "${unknown.role}" is not one of ${ROLES.join(", ")}`);
      if (count("primary") > 1) fail("it has two primary actions");
      if (count("dismiss") > 1) fail("it has two dismiss actions");
      if (close === true && list.length) fail("a × and action buttons both close it");
      if (count("primary") && list.some(action => action.focus && has(action, "dismiss") && !has(action, "primary"))) fail("focus starts on the primary, not on the dismiss");
      return list;
    };
    check(actions);

    const d = el("dialog", ("work-dialog shell-dialog " + className).trim());
    if (banded) d.classList.add("ui-split-dialog");
    if (size === "large" || size === "workspace") d.dataset.size = size;
    if (labelWidth) d.dataset.labelWidth = String(labelWidth);
    // A height is a custom property, not an inline block-size, so a docked dialog's own height wins (components.css).
    if (height) { d.dataset.height = ""; d.style.setProperty("--ui-dialog-height", height + "px"); }
    if (label) d.setAttribute("aria-label", label);
    // form:true gives the dialog what a hand-built form dialog had on main: its fields belong to a form, so a text
    // field's Enter and a number field's Enter (numeric-fields.js submits the field's form after its value commits)
    // submit it, and the submit runs the default action as a click on it would (its busy hold; not with default:false
    // or while it is unavailable). The form lives outside the frame, tied to the fields by their form attribute, so the
    // frame keeps its structure; fields added later are tied as they come.
    const owner = form && el("form");
    if (owner) {
      owner.id = "ui-dialog-form-" + ++id; owner.hidden = true; owner.noValidate = true;
      owner.addEventListener("submit", event => {
        event.preventDefault();
        const options = dialogOptions.get(d), primary = options?.defaultAction === false ? null : defaultButton(buttonsOf(options?.actions));
        if (available(primary)) primary.click();
      });
      const tie = root => { for (const n of [root, ...root.querySelectorAll("input,select,textarea")]) if (n.matches("input,select,textarea") && !n.hasAttribute("form")) n.setAttribute("form", owner.id); };
      new MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) tie(n); }).observe(d, {childList:true, subtree:true});
      targetDoc.body.append(owner);
      d.addEventListener("close", () => owner.remove(), {once:true});
    }
    const heading = el("h2", null, title || "");
    const toMarks = list => list.map(mark => Array.isArray(mark) ? badge(mark[0], mark[1], targetDoc) : mark);
    let marks = toMarks(badges);
    // The banded body is one region, the tab strip's panel; a split layout in it fills the frame.
    const region = banded ? el("div") : null;
    let strip = null;
    if (tabs) {
      const K = G.WaffleUIKit || fail('tabs need WaffleUIKit: await WaffleLazy.need("WaffleUIKit") before opening the dialog');
      const items = tabs.items.map(item => [].concat(item));
      strip = K.tabs(items.map(([value, text = value]) => [value, text]),
        {value:tabs.value ?? items[0][0], onChange:tabs.onChange, strip:true, label:title, panel:region});
      items.forEach(([, , count], i) => { if (count != null) strip.children[i].append(" ", K.count(count)); });
    }
    let bar = null;
    if (toolbar) {
      bar = el("div", "ui-sheet-toolbar");
      bar.setAttribute("role", "toolbar");
      bar.setAttribute("aria-label", title || "");
      bar.append(...toolbar.map(item => item === "->" ? el("span", "ui-toolbar-spacer") : item === "|" ? el("span", "ui-toolbar-sep") : item));
    }
    // The footer and its two groups stay for the dialog's life, so an update moves no button that it keeps.
    const footer = el(banded ? "footer" : "div", banded ? "ui-split-foot" : "work-actions");
    const start = el("div", "ui-split-foot-start"), end = el("div", "ui-split-foot-end");
    let head = heading, closer = null, parts = [], dismiss = null, result = null, running = null;
    // A status line cut by its ellipsis shows its live text as its tooltip (tooltip.js), so it sets no title of its own.
    const statusOf = value => {
      if (!value) return null;
      const node = typeof value === "string" ? statusLine(value, {doc:targetDoc}) : value;
      node.classList.add("ui-dialog-status");
      if (!node.hasAttribute("role")) node.setAttribute("role", "status");
      return node;
    };
    let statusNode = statusOf(status);
    const statusText = () => (statusNode?.querySelector(".ui-status-text") || statusNode)?.textContent.trim() || "";
    // The shell's status line, where results outside a dialog are shown. False when there is no shell to show it.
    const notice = text => {
      const info = G.WaffleNavHost?.info;
      if (info && text) info(text);
      return !!info;
    };
    const inBody = n => !!n && (banded ? region.contains(n) : parts.some(part => part === n || part.contains?.(n)));
    // Where focus starts when the caller names none: the action marked focus, the first control in the body (the chosen
    // option of a radio group), then the primary (the dismiss when the primary is destructive); never a utility. So
    // Enter presses the button that looks chosen, and never one that destroys something.
    const marked = () => actions.find(action => action.focus)?.button;
    const firstControl = () => chosenOf((banded ? [region] : parts).flatMap(part => part.matches?.(FOCUSABLE) ? [part] : [...(part.querySelectorAll?.(FOCUSABLE) || [])])
      .find(n => n.tabIndex >= 0 && available(n)));
    const startPoint = () => {
      const primary = actions.find(action => has(action, "primary")), destructive = primary?.variant === "danger";
      const target = [marked(), firstControl(), !destructive && primary?.button, dismiss?.button,
        ...actions.filter(action => action.variant !== "danger" && !has(action, "utility")).map(action => action.button)].find(available);
      if (target) return target;
      heading.tabIndex = -1;
      return heading;
    };
    // An action that prepares its result first opens with the primary unavailable, so focus waits on the dismiss. It
    // moves on to the primary once that can be pressed, unless the person has moved it meanwhile.
    let waiting = null; // the dismiss that has the focus until the disabled primary can take it, and what watches for that
    const stopWaiting = event => { if (waiting && event?.target !== waiting.target) { waiting.observer.disconnect(); waiting = null; } };
    d.addEventListener("focusin", stopWaiting);
    const focusStart = () => {
      const target = startPoint(), primary = actions.find(action => has(action, "primary"));
      target.focus({preventScroll:true});
      stopWaiting();
      if (target !== dismiss?.button || !primary?.button.disabled || primary.variant === "danger" || primary.default === false) return;
      const observer = new (winOf(d).MutationObserver)(() => {
        if (!available(primary.button)) return;
        stopWaiting();
        if (targetDoc.activeElement === target) primary.button.focus({preventScroll:true});
      });
      waiting = {target, observer};
      observer.observe(primary.button, {attributes:true, attributeFilter:["disabled"]});
    };
    // While a run is busy, its held buttons are inert; release lets them go once it settles or is stopped.
    const hold = b => { if (running?.busy && !b.inert) { b.inert = true; running.held.add(b); } };
    const release = run => {
      for (const n of run.held) n.inert = false;
      run.held.clear();
      if (running === run || !running?.busy) footer.removeAttribute("aria-busy"); // not when a dismiss's run took over
    };
    // Only a status written after the stop is a result; the one shown until then told of work that has ended.
    const abort = run => { run.before = statusText(); run.controller.abort(); };
    const stop = () => {
      const run = running;
      running = null;
      release(run);
      abort(run);
    };

    // A lone dismiss in the end group is the primary (Close), unless it names its own variant (a Cancel that stops work).
    const actionButton = (action, lone = false) => {
      const b = button(el("button"), action.variant || (has(action, "primary") || lone ? "primary" : "secondary"), action.size);
      b.textContent = action.label;
      if (action.title) b.title = action.title;
      if (has(action, "primary")) b.classList.add("is-primary");
      if (action === dismiss) b.dataset.uiDismiss = "";
      if (action.default != null) b.dataset.uiDefault = String(action.default);
      if (action.disabled) b.disabled = true;
      const value = action.value === undefined ? action.label : action.value;
      b.addEventListener("click", async () => {
        if (!d.open) return;
        // One run at a time: a held action is inert, but a script can still click it. The dismiss stops the run;
        // an action without a run closes the dialog, which stops it too.
        if (running && action === dismiss) stop();
        else if (running && action.run) return;
        if (!action.run) { result = value; d.close(); return; }
        const run = running = {controller:new AbortController(), held:new Set(), busy:false};
        const stopped = () => run.controller.signal.aborted && d.open;
        let outcome;
        try {
          outcome = action.run(d, run.controller.signal);
          if (typeof outcome?.then === "function") {
            run.busy = true;
            for (const a of actions) if (a.run && a !== dismiss) hold(a.button);
            footer.setAttribute("aria-busy", "true");
            run.before = statusText();
            try { outcome = await outcome; } catch (error) {
              if (stopped()) return;
              if (d.open) throw error;
              if (error?.name !== "AbortError" && !notice(error?.message || String(error))) throw error;
              return;
            } finally {
              release(run);
              // Only restore lost focus. A modeless action can finish while the user works on the canvas.
              if (d.open && targetDoc.activeElement === targetDoc.body) { if (available(b)) b.focus({preventScroll:true}); else focusStart(); }
            }
            if (stopped()) return;
            if (outcome === false && !d.open && statusText() !== run.before) notice(statusText());
          }
        } finally { if (running === run) running = null; }
        if (outcome === false || !d.open) return;
        result = value;
        d.close();
      });
      action.button = b;
      if (action.run && action !== dismiss) hold(b);
      return b;
    };
    const renderActions = () => {
      const utilities = actions.filter(action => has(action, "utility"));
      const rest = actions.filter(action => !has(action, "utility")).sort((a, b) => rankOf(a) - rankOf(b));
      dismiss = actions.find(action => has(action, "dismiss")) || null;
      start.replaceChildren(...footStart, ...utilities.map(action => actionButton(action)), ...(statusNode ? [statusNode] : []));
      end.replaceChildren(...rest.map(action => actionButton(action, rest.length === 1 && action === dismiss)));
    };
    const placeStatus = next => {
      if (statusNode && next) statusNode.replaceWith(next);
      else if (statusNode) statusNode.remove();
      else if (next) start.append(next);
      statusNode = next;
    };
    // A group is in the footer while it holds something, and the footer is in the dialog while a group is.
    const syncFooter = () => {
      if (!start.childNodes.length) start.remove();
      else if (start.parentNode !== footer) footer.prepend(start);
      if (!end.childNodes.length) end.remove();
      else if (end.parentNode !== footer) footer.append(end);
      if (!footer.childNodes.length) footer.remove();
      else if (footer.parentNode !== d) d.append(footer);
    };
    // The head: the title and its badges; banded, the meta, head actions and ×; plain, a head row only for badges or ×.
    // The × is there when the dialog has no action buttons (close:false makes that a blocking hold).
    const wantsCloser = () => close ?? !actions.length;
    // The head keeps its × while it still wants one, so an update of meta or badges leaves a focused × focused.
    const renderHead = () => {
      closer = wantsCloser() ? closer || closeButton(() => d.close(), "Close", targetDoc) : null;
      const after = head.parentNode === d ? head.nextSibling : undefined;
      let next = heading;
      if (banded || marks.length || closer) {
        const main = el("div", "ui-split-head-main"), tail = [...(meta ? [el("span", "ui-split-meta", meta)] : []), ...headActions];
        if (closer) tail.push(closer);
        main.append(heading, ...marks);
        next = el(banded ? "header" : "div", banded ? "ui-split-head" : "ui-dialog-head");
        next.append(main);
        if (!banded) next.append(...tail); // the plain head ends in the × alone
        else if (tail.length) {
          const box = el("div", "ui-split-head-actions");
          box.append(...tail);
          next.append(box);
        }
      }
      if (head.parentNode === d) head.remove();
      head = next;
      if (after !== undefined) d.insertBefore(head, after);
    };
    // A body part is a node, or a string drawn as text.
    const placeBody = nodes => {
      const next = nodes.filter(Boolean).map(n => typeof n === "string" ? targetDoc.createTextNode(n) : n);
      if (banded) region.replaceChildren(...next);
      else {
        for (const n of parts) n.remove();
        for (const n of next) n.classList?.add("ui-dialog-body");
        head.after(...next);
      }
      parts = next;
    };
    renderHead();
    d.append(head, ...[strip, bar, region].filter(Boolean));
    placeBody(body);
    renderActions();
    syncFooter();

    // Escape (and any other close request) runs the dismiss, as its button would, even during a run; a disabled
    // dismiss lets Escape close the dialog, resolving null. A blocking hold ignores it. Escape is taken at keydown,
    // whose default is the close request, in Chromium and in WebKit (the macOS app passes keys to its web view as
    // they come); the cancel event covers a close request that does not start from a key.
    const holding = () => close === false && !actions.length;
    const cancel = event => {
      if (holding()) { event.preventDefault(); return; }
      if (!dismiss) return;
      event.preventDefault();
      if (dismiss.button.disabled) { result = null; d.close(); }
      else dismiss.button.click();
    };
    d.addEventListener("keydown", event => { if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing) cancel(event); });
    d.addEventListener("cancel", cancel);
    // Progress and its result share one frame: replace the title, body, actions or status in place. A status alone
    // swaps only the status line; buttons stay unless actions are given; the head changes only when its × comes or
    // goes, or when meta or badges change (the head line of a banded dialog that follows its state). Focus stays where
    // it was, or moves to the start point when its part went. A refused update changes nothing.
    d.update = ({title: nextTitle, body: nextBody, actions: nextActions, status: nextStatus, meta: nextMeta, badges: nextBadges} = {}) => {
      if (nextActions) check(nextActions);
      if (nextMeta !== undefined && nextMeta !== null && !banded) fail("meta needs the banded frame");
      const nextLine = nextStatus === undefined ? statusNode : statusOf(nextStatus);
      const active = targetDoc.activeElement, inside = d.contains(active);
      if (nextTitle !== undefined && nextTitle !== heading.textContent) {
        heading.textContent = nextTitle;
        for (const band of [bar, strip]) band?.setAttribute("aria-label", nextTitle);
      }
      if (nextBody) { placeBody(nextBody); nameTables(d, heading); }
      if (nextLine !== statusNode) placeStatus(nextLine);
      if (nextActions) { actions = nextActions; renderActions(); }
      syncFooter();
      const headChanged = nextMeta !== undefined || nextBadges !== undefined;
      if (nextMeta !== undefined) meta = nextMeta;
      if (nextBadges !== undefined) marks = toMarks(nextBadges);
      if (headChanged || !!closer !== wantsCloser()) renderHead();
      if (inside && d.contains(active)) { if (targetDoc.activeElement !== active) active.focus({preventScroll:true}); }
      else if (inside) focusStart();
      return d;
    };

    let settle;
    d.done = new Promise(resolve => {
      let settled = false;
      settle = () => {
        if (settled) return;
        settled = true;
        if (running) abort(running);
        resolve(result);
        onClose?.(result);
      };
      // Resolve the action when native modal state closes. Paint may remain
      // briefly on screen and its close event still owns removing the node.
      d.addEventListener("beforetoggle", event => {
        if (event.newState === "closed") queueMicrotask(() => { if (!d.open) settle(); });
      });
    });
    if (typeof initialFocus === "function") initialFocus = initialFocus(d);
    initialFocus ??= marked();
    // The native open focuses a body start point and scrolls it into view, so a tall dialog does not scroll to
    // its first control first. An action is focused after opening: the action row is sticky and already in view.
    if (initialFocus && !footer.contains(initialFocus)) initialFocus.autofocus = true;
    // A panel that waited for its code leaves the keyboard where the person has put it since (WaffleNavHost.watchFocus).
    const quiet = modeless && !!focusMoved?.();
    openDialog(d, {title:heading, modeless, quiet, body:banded ? [region] : parts, actions:footer, sheet:size === "small", scope, onClose:settle});
    const opened = targetDoc.activeElement;
    if (!available(initialFocus)) initialFocus = inBody(opened) && available(opened) ? chosenOf(opened) : null;
    // The browser starts a body that scrolls on the body itself, not on the first control in view there.
    // (A body node may be a control itself.)
    if (!quiet && initialFocus?.matches(".ui-dialog-body") && !initialFocus.matches(FOCUSABLE)) {
      const first = firstControl();
      if (first && first.getBoundingClientRect().bottom <= initialFocus.getBoundingClientRect().bottom) initialFocus = first;
    }
    if (quiet) { /* the keyboard stays */ } else if (initialFocus) initialFocus.focus({preventScroll:true}); else focusStart();
    // Before the first frame, once the caller has filled it.
    if (place) G.WaffleLazy.need("WaffleLayer").then(layer => { if (d.open) layer.placed(d, place); });
    return d;
  }

  let setupDialogsOff = null, openerOf = control => control;
  // From shell.js: its focusEditor and opener.
  function setupDialogs(focusEditor, opener) {
    openerOf = opener;
    setupDialogsOff?.();
    const cleanups = new WeakMap();
    setupDialogsOff = onDoc(({type, doc: d}) => {
      if (!d?.addEventListener) return;
      if (type === "detach") {
        cleanups.get(d)?.();
        cleanups.delete(d);
        return;
      }
      if (cleanups.has(d)) return;
      // Track the topmost modal through focus; DOM order can differ from the native stack.
      const modals = new WeakMap();
      let presses = 0;
      const onPress = () => { presses++; };
      const onFocusIn = event => {
        const dlg = event.target.closest?.("dialog:modal");
        if (!dlg || modals.has(dlg)) return;
        const from = event.relatedTarget;
        const state = {from, parent:from?.closest?.("dialog[open]") || modalStacks.get(d)?.at(-1), escaped:false};
        // A document view can draw its controls again while the dialog is open: the opener is then the one in its place.
        const view = from?.closest?.(".doc-view");
        if (view) state.place = G.WaffleUIKit?.placeOf(view, from);
        modals.set(dlg, state);
        // A later press can remove its own row, leaving focus on the body. Its focus is no longer
        // ours to restore, even when the press came before the queued close event (#653).
        dlg.addEventListener("beforetoggle", () => { state.closedAt = presses; }, {once:true});
        dlg.addEventListener("close", () => {
          modals.delete(dlg);
          const closedAt = state.closedAt ?? presses;
          (winOf(d).requestAnimationFrame || requestAnimationFrame)(() => {
            if (dlg.open || closedAt !== presses) return;
            if (state.place && !available(state.from)) state.from = state.place.find() || state.from;
            const current = d.activeElement;
            const modal = current?.closest?.("dialog:modal");
            if (modal || d.querySelector("dialog:modal")) {
              if ((!modal || modal === state.parent) && state.parent?.matches(":modal")) {
                if (available(state.from)) state.from.focus({preventScroll:true});
                else if (!modal && modalStacks.get(d)?.at(-1) === state.parent) state.parent.focus({preventScroll:true});
              }
              return;
            }
            const lost = current === d.body || !available(current);
            const returnToOpener = dlg.dataset.returnFocus === "opener" || (state.parent?.open && available(state.from)) || (state.from?.closest?.(".doc-view") && available(state.from));
            if (d !== doc) {
              if (lost && state.from && state.from !== d.body && available(state.from)) state.from.focus({preventScroll:true});
              return;
            }
            if (state.escaped && !returnToOpener && (lost || current === state.from)) focusEditor();
            else if (lost && state.from !== d.body && available(state.from)) state.from.focus({preventScroll:true});
            else if (lost) focusEditor();
          });
        }, {once:true});
        const preferredFocus = dialogOptions.get(dlg)?.initialFocus;
        const target = (typeof preferredFocus === "function" ? preferredFocus() : preferredFocus)
          || dlg.querySelector("[data-ui-initial-focus]") || chosenOf(event.target);
        if (target !== event.target && available(target)) target.focus({preventScroll:true});
      };
      const onModalKey = event => {
        if (event.defaultPrevented || event.isComposing) return;
        const dlg = event.target.closest?.("dialog:modal");
        if (!dlg) return;
        if (event.key === "Escape") {
          const state = modals.get(dlg);
          if (state && !event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
            state.escaped = true;
            // An inline menu or search input may consume Escape and leave the dialog open.
            setTimeout(() => { if (dlg.open) state.escaped = false; }, 0);
          }
          return;
        }
        if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
        const at = d.activeElement;
        const items = [...dlg.querySelectorAll(FOCUSABLE)].filter(n => n.tabIndex >= 0 && available(n));
        const tabbable = items.filter(node => {
          if (node.type !== "radio" || !node.name) return true;
          const group = items.filter(other => other.type === "radio" && other.name === node.name && other.form === node.form);
          return chosenOf(group.includes(at) ? at : event.shiftKey ? group.at(-1) : group[0]) === node;
        });
        tabbable.sort((a, b) => (a.tabIndex || Infinity) - (b.tabIndex || Infinity));
        const first = tabbable[0], last = tabbable.at(-1);
        const dest = at === dlg ? (event.shiftKey ? last : first) : event.shiftKey && at === first ? last : !event.shiftKey && at === last ? first : null;
        if (dest || !tabbable.length) {
          event.preventDefault();
          (dest || dlg).focus();
        }
      };
      // One keyboard model for tab lists and segmented radio groups (K.segmented and hand-built ones), on every
      // document: arrows, Home and End move along the group with a roving tabindex, and the choice follows the focus.
      // A K.list of choices has its own (kit.js, choices).
      const onTablistKey = event => {
        if (!/^(Arrow|Home$|End$)/.test(event.key) || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const group = event.target.closest?.(".ui-tabs[role=tablist],.ui-segmented[role=radiogroup]");
        if (!group) return;
        const role = group.getAttribute("role"), radio = role === "radiogroup";
        const selector = radio ? "button[role=radio]" : "[role=tab]";
        const items = () => [...group.querySelectorAll(selector)].filter(n =>
          n.closest("[role=" + role + "]") === group && available(n) && n.getAttribute("aria-disabled") !== "true");
        const choices = items(), at = choices.indexOf(event.target.closest(selector));
        if (at < 0) return;
        const vertical = group.getAttribute("aria-orientation") === "vertical";
        let step = (vertical || radio) && ({ArrowDown:1, ArrowUp:-1}[event.key] || 0);
        if (!vertical && !step) {
          step = {ArrowRight:1, ArrowLeft:-1}[event.key] || 0;
          if (step && (winOf(group).getComputedStyle || getComputedStyle)(group).direction === "rtl") step *= -1;
        }
        const next = step ? (at + step + choices.length) % choices.length
          : event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        // Focused first: a choice that draws its own group again (K.keepFocus) then keeps the keyboard on it.
        const state = radio ? "aria-checked" : "aria-selected";
        for (const n of choices) n.tabIndex = n === choices[next] ? 0 : -1;
        choices[next].focus();
        choices[next].click();
        const liveGroup = group.isConnected ? group : d.activeElement?.closest?.(".ui-tabs[role=tablist],.ui-segmented[role=radiogroup]");
        if (!liveGroup) return;
        const live = [...liveGroup.querySelectorAll(selector)].filter(n =>
          n.closest("[role=" + role + "]") === liveGroup && available(n) && n.getAttribute("aria-disabled") !== "true");
        const target = live.find(n => n.getAttribute(state) === "true") || live[next];
        for (const n of live) n.tabIndex = n === target ? 0 : -1;
        target?.focus();
      };
      const onToggle = ({target, newState}) => {
        if (target.tagName === "DIALOG" && newState === "open" && target.matches(":modal")) restack(target, {opened:true});
      };
      d.addEventListener("focusin", onFocusIn);
      d.addEventListener("pointerdown", onPress, true);
      d.addEventListener("keydown", onPress, true);
      d.addEventListener("keydown", onModalKey, true);
      d.addEventListener("keydown", onTablistKey);
      d.addEventListener("toggle", onToggle, true);
      cleanups.set(d, () => {
        d.removeEventListener("focusin", onFocusIn);
        d.removeEventListener("pointerdown", onPress, true);
        d.removeEventListener("keydown", onPress, true);
        d.removeEventListener("keydown", onModalKey, true);
        d.removeEventListener("keydown", onTablistKey);
        d.removeEventListener("toggle", onToggle, true);
      });
    });
  }

  // Single-line selects open Waffle's option list (shell/ui/select-popup.js, loaded on first use) instead of
  // the platform pop-up, which is placed from native pop-up button metrics and lands off the field.
  // Touch keeps the system picker; [data-native-select] on a select or an ancestor opts out.
  {
    const mac = /Mac|iP/.test(G.navigator?.userAgentData?.platform || G.navigator?.platform || "");
    const ours = s => s?.tagName === "SELECT" && !s.multiple && !(s.size > 1) && !s.disabled && !s.closest("[data-native-select]");
    const show = (s, back) => {
      const P = G.WaffleSelectPopup;
      if (P) P.open(s, back); else G.WaffleLazy?.need("WaffleSelectPopup").then(p => p.open(s, back), () => {});
    };
    const cleanups = new WeakMap();
    onDoc(({type, doc: d}) => {
      if (!d?.addEventListener) return;
      if (type === "detach") { cleanups.get(d)?.(); cleanups.delete(d); return; }
      if (cleanups.has(d)) return;
      let touch = false;
      // A menu has one active item. While focus is in a menu (a key opened it, or arrows moved in it), a mouse
      // or pen moving over another enabled item moves focus there, so the pointer and the keys share that one
      // item and hover never lights a second row (components.css draws hover only on the focused item, or in
      // a menu that does not hold focus). Submenus count as part of the menu that holds them.
      const onMenuMove = event => {
        if (event.pointerType === "touch" || event.buttons) return;
        const item = event.target.closest?.('[role^="menuitem"]');
        if (!item || item === d.activeElement || item.matches(':disabled,[aria-disabled="true"]')) return;
        let menu = item.closest('[role="menu"]');
        for (let outer = menu?.parentElement?.closest('[role="menu"]'); outer; outer = outer.parentElement?.closest('[role="menu"]')) menu = outer;
        if (menu?.contains(d.activeElement)) item.focus({preventScroll: true});
      };
      const onPointerDown = e => { touch = e.pointerType === "touch"; };
      const onMouseDown = e => {
        const s = e.target;
        if (e.button || touch || !ours(s)) return;
        const back = openerOf(s);
        e.preventDefault(); s.focus({preventScroll: true}); show(s, back);
      };
      const onKeyDown = e => {
        const s = e.target;
        if (!ours(s) || e.metaKey || e.ctrlKey || G.WaffleSelectPopup?.isOpen()) return;
        const arrow = e.key === "ArrowDown" || e.key === "ArrowUp";
        if (e.key === " " || e.key === "F4" || arrow && (e.altKey || mac)) { e.preventDefault(); show(s); }
      };
      d.addEventListener("pointermove", onMenuMove, true);
      d.addEventListener("pointerdown", onPointerDown, true);
      d.addEventListener("mousedown", onMouseDown, true);
      d.addEventListener("keydown", onKeyDown, true);
      cleanups.set(d, () => {
        d.removeEventListener("pointermove", onMenuMove, true);
        d.removeEventListener("pointerdown", onPointerDown, true);
        d.removeEventListener("mousedown", onMouseDown, true);
        d.removeEventListener("keydown", onKeyDown, true);
      });
    });
  }

  // Static .ui-search shell. WaffleUIKit.adoptSearch remains the enhancement
  // (clear button, match count, Escape). Pass type to set type="search" while cold.
  function searchField(input, {cls, type, accessory, size} = {}) {
    const targetDoc = docOf(input) || doc;
    const box = targetDoc.createElement("div");
    box.className = "ui-search" + (cls ? " " + cls : "");
    if (size) box.dataset.size = size;
    input.classList.add("ui-field");
    if (type) input.type = "search";
    const searchIcon = targetDoc === doc ? WaffleNavCommon.icon("search") : targetDoc.importNode(WaffleNavCommon.icon("search"), true);
    box.append(searchIcon, input);
    if (accessory) box.append(accessory);
    return G.WaffleUIKit?.adoptSearch(input) || box;
  }

  // One yes/no question. The title asks it (a question mark in any script), the message says what follows from yes.
  function confirm(message, {title, confirmLabel = "Continue", cancelLabel = "Cancel", danger = false, scope, doc: targetDoc = doc} = {}) {
    if (!/[?？؟;]/.test(title)) throw Error(`Confirmation "${title}": its title asks the question.`);
    if (!targetDoc?.body || typeof HTMLDialogElement === "undefined") return Promise.resolve(true);
    const p = targetDoc.createElement("p"); p.textContent = String(message);
    return dialog({title, scope, doc: targetDoc, body: [p], actions: [
      {label: cancelLabel, role: "dismiss", value: false},
      {label: confirmLabel, role: "primary", variant: danger ? "danger" : "primary", value: true},
    ]}).done.then(ok => ok === true);
  }

  return {labelBy, nameTables, adoptDialog, adoptActions, orderActions, button, nativeButton, closeButton, badge, spinner, statusLine, dialog, confirm, openDialog,
    setupDialogs, searchField, FIELD, visible, available, disclosed, focusableFromMarkup};
})();
