"use strict";
// What the settle of a board (WaffleBoardEdit.settle, a follower of WaffleCommit) brings along with the code of these
// packages, registered with the app: the code loads with a board that has the content (lazy.js forContent, mcp/headless.js).
{
  const onBoard = has => (project, docs) => docs.some(d => d.kind === "pcb" && d.items?.some(has));
  // (A stale teardrop is found with the rules and taken away. One that remembers its settings is made again.)
  WaffleCommit.follower({id: "teardrops", title: "Teardrops", stage: "object", needs: ["WaffleBoardEdit", "WaffleRules"],
    reads: onBoard(i => i.teardrop === true)});
  WaffleCommit.follower({id: "teardrop-shapes", title: "Teardrop shapes", stage: "object", needs: ["WaffleTeardrops"],
    reads: onBoard(i => !!i.teardropStyle)});
  WaffleCommit.follower({id: "dimensions", title: "Attached dimensions", stage: "object", needs: ["WaffleBoardEdit", "WafflePCBDraw"],
    reads: onBoard(i => !!i.dimension)});
}
