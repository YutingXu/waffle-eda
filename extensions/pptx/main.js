"use strict";

const ooxml = require("./ooxml.js");

function safeStem(name) {
  return String(name || "Waffle")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 160)
    .trim() || "Waffle";
}

function bomTable(bom) {
  const columns = Array.isArray(bom?.columns) ? bom.columns : [];
  const rows = Array.isArray(bom?.rows) ? bom.rows : [];
  if (!columns.length && !rows.length) return null;
  return {
    title: bom.title || "Bill of Materials",
    headerRows: columns.length ? 1 : 0,
    rows: [
      ...(columns.length ? [columns.map(c => String(c?.label ?? c?.key ?? ""))] : []),
      ...rows.map(r => (Array.isArray(r) ? r : columns.map(c => r?.[c?.key])).map(v => String(v ?? "")))
    ],
    merges: []
  };
}

// The host accepts a binary files.export payload up to 128 MB (docs/extension-api.md › Limits).
// A deck is the slide PNGs plus a few kilobytes of XML per slide, so stop rendering as soon as
// the images alone pass the limit instead of rendering every slide and failing at the end.
const MAX_EXPORT_BYTES = 128e6;
const XML_ALLOWANCE = 64 * 1024; // per slide: slide, rels and notes parts plus ZIP headers
const tooLarge = bytes => Error("The PowerPoint file would be larger than " + MAX_EXPORT_BYTES / 1e6 +
  " MB (" + Math.ceil(bytes / 1e6) + " MB so far). Export fewer slides or a smaller width and height.");

exports.activate = function activate(api) {
  api.commands.register("pptx.exportSlides", async (args = {}) => {
    const opts = args && typeof args === "object" ? args : {};
    const deck = await api.slides.list(opts.ids ? {ids: opts.ids} : {});
    if (!deck.slides.length) {
      await api.ui.showMessage("Add at least one slide in Views \u203a Slides before exporting to PowerPoint.");
      return {exported: false, cancelled: false};
    }

    const renderedSlides = [];
    const extraTables = [];
    const warnings = [];
    const note = w => { if (!warnings.includes(w)) warnings.push(w); };
    let failed = 0, firstError = null, running = 0;

    try {
      for (let i = 0; i < deck.slides.length; i++) {
        const slide = deck.slides[i];
        await api.ui.setStatus("pptx.export", {
          text: `Exporting PowerPoint (${i + 1}/${deck.slides.length})\u2026`,
          tooltip: "Building .pptx presentation"
        });
        const entry = {title: slide.name, aspect: slide.aspect, notes: slide.notes, uri: slide.uri};
        let rendered;
        try {
          rendered = await api.slides.render(slide.id, {
            ...(opts.width != null ? {width: opts.width} : {}),
            ...(opts.height != null ? {height: opts.height} : {}),
            ...(opts.color != null ? {color: opts.color} : {}),
            includeTitle: false,
            includeTables: opts.includeTables === true
          });
        } catch (error) {
          // As in the PDF export, one slide that cannot be drawn leaves a gap, not a failed export:
          // the deck keeps the slide (title, link and notes) with a note in place of its artwork.
          failed++;
          firstError = firstError || error;
          const reason = String(error?.message || error || "unknown error");
          note(slide.name + ": not exported (" + reason + ")");
          renderedSlides.push({...entry, error: reason});
          running += XML_ALLOWANCE;
          continue;
        }
        running += (rendered.png?.byteLength || 0) + XML_ALLOWANCE;
        if (running > MAX_EXPORT_BYTES) throw tooLarge(running);
        renderedSlides.push({...entry, width: rendered.width, height: rendered.height, png: rendered.png, recordLinks: rendered.recordLinks});
        for (const w of rendered.warnings || []) note(w);
        if (opts.includeTables && Array.isArray(rendered.tables)) {
          for (const t of rendered.tables) extraTables.push({...t, uri: slide.uri});
        }
      }
      if (failed === deck.slides.length) throw Error("No slide could be exported. " + String(firstError?.message || ""));

      if (opts.includeBom) {
        await api.ui.setStatus("pptx.export", {
          text: "Exporting PowerPoint (BOM)\u2026",
          tooltip: "Adding Bill of Materials table"
        });
        const tbl = bomTable(await api.bom());
        if (tbl) extraTables.push(tbl);
      }

      const bytes = ooxml.build({
        title: (deck.projectName || "Waffle") + " \u2014 Slides",
        creator: "Waffle",
        aspect: opts.aspect,
        slides: renderedSlides,
        tables: extraTables
      });
      if (bytes.byteLength > MAX_EXPORT_BYTES) throw tooLarge(bytes.byteLength);
      const name = safeStem(deck.projectName) + "-Slides.pptx";
      const count = renderedSlides.length;
      const saved = await api.files.export(name, api.transfer(bytes));
      if (saved === false) return {exported: false, cancelled: true, name, count, failed, warnings};
      return {exported: true, cancelled: false, name, count, failed, warnings};
    } finally {
      await api.ui.clearStatus("pptx.export").catch(() => {});
    }
  });
};
