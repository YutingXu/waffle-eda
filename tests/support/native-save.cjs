"use strict";
// Write a new project as the MCP host does (mcp/automation.py save_import_folder): sources are {name, path, bytes}.
// Returns the last answer and the members, path to bytes, with the originals the project keeps.
function nativeSave(project, report, provenance, sources) {
  const {decode} = WaffleBase64, run = WaffleMCPFolder.run, pieces = new Map();
  const originals = sources.map(({name, path, bytes}) => ({name, path, sha256:WaffleFormat2.sha256(bytes), byteLength:bytes.length}));
  let [head] = run({action:"initial", report, provenance, sources:originals}, JSON.stringify(project));
  while (!head.manifest) {
    let data, at = 0;
    [head, data] = run({action:"initial_next"});
    if (head.parts) data = decode(data);
    for (const [path, length] of head.parts ?? []) {
      if (!pieces.has(path)) pieces.set(path, []);
      pieces.get(path).push(data.subarray(at, at += length));
    }
  }
  const members = new Map(Array.from(pieces, ([path, list]) => {
    const bytes = new Uint8Array(list.reduce((n, piece) => n + piece.length, 0));
    let at = 0;
    for (const piece of list) { bytes.set(piece, at); at += piece.length; }
    return [path, bytes];
  }));
  for (const {path, index} of head.originals) members.set(path, sources[index].bytes);
  return {head, members};
}
module.exports = {nativeSave};
