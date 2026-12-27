"use strict";
// The connector face: both sides of one connection as seen from the mating side, opened like a book along the board
// edge, so that contacts that meet stand above each other. A drawing and nothing else: it reads what it is given.
//   draw(el, {sides: [Side, Side], pairs: [{from, to, state, via?}], chosen?, label}, {choose(contact ID)}) -> {update(what), close()}
//     Side: {title, up, contacts: [{id, name, at, angle, mirror, land, side, fitted, required}]}   as assembly.contacts gives them
//     via: the text on a pair that runs through a part. from, to and chosen are contact IDs
globalThis.WaffleAssemblyFace = (() => {
  function draw(_el, _what, _on = {}) { throw Error("The connector face is not built yet."); }
  return Object.freeze({draw});
})();
