"use strict";
// api.stackup() (app/kernel/runtime/api-calls.js).
globalThis.WaffleAPICalls.register("stackup", "pcb", {
  stackup: {name: "layer stack", engine: "WaffleStackup", lookup: true, run: (ST, {doc}) => WaffleAPICalls.toPlain(ST.stored(doc) ?? null)}
});
