"use strict";
// Live-journal changed-ID diff (app/kernel/journal/journal-diff.js, Level 1).
globalThis.WaffleJournalDiff = (() => {
  const CACHE_KEYS = new Set(["pourSignatures", "pourBoardSignatures", "pourSignatureVersion", "importedPourSignature", "pourUnverified"]);
  const isMarkKey = k => k === "pourUnverified" || (typeof k === "string" && /^wafflePourUnverified(?:[1-9][0-9]*)?$/.test(k));
  const isEmptyAnn = v => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(k => v[k] === undefined);
  const hasStaticFallback = d => !!d && typeof d === "object" && !Array.isArray(d) && d.sourceFill !== true && Array.isArray(d.pours) && d.pours.some(r => r && r.polygon == null);

  function authoredFallback(d) {
    if (!d || typeof d !== "object" || Array.isArray(d)) return d;
    const fill = d.sourceFill === true, dropFill = fill && d.sourceHatchSignature === undefined, raw = Array.isArray(d.pours) ? d.pours : null;
    const stat = raw && !fill ? raw.filter(r => r && r.polygon == null) : [];
    /** @type {any} */ const out = {};
    let hasDerived = !!raw && (fill ? raw.length > 0 : raw.some(r => !r || r.polygon != null));
    for (const k of Object.keys(d).sort()) {
      const v = d[k]; if (v === undefined) continue;
      if (CACHE_KEYS.has(k) || isMarkKey(k) || (k === "sourceFill" && dropFill)) { hasDerived = true; continue; }
      if (k === "pours") { if (stat.length) out.pours = stat; continue; }
      out[k] = v;
    }
    const ks = Object.keys(out);
    return !ks.length || ((hasDerived || raw !== null) && ks.length === 1 && ks[0] === "annotations" && isEmptyAnn(out.annotations)) ? undefined : out;
  }
  const makeCtx = host => ({
    isCacheKey: k => k !== "pours" && k !== "sourceHatchSignature" && (host.isDerived ? !!host.isDerived(k) : CACHE_KEYS.has(k) || isMarkKey(k)),
    authoredDrawing: d => host.authoredDrawing ? host.authoredDrawing(d) : authoredFallback(d),
    hasStaticArtwork: d => host.hasStaticArtwork ? !!host.hasStaticArtwork(d) : hasStaticFallback(d)
  });
  function shadowIdOf(v, ref, isSnap, snapField) {
    if (isSnap(v)) { const id = v[0][0] === "id" ? v[2] : snapField(v, "id"); return typeof id === "string" ? id : ""; }
    if (v?.table) return typeof v.id === "string" ? v.id : "";
    if (typeof v !== "string") return typeof ref?.id === "string" ? ref.id : "";
    const hint = typeof ref?.id === "string" && ref.id ? ref.id : "";
    if (hint) { const p = '{"id":' + JSON.stringify(hint); if (v.startsWith(p) && (v[p.length] === "," || v[p.length] === "}")) return hint; }
    const at = v.indexOf('"id":'); if (at < 0) return "";
    if (at === 1 && v[6] === '"') {
      let j = 7; while (j < v.length && v[j] !== '"') { if (v[j] === "\\") j++; j++; }
      if (j < v.length) { const raw = v.slice(6, j + 1); return raw.includes("\\") ? JSON.parse(raw) : v.slice(7, j); }
    }
    const id = JSON.parse(v)?.id; return typeof id === "string" ? id : "";
  }
  function isStaticPourVal(v) {
    if (!v) return false;
    if (v.sh) { for (let i = 0; i < v.sh.length; i += 2) if (v.sh[i] === "polygon") return v.sh[i + 1] == null; return true; }
    if (typeof v === "string") { const o = JSON.parse(v); return !!o && typeof o === "object" && o.polygon == null; }
    return typeof v === "object" && v.polygon == null;
  }
  function shadowToValue(j, v, ops) {
    if (v === undefined) return undefined;
    if (typeof v === "string") return JSON.parse(v);
    if (v?.sh) return j.fromShallow(v);
    if (ops.isSnap(v) || v?.table) return j.parse(v);
    if (v?.t === "o") { /** @type {any} */ const o = {}; for (const [k, kid] of v.kids) o[k] = shadowToValue(j, kid, ops); return o; }
    return v?.t === "a" ? v.vals.map(el => shadowToValue(j, el, ops)) : v;
  }
  function canon(v, plain) {
    if (Array.isArray(v)) return v.map(x => canon(x, plain));
    if (!plain(v)) return v;
    /** @type {any} */ const o = {}; for (const k of Object.keys(v).sort()) if (v[k] !== undefined) o[k] = canon(v[k], plain);
    return o;
  }
  const sameAuthored = (a, b, ops) => a === b || (a !== undefined && b !== undefined && ops.js(canon(a, ops.plain)) === ops.js(canon(b, ops.plain)));
  const sameItemVal = (now, was, ops) => ops.isSnap(was) ? now != null && ops.sameSnap(now, was) : was?.table ? now != null && ops.sameTable(now, was) : ops.js(now) === was;
  function sameShadowVal(j, kid, val, ops) {
    if (typeof kid === "string") return ops.js(val) === kid;
    if (!kid?.t || val == null || typeof val !== "object") return false;
    if (kid.t === "o") {
      if (!ops.plain(val)) return false;
      let count = 0;
      for (const k of Object.keys(val)) {
        const x = val[k]; if (ops.skip(x) || (kid.depth === 0 && ops.UNTRACKED.has(k))) continue;
        count++; if (!kid.kids.has(k) || !sameShadowVal(j, kid.kids.get(k), x, ops)) return false;
      }
      return count === kid.kids.size;
    }
    if (kid.t !== "a" || !Array.isArray(val) || val.length !== kid.vals.length) return false;
    for (let i = 0; i < val.length; i++) {
      const w = kid.vals[i];
      if (kid.sh && w?.sh ? (!ops.plain(val[i]) || !j.sameShallow(val[i], w)) : !sameItemVal(val[i], w, ops)) return false;
    }
    return true;
  }
  function sameItemsArray(j, n, liveList, ops) {
    if (!n) return liveList === undefined;
    if (n.t !== "a") return sameShadowVal(j, n, liveList, ops);
    if (!Array.isArray(liveList) || liveList.length !== n.vals.length) return false;
    for (let i = 0; i < liveList.length; i++) if (!sameItemVal(liveList[i], n.vals[i], ops)) return false;
    return true;
  }
  const kidHasStatic = kid => kid?.t === "o" && kid.kids.get("sourceFill") !== "true" && kid.kids.get("pours")?.t === "a" && kid.kids.get("pours").vals.some(isStaticPourVal);
  function samePcbDraw(j, kid, val, ctx, ops) {
    if (kid === undefined && val === undefined) return true;
    if (kid?.t !== "o" || !ops.plain(val)) return sameAuthored(ctx.authoredDrawing(shadowToValue(j, kid, ops)), ctx.authoredDrawing(val), ops);
    const fill = kid.kids.get("sourceFill") === "true", dropFill = fill && !kid.kids.has("sourceHatchSignature");
    const raw = kid.kids.get("pours")?.t === "a" ? kid.kids.get("pours").vals : null, kidStatic = raw && !fill ? raw.filter(isStaticPourVal) : [];
    let hasDerived = !!raw && (fill ? raw.length > 0 : raw.some(v => !isStaticPourVal(v))), kidKeys = [];
    for (const k of kid.kids.keys()) {
      if (ctx.isCacheKey(k) || (k === "sourceFill" && dropFill)) { hasDerived = true; continue; }
      if (k === "pours") { if (kidStatic.length) kidKeys.push(k); continue; }
      kidKeys.push(k);
    }
    if ((hasDerived || raw !== null) && kidKeys.length === 1 && kidKeys[0] === "annotations" && kid.kids.get("annotations") === "{}") kidKeys = [];
    const valAuth = ctx.authoredDrawing(val);
    if (valAuth === undefined) return !kidKeys.length;
    if (!ops.plain(valAuth) || Object.keys(valAuth).filter(k => !ops.skip(valAuth[k])).length !== kidKeys.length) return false;
    for (const k of kidKeys) {
      if (!Object.hasOwn(valAuth, k)) return false;
      if (k === "pours") {
        const list = valAuth.pours; if (!Array.isArray(list) || list.length !== kidStatic.length) return false;
        for (let i = 0; i < list.length; i++) if (kidStatic[i]?.sh ? (!ops.plain(list[i]) || !j.sameShallow(list[i], kidStatic[i])) : !sameItemVal(list[i], kidStatic[i], ops)) return false;
      } else if (!sameShadowVal(j, kid.kids.get(k), valAuth[k], ops)) return false;
    }
    return true;
  }
  function sameDocMetaVal(j, d, doc, ctx, ops) {
    const pcb = doc.kind === "pcb", wasSt = pcb && kidHasStatic(d.kids.get("pcbDrawing")), nowSt = pcb && ctx.hasStaticArtwork(doc.pcbDrawing);
    if (pcb && (wasSt || nowSt)) {
      const wasSig = wasSt ? d.kids.get("sourcePourSignature") : undefined, nowSig = nowSt ? doc.sourcePourSignature : undefined;
      if (wasSig === undefined ? !ops.skip(nowSig) : ops.skip(nowSig) || !sameShadowVal(j, wasSig, nowSig, ops)) return false;
    }
    let count = 0, kidCount = 0;
    for (const k of Object.keys(doc)) {
      if (k === "items" || ops.skip(doc[k]) || (pcb && k === "sourcePourSignature")) continue;
      if (pcb && k === "pcbDrawing") { if (!samePcbDraw(j, d.kids.get(k), doc[k], ctx, ops)) return false; continue; }
      count++; if (!d.kids.has(k) || !sameShadowVal(j, d.kids.get(k), doc[k], ops)) return false;
    }
    if (pcb && ops.skip(doc.pcbDrawing) && d.kids.has("pcbDrawing") && !samePcbDraw(j, d.kids.get("pcbDrawing"), undefined, ctx, ops)) return false;
    for (const k of d.kids.keys()) if (!(k === "items" || (pcb && (k === "sourcePourSignature" || k === "pcbDrawing")))) kidCount++;
    return count === kidCount;
  }
  function isDerivedRec(j, r, ctx, ops) {
    const n = r.node, path = n.path;
    if (path === "pcbDrawing.pours") {
      if (n.doc?.kids?.get("pcbDrawing")?.kids?.get("sourceFill") === "true" && n.doc?.ref?.pcbDrawing?.sourceFill === true) return true;
      if (r.t === "e") { const v = ops.valuesOf(r); return !isStaticPourVal(v.before) && !isStaticPourVal(v.after); }
      const {removed, inserted} = ops.opsOf(r);
      return removed.every(op => !isStaticPourVal(op[2]) && !isStaticPourVal(op[1])) && inserted.every(op => !isStaticPourVal(op[2]) && !isStaticPourVal(op[1]));
    }
    if (path.startsWith("pcbDrawing.")) return ctx.isCacheKey(path.slice(11).split(".", 1)[0]);
    if (r.t !== "k") return false;
    if (path === "pcbDrawing") {
      if (ctx.isCacheKey(r.key)) return true;
      if (r.key === "pours") {
        const fill = n.kids.get("sourceFill") === "true";
        const b = !fill && r.before?.t === "a" ? r.before.vals.filter(isStaticPourVal) : [], a = !fill && r.after?.t === "a" ? r.after.vals.filter(isStaticPourVal) : [];
        return b.length === a.length && b.every((v, i) => sameAuthored(shadowToValue(j, v, ops), shadowToValue(j, a[i], ops), ops));
      }
      return r.key === "sourceFill" && !n.kids.has("sourceHatchSignature") && (r.before === undefined || r.before === "true") &&
        (r.after === undefined || r.after === "true") && !(n.kids.get("pours")?.t === "a" && n.kids.get("pours").vals.some(isStaticPourVal));
    }
    if (path === "" && n.doc?.ref?.kind === "pcb") {
      if (r.key === "sourcePourSignature") return !kidHasStatic(n.doc.kids.get("pcbDrawing")) && !ctx.hasStaticArtwork(n.doc.ref.pcbDrawing);
      if (r.key === "pcbDrawing") return sameAuthored(ctx.authoredDrawing(shadowToValue(j, r.before, ops)), ctx.authoredDrawing(shadowToValue(j, r.after, ops)), ops);
    }
    return false;
  }
  const emitArray = (n, addId, ops) => { if (n?.t === "a") for (let i = 0; i < n.refs.length; i++) { addId(n.refs[i]?.id); addId(shadowIdOf(n.vals[i], n.refs[i], ops.isSnap, ops.snapField)); } };
  function scanLog(j, sincePos, docMode, addId, ctx, ops) {
    for (let i = sincePos - j.base; i < j.log.length; i++) {
      const r = j.log[i]; if (r.t === "r") return false;
      if (isDerivedRec(j, r, ctx, ops)) continue;
      const n = r.node;
      if (r.t === "k") {
        if (n.doc) {
          addId(n.doc.ref?.id);
          if (n.path === "" && r.key === "id" && typeof r.before === "string") addId(JSON.parse(r.before));
          if (!docMode && n.path === "" && r.key === "items") { emitArray(r.before, addId, ops); emitArray(r.after, addId, ops); }
        } else if (!docMode && n.path === "" && r.key === "library") { emitArray(r.before, addId, ops); emitArray(r.after, addId, ops); }
      } else if (n.doc && (docMode || n.path !== "items")) {
        addId(n.doc.ref?.id);
      } else if (r.t === "e") {
        if (!docMode) { addId(r.ref?.id); addId(shadowIdOf(ops.valuesOf(r).before, r.ref, ops.isSnap, ops.snapField)); }
      } else {
        const {removed, inserted} = ops.opsOf(r);
        for (const list of [removed, inserted]) for (const op of list) {
          if (n.t === "l") {
            addId(op[1]?.id); const raw = op[2]?.kids?.get("id"); if (typeof raw === "string") addId(JSON.parse(raw));
            if (!docMode) { for (const it of op[1]?.items || []) addId(it?.id); emitArray(op[2]?.kids?.get("items"), addId, ops); }
          } else if (!docMode) { addId(op[1]?.id); addId(shadowIdOf(op[2], op[1], ops.isSnap, ops.snapField)); }
        }
      }
    }
    return true;
  }
  function checkArray(n, liveList, wanted, out, ops) {
    if (n?.t !== "a") return;
    const list = Array.isArray(liveList) ? liveList : [];
    if (wanted) {
      let rem = null, liveHits = null, seen = null;
      for (const id of wanted) {
        if (out.has(id)) continue;
        if (n.atId && !n.twins?.has(id)) {
          const at = n.atId.get(id), i = at !== undefined && n.refs[at]?.id === id ? at : n.drift > 0 ? ops.place(n, id) : -1;
          if (i >= 0 && list[i] === n.refs[i]) { if (!sameItemVal(list[i], n.vals[i], ops)) out.add(id); continue; }
        }
        (rem ??= new Set()).add(id);
      }
      if (!rem) return;
      for (let k = 0; k < list.length; k++) { const it = list[k], id = it?.id; if (typeof id === "string" && rem.has(id)) (liveHits ??= new Map()).set(id, it); }
      for (let k = 0; k < n.refs.length; k++) {
        const e = n.refs[k], was = n.vals[k], oldId = shadowIdOf(was, e, ops.isSnap, ops.snapField);
        if (!oldId || !rem.has(oldId)) continue;
        (seen ??= new Set()).add(oldId); if (out.has(oldId)) continue;
        const now = list[k] === e && e?.id === oldId ? e : liveHits?.get(oldId);
        if (!now || !sameItemVal(now, was, ops)) out.add(oldId);
      }
      if (liveHits) for (const id of liveHits.keys()) if (!seen?.has(id)) out.add(id);
      return;
    }
    const liveByRef = new Map(), liveById = new Map(), seen = new Set();
    for (const it of list) if (it) { liveByRef.set(it, it); if (typeof it.id === "string" && it.id) liveById.set(it.id, it); }
    for (let i = 0; i < n.refs.length; i++) {
      const e = n.refs[i], was = n.vals[i];
      if (liveByRef.has(e) && sameItemVal(e, was, ops)) { if (typeof e?.id === "string" && e.id) seen.add(e.id); continue; }
      const oldId = shadowIdOf(was, e, ops.isSnap, ops.snapField);
      if (oldId) { seen.add(oldId); const now = liveByRef.has(e) && e?.id === oldId ? e : liveById.get(oldId); if (!now || !sameItemVal(now, was, ops)) out.add(oldId); }
      if (liveByRef.has(e) && typeof e?.id === "string" && e.id && e.id !== oldId) out.add(e.id);
    }
    for (const id of liveById.keys()) if (!seen.has(id)) out.add(id);
  }
  function changedIds(j, sincePos, onlyIdsOrOpts, ops) {
    const {root, base, host} = j;
    if (!root || (sincePos != null && (sincePos < base || sincePos > j.end()))) return null;
    const opts = onlyIdsOrOpts && typeof onlyIdsOrOpts === "object" && !Array.isArray(onlyIdsOrOpts) && !(onlyIdsOrOpts instanceof Set) && "documents" in onlyIdsOrOpts ? onlyIdsOrOpts : null;
    const docMode = !!opts, docFilter = opts?.documents, docSet = docMode && docFilter !== true && typeof docFilter !== "function" ? new Set(docFilter) : null;
    if (docSet && !docSet.size) return [];
    const wanted = !docMode && onlyIdsOrOpts != null ? new Set(onlyIdsOrOpts) : null;
    if (wanted && !wanted.size) return [];
    const wants = id => typeof id === "string" && !!id && (docMode ? (docFilter === true || (typeof docFilter === "function" ? !!docFilter(id) : docSet.has(id))) : (!wanted || wanted.has(id)));
    const out = new Set(), addId = id => { if (wants(id)) out.add(id); }, ctx = makeCtx(host);
    if (sincePos != null && !scanLog(j, sincePos, docMode, addId, ctx, ops)) return null;
    if (!docMode) checkArray(root.kids.get("library"), root.ref.library, wanted, out, ops);
    const L = root.kids.get("documents");
    if (L?.t === "l") {
      const liveDocs = Array.isArray(root.ref.documents) ? root.ref.documents : [], liveSet = new Set(liveDocs), oldSet = new Set(L.refs);
      for (let k = 0; k < L.vals.length; k++) {
        const d = L.vals[k], doc = L.refs[k]; if (!doc) continue;
        const rawId = d?.kids?.get("id"), oldId = typeof rawId === "string" ? JSON.parse(rawId) : doc.id;
        if (!liveSet.has(doc)) { addId(doc.id); addId(oldId); if (!docMode) emitArray(d?.kids?.get("items"), addId, ops); continue; }
        if ((wants(doc.id) || wants(oldId)) && (!sameDocMetaVal(j, d, doc, ctx, ops) || (docMode && !sameItemsArray(j, d?.kids?.get("items"), doc.items, ops)))) { addId(doc.id); addId(oldId); }
        if (!docMode) checkArray(d?.kids?.get("items"), doc.items, wanted, out, ops);
      }
      for (const doc of liveDocs) if (doc && !oldSet.has(doc)) { addId(doc.id); if (!docMode) for (const it of doc.items || []) addId(it?.id); }
    }
    return [...out];
  }
  return Object.freeze({changedIds});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleJournalDiff;
