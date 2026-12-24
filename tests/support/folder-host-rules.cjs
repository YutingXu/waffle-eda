"use strict";
// What every desktop folder writer refuses in a commit, for the browser suites' stand-in hosts (browser-folder-host.cjs
// and editor-folders.cjs): plan order, membership and the guard on 2.1 manifests. native/tests/host-conformance holds
// this file and the three writers to one list of cases, so a browser test fails where a real save would be refused.
//   nextFiles({manifest, projectId, plan, read, staged}) -> Map(path -> the bytes after the save, null for a removal)
// read(path) gives the bytes on disk or null; staged(token) the bytes of an attachment held for the page.
const fs = require("node:fs"), path = require("node:path"), {createHash} = require("node:crypto");
const ROOT = path.join(__dirname, "../..");
const TABLE = "notebook.table.v1";
const SUFFIX = {schematic: ".wsch", pcb: ".wpcb", drawing: ".wdraw", panel: ".wpanel", library: ".wlib", block: ".wblock"};
const DOCUMENTS = new Set(["schematic", "pcb", "drawing", "panel"]), OWNERS = new Set(Object.values(SUFFIX));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const refuse = text => { throw Error(text); };
const newer = () => refuse("This change requires a compatible Waffle project writer.");
const isOwner = file => OWNERS.has(path.posix.extname(file)), isAsset = file => file.startsWith("assets/");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The kinds and fields come from the Linux writer and the shared vectors, so there is no further copy to keep.
let loaded;
function policy() {
  if (loaded) return loaded;
  const source = fs.readFileSync(path.join(ROOT, "native/linux/folder_project.py"), "utf8");
  const fields = /^OPTIONAL_PROJECT_FIELDS = \{\n([^}]*)\}/m.exec(source)[1], baseline = /^BASELINE_PROJECT_KINDS = frozenset\("([^"]*)"/m.exec(source)[1];
  const owner = JSON.parse(fs.readFileSync(path.join(ROOT, "native/tests/folder-transaction/additive.json"), "utf8")).policy;
  return loaded = {
    baseline: new Set(baseline.split(" ")),
    optional: new Map([...fields.matchAll(/^ *"(\w+)": "([^"]*)",$/gm)].map(([, kind, names]) => [kind, new Set(["id", ...names.split(" ")])])),
    mutable: new Set([...owner.scalarFields, ...owner.coordinateFields]),
    rows: kind => new Set(kind === "library" ? owner.libraryRecords : kind === "block" ? owner.blockRecords : owner.documentRecords)
  };
}

function parse(bytes) {
  const lines = bytes.toString("utf8").split("\n");
  if (lines.pop() !== "") newer();
  const rows = new Map();
  for (const line of lines.slice(1)) { const row = JSON.parse(line); rows.set(row.id, {row, line}); }
  return {line: lines[0], header: JSON.parse(lines[0]), rows};
}
const minorOf = header => /^2\.(0|[1-9]\d{0,3})$/.test(header.formatVersion) ? Number(header.formatVersion.slice(2)) : NaN;
const isTable = header => header.formatVersion === "2.1" && same(header.requires, [TABLE]);
const plain = header => !header.requires?.length && header.compatibleWith === undefined && header.tableBaseVersion === undefined;
const known = ({row}) => row.kind === "document" ? DOCUMENTS.has(row.docKind) : policy().baseline.has(row.kind) || policy().optional.has(row.kind);
const changes = (before, after) => [...new Set([...before.keys(), ...after.keys()])]
  .filter(id => before.get(id)?.line !== after.get(id)?.line).map(id => [before.get(id)?.row, after.get(id)?.row]);

// An optional row may be changed only when every field in it is one this version knows.
function optionalRow(row) {
  const names = policy().optional.get(row.kind);
  if (!names) return false;
  const supported = node => node === null || typeof node !== "object" ? true :
    Array.isArray(node) ? node.every(supported) : Object.keys(node).every(key => names.has(key) && supported(node[key]));
  if (Object.keys(row).some(key => !["kind", "id", "order", "value"].includes(key)) || !row.value || !supported(row.value)) newer();
  return true;
}
function manifestChange(before, after, ordinary) {
  if (!ordinary && before && before.line.replace('"2.0"', '"2.1"') !== after.line) newer();
  for (const pair of changes(before?.rows ?? new Map(), after.rows)) {
    const rows = pair.filter(Boolean), optional = rows.map(optionalRow);
    if (!ordinary && optional.includes(false) || optional.includes(true) && rows[0].kind !== rows.at(-1).kind) newer();
  }
}
// Beside content of a newer version, a member keeps its header and only the established fields of known rows change.
function memberChange(before, after) {
  if (before.line !== after.line) newer();
  const {mutable, rows} = policy(), kinds = rows(before.header.kind);
  for (const [was, now] of changes(before.rows, after.rows)) {
    if (!kinds.has((was ?? now).kind) || was && now && was.kind !== now.kind) newer();
    for (const key of new Set([...Object.keys(was ?? {}), ...Object.keys(now ?? {})]))
      if (key !== "kind" && key !== "id" && !same(was?.[key], now?.[key]) && !mutable.has(key)) newer();
  }
}

function payload(item, before, staged) {
  if (item.remove) return null;
  if (item.assetToken) return staged?.(item.assetToken) ?? refuse("The attachment " + item.path + " is not held for this save.");
  if (item.text != null) return Buffer.from(item.text);
  if (item.data != null) return Buffer.from(item.data, "base64");
  let at = 0;
  const pieces = [];
  for (const e of item.splice.edits) { pieces.push(before.subarray(at, e.offset), Buffer.from(e.insert)); at = e.offset + e.remove; }
  return Buffer.concat([...pieces, before.subarray(at)]);
}
function checkOrder(plan, manifest) {
  let owner = false;
  plan.forEach((item, i) => {
    if (item.path === manifest && i !== plan.length - 1) refuse("Install the manifest after its member files.");
    if (owner && isAsset(item.path) && !item.remove) refuse("Install the new attachment before its owner: " + item.path);
    owner ||= isOwner(item.path);
  });
}
function members(rows) {
  const found = new Map();
  for (const {row} of rows.values()) if (["document", "library", "layoutBlock"].includes(row.kind))
    found.set(row.path, {id: row.id, kind: row.kind === "document" ? row.docKind : row.kind === "library" ? "library" : "block"});
  return found;
}

function nextFiles({manifest, projectId, plan, read, staged}) {
  checkOrder(plan, manifest);
  const files = new Map(), current = new Map();
  for (const item of plan) {
    const before = read(item.path), next = item.expected === (before ? sha(before) : null) || isAsset(item.path) && item.expected === null ?
      payload(item, before, staged) : refuse("The working folder changed on disk. " + item.path);
    if (isAsset(item.path) && next && item.path !== "assets/" + sha(next)) refuse("The asset name differs from its bytes: " + item.path);
    current.set(item.path, before); files.set(item.path, next);
  }
  const root = read(manifest), before = root && parse(root), edited = files.get(manifest), after = edited ? parse(edited) : before;
  if (!after || files.has(manifest) && !edited) refuse("The save could not verify the project manifest.");
  if (after.header.kind !== "project" || projectId !== undefined && after.header.id !== projectId || edited && !(minorOf(after.header) <= 1)) newer();
  if (!plain(after.header) && !isTable(after.header)) newer();
  const versions = [before, after].filter(Boolean).map(file => minorOf(file.header)), tables = [before, after].some(file => file && isTable(file.header));
  const owners = [...files.keys()].filter(isOwner), headerOf = bytes => bytes && JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString("utf8"));
  const regular = header => !header || header.formatVersion === "2.0" || isTable(header);
  const ordinary = [before, after].every(file => !file || plain(file.header) && [...file.rows.values()].every(known)) &&
    versions[0] <= versions.at(-1) && owners.every(file => regular(headerOf(current.get(file))));
  const scoped = !tables && !ordinary && versions[0] !== 0; // a member keeps what this version does not know
  if (!tables && after.header.formatVersion === "2.1" && edited && !root?.equals(edited)) manifestChange(before, after, ordinary);
  if (scoped) {
    if (before && versions[0] > versions.at(-1)) newer();
    for (const [file, bytes] of files) {
      if (file === manifest) continue;
      if (isAsset(file) && bytes?.subarray(0, 5).toString() === "%PDF-" && edited?.includes(sha(bytes))) continue;
      if (!isOwner(file) || !bytes || !current.get(file)) newer();
      memberChange(parse(current.get(file)), parse(bytes));
    }
  }
  const declared = members(after.rows);
  for (const file of owners) {
    const member = declared.get(file), header = headerOf(files.get(file));
    if (!header) { if (member) refuse("Removing a member requires its manifest change: " + file); continue; }
    if (member?.id !== header.id || member.kind !== header.kind || !scoped && !regular(header))
      refuse("The staged member and manifest identity disagree: " + file);
  }
  for (const file of before && edited ? members(before.rows).keys() : [])
    if (!declared.has(file) && !files.has(file)) refuse("A member left the manifest without its removal: " + file);
  return files;
}

module.exports = {nextFiles, sha};
