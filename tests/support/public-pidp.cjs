"use strict";
const fs = require("node:fs"), path = require("node:path");

// Start routing and performance checks from the original public Altium schematic and board.
function publicPiDP(app = path.join(__dirname, "..", "..", "app")) {
  globalThis.CFB = require(path.join(app, "shared", "encoding-crypto", "vendor", "cfb.min.js"));
  for (const module of ["model","board-shape","stackup","source-file","altium-ids","altium-rules","sch-import","pcb-import","zip","io"]) {
    require(require("./app-source-paths.cjs").appFileFrom(app, module + ".js"));
  }
  const directory = path.join(__dirname, "..", "fixtures", "altium", "pidp11-io-expander");
  const project = Waffle.project("PiDP-11 I/O Expander");
  project.documents = [];
  for (const name of ["PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"]) {
    const imported = WaffleAltiumIO.read(name, new Uint8Array(fs.readFileSync(path.join(directory,name))));
    project.documents.push(...imported.documents);
    project.library.push(...imported.library);
  }
  return project;
}
module.exports = {publicPiDP};
