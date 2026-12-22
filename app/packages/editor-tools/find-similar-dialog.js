"use strict";
// One Find similar objects dialog for sheets and boards. Each editor supplies its fields, defaults and its
// select/cross-probe commit; the dialog is the same small plain form on both: a row per field with the object's
// value and its Same/Different/Any choice, the count in the footer status, and Select as the primary.
globalThis.WaffleFindSimilarDialog = (() => {
  const MATCH = [["same", "Same"], ["different", "Different"], ["any", "Any"]];

  async function open(ctx, spec) {
    const item = spec.item();
    if (!item) return null;
    // The matches select in the project, draft and document the object came from.
    const current = WaffleProjectSession.capture(ctx, {document: true});
    const K = await globalThis.WaffleLazy.need("WaffleUIKit"), el = K.el;
    if (!current()) return null;
    const rows = el("div"), within = K.checkbox("Only within the current selection"), box = within.firstElementChild;
    const head = spec.preface ? el("p") : null;
    const choice = {};
    let paint = () => {}, d = null;
    const api = {choice, rebuild() { paint(); }};
    const lead = spec.lead?.(api, K) || [];
    const scope = () => box.checked ? [...ctx.selection()] : null;
    // A count has no final period in the status line.
    const refresh = () => d?.update({status: spec.summary(spec.match(choice, scope())).replace(/\.$/, "")});
    paint = () => {
      for (const key of Object.keys(choice)) delete choice[key];
      if (head) head.textContent = spec.preface();
      rows.replaceChildren(...spec.fields().filter(p => p.key !== "kind").map(p => {
        choice[p.key] = spec.initial(p);
        const sel = K.select(MATCH, {value: choice[p.key], label: p.label + " match", onChange(value) { choice[p.key] = value; refresh(); }});
        return K.propRow(p.label, K.fieldWith(el("span", null, p.text), sel));
      }));
      refresh();
    };
    box.addEventListener("change", refresh);
    // The selection changes after the dialog closes, so the focus it gives back does not undo a zoom.
    const go = zoom => () => { const hits = spec.match(choice, scope()); queueMicrotask(() => { if (current()) spec.commit(hits, zoom); }); };
    d = WaffleShell.dialog({title: "Find similar objects", size: "small", labelWidth: 120, scope: "project",
      body: [head, ...lead, rows, K.propRow("", within)].filter(Boolean),
      actions: [{label: "Select and zoom", run: go(true)}, {label: "Cancel", role: "dismiss"}, {label: "Select", role: "primary", run: go(false)}],
      initialFocus: () => rows.querySelector("select") || box,
      onClose() { ctx.canvas()?.focus?.(); }});
    paint();
    return api;
  }

  return Object.freeze({open});
})();
