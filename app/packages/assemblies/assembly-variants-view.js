"use strict";
// The view Variants of the Assembly tab: a line for each row that a variant changes, a column for each variant, and an empty cell where it is
// as in the base design. It draws tab.state.variants (WaffleAssemblyTree.table) and nothing else.
//   mount(el, tab) -> {close()}   a press on a cell chooses the row; what a variant has is changed through tab.edit([{op: "choose", …}])
globalThis.WaffleAssemblyVariantsView = (() => {
  const LATER = "The view of the variants of a product is not built yet.";
  function mount(_el, _tab) { throw Error(LATER); }
  return Object.freeze({mount});
})();
