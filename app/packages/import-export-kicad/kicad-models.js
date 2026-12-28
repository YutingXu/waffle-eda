"use strict";
// The folders where KiCad's 3D models are on this device, and the files read from them. A design names such a file by a path that
// starts with a variable (part-body.js linkOf); only files below a folder that the user chose for it are read. Neither the
// chosen path nor its grant is written into a project.
//   find(link, projectId) -> Promise of {stamp, bytes()}: the file, and what tells it from any other that was at its path. Its error says why there is none
//   read(link, projectId) -> Promise of its bytes
//   known(link, projectId): whether a folder is chosen for it
//   look() -> Promise: finds the files asked for so far again. changes(): how often what they are has changed here: another folder,
//   or another file at the path. "atrium-kicad-models-change" tells of each
globalThis.WaffleKiCadModels = (() => {
  // PROJECT is the folder of a KiCad project. Two projects can have different files at one path, so each has its own.
  const KEY = "atrium.kicad-model-folders.v1", LIBRARY = /^(KICAD[0-9]*_3DMODEL_DIR|KISYS3DMOD)$/, VARIABLE = /^[A-Z_][A-Z0-9_]{0,63}$/, PROJECT = "KIPRJMOD", DEFAULT = "*", MAX_BYTES = 32 << 20;
  let mappings = {}, folders = 0, replaced = 0;
  const seen = new Map();   // folder and path -> its link, every alias link seen for it, its project and the stamp last found there ("" for none)
  const shared = globalThis.WaffleShared(KEY, {changed, text: () => JSON.stringify(mappings), read(text) {
    mappings = Object.fromEntries(Object.entries(JSON.parse(text || "{}")).filter(([key, folder]) =>
      (key === DEFAULT || key.startsWith(PROJECT + ":") || VARIABLE.test(key)) && folder?.name && (folder.kind === "native" || folder.kind === "directory")));
  }});
  shared.sync();
  function resolve(link) {
    const m = /^\$\{(\w+)\}\/(.{1,2048})$/.exec(String(link || "").replace(/\\/g, "/")), variable = m?.[1].toUpperCase();
    if (!m || !VARIABLE.test(variable) || !/\.(step|stp)$/i.test(m[2]) || /[\x00-\x1f:$]/.test(m[2]) || m[2].split("/").some(p => !p || p.startsWith("."))) return null;
    return {variable, path: m[2]};
  }
  // The chosen folder of a variable. KiCad looks for the models of an older version (KICAD6_3DMODEL_DIR, KISYS3DMOD) in the
  // folder of the version it is, so any folder of KiCad's own models does for them.
  function folderOf(variable, projectId) {
    if (variable === PROJECT) return [PROJECT + ":" + projectId].find(key => mappings[key]);
    const newest = () => Object.keys(mappings).filter(key => LIBRARY.test(key)).sort((a, b) => b.localeCompare(a, "en", {numeric: true}))[0];
    return mappings[variable] ? variable : !LIBRARY.test(variable) ? undefined : mappings[DEFAULT] ? DEFAULT : newest();
  }
  const known = (link, projectId) => { const ref = resolve(link); return !!ref && !!folderOf(ref.variable, projectId); };
  const supported = () => !!(globalThis.WaffleHost?.chooseLibraryFolder || globalThis.showDirectoryPicker);
  async function db() {
    if (!globalThis.WaffleLibrarySources) await globalThis.WaffleLazy?.need("WaffleLibrarySourcesUI");
    return globalThis.WaffleLibrarySources?.db;
  }
  function changed() { folders++; seen.clear(); tell(); }
  function tell(detail) {
    if (globalThis.CustomEvent) globalThis.dispatchEvent?.(new CustomEvent("atrium-kicad-models-change", detail ? {detail} : undefined));
  }
  async function choose(name = DEFAULT, projectId = "") {
    if (name !== DEFAULT && !VARIABLE.test(name)) throw Error("Enter a KiCad path variable such as KICAD10_3DMODEL_DIR.");
    if (name === PROJECT && !projectId) throw Error("Open the project whose KiCad folder this is first.");
    const variable = name === PROJECT ? PROJECT + ":" + projectId : name;
    const native = globalThis.WaffleHost;
    let picked;
    if (native?.chooseLibraryFolder) {
      const folder = await native.chooseLibraryFolder("models");
      if (!folder) return false;
      picked = {name: folder.name, grant: folder.grant, kind: "native"};
    } else {
      const handle = await showDirectoryPicker({id: "atrium-kicad-models", mode: "read"});
      if (!await (await db())?.set("handles", KEY + variable, handle)) throw Error("The model folder could not be remembered.");
      picked = {name: handle.name, kind: "directory"};
    }
    const previous = mappings[variable];
    const kept = shared.change(() => { mappings[variable] = picked; }, 0); changed();
    if (!kept) throw Error("The model folder is used until Waffle closes. It could not be remembered.");
    await forgetUnused(previous);
    return true;
  }
  async function forgetUnused(removed) {
    if (removed?.grant && !Object.values(mappings).some(f => f.grant === removed.grant)) {
      await globalThis.WaffleHost?.forgetLibraryFolder?.(removed.grant);
    }
  }
  async function remove(variable) {
    const removed = mappings[variable];
    const kept = shared.change(() => { delete mappings[variable]; }, 0); changed();
    if (!kept) throw Error("The model folder is back after a restart. Its removal could not be stored.");
    if (removed?.kind === "directory") await (await db())?.del("handles", KEY + variable);
    await forgetUnused(removed);
  }
  // The file of a folder: {size, stamp, bytes()}, or an error with the reason. An app's host gives no date, so its file is read for the stamp.
  async function openFile(root, key, path) {
    const gone = "There is no such file in the folder " + root.name + ".", again = "Choose the folder " + root.name + " again.";
    if (root.kind === "native") {
      const [result] = await globalThis.WaffleHost.libraryFolderRead(root.grant, [path]);
      if (!result?.data) throw Error(gone);
      const bytes = Uint8Array.from(atob(result.data), c => c.charCodeAt(0));
      return {size: bytes.byteLength, stamp: bytes.byteLength + "/" + globalThis.WaffleGeometry.textDigest(result.data), bytes: async () => bytes};
    }
    let handle = await (await db())?.get("handles", KEY + key);
    if (!handle) throw Error(again);
    const p = path.split("/"), name = p.pop();
    try {
      for (const part of p) handle = await handle.getDirectoryHandle(part);
      const file = await (await handle.getFileHandle(name)).getFile();
      return {size: file.size, stamp: file.size + "/" + file.lastModified, bytes: async () => new Uint8Array(await file.arrayBuffer())};
    } catch (e) { throw Error(e?.name === "NotAllowedError" ? again : gone); }
  }
  async function find(link, projectId) {
    const lost = why => Error(why + " The KiCad 3D model " + link + " was not found.");
    const ref = resolve(link), key = ref && folderOf(ref.variable, projectId), root = mappings[key], chosen = folders;
    if (!ref) throw lost("The path leads out of the folders that Waffle reads, or the file is not a STEP file.");
    if (!root) throw lost("No folder is chosen for " + ref.variable + " under KiCad 3D model folders.");
    let file = null, why = "";
    try { file = await openFile(root, key, ref.path); } catch (e) { why = e.message; } // silent: probe (thrown below, once the change is counted)
    const id = key + "/" + ref.path, stamp = file ? chosen + "/" + file.stamp : "", had = seen.get(id);
    if (chosen === folders) {
      const links = new Set(had?.links).add(link);
      seen.set(id, {link, links, projectId, stamp});
      if (had && had.stamp !== stamp) { replaced++; tell({links: [...links]}); }
    }
    if (!file) throw lost(why);
    if (file.size > MAX_BYTES) throw Error("The KiCad 3D model " + link + " is larger than 32 MB.");
    return {stamp, bytes: file.bytes};
  }
  const read = async (link, projectId) => (await find(link, projectId)).bytes();
  async function look() {
    for (const {link, projectId} of [...seen.values()]) try { await find(link, projectId); } catch {/* silent: probe (what needs the file says that it is not there) */}
  }
  const changes = () => folders + replaced;
  return Object.freeze({resolve, supported, known, choose, remove, find, read, look, changes, list: () => Object.entries(mappings)});
})();
