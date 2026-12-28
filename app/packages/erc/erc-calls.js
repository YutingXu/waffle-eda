"use strict";
// api.erc() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("erc", "erc", {
  erc: {name: "electrical rule check", engine: "WaffleERC", run: (ERC, {project}, o) => WaffleAPICalls.toPlain(ERC.run(project, o))}
});
