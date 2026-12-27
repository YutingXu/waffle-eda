"use strict";
// What the Assembly tab looks like, and nothing else: it draws tab.state (assembly-ui.js) and calls the tab's functions.
// The layout is in this one file, so another one can take its place without touching data, selection, edits or dialogs.
//   mount(el, tab) -> {close()}   the toolbar, the lists of boards and connections, the views, and the properties of
//                                 what is chosen, under the table or the canvas
// The view Variants is in assembly-variants-view.js, the 3D view in assembly-3d.js.
//   harnessText(mate) -> the words for how a connection is made, the only place that has them
globalThis.WaffleAssemblyView = (() => {
  const G = globalThis, K = G.WaffleUIKit;
  const t = G.WaffleI18n.define({
    "assembly.empty.title": "This product has no boards yet.",
    "assembly.empty.text": "Add the boards of other Waffle projects, then connect them.",
    "assembly.add": "Add board…"
  });
  const harnessText = mate => mate.harness ? mate.harness.name : "";
  function mount(el, tab) {
    const root = K.el("div", "asm");
    root.append(K.empty({title: t("assembly.empty.title"), text: t("assembly.empty.text"), centred: true, actions: [K.button(t("assembly.add"), {run: () => tab.command("assembly-add-board")})]}));
    el.append(root);
    return {close() { root.remove(); }};
  }
  return Object.freeze({mount, harnessText});
})();
