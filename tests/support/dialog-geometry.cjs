"use strict";

const assert = require("node:assert/strict");
const {measureFieldText, fieldTextResults, assertFieldTextPerturbations, assertStackedCaptionPerturbation,
  FIELD_TEXT_CONTROL, textReaderSource} = require("./field-text-alignment.cjs");
const LIBRARY_FRAME = ".shell-dialog, .doc-view > dialog, .ui-popover:has(> .ui-popover-head), .ui-tool-surface";
const FIELD = "input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=hidden],[type=file],[type=range],[type=color],[type=image]),select:not([multiple]),[role=combobox]:not(:has(input,select))";
const TOLERANCE = 0.5;

function near(actual, expected, tolerance = TOLERANCE) {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
}

function closestText(node, matches) {
  if (node.nodeType === 3 && matches(node.nodeValue.trim())) return [node];
  return [...(node.shadowRoots || []), ...(node.children || [])].flatMap(child => closestText(child, matches));
}

async function nativeTextRect(session, {index, value, date}) {
  const expression = `document.querySelector('[data-geometry-field="${index}"]')`;
  const {result} = await session.send("Runtime.evaluate", {expression, objectGroup: "field-geometry"});
  if (!result.objectId) throw Error("The field changed while its text was being measured.");
  const {node} = await session.send("DOM.describeNode", {objectId: result.objectId, depth: -1, pierce: true});
  // For a native input or select, measure the browser's rendered selection/value text.
  // An authored <option> is not the displayed value, and padding alone misses UA insets.
  // Dates render localized segments even when empty. Measure the first rendered segment.
  const matches = date ? text => !!text : text => text === value.trim();
  for (const root of node.shadowRoots || []) {
    for (const textNode of closestText(root, matches)) {
      const {object} = await session.send("DOM.resolveNode", {backendNodeId: textNode.backendNodeId, objectGroup: "field-geometry"});
      const {result: rect} = await session.send("Runtime.callFunctionOn", {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function () {
          const range = this.ownerDocument.createRange();
          range.selectNodeContents(this);
          const b = range.getBoundingClientRect();
          return b.width > 0 && b.height > 0 ? {x:b.x,y:b.y,width:b.width,height:b.height} : null;
        }`,
      });
      if (rect.value) return rect.value;
    }
  }
  return null;
}

async function fields(page, session, scope) {
  const items = await scope.evaluate((root, {selector, frame}) => {
    const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility === "visible";
    const textRect = node => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(walker.currentNode);
        const box = range.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) return {x:box.x, y:box.y, width:box.width, height:box.height};
      }
      return null;
    };
    const groups = new WeakMap();
    let nextGroup = 0;
    function group(element) {
      if (!groups.has(element)) groups.set(element, ++nextGroup);
      return groups.get(element);
    }
    const toggle = "input[type=checkbox],input[type=radio],[role=switch]";
    const hasControl = element => element.matches(selector) || element.matches(toggle) ||
      !!element.querySelector(`${selector},${toggle}`);
    function column(node) {
      if (node.closest(".prf-stepper")) return "preference numeric editors";
      if (node.closest(".prf-control")) return "preference controls";
      const named = node.closest("[data-ui-field-column]");
      if (named) return `declared ${named.dataset.uiFieldColumn}`;
      // A section's heading-row control (K.section actions) and a stacked property row's value (its caption above it,
      // the value on the content edge) are not on the section's value column.
      const heading = node.closest(".ui-section-head");
      if (heading) return `section heading ${group(heading)}`;
      const stacked = node.closest(".ui-prop-row[data-stacked]");
      if (stacked) return `stacked row ${group(stacked)}`;
      // A field's one trailing control (.ui-field-with) keeps its width at the row's end: those ends line up.
      const withField = node.closest(".ui-field-with");
      if (withField && !withField.firstElementChild.contains(node)) return "trailing controls of fields";
      const landmark = node.closest("aside[aria-label],[role=toolbar][aria-label],[role=region][aria-label]");
      const layout = landmark && root.contains(landmark) ? landmark : root;
      const cell = node.closest("td,th"), table = cell?.closest("table");
      if (table && layout.contains(table)) {
        const left = [...cell.parentElement.cells].slice(0, cell.cellIndex).reduce((n, previous) => n + previous.colSpan, 0);
        return `table ${group(table)} column ${left}`;
      }
      for (let child = node; child !== layout && child.parentElement; child = child.parentElement) {
        const parent = child.parentElement, style = getComputedStyle(parent);
        const items = () => [...parent.children].filter(item => visible(item) && hasControl(item));
        if (style.display.includes("grid")) {
          const widths = style.gridTemplateColumns.split(" ").map(parseFloat);
          if (widths.length < 2 || widths.some(width => !Number.isFinite(width)) || items().length < 2) continue;
          const explicit = parseInt(getComputedStyle(child).gridColumnStart, 10);
          if (explicit > 0) return `grid ${group(parent)} column ${explicit - 1}`;
          const inset = parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
          const gap = parseFloat(style.columnGap) || 0, start = parent.getBoundingClientRect().left + inset;
          const left = child.getBoundingClientRect().left;
          const stops = widths.map((_, i) => start + widths.slice(0,i).reduce((sum,width) => sum + width + gap,0));
          const index = stops.reduce((best, value, i) => Math.abs(left - value) < Math.abs(left - stops[best]) ? i : best, 0);
          return `grid ${group(parent)} column ${index}`;
        }
        if (style.display.includes("flex") && style.flexDirection.startsWith("row")) {
          const siblings = items();
          if (siblings.length > 1) return `inline row ${group(parent)} column ${siblings.indexOf(child)}`;
        }
      }
      const section = node.closest("fieldset,section,[role=group],[role=region],form");
      if (section && layout.contains(section)) return `form group ${group(section)}`;
      return layout === root ? "dialog fields" : `dialog landmark ${group(layout)}`;
    }
    return [...root.querySelectorAll(selector)].filter(node => visible(node) &&
      (!node.closest("dialog,[role=dialog]") || node.closest("dialog,[role=dialog]") === root ||
        node.closest("dialog,[role=dialog]").contains(root))).map((node, index) => {
      node.dataset.geometryField = index;
      const box = node.getBoundingClientRect(), style = getComputedStyle(node);
      const stepper = node.closest(".ui-stepper,.prf-stepper"), pager = node.matches(".ui-pager > .ui-pager-input");
      // Where the unit sits inside the field (a property row, a toolbar field, a table cell, a settings or option row:
      // components.css, R15), the measure draws the field's box and the input has none. Read that from the rendered
      // face rather than a copy of the library's selector, so the probe measures the box wherever the library draws it.
      const measure = node.closest(".ui-field-measure"), drawn = n => parseFloat(getComputedStyle(n).borderLeftWidth) > 0;
      const boxed = stepper || (measure && drawn(measure) && !drawn(node) ? measure : null);
      const visualField = boxed ? boxed.getBoundingClientRect() : box;
      const visualBorder = boxed ? parseFloat(getComputedStyle(boxed).borderLeftWidth) : parseFloat(style.borderLeftWidth);
      const valueEnd = stepper ? (style.direction === "rtl" ? box.left : box.right) : null;
      const native = node.matches("input,select"), number = node.matches("input[type=number]"), date = node.matches("input[type=date]");
      let value = node.matches("select") ? node.selectedOptions[0]?.label : node.value || node.placeholder;
      let probe = false;
      if (native && node.matches("input") && !value && !date) {
        node.value = number ? "7" : "Waffle";
        value = node.value;
        probe = true;
      }
      let search = null;
      if (node.matches(".ui-search > input.ui-field[type=search]")) {
        const magnifier = node.parentElement.querySelector(":scope > .icon");
        const icon = magnifier && visible(magnifier) ? magnifier.getBoundingClientRect() : null;
        search = {left:icon?.left, right:icon?.right, width:icon?.width, height:icon?.height,
          rightBorder:parseFloat(style.borderRightWidth)};
      }
      let palette = null;
      // Quick search's query, and any palette frame's (the colour theme picker takes Quick search's markup).
      if (node.matches(".nav-palette > .nav-palette-query > input[role=combobox][aria-controls]")) {
        const header = node.parentElement, icon = header.querySelector(":scope > .nav-palette-search-icon");
        const previous = [...header.children].slice(0, [...header.children].indexOf(node)).filter(visible).at(-1);
        const touch = matchMedia("(any-pointer:coarse)").matches || node.closest(".nav-palette").dataset.palettePointer === "touch";
        const x = box.left + Math.min(32,box.width / 2);
        const edges = [box.top + 1, box.bottom - 1].map(y => Number(document.elementFromPoint(x, y) === node));
        palette = {fontSize:parseFloat(style.fontSize), systemFont:Number(/(?:system-ui|-apple-system|BlinkMacSystemFont|Segoe UI)/i.test(style.fontFamily)),
          transparent:Number(style.backgroundColor === "rgba(0, 0, 0, 0)"),
          border:Math.max(...["Top","Right","Bottom","Left"].map(side => parseFloat(style[`border${side}Width`]))),
          gap:previous ? box.left - previous.getBoundingClientRect().right : null,
          headerInset:visible(icon) ? icon.getBoundingClientRect().left - header.getBoundingClientRect().left : null,
          center:box.top + box.height / 2, iconCenter:visible(icon) ? icon.getBoundingClientRect().top + icon.getBoundingClientRect().height / 2 : null,
          hitEdges:Math.min(...edges), touch};
      }
      return {index, name:node.getAttribute("aria-label") || node.labels?.[0]?.textContent?.trim() || node.name || node.id || node.tagName,
        native, value, probe, date, column:column(node), text:native ? null : textRect(node), height:visualField.height, width:visualField.width, x:visualField.x,
        leftBorder:visualBorder, valueEnd, direction:style.direction, unitNumber:number && !boxed && !!node.parentElement.querySelector(".ui-field-unit,[data-field-unit]"),
        stepper:Boolean(stepper), pager, touch:matchMedia("(any-pointer:coarse)").matches,
        libraryFrame:!!node.closest(frame),
        cell:(cell => cell && {x:cell.getBoundingClientRect().left, height:cell.clientHeight})(node.closest(".ui-sheet-grid tbody td")),
        search, palette, valueWidth:native ? box.width - ["Left", "Right"].reduce((sum, side) =>
          sum + parseFloat(style[`border${side}Width`]) + parseFloat(style[`padding${side}`]), 0) : null};
    });
  }, {selector:FIELD, frame:LIBRARY_FRAME});
  try {
    await Promise.all(items.map(async field => {
      if (field.native && (field.value || field.date)) field.text = await nativeTextRect(session, field);
    }));
    return items;
  } finally {
    await session.send("Runtime.releaseObjectGroup", {objectGroup: "field-geometry"});
    await page.evaluate(probes => {
      for (const node of document.querySelectorAll("[data-geometry-field]")) {
        if (probes.includes(Number(node.dataset.geometryField))) node.value = "";
        delete node.dataset.geometryField;
      }
    }, items.filter(item => item.probe).map(item => item.index));
  }
}

function fieldResults(items) {
  const metrics = [], columns = new Map();
  for (const item of items.filter(item => !item.palette && !item.pager && item.valueEnd === null)) {
    const column = columns.get(item.column) || [];
    column.push(item);
    columns.set(item.column, column);
  }
  for (const item of items) {
    if (item.palette) {
      const {fontSize, systemFont, transparent, border, gap, headerInset, center, iconCenter, hitEdges, touch} = item.palette;
      const checks = [
        // Quick Search (#154): the query is --fs-14 on a 40 px row (48 px on touch, --palette-query-height).
        ["text size", fontSize, 14],
        ["system font", systemFont, 1],
        ["transparent editor", transparent, 1],
        ["borderless editor", border, 0],
        ["editor inset", item.text?.x - item.x, 0],
        ["search header inset", headerInset, 12],
        ["search element gap", gap, 8],
        ["optical icon center", iconCenter, center],
        ["rendered text line center", item.text?.y + item.text?.height / 2, center],
        ["editor hit area", item.height, touch ? 48 : 40],
      ];
      if (touch) checks.push(["touchable editor edges", hitEdges, 1]);
      metrics.push(...checks.map(([kind, actual, expected]) => ({kind:`palette ${kind}`, label:item.name, actual, expected})));
      continue;
    }
    // The page field of the library's pager (K.pager({editable}), components.css .ui-pager-input) is the pager's own
    // part, not a form field: the compact 20 px control (--ctl-h-sm) in every profile, its number centred between the
    // pager's arrows. A wrong size or an off-centre number still fails; it takes no field inset and is no column member.
    if (item.pager) {
      metrics.push({kind:"pager field height", label:item.name, actual:item.height, expected:20});
      metrics.push({kind:"pager number centred", label:item.name, actual:item.text ? item.text.x + item.text.width / 2 : null, expected:item.x + item.width / 2});
      continue;
    }
    // A field in a spreadsheet grid is its cell (shell/ui/spreadsheet.css): as tall as the row, its text 8 px from the
    // cell's edge, on the column head's text.
    if (item.cell) {
      metrics.push({kind:"grid field height", label:item.name, actual:item.height, expected:item.cell.height});
      metrics.push({kind:"grid field text inset", label:item.name, actual:item.text?.x - item.cell.x, expected:8});
      continue;
    }
    // On touch a stepper in a library frame (builder dialog, K.popover, tool surface) paints at 28 px and its −/+ are
    // pressed through 44 px hit areas (D1, 2026-12-17); elsewhere it grows to --ctl-h-touch (44 px), as before.
    metrics.push({kind:"field height", label:item.name, actual:item.height, expected:item.stepper && item.touch && !item.libraryFrame ? 44 : 28});
    if (item.search) {
      const {search, text, x, width, leftBorder} = item, rtl = item.direction === "rtl";
      const border = rtl ? search.rightBorder : leftBorder;
      const inset = rtl ? x + width - (text?.x + text?.width) : text?.x - x;
      const iconInset = rtl ? x + width - search.right : search.left - x;
      const gap = rtl ? search.left - (text?.x + text?.width) : text?.x - search.right;
      const checks = [
        ["icon inset", iconInset, 8],
        ["icon width", search.width, 16],
        ["icon height", search.height, 16],
        ["icon-to-text gap", gap - border, 4],
        ["text inset", inset - border, 28],
      ];
      metrics.push(...checks.map(([kind, actual, expected]) => ({kind:`search field ${kind}`, label:item.name, actual, expected})));
    } else if (item.valueEnd === null) {
      metrics.push({kind:"field text inset", label:item.name, actual:item.text?.x - item.x - item.leftBorder, expected:8});
    } else {
      const end = item.direction === "rtl" ? item.text?.x : item.text?.x + item.text?.width;
      metrics.push({kind:"stepper text end", label:item.name, actual:end, expected:item.valueEnd});
    }
    // A stepper's value is end-aligned by design (its number sits before its − / +), so it is no text column member.
    const column = item.valueEnd === null ? columns.get(item.column)?.filter(entry => entry.valueEnd === null) : null;
    const columnX = entry => entry?.text == null ? null : entry.direction === "rtl"
      ? entry.text.x + entry.text.width + (entry.search ? 20 : 0)
      : entry.text.x - (entry.search ? 20 : 0);
    if (column?.length > 1) metrics.push({kind:"field text column", label:item.name, actual:columnX(item), expected:columnX(column[0]),
      column:item.column});
    if (item.unitNumber) metrics.push({kind:"number with external unit", label:item.name, actual:item.width, expected:80});
  }
  return [...metrics, ...fieldClipResults(items)];
}

// Field value clipped (#528): a native field's rendered value or placeholder fits inside its box's content (the box
// less its borders and padding; a select's end padding is its chevron's room). A field squeezed below its text
// shows part of it, and a select shows only its chevron. The probe text of an empty field is not measured: a long
// value typed into a text field scrolls inside it. A cell select sets its column's minimum (shell/ui/spreadsheet.css).
function fieldClipResults(items) {
  return items.filter(item => item.native && !item.date && !item.probe && item.text && Number.isFinite(item.valueWidth)).map(item => ({
    kind:"field value clipped", label:item.name, actual:Math.max(0, item.text.width - item.valueWidth), expected:0,
    value:item.value, text:item.text.width, room:item.valueWidth}));
}

// Text still cut for other causes (issue 528), as [surface, field, box or cut text, reason], for each walk. The lists
// can only shrink: a full run fails on an entry that it no longer sees cut.
const SMALLEST = " in the smallest window"; // names a leftover that only fitMinimum measures
const BADGE_ROW = "a row's badges leave its title and detail little room: a row's own order of what gives way is still to be settled";
const CUT_LEFTOVERS = {
  dialogs:[
    ["Component library" + SMALLEST, ".ui-row-title", BADGE_ROW],
    ["Component library" + SMALLEST, ".ui-row-detail", BADGE_ROW],
    ["Rules and constraints" + SMALLEST, ".ui-status-text", "between the docks the footer's status line gives way to its buttons"],
    ["Fab profiles · Sensor board", "td", "the rows' own tooltips (the rule, the source) hide the cut text"],
    ["Extensions", ".ui-row-title / Silkscreen Label Generator", "the unpacked extension's own tooltip hides the cut text"],
    ["Extensions", ".ui-row-detail / Waffle samples · 1.0.0", "the unpacked extension's own tooltip hides the cut text"],
    ["To-do list", "Linked object", "a long option; its tooltip shows it in full"],
  ],
  docks:[
    ["Dock · Library search and source" + SMALLEST, ".ui-row-title", BADGE_ROW],
    ["Dock · Library search and source" + SMALLEST, ".ui-row-detail", BADGE_ROW],
    ["Dock · calculators at 1024", "Layer", "a long option; its tooltip shows it in full"],
    ["Narrow · Rules", ".ui-status-text", "between the docks the footer's status line gives way to its buttons"],
    ["Panel · selected board cell", "Board in this cell", "a long board name; its tooltip shows it in full"],
    ["Schematic · generic resistor", "E-series", "a long option at 1280 px; its tooltip shows it in full"],
    ["Schematic · generic resistor", "Description value", "a long value scrolls inside its field"],
  ],
};
const CUT_KINDS = new Set(["field value clipped", "cut text missing from its tooltip", "cut text squeezed out of view", "field value squeezed out of view"]);
const cutEntry = (surface, metric) => entry => CUT_KINDS.has(metric.kind) && metric.actual > TOLERANCE &&
  (entry[0] === surface || metric.smallest && entry[0] === surface + SMALLEST) && [metric.box, metric.label].includes(entry[1]);

function allowedCut(walk, surface, metric) {
  return CUT_LEFTOVERS[walk].some(cutEntry(surface, metric));
}

// The leftovers that no surface in these rows measured as cut. `smallest`: whether the rows were measured in the small
// windows too (fitMinimum), without which their entries cannot be seen. `full`: whether in the full window.
function staleCuts(walk, rows, {smallest = true, full = true} = {}) {
  return CUT_LEFTOVERS[walk].filter(entry => (entry[0].endsWith(SMALLEST) ? smallest : full) && !rows.some(row => row.measurements?.some(metric => cutEntry(row.name, metric)(entry))));
}

// Cut text (#528). Text that its box cuts short in the inline direction shows in full on hover: the tooltip owner
// returns all of it, with the keys that stand in it as they are drawn. It also keeps 24 px of itself in view, and a
// section title or a stat all of itself; only a dialog's status line gives way to the actions, down to nothing
// (docs/ui-library.md, Dialogs). A workspace's settings and stage columns hold their content without a sideways
// scroll. A field's own text belongs to the clipped-field measurement above.
const CUT_TEXT_ROOM = 24;

function measureCutText(root, {room, whole}) {
  const {hosts, controls, quiet} = WaffleLazy.tooltipTargets, own = "[title],[data-tooltip],[data-tooltip-label]";
  const plain = text => text.replace(/\s+/g, " ").trim();
  // The drawn text of a box, with the keys in it: one space between the caps of a key sequence.
  const drawn = (box, keys) => {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    let text = "";
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement;
      if (parent.closest("svg,[hidden],.visually-hidden,.sr-only,[aria-hidden=true]:not(.ui-shortcut-step)") || !parent.checkVisibility({visibilityProperty:true})) continue;
      const cap = parent.closest(".ui-shortcut-cap");
      if (!cap) text += walker.currentNode.data;
      else if (keys) text += (cap.previousElementSibling || cap.parentElement.previousElementSibling ? " " : "") + walker.currentNode.data;
    }
    return plain(text);
  };
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), seen = new Set(), result = [];
  while (walker.nextNode()) {
    const run = walker.currentNode, parent = run.parentElement;
    if (!/[\p{L}\p{N}]/u.test(run.data) || parent.closest(`${quiet},svg,script,style,option,textarea,[hidden],.visually-hidden,.sr-only`) ||
        !parent.checkVisibility({visibilityProperty:true, opacityProperty:true})) continue;
    const range = document.createRange(); range.selectNodeContents(run);
    const rects = [...range.getClientRects()].filter(rect => rect.width && rect.height);
    for (let box = parent; rects.length && root.contains(box); box = box.parentElement) {
      const {overflowX:overflow, display} = getComputedStyle(box), left = box.getBoundingClientRect().left + box.clientLeft;
      if (overflow === "visible" || /^(inline|contents)$/.test(display)) continue;
      if (!rects.some(rect => rect.left < left - 1 || rect.right > left + box.clientWidth + 1)) continue;
      // Text beyond a scrolling box is a scroll away, not cut.
      // A box of 1 px by 1 px hides its text for good.
      if (/auto|scroll/.test(overflow) || Math.max(box.clientWidth, box.clientHeight) <= 1 || seen.has(box)) break;
      seen.add(box);
      const host = parent.closest(own) || parent.closest(hosts), said = host ? plain(WaffleTooltip.text(host)) : "";
      const says = text => said.toLowerCase().includes(text.toLowerCase());
      // A key at the end of a control's label is its shortcut, not a part of the label.
      const text = drawn(box, true), full = says(text) || !!host?.matches(controls) && says(drawn(box, false));
      const where = box.className ? "." + box.classList[0] : `${box.parentElement.className ? "." + box.parentElement.classList[0] + " " : ""}${box.localName}`;
      const label = `${where} / ${text}`;
      result.push({kind:"cut text missing from its tooltip", label, box:where, said, actual:Number(!full), expected:0});
      if (!box.closest(".ui-dialog-status")) result.push({kind:"cut text squeezed out of view", label, box:where, room:box.clientWidth,
        actual:Math.max(0, (whole && box.matches(whole) ? box.scrollWidth : room) - box.clientWidth), expected:0});
      break;
    }
  }
  // A row's title is cut only for what stands after it (a gap and the padding count as that), never beside free room.
  for (const title of root.querySelectorAll(".ui-row .ui-row-title")) if (title.checkVisibility() && title.scrollWidth > title.clientWidth + 1) {
    const row = title.closest(".ui-row"), style = getComputedStyle(row), end = row.getBoundingClientRect().right - parseFloat(style.paddingInlineEnd);
    const used = Math.max(...[...row.children].filter(n => n.checkVisibility()).map(n => n.getBoundingClientRect().right));
    result.push({kind:"title cut beside free room", label:title.textContent.trim(), actual:Math.max(0, Math.floor(end - used - 24)), expected:0});
  }
  for (const column of root.querySelectorAll(".ui-workspace-controls,.ui-workspace-stage")) if (column.checkVisibility())
    result.push({kind:"workspace column scrolls sideways", label:column.classList[0], actual:column.scrollWidth - column.clientWidth, expected:0});
  return result;
}

// Segmented controls: the words of every segment stand inside it on one line, at the text size shown and at the largest
// one; only a text longer than its whole group (a document's name) takes more lines. The group stays inside its row.
function measureSegments(root) {
  const page = document.documentElement, shown = page.dataset.uiFont, result = [];
  const groups = [...root.querySelectorAll(".ui-segmented")].filter(group => group.checkVisibility({visibilityProperty:true}));
  const measure = size => {
    for (const group of groups) {
      const style = getComputedStyle(group), track = group.clientWidth - parseFloat(style.paddingInlineStart) - parseFloat(style.paddingInlineEnd);
      const row = group.parentElement.getBoundingClientRect(), box = group.getBoundingClientRect(), name = group.getAttribute("aria-label") || "";
      result.push({kind:"segmented control wider than its row", label:`${name} at ${size}`, actual:Math.max(0, box.right - row.right, row.left - box.left), expected:0});
      for (const segment of group.querySelectorAll(":scope > .ui-segment")) {
        const face = segment.getBoundingClientRect(), {paddingInlineStart, paddingInlineEnd} = getComputedStyle(segment), rects = [];
        const walker = document.createTreeWalker(segment, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) if (walker.currentNode.data.trim() && !walker.currentNode.parentElement.closest("svg,.visually-hidden")) {
          const range = document.createRange(); range.selectNodeContents(walker.currentNode); rects.push(...range.getClientRects());
        }
        if (!rects.length || !face.width) continue;
        const lines = new Set(rects.map(rect => Math.round(rect.top))).size, width = Math.max(...rects.map(rect => rect.right)) - Math.min(...rects.map(rect => rect.left));
        const all = rects.reduce((sum, rect) => sum + rect.width, 0) + parseFloat(paddingInlineStart) + parseFloat(paddingInlineEnd);
        result.push({kind:"segment's words cut or broken", label:`${name} / ${segment.textContent.trim()} at ${size}`,
          actual:Math.max(0, width - face.width, lines > 1 && all < track - 2 ? all - face.width : 0), expected:0});
      }
    }
  };
  measure("the size shown");
  try { page.dataset.uiFont = "14"; measure("14 px"); }
  finally { if (shown === undefined) delete page.dataset.uiFont; else page.dataset.uiFont = shown; }
  return result;
}

// A section's heading and its actions each have their room, at the text size shown and at the largest one, and in the
// narrowest dock: actions with words leave the heading whole or go under it, and none runs past the head's end.
function measureHeadRoom(root) {
  const page = document.documentElement, shown = page.dataset.uiFont, style = root.getAttribute("style"), result = [];
  const heads = [...root.querySelectorAll(".ui-section-head:not(.ui-popover-head):has(> .ui-section-title):has(> .ui-section-actions)")]
    .filter(head => head.checkVisibility({visibilityProperty:true}));
  const ink = node => { const range = document.createRange(); range.selectNodeContents(node); return range.getBoundingClientRect().right; };
  const measure = place => {
    for (const head of heads) {
      const title = head.querySelector(":scope > .ui-section-title"), actions = head.querySelector(":scope > .ui-section-actions");
      const controls = [...actions.children].filter(node => node.getClientRects().length), label = `${title.textContent.trim()} at ${place}`;
      if (!controls.length || !head.clientWidth) continue;
      const beside = actions.getBoundingClientRect().top < title.getBoundingClientRect().bottom - 1, end = head.getBoundingClientRect().right;
      if (beside && controls.some(node => node.matches(".ui-button,.ui-segmented")))
        result.push({kind:"section title cut beside its actions", label, actual:Math.max(0, title.scrollWidth - title.clientWidth - 1), expected:0});
      // (what an action draws ends where the head ends, up to the room an icon has in its box; a quiet one's face stands out)
      result.push({kind:"section actions past the head", label, actual:Math.max(0, ...controls.map(node => ink(node) - end - 4)), expected:0});
    }
  };
  const sizes = place => {
    measure(`the size shown${place}`);
    try { page.dataset.uiFont = "14"; measure(`14 px${place}`); }
    finally { if (shown === undefined) delete page.dataset.uiFont; else page.dataset.uiFont = shown; }
  };
  sizes("");
  if (heads.length && root.closest(".dock-area")) try {
    for (const [name, value] of [["width", WaffleDock.MIN.right + "px"], ["min-width", "0"], ["flex", "none"]]) root.style.setProperty(name, value, "important");
    sizes(" in the narrowest dock");
  } finally { if (style === null) root.removeAttribute("style"); else root.setAttribute("style", style); }
  return result;
}

// E2 (docs/ui-library.md) in every dialog, whoever built it: the words of a quiet button that ends a heading end on the
// content edge, and not its unseen box. A split's panes keep their own insets.
function measureHeadEdges(root) {
  const shown = node => node.checkVisibility({visibilityProperty:true}), split = ".ui-split-manager *,.ui-split *";
  return [...root.querySelectorAll(".ui-section-actions")].filter(box => shown(box) && box.closest(".work-dialog") && !box.matches(split)).flatMap(box => {
    const last = [...box.children].filter(shown).at(-1), head = box.parentElement, words = document.createRange();
    if (!last?.matches(".ui-button[data-variant=quiet]:not(:has(svg))")) return [];
    words.selectNodeContents(last);
    return [{kind:"quiet heading action ends on the content edge", label:last.textContent.trim(), actual:words.getBoundingClientRect().right,
      expected:head.getBoundingClientRect().right - parseFloat(getComputedStyle(head).paddingRight)}];
  });
}

// A keycap in a sentence stands a space from the words beside it; only a mark that ends or closes follows it directly.
// In a row that is laid out (flex or grid) no space is drawn: there the gap itself is measured, half a space at least.
function measureCapRoom(root) {
  const apart = (cap, text) => {
    if (!/flex|grid/.test(getComputedStyle(cap.parentElement).display)) return false;
    const words = document.createRange(), box = cap.getBoundingClientRect(); words.selectNodeContents(text);
    const at = words.getBoundingClientRect();
    return Math.max(box.left - at.right, at.left - box.right) >= 2;
  };
  return [...root.querySelectorAll(".ui-shortcut:is([data-variant=keycap],[data-variant=inline-keycap])")].filter(cap => cap.checkVisibility()).flatMap(cap =>
    [[cap.previousSibling, /[\s(]$/], [cap.nextSibling, /^[\s.,;:)…]/]].filter(([text]) => text?.nodeType === Node.TEXT_NODE && text.data)
      .map(([text, open]) => ({kind:"words clear of a keycap", label:cap.parentElement.textContent.trim(), actual:Number(open.test(text.data) || apart(cap, text)), expected:1})));
}

async function cutText(scope, whole = ".ui-section-title,.ui-stat-label,.ui-stat-value") {
  await scope.evaluate(() => WaffleLazy.need("WaffleTooltip"));
  return [...await scope.evaluate(measureCutText, {room:CUT_TEXT_ROOM, whole}), ...await scope.evaluate(measureSegments),
    ...await scope.evaluate(measureHeadRoom), ...await scope.evaluate(measureHeadEdges), ...await scope.evaluate(measureCapRoom)];
}

async function preferenceGeometry(page, {narrow = false} = {}) {
  return page.locator(".prf-page").evaluate((page, narrow) => {
    const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
    const box = node => node.getBoundingClientRect();
    const metric = (kind, label, actual, expected) => ({kind, label, actual, expected});
    const textRects = node => {
      const rectangles = [], walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode;
        // Text for assistive technology only (a shortcut's spoken words) is not drawn.
        if (!text.data.trim() || !visible(text.parentElement) || text.parentElement.closest(".visually-hidden")) continue;
        const start = text.data.search(/\S/), end = text.data.trimEnd().length;
        const range = document.createRange(); range.setStart(text, start); range.setEnd(text, end);
        rectangles.push(...[...range.getClientRects()].filter(rect => rect.width && rect.height));
      }
      return rectangles;
    };
    const controlSelector = ".prf-control,.prf-check > label > input[role=switch]";
    const name = page.getAttribute("aria-label"), controls = [...page.querySelectorAll(controlSelector)].filter(visible);
    const right = controls.length ? box(controls[0]).right : null;
    const rows = [...page.querySelectorAll(".prf-row")].filter(visible);
    const result = [];
    function fits(text, boundary) {
      return text.every(rect => rect.left >= boundary.left - .5 && rect.right <= boundary.right + .5 &&
        rect.top >= boundary.top - .5 && rect.bottom <= boundary.bottom + .5);
    }
    for (const row of rows) {
      const control = row.querySelector(controlSelector), help = row.querySelector(".prf-help");
      const label = row.querySelector(".prf-label,label");
      const caption = label?.textContent.trim() || row.dataset.search || name;
      const controlBox = visible(control) ? box(control) : null;
      const labelBoxes = visible(label) ? textRects(label) : [];
      const helpBoxes = visible(help) ? textRects(help) : [];
      if (controlBox) {
        // A lone switch, button or badge fits its column (data-fit); every other control fills the 240 px column.
        if (!narrow && control.matches(".prf-control") && !row.matches("[data-fit]")) result.push(metric("preference control column width", caption, controlBox.width, 240));
        result.push(metric("preference control trailing edge", caption, controlBox.right, right));
        if (labelBoxes.length && !narrow) result.push(metric("preference label left of control", caption,
          Number(labelBoxes.every(rect => rect.right <= controlBox.left - .5)), 1));
      }
      if (labelBoxes.length && helpBoxes.length) {
        const labelStart = Math.min(...labelBoxes.map(rect => rect.left));
        const helpStart = Math.min(...helpBoxes.map(rect => rect.left));
        result.push(metric("preference help starts at its left label", caption, helpStart, labelStart));
        result.push(metric("preference help follows the label", caption,
          Number(helpBoxes[0].top >= Math.max(...labelBoxes.map(rect => rect.bottom)) - .5), 1));
        if (!narrow) {
          const sharedLine = Math.min(...helpBoxes.map(rect => rect.bottom)) - Math.max(...helpBoxes.map(rect => rect.top));
          let fitsOnOneLine = true;
          if (sharedLine <= .5) {
            const width = box(help).width, current = help.style.getPropertyValue("white-space");
            const priority = help.style.getPropertyPriority("white-space");
            try {
              help.style.setProperty("white-space", "nowrap", "important");
              const unwrapped = textRects(help);
              fitsOnOneLine = Math.max(...unwrapped.map(rect => rect.right)) - Math.min(...unwrapped.map(rect => rect.left)) <= width + .5;
            } finally {
              if (current) help.style.setProperty("white-space", current, priority);
              else help.style.removeProperty("white-space");
            }
          }
          if (fitsOnOneLine) result.push(metric("preference one-line help", caption, Number(sharedLine > .5), 1));
        }
      }
      if (labelBoxes.length) result.push(metric("preference label unclipped", caption, Number(fits(labelBoxes, box(row))), 1));
      if (helpBoxes.length) {
        const slot = box(help), end = Math.max(...helpBoxes.map(rect => rect.right));
        const overflow = Math.max(0,end - slot.right);
        result.push({...metric("preference help overflow", caption, overflow, 0), available:slot.width});
        if (overflow <= .5) {
          const phrase = help.textContent.trim();
          const duplicates = [help.getAttribute("title"),help.getAttribute("data-tooltip")]
            .some(detail => detail?.trim() === phrase);
          result.push(metric("preference visible help does not duplicate a tooltip", caption, Number(!duplicates), 1));
        }
        if (controlBox && !narrow) result.push(metric("preference help left of control", caption,
          Number(Math.min(end,slot.right) <= controlBox.left - .5), 1));
      }
      const unit = row.querySelector(".prf-stepper .prf-unit"), stepper = unit?.closest(".prf-stepper");
      if (visible(unit) && visible(stepper)) {
        const marks = textRects(unit), outer = box(stepper);
        result.push(metric("preference unit inside numeric control", caption, Number(marks.length > 0 && fits(marks, outer)), 1));
        const buttons = [...stepper.querySelectorAll("button")].filter(visible);
        result.push(metric("preference numeric step buttons", caption, buttons.length, 2));
      }
    }
    if (page.dataset.shown === "keyboard") {
      const actions = [...page.querySelectorAll(".prf-row[data-fit] > .prf-control > .ui-button:only-child")].filter(visible);
      result.push(metric("preference keyboard actions", name, Number(actions.length >= 3), 1));
      for (const action of actions) {
        const caption = action.textContent.trim(), help = action.closest(".prf-row").querySelector(".prf-help");
        result.push(metric("preference keyboard action trailing edge", caption, box(action).right, right));
        if (visible(help)) result.push(metric("preference keyboard help left of action", caption,
          Number(box(help).right <= box(action).left - .5), 1));
      }
    }
    const groups = [...page.querySelectorAll(".ui-settings-group,.thp-group")].filter(visible);
    for (const group of groups) {
      // A heading with actions sits in its head row, which stands for it.
      const heading = group.querySelector(":scope > .ui-settings-group-head,:scope > .ui-settings-group-title,:scope > .thp-heading,:scope > legend");
      const bodyRows = rows.filter(row => row.closest(".ui-settings-group,.thp-group") === group);
      const title = heading?.textContent.trim() || name;
      // No cards or rules between sections: the space above a heading separates it from the previous list.
      let previous = group.previousElementSibling;
      while (previous && !visible(previous)) previous = previous.previousElementSibling;
      if (visible(heading) && previous && !previous.matches(".prf-content-head")) {
        result.push(metric("preference section gap", title, box(heading).top - box(previous).bottom, 32));
      }
      // The first list under the heading; a toolbar on the heading's own line (Colour theme) sits beside it, not below.
      const beside = node => visible(heading) && box(node).left >= box(heading).right - .5;
      const content = [...group.children].find(node => node !== heading && visible(node) && !node.matches("hr,.prf-divider") && !beside(node));
      if (visible(heading) && content) result.push(metric("preference heading to list", title, box(content).top - box(heading).bottom, 8));
      for (const node of [...group.children].filter(node => node !== heading && visible(node) && beside(node)))
        result.push(metric("preference heading toolbar shares its line", title,
          Number(Math.abs((box(node).top + box(node).bottom) / 2 - (box(heading).top + box(heading).bottom) / 2) <= 1), 1));
      // Section headings share the page title's start edge (no card inset).
      const pageTitle = page.querySelector(".prf-page-title");
      if (visible(heading) && visible(pageTitle)) result.push(metric("preference heading starts at the page title", title, box(heading).left, box(pageTitle).left));
      for (let i = 1; i < bodyRows.length; i++) {
        const row = bodyRows[i], previous = bodyRows[i - 1];
        // Rows share hairlines: no gap between neighbours in any list.
        const expected = 0;
        result.push(metric("preference row gap", title, box(row).top - box(previous).bottom, expected));
      }
    }
    return {name, rows:rows.length, groups:groups.length, result};
  }, narrow);
}

async function keyListGeometry(scope) {
  return scope.evaluate(root => {
    const listMetrics = [];
    const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
    function textX(node) {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        const rect = range.getBoundingClientRect();
        if (rect.width) return rect.left;
      }
      return null;
    }
    for (const list of root.querySelectorAll("dl:has(.ui-shortcut)")) {
      const columns = [];
      const termsAreKeys = !!list.querySelector(":scope > dt > .ui-shortcut");
      if (!termsAreKeys && !list.querySelector(":scope > dd > .ui-shortcut")) continue;
      for (const term of list.querySelectorAll(":scope > dt")) {
        const description = term.nextElementSibling;
        if (!visible(term) || !visible(description) || description.tagName !== "DD") continue;
        const binding = termsAreKeys ? term : description, explanation = termsAreKeys ? description : term;
        const key = binding.querySelector(":scope > .ui-shortcut");
        if (!key) continue;
        columns.push({key:key.getBoundingClientRect().left, description:textX(explanation), label:explanation.textContent.trim()});
      }
      if (!columns.length) continue;
      const first = columns[0];
      for (const row of columns) for (const column of ["key", "description"]) {
        listMetrics.push({kind:`shortcut ${column} column`, label:row.label, actual:row[column], expected:first[column]});
      }
    }
    return listMetrics;
  });
}

async function dialogSections(scope) {
  return scope.evaluate(root => {
    const groups = [...root.querySelectorAll("section,fieldset,[role=group]")];
    const visible = node => node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
    const result = [];
    for (const section of groups) {
      const heading = section.querySelector(":scope > h3,:scope > h4,:scope > legend,:scope > .ui-section-heading");
      const next = heading?.nextElementSibling, previous = section.previousElementSibling;
      if (!visible(heading) || !visible(next) || !visible(previous)) continue;
      if (!previous.matches("hr,.ui-divider") && !parseFloat(getComputedStyle(previous).borderBottomWidth)) continue;
      const box = heading.getBoundingClientRect(), before = previous.getBoundingClientRect(), current = section.getBoundingClientRect();
      if (Math.min(before.right,current.right) - Math.max(before.left,current.left) <= .5) continue;
      result.push({kind:"dialog divider spacing", label:heading.textContent.trim(),
        actual:box.top - before.bottom, expected:next.getBoundingClientRect().top - box.bottom,
        relation:"greater"});
    }
    return result;
  });
}

// Section heads (docs/ui-library.md#section, #528). A section title keeps the library's face in any host, so a
// host rule such as `.work-dialog h3` cannot restyle it: the same font size and no margins as a title outside any
// dialog. The title's optical centre, halfway between its cap line and its baseline, lies on the centre line of
// every action on its head: the action's box, its icon and its own text. 0.25 CSS px, because a title centred
// by its line box instead of its cap height is about 0.3 px off. A head that adds a top inset (a rule line and
// padding) keeps the library head's full height below it, so its title still clears the hairline.
const SECTION_HEAD_TOLERANCE = 0.25;

function measureSectionHeads(root, {reader, measure, tolerance}) {
  const doc = root.ownerDocument, texts = new Function("return " + reader)()(doc, measure);
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
  const centre = box => (box.top + box.bottom) / 2;
  const library = doc.createElement("div");
  library.className = "ui-section-head"; library.style.cssText = "position:fixed;inset:0 auto auto -100000px;visibility:hidden";
  library.append(doc.createElement("h3"));
  library.firstChild.className = "ui-section-title"; library.firstChild.textContent = "Section";
  doc.body.append(library);
  // The part of a head below its top border and padding.
  const body = node => {
    const style = getComputedStyle(node);
    return node.getBoundingClientRect().height - parseFloat(style.borderTopWidth) - parseFloat(style.paddingTop);
  };
  const face = node => {
    const style = getComputedStyle(node);
    return {fontSize:parseFloat(style.fontSize), marginTop:parseFloat(style.marginTop), marginBottom:parseFloat(style.marginBottom)};
  };
  // The first painted text run inside a node, or null; option labels and hidden text paint nothing here.
  const text = node => {
    const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const run = walker.currentNode, parent = run.parentElement;
      if (!visible(parent) || parent.closest("svg,option,optgroup,[hidden],.sr-only,.visually-hidden")) continue;
      const result = texts.read(run);
      if (result) return result;
    }
    return null;
  };
  try {
    const expected = face(library.firstChild), height = body(library), result = [];
    for (const head of root.querySelectorAll(".ui-section-head")) {
      const title = head.querySelector(":scope > .ui-section-title");
      if (!visible(head) || !visible(title)) continue;
      const label = title.textContent.trim(), actual = face(title), titleText = text(title);
      const metric = (kind, value, target, extra = {}) => ({kind:`section ${kind}`, label, actual:value, expected:target, ...extra});
      result.push(metric("title font size", actual.fontSize, expected.fontSize),
        metric("title margin top", actual.marginTop, expected.marginTop),
        metric("title margin bottom", actual.marginBottom, expected.marginBottom),
        metric("head height lost under its top inset", Math.max(0, height - body(head)), 0));
      if (!titleText) continue;
      const titleCentre = texts.capCentre(titleText);
      const wrapper = head.querySelector(":scope > .ui-section-actions");
      // (actions that go under the title share no line with it)
      const under = wrapper && wrapper.getBoundingClientRect().top >= title.getBoundingClientRect().bottom - 1;
      const actions = [...(under ? [] : wrapper ? wrapper.children : [...head.children].filter(node => node !== title))].filter(visible);
      for (const action of actions) {
        const name = action.getAttribute("aria-label") || action.title || action.textContent.trim() || action.className;
        const icon = [...action.querySelectorAll("svg")].find(visible), own = text(action);
        const centres = [["box", centre(action.getBoundingClientRect())],
          ...icon ? [["icon", centre(icon.getBoundingClientRect())]] : [], ...own ? [["text", texts.capCentre(own)]] : []];
        for (const [part, value] of centres) result.push(metric(`title centred on action ${part}`, titleCentre - value, 0,
          {action:name, tolerance}));
      }
    }
    return result;
  } finally {
    texts.done(); library.remove();
  }
}

async function sectionHeads(scope) {
  return scope.evaluate(measureSectionHeads, {...textReaderSource(), tolerance:SECTION_HEAD_TOLERANCE});
}

// A window's parts (docs/ui-library.md, Body rhythm): a section stands 12 px from what comes before and after it, a box
// (a list, a table, a picture, a text box, a group a feature builds) 8 px from what is next to it, or more. Rows follow
// one another as one group, and a sentence brings its own margins, so the space between those is not judged here.
function measureParts(root) {
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === "visible" && node.getBoundingClientRect().height > 0 &&
    !/absolute|fixed/.test(getComputedStyle(node).position);
  const row = ".ui-prop-row,.ui-field-row,.ui-settings-row,.ui-checkbox-row,.ui-radio-row,label", words = "p,small,hr,.ui-prop-help,.ui-prop-error,.ui-section-note",
    head = ".ui-section-head,.ui-section-title,summary,h2,h3", other = "button,a,span:not(.ui-field-measure),.ui-section-foot,.ui-dialog-actions,.ui-dialog-head";
  const result = [], bodies = [...root.querySelectorAll(".ui-split-dialog > .ui-dialog-body")], plain = root.matches(".shell-dialog:not(.ui-split-dialog)") ? [root] : [];
  for (const [list, sections] of [[[...plain, ...bodies], false], [[...root.querySelectorAll(".ui-section")], true]]) for (const box of list) {
    if (getComputedStyle(box).display !== "block" && sections) continue;   // a feature's own grid of parts
    const parts = [...box.children].filter(visible);
    parts.slice(1).forEach((part, i) => {
      const before = parts[i], gap = part.getBoundingClientRect().top - before.getBoundingClientRect().bottom;
      if (gap < -1 || [part, before].some(n => n.matches(head) || n.matches(other))) return;
      const section = [part, before].some(n => n.matches(".ui-section"));
      if (!section && (part.matches(words) || before.matches(words) || part.matches(row) && before.matches(row))) return;
      const name = n => n.tagName.toLowerCase() + [...n.classList].map(c => "." + c).join("");
      result.push({kind:"parts too close", label:name(before) + " | " + name(part), actual:Math.max(0, (section ? 12 : 8) - gap), expected:0});
    });
  }
  // An empty state starts on the content edge: 8 px in from a pane that has no inset, and nothing further in from one that
  // has. Rows carry their text 8 px in, so in a list it does too.
  for (const empty of root.querySelectorAll(".ui-empty:not([data-centred],tr,td)")) if (visible(empty) && !empty.parentElement.matches(".ui-list")) {
    let pane = empty.parentElement; while (pane !== root && getComputedStyle(pane).overflowY === "visible") pane = pane.parentElement;
    const margin = parseFloat(getComputedStyle(empty).marginInlineStart), inset = empty.getBoundingClientRect().left - margin - pane.getBoundingClientRect().left - pane.clientLeft;
    result.push({kind:"empty state off the content edge", label:empty.textContent.trim().slice(0, 40), actual:inset > .5 ? margin : 8 - margin, expected:0});
  }
  // Several messages are the lines of one notice (docs/ui-library.md, Notice), not notices one on another.
  for (const notice of root.querySelectorAll(".ui-notice + .ui-notice")) if (visible(notice))
    result.push({kind:"notices stacked", label:notice.textContent.trim().slice(0, 40), actual:1, expected:0});
  return result;
}
const partGaps = scope => scope.evaluate(measureParts);

// Tables (docs/ui-library.md#table, 2026-12-19). The header and a text row are 28 px, a row that holds a field 36 px,
// a table of title-over-detail rows 36 px, each a whole pixel; a row that holds something taller than a field (an empty
// state, stacked fields) is only a whole pixel. No cell wraps. Each text cell's capitals are centred on its row, within
// the engine's 1/64 px layout unit; a control's box (a checkbox, badge, field) within 0.5 px, as an odd-sized box cannot
// be centred on whole pixels. The first column's text (the header's and the first row's) starts on the text edge of the
// heading above the table, within 0.5 px (text runs lie on sub-pixel positions). No box in a cell, the cell included,
// clips the ink of its own text at the top or the bottom (a descender, an accent over a capital): each text run's font
// box lies inside every box between it and the cell that clips, exactly. The first row starts on a whole pixel, so no
// hairline is smeared over two pixel rows (exact, at device scale 1).
const TABLE_CENTRE_TOLERANCE = 1 / 64;

function measureTables(root, {reader, measure, tolerance, frame}) {
  const doc = root.ownerDocument, texts = new Function("return " + reader)()(doc, measure);
  const visible = node => !!node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
  const FIELDS = "input:not([type=checkbox],[type=radio]),select,.ui-field-measure,.ui-stepper,.ui-search";
  const CONTROL = "input,select,textarea,button,.ui-badge,.ui-dot,.ui-count,.ui-chip,.ui-row-actions,.ui-field-measure,.ui-stepper,.ui-search,.ui-shortcut";
  const HEADING = "h1,h2,h3,h4,h5,.ui-dialog-title,.ui-section-title,.ui-manager-bar,.ui-workspace-stage-hd,.ui-workspace-sec-hd";
  const runs = node => {
    const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT, {acceptNode:text => text.nodeValue.trim() ? 1 : 2}), found = [];
    while (walker.nextNode()) if (visible(walker.currentNode.parentElement) && !walker.currentNode.parentElement.closest(`${CONTROL},.visually-hidden,.sr-only`)) found.push(walker.currentNode);
    return found;
  };
  const coarse = doc.defaultView.matchMedia("(any-pointer:coarse)").matches;
  const contentStart = cell => cell.getBoundingClientRect().left + parseFloat(getComputedStyle(cell).borderLeftWidth) + parseFloat(getComputedStyle(cell).paddingLeft);
  const result = [];
  try {
    for (const table of root.querySelectorAll("table.ui-table")) {
      if (!visible(table)) continue;
      const box = table.getBoundingClientRect(), label = [...table.classList].filter(name => name !== "ui-table").join(".") || "ui-table";
      const touch = coarse && table.closest(frame);
      const twoLine = !!table.querySelector(":scope > tbody > tr > td > .ui-row-text");
      const rows = [...table.querySelectorAll(":scope > thead > tr, :scope > tbody > tr")].filter(visible);
      for (const row of rows) {
        const rowBox = row.getBoundingClientRect(), centre = rowBox.top + rowBox.height / 2, head = row.parentElement.localName === "thead";
        const name = `${label} / ${head ? "header" : row.cells[0]?.textContent.trim().slice(0, 40)}`;
        // Taller than a field's 28 px: anything in a cell but a title over its detail (a 44 px touch target, shown or
        // not, an empty state, a drawing; wrapped text, which the wrap check reports), or controls stacked in one cell
        // from the first one's top to the last one's bottom.
        const tall = [...row.querySelectorAll(":scope > :is(td,th) *")].some(node => !node.closest(".ui-row-text") &&
            node.getClientRects().length && node.getBoundingClientRect().height > 28.5) ||
          [...row.cells].some(cell => {
            const boxes = [...cell.children].filter(visible).map(node => node.getBoundingClientRect());
            return boxes.length > 1 && Math.max(...boxes.map(b => b.bottom)) - Math.min(...boxes.map(b => b.top)) > 28.5;
          });
        // Touch changes body rows only. A field needs a full 44 px line, even in a one-row table.
        const field = row.querySelector(`:scope > :is(td,th) > :is(${FIELDS})`);
        const expected = field ? (touch && !head ? 44 : 36) : !head && (touch || twoLine) ? 36 : 28;
        result.push(tall
          ? {kind:"table row whole pixel", label:name, actual:rowBox.height - Math.round(rowBox.height), expected:0, tolerance:0}
          : {kind:head ? "table header height" : "table row height", label:name, actual:rowBox.height, expected, tolerance:0});
        for (const cell of row.cells) {
          if (!visible(cell)) continue;
          for (const control of tall ? [] : cell.querySelectorAll(`:scope > :is(${CONTROL})`)) if (visible(control)) {
            const own = control.getBoundingClientRect();
            result.push({kind:"table control off its row's centre", label:name, control:control.getAttribute("aria-label") || control.className || control.localName,
              actual:(own.top + own.bottom) / 2 - centre, expected:0, tolerance:.5});
          }
          if (cell.querySelector(":scope > .ui-row-text")) continue;
          const [run] = runs(cell), text = run && texts.read(run);
          if (!text) continue;
          // Lines by their tops: text cut by an ellipsis reports a second box on the same line.
          const range = doc.createRange(); range.selectNodeContents(run);
          const lines = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size;
          result.push({kind:"table cell wrapped", label:name, actual:lines, expected:1, tolerance:0});
          if (!tall) result.push({kind:"table cell text off its row's centre", label:name, cell:text.text.slice(0, 30), actual:texts.capCentre(text) - centre, expected:0, tolerance});
        }
      }
      const firstRow = rows[0]?.getBoundingClientRect().top;
      if (firstRow != null) result.push({kind:"table starts between pixels", label, actual:firstRow - Math.round(firstRow), expected:0, tolerance:0});
      for (const cell of table.querySelectorAll(":scope > * > tr > :is(td,th)")) {
        if (!visible(cell)) continue;
        const walker = doc.createTreeWalker(cell, NodeFilter.SHOW_TEXT, {acceptNode:text => text.nodeValue.trim() ? 1 : 2});
        while (walker.nextNode()) {
          const run = walker.currentNode;
          if (!visible(run.parentElement) || run.parentElement.closest(".visually-hidden,.sr-only")) continue;
          const range = doc.createRange(); range.selectNodeContents(run);
          const ink = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
          if (!ink.length) continue;
          const top = Math.min(...ink.map(rect => rect.top)), bottom = Math.max(...ink.map(rect => rect.bottom));
          for (let box = run.parentElement; box; box = box === cell ? null : box.parentElement) {
            const style = getComputedStyle(box);
            if (style.display === "inline" || style.overflowY === "visible") continue;
            const clip = box.getBoundingClientRect(), inner = clip.top + box.clientTop, under = inner + box.clientHeight;
            const cut = Math.max(0, inner - top, bottom - under);
            result.push({kind:"table cell clips its text's ink", label:`${label} / ${run.data.trim().slice(0, 30)}`, box:box.localName + "." + box.className,
              actual:cut, expected:0, tolerance:0});
          }
        }
      }
      // The heading above: the nearest heading before the table whose text edge lies at its start (a manager bar's edge
      // is its own inset, which its first control or its title starts on); one in another column does not count.
      const first = rows.map(row => row.cells[0]).filter(cell => cell && visible(cell) && cell.colSpan === 1);
      const heading = [...root.querySelectorAll(HEADING)].filter(node => visible(node) && node.getBoundingClientRect().bottom <= box.top + 1 &&
        node.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).map(node => {
        const run = runs(node)[0], x = node.matches(".ui-manager-bar") ? contentStart(node) : run && texts.read(run)?.x;
        return x >= box.left - .5 && x <= box.left + 24 ? {node, x} : null;
      }).filter(Boolean).at(-1);
      if (heading) for (const cell of first.slice(0, 2)) result.push({kind:"table first column off the heading's text edge", label:`${label} / ${cell.textContent.trim().slice(0, 40)}`,
        heading:heading.node.textContent.trim().slice(0, 40), actual:contentStart(cell) - heading.x, expected:0, tolerance:.5});
    }
    return result;
  } finally {
    texts.done();
  }
}

async function tableGeometry(scope) {
  return scope.evaluate(measureTables, {...textReaderSource(), tolerance:TABLE_CENTRE_TOLERANCE, frame:LIBRARY_FRAME});
}

// The surface's own box lies inside the layout viewport, so a dialog or popover with no fields, sections or key
// lists still fails when it opens partly or wholly off screen.
async function viewportGeometry(scope) {
  return scope.evaluate(root => {
    const box = root.getBoundingClientRect(), view = document.documentElement;
    const label = root.getAttribute("aria-label") || root.querySelector("h1,h2,h3,.ui-dialog-title")?.textContent.trim() || root.className;
    return [["left", -box.left], ["top", -box.top], ["right", box.right - view.clientWidth], ["bottom", box.bottom - view.clientHeight]]
      .map(([edge, overflow]) => ({kind:"surface viewport overflow", label, edge, actual:Math.max(0, overflow), expected:0,
        box:{left:box.left, top:box.top, right:box.right, bottom:box.bottom}, viewport:{width:view.clientWidth, height:view.clientHeight}}));
  });
}

// The smallest window the desktop hosts allow (native/macos/main.swift, MainWindow.cs, waffle.py), a common laptop's
// 1024 px, where both side bars are open beside the surface, and one between them: a layout made for the smallest window
// must also hold above it. (At 1024 px a table or a strip of tabs may end a few px past its box: at some width each does.)
const MINIMUM_WINDOW = {width:770, height:500}, SMALL_WINDOWS = [MINIMUM_WINDOW, {width:850, height:600}, {width:1024, height:720}];

// Whether a surface can be used in the room it has:
// - every control lies inside each box that clips it, or inside one that scrolls to it, and inside the window;
// - a column never presses a child below the child's own content, unless the child scrolls;
// - a pane that scrolls shows at least two rows of its content, and does not scroll sideways by a sliver;
// - a row's icon, texts and badges lie beside each other, and no text is stacked word by word in a strip;
// - the label of a button, segment, tab, chip or badge stays inside its own box.
function measureFit(root) {
  const CONTROL = "button,input,select,textarea,a[href],summary,[role=button],[role=tab],[role=switch],[role=combobox]";
  const HIDDEN = ".visually-hidden,.sr-only,[inert]", result = [];
  const shown = node => node.getClientRects().length && node.checkVisibility({visibilityProperty:true}) && !node.closest(HIDDEN);
  const name = node => node.localName + (node.classList.length ? "." + [...node.classList].slice(0, 2).join(".") : "");
  const say = node => (node.getAttribute("aria-label") || node.textContent || node.placeholder || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const add = (kind, node, actual, more) => result.push({kind, label:`${name(node)} / ${say(node)}`, actual, expected:0, tolerance:2, ...more});
  const scrolls = value => /auto|scroll/.test(value), style = getComputedStyle;
  const textRects = node => {
    const range = document.createRange(); range.selectNodeContents(node);
    return [...range.getClientRects()].filter(rect => rect.width > 1 && rect.height > 1);
  };
  // The part of a row's text that its own box leaves in view.
  const drawn = node => {
    const box = node.getBoundingClientRect(), clips = style(node).overflowX !== "visible";
    return textRects(node).map(({left, right, top, bottom}) => clips ? {left:Math.max(left, box.left), right:Math.min(right, box.right), top, bottom} : {left, right, top, bottom});
  };
  // How far `node` sticks out of the boxes that clip it, on the axes where nothing scrolls to it.
  const cut = node => {
    const box = node.getBoundingClientRect(), past = {x:0, y:0}, free = {x:false, y:false};
    let by = "";
    for (let clip = node.parentElement; clip; clip = clip.parentElement) {
      const css = style(clip), edge = clip === document.documentElement ? {left:0, top:0, right:innerWidth, bottom:innerHeight} : clip.getBoundingClientRect();
      for (const [axis, start, end, overflow] of [["x", "left", "right", css.overflowX], ["y", "top", "bottom", css.overflowY]]) {
        if (free[axis] || css.display === "contents") continue;
        if (scrolls(overflow)) free[axis] = true;
        else if (overflow !== "visible" || clip === document.documentElement) {
          const over = Math.max(edge[start] - box[start], box[end] - edge[end]);
          if (over > past[axis]) { past[axis] = over; by = name(clip); }
        }
      }
      if (css.position === "fixed" || clip.matches(":modal,:popover-open")) clip = document.body;
    }
    return {actual:Math.max(past.x, past.y), by};
  };
  for (const node of root.querySelectorAll(CONTROL)) if (shown(node)) {
    const {actual, by} = cut(node);
    add("control out of reach", node, actual, {by});
  }
  for (const node of [root, ...root.querySelectorAll("*")]) {
    if (!shown(node) || node.closest("svg,select,textarea")) continue;
    const css = style(node);
    if (scrolls(css.overflowY) && node.scrollHeight > node.clientHeight + 4) add("scrolling pane too low", node, Math.max(0, 48 - node.clientHeight), {content:node.scrollHeight});
    const over = node.scrollWidth - node.clientWidth;
    if (scrolls(css.overflowX) && over > 0) {
      add("scrolls sideways by a sliver", node, over < 24 ? over : 0);
      add("scrolling pane too narrow", node, Math.max(0, 120 - node.clientWidth), {content:node.scrollWidth});
    }
    if (css.display.endsWith("flex") && css.flexDirection.startsWith("column") || css.display.endsWith("grid")) for (const child of node.children) {
      const own = style(child);
      if (!shown(child) || scrolls(own.overflowY) || /absolute|fixed/.test(own.position) || !/^(flex|grid|block)$/.test(own.display) || child.matches(CONTROL)) continue;
      const bottoms = [...child.childNodes].flatMap(part => part.nodeType === 3 ? textRects(part) :
        part.nodeType === 1 && shown(part) && !/absolute|fixed/.test(style(part).position) ? [part.getBoundingClientRect()] : []).map(rect => rect.bottom);
      if (bottoms.length) add("content pressed out of its box", child, Math.max(0, Math.max(...bottoms) - child.getBoundingClientRect().bottom), {tolerance:4});
    }
  }
  for (const row of root.querySelectorAll(".ui-row")) if (shown(row)) {
    const parts = [...row.querySelectorAll(".ui-row-icon,.ui-row-title,.ui-row-detail,.ui-row-meta,.ui-badge")].filter(shown)
      .map(node => ({node, rects:node.matches(".ui-row-icon,.ui-badge") ? [node.getBoundingClientRect()] : drawn(node)}));
    for (const [index, a] of parts.entries()) for (const b of parts.slice(index + 1)) if (!a.node.contains(b.node))
      add("row parts overlap", row, Math.max(0, ...a.rects.flatMap(p => b.rects.map(q =>
        Math.min(p.right - q.left, q.right - p.left, p.bottom - q.top - 2, q.bottom - p.top - 2)))), {parts:[name(a.node), name(b.node)]});
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const run = walker.currentNode, node = run.parentElement;
    if (!/[\p{L}\p{N}]/u.test(run.data) || node.closest("svg,option,textarea") || !shown(node)) continue;
    const rects = textRects(run), width = Math.max(...rects.map(rect => rect.right)) - Math.min(...rects.map(rect => rect.left));
    if (rects.length > 3 && width < 72) add("text stacked in a strip", node, rects.length - 3, {width, tolerance:0});
    // A part that cuts its own text (an ellipsis) keeps it inside: that text is measured by measureCutText.
    const control = node.closest("button,.ui-segment,[role=tab],.ui-chip,.ui-badge"), box = control?.getBoundingClientRect();
    let own = node;
    while (control && own !== control && style(own).overflowX === "visible") own = own.parentElement;
    if (control && style(own).overflowX === "visible") add("label runs out of its control", control, Math.max(0, ...rects.flatMap(rect => [box.left - rect.left, rect.right - box.right])));
  }
  return result;
}

// In the smallest window a field, a title and a stat may be cut, like any other text: 24 px of it stay in view.
async function fit(page, session, scope) {
  const fieldTexts = fieldClipResults(await fields(page, session, scope)).map(metric => ({...metric, kind:"field value squeezed out of view",
    actual:Math.max(0, Math.min(CUT_TEXT_ROOM, metric.text) - metric.room)}));
  return [...await scope.evaluate(measureFit), ...fieldTexts, ...await cutText(scope, null)];
}

const settle = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

// A drawing keeps its height while the pointer moves over it: the coordinates and hints it brings take no room from it.
async function drawingHeights(page, scope) {
  const result = [];
  for (const canvas of await scope.locator("canvas[tabindex]:visible").elementHandles()) {
    const {x, y, width, height} = await canvas.boundingBox(), label = await canvas.getAttribute("aria-label");
    await page.mouse.move(x + width / 2 - 5, y + height / 2);
    await page.mouse.move(x + width / 2, y + height / 2);
    await settle(page);
    const now = await canvas.evaluate(node => node.getBoundingClientRect().height);
    result.push({kind:"drawing resized by the pointer", label, actual:now, expected:height}, {kind:"drawing too low", label, actual:Math.max(0, 120 - now), expected:0});
  }
  return result;
}

// Gives the window another size, and waits until the page has heard of it and placed its surfaces again: Playwright returns
// before the resize event, and what is sized by an observer follows it a frame later.
async function resizeWindow(page, size) {
  const now = page.viewportSize();
  if (now.width === size.width && now.height === size.height) return;
  await page.evaluate(() => { globalThis.windowResized = new Promise(resolve => addEventListener("resize", resolve, {once:true})); });
  await page.setViewportSize(size);
  await page.evaluate(() => globalThis.windowResized);
  await settle(page);
  await settle(page);
}

// Both walks measure every surface in the small windows as well, after opening it in their own, so a surface that
// keeps the size or the place it had there fails too. That holds for popovers and menus as well: they are placed again
// with the window (WaffleLayer.placed), and stand where they opened once it has its size back, wherever the pointer
// went. One that closes with a resize (an option list) is measured where it opened.
async function fitMinimum(page, session, scope) {
  const size = page.viewportSize(), {width, height} = MINIMUM_WINDOW, result = [];
  // A dialog or tool (not a panel's content, which its dock scrolls) also lies inside the window itself.
  const own = await scope.evaluate(node => node.hasAttribute("data-geometry-surface"));
  const measure = async () => [...own ? await viewportGeometry(scope) : [], ...await fit(page, session, scope), ...await drawingHeights(page, scope)].map(metric => ({...metric, smallest:true}));
  if (size.width < width) return [];
  if (size.width === width && size.height === height) return measure();
  const place = () => scope.evaluate(node => { const {left, top} = node.getBoundingClientRect(); return node.matches("[data-placed]") ? {left, top} : {}; });
  const opened = await place();
  try {
    for (const small of SMALL_WINDOWS) {
      await resizeWindow(page, small);
      if (await scope.isVisible()) result.push(...(await measure()).filter(metric => small.width < 1024 || metric.kind !== "scrolls sideways by a sliver")
        .map(metric => ({...metric, window:small.width})));
    }
    // The hand on the window's corner.
    if ("left" in opened) await page.mouse.move(MINIMUM_WINDOW.width - 2, MINIMUM_WINDOW.height - 2);
  } finally {
    await resizeWindow(page, size);
  }
  if (await scope.isVisible()) for (const [edge, actual] of Object.entries(await place()))
    result.push({kind:"surface not back in its place", label:await scope.getAttribute("class"), edge, actual, expected:opened[edge], tolerance:1});
  return result;
}

// A walk's fixture once more, opened in the smallest window.
function inMinimumWindow(page, {name, open, finish}) {
  let size;
  return {name:name + SMALLEST, async open() {
    size = page.viewportSize();
    await page.setViewportSize(MINIMUM_WINDOW);
    return open();
  }, async finish() {
    try { await finish?.(); } finally { await page.setViewportSize(size); }
  }};
}

// A library editor's Insert at pointer launcher (touch only, library-panel-ui.js) sits on its canvas's bottom-end
// corner, 12 px in, and covers none of the editor's controls: it once covered the footer's last button.
async function assertLauncher(target) {
  const placed = await target.evaluate(surface => {
    const launcher = surface.querySelector(".palette-insert-launch");
    if (!launcher?.getClientRects().length) return null;
    const box = launcher.getBoundingClientRect(), canvas = surface.paletteSurface.canvas.getBoundingClientRect();
    const covered = [...surface.querySelectorAll("button,input,select,textarea,[role=tab]")]
      .filter(node => node !== launcher && node.getClientRects().length).filter(node => {
        const other = node.getBoundingClientRect();
        return other.right > box.left && other.left < box.right && other.bottom > box.top && other.top < box.bottom;
      }).map(node => node.textContent.trim() || node.getAttribute("aria-label"));
    return {end:canvas.right - box.right, bottom:canvas.bottom - box.bottom, covered};
  });
  if (!placed) return;
  assert.deepEqual(placed.covered, [], "The Insert at pointer launcher covers none of the editor's controls.");
  assert.deepEqual([placed.end, placed.bottom], [12, 12], "The launcher sits 12 px inside its canvas's bottom-end corner.");
}

function failures(metrics) {
  return metrics.filter(({actual, expected, relation, tolerance}) => relation === "greater" ? !(actual > expected + TOLERANCE) : !near(actual, expected, tolerance));
}

async function assertPerturbation(locator, label, mutate, measure) {
  const baseline = await measure(), style = await locator.getAttribute("style");
  assert.ok(Number.isFinite(baseline), `A measured baseline is needed for ${label}`);
  try {
    await mutate();
    const perturbed = await measure();
    assert.ok(near(Math.abs(perturbed - baseline), 1) && !near(perturbed, baseline),
      `${label}: a one-pixel physical perturbation must fail (${baseline} to ${perturbed})`);
    return {label, baseline, perturbed};
  } finally {
    await locator.evaluate((node, previous) => previous === null ? node.removeAttribute("style") : node.setAttribute("style", previous), style);
  }
}

async function changesByPixel(locator, property, measure, label = property) {
  const original = await locator.evaluate((node, name) => parseFloat(getComputedStyle(node).getPropertyValue(name)), property);
  assert.ok(Number.isFinite(original), `A numeric computed value is needed to perturb ${property}`);
  return assertPerturbation(locator, label, () => locator.evaluate((node, [name, value]) => {
    node.style.setProperty(name, `${value}px`, "important");
  }, [property, original + 1]), measure);
}

async function shiftsByPixel(locator, axis, measure, label) {
  return assertPerturbation(locator, label, () => locator.evaluate((node, axis) => {
    const original = getComputedStyle(node).transform;
    node.style.setProperty("transform", `${original === "none" ? "" : original} translate${axis}(1px)`, "important");
  }, axis), measure);
}

module.exports = {FIELD, near, fields, fieldResults, measureFieldText, fieldTextResults, assertFieldTextPerturbations,
  assertStackedCaptionPerturbation, FIELD_TEXT_CONTROL,
  preferenceGeometry, keyListGeometry, dialogSections, viewportGeometry, assertLauncher, failures, changesByPixel, shiftsByPixel,
  sectionHeads, partGaps, tableGeometry, fieldClipResults, cutText, allowedCut, staleCuts,
  fitMinimum, inMinimumWindow, resizeWindow};
