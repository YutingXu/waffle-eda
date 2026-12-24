"use strict";
// The browser suites' host double as a conformance driver: ROOT MANIFEST COMMAND, the request on
// standard input, JSON lines out (the protocol of native/tests/folder-transaction). "create" asks
// tests/support/editor-folders.cjs, which tests/integration/integration.cjs installs as WaffleHost;
// "commit" and "read" run WaffleBrowserProject, the in-memory folder host behind it, on a copy of ROOT;
// a commit first passes tests/support/folder-host-rules.cjs, which every stand-in host applies, then writes
// the saved members back so the runner can compare the files.
const fs = require("node:fs");
const path = require("node:path");
const {appFile} = require("../../../tests/support/app-source-paths.cjs");
const {nextFiles} = require("../../../tests/support/folder-host-rules.cjs");

for (const name of ["model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model",
  "format-2-closure", "import-sidecars", "project-archive", "browser-project", "folder-drafts"]) require(appFile(name + ".js"));

const [root, manifest, command] = process.argv.slice(2);
const output = value => process.stdout.write(JSON.stringify(value) + "\n");

function files(dir, prefix = "") {
  const found = new Map();
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) for (const [p, bytes] of files(path.join(dir, entry.name), relative + "/")) found.set(p, bytes);
    else found.set(relative, new Uint8Array(fs.readFileSync(path.join(dir, entry.name))));
  }
  return found;
}

async function main() {
  const request = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (command === "create" || command === "open") {
    if (command === "create") fs.mkdirSync(root, {recursive: true}); // the folder the in-memory volume stands for
    const native = {};
    require("../../../tests/support/editor-folders.cjs")(native);
    const selected = await native.chooseProjectFolder({mode: command, ...(command === "create" ? {name: manifest} : {})});
    return output(selected), 0;
  }
  const before = files(root), volume = WaffleBrowserProject.create(manifest, before);
  if (command === "read") {
    const {lease} = volume.host.folderReadLease({grant: volume.grant});
    return output(volume.host.folderRead({grant: volume.grant, lease, paths: request.paths})), 0;
  }
  if (command !== "commit") throw Error("Unknown command.");
  nextFiles({...request, read: file => before.has(file) ? Buffer.from(before.get(file)) : null});
  const receipt = await volume.host.folderCommit({grant: volume.grant, manifest: request.manifest, plan: request.plan});
  output(receipt);
  const {lease} = volume.host.folderReadLease({grant: volume.grant});
  for (const row of request.plan) {
    const target = path.join(root, ...row.path.split("/"));
    const [saved] = volume.host.folderRead({grant: volume.grant, lease, paths: [row.path]}).files;
    if (!saved) fs.rmSync(target, {force: true});
    else { fs.mkdirSync(path.dirname(target), {recursive: true}); fs.writeFileSync(target, saved.bytes); }
  }
  output({state: "settled", paths: []});
  return 0;
}

main().then(code => { process.exitCode = code; },
  error => { output({error: error.message, state: "settled", paths: []}); process.exitCode = 1; });
