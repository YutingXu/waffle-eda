"use strict";

// The checkout owns canonical app paths. Walk it once per process; JavaScriptCore
// receives that same inventory and does not enumerate the directory itself.
// Aliases are historical names whose basename is not the current file.
// butter-catalog.js stays pointed at the generated, untracked command catalog.
const fs = require("node:fs");
const path = require("node:path");

const app = path.resolve(__dirname, "../../app");
const aliases = {
  "butter-ai-ui.js": "packages/ai-assistant/ai-ui.js",
  "butter-ai.js": "packages/ai-assistant/ai-service.js",
  "butter-ai.json": "shell/commands-keymap/descriptors/ai.json",
  "butter-catalog.js": "shell/commands-keymap/command-catalog.js",
  "butter-datasheets.js": "packages/datasheets/datasheet-commands.js",
  "butter-datasheets.json": "shell/commands-keymap/descriptors/datasheets.json",
  "butter-drop.js": "shell/commands-keymap/design-drop-service.js",
  "butter-drop.json": "shell/commands-keymap/descriptors/drop.json",
  "butter-editor.js": "shell/commands-keymap/editor-command-host.js",
  "butter-intel-ui.css": "shell/workbench/workspace-tools.css",
  "butter-intel-ui.js": "shell/workbench/workspace-tools.js",
  "butter-links-ui.js": "packages/slides-views/links-ui.js",
  "butter-links.js": "packages/slides-views/link-commands.js",
  "butter-links.json": "shell/commands-keymap/descriptors/links.json",
  "butter-macros-ui.js": "packages/macros/macros-ui.js",
  "butter-macros.js": "packages/macros/macro-service.js",
  "butter-macros.json": "shell/commands-keymap/descriptors/macros.json",
  "butter-motion.js": "packages/editor-tools/motion-service.js",
  "butter-motion.json": "shell/commands-keymap/descriptors/motion.json",
  "butter-numericFields.js": "packages/calculations/numeric-field-commands.js",
  "butter-numericFields.json": "shell/commands-keymap/descriptors/numeric-fields.json",
  "butter-odb.js": "packages/fab-outputs/odb-commands.js",
  "butter-odb.json": "shell/commands-keymap/descriptors/odb.json",
  "butter-query-service.js": "packages/query/query-service.js",
  "butter-query-ui.js": "packages/query/query-ui.js",
  "butter-query.js": "packages/query/query-commands.js",
  "butter-query.json": "shell/commands-keymap/descriptors/query.json",
  "butter-savedViews.js": "packages/slides-views/saved-view-commands.js",
  "butter-savedViews.json": "shell/commands-keymap/descriptors/saved-views.json",
  "butter-slides.js": "packages/slides-views/slide-commands.js",
  "butter-slides.json": "shell/commands-keymap/descriptors/slides.json",
  "butter-tables.js": "packages/tables/table-commands.js",
  "butter-tables.json": "shell/commands-keymap/descriptors/tables.json",
  "butter-visualHistory.js": "packages/history-diff-merge/visual-history-commands.js",
  "butter-visualHistory.json": "shell/commands-keymap/descriptors/visual-history.json",
  "butter-windows-ui.js": "shell/project-io-staging/window-commands-ui.js",
  "butter-windows.js": "shell/project-io-staging/window-commands.js",
  "butter-windows.json": "shell/commands-keymap/descriptors/windows.json",
  "butter.js": "shell/commands-keymap/command-broker.js",
  "motion.js": "shell/workbench/editor-motion.js",
};
const inventories = new Map();

function walk(root) {
  const found = new Map();
  const collisions = new Set();
  const visit = dir => {
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!entry.isFile() || entry.name === "commands.json") continue; // each owner of commands has one: name it by its path
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (found.has(entry.name) || collisions.has(entry.name)) {
        collisions.add(entry.name);
        found.delete(entry.name);
        continue;
      }
      found.set(entry.name, relative);
    }
  };
  visit(root);
  if (collisions.size)
    throw new Error("app source basename collision: " + [...collisions].sort().join(", "));
  return found;
}

function inventoryFrom(root) {
  const resolved = path.resolve(root || app);
  if (inventories.has(resolved)) return inventories.get(resolved);
  const injected = resolved === app && globalThis.ATRIUM_APP_SOURCE_INVENTORY;
  const built = injected ? new Map(globalThis.ATRIUM_APP_SOURCE_INVENTORY) : walk(resolved);
  inventories.set(resolved, built);
  return built;
}

function relativeName(name) {
  if (Object.hasOwn(aliases, name)) return aliases[name];
  const table = inventoryFrom();
  if (table.has(name)) return table.get(name);
  const script = name + ".js";
  if (Object.hasOwn(aliases, script)) return aliases[script];
  if (table.has(script)) return table.get(script);
  // A name with its old folder still finds the file when the new path ends with it.
  const slash = name.lastIndexOf("/");
  const current = slash > 0 ? table.get(name.slice(slash + 1)) : null;
  if (current && current.endsWith("/" + name)) return current;
  return name;
}

function appFileFrom(base, ...parts) {
  return path.join(base, relativeName(parts.join("/")));
}

// Loads lazy modules as the editor's loader does: app/lazy.js's own table names each module's files and
// the modules it needs first, in order, so a suite cannot leave out a dependency the editor loads.
// require's cache skips files already loaded.
function needFrom(base, ...names) {
  if (!globalThis.WaffleLazy) require(path.join(base, "lazy.js"));
  for (const file of globalThis.WaffleLazy.files(names.flat())) require(appFileFrom(base, file));
}

exports.inventoryFrom = inventoryFrom;
exports.needFrom = needFrom;
exports.need = (...names) => needFrom(app, ...names);
exports.appFileFrom = appFileFrom;
exports.appFile = (...parts) => appFileFrom(app, ...parts);
