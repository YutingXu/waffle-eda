"use strict";
// WaffleCommandsHeadless for a test that holds the design itself: an edit command is one commit (WaffleCommit) of that
// design where it stands, as mcp/headless.js makes one of its working copy. (A released design is judged by what the
// command did: a revision command may change it.) Load the app's scripts first; read as WaffleCommandsHeadless is.
const commit = project => change => {
  const {WaffleCommit: C, WaffleHeadlessKeeper: K, WaffleProposal: P, WaffleRevisionRecord: R, Waffle: A} = globalThis;
  const keeper = {...K.inPlace(project, P.changedDocuments), released: ({was}) => P.editsRelease(was, project) ? R.message(was) : ""};
  const {refused} = C.run(keeper, () => change(project));
  if (refused) throw Error(refused.code === "locked" ? A.locks.headlessMessage(refused.items) : refused.reason);
};
module.exports = {
  run: (project, name, args, host) => globalThis.WaffleCommandsHeadless.run(project, name, args, {commit: commit(project), ...host}),
  kind: (...a) => globalThis.WaffleCommandsHeadless.kind(...a), names: () => globalThis.WaffleCommandsHeadless.names()
};
