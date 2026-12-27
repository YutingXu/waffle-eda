"use strict";
// The dialogs of the Assembly tab. Each takes the tab (assembly-ui.js) and answers whether the product changed; the
// change itself goes through tab.edit, so it is one undo step wherever it was made.
//   addBoard(tab)               Board from another project, with the number of copies
//   connect(tab, mate?)         a new connection, or the one with this ID
//   copyPairing(tab, mate)      its pairs again between other boards
//   reviewUpdate(tab, source)   another revision: what changes, then Accept, Accept for… or Keep
//   contacts(tab, source)       an interface kept in the product, for a board released without one
//   locate(tab, source)         a child that was not found
//   release(tab)                the checks, the reasons and the files of a build
//   publish(host)               Publish Interface: contacts of the open board, for the products that use it. Needs no tab
// harness(…) here is the only place where the parts of a cable are edited.
globalThis.WaffleAssemblyDialogs = (() => {
  const LATER = "This part of the Assembly tab is not built yet.", later = () => Promise.reject(Error(LATER));
  const addBoard = _tab => later(), connect = (_tab, _mate = null) => later(), copyPairing = (_tab, _mate) => later(), reviewUpdate = (_tab, _source) => later();
  const contacts = (_tab, _source) => later(), locate = (_tab, _source) => later(), release = _tab => later(), publish = _host => later();
  globalThis.WaffleNavCommon.ready(host => host.registerAction("publish-interface", () => publish(host).catch(error => host.info(error.message))));
  return Object.freeze({addBoard, connect, copyPairing, reviewUpdate, contacts, locate, release, publish});
})();
