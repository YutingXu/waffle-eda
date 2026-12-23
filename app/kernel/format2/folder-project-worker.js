"use strict";
importScripts("../../shared/encoding-crypto/base64.js", "../../shared/geometry-graphics/geometry.js", "../../shared/encoding-crypto/sha256.js", "./source-file.js", "../../shared/encoding-crypto/uuid-v7.js", "../geometry/pour-marker.js", "./format-2-codec.js", "./format-2-upgrades.js", "./format-2-units.js", "./format-2-values.js", "../records/link-record.js", "./format-2-model.js", "./folder-project-engine.js");
const session = globalThis.WaffleFolderProjectEngine.create();
const reads = new Map();
let nextRead = 0, packing;
// The text of the saved files is packed while the editor asks for nothing: a few milliseconds at a time, or one block,
// so that a request waits for no more than that. It only saves memory: a host without timers does not pack, and a
// failure (its scripts load here, not when a request needs the worker) ends packing and is reported, not thrown.
function packText() {
  const end = performance.now() + 4;
  attempt(() => { while (session.packText()) if (performance.now() >= end) { packing = setTimeout(packText); return; } });
}
function attempt(work) {
  try { work(); return true; }
  catch (error) { self.postMessage({packingFailed:error?.message || String(error)}); return false; /* silent: optional-cache (the rows stay text) */ }
}
const packs = typeof setTimeout === "function" && typeof clearTimeout === "function" && typeof performance === "object" && attempt(() => {
  importScripts("../../shared/parsers/sexpr.js", "../../shared/encoding-crypto/vendor/zipjs-deflate.js");
  session.startPacking();
});
self.onmessage = async ({data: message}) => {
  const {requestId} = message;
  if (packs) {
    clearTimeout(packing);
    packing = setTimeout(packText, 250);
  }
  if (message.readId !== undefined) {
    const read = reads.get(message.readId);
    if (!read) return;
    reads.delete(message.readId);
    if (message.error) read.reject(Error(message.error)); else read.resolve(message.record);
    return;
  }
  try {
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
    } else if (value?.bytes instanceof Uint8Array) {
      self.postMessage({requestId,ok:true,result:value},[value.bytes.buffer]);
    } else self.postMessage({requestId,ok:true,result:value});
  } catch (e) {
    // The error's code and member path, where its thrower gave them, travel with its message.
    self.postMessage({requestId,ok:false,error:e?.message || String(e),code:e?.code,path:e?.path});
  }
};
