"use strict";
if (!globalThis.WaffleImportFormats && typeof require === "function") require("../translator-worker/import-formats.js");
if (!globalThis.WaffleOrcadRecords && typeof require === "function") require("./orcad-records.js");
// OrCAD Capture CIS assembly variants: embedded CIS/VariantStore streams in .DSN designs and standalone Variants.lst S-expressions.
// Clean-room interoperability: CIS/VariantStore semantics verified against Seeed-Studio/OSHW-Jetson-Series (47824234, Apache-2.0) design files;
// Variants.lst grammar implemented independently by consulting juulsA/exportJson (04d3c276, MIT) and juulsA/exportStep (f661e200, MIT). See THIRD_PARTY_NOTICES.md.
globalThis.WaffleOrcadCis = (() => {
  const UTF8_STRICT = new TextDecoder("utf-8", {fatal: true}), WINDOWS_1252 = new TextDecoder("windows-1252");
  const FOOTPRINT_KEYS = new Set(["PCB FOOTPRINT", "JEDEC_TYPE", "ALT_SYMBOLS", "FOOTPRINT"]);
  const REF_KEYS = new Set(["PART REFERENCE", "REFERENCE"]);
  const STANDALONE_LST = "Open Variants.lst together with its OrCAD .DSN schematic to import assembly variants.";
  const TOK_LP = Object.freeze({type: "(", value: "("}), TOK_RP = Object.freeze({type: ")", value: ")"}), TOK_EQ = Object.freeze({type: "=", value: "="});
  const variantFiles = new WeakMap(), normalizedBase = new WeakSet();
  const normUp = s => String(s || "").trim().toUpperCase();
  const cleanKey = k => String(k || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const own = s => s.length > 12 ? (" " + s).slice(1) : s;
  const badKey = k => globalThis.WaffleImportFormats.forbiddenKey(k);
  const spend = n => globalThis.WaffleImportFormats?.spend?.(n);

  function warn(ctx, status, object, msg, note = msg) {
    if (note) ctx?.notes?.add?.(note);
    ctx?.fidelity?.add?.("Assembly variant", status, object !== undefined ? {file: ctx?.file || "", object} : {file: ctx?.file || ""}, msg);
  }

  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (ArrayBuffer.isView(input) && "BYTES_PER_ELEMENT" in input && input.BYTES_PER_ELEMENT === 1)
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    return null;
  }

  function decodeText(raw) {
    try { return UTF8_STRICT.decode(raw); }
    catch { /* silent: probe (falls back to Windows-1252 for legacy Variants.lst files) */ return WINDOWS_1252.decode(raw); }
  }

  function isVariantsLst(bytes) {
    const raw = toBytes(bytes);
    if (!raw || !raw.length) return false;
    const len = Math.min(raw.length, 8192);
    for (let i = 0; i < len; i++) {
      const b = raw[i];
      if (b === 0 || (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)) return false;
    }
    const text = decodeText(raw.subarray(0, len)).replace(/^\uFEFF/, "").trimStart();
    return /^\(\s*\(\s*"[^"]+"/.test(text) && (
      /\(\s*base(?=\s|\))/i.test(text) ||
      /\(\s*(?:"[^"]+"|[^\s()"=]+)\s+(?:"[^"]+"|[^\s()"=]+)\s*=/.test(text) ||
      /^\(\s*\(\s*"[^"]+"\s*\)/.test(text)
    );
  }

  function buildBaseProps(item, def) {
    const out = new Map();
    const put = (k, v) => {
      if (v == null || typeof v === "object") return;
      const ku = normUp(k);
      if (ku) out.set(ku, String(v).trim());
    };
    if (def?.parameters && typeof def.parameters === "object")
      for (const [k, v] of Object.entries(def.parameters)) put(k, v);
    if (item?.parameters && typeof item.parameters === "object")
      for (const [k, v] of Object.entries(item.parameters)) put(k, v);
    const val = item?.value ?? def?.value;
    if (val != null) put("VALUE", val);
    const fp = item?.footprintName ?? def?.footprintName;
    if (fp != null && String(fp).trim()) put("PCB FOOTPRINT", fp);
    normalizedBase.add(out);
    return out;
  }

  function normalizeBaseProps(raw) {
    if (!raw) return null;
    if (raw instanceof Map && normalizedBase.has(raw)) return raw;
    const entries = raw instanceof Map ? raw : typeof raw === "object" ? Object.entries(raw) : null;
    if (!entries) return null;
    const out = new Map();
    for (const [k, v] of entries) {
      const ku = normUp(k);
      if (ku) out.set(ku, String(v ?? "").trim());
    }
    normalizedBase.add(out);
    return out;
  }

  const lookupBaseProp = (baseProps, keyUp) => baseProps ? baseProps.get(keyUp) : undefined;

  function collectRefsAndDnp(docs, defs) {
    const defMap = defs instanceof Map ? defs : new Map((defs || []).map(d => [d.id, d]));
    const allRefs = new Set(), baseDnpRefs = new Set();
    const isDnp = globalThis.Waffle?.partParameters?.isDnp;
    const addRef = (r, dnp) => {
      const s = String(r || "").trim();
      if (!s) return;
      allRefs.add(s);
      if (dnp) baseDnpRefs.add(s.toUpperCase());
    };
    for (const d of docs || []) for (const i of d?.items || []) if (i.kind === "part") {
      const dnp = !!isDnp?.(i, defMap.get(i.def));
      let hadInst = false;
      if (i.instanceRefs) {
        for (const k in i.instanceRefs) if (Object.hasOwn(i.instanceRefs, k)) { hadInst = true; addRef(i.instanceRefs[k], dnp); }
      }
      if (!hadInst && i.ref) addRef(i.ref, dnp);
    }
    return {allRefs, baseDnpRefs};
  }

  function indexRefs(allRefs, baseDnpRefs) {
    const refByUp = new Map(), baseDnpUp = new Set();
    for (const r of allRefs || []) {
      const s = String(r || "").trim(), u = s.toUpperCase();
      if (u && !refByUp.has(u)) refByUp.set(u, s);
    }
    for (const r of baseDnpRefs || []) {
      const u = normUp(r);
      if (u) baseDnpUp.add(u);
    }
    return {refByUp, baseDnpUp};
  }

  function takeVariant(seenUp, rawName, ctx) {
    const vName = String(rawName || "").trim(), key = vName.toUpperCase();
    if (!key) return null;
    if (seenUp.has(key)) {
      warn(ctx, "dropped", vName, "Duplicate variant \"" + vName + "\"" + (ctx?.file ? " in " + ctx.file : "") + " was skipped.");
      return null;
    }
    seenUp.add(key);
    return vName;
  }

  function dedupeVariants(list, seenUp, ctx = {}) {
    const out = [];
    for (const v of list || []) if (takeVariant(seenUp, v?.name, ctx)) out.push(v);
    return out;
  }

  function extractAltProps(props, {ref, variant, baseProps = null, ignoreUndefined = false, ctx = null, skipFootprintWarn = false} = {}) {
    let alternatePart, warnedFootprint = !!skipFootprintWarn;
    const params = [], seenParamUp = new Set();
    for (const [rawKey, rawVal] of props || []) {
      const k = cleanKey(rawKey);
      if (!k) continue;
      const ku = k.toUpperCase();
      if (REF_KEYS.has(ku)) continue;
      const val = String(rawVal ?? "");
      if (ignoreUndefined && val.trim().toUpperCase() === "UNDEFINED") continue;
      if (badKey(k)) {
        warn(ctx, "approximated", variant, "Parameter " + k + " on " + ref + " in variant " + variant + " cannot be kept.");
        continue;
      }
      if (baseProps) {
        const baseVal = lookupBaseProp(baseProps, ku) ?? (FOOTPRINT_KEYS.has(ku) ? lookupBaseProp(baseProps, "PCB FOOTPRINT") : undefined);
        if (baseVal !== undefined && val.trim() === baseVal) continue;
      }
      if (ku === "VALUE") {
        if (val.trim()) alternatePart = val;
        continue;
      }
      if (FOOTPRINT_KEYS.has(ku)) {
        if (val.trim() && !warnedFootprint) {
          warnedFootprint = true;
          warn(ctx, "approximated", variant, "Footprint change on " + ref + " is not applied because Waffle variants keep the board's copper.");
        }
        continue;
      }
      if (seenParamUp.has(ku)) continue;
      seenParamUp.add(ku);
      params.push({designator: ref, name: k, value: val});
    }
    return {alternatePart, params, warnedFootprint};
  }

  function sameAlt(a, b) {
    if (a.alternatePart !== b.alternatePart) return false;
    const al = a.params?.length || 0, bl = b.params?.length || 0;
    if (al !== bl) return false;
    if (!al) return true;
    const m = new Map(a.params.map(p => [p.name.toUpperCase(), p.value]));
    for (const p of b.params) {
      const k = p.name.toUpperCase();
      if (!m.has(k) || m.get(k) !== p.value) return false;
    }
    return true;
  }

  function mergeUpdates(updates) {
    const byOcc = new Map();
    for (const u of updates || []) {
      if (!u?.props?.size) continue;
      let props = byOcc.get(u.occId);
      if (!props) byOcc.set(u.occId, props = new Map());
      for (const [k, v] of u.props) {
        const cleanK = cleanKey(k);
        if (!cleanK) continue;
        const ku = cleanK.toUpperCase(), prev = props.get(ku);
        props.set(ku, [prev ? prev[0] : cleanK, v]);
      }
    }
    return byOcc;
  }

  function mergeSectionAlts(altStates, ref, bomName, ctx) {
    if (altStates.length === 1) return {alternatePart: altStates[0].alternatePart, params: altStates[0].params};
    let alternatePart, valConflict = false;
    const paramVals = new Map(), paramConflict = new Set();
    for (const st of altStates) {
      if (st.alternatePart !== undefined) {
        if (alternatePart === undefined) alternatePart = st.alternatePart;
        else if (alternatePart !== st.alternatePart) valConflict = true;
      }
      for (const p of st.params) {
        const ku = p.name.toUpperCase(), prev = paramVals.get(ku);
        if (!prev) paramVals.set(ku, p);
        else if (prev.value !== p.value) paramConflict.add(ku);
      }
    }
    if (valConflict || paramConflict.size) {
      const msg = "Multi-section component " + ref + " has conflicting alternate properties across sections; conflicting fields were omitted.";
      warn(ctx, "approximated", bomName, msg, "Assembly variant \"" + bomName + "\": " + msg);
    }
    const params = [];
    for (const [ku, p] of paramVals) if (!paramConflict.has(ku)) params.push(p);
    return {alternatePart: valConflict ? undefined : alternatePart, params};
  }

  function indexOccs(occIdToRef, refByUp) {
    const occIndex = new Map(), occsByRef = new Map(), partIdCount = new Map();
    if (typeof occIdToRef?.entries === "function") {
      for (const [occId, raw] of occIdToRef.entries()) {
        const entry = typeof raw === "string" ? {ref: raw, partId: undefined, baseProps: null} : raw;
        const rawRef = String(entry?.ref || "").trim();
        if (!rawRef) continue;
        const refUp = rawRef.toUpperCase(), ref = refByUp.get(refUp) || rawRef;
        const rec = {occId, ref, refUp, partId: entry.partId, item: entry.item, def: entry.def, baseProps: entry.baseProps};
        occIndex.set(occId, rec);
        let list = occsByRef.get(refUp);
        if (!list) occsByRef.set(refUp, list = []);
        list.push(rec);
        if (entry.partId !== undefined && entry.partId !== null)
          partIdCount.set(entry.partId, (partIdCount.get(entry.partId) || 0) + 1);
      }
    }
    return {occIndex, occsByRef, partIdCount};
  }

  function resolvePresentAlt(entry, gUp, bomName, updatesByOcc, pageInfos, partIdCount, ctx) {
    const upd = updatesByOcc.get(entry.occId) || null;
    const findInfo = () => {
      if (entry.partId === undefined || partIdCount.get(entry.partId) !== 1) return null;
      return pageInfos?.get?.(entry.partId)?.find(p => {
        if (normUp(p.group) !== gUp || !p.props?.size) return false;
        const st = String(p.state ?? "").trim();
        return st !== "1" && st !== "0" && !/^dnp$/i.test(st);
      }) || null;
    };
    let info = null;
    if (!upd) {
      info = findInfo();
      if (!info) return null;
    }
    const baseProps = entry.baseProps !== undefined
      ? (entry.baseProps = normalizeBaseProps(entry.baseProps))
      : (entry.baseProps = entry.item ? buildBaseProps(entry.item, entry.def) : null);
    let res = upd
      ? extractAltProps(upd.values(), {ref: entry.ref, variant: bomName, baseProps, ignoreUndefined: true, ctx})
      : {alternatePart: undefined, params: [], warnedFootprint: false};
    if (res.alternatePart === undefined && !res.params.length) {
      if (upd) info = findInfo();
      if (info) {
        res = extractAltProps(info.props, {
          ref: entry.ref, variant: bomName, baseProps, ignoreUndefined: true,
          ctx, skipFootprintWarn: res.warnedFootprint
        });
      }
    }
    return res.alternatePart !== undefined || res.params.length ? res : null;
  }

  function foldRefStates(touchedRefs, occsByRef, occState, baseDnpUp, bomName, ctx) {
    const variations = [], paramVariations = [];
    for (const refUp of touchedRefs) {
      const allOccs = occsByRef.get(refUp) || [];
      if (!allOccs.length) continue;
      const ref = allOccs[0].ref;
      let dnpCount = 0, fittedExplicit = false;
      const altStates = [];
      for (const o of allOccs) {
        const st = occState.get(o.occId);
        if (!st) continue;
        if (st.state === "dnp") dnpCount++;
        else if (st.state === "alt") altStates.push(st);
        else if (st.state === "fitted") fittedExplicit = true;
      }
      if (dnpCount === allOccs.length) {
        variations.push({designator: ref, kind: 1});
        continue;
      }
      if (dnpCount > 0) {
        const msg = "Partial-section DNP on " + ref + " cannot mark only some gates not fitted; the part stays fitted.";
        warn(ctx, "approximated", bomName, msg, "Assembly variant \"" + bomName + "\": " + msg);
      }
      if (altStates.length) {
        const {alternatePart, params} = mergeSectionAlts(altStates, ref, bomName, ctx);
        if (alternatePart !== undefined || params.length) {
          variations.push({designator: ref, kind: 2, ...(alternatePart !== undefined ? {alternatePart} : {})});
          for (const p of params) paramVariations.push(p);
          continue;
        }
      }
      if ((fittedExplicit || dnpCount > 0) && baseDnpUp.has(refUp)) variations.push({designator: ref, kind: 0});
    }
    return {variations, paramVariations};
  }

  function applyBomGroups(bom, bomName, groupByUp, mergedUpdates, cis, occIndex, partIdCount, ctx) {
    const occState = new Map(), touchedRefs = new Set(), staleOccs = new Set();
    const bomNote = msg => "Assembly variant \"" + bomName + "\": " + msg;
    const assignOcc = (entry, next) => {
      const prev = occState.get(entry.occId);
      if (prev && (prev.state !== next.state || (prev.state === "alt" && !sameAlt(prev, next)))) {
        const msg = "Component " + entry.ref + " has conflicting variant assignments in groups " + prev.group + " and " + next.group + "; using " + next.group + ".";
        warn(ctx, "approximated", bomName, msg, bomNote(msg));
      }
      occState.set(entry.occId, next);
      touchedRefs.add(entry.refUp);
    };
    for (const rawGroup of bom.groups || []) {
      spend(1);
      const gName = String(rawGroup || "").trim(), gUp = gName.toUpperCase();
      if (!gUp || gUp === "COMMON") continue;
      const group = groupByUp.get(gUp);
      if (!group) {
        const msg = "Its CIS group " + gName + " is missing from the design.";
        warn(ctx, "approximated", bomName, msg, bomNote(msg));
        continue;
      }
      if (group.subgroups?.length > 0)
        warn(ctx, "approximated", bomName, "CIS subgroups in group " + group.name + " are not decoded: " + group.subgroups.join(", ") + ".");
      for (const item of group.notPresent || []) {
        spend(1);
        const entry = occIndex.get(item.occId);
        if (!entry) { staleOccs.add(item.occId); continue; }
        assignOcc(entry, {state: "dnp", group: group.name});
      }
      if (!group.present?.length) continue;
      let updatesByOcc = mergedUpdates.get(group);
      if (!updatesByOcc) mergedUpdates.set(group, updatesByOcc = mergeUpdates(group.updates));
      for (const item of group.present) {
        spend(1);
        const entry = occIndex.get(item.occId);
        if (!entry) { staleOccs.add(item.occId); continue; }
        const alt = resolvePresentAlt(entry, gUp, bomName, updatesByOcc, cis.pageInfos, partIdCount, ctx);
        assignOcc(entry, alt ? {state: "alt", group: group.name, alternatePart: alt.alternatePart, params: alt.params} : {state: "fitted", group: group.name});
      }
    }
    if (staleOccs.size > 0) {
      ctx.notes?.add?.("Assembly variant \"" + bomName + "\" references " + staleOccs.size + " occurrence" +
        (staleOccs.size === 1 ? "" : "s") + " not found in the schematic.");
    }
    return {occState, touchedRefs};
  }

  function fromDesign(design, occIdToRef, allRefs, {fidelity = null, file = "", notes = null, baseDnpRefs = null} = {}) {
    const cis = design?.cis?.();
    if (!cis) return [];
    const ctx = {file, fidelity, notes}, groupByUp = new Map();
    for (const g of cis.groups?.values?.() || []) {
      const u = normUp(g.name);
      if (u && !groupByUp.has(u)) groupByUp.set(u, g);
    }
    const liveBoms = (cis.boms || []).filter(b => b?.name && String(b.name).trim());
    if (!liveBoms.length) {
      const nonEmpty = [...groupByUp.values()].filter(g => {
        const hasDnpOrSub = !!(g.notPresent?.length || g.subgroups?.length);
        return normUp(g.name) === "COMMON" ? hasDnpOrSub : hasDnpOrSub || !!g.present?.length;
      });
      if (nonEmpty.length) {
        notes?.add?.("CIS variant groups without a BOM variant were not imported: " + nonEmpty.map(g => g.name).join(", "));
        for (const g of nonEmpty)
          warn(ctx, "dropped", g.name, "This CIS group is not referenced by any BOM variant in the design.", null);
      }
      return [];
    }
    const {refByUp, baseDnpUp} = indexRefs(allRefs, baseDnpRefs);
    const {occIndex, occsByRef, partIdCount} = indexOccs(occIdToRef, refByUp);
    const variants = [], seenBoms = new Set(), mergedUpdates = new Map();
    for (const bom of liveBoms) {
      spend(1);
      const bomName = takeVariant(seenBoms, bom.name, ctx);
      if (!bomName) continue;
      const {occState, touchedRefs} = applyBomGroups(bom, bomName, groupByUp, mergedUpdates, cis, occIndex, partIdCount, ctx);
      const {variations, paramVariations} = foldRefStates(touchedRefs, occsByRef, occState, baseDnpUp, bomName, ctx);
      variants.push({name: bomName, commentAsValue: false, variations, paramVariations});
    }
    return variants;
  }

  function malformed(why) {
    return Error("This Variants.lst file is malformed: " + why + ".");
  }

  function createLstScanner(text) {
    const len = text.length;
    let i = 0, nextTok = null;
    function scan() {
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 32 || c === 9 || c === 13 || c === 10 || c === 12) { i++; continue; }
        spend(1);
        if (c === 40) { i++; return TOK_LP; }
        if (c === 41) { i++; return TOK_RP; }
        if (c === 61) { i++; return TOK_EQ; }
        if (c === 34) {
          const start = ++i;
          while (i < len) {
            const q = text.charCodeAt(i);
            if (q === 34) { const val = own(text.slice(start, i)); i++; return {type: "str", value: val}; }
            if (q === 92 || q === 13 || q === 10) break;
            i++;
          }
          if (i >= len) throw malformed("unterminated quoted string");
          let buf = text.slice(start, i), closed = false;
          while (i < len) {
            const seg = i;
            while (i < len) {
              const q = text.charCodeAt(i);
              if (q === 34 || q === 92 || q === 13 || q === 10) break;
              i++;
            }
            if (i > seg) buf += text.slice(seg, i);
            if (i >= len) break;
            const q = text.charCodeAt(i);
            if (q === 34) { i++; closed = true; break; }
            if (q === 92) {
              const nx = i + 1 < len ? text.charCodeAt(i + 1) : 0;
              if (nx === 34 || nx === 92) { buf += text[i + 1]; i += 2; }
              else { buf += "\\"; i++; }
              continue;
            }
            while (i < len) {
              const w = text.charCodeAt(i);
              if (w === 32 || w === 9 || w === 13 || w === 10) i++; else break;
            }
            if (buf.length && !/\s$/.test(buf) && i < len && text.charCodeAt(i) !== 34) buf += " ";
          }
          if (!closed) throw malformed("unterminated quoted string");
          return {type: "str", value: own(buf)};
        }
        const start = i;
        while (i < len) {
          const a = text.charCodeAt(i);
          if (a === 32 || a === 9 || a === 13 || a === 10 || a === 12 || a === 40 || a === 41 || a === 61 || a === 34) break;
          i++;
        }
        return {type: "atom", value: own(text.slice(start, i))};
      }
      return null;
    }
    const peek = () => (nextTok ??= scan());
    const next = () => { const t = nextTok ?? scan(); nextTok = null; return t; };
    const expect = type => {
      const t = next();
      if (!t || t.type !== type) throw malformed("expected '" + type + "'");
      return t;
    };
    return {peek, next, expect};
  }

  function parseVariantsLst(name, bytes, {fidelity = null, notes = null} = {}) {
    let text;
    if (typeof bytes === "string") text = bytes.replace(/^\uFEFF/, "");
    else {
      const raw = toBytes(bytes);
      if (!raw) throw malformed("expected file bytes");
      text = decodeText(raw).replace(/^\uFEFF/, "");
    }
    const ctx = {file: name || "Variants.lst", fidelity, notes}, sc = createLstScanner(text);
    if (sc.peek()?.type !== "(") throw malformed("expected opening '('");
    sc.next();
    const variants = [], seenVariants = new Set();
    while (sc.peek() && sc.peek().type !== ")") {
      if (sc.peek().type !== "(") throw malformed("expected a variant entry");
      sc.next();
      const nameTok = sc.next();
      if (!nameTok || (nameTok.type !== "str" && nameTok.type !== "atom")) throw malformed("variant is missing a name");
      const vName = nameTok.value.trim();
      if (!vName) throw malformed("variant has an empty name");
      const base = new Set(), baseSeen = new Set(), alternates = new Map(), altByUp = new Map();
      while (sc.peek() && sc.peek().type !== ")") {
        if (sc.peek().type !== "(") throw malformed("expected a clause list inside variant " + vName);
        sc.next();
        const headTok = sc.next();
        if (!headTok || (headTok.type !== "atom" && headTok.type !== "str")) throw malformed("empty clause inside variant " + vName);
        const head = headTok.value.trim();
        if (!head) throw malformed("empty clause head inside variant " + vName);
        if (headTok.type === "atom" && head.toLowerCase() === "base") {
          while (sc.peek() && sc.peek().type !== ")") {
            const rTok = sc.next();
            if (rTok.type !== "atom" && rTok.type !== "str") throw malformed("unexpected token in (base ...) of variant " + vName);
            const ref = rTok.value.trim(), u = ref.toUpperCase();
            if (u && !baseSeen.has(u)) { baseSeen.add(u); base.add(ref); }
          }
        } else {
          const refUp = head.toUpperCase();
          let slot = altByUp.get(refUp);
          if (!slot) {
            const props = new Map();
            alternates.set(head, props);
            altByUp.set(refUp, slot = {props, keys: new Map()});
          }
          while (sc.peek() && sc.peek().type !== ")") {
            const kTok = sc.next();
            if (kTok.type !== "atom" && kTok.type !== "str") throw malformed("expected property name in " + head);
            const eq = sc.next();
            if (!eq || eq.type !== "=") throw malformed("expected '=' after " + kTok.value + " in " + head);
            const vTok = sc.next();
            if (!vTok || (vTok.type !== "str" && vTok.type !== "atom")) throw malformed("expected value for " + kTok.value + " in " + head);
            const pk = kTok.value.trim();
            if (!pk) continue;
            const pku = pk.toUpperCase(), canonKey = slot.keys.get(pku) || pk;
            slot.keys.set(pku, canonKey);
            slot.props.set(canonKey, vTok.value);
          }
        }
        sc.expect(")");
      }
      sc.expect(")");
      if (takeVariant(seenVariants, vName, ctx)) variants.push({name: vName, base, alternates});
    }
    if (sc.peek()?.type !== ")") throw malformed("unbalanced parentheses");
    sc.next();
    if (sc.peek()) throw malformed("unexpected trailing content after closing ')'");
    return {file: name, variants};
  }

  function resolveVariantsLst(parsed, allRefs, {fidelity = null, notes = null, baseDnpRefs = null} = {}) {
    const ctx = {file: parsed?.file || "Variants.lst", fidelity, notes};
    const {refByUp, baseDnpUp} = indexRefs(allRefs, baseDnpRefs);
    const variants = [];
    for (const v of parsed?.variants || []) {
      spend(1);
      const seenUp = new Set();
      const altVariations = [], fittedBaseDnp = [], unmatchedBase = [], paramVariations = [];
      for (const [rawRef, props] of v.alternates || []) {
        spend(1);
        const u = rawRef.toUpperCase(), ref = refByUp.get(u) || rawRef;
        seenUp.add(u);
        const {alternatePart, params} = extractAltProps(props, {ref, variant: v.name, baseProps: null, ctx});
        if (alternatePart !== undefined || params.length) {
          altVariations.push({designator: ref, kind: 2, ...(alternatePart !== undefined ? {alternatePart} : {})});
          for (const p of params) paramVariations.push(p);
        } else {
          altVariations.push({designator: ref, kind: 0});
        }
      }
      for (const rawRef of v.base || []) {
        spend(1);
        const u = rawRef.toUpperCase();
        if (seenUp.has(u)) continue;
        seenUp.add(u);
        if (refByUp.has(u)) {
          if (baseDnpUp.has(u)) fittedBaseDnp.push({designator: refByUp.get(u), kind: 0});
        } else {
          unmatchedBase.push({designator: rawRef, kind: 0});
        }
      }
      const variations = [];
      for (const [u, ref] of refByUp) if (!seenUp.has(u)) variations.push({designator: ref, kind: 1});
      for (const entry of fittedBaseDnp) variations.push(entry);
      for (const entry of altVariations) variations.push(entry);
      for (const entry of unmatchedBase) variations.push(entry);
      variants.push({name: v.name, commentAsValue: false, variations, paramVariations});
    }
    return variants;
  }

  function indexDesignOccs(tops, topFolders, places, docParts) {
    let anyCis = false;
    tops.forEach((cx, k) => {
      if (cx.design?.hasCis === false) { cx.defsById = null; cx.occIdToRef = null; return; }
      anyCis = true;
      const defsById = new Map();
      for (const d of cx.defs || []) defsById.set(d.id, d);
      for (const f of topFolders[k]) for (const d of f.defs || []) defsById.set(d.id, d);
      cx.defsById = defsById; cx.occIdToRef = new Map();
    });
    if (!anyCis) return;
    for (const {cx, i, here} of places) if (cx.occIdToRef) for (const q of docParts.get(i.doc) || []) if (!q.block) {
      const o = here.get(q.id);
      if (o?.id != null) cx.occIdToRef.set(o.id, {ref: q.item.instanceRefs?.[i.id] || q.item.ref, partId: o.of, item: q.item, def: cx.defsById.get(q.item.def)});
    }
  }

  function readDesignVariants(cx, documents, {file = cx.name, notes = null, fidelity = null} = {}) {
    if (cx.design?.hasCis === false) return [];
    const {allRefs, baseDnpRefs} = collectRefsAndDnp(documents, cx.defsById);
    return fromDesign(cx.design, cx.occIdToRef, allRefs, {fidelity, file, notes, baseDnpRefs});
  }

  function readVariantsLst(name, raw, files, sink) {
    if (!isVariantsLst(raw)) throw Error("This is not an OrCAD Capture variant list (.lst).");
    const notes = globalThis.WaffleImportFormats.notebook();
    const parsed = parseVariantsLst(name, raw, {fidelity: sink, notes});
    const alone = !files.some(f => /\.dsn$/i.test(f.name));
    if (alone) warn({file: name, fidelity: sink, notes}, "dropped", undefined, STANDALONE_LST);
    const result = {documents: [], library: [], notes: notes.list()};
    if (!alone) variantFiles.set(result, {parsed, name, sink});
    return result;
  }

  function linkVariants({tops, known, resultOf, results = [], lsts = null, recompute, reach, drainLost, standaloneMsg = STANDALONE_LST}) {
    const F = globalThis.WaffleImportFormats, seen = new Set();
    const lstEntries = lsts || results.map(r => [r, variantFiles.get(r)]).filter(([, v]) => v);
    try {
      if (recompute) {
        for (const cx of tops) {
          const tr = resultOf.get(cx.design);
          delete tr.variants;
          if (cx.design?.hasCis === false) continue;
          const vNotes = F.notebook(), docs = [...reach(cx.design.root)].flatMap(f => f.docs || []);
          const vs = dedupeVariants(readDesignVariants(cx, docs, {file: cx.name, notes: vNotes, fidelity: cx.sink}), seen, {file: cx.name, fidelity: cx.sink, notes: vNotes});
          drainLost(cx.lost, cx.name, vNotes, cx.sink);
          if (vs.length) tr.variants = vs;
          for (const n of vNotes.list()) tr.notes.push(n);
        }
      } else {
        for (const cx of tops) {
          const tr = resultOf.get(cx.design);
          if (!tr?.variants?.length) continue;
          const vNotes = F.notebook(), vs = dedupeVariants(tr.variants, seen, {file: cx.name, fidelity: cx.sink, notes: vNotes});
          if (vs.length) tr.variants = vs; else delete tr.variants;
          for (const n of vNotes.list()) tr.notes.push(n);
        }
      }
      if (!lstEntries.length) return;
      if (!known.length) {
        for (const [r, {name, sink}] of lstEntries) { r.notes.push(standaloneMsg); sink?.add("Assembly variant", "dropped", {file: name}, standaloneMsg); }
        return;
      }
      const allDocs = known.flatMap(d => resultOf.get(d.design)?.documents || []);
      const allDefs = new Map(known.flatMap(d => (d.defs || []).map(def => [def.id, def])));
      const {allRefs, baseDnpRefs} = collectRefsAndDnp(allDocs, allDefs);
      for (const [r, {parsed, name, sink}] of lstEntries) {
        const vNotes = F.notebook(), vs = dedupeVariants(resolveVariantsLst(parsed, allRefs, {fidelity: sink, notes: vNotes, baseDnpRefs}), seen, {file: name, fidelity: sink, notes: vNotes});
        if (vs.length) r.variants = vs;
        for (const n of vNotes.list()) r.notes.push(n);
      }
    } finally {
      for (const r of results) if (r) variantFiles.delete(r);
    }
  }

  return {isVariantsLst, fromDesign, parseVariantsLst, resolveVariantsLst, buildBaseProps, collectRefsAndDnp, dedupeVariants, indexDesignOccs, readDesignVariants, readVariantsLst, linkVariants};
})();
