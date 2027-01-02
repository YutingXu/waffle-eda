"use strict";
importScripts("../../kernel/trace/kernel-host.js", "../../shared/encoding-crypto/base64.js", "../../shared/encoding-crypto/order-keys.js", "../../shared/geometry-graphics/geometry.js", "../../shared/encoding-crypto/sha256.js", "../../kernel/format2/source-file.js", "../../shared/encoding-crypto/uuid-v7.js", "../../kernel/geometry/copper.js", "../../kernel/model/layers.js", "../../kernel/format2/format-2-codec.js", "../../kernel/format2/format-2-upgrades.js", "../../kernel/format2/format-2-units.js", "../../kernel/format2/format-2-values.js", "../../kernel/records/link-record.js", "../../kernel/format2/format-2-model.js", "../../kernel/format2/folder-project-engine.js", "../../folder-worker-modules.js");
const load = file => importScripts("../../" + file);
const loadModelCodec = (encode = true) => {
  if (!globalThis.WaffleZip) load("shared/encoding-crypto/zip.js");
  if (!globalThis.WaffleFormat2Models) load("kernel/format2/format-2-models.js");
  if (encode && !globalThis.WaffleZipDeflate) load("shared/encoding-crypto/vendor/zipjs-deflate.js");
  return globalThis.WaffleFormat2Models;
};
const session = globalThis.WaffleFolderProjectEngine.create({loadModelCodec, defer: fn => setTimeout(fn, 0)});
const reads = new Map();
let nextRead = 0;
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
    globalThis.WaffleFolderWorkerModules.prepare(message, load);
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
