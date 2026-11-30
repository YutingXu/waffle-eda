"use strict";

// Zero-dependency ECMA-376 PresentationML (.pptx) builder.
// Runs inside the sandboxed extension worker (no DOM, no globalThis/self).
const zip = require("./zip.js");

const EMU_16_9 = {cx: 12192000, cy: 6858000, type: "screen16x9"};
const EMU_4_3 = {cx: 9144000, cy: 6858000, type: "screen4x3"};

const NS_REL_PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_REL_DOC = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

// XML 1.0 allows only #x9 | #xA | #xD | [#x20-#xD7FF] | [#xE000-#xFFFD] | [#x10000-#x10FFFF].
// Drop the C0 controls (and DEL), the non-characters U+FFFE/U+FFFF, and replace a lone
// surrogate (half of a broken pair) with U+FFFD, as a UTF-8 encoder would.
function escXml(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, "")
    .replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, m => m.length === 2 ? m : "\ufffd")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanBytes(data, label = "PNG image") {
  if (data instanceof ArrayBuffer) {
    if (data.detached || data.resizable) throw Error(label + " buffer is invalid.");
    return new Uint8Array(data);
  }
  if (data instanceof Uint8Array) {
    if (data.buffer.detached || data.buffer.resizable) throw Error(label + " buffer is invalid.");
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
  }
  throw Error(label + " must be a Uint8Array or ArrayBuffer.");
}

function deckSize(slides = [], aspect) {
  if (aspect === "4:3") return EMU_4_3;
  if (aspect === "16:9") return EMU_16_9;
  return slides.length > 0 && slides.every(s => s.aspect === "4:3") ? EMU_4_3 : EMU_16_9;
}

function fitBox(imgW, imgH, boxX, boxY, boxW, boxH) {
  const w0 = Math.max(1, Number(imgW) || 1), h0 = Math.max(1, Number(imgH) || 1);
  const scale = Math.min(boxW / w0, boxH / h0);
  const w = Math.max(1, Math.round(w0 * scale)), h = Math.max(1, Math.round(h0 * scale));
  const x = Math.round(boxX + (boxW - w) / 2), y = Math.round(boxY + (boxH - h) / 2);
  return {x, y, w, h};
}

function relsXml(rels) {
  return XML_HEADER + `<Relationships xmlns="${NS_REL_PKG}">` +
    rels.map(r => `<Relationship Id="${escXml(r.id)}" Type="${escXml(r.type)}" Target="${escXml(r.target)}"${r.external ? ' TargetMode="External"' : ""}/>`).join("") +
    "</Relationships>";
}

function paragraphsXml(text, rPrXml, endSz = "1200") {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  return lines.map(line => line.length
    ? `<a:p><a:r>${rPrXml}<a:t xml:space="preserve">${escXml(line)}</a:t></a:r></a:p>`
    : `<a:p><a:endParaRPr lang="en-US" sz="${endSz}"/></a:p>`
  ).join("");
}

function headerShapesXml({title, uri, linkRelId, marginX, headerTop, headerH, availW, nextId}) {
  const shapes = [];
  const hasUri = typeof uri === "string" && uri.length > 0 && linkRelId;
  const linkW = hasUri ? Math.min(1828800, Math.round(availW * 0.25)) : 0;
  const gap = hasUri ? 91440 : 0;
  const titleW = Math.max(914400, availW - linkW - gap);
  const titleId = nextId();
  shapes.push(
    `<p:sp><p:nvSpPr><p:cNvPr id="${titleId}" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${marginX}" y="${headerTop}"/><a:ext cx="${titleW}" cy="${headerH}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/>` +
    `<a:p><a:r><a:rPr lang="en-US" sz="1800" b="1"><a:solidFill><a:srgbClr val="1E293B"/></a:solidFill></a:rPr>` +
    `<a:t>${escXml(title || "Slide")}</a:t></a:r></a:p></p:txBody></p:sp>`
  );
  if (hasUri) {
    const linkId = nextId();
    const linkX = marginX + titleW + gap;
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${linkId}" name="Waffle Link"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="${linkX}" y="${headerTop}"/><a:ext cx="${linkW}" cy="${headerH}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="ctr"/><a:lstStyle/>` +
      `<a:p><a:pPr algn="r"/><a:r><a:rPr lang="en-US" sz="1000" u="sng"><a:solidFill><a:srgbClr val="2563EB"/></a:solidFill>` +
      `<a:hlinkClick r:id="${escXml(linkRelId)}" tooltip="${escXml(uri)}"/></a:rPr>` +
      `<a:t>Open in Waffle</a:t></a:r></a:p></p:txBody></p:sp>`
    );
  }
  return shapes.join("");
}

function buildImageSlide(slide, slideNum, imageNum, deck, hasNotes) {
  const {cx: deckW, cy: deckH} = deck;
  const marginX = 365760, headerTop = 182880, headerH = 457200;
  const contentTop = headerTop + headerH + 91440, contentBottom = deckH - 228600;
  const availW = deckW - 2 * marginX, availH = contentBottom - contentTop;

  const rels = [{
    id: "rId1",
    type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
    target: "../slideLayouts/slideLayout1.xml"
  }];
  let seq = 1;
  const nextRel = () => "rId" + (++seq);

  // A slide that could not be rendered (imageNum null) keeps its place, title and notes and
  // says why in place of the artwork.
  const imgRelId = imageNum ? nextRel() : null;
  if (imgRelId) {
    rels.push({
      id: imgRelId,
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
      target: "../media/image" + imageNum + ".png"
    });
  }

  if (hasNotes) {
    rels.push({
      id: nextRel(),
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide",
      target: "../notesSlides/notesSlide" + slideNum + ".xml"
    });
  }

  let linkRelId = null;
  if (typeof slide.uri === "string" && slide.uri) {
    linkRelId = nextRel();
    rels.push({
      id: linkRelId,
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
      target: slide.uri,
      external: true
    });
  }

  let shapeId = 1;
  const nextId = () => ++shapeId;
  const headerXml = headerShapesXml({title: slide.title ?? slide.name, uri: slide.uri, linkRelId, marginX, headerTop, headerH, availW, nextId});

  const aspectFallback = slide.aspect === "4:3" ? [1920, 1440] : [1920, 1080];
  const pic = fitBox(slide.width || aspectFallback[0], slide.height || aspectFallback[1], marginX, contentTop, availW, availH);
  const picId = nextId();
  const picXml = !imgRelId
    ? `<p:sp><p:nvSpPr><p:cNvPr id="${picId}" name="${escXml("Slide Unavailable " + slideNum)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="${pic.x}" y="${pic.y}"/><a:ext cx="${pic.w}" cy="${pic.h}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></p:spPr>` +
      `<p:txBody><a:bodyPr wrap="square" anchor="ctr"/><a:lstStyle/>` +
      `<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1600" b="1"><a:solidFill><a:srgbClr val="B91C1C"/></a:solidFill></a:rPr><a:t>This slide could not be exported.</a:t></a:r></a:p>` +
      (slide.error ? `<a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1200"><a:solidFill><a:srgbClr val="334155"/></a:solidFill></a:rPr><a:t>${escXml(slide.error)}</a:t></a:r></a:p>` : "") +
      `</p:txBody></p:sp>`
    : `<p:pic><p:nvPicPr><p:cNvPr id="${picId}" name="${escXml("Slide Image " + slideNum)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
    `<p:blipFill><a:blip r:embed="${imgRelId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>` +
    `<p:spPr><a:xfrm><a:off x="${pic.x}" y="${pic.y}"/><a:ext cx="${pic.w}" cy="${pic.h}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:ln w="9525"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></p:spPr></p:pic>`;

  const hotspotXml = [];
  for (const link of imgRelId ? slide.recordLinks || [] : []) {
    if (!link?.href || !Array.isArray(link.box) || link.box.length !== 4) continue;
    const [l, t, r, b] = link.box;
    if (!(r > l && b > t)) continue;
    const hRel = nextRel();
    rels.push({
      id: hRel,
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
      target: link.href,
      external: true
    });
    const hx = Math.round(pic.x + l * pic.w), hy = Math.round(pic.y + t * pic.h);
    const hw = Math.max(1, Math.round((r - l) * pic.w)), hh = Math.max(1, Math.round((b - t) * pic.h));
    const hid = nextId();
    hotspotXml.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="${hid}" name="Record Link"><a:hlinkClick r:id="${hRel}" tooltip="${escXml(link.href)}"/></p:cNvPr><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="${hx}" y="${hy}"/><a:ext cx="${hw}" cy="${hh}"/></a:xfrm>` +
      `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`
    );
  }

  const xml = XML_HEADER +
    `<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
    headerXml + picXml + hotspotXml.join("") +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;

  return {xml, relsXml: relsXml(rels)};
}

function buildNotesSlide(slideNum, notes) {
  const rels = [
    {
      id: "rId1",
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster",
      target: "../notesMasters/notesMaster1.xml"
    },
    {
      id: "rId2",
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide",
      target: "../slides/slide" + slideNum + ".xml"
    }
  ];
  const bodyParas = paragraphsXml(notes, '<a:rPr lang="en-US" sz="1200"/>', "1200");
  const xml = XML_HEADER +
    `<p:notes xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr>` +
    `<p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${bodyParas}</p:txBody></p:sp>` +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`;
  return {xml, relsXml: relsXml(rels)};
}

// Merges as whole, in-range cell blocks: {r, c, rows, columns} clipped to the table.
function cleanMerges(merges, rowCount, colCount) {
  const out = [];
  for (const m of Array.isArray(merges) ? merges : []) {
    const r = Math.max(0, Math.floor(Number(m?.r))), c = Math.max(0, Math.floor(Number(m?.c)));
    const rows = Math.floor(Number(m?.rows)), columns = Math.floor(Number(m?.columns));
    if (![r, c, rows, columns].every(Number.isFinite) || rows < 1 || columns < 1 || r >= rowCount || c >= colCount) continue;
    const clipped = {r, c, rows: Math.min(rows, rowCount - r), columns: Math.min(columns, colCount - c)};
    if (clipped.rows > 1 || clipped.columns > 1) out.push(clipped);
  }
  return out;
}

// The part of merge `m` that falls inside rows [from, to), shifted by `shift`, or null when
// nothing of it (or only one cell) is left there.
function clipMerge(m, from, to, shift) {
  const r0 = Math.max(m.r, from), r1 = Math.min(m.r + m.rows, to);
  if (r1 <= r0 || (r1 - r0 < 2 && m.columns < 2)) return null;
  return {r: r0 - from + shift, c: m.c, rows: r1 - r0, columns: m.columns};
}

function paginateTable(tableSpec, deck) {
  const rows = Array.isArray(tableSpec?.rows) ? tableSpec.rows : [];
  if (!rows.length) return [];
  const colCount = Math.max(1, ...rows.map(r => Array.isArray(r) ? r.length : 0));
  const rawHeader = Math.max(0, Math.min(rows.length, Number(tableSpec.headerRows) || 0));
  const {cy: deckH} = deck;
  const headerTop = 182880, headerH = 457200;
  const contentTop = headerTop + headerH + 91440, contentBottom = deckH - 228600;
  const availH = contentBottom - contentTop;
  const rowH = 342900; // 0.375"
  const maxRows = Math.max(rawHeader + 1, Math.floor(availH / rowH));
  const merges = cleanMerges(tableSpec.merges, rows.length, colCount);

  if (rows.length <= maxRows) {
    return [{
      title: tableSpec.title || "Table",
      headerRows: rawHeader,
      rows,
      merges,
      colCount,
      uri: tableSpec.uri
    }];
  }

  const repeatHeader = rawHeader > 0 && rawHeader < maxRows - 1 && !merges.some(m => m.r < rawHeader && m.r + m.rows > rawHeader);
  const headerSlice = repeatHeader ? rows.slice(0, rawHeader) : [];
  const headerMerges = repeatHeader ? merges.filter(m => m.r + m.rows <= rawHeader) : [];
  const pages = [];
  let cursor = repeatHeader ? rawHeader : 0;
  while (cursor < rows.length) {
    const cap = maxRows - headerSlice.length;
    let end = Math.min(rows.length, cursor + cap);
    // Break before a vertical merge rather than through it when the merge starts on this page
    // after its first row. A merge taller than a page (or one starting at `cursor`) is split:
    // each page keeps the part of it that falls on that page.
    for (let moved = true; moved;) {
      moved = false;
      for (const m of merges) {
        if (m.r > cursor && m.r < end && m.r + m.rows > end) { end = m.r; moved = true; }
      }
    }
    const pageRows = [...headerSlice, ...rows.slice(cursor, end).map(r => Array.isArray(r) ? [...r] : [])];
    const pageMerges = [...headerMerges];
    for (const m of merges) {
      if (repeatHeader && m.r + m.rows <= rawHeader) continue;
      const part = clipMerge(m, cursor, end, headerSlice.length);
      if (!part) continue;
      // A merge continued from the previous page shows its text again on this one.
      if (m.r < cursor) pageRows[part.r][m.c] = rows[m.r]?.[m.c] ?? "";
      pageMerges.push(part);
    }
    pages.push({
      title: tableSpec.title || "Table",
      headerRows: repeatHeader ? rawHeader : (cursor === 0 ? rawHeader : 0),
      rows: pageRows,
      merges: pageMerges,
      colCount,
      uri: tableSpec.uri
    });
    cursor = end;
  }
  if (pages.length > 1) {
    pages.forEach((p, idx) => { p.title = `${p.title} (${idx + 1}/${pages.length})`; });
  }
  return pages;
}

function buildTableSlide(page, deck) {
  const {cx: deckW, cy: deckH} = deck;
  const marginX = 365760, headerTop = 182880, headerH = 457200;
  const contentTop = headerTop + headerH + 91440, contentBottom = deckH - 228600;
  const availW = deckW - 2 * marginX, availH = contentBottom - contentTop;

  const rels = [{
    id: "rId1",
    type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
    target: "../slideLayouts/slideLayout1.xml"
  }];
  let linkRelId = null;
  if (typeof page.uri === "string" && page.uri) {
    linkRelId = "rId2";
    rels.push({
      id: linkRelId,
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink",
      target: page.uri,
      external: true
    });
  }

  let shapeId = 1;
  const nextId = () => ++shapeId;
  const headerXml = headerShapesXml({title: page.title, uri: page.uri, linkRelId, marginX, headerTop, headerH, availW, nextId});

  const colCount = Math.max(1, page.colCount || Math.max(...page.rows.map(r => r.length), 1));
  const weights = new Array(colCount).fill(6);
  for (const r of page.rows) {
    for (let c = 0; c < colCount; c++) {
      const len = String(r?.[c] ?? "").length;
      weights[c] = Math.max(weights[c], Math.min(36, len + 2));
    }
  }
  const totalWeight = weights.reduce((a, b) => a + b, 0) || colCount;
  const colWidths = weights.map(w => Math.floor(availW * w / totalWeight));
  colWidths[colCount - 1] += availW - colWidths.reduce((a, b) => a + b, 0);

  const rowH = Math.min(342900, Math.max(228600, Math.floor(availH / Math.max(1, page.rows.length))));
  const tableH = rowH * page.rows.length;

  const spanMap = new Map();
  for (const m of page.merges || []) {
    if (!m || m.rows < 1 || m.columns < 1) continue;
    for (let dr = 0; dr < m.rows; dr++) {
      for (let dc = 0; dc < m.columns; dc++) {
        spanMap.set(`${m.r + dr}:${m.c + dc}`, {
          anchor: dr === 0 && dc === 0,
          gridSpan: dr === 0 && dc === 0 && m.columns > 1 ? m.columns : 0,
          rowSpan: dr === 0 && dc === 0 && m.rows > 1 ? m.rows : 0,
          hMerge: dc > 0,
          vMerge: dr > 0
        });
      }
    }
  }

  const borderXml = ["lnL", "lnR", "lnT", "lnB"].map(tag =>
    `<a:${tag} w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="CBD5E1"/></a:solidFill></a:${tag}>`
  ).join("");

  const gridColsXml = colWidths.map(w => `<a:gridCol w="${w}"/>`).join("");
  const rowsXml = page.rows.map((row, rIdx) => {
    const isHeader = rIdx < (page.headerRows || 0);
    const fill = isHeader ? "E2E8F0" : (rIdx % 2 === 1 ? "F8FAFC" : "FFFFFF");
    const cellsXml = [];
    for (let cIdx = 0; cIdx < colCount; cIdx++) {
      const span = spanMap.get(`${rIdx}:${cIdx}`);
      const attrs = [
        span?.gridSpan ? `gridSpan="${span.gridSpan}"` : "",
        span?.rowSpan ? `rowSpan="${span.rowSpan}"` : "",
        span?.hMerge ? 'hMerge="1"' : "",
        span?.vMerge ? 'vMerge="1"' : ""
      ].filter(Boolean).join(" ");
      const text = span && !span.anchor ? "" : String(row?.[cIdx] ?? "");
      const rPr = `<a:rPr lang="en-US" sz="1000"${isHeader ? ' b="1"' : ""}><a:solidFill><a:srgbClr val="0F172A"/></a:solidFill></a:rPr>`;
      cellsXml.push(
        `<a:tc${attrs ? " " + attrs : ""}>` +
        `<a:txBody><a:bodyPr/><a:lstStyle/>${paragraphsXml(text, rPr, "1000")}</a:txBody>` +
        `<a:tcPr marL="68580" marR="68580" marT="36576" marB="36576" anchor="ctr">${borderXml}<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill></a:tcPr>` +
        `</a:tc>`
      );
    }
    return `<a:tr h="${rowH}">${cellsXml.join("")}</a:tr>`;
  }).join("");

  const frameId = nextId();
  const tblXml =
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${frameId}" name="${escXml(page.title || "Table")}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${marginX}" y="${contentTop}"/><a:ext cx="${availW}" cy="${tableH}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">` +
    `<a:tbl><a:tblPr firstRow="${page.headerRows > 0 ? 1 : 0}" bandRow="1"/><a:tblGrid>${gridColsXml}</a:tblGrid>${rowsXml}</a:tbl>` +
    `</a:graphicData></a:graphic></p:graphicFrame>`;

  const xml = XML_HEADER +
    `<p:sld xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
    headerXml + tblXml +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;

  return {xml, relsXml: relsXml(rels)};
}

function themeXml() {
  return XML_HEADER +
    `<a:theme xmlns:a="${NS_A}" name="Waffle">` +
    `<a:themeElements>` +
    `<a:clrScheme name="Waffle">` +
    `<a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>` +
    `<a:dk2><a:srgbClr val="334155"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2>` +
    `<a:accent1><a:srgbClr val="2563EB"/></a:accent1><a:accent2><a:srgbClr val="0D9488"/></a:accent2>` +
    `<a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="64748B"/></a:accent4>` +
    `<a:accent5><a:srgbClr val="7C3AED"/></a:accent5><a:accent6><a:srgbClr val="059669"/></a:accent6>` +
    `<a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="6D28D9"/></a:folHlink>` +
    `</a:clrScheme>` +
    `<a:fontScheme name="Waffle"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Waffle"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>` +
    `<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>` +
    `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
    `<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>` +
    `</a:fmtScheme></a:themeElements></a:theme>`;
}

function slideMasterXml() {
  return XML_HEADER +
    `<p:sldMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`;
}

function slideLayoutXml() {
  return XML_HEADER +
    `<p:sldLayout xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}" type="blank" preserve="1">` +
    `<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
}

function notesMasterXml() {
  return XML_HEADER +
    `<p:notesMaster xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>` +
    `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
    `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:notesMaster>`;
}

function build(deck = {}) {
  const slides = Array.isArray(deck.slides) ? deck.slides : [];
  const tables = Array.isArray(deck.tables) ? deck.tables : [];
  const size = deckSize(slides, deck.aspect);
  const now = deck.date instanceof Date && Number.isFinite(deck.date.getTime()) ? deck.date : new Date();
  const iso = now.toISOString();
  const entries = [];
  const overrides = [
    ["/ppt/presentation.xml", "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"],
    ["/ppt/slideMasters/slideMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"],
    ["/ppt/slideLayouts/slideLayout1.xml", "application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"],
    ["/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml"],
    ["/ppt/presProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"],
    ["/ppt/viewProps.xml", "application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"],
    ["/ppt/tableStyles.xml", "application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"],
    ["/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"],
    ["/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml"]
  ];

  const presRels = [
    {id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster", target: "slideMasters/slideMaster1.xml"},
    {id: "rId2", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps", target: "presProps.xml"},
    {id: "rId3", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps", target: "viewProps.xml"},
    {id: "rId4", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles", target: "tableStyles.xml"},
    {id: "rId5", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", target: "theme/theme1.xml"}
  ];

  let relSeq = 5, slideSeq = 0, imgSeq = 0, notesCount = 0;
  const sldIds = [];

  for (const slide of slides) {
    slideSeq++;
    const png = slide.png == null && slide.error ? null : cleanBytes(slide.png, "Slide " + slideSeq + " PNG");
    if (png) imgSeq++;
    const hasNotes = typeof slide.notes === "string" && slide.notes.trim().length > 0;
    const built = buildImageSlide(slide, slideSeq, png ? imgSeq : null, size, hasNotes);
    if (png) entries.push({name: `ppt/media/image${imgSeq}.png`, data: png});
    entries.push({name: `ppt/slides/slide${slideSeq}.xml`, data: built.xml});
    entries.push({name: `ppt/slides/_rels/slide${slideSeq}.xml.rels`, data: built.relsXml});
    overrides.push([`/ppt/slides/slide${slideSeq}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"]);
    if (hasNotes) {
      notesCount++;
      const n = buildNotesSlide(slideSeq, slide.notes);
      entries.push({name: `ppt/notesSlides/notesSlide${slideSeq}.xml`, data: n.xml});
      entries.push({name: `ppt/notesSlides/_rels/notesSlide${slideSeq}.xml.rels`, data: n.relsXml});
      overrides.push([`/ppt/notesSlides/notesSlide${slideSeq}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"]);
    }
    const rId = "rId" + (++relSeq);
    presRels.push({id: rId, type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide", target: `slides/slide${slideSeq}.xml`});
    sldIds.push({id: 255 + slideSeq, rId});
  }

  for (const tableSpec of tables) {
    for (const page of paginateTable(tableSpec, size)) {
      slideSeq++;
      const built = buildTableSlide(page, size);
      entries.push({name: `ppt/slides/slide${slideSeq}.xml`, data: built.xml});
      entries.push({name: `ppt/slides/_rels/slide${slideSeq}.xml.rels`, data: built.relsXml});
      overrides.push([`/ppt/slides/slide${slideSeq}.xml`, "application/vnd.openxmlformats-officedocument.presentationml.slide+xml"]);
      const rId = "rId" + (++relSeq);
      presRels.push({id: rId, type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide", target: `slides/slide${slideSeq}.xml`});
      sldIds.push({id: 255 + slideSeq, rId});
    }
  }

  let notesMasterRelId = null;
  if (notesCount > 0) {
    notesMasterRelId = "rId" + (++relSeq);
    presRels.push({
      id: notesMasterRelId,
      type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster",
      target: "notesMasters/notesMaster1.xml"
    });
    overrides.push(["/ppt/notesMasters/notesMaster1.xml", "application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml"]);
    // Each master owns its theme part, as PowerPoint writes it: the notes master uses theme2.
    overrides.push(["/ppt/theme/theme2.xml", "application/vnd.openxmlformats-officedocument.theme+xml"]);
    entries.push({name: "ppt/notesMasters/notesMaster1.xml", data: notesMasterXml()});
    entries.push({
      name: "ppt/notesMasters/_rels/notesMaster1.xml.rels",
      data: relsXml([{id: "rId1", type: "http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme", target: "../theme/theme2.xml"}])
    });
    entries.push({name: "ppt/theme/theme2.xml", data: themeXml()});
  }

  const contentTypesXml = XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Default Extension="png" ContentType="image/png"/>' +
    overrides.map(([part, ct]) => `<Override PartName="${escXml(part)}" ContentType="${escXml(ct)}"/>`).join("") +
    "</Types>";

  const presentationXml = XML_HEADER +
    `<p:presentation xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}">` +
    `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    (notesMasterRelId ? `<p:notesMasterIdLst><p:notesMasterId r:id="${notesMasterRelId}"/></p:notesMasterIdLst>` : "") +
    `<p:sldIdLst>${sldIds.map(s => `<p:sldId id="${s.id}" r:id="${s.rId}"/>`).join("")}</p:sldIdLst>` +
    `<p:sldSz cx="${size.cx}" cy="${size.cy}" type="${size.type}"/>` +
    `<p:notesSz cx="6858000" cy="9144000"/>` +
    `</p:presentation>`;

  const coreXml = XML_HEADER +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:title>${escXml(deck.title || "Waffle Slides")}</dc:title>` +
    `<dc:creator>${escXml(deck.creator || "Waffle")}</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified>` +
    "</cp:coreProperties>";

  const appXml = XML_HEADER +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    `<Application>Waffle EDA</Application><Slides>${slideSeq}</Slides><Notes>${notesCount}</Notes></Properties>`;

  entries.push(
    {name: "[Content_Types].xml", data: contentTypesXml},
    {name: "_rels/.rels", data: relsXml([
      {id: "rId1", type: `${NS_REL_DOC}/officeDocument`, target: "ppt/presentation.xml"},
      {id: "rId2", type: `${NS_REL_PKG}/metadata/core-properties`, target: "docProps/core.xml"},
      {id: "rId3", type: `${NS_REL_DOC}/extended-properties`, target: "docProps/app.xml"}
    ])},
    {name: "docProps/core.xml", data: coreXml},
    {name: "docProps/app.xml", data: appXml},
    {name: "ppt/presentation.xml", data: presentationXml},
    {name: "ppt/_rels/presentation.xml.rels", data: relsXml(presRels)},
    {name: "ppt/slideMasters/slideMaster1.xml", data: slideMasterXml()},
    {name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: relsXml([
      {id: "rId1", type: `${NS_REL_DOC}/slideLayout`, target: "../slideLayouts/slideLayout1.xml"},
      {id: "rId2", type: `${NS_REL_DOC}/theme`, target: "../theme/theme1.xml"}
    ])},
    {name: "ppt/slideLayouts/slideLayout1.xml", data: slideLayoutXml()},
    {name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: relsXml([
      {id: "rId1", type: `${NS_REL_DOC}/slideMaster`, target: "../slideMasters/slideMaster1.xml"}
    ])},
    {name: "ppt/theme/theme1.xml", data: themeXml()},
    {name: "ppt/presProps.xml", data: XML_HEADER + `<p:presProps xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`},
    {name: "ppt/viewProps.xml", data: XML_HEADER + `<p:viewProps xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"/>`},
    {name: "ppt/tableStyles.xml", data: XML_HEADER + `<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`}
  );

  return zip.create(entries, {date: now});
}

exports.EMU_16_9 = EMU_16_9;
exports.EMU_4_3 = EMU_4_3;
exports.escXml = escXml;
exports.deckSize = deckSize;
exports.fitBox = fitBox;
exports.paginateTable = paginateTable;
exports.buildImageSlide = buildImageSlide;
exports.buildNotesSlide = buildNotesSlide;
exports.buildTableSlide = buildTableSlide;
exports.build = build;
