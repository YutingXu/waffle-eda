"use strict";

// A linkedom document for Node suites that open a dialog through the one builder (WaffleShell.dialog) and the
// UI kit: linkedom lacks the modal dialog, focus and layout calls the builder uses, so they are stood in here.
// install() returns null when linkedom is missing (the caller skips); restore() puts the globals back.
const path = require("node:path");

function install() {
  let parseHTML;
  try { ({parseHTML} = require("linkedom")); } catch { return null; }
  const w = parseHTML("<!doctype html><html><body></body></html>");
  const names = ["document", "window", "Event", "KeyboardEvent", "Option", "getComputedStyle", "WaffleShell", "WaffleUI", "WaffleUIKit", "WaffleLazy"];
  const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  globalThis.document = w.document; globalThis.window = w; globalThis.Event = w.Event; globalThis.KeyboardEvent = w.KeyboardEvent || w.Event;
  const proto = tag => w.document.createElement(tag).constructor.prototype, dialog = proto("dialog"), element = Object.getPrototypeOf(proto("div"));
  Object.defineProperty(dialog, "open", {get() { return this.hasAttribute("open"); }, set(on) { this.toggleAttribute("open", !!on); }, configurable: true});
  Object.assign(dialog, {
    showModal() { this.open = true; },
    close() {
      if (!this.open) return;
      const toggle = new w.Event("beforetoggle"); toggle.newState = "closed";
      this.dispatchEvent(toggle);
      this.open = false;
      this.dispatchEvent(new w.Event("close"));
    },
  });
  // Form values as the browser keeps them: an option's value, a select's chosen value, an input's value and tick.
  const prop = (tag, name, get, set) => Object.defineProperty(proto(tag), name, {get, set, configurable: true});
  prop("option", "value", function () { return this.getAttribute("value") ?? this.textContent; }, function (v) { this.setAttribute("value", String(v)); });
  prop("select", "value", function () { return this._value ?? this.querySelector("option")?.value ?? ""; }, function (v) { this._value = String(v); });
  prop("select", "options", function () { return [...this.querySelectorAll("option")]; });
  proto("select").add = function (option) { this.appendChild(option); };
  prop("input", "value", function () { return this._value ?? this.getAttribute("value") ?? ""; }, function (v) { this._value = String(v); });
  prop("input", "checked", function () { return this._checked ?? this.hasAttribute("checked"); }, function (v) { this._checked = !!v; });
  let active = null;
  Object.assign(element, {focus() { active = this; }, blur() { if (active === this) active = null; }, getClientRects() { return this.isConnected && !this.closest("[hidden]") ? [{}] : []; }});
  Object.defineProperty(w.document, "activeElement", {get: () => active?.isConnected ? active : w.document.body, configurable: true});
  globalThis.getComputedStyle = () => ({visibility: "visible", getPropertyValue: () => ""});
  globalThis.Option = function Option(text, value) { const o = w.document.createElement("option"); o.textContent = text; o.value = value; return o; };
  const app = file => path.join(__dirname, "../../app", file);
  // The kit loads without the suite's loader (it would ask it for the motion module); then the loader gives the kit.
  const loader = globalThis.WaffleLazy;
  delete globalThis.WaffleLazy;
  for (const file of ["shell/workbench/nav-common.js", "shell/ui/dialog.js", "shell/ui/kit.js"]) {
    delete require.cache[require.resolve(app(file))];
    require(app(file));
  }
  globalThis.WaffleShell = {dialog: globalThis.WaffleUI.dialog, openDialog: globalThis.WaffleUI.openDialog, adoptDialog: globalThis.WaffleUI.adoptDialog};
  globalThis.WaffleLazy = {...loader, need: name => name === "WaffleUIKit" ? Promise.resolve(globalThis.WaffleUIKit) : loader?.need ? loader.need(name) : Promise.resolve(globalThis[name])};
  const button = (root, label) => [...root.querySelectorAll("button")].find(b => b.textContent.trim() === label);
  const restore = () => {
    // A later require of these files runs them again, against the document the suite has then.
    for (const file of ["shell/workbench/nav-common.js", "shell/ui/dialog.js", "shell/ui/kit.js"]) delete require.cache[require.resolve(app(file))];
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  };
  return {document: w.document, window: w, button, restore};
}

module.exports = {install};
