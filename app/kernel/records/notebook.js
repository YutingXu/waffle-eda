"use strict";
if (!globalThis.WaffleKernelHost && typeof require === "function") require("../trace/kernel-host.js");
// Pure display-only notebook projections & descriptor registry (app/kernel/records/notebook.js).
globalThis.WaffleNotebook = (() => {
  const Host = globalThis.WaffleKernelHost, plain = Host.isPlain, tokens = new WeakMap(), providers = new Map();
  const projectToken = p => (!p ? null : (tokens.has(p) || tokens.set(p, globalThis.Waffle.id()), tokens.get(p)));
  const styles = ["paragraph", "h1", "h2", "h3", "bullet", "number", "check"], fonts = ["sans", "serif", "mono", "hand"], color = v => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
  const safeURL = v => { if (typeof v !== "string" || v.length > 4096) return ""; if (v.startsWith("waffle:")) return globalThis.WaffleLinkRecord?.parse(v) ? v : ""; try { return ["https:", "http:", "mailto:"].includes(new URL(v).protocol) ? v : ""; } catch { /* silent: probe (invalid URL syntax) */ return ""; } };
  function validate(body) {
    if (!plain(body) || !Array.isArray(body.blocks) || !body.blocks.length || body.blocks.length > 4096) return false;
    const f = body.font;
    if (f != null && !fonts.includes(f) && !(plain(f) && ((f.source === "system" && typeof f.family === "string" && /^[\p{L}\p{N} ._-]{1,80}$/u.test(f.family)) || (f.source === "asset" && /^[a-f0-9]{64}$/.test(f.assetRef?.sha256) && f.assetRef?.mediaType === "font/ttf" && Number.isSafeInteger(f.assetRef?.byteLength) && f.assetRef.byteLength > 0 && f.assetRef.byteLength <= 8e6 && f.license === "OFL-1.1")))) return false;
    let runs = 0, chars = 0;
    for (const b of body.blocks) {
      if (!plain(b) || !styles.includes(b.style) || b.align != null && !["left", "center", "right"].includes(b.align) || b.checked != null && typeof b.checked !== "boolean" || !Array.isArray(b.runs)) return false;
      for (const r of b.runs) {
        if (++runs > 32768 || !plain(r)) return false;
        const s = r.type === "text" ? r.text : r.type === "field" ? r.expression : r.type === "math" ? r.tex : null;
        if (typeof s !== "string" || (chars += s.length) > 524288 || r.type === "field" && s.length > 512 || r.type === "math" && s.length > 16384) return false;
        if (["bold", "italic", "underline", "strike", "code"].some(k => r[k] != null && typeof r[k] !== "boolean") || r.color && !color(r.color) || r.highlight && !color(r.highlight) || r.href && !safeURL(r.href)) return false;
        if (r.binding != null && (!plain(r.binding) || typeof r.binding.field !== "string" || !r.binding.field.length || r.binding.field.length > 512)) return false;
      }
    }
    return true;
  }
  const textBody = (text, style = "paragraph") => ({font: "sans", blocks: String(text ?? "").split(/\r?\n/).map((t, i) => ({style: i ? "paragraph" : style, runs: t ? [{type: "text", text: t}] : []}))});
  function parseInline(text, project, doc, marks = {}, ctx = {}) {
    const runs = [], add = t => { if (t) runs.push({type: "text", text: t, ...marks}); }; let last = 0;
    for (const m of text.matchAll(/(\{[^{}\r\n]{1,512}\}|\$[^$\r\n]+\$|\*\*[^*\r\n]+\*\*|~~[^~\r\n]+~~|\x60[^\x60\r\n]+\x60|(?<!\*)\*[^*\r\n]+\*(?!\*))/g)) {
      const s = m[0]; add(text.slice(last, m.index)); last = m.index + s.length;
      if (s[0] === "{") { const expression = s.slice(1, -1), v = globalThis.WaffleNoteFields.resolve(project, doc, expression, null, ctx);
        runs.push({type: "field", expression, ...(v.binding ? {binding: v.binding} : {}), ...marks}); }
      else if (s[0] === "$") runs.push({type: "math", tex: s.slice(1, -1), ...marks});
      else { const k = s.startsWith("**") ? "bold" : s.startsWith("~~") ? "strike" : s[0] === "\x60" ? "code" : "italic", n = k === "bold" || k === "strike" ? 2 : 1;
        runs.push({type: "text", text: s.slice(n, -n), ...marks, [k]: true}); }
    }
    add(text.slice(last)); return runs;
  }
  function bodyText(body, project, doc, ctx = {}, source = false) {
    const fields = [], blocks = []; let num = 0;
    for (const b of body?.blocks || []) {
      const pieces = [];
      for (const r of b.runs || []) {
        if (r.type === "field") { if (source) { pieces.push("{" + r.expression + "}");
            continue; } const f = globalThis.WaffleNoteFields.resolve(project, doc, r.expression, r.binding, ctx);
          pieces.push(f.text); fields.push({expression: r.expression, text: f.text, broken: f.broken, binding: f.binding}); }
        else pieces.push(r.type === "math" ? (source ? "$" + r.tex + "$" : Host.get("mathLayout")?.layout(r.tex, {display: false})?.plain || r.tex) : r.text || "");
      }
      num = b.style === "number" ? num + 1 : 0;
      blocks.push((b.style === "check" ? (b.checked ? "☑ " : "☐ ") : b.style === "bullet" ? "• " : num ? num + ". " : "") + pieces.join(""));
    }
    return {text: blocks.join("\n"), fields};
  }
  const register = (type, p) => { if (typeof type !== "string" || typeof p?.matches !== "function" || typeof p.describe !== "function") throw TypeError("A note descriptor needs matches and describe.");
    providers.set(type, p); return () => { if (providers.get(type) === p) providers.delete(type); }; };
  const hinted = i => i && (i.kind === "textframe" && i.role !== "frame" || i.richText || i.widget || i.calculation || i.math || i.sticky || i.callout || i.ink || i.sketch || i.reviewChecklist || i.notebook);
  const provider = item => { for (const [t, p] of providers) if (p.matches(item)) return [t, p]; return []; };
  const isNote = i => !!i && (!!hinted(i) || !!provider(i)[0]);
  const CONTENT_KINDS = [["calculation", i => i.kind === "calculation" || i.kind === "textframe" && !!i.calculation], ["table", i => i.widget?.type === "table" && i.widget.state?.tableVersion === 1], ["widget", i => i.kind === "textframe" && !!i.widget], ["markup", i => i.kind === "textframe" && (i.sticky || i.callout || i.ink)]];
  const contentKinds = (ps, {docId = null, itemId = null} = {}) => CONTENT_KINDS.filter(([, ok]) => ps.some(p => p?.documents?.some(d => (!docId || docId === d.id) && d.items?.some(i => (!itemId || itemId === i.id) && ok(i))))).map(([k]) => k);
  const prepare = (p, ctx = {}) => { const perType = new Map();
    for (const [t, pr] of providers) if (pr.prepare && (p.documents || []).some(d => d.items?.some(i => pr.matches(i)))) perType.set(t, pr.prepare(p, ctx) || {});
    return {...ctx, perType}; };
  const describe = (p, d, i, ctx = {}) => { if (!i) return null; const [type, pr] = provider(i);
    return pr ? {type, ...pr.describe(p, d, i, {...ctx, ...ctx.perType?.get(type)})} : i.richText ? {type: "richtext", label: "Rich text", ...bodyText(i.richText, p, d, ctx)} : hinted(i) ? {type: "note", label: "Note", text: i.text || "", fields: []} : null; };
  function compare(before, after, ea, eb, ca, cb) {
    const a = ea?.item, b = eb?.item, da = describe(before, ea?.doc, a, ca), db = describe(after, eb?.doc, b, cb), p = provider(b || a)[1];
    if (!a || !b) return [{kind: a ? "removed" : "added", before: da, after: db, text: (a ? "Removed " : "Added ") + (db || da).label, fields: []}];
    const table = globalThis.WaffleTableData, cells = table?.isItem(a) && table.isItem(b), rows = cells ? table.compareTables(a, b) : p?.compare ? p.compare(a, da, b, db) : [];
    if (!cells && !p?.compare) { const auth = JSON.stringify(a.richText ?? a.widget ?? a.text) !== JSON.stringify(b.richText ?? b.widget ?? b.text);
      if (auth || JSON.stringify(da?.fields) !== JSON.stringify(db?.fields) || da?.text !== db?.text) rows.push({kind: auth ? "content" : "fields", before: da, after: db, text: (db?.label || "Note") + (auth ? " edited" : " fields changed"), fields: [auth ? "content" : "fields"]}); }
    const geom = ["x", "y", "w", "h", "layer", "fill", "size", "border", "angle"].filter(k => a[k] !== b[k]);
    if (geom.length) rows.push({kind: "geometry", before: Object.fromEntries(geom.map(k => [k, a[k] ?? null])), after: Object.fromEntries(geom.map(k => [k, b[k] ?? null])), text: (db?.label || "Note") + " position or appearance changed", fields: geom});
    return rows;
  }
  const clipboardSource = (doc, items, owner) => { const p = owner || Host.activeEditor()?.project?.();
    return items.some(i => i.richText) && p?.documents.includes(doc) ? {noteProject: projectToken(p), noteDoc: doc.id} : null; };
  function copyBindings(i, project, doc, clip, ids) {
    for (const blk of i.richText?.blocks || []) for (const run of blk.runs || []) if (run.binding) {
      const b = run.binding, internal = b.scope === "sheet" ? b.docId === (clip.noteDoc || clip.doc) : ids.has(b.itemId);
      const external = clip.noteProject ? clip.noteProject !== projectToken(project) : !clip.doc || !project.documents.some(d => d.id === clip.doc);
      run.binding = WaffleNoteFields.remap(b, {docIds: internal && b.docId ? new Map([[b.docId, doc.id]]) : new Map(), itemIds: ids}, external && !internal);
    }
  }
  function moveBindings(project, fromDocId, toDocId, movedIds, instanceIds) {
    const moved = movedIds instanceof Set ? movedIds : new Set(movedIds), changed = new Set();
    for (const d of project.documents || []) for (const i of d.items || []) for (const blk of i.richText?.blocks || []) for (const run of blk.runs || []) { const next = WaffleNoteFields.rebaseTarget(run.binding, fromDocId, toDocId, moved, instanceIds, {fallback: true, richText: true});
      if (next) { run.binding = {...run.binding, ...next}; changed.add(i); } }
    for (const p of providers.values()) if (p.moveBindings) for (const i of p.moveBindings(project, fromDocId, toDocId, moved, instanceIds) || []) changed.add(i);
    const calc = globalThis.WaffleCalculationRecords;
    if (calc?.moveBindings && !providers.get("calculation")?.moveBindings) for (const i of calc.moveBindings(project, fromDocId, toDocId, moved, instanceIds) || []) changed.add(i);
    return changed;
  }
  function read(project, {docId = null, itemId = null, offset = 0, limit = 100, ...ctx} = {}) {
    const rows = [], c = prepare(project, {...ctx, docId, itemId}); let total = 0;
    for (const d of project.documents || []) if (!docId || docId === d.id) for (const i of d.items || []) if ((!itemId || i.id === itemId) && isNote(i)) { if (total >= offset && rows.length < limit) rows.push({docId: d.id, itemId: i.id, ...describe(project, d, i, c)});
      total++; }
    return {total, rows};
  }
  const imgDiff = (ks, a, da, b, db) => { const fs = ks.filter(k => a[k] !== b[k] && (typeof a[k] !== "object" || !a[k] || JSON.stringify(a[k]) !== JSON.stringify(b[k])));
    if (JSON.stringify(da.fields) !== JSON.stringify(db.fields)) fs.push("fields");
    return fs.length ? [{kind: "content", before: da, after: db, text: db.label + " edited", fields: fs}] : []; };
  register("image", {matches: i => i?.kind === "image", describe: (_p, _d, i) => ({label: i.clip ? "Datasheet clip" : "Image", text: i.caption || i.alt || i.name || "Image", fields: [], name: i.name || "", caption: i.caption || "", alt: i.alt || "", asset: i.asset || null, clip: i.clip || null, crop: i.crop || null, extent: i.extent || null}), compare: (a, da, b, db) => imgDiff(["name", "caption", "alt", "asset", "src", "clip", "crop", "extent"], a, da, b, db)});
  register("image-markup", {matches: i => i?.kind === "imageMarkup", describe: (p, d, i, c) => ({label: "Image annotation", ...(typeof i.richText === "string" ? {text: i.richText, fields: []} : bodyText(i.richText, p, d, c)), imageId: i.imageId, shape: i.shape, at: i.at, to: i.to, colour: i.colour, width: i.width, pointCount: i.points?.length || 0}), compare: (a, da, b, db) => imgDiff(["imageId", "shape", "at", "to", "width", "colour", "points", "richText"], a, da, b, db)});
  register("math", {matches: i => i?.kind === "textframe" && i.math === true, describe: (_p, _d, i) => ({label: "Equation", text: Host.get("mathLayout")?.layout(i.text, {display: true})?.plain || i.text, fields: []}), compare: (a, da, b, db) => (a.text === b.text ? [] : [{kind: "formula", before: {source: a.text, text: da.text}, after: {source: b.text, text: db.text}, text: "Equation source changed", fields: ["text"]}])});
  if (globalThis.WaffleCalculationRecords?.descriptor) register("calculation", globalThis.WaffleCalculationRecords.descriptor);
  const api = Object.freeze({projectToken, clipboardSource, copyBindings, register, isNote, describe, compare, contentKinds, prepare, moveBindings, read, bodyText, textBody, parseInline, validate, styles, fonts, safeURL, color});
  Host.provide("notebook", api); return api;
})();
