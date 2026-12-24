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
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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
const isTable = header => header.formatVersion === "2.1" && same(header.requires, [TABLE]) && header.compatibleWith === undefined &&
  same(header.readerRequires ?? {[TABLE]: "2.1"}, {[TABLE]: "2.1"}) &&
  (header.tableBaseVersion === undefined || header.kind === "project" && header.tableBaseVersion === "2.1");
const regular = header => header.formatVersion === "2.0" || isTable(header);
const writable = header => isTable(header) || !header.requires?.length && header.tableBaseVersion === undefined;
const known = ({row}) => row.kind === "document" ? DOCUMENTS.has(row.docKind) : policy().baseline.has(row.kind) || policy().optional.has(row.kind);
const changes = (before, after) => [...new Set([...before.keys(), ...after.keys()])]
  .filter(id => before.get(id)?.line !== after.get(id)?.line).map(id => [before.get(id)?.row, after.get(id)?.row]);
const without = (row, ...names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));

// An optional row may be changed only when every field in it is one this version knows.
function optionalRow(row) {
  const names = policy().optional.get(row.kind);
  if (!names) return false;
  const supported = node => node === null || typeof node !== "object" ? true :
    Array.isArray(node) ? node.every(supported) : Object.keys(node).every(key => names.has(key) && supported(node[key]));
  if (!RECORD_ID.test(row.id) || Object.keys(row).some(key => !["kind", "id", "order", "value"].includes(key)) ||
      typeof row.value !== "object" || !row.value || Array.isArray(row.value) || (row.value.id ?? row.id) !== row.id || !supported(row.value)) newer();
  return true;
}
// A manifest write that reaches or leaves 2.1, by the decision made for the whole save ("ordinary" in nextFiles).
function manifestChange(before, after, ordinary) {
  const was = !!before && isTable(before.header), now = isTable(after.header), base = file => file.header.tableBaseVersion;
  const optional = file => [...file.rows.values()].some(({row}) => policy().optional.has(row.kind));
  if (before && (was || now) && !ordinary)
    for (const [id, entry] of before.rows) if (!known(entry) && after.rows.get(id)?.line !== entry.line) newer();
  if (was && now) return base(before) === base(after) || newer();
  if (now && (!before || minorOf(before.header) === 0)) return base(after) === undefined || newer();
  if (minorOf(after.header) === 0) return was && base(before) === undefined && !optional(ordinary ? after : before) || newer();
  if (was !== now && base(now ? after : before) !== "2.1" && (now || !optional(after))) newer();
  const changed = changes(before?.rows ?? new Map(), after.rows);
  if (!ordinary && was !== now) { // beside an unknown row only the table feature itself changes
    const header = file => without(file.header, "requires", "readerRequires", "tableBaseVersion");
    if (!same(header(before), header(after)) || !changed.length || changed.some(([a, b]) => !a || !b || a.docKind !== "schematic" ||
        !same(without(a, "requires"), without(b, "requires")) || !same((now ? b : a).requires, [TABLE]))) newer();
    return;
  }
  if (!ordinary && (!changed.length || before && before.line.replace('"formatVersion":"2.0"', '"formatVersion":"2.1"') !== after.line)) newer();
  for (const pair of changed) {
    const rows = pair.filter(Boolean), checked = rows.map(optionalRow);
    if (!ordinary && checked.includes(false) || checked.includes(true) && rows[0].kind !== rows.at(-1).kind) newer();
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

// The one new attachment allowed beside an unknown row: a PDF that a datasheet reference in the new manifest names.
function isDatasheet(manifest, bytes) {
  const sha256 = sha(bytes), ref = {sha256, byteLength: bytes.length, mediaType: "application/pdf"};
  return /^(\ufeff)?%PDF-/.test(bytes.subarray(0, 8).toString()) && [...manifest?.rows.values() ?? []].some(({row: {kind, value}}) =>
    kind === "datasheetRef" && value?.sha256 === sha256 && value.byteLength === bytes.length &&
    value.asset && Object.keys(value.asset).length === 3 && Object.keys(ref).every(key => value.asset[key] === ref[key]));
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
function members({header, rows}) {
  const found = new Map();
  for (const {row} of rows.values()) if (["document", "library", "layoutBlock"].includes(row.kind))
    found.set(row.path, {id: row.id, kind: row.kind === "document" ? row.docKind : row.kind === "library" ? "library" : "block",
      table: !!row.requires?.includes(TABLE)});
  if ([...found.values()].some(member => member.table) !== isTable(header)) refuse("The table project and its sheets disagree.");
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
  if (!writable(after.header)) newer();
  const headerOf = bytes => bytes && JSON.parse(bytes.subarray(0, bytes.indexOf(10)).toString("utf8"));
  const sides = [before, after].filter(Boolean), owners = [...files.keys()].filter(isOwner), newerOwner = file => current.get(file) && !regular(headerOf(current.get(file)));
  // The one decision of a save, members included: whether this version knows all of it.
  const ordinary = !owners.some(newerOwner) && sides.every(({header, rows}) => minorOf(header) <= 1 && writable(header) &&
    header.compatibleWith === undefined && [...rows.values()].every(known));
  if (edited && !root?.equals(edited) && sides.some(({header}) => header.formatVersion !== "2.0")) manifestChange(before, after, ordinary);
  if (before && !ordinary && !regular(before.header) && !isTable(after.header)) { // a member keeps what this version does not know
    const declared = members(after);
    for (const [file, bytes] of files) {
      if (file === manifest) continue;
      if (isAsset(file) && bytes && isDatasheet(edited && after, bytes)) continue;
      if (!isOwner(file) || !bytes || !current.get(file) || !declared.has(file)) newer();
      memberChange(parse(current.get(file)), parse(bytes));
    }
    return files;
  }
  const earlier = before ? members(before) : new Map(), declared = members(after);
  for (const [file, {kind}] of declared) if (!SUFFIX[kind]) refuse("The manifest names a member of an unknown type: " + file);
  const agrees = (member, header) => header && member?.id === header.id && member.kind === header.kind && regular(header) && member.table === isTable(header);
  for (const file of owners) {
    if (current.get(file) && !earlier.has(file)) refuse("The file is outside the saved project: " + file);
    if (!files.get(file)) { if (declared.has(file)) refuse("Removing a member requires its manifest change: " + file); }
    else if (!agrees(declared.get(file), headerOf(files.get(file)))) refuse("The staged member and manifest identity disagree: " + file);
  }
  for (const [file, member] of declared)
    if (!files.has(file) && !same(earlier.get(file), member) && !agrees(member, headerOf(read(file)))) refuse("The manifest names a missing or different member: " + file);
  for (const file of earlier.keys())
    if (!declared.has(file) && !files.has(file)) refuse("A member left the manifest without its removal: " + file);
  return files;
}

module.exports = {nextFiles, sha};
