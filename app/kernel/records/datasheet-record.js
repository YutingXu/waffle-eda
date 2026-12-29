"use strict";
// Datasheet record validation, HTTPS URL canonicalization, and fragment resolution.
globalThis.WaffleDatasheetRecord = (() => {
  const hash = /^[0-9a-f]{64}$/, uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const keys = (v, fs) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(k => fs.includes(k));
  const num = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi, pageNumber = n => num(n, 1, 100000);
  const str = (s, max) => typeof s === "string" && !!s.trim() && [...s].length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s);
  const point = p => Array.isArray(p) && p.length === 2 && p.every(n => num(n, 0, 1000000));
  const region = r => Array.isArray(r) && r.length === 4 && r.every(n => num(n, 0, 1000000)) && r[0] < r[2] && r[1] < r[3];
  const ipv4 = h => { const ps = h.split("."); return ps.length === 4 && ps.every(p => /^(0|[1-9][0-9]{0,2})$/.test(p) && +p <= 255) ? ps.map(Number) : null; };
  function ipv6(host) {
    let body = host.slice(1, -1);
    if (body.includes(".")) { const at = body.lastIndexOf(":"), t = ipv4(body.slice(at + 1)); if (at < 0 || !t) return null; body = body.slice(0, at + 1) + [256 * t[0] + t[1], 256 * t[2] + t[3]].map(n => n.toString(16)).join(":"); }
    const halves = body.split("::"); if (halves.length > 2) return null;
    const [L, R = []] = halves.map(p => (p ? p.split(":") : [])), miss = 8 - L.length - R.length;
    if ((halves.length === 1 ? miss !== 0 : miss < 1) || ![...L, ...R].every(p => /^[a-f0-9]{1,4}$/i.test(p))) return null;
    const g = [...L, ...Array(miss).fill("0"), ...R].map(p => Number.parseInt(p, 16).toString(16));
    let best = 0, count = 1;
    for (let at = 0; at < g.length;) { if (g[at] !== "0") { at++; continue; } let end = at + 1; while (g[end] === "0") end++; if (end - at > count) { best = at; count = end - at; } at = end; }
    return count > 1 ? "[" + g.slice(0, best).join(":") + "::" + g.slice(best + count).join(":") + "]" : "[" + g.join(":") + "]";
  }
  function canonicalPath(path) {
    const ps = path.slice(1).split("/"), out = [];
    for (let i = 0; i < ps.length; i++) { const d = ps[i].replace(/%2e/gi, "."); if (d === "..") out.pop(); if (d !== "." && d !== "..") out.push(ps[i]); else if (i === ps.length - 1) out.push(""); }
    return "/" + out.join("/");
  }
  function safeURL(value) {
    if (!str(value, 2048)) return null;
    const src = value.trim(); if (/[#\\\u0000-\u0020\u007f]/u.test(src)) return null;
    const m = /^https:\/\/(\[[a-f0-9:.]+\]|[a-z0-9._~-]+)(?::([0-9]{1,5}))?(\/[^?]*)?(\?.*)?$/i.exec(src);
    if (!m) return null;
    let [, host, port, path = "/", query = ""] = m; host = host.toLowerCase();
    if (host.startsWith("[")) host = ipv6(host);
    else { const ls = host.replace(/\.$/, "").split("."); if (ls.some(l => !l) || /^([0-9]+|0x[0-9a-f]*)$/.test(ls.at(-1)) && (!ipv4(host) || host.endsWith("."))) return null; }
    if (!host || +port > 65535) return null;
    const enc = (part, re) => part.replace(re, ch => (ch.charCodeAt(0) <= 127 ? "%" + ch.charCodeAt(0).toString(16).toUpperCase() : encodeURIComponent(ch)));
    try { path = enc(canonicalPath(path), /["<>`{}^\u0080-\u{10ffff}]/gu); query = enc(query, /["'<>\u0080-\u{10ffff}]/gu); }
    catch { /* silent: probe (unpaired UTF-16 surrogate in URL) */ return null; }
    const url = "https://" + host + (port !== undefined && +port !== 443 ? ":" + Number(port) : "") + path + query;
    return url.length <= 2048 ? url : null;
  }
  const pdfHeader = b => { const a = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0; return b[a] === 37 && b[a + 1] === 80 && b[a + 2] === 68 && b[a + 3] === 70 && b[a + 4] === 45; };
  const validateReference = ref => keys(ref, ["sha256", "byteLength", "title", "version", "sourceURL", "pageCount", "asset"]) &&
    typeof ref.sha256 === "string" && hash.test(ref.sha256) && num(ref.byteLength, 1, 128 * 1024 ** 2) && str(ref.title, 255) &&
    (ref.version === undefined || str(ref.version, 96)) && (ref.sourceURL === undefined || safeURL(ref.sourceURL) === ref.sourceURL) &&
    (ref.pageCount === undefined || pageNumber(ref.pageCount)) &&
    (ref.asset === undefined || keys(ref.asset, ["sha256", "byteLength", "mediaType"]) && ref.asset.sha256 === ref.sha256 && ref.asset.byteLength === ref.byteLength && ref.asset.mediaType === "application/pdf");
  const validateAnnotation = row => keys(row, ["datasheetId", "page", "region", "type", "text", "points"]) && typeof row.datasheetId === "string" && uuid.test(row.datasheetId) && pageNumber(row.page) && region(row.region) &&
    (row.type === "note" ? row.points === undefined && str(row.text, 8192) : row.type === "ink" ? row.text === undefined && Array.isArray(row.points) && num(row.points.length, 2, 4096) && row.points.every(point) : row.type === "highlight" && row.points === undefined && row.text === undefined);
  const resolveFragment = (project, base, {page}) => {
    const ref = project?.datasheets?.find(r => r.id === base.objectId);
    return !ref || !pageNumber(page) || ref.pageCount !== undefined && page > ref.pageCount ? null : {datasheetId: ref.id, page, pageCount: ref.pageCount ?? null, verification: ref.pageCount === undefined ? "unopened" : "known"};
  };
  return Object.freeze({validateReference, validateAnnotation, resolveFragment, safeURL, pageNumber, pdfHeader});
})();
