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
  const badKey = k => k === "__proto__" || k === "constructor" || k === "prototype";
  const spend = n => globalThis.WaffleImportFormats?.spend?.(n);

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
      const ku = String(k || "").trim().toUpperCase();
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
    return out;
  }

  function collectRefsAndDnp(docs, defs) {
    const defMap = defs instanceof Map ? defs : new Map((defs || []).map(d => [d.id, d]));
    const allRefs = new Set(), baseDnpRefs = new Set();
    const isDnp = globalThis.Waffle?.partParameters?.isDnp;
    for (const d of docs || []) for (const i of d?.items || []) if (i.kind === "part") {
      const dnp = !!isDnp?.(i, defMap.get(i.def));
      if (i.instanceRefs && Object.keys(i.instanceRefs).length) {
        for (const r of Object.values(i.instanceRefs)) {
          const s = String(r || "").trim();
          if (!s) continue;
          allRefs.add(s);
          if (dnp) baseDnpRefs.add(s.toUpperCase());
        }
      } else if (i.ref) {
        const s = String(i.ref).trim();
        if (s) {
          allRefs.add(s);
          if (dnp) baseDnpRefs.add(s.toUpperCase());
        }
      }
    }
    return {allRefs, baseDnpRefs};
  }

  function dedupeVariants(list, seenUp, {file = "", fidelity = null, notes = null} = {}) {
    const out = [];
    for (const v of list || []) {
      const vName = String(v?.name || "").trim(), key = vName.toUpperCase();
      if (!key) continue;
      if (seenUp.has(key)) {
        const msg = "Duplicate variant \"" + vName + "\"" + (file ? " in " + file : "") + " was skipped.";
        notes?.add?.(msg);
        fidelity?.add?.("Assembly variant", "dropped", {file, object: vName}, msg);
        continue;
      }
      seenUp.add(key);
      out.push(v);
    }
    return out;
  }

  function lookupBaseProp(baseProps, keyUp) {
    if (!baseProps) return undefined;
    if (baseProps instanceof Map) {
      if (baseProps.has(keyUp)) return String(baseProps.get(keyUp) ?? "").trim();
      for (const [k, v] of baseProps) if (String(k).toUpperCase() === keyUp) return String(v ?? "").trim();
      return undefined;
    }
    if (typeof baseProps === "object") {
      for (const k of Object.keys(baseProps)) if (k.toUpperCase() === keyUp) return String(baseProps[k] ?? "").trim();
    }
    return undefined;
  }

  function extractAltProps(props, {ref, variant, file = "", baseProps = null, skipRefs = false, ignoreUndefined = false, fidelity = null, notes = null, skipFootprintWarn = false} = {}) {
    let alternatePart, warnedFootprint = !!skipFootprintWarn;
    const params = [], seenParamUp = new Set();
    for (const [rawKey, rawVal] of props || []) {
      const k = String(rawKey || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
      if (!k) continue;
      const ku = k.toUpperCase();
      if (skipRefs && REF_KEYS.has(ku)) continue;
      const val = String(rawVal ?? "");
      if (ignoreUndefined && val.trim().toUpperCase() === "UNDEFINED") continue;
      if (badKey(k)) {
        const msg = "Parameter " + k + " on " + ref + " in variant " + variant + " cannot be kept.";
        notes?.add?.(msg);
        fidelity?.add?.("Assembly variant", "approximated", {file, object: variant}, msg);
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
          const msg = "Footprint change on " + ref + " is not applied because Waffle variants keep the board's copper.";
          fidelity?.add?.("Assembly variant", "approximated", {file, object: variant}, msg);
          notes?.add?.(msg);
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
    if (a.alternatePart !== b.alternatePart || a.params.length !== b.params.length) return false;
    const m = new Map(a.params.map(p => [p.name.toUpperCase(), p.value]));
    for (const p of b.params) if (!m.has(p.name.toUpperCase()) || m.get(p.name.toUpperCase()) !== p.value) return false;
    return true;
  }

  function mergeUpdates(updates) {
    const byOcc = new Map();
    for (const u of updates || []) {
      if (!u?.props?.size) continue;
      let bucket = byOcc.get(u.occId);
      if (!bucket) byOcc.set(u.occId, bucket = {props: new Map(), keyByUp: new Map()});
      for (const [k, v] of u.props) {
        const cleanK = String(k || "").replace(/[\x00-\x1f\x7f]/g, "").trim();
        if (!cleanK) continue;
        const ku = cleanK.toUpperCase(), canon = bucket.keyByUp.get(ku) || cleanK;
        bucket.keyByUp.set(ku, canon);
        bucket.props.set(canon, v);
      }
    }
    return byOcc;
  }

  function mergeSectionAlts(altStates, ref, bomName, file, fidelity, notes) {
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
      fidelity?.add?.("Assembly variant", "approximated", {file, object: bomName}, msg);
      notes?.add?.("Assembly variant \"" + bomName + "\": " + msg);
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
        const rec = {occId, ref, refUp, partId: entry.partId, baseProps: entry.baseProps || null};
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

  function resolvePresentAlt(entry, gUp, bomName, file, updatesByOcc, pageInfos, partIdCount, fidelity, notes) {
    const upd = updatesByOcc.get(entry.occId)?.props || null;
    let res = {alternatePart: undefined, params: [], warnedFootprint: false};
    if (upd) {
      res = extractAltProps(upd, {
        ref: entry.ref, variant: bomName, file, baseProps: entry.baseProps, skipRefs: true, ignoreUndefined: true, fidelity, notes
      });
    }
    if (res.alternatePart === undefined && !res.params.length && entry.partId !== undefined && partIdCount.get(entry.partId) === 1) {
      const infos = pageInfos?.get?.(entry.partId);
      const info = infos?.find(p => {
        if (String(p.group || "").trim().toUpperCase() !== gUp || !p.props?.size) return false;
        const st = String(p.state ?? "").trim();
        return st !== "1" && st !== "0" && !/^dnp$/i.test(st);
      });
      if (info) {
        res = extractAltProps(info.props, {
          ref: entry.ref, variant: bomName, file, baseProps: entry.baseProps, skipRefs: true, ignoreUndefined: true,
          fidelity, notes, skipFootprintWarn: res.warnedFootprint
        });
      }
    }
    return res;
  }

  function foldRefStates(touchedRefs, occsByRef, occState, baseDnpUp, bomName, file, fidelity, notes) {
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
        fidelity?.add?.("Assembly variant", "approximated", {file, object: bomName}, msg);
        notes?.add?.("Assembly variant \"" + bomName + "\": " + msg);
      }
      if (altStates.length) {
        const {alternatePart, params} = mergeSectionAlts(altStates, ref, bomName, file, fidelity, notes);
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

  function fromDesign(design, occIdToRef, allRefs, {fidelity = null, file = "", notes = null, baseDnpRefs = null} = {}) {
    const cis = design?.cis?.();
    if (!cis) return [];
    const groupByUp = new Map();
    for (const g of cis.groups?.values?.() || []) {
      const u = String(g.name || "").trim().toUpperCase();
      if (u && !groupByUp.has(u)) groupByUp.set(u, g);
    }
    const liveBoms = (cis.boms || []).filter(b => b?.name && String(b.name).trim());
    if (!liveBoms.length) {
      const nonEmpty = [...groupByUp.values()].filter(g => {
        const hasDnpOrSub = !!(g.notPresent?.length || g.subgroups?.length);
        return String(g.name || "").trim().toUpperCase() === "COMMON" ? hasDnpOrSub : hasDnpOrSub || !!g.present?.length;
      });
      if (nonEmpty.length) {
        notes?.add?.("CIS variant groups without a BOM variant were not imported: " + nonEmpty.map(g => g.name).join(", "));
        for (const g of nonEmpty)
          fidelity?.add?.("Assembly variant", "dropped", {file, object: g.name}, "This CIS group is not referenced by any BOM variant in the design.");
      }
      return [];
    }
    const refByUp = new Map(), baseDnpUp = new Set();
    for (const r of allRefs || []) {
      const s = String(r || "").trim();
      if (s && !refByUp.has(s.toUpperCase())) refByUp.set(s.toUpperCase(), s);
    }
    for (const r of baseDnpRefs || []) {
      const u = String(r || "").trim().toUpperCase();
      if (u) baseDnpUp.add(u);
    }
    const {occIndex, occsByRef, partIdCount} = indexOccs(occIdToRef, refByUp);
    const variants = [], seenBoms = new Set();

    for (const bom of liveBoms) {
      spend(1);
      const bomName = String(bom.name).trim(), bomKey = bomName.toUpperCase();
      if (seenBoms.has(bomKey)) {
        const msg = "Duplicate BOM variant \"" + bomName + "\" was skipped.";
        notes?.add?.(msg);
        fidelity?.add?.("Assembly variant", "dropped", {file, object: bomName}, msg);
        continue;
      }
      seenBoms.add(bomKey);
      const occState = new Map(), touchedRefs = new Set(), staleOccs = new Set();
      const assignOcc = (entry, next) => {
        const prev = occState.get(entry.occId);
        if (prev && (prev.state !== next.state || (prev.state === "alt" && !sameAlt(prev, next)))) {
          const msg = "Component " + entry.ref + " has conflicting variant assignments in groups " + prev.group + " and " + next.group + "; using " + next.group + ".";
          fidelity?.add?.("Assembly variant", "approximated", {file, object: bomName}, msg);
          notes?.add?.("Assembly variant \"" + bomName + "\": " + msg);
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
          fidelity?.add?.("Assembly variant", "approximated", {file, object: bomName}, msg);
          notes?.add?.("Assembly variant \"" + bomName + "\": " + msg);
          continue;
        }
        if (group.subgroups?.length > 0) {
          const msg = "CIS subgroups in group " + group.name + " are not decoded: " + group.subgroups.join(", ") + ".";
          fidelity?.add?.("Assembly variant", "approximated", {file, object: bomName}, msg);
          notes?.add?.(msg);
        }
        for (const item of group.notPresent || []) {
          spend(1);
          const entry = occIndex.get(item.occId);
          if (!entry) { staleOccs.add(item.occId); continue; }
          assignOcc(entry, {state: "dnp", group: group.name, alternatePart: undefined, params: []});
        }
        const updatesByOcc = mergeUpdates(group.updates);
        for (const item of group.present || []) {
          spend(1);
          const entry = occIndex.get(item.occId);
          if (!entry) { staleOccs.add(item.occId); continue; }
          const {alternatePart, params} = resolvePresentAlt(entry, gUp, bomName, file, updatesByOcc, cis.pageInfos, partIdCount, fidelity, notes);
          assignOcc(entry, alternatePart !== undefined || params.length
            ? {state: "alt", group: group.name, alternatePart, params}
            : {state: "fitted", group: group.name, alternatePart: undefined, params: []});
        }
      }
      if (staleOccs.size > 0) {
        notes?.add?.("Assembly variant \"" + bomName + "\" references " + staleOccs.size + " occurrence" +
          (staleOccs.size === 1 ? "" : "s") + " not found in the schematic.");
      }
      const {variations, paramVariations} = foldRefStates(touchedRefs, occsByRef, occState, baseDnpUp, bomName, file, fidelity, notes);
      variants.push({name: bomName, commentAsValue: false, variations, paramVariations});
    }
    return variants;
  }

  function malformed(why) {
    return Error("This Variants.lst file is malformed: " + why + ".");
  }

  function tokenizeVariantsLst(text) {
    const tokens = [], len = text.length;
    let i = 0;
    while (i < len) {
      const ch = text[i];
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f") { i++; continue; }
      spend(1);
      if (ch === "(" || ch === ")" || ch === "=") { tokens.push({type: ch, value: ch}); i++; continue; }
      if (ch === "\"") {
        i++;
        let buf = "", closed = false;
        while (i < len) {
          const c = text[i];
          if (c === "\"") { i++; closed = true; break; }
          if (c === "\\" && i + 1 < len && (text[i + 1] === "\"" || text[i + 1] === "\\")) {
            buf += text[i + 1]; i += 2; continue;
          }
          if (c === "\r" || c === "\n") {
            while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
            if (buf.length && !/\s$/.test(buf) && i < len && text[i] !== "\"") buf += " ";
            continue;
          }
          buf += c; i++;
        }
        if (!closed) throw malformed("unterminated quoted string");
        tokens.push({type: "str", value: buf});
        continue;
      }
      const start = i;
      while (i < len) {
        const c = text[i];
        if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "(" || c === ")" || c === "=" || c === "\"") break;
        i++;
      }
      tokens.push({type: "atom", value: text.slice(start, i)});
    }
    return tokens;
  }

  function parseVariantsLst(name, bytes, {fidelity = null, notes = null} = {}) {
    let text;
    if (typeof bytes === "string") text = bytes.replace(/^\uFEFF/, "");
    else {
      const raw = toBytes(bytes);
      if (!raw) throw malformed("expected file bytes");
      text = decodeText(raw).replace(/^\uFEFF/, "");
    }
    const tokens = tokenizeVariantsLst(text);
    let pos = 0;
    const peek = () => tokens[pos];
    const next = () => tokens[pos++];
    const expect = type => {
      const tok = next();
      if (!tok || tok.type !== type) throw malformed("expected '" + type + "'");
      return tok;
    };

    if (!tokens.length || peek().type !== "(") throw malformed("expected opening '('");
    next(); // outer '('

    const variants = [], seenVariants = new Set();
    while (pos < tokens.length && peek().type !== ")") {
      spend(1);
      if (peek().type !== "(") throw malformed("expected a variant entry");
      next(); // variant '('
      const nameTok = next();
      if (!nameTok || (nameTok.type !== "str" && nameTok.type !== "atom")) throw malformed("variant is missing a name");
      const vName = nameTok.value.trim();
      if (!vName) throw malformed("variant has an empty name");
      const base = new Set(), baseSeen = new Set(), alternates = new Map(), altKeyByUp = new Map(), altPropKeys = new Map();

      while (pos < tokens.length && peek().type !== ")") {
        spend(1);
        if (peek().type !== "(") throw malformed("expected a clause list inside variant " + vName);
        next(); // clause '('
        const headTok = next();
        if (!headTok || (headTok.type !== "atom" && headTok.type !== "str")) throw malformed("empty clause inside variant " + vName);
        const head = headTok.value.trim();
        if (!head) throw malformed("empty clause head inside variant " + vName);

        if (headTok.type === "atom" && head.toLowerCase() === "base") {
          while (pos < tokens.length && peek().type !== ")") {
            spend(1);
            const rTok = next();
            if (rTok.type !== "atom" && rTok.type !== "str") throw malformed("unexpected token in (base ...) of variant " + vName);
            const ref = rTok.value.trim();
            if (!ref) continue;
            const u = ref.toUpperCase();
            if (!baseSeen.has(u)) { baseSeen.add(u); base.add(ref); }
          }
        } else {
          const refUp = head.toUpperCase();
          let canonRef = altKeyByUp.get(refUp);
          if (!canonRef) {
            canonRef = head;
            altKeyByUp.set(refUp, canonRef);
            alternates.set(canonRef, new Map());
            altPropKeys.set(canonRef, new Map());
          }
          const props = alternates.get(canonRef), propKeyByUp = altPropKeys.get(canonRef);
          while (pos < tokens.length && peek().type !== ")") {
            spend(1);
            const kTok = next();
            if (kTok.type !== "atom" && kTok.type !== "str") throw malformed("expected property name in " + head);
            const eq = next();
            if (!eq || eq.type !== "=") throw malformed("expected '=' after " + kTok.value + " in " + head);
            const vTok = next();
            if (!vTok || (vTok.type !== "str" && vTok.type !== "atom")) throw malformed("expected value for " + kTok.value + " in " + head);
            const pk = kTok.value.trim();
            if (!pk) continue;
            const pku = pk.toUpperCase(), canonKey = propKeyByUp.get(pku) || pk;
            propKeyByUp.set(pku, canonKey);
            props.set(canonKey, vTok.value);
          }
        }
        expect(")"); // close clause
      }
      expect(")"); // close variant

      const vKey = vName.toUpperCase();
      if (seenVariants.has(vKey)) {
        const msg = "Duplicate variant \"" + vName + "\" in " + (name || "Variants.lst") + " was skipped.";
        notes?.add?.(msg);
        fidelity?.add?.("Assembly variant", "dropped", {file: name || "Variants.lst", object: vName}, msg);
      } else {
        seenVariants.add(vKey);
        variants.push({name: vName, base, alternates});
      }
    }
    if (pos >= tokens.length || peek().type !== ")") throw malformed("unbalanced parentheses");
    next(); // outer ')'
    if (pos < tokens.length) throw malformed("unexpected trailing content after closing ')'");
    return {file: name, variants};
  }

  function resolveVariantsLst(parsed, allRefs, {fidelity = null, notes = null, baseDnpRefs = null} = {}) {
    const file = parsed?.file || "Variants.lst";
    const refByUp = new Map(), baseDnpUp = new Set();
    for (const r of allRefs || []) {
      const s = String(r || "").trim();
      if (s && !refByUp.has(s.toUpperCase())) refByUp.set(s.toUpperCase(), s);
    }
    for (const r of baseDnpRefs || []) {
      const u = String(r || "").trim().toUpperCase();
      if (u) baseDnpUp.add(u);
    }
    const variants = [];
    for (const v of parsed?.variants || []) {
      spend(1);
      const fittedUp = new Set(), altUp = new Set();
      const altVariations = [], fittedBaseDnp = [], unmatchedBase = [], paramVariations = [];
      for (const [rawRef, props] of v.alternates || []) {
        spend(1);
        const u = rawRef.toUpperCase(), ref = refByUp.get(u) || rawRef;
        altUp.add(u);
        if (refByUp.has(u)) fittedUp.add(u);
        const {alternatePart, params} = extractAltProps(props, {
          ref, variant: v.name, file, baseProps: null, skipRefs: true, fidelity, notes
        });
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
        if (refByUp.has(u)) {
          const fresh = !fittedUp.has(u);
          fittedUp.add(u);
          if (fresh && baseDnpUp.has(u) && !altUp.has(u)) fittedBaseDnp.push({designator: refByUp.get(u), kind: 0});
        } else if (!altUp.has(u)) {
          unmatchedBase.push({designator: rawRef, kind: 0});
        }
      }
      const variations = [];
      for (const [u, ref] of refByUp) if (!fittedUp.has(u)) variations.push({designator: ref, kind: 1});
      for (const entry of fittedBaseDnp) variations.push(entry);
      for (const entry of altVariations) variations.push(entry);
      for (const entry of unmatchedBase) variations.push(entry);
      variants.push({name: v.name, commentAsValue: false, variations, paramVariations});
    }
    return variants;
  }

  function linkVariants({tops, known, resultOf, lsts, recompute, reach, drainLost, standaloneMsg}) {
    const F = globalThis.WaffleImportFormats, seen = new Set();
    if (recompute) {
      for (const cx of tops) {
        const tr = resultOf.get(cx.design), vNotes = F.notebook(), docs = [...reach(cx.design.root)].flatMap(f => f.docs || []);
        const {allRefs, baseDnpRefs} = collectRefsAndDnp(docs, cx.defsById);
        delete tr.variants;
        const vs = dedupeVariants(fromDesign(cx.design, cx.occIdToRef, allRefs, {fidelity: cx.sink, file: cx.name, notes: vNotes, baseDnpRefs}), seen, {file: cx.name, fidelity: cx.sink, notes: vNotes});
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
    if (!lsts.length) return;
    if (!known.length) {
      for (const [r, {name, sink}] of lsts) { r.notes.push(standaloneMsg); sink?.add("Assembly variant", "dropped", {file: name}, standaloneMsg); }
      return;
    }
    const allDocs = known.flatMap(d => resultOf.get(d.design)?.documents || []);
    const allDefs = new Map(known.flatMap(d => (d.defs || []).map(def => [def.id, def])));
    const {allRefs, baseDnpRefs} = collectRefsAndDnp(allDocs, allDefs);
    for (const [r, {parsed, name, sink}] of lsts) {
      const vNotes = F.notebook(), vs = dedupeVariants(resolveVariantsLst(parsed, allRefs, {fidelity: sink, notes: vNotes, baseDnpRefs}), seen, {file: name, fidelity: sink, notes: vNotes});
      if (vs.length) r.variants = vs;
      for (const n of vNotes.list()) r.notes.push(n);
    }
  }

  return {isVariantsLst, fromDesign, parseVariantsLst, resolveVariantsLst, buildBaseProps, collectRefsAndDnp, dedupeVariants, linkVariants};
})();
