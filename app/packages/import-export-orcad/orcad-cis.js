"use strict";
if (!globalThis.WaffleImportFormats && typeof require === "function") require("../translator-worker/import-formats.js");
if (!globalThis.WaffleOrcadRecords && typeof require === "function") require("./orcad-records.js");
// OrCAD Capture CIS assembly variants: embedded CIS/VariantStore streams in .DSN designs and standalone Variants.lst S-expressions.
// Clean-room interoperability: CIS/VariantStore layout verified against Seeed-Studio/OSHW-Jetson-Series (Apache-2.0) design files;
// Variants.lst S-expression grammar derived from juulsA/exportJson (04d3c276, MIT) and juulsA/exportStep (f661e200, MIT).
globalThis.WaffleOrcadCis = (() => {
  const UTF8 = new TextDecoder("utf-8"), UTF8_STRICT = new TextDecoder("utf-8", {fatal: true}), WINDOWS_1252 = new TextDecoder("windows-1252");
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

  function isVariantsLst(bytes) {
    const raw = toBytes(bytes);
    if (!raw || !raw.length) return false;
    const len = Math.min(raw.length, 4096);
    for (let i = 0; i < len; i++) {
      const b = raw[i];
      if (b === 0 || (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)) return false;
    }
    const text = UTF8.decode(raw.subarray(0, len)).replace(/^\uFEFF/, "").trimStart();
    return /^\(\s*\("/.test(text) && /\(base(?=\s|\))/i.test(text);
  }

  function lookupBaseProp(baseProps, keyUp) {
    if (!baseProps) return undefined;
    if (baseProps instanceof Map) {
      for (const [k, v] of baseProps) if (String(k).toUpperCase() === keyUp) return String(v ?? "").trim();
      return undefined;
    }
    if (typeof baseProps === "object") {
      for (const k of Object.keys(baseProps)) if (k.toUpperCase() === keyUp) return String(baseProps[k] ?? "").trim();
    }
    return undefined;
  }

  function extractAltProps(props, {ref, variantName, file, baseProps, skipRefs, fidelity, notes}) {
    let alternatePart;
    const params = [];
    for (const [rawKey, rawVal] of props) {
      const k = String(rawKey || "").trim();
      if (!k) continue;
      const ku = k.toUpperCase();
      if (skipRefs && REF_KEYS.has(ku)) continue;
      const val = String(rawVal ?? "");
      if (baseProps) {
        const baseVal = lookupBaseProp(baseProps, ku);
        if (baseVal !== undefined && val.trim() === baseVal) continue;
      }
      if (ku === "VALUE") {
        alternatePart = val;
        continue;
      }
      if (FOOTPRINT_KEYS.has(ku)) {
        if (!baseProps || val.trim()) {
          const msg = "Footprint change on " + ref + " is not applied because Waffle variants keep the board's copper.";
          fidelity?.add?.("Assembly variant", "approximated", {file, object: variantName}, msg);
          notes?.add?.(msg);
        }
        continue;
      }
      if (badKey(k)) {
        notes?.add?.("Parameter " + k + " on " + ref + " in variant " + variantName + " cannot be kept.");
        continue;
      }
      params.push({designator: ref, name: k, value: val});
    }
    return {alternatePart, params};
  }

  function fromDesign(design, occIdToRef, allRefs, {fidelity = null, file = "", notes = null} = {}) {
    const cis = design?.cis?.();
    if (!cis) return [];
    const groupByUp = new Map();
    for (const g of cis.groups?.values?.() || []) {
      const u = String(g.name || "").trim().toUpperCase();
      if (u && !groupByUp.has(u)) groupByUp.set(u, g);
    }
    const boms = cis.boms || [];
    if (!boms.length) {
      const nonEmpty = [...groupByUp.values()].filter(g => g.notPresent?.length || g.present?.length || g.subgroups?.length);
      if (nonEmpty.length) {
        notes?.add?.("CIS variant groups without a BOM variant were not imported: " + nonEmpty.map(g => g.name).join(", "));
        for (const g of nonEmpty)
          fidelity?.add?.("Assembly variant", "dropped", {file, object: g.name}, "This CIS group is not referenced by any BOM variant in the design.");
      }
      return [];
    }
    const refByUp = new Map();
    for (const r of allRefs || []) {
      const s = String(r || "").trim();
      if (!s) continue;
      const u = s.toUpperCase();
      if (!refByUp.has(u)) refByUp.set(u, s);
    }
    const resolveOcc = occId => {
      const raw = occIdToRef?.get?.(occId);
      if (!raw) return null;
      const entry = typeof raw === "string" ? {ref: raw, partId: undefined, baseProps: null} : raw;
      const rawRef = String(entry?.ref || "").trim();
      if (!rawRef) return null;
      const ref = refByUp.get(rawRef.toUpperCase()) || rawRef;
      return {ref, partId: entry.partId, baseProps: entry.baseProps || null};
    };

    const variants = [], seenBoms = new Set();
    for (const bom of boms) {
      spend(1);
      const bomName = String(bom?.name || "").trim();
      const bomKey = bomName.toUpperCase();
      if (!bomKey || seenBoms.has(bomKey)) continue;
      seenBoms.add(bomKey);
      const variations = [], paramVariations = [], recorded = new Set(), staleOccs = new Set();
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
          const entry = resolveOcc(item.occId);
          if (!entry) { staleOccs.add(item.occId); continue; }
          const refUp = entry.ref.toUpperCase();
          if (recorded.has(refUp)) continue;
          recorded.add(refUp);
          variations.push({designator: entry.ref, kind: 1});
        }
        const updatesByOcc = new Map();
        for (const u of group.updates || []) if (u.props?.size) updatesByOcc.set(u.occId, u.props);
        for (const item of group.present || []) {
          spend(1);
          const entry = resolveOcc(item.occId);
          if (!entry) { staleOccs.add(item.occId); continue; }
          const refUp = entry.ref.toUpperCase();
          if (recorded.has(refUp)) continue;
          const infos = entry.partId !== undefined ? cis.pageInfos?.get?.(entry.partId) : null;
          const info = infos?.find(p => String(p.group || "").toUpperCase() === gUp && p.state !== "1" && p.props?.size > 0);
          const altProps = info?.props || updatesByOcc.get(item.occId) || null;
          if (!altProps) continue;
          const {alternatePart, params} = extractAltProps(altProps, {
            ref: entry.ref, variantName: bomName, file, baseProps: entry.baseProps, skipRefs: true, fidelity, notes
          });
          if (alternatePart !== undefined || params.length) {
            recorded.add(refUp);
            variations.push({designator: entry.ref, kind: 2, ...(alternatePart !== undefined ? {alternatePart} : {})});
            for (const p of params) paramVariations.push(p);
          }
        }
      }
      if (staleOccs.size > 0) {
        notes?.add?.("Assembly variant \"" + bomName + "\" references " + staleOccs.size + " occurrence" +
          (staleOccs.size === 1 ? "" : "s") + " not found in the schematic.");
      }
      variants.push({name: bomName, variations, paramVariations});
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
            if (c === "\r" && text[i + 1] === "\n") i += 2; else i++;
            while (i < len && (text[i] === " " || text[i] === "\t")) i++;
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
      try { text = UTF8_STRICT.decode(raw); }
      catch { /* silent: probe (falls back to Windows-1252 for legacy Variants.lst files) */ text = WINDOWS_1252.decode(raw); }
      text = text.replace(/^\uFEFF/, "");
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
      const base = new Set(), baseSeen = new Set(), alternates = new Map(), altKeyByUp = new Map();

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
          if (!canonRef) { canonRef = head; altKeyByUp.set(refUp, canonRef); alternates.set(canonRef, new Map()); }
          const props = alternates.get(canonRef), propKeyByUp = new Map();
          for (const existingKey of props.keys()) propKeyByUp.set(existingKey.toUpperCase(), existingKey);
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

  function resolveVariantsLst(parsed, allRefs, {fidelity = null, notes = null} = {}) {
    const file = parsed?.file || "Variants.lst";
    const refByUp = new Map();
    for (const r of allRefs || []) {
      const s = String(r || "").trim();
      if (!s) continue;
      const u = s.toUpperCase();
      if (!refByUp.has(u)) refByUp.set(u, s);
    }
    const variants = [];
    for (const v of parsed?.variants || []) {
      spend(1);
      const fittedUp = new Set(), altUp = new Set();
      const altVariations = [], unmatchedBase = [], paramVariations = [];
      for (const [rawRef, props] of v.alternates || []) {
        spend(1);
        const u = rawRef.toUpperCase(), ref = refByUp.get(u) || rawRef;
        altUp.add(u);
        if (refByUp.has(u)) fittedUp.add(u);
        const {alternatePart, params} = extractAltProps(props, {
          ref, variantName: v.name, file, baseProps: null, skipRefs: false, fidelity, notes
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
        if (refByUp.has(u)) fittedUp.add(u);
        else if (!altUp.has(u)) unmatchedBase.push({designator: rawRef, kind: 0});
      }
      const variations = [];
      for (const [u, ref] of refByUp) if (!fittedUp.has(u)) variations.push({designator: ref, kind: 1});
      for (const entry of altVariations) variations.push(entry);
      for (const entry of unmatchedBase) variations.push(entry);
      variants.push({name: v.name, variations, paramVariations});
    }
    return variants;
  }

  return {isVariantsLst, fromDesign, parseVariantsLst, resolveVariantsLst};
})();
