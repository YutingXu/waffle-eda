"use strict";
// The Preferences page api the Adaptive page builds with (prefs.js): groups with heading actions and a note, switch rows
// that report their change, action rows; elements come from the container's document. Its rows carry the library's
// settings classes and setModified, as K.settingRow does.
let fakeIds = 0;
module.exports = function fakePrefsApi(container, P) {
  const doc = container.ownerDocument;
  const el = (tag, cls, text) => { const n = doc.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const button = (label, run, title) => { const b = el("button", "ui-button", label); b.type = "button"; b.onclick = run; if (title) b.title = title; return b; };
  return {
    el,
    facts(group, {title, text}) {
      const list = el("ul", "ui-list"), none = el("div", "ui-empty");
      list.setAttribute("role", "list"); none.append(el("p", "ui-empty-title", title), el("p", null, text)); group.append(list, none);
      return rows => { list.replaceChildren(...rows.map(parts => el("li", null, parts.join(": ")))); list.hidden = !rows.length; none.hidden = !!rows.length; };
    },
    headAction(label, run, title) { const b = button(label, run, title); b.dataset.variant = "quiet"; return b; },
    group(parent, title, {actions = [], note} = {}) {
      const sec = el("section", "ui-settings-group"), h = el("h3", "ui-settings-group-title", title);
      h.id = "fake-group-" + ++fakeIds; sec.setAttribute("aria-labelledby", h.id);
      sec.append(h, ...actions);
      if (note) sec.append(el("p", "ui-settings-note", note));
      parent.append(sec);
      return sec;
    },
    row(parent, key, label, help) {
      const wrap = el("div", "ui-settings-row"), input = el("input", "ui-switch"), reset = el("button", "ui-settings-reset", "Reset");
      input.type = "checkbox"; input.setAttribute("role", "switch"); input.checked = !!P.get(key);
      input.setAttribute("aria-describedby", "fake-help-" + ++fakeIds);
      input.onchange = () => { P.set(key, input.checked); input.dispatchEvent("change"); };
      reset.hidden = true;
      wrap.setModified = on => { reset.hidden = !on; };
      wrap.append(el("label", "ui-settings-label", label), el("span", "ui-settings-help", help), input, reset);
      parent.append(wrap);
      return input;
    },
    actionRow(parent, caption, label, run, {help} = {}) {
      const r = el("div", "ui-settings-row");
      r.append(el("span", "ui-settings-label", caption), el("span", "ui-settings-help", help), button(label, run));
      parent.append(r);
      return r;
    }
  };
};
