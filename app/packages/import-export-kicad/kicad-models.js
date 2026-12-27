"use strict";
// The folders where KiCad's 3D models are on this device, and the files read from them. A design names such a file by a path that
// starts with a variable (part-body.js linkOf); only files below a folder that the user chose for it are read. Neither the
// chosen path nor its grant is written into a project.
//   read(link, projectId) -> Promise of the file's bytes; its error says why there are none
//   known(link, projectId): whether a folder is chosen for it
globalThis.WaffleKiCadModels = (() => {
  // PROJECT is the folder of a KiCad project. Two projects can have different files at one path, so each has its own.
  const KEY = "atrium.kicad-model-folders.v1", LIBRARY = /^(KICAD[0-9]*_3DMODEL_DIR|KISYS3DMOD)$/, VARIABLE = /^[A-Z_][A-Z0-9_]{0,63}$/, PROJECT = "KIPRJMOD", DEFAULT = "*", MAX_BYTES = 32 << 20;
  let mappings = {};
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
  function changed() {
    if (globalThis.CustomEvent) globalThis.dispatchEvent?.(new CustomEvent("atrium-kicad-models-change"));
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
  async function read(link, projectId) {
    const lost = why => Error(why + " The KiCad 3D model " + link + " was not found.");
    const ref = resolve(link), key = ref && folderOf(ref.variable, projectId), root = mappings[key];
    if (!ref) throw lost("The path leads out of the folders that Waffle reads, or the file is not a STEP file.");
    if (!root) throw lost("No folder is chosen for " + ref.variable + " under KiCad 3D model folders.");
    const gone = "There is no such file in the folder " + root.name + ".", large = Error("The KiCad 3D model " + link + " is larger than 32 MB.");
    let bytes;
    if (root.kind === "native") {
      const [result] = await globalThis.WaffleHost.libraryFolderRead(root.grant, [ref.path]);
      if (!result?.data) throw lost(gone);
      bytes = Uint8Array.from(atob(result.data), c => c.charCodeAt(0));
    } else {
      let handle = await (await db())?.get("handles", KEY + key);
      if (!handle) throw lost("Choose the folder " + root.name + " again.");
      const p = ref.path.split("/"), name = p.pop();
      let selected;
      try {
        for (const part of p) handle = await handle.getDirectoryHandle(part);
        selected = await (await handle.getFileHandle(name)).getFile();
      } catch (e) { throw lost(e?.name === "NotAllowedError" ? "Choose the folder " + root.name + " again." : gone); }
      if (selected.size > MAX_BYTES) throw large;
      bytes = new Uint8Array(await selected.arrayBuffer());
    }
    if (bytes.byteLength > MAX_BYTES) throw large;
    return bytes;
  }
  return Object.freeze({resolve, supported, known, choose, remove, read, list: () => Object.entries(mappings)});
})();
