"use strict";
// The folders of a product's child projects, for a page that has no desktop host: their real Format 2 bytes, and a stand-in
// WaffleHost that opens them with grants and leases, as the desktop does. Load the modules of assembly-demo.cjs first.
const {appFile} = require("./app-source-paths.cjs");
for (const name of ["zipjs-deflate", "format-2-models"]) require(appFile(name + ".js"));

// Serialize real Format-2 folder bytes for each child project (manifest + docs + revision packs + models/assets).
function serializeFolders(owners) {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model, FM = globalThis.WaffleFormat2Models;
  return owners.map(owner => {
    const conv = M.fromEditor(owner, {encodeModel: FM.encode});
    const files = [];
    for (const {path: p, file} of conv.files) files.push([p, Buffer.from(F.serialize(file)).toString("base64")]);
    for (const {path: p, bytes} of [...conv.models, ...conv.assets]) files.push([p, Buffer.from(bytes).toString("base64")]);
    return {id: owner.id, name: owner.name, dir: owner.name, manifest: conv.manifestPath, files};
  });
}

/** Runs in the page: installs the host for these folders. page.evaluate(folderHost, folders) */
function folderHost(rawFolders) {
  const decodeB64 = b64 => {
    const bin = atob(b64), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  const byPath = new Map(), byId = new Map();
  for (const f of rawFolders) {
    const fileMap = new Map(f.files.map(([p, b64]) => [p, decodeB64(b64)]));
    const entry = {id: f.id, name: f.name, dir: f.dir, manifest: f.manifest, files: fileMap};
    byPath.set(f.dir + "/" + f.manifest, entry);
    byPath.set(f.dir, entry);
    byId.set(f.id, entry);
  }
  const grants = new Map();
  let grantSeq = 0, leaseSeq = 0;
  const stats = {childOpens: 0, openGrants: 0, peakOpenGrants: 0, closes: 0};
  window.__folderStats = stats;
  window.WaffleHost = {
    folderGitGrant: "product-root",
    async folderOpenChild({grant, path: relPath, projectId}) {
      if (grant !== "product-root") throw Object.assign(Error("Invalid parent grant."), {code: "no-access"});
      if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) throw Object.assign(Error("Path escapes parent."), {code: "no-access"});
      const hit = byPath.get(relPath);
      if (!hit) throw Object.assign(Error("Child not found: " + relPath), {code: "not-found"});
      if (projectId && hit.id !== projectId) throw Object.assign(Error("Wrong project."), {code: "wrong-project"});
      const g = "child-" + (++grantSeq);
      grants.set(g, hit);
      stats.childOpens++;
      stats.openGrants++;
      if (stats.openGrants > stats.peakOpenGrants) stats.peakOpenGrants = stats.openGrants;
      return {grant: g, manifest: hit.manifest, name: hit.name, draftScope: "scope-" + hit.id};
    },
    async folderReadLease({grant}) {
      const hit = grants.get(grant);
      if (!hit) throw Object.assign(Error("Unknown grant."), {code: "no-access"});
      return {lease: "lease-" + (++leaseSeq), manifestHash: WaffleFormat2.sha256(hit.files.get(hit.manifest))};
    },
    async folderRead({grant, paths}) {
      const hit = grants.get(grant);
      if (!hit) throw Object.assign(Error("Unknown grant."), {code: "no-access"});
      const files = [];
      for (const p of paths) {
        const bytes = hit.files.get(p);
        if (!bytes) throw Object.assign(Error("Missing " + p), {code: "not-found"});
        files.push({path: p, bytes, sha256: WaffleFormat2.sha256(bytes), length: bytes.length});
      }
      return {files};
    },
    async folderRelease() { return true; },
    async folderClose({grant}) {
      if (grants.delete(grant)) { stats.openGrants--; stats.closes++; }
      return true;
    },
    async linkRecentProjects(projectId) {
      const hit = byId.get(projectId);
      return hit ? [{path: hit.dir + "/" + hit.manifest, projectId: hit.id, name: hit.name}] : [];
    },
    async openRecent(row) {
      const hit = byPath.get(row?.path);
      if (!hit) return [];
      const g = "recent-" + (++grantSeq);
      grants.set(g, hit);
      stats.openGrants++;
      if (stats.openGrants > stats.peakOpenGrants) stats.peakOpenGrants = stats.openGrants;
      return [{name: hit.manifest, folderProject: {grant: g, manifest: hit.manifest, name: hit.name}}];
    }
  };
}

module.exports = {serializeFolders, folderHost};
