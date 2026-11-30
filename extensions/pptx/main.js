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

    try {
      for (let i = 0; i < deck.slides.length; i++) {
        const slide = deck.slides[i];
        await api.ui.setStatus("pptx.export", {
          text: `Exporting PowerPoint (${i + 1}/${deck.slides.length})\u2026`,
          tooltip: "Building .pptx presentation"
        });
        const rendered = await api.slides.render(slide.id, {
          width: opts.width,
          height: opts.height,
          color: opts.color,
          includeTitle: false,
          includeTables: opts.includeTables === true
        });
        renderedSlides.push({
          title: slide.name,
          aspect: slide.aspect,
          notes: slide.notes,
          uri: slide.uri,
          width: rendered.width,
          height: rendered.height,
          png: rendered.png,
          recordLinks: rendered.recordLinks
        });
        for (const w of rendered.warnings || []) if (!warnings.includes(w)) warnings.push(w);
        if (opts.includeTables && Array.isArray(rendered.tables)) {
          for (const t of rendered.tables) extraTables.push({...t, uri: slide.uri});
        }
      }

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
      const name = safeStem(deck.projectName) + "-Slides.pptx";
      const saved = await api.files.export(name, api.transfer(bytes));
      if (saved === false) return {exported: false, cancelled: true, name, count: renderedSlides.length, warnings};
      return {exported: true, cancelled: false, name, count: renderedSlides.length, warnings};
    } finally {
      await api.ui.clearStatus("pptx.export").catch(() => {});
    }
  });
};
