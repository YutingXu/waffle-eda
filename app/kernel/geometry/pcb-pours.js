"use strict";
if (!globalThis.WaffleBase64 && typeof require === "function") require("../../shared/encoding-crypto/base64.js");
if (!globalThis.WaffleGeometry && typeof require === "function") require("../../shared/geometry-graphics/geometry.js");
if (!globalThis.WaffleCopper && typeof require === "function") require("./copper.js");
// Stored poured-copper codec: binary contour rings, run interning, board signatures, decoding, arcs & diffs.
globalThis.WafflePCBPours = (() => {
  const unit = .00000254, encode = b => globalThis.WaffleBase64.encode(b), decode = t => globalThis.WaffleBase64.decode(t);
  const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sameBytes = (a, b, at) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[at + i]) return false; return true; };
  const sameArcs = (a, b) => a === b || !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  const addXY = (b, x, y) => { if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y; };
  const addEdge = (b, e) => { b[0] = Math.min(b[0], e[0], e[2]); b[1] = Math.min(b[1], e[1], e[3]); b[2] = Math.max(b[2], e[0], e[2]); b[3] = Math.max(b[3], e[1], e[3]); };
  const sliceBytes = (r, b0, b1) => { const g0 = Math.floor(b0 / 3), g1 = Math.ceil(b1 / 3); return [decode(r.data.slice(4 * g0, 4 * g1)), 3 * g0]; };
  const BASE_FIELDS = new Set(["layer", "net", "bounds", "count", "data"]);
  const sameValue = (a, b) => a === b || Array.isArray(a) && Array.isArray(b) && a.length === b.length && (a.every(x => typeof x === "number") && b.every(x => typeof x === "number") ? a.every((x, i) => x === b[i]) : JSON.stringify(a) === JSON.stringify(b)) || !Array.isArray(a) && !Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);
  function sameFields(p, extra, known) {
    const keys = Object.keys(p).filter(k => !BASE_FIELDS.has(k) && (known?.[k] === true || p[k] !== undefined)), more = Object.keys(extra || {}).filter(k => extra[k] !== undefined);
    return keys.length === more.length && keys.every(k => k in extra && (known?.[k] === true || sameValue(p[k], extra[k])));
  }
  function walk(bytes, count, visit) {
    const v = viewOf(bytes); if (!Number.isInteger(count) || count < 1 || count > bytes.length / 52) throw Error("Invalid pour hole count.");
    let c = 0;
    for (let ring = 0; ring < count; ring++) {
      if (c + 4 > bytes.length) throw Error("Truncated pour contour.");
      const n = v.getUint32(c, true); c += 4; if (n < 3 || n > (bytes.length - c) / 16) throw Error("Invalid pour vertex count.");
      for (let i = 0; i < n; i++) {
        const u = v.getFloat64(c, true), w = v.getFloat64(c + 8, true), x = u * unit, y = -w * unit; c += 16;
        if (!Number.isFinite(x + y) || Math.max(Math.abs(x), Math.abs(y)) > 1e8) throw Error("Invalid pour vertex.");
        visit(ring, i, n, x, y, u, w);
      }
    }
    if (c !== bytes.length) throw Error("Unrecognized Regions6 contour trailer.");
  }
  const regionFromBytes = (bytes, count, layer, net) => { const b = [Infinity, Infinity, -Infinity, -Infinity];
    walk(bytes, count, (ring, i, n, x, y) => { if (!ring) addXY(b, x, y); }); return {layer, net: net || "", bounds: b, count, data: encode(bytes)}; };
  function regionBytes(rings, native, frame = null) {
    const packed = typeof rings[0]?.[0] === "number", count = r => packed ? r.length >> 1 : r.length; let size = 0; for (const r of rings) size += 4 + count(r) * 16;
    const bytes = new Uint8Array(size), v = new DataView(bytes.buffer), b = [Infinity, Infinity, -Infinity, -Infinity]; let c = 0;
    rings.forEach((r, k) => {
      const n = count(r); v.setUint32(c, n, true); c += 4;
      for (let i = 0; i < n; i++) {
        let x = packed ? r[2 * i] : r[i][0], y = packed ? r[2 * i + 1] : r[i][1]; if (frame) { x = x / frame.S + frame.ox; y = y / frame.S + frame.oy; }
        v.setFloat64(c, native ? x : x / unit, true); v.setFloat64(c + 8, native ? y : -y / unit, true); c += 16;
        if (!k) addXY(b, native ? x * unit : x, native ? -y * unit : y);
      }
    });
    return {bytes, bounds: b, packed};
  }
  const region = (rings, layer, net, extra, native = false) => { const {bytes, bounds, packed} = regionBytes(rings, native);
    return {layer, net: packed ? net : net || "", bounds, count: rings.length, data: encode(bytes), ...extra}; };
  function regionLike(prior, rings, layer, net, extra, frame = null) {
    const {bytes, bounds, packed} = regionBytes(rings, false, frame), n = packed ? net : net || ""; let fresh = null;
    try { fresh = tableFrom({count: rings.length, data: null}, bytes); } catch { fresh = null; } // silent: probe: malformed rings fall back to raw data so walk() reports on read
    for (let i = 0; fresh && i < (prior?.length || 0); i++) {
      const p = prior[i]; if (p.layer !== layer || (p.net || "") !== (n || "") || p.count !== rings.length) continue;
      let t; try { t = table(p); } catch { continue; } // silent: probe: skip unreadable prior region
      if (t.bytes !== bytes.length || t.runs.length !== fresh.runs.length) continue;
      let same = true; for (let k = 0; k < t.n && same; k++) same = t.h1[k] === fresh.h1[k] && t.h2[k] === fresh.h2[k]; if (!same) continue;
      const c = copperOf(p);
      if (c) for (let j = 0; j < c.runs.length && same; j++) same = sameBytes(storedBytes(c.runs[j]), bytes, fresh.runs[j].b0);
      else { const old = decode(p.data); for (let k = 0; k < old.length && same; k++) same = old[k] === bytes[k]; }
      if (!same || !sameFields(p, extra)) continue;
      prior.splice(i, 1); return p;
    }
    const base = {layer, net: n, bounds, count: rings.length, data: "", ...extra}; if (!fresh) { base.data = encode(bytes); return base; }
    const arcs = arcsByRun(extra?.arcs, fresh);
    return withCopper(base, copperFor(fresh.runs.map((run, j) => intern(runOf(bytes, fresh, run, arcs?.[j], 0, frame))), rings.length, !!arcs));
  }
  const regionAgain = (prior, r, extra, known) => { const i = prior && r ? prior.indexOf(r) : -1; if (i < 0 || !sameFields(r, extra, known)) return null; prior.splice(i, 1); return r; };
  function arcsByRun(arcs, t) {
    if (!Array.isArray(arcs) || !arcs.length || arcs.length % 5) return null;
    const out = t.runs.map(() => []); let j = 0, last = -1;
    for (let i = 0; i < arcs.length; i += 5) {
      const ring = arcs[i]; if (!Number.isInteger(ring) || ring < last || ring >= t.n) return null;
      for (let k = 1; k < 5; k++) if (typeof arcs[i + k] !== "number") return null;
      last = ring; while (ring >= t.runs[j].k1) j++; out[j].push(ring - t.runs[j].k0, arcs[i + 1], arcs[i + 2], arcs[i + 3], arcs[i + 4]);
    }
    return out.map(a => a.length ? Float64Array.from(a) : null);
  }
  const nativeContours = r => { const rings = []; walk(decode(r.data), r.count, (ri, i, n, x, y, u, v) => { if (!i) rings.push([]); rings[ri].push([u, v]); }); return rings; };

  // ---- board signature & memoised hashing ----
  const geometryFields = ["kind", "x", "y", "angle", "points", "w", "h", "width", "diameter", "drill", "shape", "layer", "fromLayer", "toLayer", "plated", "net", "pinNets", "footprintName", "closed", "fill", "size", "text", "keepoutRestrictions", "stackMode", "padStack", "backdrill", "tent", "ipc4761", "slotLength", "slotAngle", "holeOnly", "roundrectRadiusRatio"];
  const zoneFields = ["outline", "priority", "pourIndex", "clearance", "clearanceMode", "pourOverSameNet", "removeDeadCopper", "connectStyle", "viaConnectStyle", "connectOverrides", "reliefConductorWidth", "reliefEntries", "reliefAngle", "reliefAirGap", "minPrimLength", "arcApproximation", "islandAreaThreshold", "boardClearance", "cutout", "shelved", "fillMode", "hatchPitch", "hatchWidth", "hatchAngle", "powerPlane"];
  const hashWords = new Int32Array(2), TEXT_SPAN = 65536, TEXT_PAGE = 1 << 18, DIGITS = new Uint8Array(32), TENS = Array.from({length: 16}, (_, p) => Number("1e" + p));
  const COPPER_RULES = new Set(["clearance", "polygonConnect", "width"]), NEAR = /\bnear\s+(?:origin\s+of\s+)?\S+\s+within\b/i;
  let projectProvider = null, sourceScopeProvider = null, resigning = false;
  const setProjectProvider = fn => { projectProvider = typeof fn === "function" ? fn : null; }, setSourceScopeProvider = p => { sourceScopeProvider = p || null; };
  const projectOf = doc => globalThis.Waffle?.projectOf?.(doc) || globalThis.WaffleSignals?.projectOf?.(doc) || (p => p?.documents?.includes(doc) ? p : null)(projectProvider?.(doc));
  function signalScope(doc, p) { const S = globalThis.WaffleSignals; try { if (S?.toLegacy && S.canonicalLegacy) return S.canonicalLegacy(S.toLegacy(p || null, doc)); } catch { /* silent: probe: raw store below */ } return p?.signals ?? null; }
  function hashKept(s) { let a = hashWords[0], b = hashWords[1]; for (let i = 0, n = s.length; i < n; i++) { const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; } hashWords[0] = a; hashWords[1] = b; }
  function keepText(memo, t) {
    const n = t.length; if (n >= TEXT_SPAN) return t;
    const pool = memo.pool || (memo.pool = {pages: [], used: 0}); let o = pool.used % TEXT_PAGE, page = (pool.used - o) / TEXT_PAGE; if (o + n > TEXT_PAGE) { page++; o = 0; }
    const u = pool.pages[page] || (pool.pages[page] = new Uint8Array(TEXT_PAGE)), start = page * TEXT_PAGE + o;
    for (let i = 0; i < n; i++) { const c = t.charCodeAt(i); if (c > 255) return t; u[o + i] = c; }
    pool.used = start + n; return start * TEXT_SPAN + n;
  }
  function hashKeptBytes(pool, at) {
    const n = at % TEXT_SPAN, start = (at - n) / TEXT_SPAN, o = start % TEXT_PAGE, u = pool.pages[(start - o) / TEXT_PAGE]; let a = hashWords[0], b = hashWords[1];
    for (let i = o, end = o + n; i < end; i++) { const c = u[i]; a = Math.imul(a ^ c, 16777619); b = Math.imul(b, 33) ^ c; }
    hashWords[0] = a; hashWords[1] = b; return n;
  }
  function numberDigits(x, out = DIGITS) {
    const size = Math.abs(x); if (!(size < 1e9) || size < 1e-6 && x !== 0) return 0;
    let dec = 0, m = Math.round(size);
    if (m !== size) {
      const m6 = Math.round(size * 1e6);
      if (m6 < 1e15 && m6 / 1e6 === size) { m = m6; dec = 6; while (dec > 0 && m % 10 === 0) { m /= 10; dec--; } }
      else while (m / TENS[dec] !== size) { if (++dec > 15) return 0; m = Math.round(size * TENS[dec]); if (m >= 1e15) return 0; }
    }
    let at = out.length; out[--at] = 44;
    for (let k = 0; m > 0 || k <= dec; k++) { if (k === dec && k) out[--at] = 46; const next = Math.floor(m / 10); out[--at] = 48 + m - next * 10; m = next; }
    if (x < 0) out[--at] = 45; return out.length - at;
  }
  function sortKeys(ks) {
    const n = ks.length;
    if (n <= 1) return;
    if (n <= 16) {
      for (let i = 1; i < n; i++) {
        const cur = ks[i];
        if (ks[i - 1] <= cur) continue;
        let j = i - 1;
        while (j >= 0 && ks[j] > cur) { ks[j + 1] = ks[j]; j--; }
        ks[j + 1] = cur;
      }
    } else ks.sort();
  }
  function measuredCopper(rules, types = COPPER_RULES) {
    if (!Array.isArray(rules?.list)) return false;
    const off = new Set((rules.ruleSets || rules.keys?.ruleSets || []).filter(s => s.enabled === false).map(s => String(s.name).toLowerCase()));
    return rules.list.some(r => types.has(r.type) && r.enabled && !off.has(String(r.set || "default").toLowerCase()) && [r.scope, r.scope2].some(s => typeof s?.source === "string" && NEAR.test(s.source.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/gs, " _ "))));
  }
  const signScopeLayers = (value, rules) => { const names = (rules?.list || []).filter(r => r.enabled !== false && COPPER_RULES.has(r.type)).flatMap(r => [r.scope, r.scope2]).flatMap(s => s ? globalThis.WaffleDesignQueryRecord?.layerNames(s) || [] : []).filter(n => WaffleLayers.keyed(n) !== n);
    if (names.length) value(["scope layers", ...names]); };
  const boardRules = (doc, project, ruleBook) => { const p = doc.rules && !ruleBook ? null : project === undefined ? projectOf(doc) : project, b = p?.rules;
    return {p, rules: ruleBook ?? doc.rules ?? (b && {...b, list: b.list.filter(r => !/^erc[A-Z]/.test(r.type) && (!r.boards || r.boards.includes(doc.id)))}) ?? null}; };
  const hasCustomSourceScope = rules => { const sp = sourceScopeProvider;
    return !!(sp?.needsScopeTrace ? sp.needsScopeTrace(rules) : rules?.list?.some(r => r.enabled !== false && (r.type === "clearance" || r.type === "polygonConnect") && [r.scope, r.scope2].some(s => s?.languageVersion === 1 && !globalThis.WaffleDesignQueryRecord?.toSelector(s)))); };
  const baseBoard = (doc, project) => globalThis.WaffleCopper?.baseOf?.(doc, project) ?? {doc, project};
  const drain = g => { let r = g.next(); while (!r.done) r = g.next(); return r.value; };
  const signature = (doc, defs, project, verify = false, ruleBook, publication) => drain(signatureSteps(doc, defs, Infinity, project, verify, ruleBook, publication));
  function* signatureSteps(doc, defs, chunk = Infinity, project, verify = false, ruleBook, publication, memo = null) {
    ({doc, project} = baseBoard(doc, project));
    const H = new Int32Array(2); H[0] = 2166136261; H[1] = 5381;
    let published = null, sink = null, live = 0;
    const numberText = new Map(), digest = (a, b) => (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0"), FNV_PRIME = 16777619;
    function mixStr(words, s) { let a = words[0], b = words[1]; for (let i = 0, m = s.length; i < m; i++) { const c = s.charCodeAt(i);
        a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; } words[0] = a; words[1] = b; }
    function mixTaggedStr(words, s) {
      let a = Math.imul(words[0] ^ 115, FNV_PRIME), b = Math.imul(words[1], 33) ^ 115;
      const m = s.length;
      if (m < 10) { const c = 48 + m; a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; }
      else {
        let len = m, at = DIGITS.length;
        while (len > 0) { const q = (len / 10) | 0; DIGITS[--at] = 48 + len - q * 10; len = q; }
        for (let i = at; i < DIGITS.length; i++) { const c = DIGITS[i]; a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; }
      }
      a = Math.imul(a ^ 58, FNV_PRIME); b = Math.imul(b, 33) ^ 58;
      for (let i = 0; i < m; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; }
      words[0] = a; words[1] = b;
    }
    function mixBuf(words, buf, at) { let a = words[0], b = words[1]; for (let i = at, m = buf.length; i < m; i++) { const c = buf[i];
        a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; } words[0] = a; words[1] = b; }
    function mixChar(c) { H[0] = Math.imul(H[0] ^ c, FNV_PRIME); H[1] = Math.imul(H[1], 33) ^ c;
      if (published) { published[0] = Math.imul(published[0] ^ c, FNV_PRIME); published[1] = Math.imul(published[1], 33) ^ c; } }
    const text = s => { if (sink) { sink.push(s); return; } mixStr(H, s); if (published) mixStr(published, s); };
    const str = s => { if (sink) { sink.push("s" + s.length + ":"); sink.push(s); return; } mixTaggedStr(H, s); if (published) mixTaggedStr(published, s); };
    const projectNumber = globalThis.Waffle?.projectNumber || null;
    function num(v) {
      const q = projectNumber ? projectNumber(v) : v;
      if (!sink) {
        const m = numberDigits(q);
        if (m) {
          const at = DIGITS.length - m;
          let a = H[0], b = H[1];
          for (let i = at; i < 32; i++) { const c = DIGITS[i]; a = Math.imul(a ^ c, FNV_PRIME); b = Math.imul(b, 33) ^ c; }
          H[0] = a; H[1] = b;
          if (published) mixBuf(published, DIGITS, at);
          return;
        }
      }
      let tok = numberText.get(v); if (tok === undefined) numberText.set(v, tok = String(q) + ",");
      text(tok);
    }
    function value(v) {
      const t = typeof v;
      if (t === "number") num(v);
      else if (t === "string") str(v);
      else if (Array.isArray(v)) {
        if (!sink) mixChar(91); else sink.push("[");
        for (let k = 0, len = v.length; k < len; k++) {
          const el = v[k];
          if (!sink && !published && Array.isArray(el) && el.length === 2 && typeof el[0] === "number" && typeof el[1] === "number") {
            mixChar(91); num(el[0]); num(el[1]); mixChar(93);
          } else value(el);
        }
        if (!sink) mixChar(93); else sink.push("]");
      }
      else if (v !== null && t === "object") {
        if (!sink) mixChar(123); else sink.push("{");
        const keys = Object.keys(v); sortKeys(keys);
        for (let k = 0; k < keys.length; k++) { const key = keys[k]; if (key !== "sourceDrillTool") { str(key); value(v[key]); } }
        if (!sink) mixChar(125); else sink.push("}");
      } else text(String(v) + ",");
    }
    const simpleScope = s => ["all", "net", "layer"].includes(globalThis.WaffleDesignQueryRecord?.toSelector(s)?.kind);
    const used = new Map(), G = globalThis, {p, rules} = boardRules(doc, project, ruleBook);
    value(doc.outline); value(rules); signScopeLayers(value, rules);
    if (rules?.list?.some(r => [r.scope, r.scope2].some(s => s && !simpleScope(s)))) value(signalScope(doc, p));
    const variable = (doc.items || []).some(i => i.kind === "polygon" && (i.connectStyle === "auto" || i.viaConnectStyle === "auto")) ||
      rules?.list?.some(r => r.type === "polygonConnect" && r.enabled !== false && (r.style && r.style !== "polygon" || Object.values(r.kinds || {}).some(k => k.style && k.style !== "polygon")));
    if (doc.boardShape?.cutouts?.length) { text("cutouts"); value(doc.boardShape.cutouts); }
    if (variable) { text("stackup"); value(doc.stackup || null); }
    const scoped = rules?.list?.some(r => r.type === "clearance" && [r.scope, r.scope2].some(s => s && !simpleScope(s)));
    if (scoped) { text("copper scopes"); value(doc.componentClasses); value(doc.rooms); value(signalScope(doc, p)); }
    if (api.measuredCopper(rules) && doc.pcbDrawing?.sourceFill !== true && doc.pcbDrawing?.pours?.some(r => r.polygon != null && r.source === undefined) && doc.items.some(i => i.kind === "polygon")) text("measured copper scopes");
    if (doc.pcbDrawing?.sourceFill === true && hasCustomSourceScope(rules)) {
      const sp = sourceScopeProvider; if (verify && !sp?.canVerify?.()) return null;
      const before = publication && [H[0], H[1]]; text("scoped source copper");
      if (sp?.sourceInputsSteps && sp.canRun?.()) { const inputs = yield* sp.sourceInputsSteps(doc, defs, rules, project || p || undefined, chunk);
        if (verify && Object.values(inputs).includes(null)) return null; value(inputs); }
      else if (verify) return null; else text("unverified");
      published = before;
    }
    const flat = [], isPackedFn = G.WafflePackedBoard.is, readPtsFn = G.WafflePackedBoard.readPoints;
    const prop = (name, val) => { if (val !== undefined) { text(name); value(val); } };
    function itemText(i) {
      const packed = isPackedFn(i);
      prop("kind", i.kind); prop("x", i.x); prop("y", i.y); prop("angle", i.angle);
      const m = packed ? readPtsFn(i, flat) : -1;
      if (m >= 0) {
        text("points");
        if (!sink) mixChar(91); else sink.push("[");
        for (let k = 0, end = 2 * m; k < end; k += 2) {
          if (!sink) { mixChar(91); num(flat[k]); num(flat[k + 1]); mixChar(93); }
          else { sink.push("["); num(flat[k]); num(flat[k + 1]); sink.push("]"); }
        }
        if (!sink) mixChar(93); else sink.push("]");
      } else prop("points", i.points);
      prop("w", i.w); prop("h", i.h); prop("width", i.width); prop("diameter", i.diameter); prop("drill", i.drill);
      prop("shape", i.shape); prop("layer", i.layer); prop("fromLayer", i.fromLayer); prop("toLayer", i.toLayer); prop("plated", i.plated);
      prop("net", i.net); prop("pinNets", i.pinNets); prop("footprintName", i.footprintName); prop("closed", i.closed); prop("fill", i.fill);
      prop("size", i.size); prop("text", i.text); prop("keepoutRestrictions", i.keepoutRestrictions); prop("stackMode", i.stackMode); prop("padStack", i.padStack);
      prop("backdrill", i.backdrill); prop("tent", i.tent); prop("ipc4761", i.ipc4761); prop("slotLength", i.slotLength); prop("slotAngle", i.slotAngle);
      prop("holeOnly", i.holeOnly); prop("roundrectRadiusRatio", i.roundrectRadiusRatio);
      if (i.kind === "polygon") for (const f of zoneFields) if (i[f] !== undefined) { text(f); value(i[f]); }
      if (i.keepout) { text("keepout"); value(i.keepout); }
      if (i.mirror) { text("mirror"); value(true); }
      if (i.poly) { text("poly"); value(i.poly); }
      if (i.arc != null) { text("arc"); value(i.arc); }
      if (i.fillRect != null) { text("fillRect"); value(i.fillRect); }
      if (i.sourcePour != null) { text("sourcePour"); value(i.sourcePour); }
      if (i.planeVoid != null) { text("planeVoid"); value(i.planeVoid); }
      if (scoped) value([i.name, i.ref, i.number]);
      if (i.kind === "part" && variable) { const def = defs.get(i.def); value([i.ref, i.value, def?.name, def?.value, def?.footprintName, Waffle.placedFootprint(defs, i, doc)?.name]); }
    }
    const footprintText = g => { value(g?.pads || []); value(g?.shapes || []); };
    if (memo && (memo.scoped !== scoped || memo.variable !== variable || memo.defs !== defs || !memo.items)) Object.assign(memo, {scoped, variable, defs, items: new WeakMap(), footprints: new WeakMap(), pool: null});
    const feed = (w, pool, s) => { hashWords[0] = w[0]; hashWords[1] = w[1]; const len = pool ? hashKeptBytes(pool, s) : (hashKept(s), 0); w[0] = hashWords[0]; w[1] = hashWords[1]; return len; };
    const kept = (map, key, write) => {
      const obj = key !== null && typeof key === "object"; let s = obj ? map.get(key) : undefined;
      if (s === undefined) { sink = []; write(key); s = sink.join(""); sink = null; if (obj) { s = keepText(memo, s); map.set(key, s); } }
      const pool = typeof s === "number" ? memo.pool : null;
      live += feed(H, pool, s); if (published) feed(published, pool, s);
    };
    const COPPER_LABEL_RE = /^(?:Top|Bottom|Multi|Inner \d+)$/;
    function hashItemSlice(items, start, end) {
      for (let idx = start; idx < end; idx++) {
        const i = items[idx];
        if (i.kind === "netlabel" || i.kind === "label" && !COPPER_LABEL_RE.test(i.layer)) continue;
        if (memo) kept(memo.items, i, itemText); else itemText(i);
        if (i.kind === "part") {
          const g = Waffle.placedFootprint(defs, i, doc);
          if (!used.has(g)) { used.set(g, used.size); if (memo) kept(memo.footprints, g, footprintText); else footprintText(g); }
          text("def" + used.get(g));
        }
        text(";");
      }
    }
    const items = doc.items, total = items.length, step = chunk === Infinity ? total : Math.max(1, chunk);
    for (let start = 0; start < total; start += step) { if (start) yield; hashItemSlice(items, start, Math.min(total, start + step)); }
    if (memo?.pool && memo.pool.used > 2 * live + (1 << 20)) { memo.items = null; memo.pool = null; }
    const stamp = digest(H[0], H[1]); if (publication) publication.sig = published ? digest(...published) : stamp; return stamp;
  }
  const withoutPours = doc => ({...doc, items: doc.items.filter(i => i.kind !== "polygon")});
  const artworkSignature = (doc, defs, project, rules) => { ({doc, project} = baseBoard(doc, project)); return api.signature(withoutPours(doc), defs, project, false, rules); };
  const heldArtwork = (stamp, doc, defs, project, rules) => { if (!stamp) return null; ({doc, project} = baseBoard(doc, project)); return heldStamp(stamp, withoutPours(doc), defs, project, false, rules); };
  const matchesSignature = (doc, defs, project, rules, publication) => !!heldStamp(doc.sourcePourSignature ?? doc.pcbDrawing?.sourceHatchSignature, doc, defs, project, true, rules, publication);
  const heldStamp = (...a) => drain(heldStampSteps(...a));
  function* heldStampSteps(stamp, doc, defs, project, verify, rules, publication, chunk = Infinity) {
    if (!stamp) return null;
    ({doc, project} = baseBoard(doc, project));
    const signed = WaffleLayers.signed, now = yield* api.signatureSteps(doc, defs, chunk, project, verify, rules, publication), board = [doc, defs, project === undefined ? projectOf(doc) : project];
    const written = now && WaffleLayers.named(...board) && signed.open(stamp, now, doc) ? WaffleLayers.asWritten(...board) : null;
    if (written) signed.settle(stamp, now, stamp === (yield* api.signatureSteps(written.doc, written.defs, chunk, written.project, verify, rules && written.rules(rules))));
    return signed.holds(stamp, now) ? now : null;
  }
  const storeSignature = (doc, defs, project) => { globalThis.WaffleCopper?.detachCopper?.(doc); const d = doc.pcbDrawing, s = api.signature(doc, defs, project);
    if (d.pours?.length) { doc.sourcePourSignature = s; delete d.sourceHatchSignature; } else { d.sourceHatchSignature = s;
      delete doc.sourcePourSignature; } };
  function keepSigned(boards, library, work, project, options) {
    if (resigning) return work();
    const defs = () => new Map(library.map(d => [d.id, d])), now = defs(), held = boards.filter(d => d.kind === "pcb" && (/^0+$/.test(d.sourcePourSignature) || matchesSignature(d, now, project)));
    resigning = true; let result; try { result = work(); } finally { resigning = false; }
    if (held.length) { const after = defs(), deferred = options?.deferred;
      for (const d of held) if (deferred && /^0+$/.test(d.sourcePourSignature) && !d.sourceRules?.length && d.pcbDrawing?.sourceFill === true) deferred.add(d);
      else storeSignature(d, after, project); }
    return result;
  }

  // ---- runs, packed grid encoding & run-held copper ----
  const RUN_BITS = 5, RUN_MASK = (1 << RUN_BITS) - 1, RUN_MAX = 262144, RUN_BUDGET = 1200000, DECODED_MAX = 256, RING_AGE = 2000, BLOCK = 16, BLOCK_BITS = 4, TEXT_BUDGET = 1 << 22;
  const tables = new WeakMap(), runCache = new Map(), decoded = new WeakMap(), recent = new Map(), runDropHooks = new Set(), releaseHooks = new Set();
  const copperOfRegion = new WeakMap(), runStore = new Map(), copperStore = new Map(), arcLists = new Map(), texts = new Map();
  let runVertices = 0, warmHook = null, painterHook = null, displaySlotValue = null, paintStatsHook = null, ringTimer = null, arcNumbers = 0, textChars = 0;
  const forgetDecoded = r => { const e = decoded.get(r); if (e) { decoded.delete(r); recent.delete(e); } };
  const onRunDrop = fn => { if (typeof fn === "function") runDropHooks.add(fn); }, onRelease = fn => { if (typeof fn === "function") releaseHooks.add(fn); };
  const setWarm = fn => { warmHook = typeof fn === "function" ? fn : null; }, warm = r => { warmHook?.(r); };
  const setPainter = fn => { painterHook = typeof fn === "function" ? fn : null; }, painter = () => painterHook;
  const setDisplaySlot = s => { displaySlotValue = s || null; }, displaySlot = () => displaySlotValue;
  const setPaintStats = fn => { paintStatsHook = typeof fn === "function" ? fn : null; }, forEachCachedRun = fn => { for (const e of runCache.values()) if (fn(e) === false) break; };
  const sameGeometry = (e, r) => e.data === dataKey(r) && e.ringCount === r.count;
  const verticesOf = r => { const c = copperOf(r);
    return c ? Math.max(0, (c.bytes - 4 * (r.count || 0)) >> 4) : typeof r?.data === "string" ? Math.max(0, ((r.data.length * 3 >> 2) - 4 * (r.count || 0)) >> 4) : 0; };
  const ringHash1 = (w, from, to, role) => { let h = 2166136261 ^ role; for (let i = from; i < to; i++) h = Math.imul(h ^ w[i], 16777619); return h >>> 0; };
  const ringHash2 = (w, from, to, role) => { let h = 0x9747b28c ^ role ^ (to - from); for (let i = from; i < to; i++) { h = Math.imul(h ^ w[i], 0x5bd1e995);
      h ^= h >>> 15; } h = Math.imul(h ^ (h >>> 13), 0x85ebca6b); return (h ^ (h >>> 16)) >>> 0; };
  const mixKey = (a, x) => { a = Math.imul(a ^ x, 0x27d4eb2d); return (a ^ (a >>> 15)) >>> 0; };
  function tableFrom(r, bytes) {
    if (!Number.isInteger(r.count) || r.count < 1 || r.count > bytes.length / 52) throw Error("Invalid pour hole count.");
    if (bytes.byteOffset % 4 || bytes.byteLength % 4) bytes = bytes.slice();
    const n = r.count, w = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2), view = viewOf(bytes), h1 = new Uint32Array(n), h2 = new Uint32Array(n), at = new Uint32Array(n + 1), runs = [];
    let cursor = 0, k0 = 0, b0 = 0, a = 0x811c9dc5, b = 0x165667b1;
    const close = k => { if (k > k0) runs.push({key: (a >>> 0).toString(36) + "." + (b >>> 0).toString(36) + "." + (k - k0) + "." + (at[k] - b0), k0, k1: k, b0, b1: at[k]});
      k0 = k; b0 = at[k]; a = 0x811c9dc5; b = 0x165667b1; };
    for (let k = 0; k < n; k++) {
      if (cursor + 4 > bytes.length) throw Error("Truncated pour contour.");
      const verts = view.getUint32(cursor, true); if (verts < 3 || verts > (bytes.length - cursor - 4) / 16) throw Error("Invalid pour vertex count.");
      const size = 4 + 16 * verts; if (k > k0 && cursor + size - b0 > RUN_MAX) { at[k] = cursor; close(k); }
      at[k] = cursor; const from = (cursor >> 2) + 1, to = from + 4 * verts;
      h1[k] = ringHash1(w, from, to, k ? 1 : 0); h2[k] = ringHash2(w, from, to, k ? 1 : 0);
      a = mixKey(a, h1[k]); b = mixKey(b, h2[k]); cursor += size; at[k + 1] = cursor;
      if ((h2[k] & RUN_MASK) === 0) close(k + 1);
    }
    if (cursor !== bytes.length) throw Error("Unrecognized Regions6 contour trailer.");
    close(n); return {data: r.data, ringCount: r.count, n, h1, h2, at, runs, bytes: bytes.length};
  }
  function table(r, bytes) { const t = tables.get(r); if (t && sameGeometry(t, r)) return t;
    const c = copperOf(r), res = c ? copperTable(c) : tableFrom(r, bytes || decode(r.data));
    tables.set(r, res); return res; }
  function packRun(bytes, at, {S, ox, oy}) {
    const n = at.length - 1, view = viewOf(bytes), xy = new Int32Array(at[n] >> 3), blocks = []; let size = 4 * n, v = 0;
    for (let k = 0; k < n; k++) {
      const m = (at[k + 1] - at[k] - 4) / 16; let o = at[k] + 4; size += 12 * Math.ceil(m / BLOCK);
      for (let i = 0; i < m; i += BLOCK) {
        const e = Math.min(m, i + BLOCK); let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let j = i; j < e; j++, o += 16, v += 2) {
          const u = view.getFloat64(o, true), w = view.getFloat64(o + 8, true), x = Math.round((u * unit - ox) * S) | 0, y = Math.round((-w * unit - oy) * S) | 0;
          if (!Object.is((x / S + ox) / unit, u) || !Object.is(-(y / S + oy) / unit, w)) return null;
          xy[v] = x; xy[v + 1] = y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
        const d = Math.max(x1 - x0, y1 - y0), width = d < 65536 ? 2 : d < 16777216 ? 3 : 4; blocks.push(x0, y0, width); size += 2 * width * (e - i);
      }
    }
    const out = new Uint8Array(size), p = new DataView(out.buffer); let head = 4 * n, b = 0; v = 0;
    for (let k = 0; k < n; k++) {
      const m = (at[k + 1] - at[k] - 4) / 16; let o = head + 12 * Math.ceil(m / BLOCK); p.setUint32(4 * k, head, true);
      for (let i = 0; i < m; i += BLOCK, b += 3, head += 12) {
        const x0 = blocks[b], y0 = blocks[b + 1], width = blocks[b + 2]; p.setInt32(head, x0, true); p.setInt32(head + 4, y0, true); p.setUint32(head + 8, o + (width - 2) * 0x40000000, true);
        for (let j = 2 * Math.min(m - i, BLOCK); j > 0; j -= 2, v += 2) for (let q = 0; q < 2; q++, o += width) { const d = xy[v + q] - (q ? y0 : x0);
          p.setUint16(o, d & 65535, true); if (width === 3) out[o + 2] = d >>> 16; else if (width === 4) p.setUint16(o + 2, d >>> 16, true); }
      }
      head = o;
    }
    return out;
  }
  const gridNumber = (v, o, w) => w === 2 ? v.getUint16(o, true) : w === 3 ? v.getUint16(o, true) + v.getUint8(o + 2) * 65536 : v.getUint32(o, true);
  function gridRing(view, k, m, out) {
    for (let i = 0, head = view.getUint32(4 * k, true); i < m; i += BLOCK, head += 12) {
      const x0 = view.getInt32(head, true), y0 = view.getInt32(head + 4, true), place = view.getUint32(head + 8, true), w = (place >>> 30) + 2, e = 2 * Math.min(m, i + BLOCK);
      let o = place & 0x3fffffff;
      if (w === 2) for (let j = 2 * i; j < e; j += 2, o += 4) { out[j] = x0 + view.getUint16(o, true); out[j + 1] = y0 + view.getUint16(o + 2, true); }
      else for (let j = 2 * i; j < e; j += 2, o += 2 * w) { out[j] = x0 + gridNumber(view, o, w); out[j + 1] = y0 + gridNumber(view, o + w, w); }
    }
  }
  function gridPoint(view, k, i, out, at) {
    const head = view.getUint32(4 * k, true) + 12 * (i >> BLOCK_BITS), place = view.getUint32(head + 8, true), w = (place >>> 30) + 2, o = (place & 0x3fffffff) + 2 * w * (i & BLOCK - 1);
    out[at] = view.getInt32(head, true) + gridNumber(view, o, w); out[at + 1] = view.getInt32(head + 4, true) + gridNumber(view, o + w, w);
  }
  const gridMm = (out, n, {S, ox, oy}) => { for (let i = 0; i < 2 * n; i += 2) { out[i] = (out[i] / S + ox) / unit * unit; out[i + 1] = (out[i + 1] / S + oy) / unit * unit; } };
  const storedLength = run => run.frame ? run.at[run.n] : run.bytes.length;
  function storedBytes(run) {
    if (!run.frame) return run.bytes;
    const {S, ox, oy} = run.frame, from = viewOf(run.bytes), out = new Uint8Array(run.at[run.n]), to = viewOf(out); let xy = new Int32Array(1024);
    for (let k = 0; k < run.n; k++) {
      const m = (run.at[k + 1] - run.at[k] - 4) / 16; let o = run.at[k]; if (xy.length < 2 * m) xy = new Int32Array(2 * m);
      gridRing(from, k, m, xy); to.setUint32(o, m, true); o += 4;
      for (let i = 0; i < 2 * m; i += 2, o += 16) { to.setFloat64(o, (xy[i] / S + ox) / unit, true); to.setFloat64(o + 8, -(xy[i + 1] / S + oy) / unit, true); }
    }
    return out;
  }
  const sameFrame = (a, b) => a === b || !!a && !!b && a.S === b.S && Object.is(a.ox, b.ox) && Object.is(a.oy, b.oy);
  const sameRings = (a, b) => sameFrame(a.frame, b.frame) ? a.bytes.length === b.bytes.length && sameBytes(a.bytes, b.bytes, 0) : storedLength(a) === storedLength(b) && sameBytes(storedBytes(a), storedBytes(b), 0);
  const makeFinalizer = store => typeof FinalizationRegistry === "function" ? new FinalizationRegistry(k => { const w = store.get(k); if (w && !w.deref()) store.delete(k); }) : null;
  const runGone = makeFinalizer(runStore), copperGone = makeFinalizer(copperStore);
  class Copper {
    constructor(runs, count, arcs = false) { this.runs = runs; this.count = count; this.arcs = arcs;
      let b = 0, s = 0; for (const r of runs) { b += storedLength(r); s += r.size; } this.bytes = b;
      this.size = s; this.chars = 4 * Math.ceil(b / 3); }
    toString() { return textOf(this); }
    toJSON() { return "copper:" + this.count + ":" + this.runs.map(r => r.id).join(","); }
  }
  const isCopper = x => x instanceof Copper;
  function copperFor(runs, count, arcs) {
    let k = count + (arcs ? "a" : "") + ":"; for (const r of runs) k += r.id + ",";
    const held = copperStore.get(k)?.deref(); if (held) return held;
    const c = new Copper(runs, count, arcs); if (typeof WeakRef === "function") { copperStore.set(k, new WeakRef(c)); copperGone?.register(c, k); } return c;
  }
  function runOf(bytes, t, run, arcs = null, shift = 0, frame = null) {
    const at = new Uint32Array(run.k1 - run.k0 + 1); for (let k = run.k0; k <= run.k1; k++) at[k - run.k0] = t.at[k] - run.b0;
    const packed = frame && packRun(bytes.subarray(run.b0 - shift, run.b1 - shift), at, frame);
    return made({key: run.key, bytes: packed || bytes.slice(run.b0 - shift, run.b1 - shift), frame: packed ? frame : null, n: run.k1 - run.k0, h1: t.h1.slice(run.k0, run.k1), h2: t.h2.slice(run.k0, run.k1), at, arcs});
  }
  function made(run) {
    let id = run.key;
    if (run.arcs) { const w = new Uint32Array(run.arcs.buffer, run.arcs.byteOffset, run.arcs.length * 2);
      id += ":" + ringHash1(w, 0, w.length, 2).toString(36) + "." + ringHash2(w, 0, w.length, 2).toString(36); }
    run.id = id; run.size = run.bytes.length + (run.arcs ? run.arcs.byteLength : 0); return run;
  }
  function intern(run) {
    let other = false;
    for (let k = 0; ; k++) {
      const id = k ? run.id + "~" + k : run.id, held = runStore.get(id)?.deref();
      if (!held) { run.id = id; if (other) run.key += "~" + k; runStore.set(id, typeof WeakRef === "function" ? new WeakRef(run) : {deref: () => run}); runGone?.register(run, id); return run; }
      const same = sameRings(held, run); if (same && sameArcs(held.arcs, run.arcs)) return held; other ||= !same;
    }
  }
  function copperTable(c) {
    let n = 0; for (const r of c.runs) n += r.n;
    const h1 = new Uint32Array(n), h2 = new Uint32Array(n), at = new Uint32Array(n + 1), runs = []; let k = 0, b = 0;
    for (const r of c.runs) { h1.set(r.h1, k); h2.set(r.h2, k); for (let i = 0; i < r.n; i++) at[k + i] = b + r.at[i];
      const len = storedLength(r); runs.push({key: r.key, k0: k, k1: k + r.n, b0: b, b1: b + len, run: r});
      k += r.n; b += len; }
    at[n] = b; return {data: c, ringCount: c.count, n, h1, h2, at, runs, bytes: b};
  }
  const stripArcs = c => copperFor(c.runs.map(r => r.arcs ? intern(made({key: r.key.split("~")[0], bytes: r.bytes, frame: r.frame, n: r.n, h1: r.h1, h2: r.h2, at: r.at, arcs: null})) : r), c.count, false);
  const plainProp = (o, k, value) => Object.defineProperty(o, k, {value, writable: true, enumerable: true, configurable: true});
  const isGetter = (o, k) => !!Object.getOwnPropertyDescriptor(o, k)?.get;
  function withCopper(o, c, k) {
    const prev = copperOfRegion.get(o);
    if (prev && prev !== c) {
      if (prev.arcs && k !== "arcs" && !(k === undefined && c.arcs) && isGetter(o, "arcs")) plainProp(o, "arcs", arcsOf(prev).slice());
      if (k === "arcs" && isGetter(o, "data")) plainProp(o, "data", textOf(prev));
    }
    const field = (name, read) => {
      if (!(name in o)) o[name] = null;
      Object.defineProperty(o, name, {enumerable: true, configurable: true,
        get() { if (copperOfRegion.get(this) !== c) return undefined; if (name === "arcs" && !isGetter(this, "data")) { const a = arcsOf(c).slice();
            plainProp(this, "arcs", a); copperOfRegion.delete(this); return a; } return read(c); },
        set(v) { const live = copperOfRegion.get(this) === c; plainProp(this, name, v); if (!live) return;
          if (name === "data") { if (c.arcs && isGetter(this, "arcs")) plainProp(this, "arcs", arcsOf(c).slice()); copperOfRegion.delete(this); }
          else if (name === "arcs" && c.arcs && isGetter(this, "data")) withCopper(this, stripArcs(c), "data"); }});
    };
    if (k === undefined) { field("data", textOf); if (c.arcs && "arcs" in o) field("arcs", arcsOf); }
    else if (k === "data") field("data", textOf); else if (k === "arcs" && c.arcs) field("arcs", arcsOf); else { o[k] = c; return o; }
    copperOfRegion.set(o, c); return o;
  }
  const joinArcs = recs => { const a = []; let k = 0;
    for (const r of recs) { if (r.arcs) for (let i = 0; i < r.arcs.length; i += 5) a.push(r.arcs[i] + k, r.arcs[i + 1], r.arcs[i + 2], r.arcs[i + 3], r.arcs[i + 4]);
      k += r.n; } return a; };
  function arcsOf(c) {
    let a = arcLists.get(c); if (a) { arcLists.delete(c); arcLists.set(c, a); return a; }
    a = joinArcs(c.runs); arcLists.set(c, a); arcNumbers += a.length;
    for (const [x, v] of arcLists) { if (arcNumbers <= TEXT_BUDGET >> 4 || x === c) break; arcLists.delete(x); arcNumbers -= v.length; } return a;
  }
  const copperArcs = c => c?.arcs ? arcsOf(c) : null, HELD_TEXT = Object.freeze({data: "text"}), HELD_ARCS = Object.freeze({data: "text", arcs: "arcs"});
  const heldFields = o => { const c = copperOf(o); return c ? c.arcs && isGetter(o, "arcs") ? HELD_ARCS : HELD_TEXT : null; }, heldField = (r, k) => heldFields(r)?.[k] ? copperOf(r) : null;
  function copperOf(r) {
    const c = r && typeof r === "object" ? copperOfRegion.get(r) : null; if (!c || !isGetter(r, "data")) return null;
    if (c.arcs && !isGetter(r, "arcs")) { const plain = stripArcs(c); withCopper(r, plain, "data"); return plain; } return c;
  }
  const dataKey = r => copperOf(r) || r?.data, dataLength = r => { const c = copperOf(r);
    return c ? c.chars : typeof r?.data === "string" ? r.data.length : 0; }, hasData = r => !!copperOf(r) || typeof r?.data === "string";
  function sameData(a, b) {
    const ca = copperOf(a), cb = copperOf(b); if (!ca && !cb) return a.data === b.data;
    if (ca && cb) return ca === cb || ca.bytes === cb.bytes && ca.count === cb.count && ca.runs.length === cb.runs.length && ca.runs.every((r, i) => r === cb.runs[i] || r.key.split("~")[0] === cb.runs[i].key.split("~")[0] && sameRings(r, cb.runs[i]));
    let ta, tb; try { ta = table(a); tb = table(b); } catch { return false; } // silent: probe: unreadable regions are not equal
    return ta.bytes === tb.bytes && ta.n === tb.n && ta.runs.length === tb.runs.length && ta.runs.every((r, i) => r.key.split("~")[0] === tb.runs[i].key.split("~")[0]) && a.data === b.data;
  }
  function textOf(c) {
    let s = texts.get(c); if (s !== undefined) { texts.delete(c); texts.set(c, s); return s; }
    const all = new Uint8Array(c.bytes); let o = 0; for (const r of c.runs) { const u = storedBytes(r); all.set(u, o); o += u.length; }
    s = encode(all); texts.set(c, s); textChars += s.length;
    for (const [k, v] of texts) { if (textChars <= TEXT_BUDGET || k === c) break; texts.delete(k); textChars -= v.length; } return s;
  }
  function textDigest(c) {
    const head = "s" + 4 * Math.ceil(c.bytes / 3) + ":", T = globalThis.WaffleBase64.codes; let a = 2166136261 | 0, b = 5381, acc = 0, have = 0, ch = 0;
    for (let i = 0; i < head.length; i++) { ch = head.charCodeAt(i); a = Math.imul(a ^ ch, 16777619); b = Math.imul(b, 33) ^ ch; }
    for (const r of c.runs) for (let u = storedBytes(r), i = 0, m = u.length; i < m; i++) {
      acc = acc << 8 | u[i]; if (++have < 3) continue;
      for (let s = 18; s >= 0; s -= 6) { ch = T[acc >>> s & 63]; a = Math.imul(a ^ ch, 16777619); b = Math.imul(b, 33) ^ ch; }
      acc = 0; have = 0;
    }
    if (have) { acc <<= have === 1 ? 16 : 8;
      for (ch of [T[acc >>> 18 & 63], T[acc >>> 12 & 63], have === 2 ? T[acc >>> 6 & 63] : 61, 61]) { a = Math.imul(a ^ ch, 16777619);
        b = Math.imul(b, 33) ^ ch; } }
    return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
  }
  const fieldsOf = r => { const heldArcs = !!heldField(r, "arcs"), o = {}; for (const k of Object.keys(r)) o[k] = k === "data" || heldArcs && k === "arcs" ? null : r[k]; return o; };
  function textRuns(r) {
    let t; try { t = table(r); } catch { return []; } // silent: probe: unreadable text falls back to sending full region
    const arcs = Array.isArray(r.arcs) && r.arcs.length ? arcsByRun(r.arcs, t) : null; if (Array.isArray(r.arcs) && r.arcs.length && !arcs) return [];
    return t.runs.map((run, j) => { const a = arcs?.[j] || null, x = made({key: run.key, arcs: a, bytes: new Uint8Array(0), frame: null}); return {id: x.id, t, run, arcs: a}; });
  }
  function runLookup(regions) {
    const at = new Map();
    for (const r of regions || []) { const c = copperOf(r); if (c) for (const run of c.runs) at.set(run.id, run);
      else for (const x of textRuns(r)) if (!at.has(x.id)) at.set(x.id, {region: r, ...x}); }
    return id => { const x = at.get(id); if (!x || x.bytes) return x || null;
      const [bytes, shift] = sliceBytes(x.region, x.run.b0, x.run.b1), run = intern(runOf(bytes, x.t, x.run, x.arcs, shift));
      at.set(id, run); return run; };
  }
  const runIds = regions => { const ids = new Set(); for (const r of regions || []) { const c = copperOf(r); for (const x of c ? c.runs : textRuns(r)) ids.add(x.id); } return ids; };
  function fromRuns(fields, ids, runs, lookup) {
    const list = []; let arcs = false;
    for (const id of ids) { const s = runs?.get(id), run = s ? intern(made({key: s.key, bytes: s.bytes, frame: s.frame || null, n: s.n, h1: s.h1, h2: s.h2, at: s.at, arcs: s.arcs || null})) : lookup?.(id);
      if (!run) return null; arcs ||= !!run.arcs; list.push(run); }
    const o = {...fields}, c = copperFor(list, fields.count, arcs); return arcs && fields.arcs === null ? withCopper(o, c) : withCopper(o, c, "data");
  }
  const runMessage = r => ({id: r.id, key: r.key, bytes: r.bytes, frame: r.frame, n: r.n, h1: r.h1, h2: r.h2, at: r.at, arcs: r.arcs});
  const runRecord = r => ({id: r.id, key: r.key, bytes: storedBytes(r), n: r.n, h1: r.h1, h2: r.h2, at: r.at, arcs: r.arcs});
  const copperRuns = c => c.runs, copperBytes = c => c ? c.size : 0, copperRunSizes = (c, visit) => { if (c) for (const r of c.runs) visit(r, r.size); };
  const arcsText = joinArcs, runsOf = r => table(r).runs;
  const copperDelta = (a, b) => { if (!a) return 0; const list = (Array.isArray(b) ? b : [b]).filter(Boolean);
    if (!list.length) return a.size; const have = new Set(); for (const c of list) for (const r of c.runs) have.add(r);
    let n = 0; for (const r of a.runs) if (!have.has(r)) n += r.size; return n; };
  const copperText = records => { let n = 0; for (const r of records) n += r.bytes.length;
    const all = new Uint8Array(n); let o = 0; for (const r of records) { all.set(r.bytes, o);
      o += r.bytes.length; } return encode(all); };

  // ---- decoding, caching, edge bands & contour arcs ----
  function decodeRun(bytes, t, run, base = 0, frame = null) {
    const view = viewOf(bytes), rings = [], boxes = new Float64Array(4 * (run.k1 - run.k0)); let vertices = 0;
    for (let k = run.k0; k < run.k1; k++) {
      let c = t.at[k] - base; const n = frame ? (t.at[k + 1] - t.at[k] - 4) / 16 : view.getUint32(c, true), xy = new Float64Array(2 * n); c += 4;
      if (n < 3 || !frame && c + 16 * n > bytes.length) throw Error("Invalid pour vertex count.");
      if (frame) { gridRing(view, k - run.k0, n, xy); gridMm(xy, n, frame); }
      const b = [Infinity, Infinity, -Infinity, -Infinity];
      for (let i = 0; i < n; i++) {
        const x = frame ? xy[2 * i] : view.getFloat64(c, true) * unit, y = frame ? xy[2 * i + 1] : -view.getFloat64(c + 8, true) * unit; c += 16;
        if (!Number.isFinite(x + y) || Math.max(Math.abs(x), Math.abs(y)) > 1e8) throw Error("Invalid pour vertex.");
        xy[2 * i] = x; xy[2 * i + 1] = y; addXY(b, x, y);
      }
      boxes.set(b, 4 * (k - run.k0)); rings.push(xy); vertices += n;
    }
    return {rings, boxes, vertices, path: null, lod: [], run: null, used: 0};
  }
  const ringsOf = e => { e.rings ??= decodeRun(e.run.bytes, e.run, {k0: 0, k1: e.run.n}, 0, e.run.frame).rings; e.used = Date.now(); if (e.run) ringsLater(); return e.rings; };
  function ringsLater() {
    if (ringTimer || typeof setTimeout !== "function") return;
    ringTimer = setTimeout(() => {
      ringTimer = null; const old = Date.now() - RING_AGE; let more = false;
      for (const [e, ref] of recent) if (e.used <= old) { recent.delete(e); const r = ref.deref(); if (r && decoded.get(r) === e) decoded.delete(r); } else more = true;
      for (const e of runCache.values()) if (e.run && e.rings) { if (e.used <= old) e.rings = null; else more = true; }
      if (more) ringsLater();
    }, RING_AGE); ringTimer?.unref?.();
  }
  function storedRings(r) {
    const c = copperOf(r); if (!c) return null;
    const views = c.runs.map(x => viewOf(x.bytes)), count = c.runs.reduce((n, x) => n + x.n, 0);
    const start = new Int32Array(count + 1), at = new Int32Array(count), frames = c.runs.map(x => x.frame), of = new (views.length <= 65536 ? Uint16Array : Int32Array)(count);
    for (let j = 0, z = 0; j < views.length; j++) for (let k = 0, run = c.runs[j]; k < run.n; k++, z++) {
      const n = (run.at[k + 1] - run.at[k] - 4) / 16; if (n < 3 || !run.frame && views[j].getUint32(run.at[k], true) !== n) return null;
      start[z + 1] = start[z] + n + 1; at[z] = run.frame ? k : run.at[k] + 4; of[z] = j;
    }
    const near = new (count <= 65536 ? Uint16Array : Int32Array)((start[count] >> 5) + 1);
    for (let i = 0, k = 0; i < near.length; i++) { while (k + 1 < count && start[k + 1] <= i << 5) k++; near[i] = k; }
    function ring(z, out) {
      const view = views[of[z]], n = start[z + 1] - start[z] - 1, frame = frames[of[z]];
      if (frame) { gridRing(view, at[z], n, out);
        gridMm(out, n, frame); } else for (let i = 0, o = at[z]; i < n; i++, o += 16) { out[2 * i] = view.getFloat64(o, true) * unit;
        out[2 * i + 1] = -view.getFloat64(o + 8, true) * unit; }
      out[2 * n] = out[0]; out[2 * n + 1] = out[1]; return n;
    }
    function edge(e, out) {
      let z = near[e >> 5]; while (start[z + 1] <= e) z++; const view = views[of[z]], frame = frames[of[z]];
      if (frame) { const i = e - start[z]; gridPoint(view, at[z], i, out, 0); gridPoint(view, at[z], e + 2 === start[z + 1] ? 0 : i + 1, out, 2); gridMm(out, 2, frame); return; }
      const o = at[z] + 16 * (e - start[z]), p = e + 2 === start[z + 1] ? at[z] : o + 16;
      out[0] = view.getFloat64(o, true) * unit; out[1] = -view.getFloat64(o + 8, true) * unit; out[2] = view.getFloat64(p, true) * unit; out[3] = -view.getFloat64(p + 8, true) * unit;
    }
    return {count, start, ring, edge};
  }
  const runEntry = key => { const e = runCache.get(key); if (e) { runCache.delete(key); runCache.set(key, e); } return e || null; };
  const dropRun = (key, e) => { runCache.delete(key); runVertices -= e.vertices; e.gone = true; for (const fn of runDropHooks) fn(e); };
  const keepRun = (key, e) => { runCache.set(key, e); runVertices += e.vertices; for (const [k, x] of runCache) { if (runVertices <= RUN_BUDGET) break; if (x !== e) dropRun(k, x); } };
  function decodeRunSlice(r, t, run, bytes) {
    if (run.run) { const e = decodeRun(run.run.bytes, t, run, run.b0, run.run.frame); e.run = run.run; e.used = Date.now(); ringsLater(); return e; }
    if (bytes) return decodeRun(bytes, t, run);
    const [raw, shift] = sliceBytes(r, run.b0, run.b1); return decodeRun(raw, t, run, shift);
  }
  function runEntries(r) {
    const known = tables.get(r), t = known && sameGeometry(known, r) ? known : null, bytes = !t && !copperOf(r) ? decode(r.data) : null, tab = t || table(r, bytes);
    const out = new Array(tab.runs.length), missing = []; let size = 0;
    for (let j = 0; j < tab.runs.length; j++) { const e = runEntry(tab.runs[j].key); out[j] = e; if (!e) { missing.push(j); size += tab.runs[j].b1 - tab.runs[j].b0; } }
    if (!missing.length) return out;
    const raw = bytes || (!tab.runs[0]?.run && size * 2 > tab.bytes ? decode(r.data) : null);
    for (const j of missing) { const e = decodeRunSlice(r, tab, tab.runs[j], raw); keepRun(tab.runs[j].key, e); out[j] = e; } return out;
  }
  const runEntryAt = (r, t, j) => { const run = t.runs[j], hit = runEntry(run.key); if (hit) return hit; const e = decodeRunSlice(r, t, run, null); keepRun(run.key, e); return e; };
  const cachedShare = r => { const t = tables.get(r); if (!t || !sameGeometry(t, r)) return 0;
    let have = 0; for (const run of t.runs) if (runCache.has(run.key)) have += run.b1 - run.b0;
    return t.bytes ? have / t.bytes : 1; };
  function contours(r) {
    const cached = decoded.get(r);
    if (cached && sameGeometry(cached, r)) { recent.delete(cached); recent.set(cached, cached.region); cached.used = Date.now(); return cached.rings; }
    if (cached) forgetDecoded(r);
    const rings = [], boxes = []; for (const e of runEntries(r)) { for (const xy of ringsOf(e)) rings.push(xy); boxes.push(e.boxes); }
    const entry = {rings, boxes, used: Date.now(), data: dataKey(r), ringCount: r.count, region: new WeakRef(r)};
    for (const [e, ref] of recent) if (!ref.deref()) recent.delete(e);
    decoded.set(r, entry); recent.set(entry, entry.region);
    for (const [e, ref] of recent) { if (recent.size <= DECODED_MAX) break; recent.delete(e); const x = ref.deref(); if (x && decoded.get(x) === e) decoded.delete(x); }
    return rings;
  }
  function ringBoxes(r) {
    contours(r); const e = decoded.get(r);
    if (!e.allBoxes) { let n = 0; for (const b of e.boxes) n += b.length; const all = new Float64Array(n);
      let o = 0; for (const b of e.boxes) { all.set(b, o); o += b.length; } e.allBoxes = all; }
    return e.allBoxes;
  }
  const eachRing = (r, visit) => { let k = 0;
    for (const e of runEntries(r)) for (let j = 0; 4 * j < e.boxes.length; j++) visit(k++, e.boxes.subarray(4 * j, 4 * j + 4), e.run || e, j, () => ringsOf(e)[j]); };
  function edgeBands(rings, height, bounds) {
    const count = rings.reduce((n, r) => n + (r.length >> 1), 0), contact = !!bounds, countY = Math.max(1, Math.min(4096, Math.ceil(Math.sqrt(count))));
    const y0 = contact ? bounds[1] : 0, h = contact ? Math.max(1e-6, (bounds[3] - y0) / countY) : height;
    const band = contact ? y => Math.min(countY - 1, Math.max(0, Math.floor((y - y0) / h))) : y => Math.floor(y / h);
    const edges = new Float64Array(5 * count), lists = new Map(), crosses = globalThis.WaffleGeometry.crosses; let edge = 0;
    for (const ring of rings) for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2, edge += 5) {
      const a = contact ? j : i, b = contact ? i : j, ax = ring[a], ay = ring[a + 1], bx = ring[b], by = ring[b + 1]; if (!contact && ay === by) continue;
      edges[edge] = ax; edges[edge + 1] = ay; edges[edge + 2] = bx; edges[edge + 3] = by; edges[edge + 4] = Math.max(ax, bx) + 1e-9 * (1 + Math.abs(ax) + Math.abs(bx));
      for (let k = band(Math.min(ay, by)), last = band(Math.max(ay, by)); k <= last; k++) { let row = lists.get(k); if (!row) lists.set(k, row = []); row.push(edge); }
    }
    if (!contact) for (const [id, row] of lists) lists.set(id, Int32Array.from(row).sort((a, b) => edges[b + 4] - edges[a + 4]));
    function inside(x, y) {
      if (contact && (x < bounds[0] || x > bounds[2] || y < bounds[1] || y > bounds[3])) return false;
      let odd = false; for (const e of lists.get(band(y)) || []) { if (!contact && edges[e + 4] < x) break; if (crosses(x, y, edges[e], edges[e + 1], edges[e + 2], edges[e + 3])) odd = !odd; }
      return odd;
    }
    return {inside, band, edges, lists};
  }
  // Arc runs grouped per ring as flat sorted tuples [first, last, cx, cy, ...] (last wins on duplicate first).
  // Reads directly from held copper runs without materialising region.arcs into a JS array.
  function arcRunsOf(region, ringCount) {
    const held = heldField(region, "arcs");
    if (held && !held.arcs) return null;
    const plain = held ? null : region.arcs;
    if (!held && (!plain || plain.length < 5)) return null;
    let runs = null, unsorted = null;
    const add = (ring, first, last, x, y) => {
      if (ring < 0 || ring >= ringCount || !Number.isInteger(ring) || !Number.isInteger(first) || !Number.isInteger(last) ||
          first < 0 || last - first < 2 || !Number.isFinite(x) || !Number.isFinite(y)) return;
      if (!runs) runs = new Array(ringCount);
      let m = runs[ring];
      if (!m) { runs[ring] = [first, last, x, y]; return; }
      const n = m.length, prev = m[n - 4];
      if (first > prev) { m.push(first, last, x, y); return; }
      if (first === prev) { m[n - 3] = last; m[n - 2] = x; m[n - 1] = y; return; }
      m.push(first, last, x, y);
      (unsorted ||= new Set()).add(ring);
    };
    if (held) {
      let base = 0;
      for (let r = 0; r < held.runs.length; r++) {
        const run = held.runs[r], a = run.arcs;
        if (a) for (let j = 0; j + 4 < a.length; j += 5) add(a[j] + base, a[j + 1], a[j + 2], a[j + 3], a[j + 4]);
        base += run.n;
      }
    } else for (let j = 0; j + 4 < plain.length; j += 5) add(plain[j], plain[j + 1], plain[j + 2], plain[j + 3], plain[j + 4]);
    if (unsorted) for (const ring of unsorted) {
      const m = runs[ring], count = m.length >> 2, order = new Array(count);
      for (let i = 0; i < count; i++) order[i] = i;
      order.sort((a, b) => m[a << 2] - m[b << 2] || a - b);
      const out = [];
      for (let i = 0; i < count; i++) {
        const o = order[i] << 2, first = m[o];
        if (out.length && out[out.length - 4] === first) {
          out[out.length - 3] = m[o + 1]; out[out.length - 2] = m[o + 2]; out[out.length - 1] = m[o + 3];
        } else out.push(first, m[o + 1], m[o + 2], m[o + 3]);
      }
      runs[ring] = out;
    }
    return runs;
  }
  const RAD = Math.PI / 180;
  function contourEdges(region, rings = contours(region)) {
    const runs = arcRunsOf(region, rings.length), out = new Array(rings.length);
    for (let ri = 0; ri < rings.length; ri++) {
      const ring = rings[ri], length = ring.length >> 1, marks = runs ? runs[ri] : null;
      if (!marks) {
        const edges = new Array(length);
        for (let i = 0; i < length; i++) {
          const i2 = i << 1, j2 = i + 1 < length ? i2 + 2 : 0;
          edges[i] = {kind: "line", a: [ring[i2], ring[i2 + 1]], b: [ring[j2], ring[j2 + 1]]};
        }
        out[ri] = edges;
        continue;
      }
      const edges = [], mlen = marks.length;
      let m = 0;
      for (let i = 0; i < length;) {
        while (m < mlen && marks[m] < i) m += 4;
        const i2 = i << 1, ax = ring[i2], ay = ring[i2 + 1];
        if (m < mlen && marks[m] === i) {
          const last = marks[m + 1];
          if (last <= length) {
            const b2 = last === length ? 0 : last << 1, bx = ring[b2], by = ring[b2 + 1];
            const dx = bx - ax, dy = by - ay, width = Math.hypot(dx, dy);
            if (width > 0) {
              const mx = (ax + bx) / 2, my = (ay + by) / 2, nx = -dy / width, ny = dx / width;
              const offset = (marks[m + 2] - mx) * nx + (marks[m + 3] - my) * ny;
              const cx = mx + offset * nx, cy = my + offset * ny, radius = Math.hypot(ax - cx, ay - cy);
              const start = Math.atan2(cy - ay, ax - cx) * 180 / Math.PI, end = Math.atan2(cy - by, bx - cx) * 180 / Math.PI;
              const mi2 = ((i + last) >> 1) << 1, mid = Math.atan2(cy - ring[mi2 + 1], ring[mi2] - cx) * 180 / Math.PI;
              const forward = (end - start + 360) % 360, sweep = ((mid - start + 360) % 360) <= forward ? forward : forward - 360;
              if (sweep && Math.abs(sweep) < 360) { edges.push({kind: "arc", center: [cx, cy], radius, start, sweep}); i = last; continue; }
            }
          }
        }
        const j2 = i + 1 < length ? i2 + 2 : 0;
        edges.push({kind: "line", a: [ax, ay], b: [ring[j2], ring[j2 + 1]]}); i++;
      }
      out[ri] = edges;
    }
    return out;
  }
  function* contourRingsSteps(region, tol, rings = contours(region), due = null) {
    const runs = arcRunsOf(region, rings.length);
    if (!runs) return rings;
    const out = rings.slice();
    let buf = new Float64Array(64);
    for (let ri = 0; ri < rings.length; ri++) {
      if (due && (ri & 127) === 127 && due()) yield;
      const marks = runs[ri];
      if (!marks) continue;
      const ring = rings[ri], length = ring.length >> 1, mlen = marks.length;
      let m = 0, pts = 0, ac = 0;
      for (let i = 0; i < length;) {
        while (m < mlen && marks[m] < i) m += 4;
        if (m >= mlen) { pts += length - i; break; }
        if (marks[m] > i) { const next = marks[m] < length ? marks[m] : length; pts += next - i; i = next; continue; }
        const last = marks[m + 1];
        if (last <= length) {
          const i2 = i << 1, ax = ring[i2], ay = ring[i2 + 1], b2 = last === length ? 0 : last << 1, bx = ring[b2], by = ring[b2 + 1];
          const dx = bx - ax, dy = by - ay, width = Math.hypot(dx, dy);
          if (width > 0) {
            const mx = (ax + bx) / 2, my = (ay + by) / 2, nx = -dy / width, ny = dx / width;
            const offset = (marks[m + 2] - mx) * nx + (marks[m + 3] - my) * ny;
            const cx = mx + offset * nx, cy = my + offset * ny, radius = Math.hypot(ax - cx, ay - cy);
            const start = Math.atan2(cy - ay, ax - cx) * 180 / Math.PI, end = Math.atan2(cy - by, bx - cx) * 180 / Math.PI;
            const mi2 = ((i + last) >> 1) << 1, mid = Math.atan2(cy - ring[mi2 + 1], ring[mi2] - cx) * 180 / Math.PI;
            const forward = (end - start + 360) % 360, sweep = ((mid - start + 360) % 360) <= forward ? forward : forward - 360;
            if (sweep && Math.abs(sweep) < 360) {
              const sw = sweep * RAD, step = radius > tol ? 2 * Math.acos(Math.max(-1, 1 - tol / radius)) : Math.PI / 2;
              const segs = radius > 0 ? Math.max(1, Math.min(256, Math.ceil(Math.abs(sw) / Math.max(step, 1e-3)))) : 1, o = ac * 8;
              if (o + 8 > buf.length) { const next = new Float64Array(buf.length * 2); next.set(buf); buf = next; }
              buf[o] = i; buf[o + 1] = last; buf[o + 2] = cx; buf[o + 3] = cy; buf[o + 4] = radius; buf[o + 5] = start * RAD; buf[o + 6] = sw; buf[o + 7] = segs;
              ac++; pts += segs; i = last; continue;
            }
          }
        }
        pts++; i++;
      }
      if (!ac) continue;
      const dst = new Float64Array(pts << 1);
      let k = 0, pos = 0;
      for (let a = 0; a < ac; a++) {
        const o = a * 8, ai = buf[o], last = buf[o + 1];
        if (ai > pos) { dst.set(ring.subarray(pos << 1, ai << 1), k); k += (ai - pos) << 1; }
        const cx = buf[o + 2], cy = buf[o + 3], r = buf[o + 4], a0 = buf[o + 5], sw = buf[o + 6], segs = buf[o + 7];
        for (let j = 0; j < segs; j++) { const ang = a0 + sw * (j / segs); dst[k++] = cx + r * Math.cos(ang); dst[k++] = cy - r * Math.sin(ang); }
        pos = last;
      }
      if (pos < length) dst.set(ring.subarray(pos << 1), k);
      out[ri] = dst;
    }
    return out;
  }
  const contourRings = (region, tol, rings = contours(region)) => drain(contourRingsSteps(region, tol, rings, null));
  const contourSegments = (r, rings) => contourEdges(r, rings).map(es => es.map(g => g.kind === "line" ? g : {kind: "arc", c: g.center, r: g.radius, start: g.start, end: g.start + g.sweep, ccw: g.sweep > 0}));
  const release = (prev, cur) => { if (!prev?.length) return; const keep = new Set(cur), drop = new Set(prev.filter(r => !keep.has(r)));
    for (const r of drop) forgetDecoded(r); for (const fn of releaseHooks) fn(drop); };

  // ---- incremental copper change diff ----
  const changeMemo = [], arcKeyOf = r => heldField(r, "arcs") || r.arcs;
  const listCopy = list => (list || []).map(r => ({r, d: dataKey(r), a: arcKeyOf(r), c: r.count, n: r.net, l: r.layer}));
  const unedited = x => x.d === dataKey(x.r) && x.a === arcKeyOf(x.r) && x.c === x.r.count && x.n === x.r.net && x.l === x.r.layer;
  const sameAs = (copy, list) => { list = list || []; return copy.length === list.length && copy.every((x, i) => x.r === list[i] && unedited(x)); };
  function copperChange(before, after) {
    for (const m of changeMemo) if (sameAs(m.b, before) && sameAs(m.a, after)) return m.result;
    const result = copperChangeOf(before, after); changeMemo.unshift({b: listCopy(before), a: listCopy(after), result}); if (changeMemo.length > 4) changeMemo.pop(); return result;
  }
  function copperChangeOf(before, after) {
    const key = r => (r.polygon ?? "") + "\u0000" + r.layer + "\u0000" + (r.net || ""), groups = new Map(), kept = new Set(before || []), fresh = [];
    const group = k => { let g = groups.get(k); if (!g) groups.set(k, g = {old: [], now: []}); return g; };
    const sameRegionArcs = (a, b) => {
      const ca = heldField(a, "arcs"), cb = heldField(b, "arcs");
      if (ca && cb) return ca === cb || !ca.arcs && !cb.arcs || ca.runs.length === cb.runs.length && ca.runs.every((r, i) => sameArcs(r.arcs, cb.runs[i].arcs));
      return !(ca ? ca.arcs : a.arcs?.length) && !(cb ? cb.arcs : b.arcs?.length) || !ca && !cb && sameArcs(a.arcs, b.arcs);
    };
    const regionMatchKey = (r, textOnly) => {
      if (textOnly) return r.count + "\u0000" + r.data;
      const c = copperOf(r);
      if (c) return c.count + ":" + c.bytes + ":" + c.runs.length + ":" + (c.runs[0] ? c.runs[0].key.split("~")[0] : "");
      try { const t = table(r); return t.n + ":" + t.bytes + ":" + t.runs.length + ":" + (t.runs[0] ? t.runs[0].key.split("~")[0] : ""); }
      catch { return "bad:" + r.count; } // silent: probe: unreadable region falls through to table() below
    };
    const flatBuckets = buckets => {
      const out = [];
      for (const b of buckets.values()) for (let i = 0; i < b.length; i++) out.push(b[i]);
      return out;
    };
    const buildOldBuckets = (g, source, textOnly) => {
      const buckets = new Map();
      for (let i = 0; i < source.length; i++) {
        const o = source[i], k = regionMatchKey(o, textOnly);
        let list = buckets.get(k);
        if (!list) buckets.set(k, list = []);
        list.push(o);
      }
      g.oldBuckets = buckets; g.textOnly = textOnly;
    };
    for (const r of after || []) if (kept.has(r)) kept.delete(r); else fresh.push(r);
    for (const r of kept) group(key(r)).old.push(r);
    for (const r of fresh) {
      const g = group(key(r));
      if (!g.old.length) { g.now.push(r); continue; }
      if (!g.oldBuckets) buildOldBuckets(g, g.old, !copperOf(r) && g.old.every(o => !copperOf(o)));
      else if (g.textOnly && copperOf(r)) buildOldBuckets(g, flatBuckets(g.oldBuckets), false);
      const bk = regionMatchKey(r, g.textOnly), bucket = g.oldBuckets.get(bk);
      let hit = -1;
      if (bucket) for (let bi = 0; bi < bucket.length; bi++) {
        const o = bucket[bi];
        if (o.count === r.count && sameData(o, r) && sameRegionArcs(o, r)) { hit = bi; break; }
      }
      if (hit >= 0) {
        bucket[hit] = bucket[bucket.length - 1]; bucket.pop();
        if (!bucket.length) g.oldBuckets.delete(bk);
      } else g.now.push(r);
    }
    const changes = [], sameRing = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
    const arcsByRing = (r, run) => {
      const held = !!(heldField(r, "arcs") && run.run), out = new Map(), a = held ? run.run.arcs : r.arcs;
      if (a?.length) for (let j = 0; j + 4 < a.length; j += 5) { const ri = held ? run.k0 + a[j] : a[j];
        if (held || ri >= run.k0 && ri < run.k1) { let l = out.get(ri); if (!l) out.set(ri, l = []);
          l.push(a[j + 1], a[j + 2], a[j + 3], a[j + 4]); } }
      return out;
    };
    const tally = (m, id, v) => { const h = m.get(id); if (h && h.side !== v.side && h.n) { if (!--h.n) m.delete(id); } else if (h && h.side === v.side) h.n++; else m.set(id, v); };
    for (const g of groups.values()) {
      const oldList = g.oldBuckets ? flatBuckets(g.oldBuckets) : g.old;
      if (!oldList.length && !g.now.length) continue;
      const rings = new Map();
      try {
        const runs = new Map();
        for (const [list, side] of [[oldList, 0], [g.now, 1]]) for (const r of list) {
          const t = table(r), heldArcs = !!heldField(r, "arcs"), plainArcs = !heldArcs && r.arcs?.length ? r.arcs : null;
          t.runs.forEach((run, j) => {
            const rk = heldArcs && run.run ? run.run.id : (plainArcs ? run.key + "@" + j + "#" + side : run.key);
            let pair = runs.get(rk); if (!pair) runs.set(rk, pair = [[], []]);
            if (pair[1 - side].length) pair[1 - side].pop(); else pair[side].push({side, r, t, run, j});
          });
        }
        for (const pair of runs.values()) for (const sideList of pair) for (const {side, r, t, run, j} of sideList) {
          const stored = ringsOf(runEntryAt(r, t, j)), byRing = arcsByRing(r, run);
          for (let k = run.k0; k < run.k1; k++) {
            const h = t.h1[k] + ":" + t.h2[k], role = k ? 1 : 0, ring = stored[k - run.k0], rArcs = byRing.get(k) || null;
            let pairR = rings.get(h); if (!pairR) rings.set(h, pairR = [[], []]);
            const opp = pairR[1 - side];
            let twin = -1;
            for (let oi = 0; oi < opp.length; oi++) { const x = opp[oi]; if (x.role === role && sameRing(x.ring, ring) && sameArcs(x.arcs, rArcs)) { twin = oi; break; } }
            if (twin >= 0) { opp[twin] = opp[opp.length - 1]; opp.pop(); } else pairR[side].push({side, role, ring, arcs: rArcs, n: ring.length >> 1});
          }
        }
      } catch { return null; } // silent: probe: unreadable region makes change unknown
      const edges = new Map(), arcEdges = new Map();
      for (const pairR of rings.values()) for (const l of pairR) for (const {role, side, ring, arcs: rArcs, n} of l) {
        for (let i = 0; i < n; i++) { const j = (i + 1) % n, e = [ring[2 * i], ring[2 * i + 1], ring[2 * j], ring[2 * j + 1]]; tally(edges, role + ":" + e.join(","), {e, side, n: 1}); }
        if (rArcs) for (let j = 0; j + 3 < rArcs.length; j += 4) { const i0 = rArcs[j] % n, i1 = rArcs[j + 1] % n, cx = rArcs[j + 2], cy = rArcs[j + 3], ax = ring[2 * i0], ay = ring[2 * i0 + 1];
          tally(arcEdges, role + ":" + ax + "," + ay + "," + ring[2 * i1] + "," + ring[2 * i1 + 1] + "," + cx + "," + cy, {ax, ay, cx, cy, side, n: 1}); }
      }
      if (!edges.size && !arcEdges.size) continue;
      const sample = g.now[0] || oldList[0], out = {polygon: sample.polygon ?? null, layer: sample.layer, net: sample.net || "", boxes: [], rings: []};
      for (const pairR of rings.values()) for (const l of pairR) for (const {ring} of l) { const b = [Infinity, Infinity, -Infinity, -Infinity];
        for (let i = 0; i < ring.length; i += 2) addXY(b, ring[i], ring[i + 1]); out.rings.push(b); }
      for (const {ax, ay, cx, cy} of arcEdges.values()) { const rad = Math.hypot(ax - cx, ay - cy); out.boxes.push([cx - rad, cy - rad, cx + rad, cy + rad]); }
      changes.push(out); if (!edges.size) continue;
      if (edges.size > 20000) { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const {e} of edges.values()) addEdge(b, e); out.boxes.push(b); continue; }
      const parent = new Map(), find = v => { let r = v; while (parent.get(r) !== r) r = parent.get(r);
        while (parent.get(v) !== r) { const nx = parent.get(v); parent.set(v, r); v = nx; } return r; };
      const vertex = (x, y) => { const id = x + "," + y; if (!parent.has(id)) parent.set(id, id); return id; };
      const list = [...edges.values()].map(({e}) => { const a = vertex(e[0], e[1]), b = vertex(e[2], e[3]), ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); return {e, a}; }), boxes = new Map();
      for (const {e, a} of list) { const r = find(a), b = boxes.get(r) || [Infinity, Infinity, -Infinity, -Infinity]; addEdge(b, e); boxes.set(r, b); }
      out.boxes.push(...boxes.values());
    }
    return {changes, same: !changes.length};
  }
  function holdsAny(r, [x0, y0, x1, y1], at, runsIn) {
    const {pouredCopper, inFlatRing} = globalThis.WaffleGeometry, meets = (a, b, c, d) => a <= x1 && c >= x0 && b <= y1 && d >= y0; let covered = false;
    for (const q of pouredCopper(api, r).each(meets)) {
      if (!q) continue;
      for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2)
        if (meets(Math.min(q[i], q[j]), Math.min(q[i + 1], q[j + 1]), Math.max(q[i], q[j]), Math.max(q[i + 1], q[j + 1])) && runsIn([q[j], q[j + 1]], [q[i], q[i + 1]])) return true;
      if (inFlatRing(at[0], at[1], q)) covered = !covered;
    }
    return covered;
  }
  const cached = r => { const e = decoded.get(r); return !!e && sameGeometry(e, r) || cachedShare(r) === 1; };
  const pourIndexOf = p => Number.isFinite(+p.pourIndex) ? +p.pourIndex : Number.isFinite(+p.priority) ? +p.priority : 0;
  const pourOrder = doc => globalThis.WafflePackedBoard.ofKind(doc.items || [], "polygon").filter(i => !i.cutout).sort((a, b) => pourIndexOf(a) - pourIndexOf(b));
  // -------------------------------------------------------------- settings of a pour
  const DEFAULTS=Object.freeze({
    name:"",layer:"Top",net:"",clearance:null,pourOverSameNet:true,removeDeadCopper:true,
    connectStyle:"relief",viaConnectStyle:"direct",reliefConductorWidth:.254,reliefEntries:4,
    reliefAirGap:.254,reliefAngle:90,minPrimLength:.0762,arcApproximation:.0127,
    islandAreaThreshold:0,boardClearance:0,pourIndex:0,cutout:false,shelved:false,
    fillMode:"solid",hatchPitch:.5,hatchWidth:.15,hatchAngle:45
  });
  const SETTINGS=Object.keys(DEFAULTS);
  const STYLES=["relief","direct","none","auto"],FIXED=["relief","direct","none"];
  const outlineOf=p=>{const points=p?.points;return Array.isArray(points)?points:Array.isArray(p?.outline)?p.outline:[];};
  function settings(p){
    const s={id:p.id,kind:"polygon"};
    for(const k of SETTINGS)s[k]=p[k]??DEFAULTS[k];
    s.pourIndex=pourIndexOf(p);
    s.net=typeof s.net==="string"?s.net:"";
    s.connectStyle=STYLES.includes(s.connectStyle)?s.connectStyle:"relief";
    s.viaConnectStyle=STYLES.includes(s.viaConnectStyle)?s.viaConnectStyle:"direct";
    s.connectOverrides={};
    if(p.connectOverrides&&typeof p.connectOverrides==="object")for(const [k,v] of Object.entries(p.connectOverrides))if(FIXED.includes(v))s.connectOverrides[k]=v;
    s.reliefEntries=+s.reliefEntries===2?2:4;
    s.reliefAngle=+s.reliefAngle===45?45:90;
    s.fillMode=s.fillMode==="hatched"||s.fillMode==="outline"?s.fillMode:"solid";
    // Remove Necks When Copper Width Less Than (Altium): mm, absent when off. Only set values enter
    // the settings (and so the pour signature), so pours without it keep their signatures.
    if(Number.isFinite(+p.neckWidth)&&+p.neckWidth>0)s.neckWidth=Math.min(5,+p.neckWidth);
    s.hatchPitch=Number.isFinite(+s.hatchPitch)&&+s.hatchPitch>0?+s.hatchPitch:DEFAULTS.hatchPitch;
    s.hatchWidth=Number.isFinite(+s.hatchWidth)&&+s.hatchWidth>0&&+s.hatchWidth<s.hatchPitch?+s.hatchWidth:Math.min(DEFAULTS.hatchWidth,s.hatchPitch/2);
    s.hatchAngle=+s.hatchAngle===0?0:+s.hatchAngle===90?90:45;
    for(const k of ["reliefConductorWidth","reliefAirGap","minPrimLength","islandAreaThreshold","boardClearance"])
      s[k]=Number.isFinite(+s[k])&&+s[k]>=0?+s[k]:DEFAULTS[k];
    s.arcApproximation=Number.isFinite(+s.arcApproximation)&&+s.arcApproximation>0?Math.max(.0005,+s.arcApproximation):DEFAULTS.arcApproximation;
    s.clearance=s.clearance!=null&&Number.isFinite(+s.clearance)&&+s.clearance>=0?+s.clearance:null;
    // (as neckWidth: only a set value enters the pour signature)
    if(s.clearance!=null&&p.clearanceMode==="minimum")s.clearanceMode="minimum";
    if(p.powerPlane)s.powerPlane=p.powerPlane;
    s.outline=outlineOf(p);
    return s;
  }
  // ---- region contact & linked-pour predicates (shared by connectivity and same-net pour anchoring) ----
  function flatPointInRegion(x, y, rings) {
    const inFlat = globalThis.WaffleGeometry.inFlatRing;
    if (!rings?.length || !inFlat(x, y, rings[0])) return false;
    for (let k = 1; k < rings.length; k++) if (inFlat(x, y, rings[k])) return false;
    return true;
  }
  function contoursTouch(ringsA, boxA, ringsB, boxB, tol = 0.002) {
    if (!ringsA?.length || !ringsB?.length) return false;
    if (boxA[0] - tol > boxB[2] || boxA[2] + tol < boxB[0] || boxA[1] - tol > boxB[3] || boxA[3] + tol < boxB[1]) return false;
    const a0 = ringsA[0], b0 = ringsB[0];
    if (a0.length < 6 || b0.length < 6) return false;
    const ax = a0[0], ay = a0[1];
    if (ax >= boxB[0] && ax <= boxB[2] && ay >= boxB[1] && ay <= boxB[3] && flatPointInRegion(ax, ay, ringsB)) return true;
    const bx = b0[0], by = b0[1];
    if (bx >= boxA[0] && bx <= boxA[2] && by >= boxA[1] && by <= boxA[3] && flatPointInRegion(bx, by, ringsA)) return true;
    const ix0 = Math.max(boxA[0], boxB[0]) - tol, iy0 = Math.max(boxA[1], boxB[1]) - tol;
    const ix1 = Math.min(boxA[2], boxB[2]) + tol, iy1 = Math.min(boxA[3], boxB[3]) + tol;
    const collect = rs => {
      const out = [];
      for (let ri = 0; ri < rs.length; ri++) {
        const g = rs[ri], len = g.length;
        if (len < 6) continue;
        let x1 = g[len - 2], y1 = g[len - 1];
        for (let i = 0; i < len; i += 2) {
          const x2 = g[i], y2 = g[i + 1];
          const loX = x1 < x2 ? x1 : x2, hiX = x1 < x2 ? x2 : x1;
          const loY = y1 < y2 ? y1 : y2, hiY = y1 < y2 ? y2 : y1;
          if (hiX >= ix0 && loX <= ix1 && hiY >= iy0 && loY <= iy1) out.push(loX, loY, hiX, hiY, x1, y1, x2, y2);
          x1 = x2; y1 = y2;
        }
      }
      return out;
    };
    const ea = collect(ringsA), eb = collect(ringsB);
    const na = ea.length >> 3, nb = eb.length >> 3;
    if (!na || !nb) return false;
    const tol2 = tol * tol, segDist2 = globalThis.WaffleGeometry.segmentDistanceSquared;
    const hit = (i, j) => eb[j + 1] <= ea[i + 3] + tol && eb[j + 3] >= ea[i + 1] - tol &&
      segDist2(ea[i + 4], ea[i + 5], ea[i + 6], ea[i + 7], eb[j + 4], eb[j + 5], eb[j + 6], eb[j + 7]) <= tol2;
    if (na * nb <= 256) {
      for (let i = 0; i < ea.length; i += 8) {
        const ax0 = ea[i] - tol, ax1 = ea[i + 2] + tol;
        for (let j = 0; j < eb.length; j += 8) {
          if (eb[j] <= ax1 && eb[j + 2] >= ax0 && hit(i, j)) return true;
        }
      }
      return false;
    }
    const ordA = new Int32Array(na), ordB = new Int32Array(nb);
    for (let i = 0; i < na; i++) ordA[i] = i << 3;
    for (let j = 0; j < nb; j++) ordB[j] = j << 3;
    ordA.sort((p, q) => ea[p] - ea[q]);
    ordB.sort((p, q) => eb[p] - eb[q]);
    const actA = [], actB = [];
    let ia = 0, ib = 0;
    while (ia < na || ib < nb) {
      const takeA = ib >= nb || (ia < na && ea[ordA[ia]] <= eb[ordB[ib]]);
      if (takeA) {
        const i = ordA[ia++], cut = ea[i] - tol;
        let w = 0;
        for (let k = 0; k < actB.length; k++) {
          const j = actB[k];
          if (eb[j + 2] < cut) continue;
          actB[w++] = j;
          if (hit(i, j)) return true;
        }
        actB.length = w;
        actA.push(i);
      } else {
        const j = ordB[ib++], cut = eb[j] - tol;
        let w = 0;
        for (let k = 0; k < actA.length; k++) {
          const i = actA[k];
          if (ea[i + 2] < cut) continue;
          actA[w++] = i;
          if (hit(i, j)) return true;
        }
        actA.length = w;
        actB.push(j);
      }
    }
    return false;
  }
  const contoursOf = (r, cache) => {
    if (cache?.has(r)) return cache.get(r);
    let c = null;
    try { c = contours(r); } catch { c = null; } // silent: probe: skip unreadable stored contour
    if (cache) cache.set(r, c);
    return c;
  };
  function regionsTouch(a, b, tol = 0.002, cache = null) {
    if (!a || !b || !Array.isArray(a.bounds) || !Array.isArray(b.bounds)) return false;
    const ba = a.bounds, bb = b.bounds;
    if (ba[0] - tol > bb[2] || ba[2] + tol < bb[0] || ba[1] - tol > bb[3] || ba[3] + tol < bb[1]) return false;
    const ca = contoursOf(a, cache), cb = contoursOf(b, cache);
    return !!ca && !!cb && contoursTouch(ca, ba, cb, bb, tol);
  }
  // True when stored pour regions can join at least two copper entities: either one island has
  // >= 2 links, or >= 2 islands on the same (layer, net) each link at least one entity.
  function hasLinkedPours(regions) {
    if (!Array.isArray(regions) || !regions.length) return false;
    let byLayerNet = null;
    for (let i = 0; i < regions.length; i++) {
      const r = regions[i], n = r?.links?.length || 0;
      if (n > 1) return true;
      if (r?.net && r.layer) {
        const k = r.layer + "\u0000" + r.net;
        const prev = (byLayerNet ||= new Map()).get(k) || 0;
        const next = prev + (n > 0 ? 1 : 0);
        if (next > 1) return true;
        if (next !== prev) byLayerNet.set(k, next);
      }
    }
    return false;
  }
  const api = {settings, DEFAULTS, SETTINGS, STYLES, FIXED, outlineOf, regionFromBytes, numberDigits, signalScope, signScopeLayers, measuredCopper, signature, signatureSteps, textDigest, artworkSignature, heldArtwork, matchesSignature, heldStamp, heldStampSteps, storeSignature, keepSigned, contours, storedRings, edgeBands, contourEdges, contourSegments, contourRings, contourRingsSteps, nativeContours, contoursTouch, regionsTouch, hasLinkedPours, warm, release, region, regionLike, regionAgain, copperChange, pourIndexOf, pourOrder,
    table, runsOf, ringBoxes, eachRing, holdsAny, cached, copperOf, withCopper, isCopper, heldField, heldFields, dataKey, sameData, dataLength, hasData, fieldsOf, runLookup, runIds, fromRuns, runMessage, runRecord, copperRuns, copperArcs, copperBytes, copperRunSizes, copperDelta, copperText, arcsText,
    runEntries, ringsOf, sameGeometry, verticesOf, listCopy, unedited, forEachCachedRun, onRunDrop, onRelease, setWarm, setPainter, painter, setProjectProvider, setSourceScopeProvider, setDisplaySlot, displaySlot, setPaintStats,
    runStats: () => ({runs: runCache.size, vertices: runVertices, ...(paintStatsHook ? paintStatsHook() : {pathVertices: 0, lodVertices: 0, regionPaths: 0})})};
  return api;
})();
if (typeof module !== "undefined") module.exports = globalThis.WafflePCBPours;
