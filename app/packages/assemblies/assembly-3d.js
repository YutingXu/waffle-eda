"use strict";
// The product in 3D: the scene, renderer, camera and picking of view3d.js, fed with one mesh for each board and
// population (assembly.meshes) and one matrix for each installed board (assembly.poses).
//   open(el, tab) -> {show(), hide(), close()}   fills el with its toolbar and canvas. It reads tab.state and hears tab.on
//   sections(tab, instance) -> [Element]         Fit and Position of an installed board, which the tab puts under the canvas
// How a connection by cable is drawn stays in one function of this file.
globalThis.WaffleAssembly3D = (() => {
  const LATER = "The 3D view of a product is not built yet.";
  function open(_el, _tab) { throw Error(LATER); }
  const sections = (_tab, _instance) => [];
  return Object.freeze({open, sections});
})();
