"use strict";

// Roles and accessible names of the controls in one opened surface, as Chromium's accessibility tree computes them
// (CDP Accessibility.queryAXTree), with a locator hint for each so a missing name can be found in the source.

// Roles a person operates or lands on. A focusable node of any other role is kept as well.
const ROLES = new Set(["DisclosureTriangle", "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio",
  "switch", "slider", "spinbutton", "tab", "tablist", "tabpanel", "menu", "menubar", "menuitem", "menuitemcheckbox",
  "menuitemradio", "tree", "treeitem", "treegrid", "grid", "gridcell", "table", "row", "dialog", "alertdialog", "group",
  "radiogroup", "toolbar", "region", "status", "alert", "log", "progressbar", "scrollbar", "separator"]);
// Roles that are unusable without a name (WAI-ARIA "name required", plus the containers a screen reader announces
// by name when focus enters them). A focusable node of a generic role needs one too.
const NAME_REQUIRED = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox",
  "radio", "switch", "slider", "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "tree", "treeitem",
  "treegrid", "grid", "table", "DisclosureTriangle", "dialog", "alertdialog", "progressbar"]);
const STATE = ["focusable", "disabled", "checked", "pressed", "expanded", "selected", "haspopup", "multiselectable",
  "readonly", "required", "invalid", "orientation", "level", "hiddenRoot", "modal", "valuetext"];

const attributesOf = node => {
  const result = {};
  for (let index = 0; index < (node.attributes || []).length; index += 2) result[node.attributes[index]] = node.attributes[index + 1];
  return result;
};

function domIndex(root) {
  const byBackend = new Map(), labels = new Map();
  const walk = (node, parent) => {
    const entry = {node, parent, attributes:attributesOf(node)};
    byBackend.set(node.backendNodeId, entry);
    if (node.nodeName === "LABEL" && entry.attributes.for) labels.set(entry.attributes.for, entry);
    for (const child of [...(node.shadowRoots || []), ...(node.children || [])]) walk(child, entry);
  };
  walk(root, null);
  return {byBackend, labels};
}

function textOf(entry, skip) {
  if (!entry || entry === skip) return "";
  const {node} = entry;
  if (node.nodeType === 3) return node.nodeValue;
  if (["SCRIPT", "STYLE", "TEMPLATE"].includes(node.nodeName)) return "";
  return (node.children || []).map(child => textOf({node:child, attributes:attributesOf(child)}, skip)).join(" ");
}

// What a button with no words of its own draws, or null for a button with words: its glyph and its icon's shapes. A
// sprite's shapes are in the <use> element's shadow tree, so a drawn copy of an icon matches the sprite's.
const SHAPES = new Set(["path", "circle", "rect", "line", "polyline", "polygon", "ellipse"]);
const GEOMETRY = ["d", "cx", "cy", "r", "rx", "ry", "x", "y", "width", "height", "x1", "y1", "x2", "y2", "points"];
function iconOf(entry) {
  const glyph = textOf(entry).trim();
  if (/[\p{L}\p{N}]/u.test(glyph)) return null;
  const parts = glyph ? [glyph] : [];
  const walk = node => {
    if (SHAPES.has(node.nodeName)) {
      const attributes = attributesOf(node);
      parts.push([node.nodeName, ...GEOMETRY.filter(key => attributes[key] != null).map(key => `${key}=${attributes[key]}`)].join(" "));
    }
    for (const child of [...(node.shadowRoots || []), ...(node.children || [])]) walk(child);
  };
  walk(entry.node);
  // An icon the stylesheet draws: the classes that choose it.
  return parts.join("; ") || `.${(entry.attributes.class || "").trim().split(/\s+/).join(".")}`;
}

const clean = (text, limit = 60) => text.replace(/\s+/g, " ").trim().slice(0, limit);

function hint(dom, backendNodeId) {
  const entry = dom.byBackend.get(backendNodeId);
  if (!entry) return {};
  const {node, attributes} = entry;
  const tag = node.nodeName.toLowerCase();
  const classes = (attributes.class || "").split(/\s+/).filter(Boolean);
  const keep = ["id", "type", "role", "name", "data-action", "data-id", "data-key", "data-value", "data-command",
    "data-tab", "data-field", "data-tool-surface", "placeholder", "aria-label", "aria-labelledby", "title", "data-tooltip"];
  const picked = Object.fromEntries(keep.filter(key => attributes[key] != null).map(key => [key, clean(attributes[key], 80)]));
  // The caption nearest the control: its label[for], else the text before it in its label, row or section.
  let caption = attributes.id && dom.labels.get(attributes.id) ? clean(textOf(dom.labels.get(attributes.id))) : "";
  const ownText = clean(textOf({node, attributes}), 200);
  for (let child = entry, up = entry.parent, depth = 0; !caption && up && depth < 4; child = up, up = up.parent, depth++) {
    const kids = [...(up.node.children || [])];
    for (let index = kids.indexOf(child.node) - 1; !caption && index >= 0; index--) {
      caption = clean(textOf({node:kids[index], attributes:attributesOf(kids[index])}));
    }
  }
  const siblings = (entry.parent?.node.children || []).filter(child => child.nodeType === 1);
  const path = [];
  for (let up = entry.parent, depth = 0; up && depth < 3; up = up.parent, depth++) {
    if (up.node.nodeType !== 1) continue;
    const upClass = (up.attributes.class || "").split(/\s+/).filter(Boolean).slice(0, 2).join(".");
    path.unshift(up.node.nodeName.toLowerCase() + (upClass ? `.${upClass}` : ""));
  }
  return {tag, classes, attributes:picked, text:clean(ownText), caption, index:siblings.indexOf(node), path:path.join(" > "), icon:iconOf(entry)};
}

function sourceOf(name) {
  const winner = (name?.sources || []).find(source => source.value && !source.superseded && source.value.value !== "");
  if (!winner) return null;
  return winner.attribute || winner.nativeSource || winner.type;
}

// Every interesting node under the element `selector` names (it must match exactly one element in the page).
async function dumpSurface(session, selector) {
  if (!session.__accessibilityEnabled) {
    await session.send("Accessibility.enable");
    session.__accessibilityEnabled = true;
  }
  const {result} = await session.send("Runtime.evaluate", {expression:`document.querySelector(${JSON.stringify(selector)})`,
    objectGroup:"accessible-names"});
  if (!result.objectId) return null;
  try {
    const {node} = await session.send("DOM.describeNode", {objectId:result.objectId, depth:-1, pierce:true});
    const {nodes} = await session.send("Accessibility.queryAXTree", {objectId:result.objectId});
    const dom = domIndex(node);
    const controls = [];
    for (const ax of nodes) {
      if (ax.ignored) continue;
      const role = ax.role?.value || "";
      const properties = Object.fromEntries((ax.properties || []).map(property => [property.name, property.value?.value]));
      if (!ROLES.has(role) && !properties.focusable) continue;
      const state = Object.fromEntries(STATE.filter(key => properties[key] !== undefined).map(key => [key, properties[key]]));
      controls.push({role, name:ax.name?.value || "", nameFrom:sourceOf(ax.name), description:ax.description?.value || "",
        state, hint:hint(dom, ax.backendDOMNodeId)});
    }
    return controls;
  } finally {
    await session.send("Runtime.releaseObjectGroup", {objectGroup:"accessible-names"});
  }
}

// Roles a focusable node may have without a name of its own: containers announced by their content or heading.
const CONTAINERS = new Set(["generic", "none", "presentation", "row", "gridcell", "cell", "list", "listitem",
  "group", "region", "tabpanel", "paragraph", "image", "img", "note", "status", "alert", "log", "scrollbar", "separator",
  "toolbar", "radiogroup", "tablist", "menu", "menubar", "heading", "article", "form", "document", "StaticText",
  "LabelText", "Section", "columnheader", "rowheader", "figure", "code", "complementary", "navigation", "main",
  "contentinfo", "banner", "search", "DescriptionList", "term", "definition", "Iframe"]);

// Why a control's name tells a person nothing, or null: empty, only a glyph, or a number taken from its placeholder.
function poorName(control) {
  const name = control.name.trim();
  if (!name) return "empty";
  if (!/[\p{L}\p{N}]/u.test(name)) return "glyph";
  if (control.nameFrom === "placeholder" && /^[\d\s.,:%+\-−]+$/.test(name)) return "placeholder";
  return null;
}

// Chromium exposes a details element as a group and its summary as a DisclosureTriangle.
// Both need names, while other groups can rely on their content.
function unnamed(controls) {
  return controls.filter(control => (NAME_REQUIRED.has(control.role) || control.hint.tag === "details" ||
    (control.state.focusable === true && !CONTAINERS.has(control.role))) && poorName(control));
}

// Icon-only buttons shown together that share their icon and their name: nothing tells a person which is which.
function alike(controls) {
  const groups = Map.groupBy(controls.filter(control => control.role === "button" && control.hint.icon),
    control => `${control.hint.icon}\n${control.name.trim()}`);
  return [...groups.values()].filter(group => group.length > 1);
}

module.exports = {dumpSurface, unnamed, alike, poorName};
