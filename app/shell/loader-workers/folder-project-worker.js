"use strict";
importScripts("../../kernel/trace/kernel-host.js", "../../shared/encoding-crypto/base64.js", "../../shared/encoding-crypto/order-keys.js", "../../shared/geometry-graphics/geometry.js", "../../shared/encoding-crypto/sha256.js", "../../kernel/format2/source-file.js", "../../shared/encoding-crypto/uuid-v7.js", "../../kernel/geometry/copper.js", "../../kernel/model/layers.js", "../../kernel/format2/format-2-codec.js", "../../kernel/format2/format-2-upgrades.js", "../../kernel/format2/format-2-units.js", "../../kernel/format2/format-2-values.js", "../../kernel/records/link-record.js", "../../kernel/format2/format-2-model.js", "../project-io-staging/folder-project-engine.js");
const session = globalThis.WaffleFolderProjectEngine.create();
const reads = new Map();
let nextRead = 0;
function prepare(message) {
  const H = globalThis.WaffleKernelHost;
  const need = (ok, file) => { if (!ok) importScripts(file); };
  if (message.op === "archiveSaved") {
    need(H.get("importSidecars"), "../../packages/translator-worker/import-sidecars.js");
    need(globalThis.WaffleFormat2Closure, "../../kernel/format2/format-2-closure.js");
    need(globalThis.WaffleZip, "../../shared/encoding-crypto/zip.js");
    need(H.get("projectArchive"), "../../shell/project-io-staging/project-archive.js");
  } else if (message.op === "probeRecords") {
    need(H.get("importSidecars"), "../../packages/translator-worker/import-sidecars.js");
  } else if (message.op === "closure" && message.full) {
    need(H.get("importSidecars"), "../../packages/translator-worker/import-sidecars.js");
    need(globalThis.WaffleFormat2Closure, "../../kernel/format2/format-2-closure.js");
  } else if (message.op === "convert") {
    need(H.get("translatorProvenance"), "../../packages/translator-worker/translator-provenance.js");
  }
}
// The error's code and member path, where its thrower gave them, travel with its message.
function fail(requestId, e) {
  self.postMessage({requestId, ok: false, error: e?.message || String(e), code: e?.code, path: e?.path});
}
self.onmessage = async ({data: message}) => {
  const {requestId} = message;
  if (message.readId !== undefined) {
    const read = reads.get(message.readId);
    if (!read) return;
    reads.delete(message.readId);
    if (message.error) read.reject(Error(message.error)); else read.resolve(message.record);
    return;
  }
  try {
    prepare(message);
    const requestRead = fields => {
      const readId = ++nextRead;
      return new Promise((resolve,reject) => {
        reads.set(readId,{resolve,reject});
        self.postMessage({requestId,readId,...fields});
      });
    };
    const value = await session.run({...message,
      read:(path,ref) => requestRead({path,ref}),
      readBatch:message.batch ? (paths,refs) => requestRead({paths,...(message.proveModels && {refs})}) : undefined
    });
    if (["owner", "resolveExternal"].includes(message.op) && value.owner?.items?.length > 256) {
      const {items, ...header} = value.owner;
      for (let offset = 0; offset < items.length; offset += 256)
        self.postMessage({requestId,chunk:items.slice(offset,offset+256)});
      self.postMessage({requestId,ok:true,result:{...value,owner:header}});
    } else if (message.op === "draftConversionMembers") {
      const members = value.members.map(({path,bytes}) => ({path,bytes}));
      self.postMessage({requestId,ok:true,result:{members}}, [...new Set(members.map(row => row.bytes.buffer))]);
    } else if (message.op === "draftOwners") {
      self.postMessage({requestId,ok:true,result:value}, value.bases.map(row => row.bytes.buffer));
    } else if (value?.bytes instanceof Uint8Array) {
      self.postMessage({requestId,ok:true,result:value},[value.bytes.buffer]);
    } else self.postMessage({requestId,ok:true,result:value});
  } catch (e) {
    fail(requestId, e);
  }
};
