"use strict";
// What follows an edit on a schematic sheet (WaffleCommit), registered with the app: the code loads with a design that
// has the content (lazy.js forContent, mcp/headless.js).
{
  const sheets = docs => docs.filter(d => d.kind === "schematic"), grouped = docs => sheets(docs).filter(d => d.channelGroups?.length);
  // A connector's symbol and its table grow with its wires and pins (dynamic-symbol.js), once a sheet has a part of it.
  WaffleCommit.follower({id: "dynamic-symbols", title: "Dynamic connectors", stage: "object", needs: ["WaffleDynamicSymbol"],
    reads(project, docs) {
      const growing = new Set(project.library.filter(d => d?.dynamic).map(d => d.id));
      return growing.size > 0 && sheets(docs).some(d => d.items?.some(i => growing.has(i.def)));
    },
    settle: ({project, docs}, D) => ({did: docs.map(d => D.settle(project, d))})});
  // The linked channels of a sheet follow their Master (channels.js). An edit can reach a Master from any document, so
  // every sheet with channel groups settles; a gesture stays on its own sheet.
  WaffleCommit.follower({id: "channels", title: "Linked channels", stage: "copy", needs: ["WaffleSchChannels"],
    reads: (project, docs) => grouped(docs).length > 0,
    before({project, doc, gesture}, C) {
      if (gesture) C.captureBaselines(doc);
      else for (const d of grouped(project.documents)) C.prepareSettle(d);
    },
    settle({project, doc, gesture, defs}, C) {
      const did = grouped(project.documents).filter(d => !gesture || d === doc).map(d => ({doc: d, items: C.settle(project, d, defs())}));
      return {did, moved: did.some(r => r.items.length), notes: did.flatMap(r => [r.items.message, r.items.overridden]).filter(Boolean)};
    },
    arrived: (project, touched, C) => C.reconcileArrived(project, touched)});
}
