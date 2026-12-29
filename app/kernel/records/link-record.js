"use strict";
// Native links carry record identities; URLs never name files or grant access.
globalThis.WaffleLinkRecord = (() => {
  const G = globalThis, tok = "[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", maxLabel = 160;
  const uriRe = new RegExp("^waffle://(" + tok + ")/(" + tok + ")(?:#(datasheet:page=[1-9][0-9]{0,15}))?$");
  const scanRe = new RegExp("(?<![\\p{L}\\p{N}_])waffle://" + tok + "/" + tok + "(?:#datasheet:page=[1-9][0-9]{0,15})?(?![\\p{L}\\p{N}_%/#?=&@:+~-])", "gu");
  const idRe = new RegExp("^" + tok + "$"), fragmentPattern = /^datasheet:page=([1-9][0-9]{0,15})$/, NO_TARGETS = Object.freeze([]);
  const plain = v => v != null && typeof v === "object" && !Array.isArray(v), own = (v, k) => Object.hasOwn(v, k);
  const only = (v, ks) => plain(v) && Object.keys(v).every(k => ks.includes(k));
  const id = v => typeof v === "string" && v.length === 36 && idRe.test(v);
  const terminalIdentity = v => typeof v === "string" && v.length > 0 && v.length <= 1024 && !/[\p{Cc}\ud800-\udfff]/u.test(v);
  const kind = v => typeof v === "string" && /^[a-z][a-zA-Z0-9-]{0,39}$/.exec(v)?.[0] === v;
  const shortLabel = v => (typeof v === "string" ? [...v.trim().replace(/\s+/g, " ")].slice(0, maxLabel).join("") : "");
  const fragment = v => { const m = typeof v === "string" && fragmentPattern.exec(v); return !!m && m[0] === v && Number.isSafeInteger(Number(m[1])); };
  const address = v => plain(v) && id(v.projectId) && id(v.objectId) && (!own(v, "fragment") || fragment(v.fragment));
  const parse = uri => { const m = typeof uri === "string" && uri.length <= 114 && uriRe.exec(uri); return !m || m[0] !== uri || m[3] && !fragment(m[3]) ? null : {projectId: m[1], objectId: m[2], ...(m[3] && {fragment: m[3]})}; };
  const format = v => { if (!address(v)) throw Error("Choose a valid Waffle record link."); return "waffle://" + v.projectId + "/" + v.objectId + (v.fragment ? "#" + v.fragment : ""); };
  function extract(text) {
    if (typeof text !== "string" || !text.includes("waffle://")) return NO_TARGETS;
    const out = new Map(); for (const m of text.matchAll(scanRe)) { const t = parse(m[0]); if (t) out.set(m[0], t); } return [...out.values()];
  }
  const validSource = s => only(s, ["objectId", "documentId", "kind"]) && id(s.objectId) && (!own(s, "documentId") || id(s.documentId)) && (!own(s, "kind") || kind(s.kind));
  const validRecord = r => only(r, ["id", "source", "target", "label"]) && id(r.id) && validSource(r.source) && only(r.target, ["projectId", "objectId", "fragment"]) && address(r.target) && (!own(r, "label") || typeof r.label === "string" && [...r.label].length <= maxLabel);
  const validAnchor = a => only(a, ["id", "kind", "documentId", "ownerId", "terminal", "terminalId"]) && id(a.id) && id(a.documentId) && id(a.ownerId) &&
    (a.kind === "net" ? !own(a, "terminal") && !own(a, "terminalId") : a.kind === "pin" && typeof a.terminal === "string" && a.terminal.length > 0 && a.terminal.length <= maxLabel && (!own(a, "terminalId") || terminalIdentity(a.terminalId)));
  function authoredRecord(source, target, label, recordId = G.WaffleUUID.next()) {
    const r = {id: recordId, source: {...source}, target: {...target}, ...(shortLabel(label) && {label: shortLabel(label)})};
    if (!validRecord(r)) throw Error("Choose valid source and target records.");
    return r;
  }
  return Object.freeze({parse, format, extract, address, validSource, validRecord, validAnchor, authoredRecord, id, terminalIdentity, shortLabel, fragmentPattern});
})();
