"use strict";
globalThis.WaffleCalculatorPanel = (() => {
  const G = globalThis, C = G.WaffleCalc, Context = G.WaffleCalculatorContext, U = G.Waffle.units;
  const specs = new Map(C.list().map(c => [c.id,c])), calculations = new Map();
  // Secondary inputs tucked into a closed section to keep primary inputs scannable.
  const SECONDARY = {
    track_width: {title: "Board and thermal", keys: new Set(["board", "plane", "conductivity", "length", "ambient"])},
    current_capacity: {title: "Board and thermal", keys: new Set(["board", "plane", "conductivity", "method"])},
    via_current: {title: "Span and ambient", keys: new Set(["ambient", "from", "to"])},
    impedance: {title: "Solder mask and advanced", keys: new Set(["mask", "mask_er", "ground", "etch", "freq"])},
    track_resistance: {title: "Thermal and layer", keys: new Set(["temperature", "rise", "layer"])},
    divider: {title: "Range and bias", keys: new Set(["rmin", "rmax", "iadj"])},
    derating: {title: "Curve and margin", keys: new Set(["knee", "tmax", "margin"])}
  };
  // The modifiers row of the IPC-2152 chart method, and the rows its four factors become.
  const MODIFIERS = /^modifiers cu·board·plane·k$/, MODIFIER_NAMES = ["Copper", "Board", "Plane", "Conductivity"];
  let host, root, controls, observer, listeners = [], job, reader, ruleLoad;
  let current = "track_width", manual = {}, edits = {}, pinned = false, held, live, shown, manualPick = false;
  let formKey, formTarget, outputKey, boardRead, reviewed;
  try {
    const prefs = JSON.parse(localStorage.getItem("atrium-calculators") || "{}");
    if (specs.has(prefs.current)) current = prefs.current;
    if (prefs.values && typeof prefs.values === "object") manual = prefs.values;
  } catch { /* Optional workspace preferences. */ }
  function save() { try { localStorage.setItem("atrium-calculators",JSON.stringify({current,values:manual})); } catch {} }
  function el(tag, text, cls, attrs = {}) { return WaffleNavCommon.elWithAttributes(tag, text, cls, attrs); }
  // The library's section (its markup is the contract, so the panel needs no kit): a head, or a closed disclosure.
  function section(title, {quiet, collapsible, actions = []} = {}, ...content) {
    const s = el(collapsible ? "details" : "section", null, "ui-section" + (collapsible ? " calc-disc" : "")), head = el(collapsible ? "summary" : "div", null, "ui-section-head" + (collapsible ? " ui-disclosure-marker" : ""));
    if (quiet) head.dataset.quiet = "";
    head.append(el("h3", title, "ui-section-title"));
    if (actions.length) { const a = el("div", null, "ui-section-actions"); a.append(...actions); head.append(a); }
    s.append(head, ...content);
    return s;
  }
  // A read-only property row; headline is the 20 px result face, alt a second value under it.
  function valueRow(label, text, {headline, alt} = {}) {
    const row = el("div", null, "ui-prop-row"), value = el("span", text, "ui-prop-value ui-selectable");
    if (headline) value.dataset.headline = "";
    row.append(el("span", label), value);
    if (alt) row.append(el("span", alt, "ui-prop-help"));
    return row;
  }
  function notice(cls,tone,text,actions) {
    const n = el("div",null,"ui-notice " + cls,{"data-tone":tone});
    const body = el("span",text,"ui-notice-text");
    n.append(el("span",null,"ui-dot",{"aria-hidden":"true"}),body);
    if (actions?.length) {
      const box = el("span",null,"ui-notice-actions");
      box.append(...actions);
      n.append(box);
    }
    return {node:n,body};
  }
  function build() {
    root = el("section",null,"panel panel-calc",{"aria-labelledby":"calc-heading",tabindex:"-1"});
    const head = el("header",null,"pane-heading calc-head"), heading = el("h2","Calculators",null,{id:"calc-heading"});
    const close = el("button","×","ui-close",{type:"button","aria-label":"Close Calculators",title:"Close Calculators"});
    close.onclick = () => toggle(false);
    head.append(heading,close);
    const tools = el("div",null,"calc-tools"), picker = el("select",null,"calc-pick ui-field",{"aria-label":"Calculator"});
    const groups = new Map();
    for (const c of specs.values()) {
      if (!groups.has(c.group)) { const group = el("optgroup",null,null,{label:c.group}); groups.set(c.group,group); picker.append(group); }
      groups.get(c.group).append(el("option",c.title,null,{value:c.id}));
    }
    // Pin: a lone state in the toolbar, a quiet toggle button with one label.
    const pin = el("button","Pin","calc-button ui-button",{type:"button","aria-label":"Pin calculator","aria-pressed":"false","data-variant":"quiet"});
    picker.onchange = () => { current = picker.value; manualPick = true; save(); render(); };
    pin.onclick = () => {
      pinned = !pinned; held = pinned ? shown : null; manualPick = false;
      pin.setAttribute("aria-pressed",String(pinned));
      // A selection may have changed between the last frame and this click.
      if (pinned) render(); else refresh(true,true);
    };
    tools.append(picker,pin);
    const scroll = el("div",null,"calc-body pane-scroll");
    const context = el("div",null,"calc-context");
    const statusDot = el("span",null,"ui-dot calc-dot",{"aria-hidden":"true"});
    const modeLabel = el("span","Manual","calc-mode-label");
    const source = el("span",null,"calc-board");
    context.append(statusDot,modeLabel,source);
    const out = el("div",null,"calc-out",{"aria-live":"polite"});
    const apply = el("button","Apply","calc-button ui-button",{type:"button","data-variant":"primary","data-size":"sm"});
    const {node:proposal,body:summary} = notice("calc-proposal","accent",null,[apply]);
    proposal.hidden = true;
    const form = el("form",null,"calc-form"), notes = el("div",null,"calc-notes");
    form.onsubmit = e => e.preventDefault();
    scroll.append(context,out,proposal,form,notes); root.append(head,tools,scroll);
    root.addEventListener("keydown",e => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); toggle(false); }
    });
    controls = {picker,pin,statusDot,modeLabel,source,out,proposal,summary,apply,form,notes};
  }
  function active() {
    if (!root?.isConnected || root.hidden || root.classList.contains("dock-inactive") || document.hidden) return false;
    const side = root.closest("#properties") ? "right" : root.closest("#navigator") ? "left" : null;
    return !side || !document.body.classList.contains("hide-" + side);
  }
  function stopListening() {
    for (const off of listeners) off();
    listeners = []; job?.cancel(); job = null;
    reader = null; boardRead = null; reviewed = null; outputKey = null;
    if (controls) controls.proposal.hidden = true;
  }
  function queue() {
    if (!active()) return;
    job?.cancel();
    if (host.stageEdit) job = host.stageEdit("rules","calculators",() => { job = null; if (active()) refresh(); });
    else { const id = requestAnimationFrame(() => { job = null; if (active()) refresh(); }); job = {cancel:() => cancelAnimationFrame(id)}; }
  }
  function visibility() {
    if (!active()) { if (listeners.length) stopListening(); return; }
    if (listeners.length) return;
    reader = Context.createReader(host);
    const subscribe = (type,fn) => listeners.push(host.on(type,fn));
    for (const type of ["selection","highlight","change","replace","document"]) subscribe(type,queue);
    if (G.WaffleCollabLock?.on) listeners.push(G.WaffleCollabLock.on(event => {
      if (active() && shown && (!event?.doc || event.doc === shown.doc.id || event.doc === shown.board?.id)) compute();
    }));
    refresh(true);
  }
  function sameTarget(a,b) { return !!a && !!b && a.project === b.project && a.doc === b.doc && a.selection === b.selection; }
  function refresh(fresh = false, follow = false) {
    if (!reader) return;
    const next = reader.read({fresh,preferNet:host.highlightSelected()}), changed = !sameTarget(live,next);
    if (next === live && !fresh && !follow) return;
    if (live?.project !== next.project) { held = null; edits = {}; calculations.clear(); }
    if (!pinned && changed) { edits = {}; manualPick = false; }
    live = next;
    if (pinned && (!held || sameTarget(held,next))) held = next;
    shown = pinned ? held : live;
    if (!pinned && !manualPick && shown.facts?.id && (changed || follow || !shown.facts.fields[current])) current = shown.facts.id;
    render();
    if (shown.needsRuleQuery && !G.WaffleDesignQuery && !ruleLoad) {
      ruleLoad = G.WaffleLazy.need("WaffleDesignQuery").then(() => {
        if (active()) refresh(true,true);
      },error => {if (active()) host.info(error.message);}).finally(() => {ruleLoad=null;});
    }
  }
  function boardCtx(view) {
    if (!view.board) return {};
    if (boardRead?.view !== view) {
      const stack = G.WaffleStackup.get(view.board,view.defs);
      boardRead = {view,ctx:{doc:view.board,defs:view.defs,stack,signature:JSON.stringify(stack.layers)}};
    }
    return boardRead.ctx;
  }
  function inputsFor(view) {
    return {...manual[current],...view.facts?.fields[current],...edits[current]};
  }
  function inputText(f,value,unit) {
    if (value == null || value === "") return "";
    return f.unit === "mm" && typeof value === "number" ? String(U.value(value,unit,8)) : typeof value === "number" ? String(+value.toPrecision(7)) : String(value);
  }
  function isFieldHidden(c,key,fields) {
    if (c.id === "impedance") {
      const structure = fields.structure || "microstrip", mode = fields.mode || "single";
      if (key === "gap" && mode !== "differential") return true;
      if ((key === "height" || key === "mask" || key === "mask_er") && structure === "stripline") return true;
      if ((key === "h1" || key === "h2") && structure !== "stripline") return true;
    } else if (c.id === "divider") {
      const solve = fields.solve || "resistors";
      if (solve === "resistors" && (key === "top" || key === "bottom")) return true;
      if (solve === "voltage" && (key === "vout" || key === "series" || key === "rmin" || key === "rmax")) return true;
    } else if (c.id === "current_capacity") {
      const solve = fields.solve || "current";
      if (key === solve) return true;
    }
    return false;
  }
  function syncFieldVisibility(c,fields) {
    const {form} = controls;
    for (const row of form.querySelectorAll(".calc-row")) {
      row.hidden = isFieldHidden(c,row.dataset.fieldKey,fields);
    }
    const adv = form.querySelector(".calc-adv");
    if (adv) {
      const visible = [...adv.querySelectorAll(".calc-row")].filter(r => !r.hidden);
      adv.hidden = !visible.length;
      const badge = adv.querySelector(".calc-adv-count");
      if (badge) badge.textContent = String(visible.length);
      const bound = shown?.facts?.fields[current];
      if (bound && visible.some(r => Object.hasOwn(bound,r.dataset.fieldKey))) adv.open = true;
    }
  }
  function buildFieldRow(c,f,layers,unit) {
    const id = "calc-" + c.id + "-" + f.key;
    const row = el("div",null,"ui-prop-row calc-row");
    row.dataset.fieldKey = f.key;
    const label = el("label",f.label,"calc-label",{for:id,title:f.label});
    let input, control;
    if (f.kind === "choice") {
      input = el("select",null,"ui-field",{id});
      const layerField = ["impedance","via_current"].includes(c.id) && ["layer","from","to"].includes(f.key);
      const source = layerField ? [["",layers.length ? "Default" : "No board"],...layers.map(l => [l.key,l.name || l.key])] : f.choices;
      for (const [value,title] of source) input.append(el("option",title,null,{value}));
      input.disabled = layerField && !layers.length;
      control = input;
    } else {
      const engineering = c.id === "eseries" && f.key === "value";
      input = el("input",null,"ui-field",{id,type:"text",inputmode:engineering ? "text" : "decimal",autocomplete:"off",spellcheck:"false"});
      input.placeholder = inputText(f,f.default,unit);
      const physical = f.key === "rise" && f.unit === "°C" ? "Δ°C" : f.unit === "oz" ? "oz/ft²" : f.unit === "W/m·K" ? "W/m/K" : f.unit;
      const display = physical === "mm" ? unit : physical;
      G.WaffleLazy?.numericField?.(input,{unit:display,storageUnit:physical,nanometres:physical === "mm",
        min:f.min,max:f.max,optional:true,
        // This panel updates its calculator immediately on plain native edits.
        nativeInput:raw => !raw.trim() || Number.isFinite(Number(raw)) || f.unit === "mm" && Number.isFinite(U.parse(raw.replace(",","."),unit))});
      const unitText = f.unit === "mm" ? unit : f.unit || "";
      if (unitText) {
        control = el("span",null,"ui-field-measure");
        control.append(input,el("span",unitText,"ui-field-unit"));
      } else {
        control = input;
      }
    }
    const calcId = c.id;
    input.dataset.key = f.key;
    input.addEventListener(f.kind === "choice" ? "change" : "input",() => {
      if (calcId !== current || !shown) return;
      const bound = shown.facts?.fields[calcId], local = !!bound && Object.hasOwn(bound,f.key);
      const store = local ? (edits[calcId] ||= {}) : (manual[calcId] ||= {});
      if (!input.value.trim()) {
        if (local) store[f.key] = ""; else delete store[f.key];
      } else if (f.unit === "mm") {
        const mm = U.parse(input.value.replace(",","."),unit);
        store[f.key] = Number.isFinite(mm) ? mm : input.value; // Keep partial text visible while typing.
      } else store[f.key] = input.value;
      input.dataset.value = inputText(f,store[f.key],unit);
      if (!local) save();
      if (f.kind === "choice") syncFieldVisibility(c,inputsFor(shown));
      compute();
    });
    row.append(label,control);
    return row;
  }
  function paintFields(c,layers,unit) {
    const {form,notes} = controls;
    form.replaceChildren();
    const sec = section("Inputs", {quiet: true});
    const groupSpec = SECONDARY[c.id];
    const primaryRows = [], secondaryRows = [];
    for (const f of c.inputs) {
      const row = buildFieldRow(c,f,layers,unit);
      if (groupSpec?.keys.has(f.key)) secondaryRows.push(row);
      else primaryRows.push(row);
    }
    for (const r of primaryRows) sec.append(r);
    form.append(sec);
    if (secondaryRows.length) {
      const adv = section(groupSpec.title, {collapsible: true, actions: [el("span",String(secondaryRows.length),"ui-count calc-adv-count")]}, ...secondaryRows);
      adv.classList.add("calc-adv");
      form.append(adv);
    }
    const formula = section("Formula and assumptions", {collapsible: true}, el("pre",c.formula.join("\n"),"calc-formula"));
    for (const [title,items] of [[null,c.assumptions],["Sources",c.sources]]) {
      if (title) formula.append(el("h3",title));
      const list = el("ul"); for (const line of items) list.append(el("li",line)); formula.append(list);
    }
    notes.replaceChildren(formula);
  }
  function render() {
    if (!shown) return;
    const c = specs.get(current), ctx = c.group === "PCB" ? boardCtx(shown) : {}, unit = host.units(), fields = inputsFor(shown);
    const layers = ctx.stack?.layers.filter(G.WaffleStackup.isCopper) || [];
    const key = JSON.stringify([current,unit,layers.map(l => [l.key,l.name])]);
    controls.picker.value = current;
    if (key !== formKey) { formKey = key; paintFields(c,layers,unit); }
    const targetChanged = !sameTarget(formTarget,shown);
    formTarget = shown;
    for (const f of c.inputs) {
      const input = controls.form.querySelector('[data-key="' + f.key + '"]');
      const text = inputText(f,fields[f.key] ?? (f.kind === "choice" ? f.default : null),unit);
      if (input.value !== text && (document.activeElement !== input || targetChanged || input.dataset.value !== text)) input.value = text;
      input.dataset.value = text;
      input.dataset.selection = shown.selection;
      if (f.kind === "number" && f.key === "vref" && fields.vref === 0) { input.value = ""; input.placeholder = "Enter Vref"; }
    }
    syncFieldVisibility(c,fields);
    const board = shown.board, matched = !!shown.facts?.fields[current];
    if (matched) {
      controls.statusDot.dataset.tone = "accent";
      controls.modeLabel.textContent = "Live";
      controls.modeLabel.classList.add("is-live");
    } else {
      delete controls.statusDot.dataset.tone;
      controls.modeLabel.textContent = "Manual";
      controls.modeLabel.classList.remove("is-live");
    }
    const parts = [];
    if (matched && shown.facts?.label) parts.push(shown.facts.label);
    if (board && ["impedance","via_current","track_width","current_capacity","track_resistance"].includes(current)) {
      parts.push((board.name || "Board") + (ctx.stack?.derived ? " (default stack)" : ""));
    }
    const detail = parts.join(" · ");
    controls.source.textContent = detail ? "· " + detail : "";
    controls.source.title = detail || (matched ? "Live selection" : "Manual inputs");
    compute();
  }
  function evaluate(view) {
    const usesStack = ["impedance","via_current","track_width","current_capacity"].includes(current);
    const ctx = usesStack ? boardCtx(view) : {}, inputs = inputsFor(view);
    const selectedTrack = current === "impedance" ? view.facts?.fields.track_resistance : null;
    const key = JSON.stringify([current,inputs,selectedTrack,ctx.signature]);
    if (calculations.has(key)) return calculations.get(key);
    const result = C.calculate(current,inputs,ctx);
    if (selectedTrack) {
      const physical = C.calculate("track_resistance",selectedTrack);
      result.rows.push(physical.rows[0],physical.rows[1]);
    }
    if (calculations.size >= 12) calculations.delete(calculations.keys().next().value);
    calculations.set(key,result);
    return result;
  }
  function rowText(r,unit) {
    return r.unit === "mm" && unit === "mil" ? U.value(r.value,unit,4) + " mil" : r.text;
  }
  // The results under a Result head: each answer a headline row (a second unit under it), the rest read-only rows,
  // and the chart method's modifiers a closed section of their four factors.
  function renderResults(result,unit) {
    const {out} = controls, rows = [];
    const list = result.rows || [];
    for (let i = 0; i < list.length; i++) {
      const r = list[i], text = rowText(r,unit), label = r.label.trim();
      if (r.primary) {
        const next = list[i + 1];
        let alt = null;
        if (next && !next.label && !next.primary) { alt = rowText(next,unit); i++; }
        rows.push(valueRow(label,text,{headline:true,alt}));
      } else if (MODIFIERS.test(label)) {
        rows.push(section("Modifiers", {collapsible: true}, ...text.split(" · ").map((v,k) => valueRow(MODIFIER_NAMES[k],v))));
      } else rows.push(valueRow(label,text));
    }
    if (rows.length) out.append(section("Result", {quiet: true}, ...rows));
    for (const w of result.warnings) out.append(notice("calc-warn","warning",w).node);
  }
  function compute() {
    let result, error;
    try {
      const missing = Object.keys(shown.facts?.fields[current] || {}).find(key => edits[current]?.[key] === "");
      if (missing) throw Error("Enter " + specs.get(current).inputs.find(f => f.key === missing).label.toLowerCase() + ".");
      result = evaluate(shown);
    } catch (e) { error = e.message; }
    const unit = host.units(), output = JSON.stringify([unit,result?.rows,result?.warnings,error]);
    if (output !== outputKey) {
      outputKey = output; controls.out.replaceChildren();
      if (error) controls.out.append(notice("calc-error","danger",error).node);
      else renderResults(result,unit);
    }
    reviewed = result && sameTarget(shown,live) && Context.plan(shown,current,result) || null;
    controls.proposal.hidden = !reviewed;
    if (reviewed) {
      const offered = reviewed, signature = inputSignature();
      controls.summary.textContent = offered.text;
      controls.apply.onclick = () => applyReviewed(offered,signature);
    } else controls.apply.onclick = null;
  }
  // Autofill and a focus transition can change a visible control before its input event.
  function inputSignature() { return JSON.stringify(Array.from(controls.form.elements,f => f.value)); }
  function applyReviewed(offered,signature) {
    if (offered !== reviewed || !active() || !reader) return;
    try {
      if (signature !== inputSignature()) {
        controls.proposal.hidden = true; reviewed = null;
        host.info("The inputs changed. Review the updated result.");
        return;
      }
      const now = reader.read({fresh:true,preferNet:host.highlightSelected()});
      if (!sameTarget(now,shown) || JSON.stringify(now.facts) !== JSON.stringify(shown.facts)) throw Error("The selection or design changed. Review the updated result.");
      const next = Context.plan(now,current,evaluate(now));
      if (!next || !G.WaffleProposal.equal(next,offered)) throw Error("The design changed. Review the updated result.");
      const count = G.WaffleProposal.applyChecked(now.project,offered.proposal,{validate:G.Waffle.validate,
        edit:(fn,_label,touched,scope) => host.edit(fn,"Apply calculator result",() => {
          const scopes = touched();
          return scopes?.length ? scopes : [{doc:host.docById(offered.owner)}];
        },scope)});
      if (count) { edits = {}; host.info("Calculator result applied"); }
    } catch (e) { host.info(e.message); }
    refresh(true);
  }
  function toggle(show) {
    if (!root) build();
    const on = show ?? !active();
    root.hidden = !on;
    if (on) {
      if (!root.isConnected) (document.getElementById("properties") || document.body).append(root);
      if (G.WaffleDock) G.WaffleDock.reveal("calculators"); else document.body.classList.remove("hide-right");
      if (!observer) {
        observer = new MutationObserver(visibility);
        observer.observe(root,{attributes:true,attributeFilter:["class","hidden"]});
        observer.observe(document.body,{attributes:true,attributeFilter:["class"]});
        document.addEventListener("visibilitychange",visibility);
      }
      visibility(); controls.picker.focus({preventScroll:true});
    } else {
      stopListening(); observer?.disconnect(); observer = null;
      document.removeEventListener("visibilitychange",visibility); host.canvas()?.focus();
      live = shown = held = formTarget = null; edits = {}; calculations.clear();
    }
    G.WaffleNavCommon?.setChecked("calculators",on);
    return on;
  }
  function open(id) {
    toggle(true);
    if (specs.has(id)) { current = id; manualPick = true; render(); }
    return root;
  }
  G.WaffleNavCommon?.ready(h => { host = h; h.registerAction("calculators",() => toggle()); });
  return {open,toggle};
})();
