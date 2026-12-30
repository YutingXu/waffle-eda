"use strict";
// The title of a step of the agent's draft (mcp/agent-draft-tools.js), in the app's words: "Route VOUT", "Move R2, C1".
//   title(tool, {action, parts, nets, count, value})   action: which of the tool's actions. parts, nets: the names it is
//                                               about; else count, how many objects. value: the one value that they all get
//   kind(kind)                                  an object's kind, inside a sentence: "pour", "net label"
globalThis.WaffleDraftTitles = (() => {
  const t = WaffleI18n.define({
    "draft.move": "Move {what}", "draft.change": "Change {what}", "draft.set": "Set {what} to {value}", "draft.delete": "Delete {what}", "draft.place": "Place {what}",
    "draft.route": "Route {what}", "draft.routeAll": "Route the open connections", "draft.connect": "Connect {what}",
    "draft.board": "Update the board from the schematic", "draft.sheets": "Update the schematic from the board",
    "draft.pour": "Pour {what}", "draft.shelve": "Shelve {what}", "draft.restore": "Restore {what}", "draft.pourOrder": "Change the pour order",
    "draft.vias": "Add stitching vias for {what}", "draft.viasRemove": "Remove the stitching vias of {what}", "draft.viasAgain": "Place the stitching vias of {what} again",
    "draft.more": "{names} and {count} more", "draft.objects": "{count, plural, one {# object} other {# objects}}",
    "draft.kind": "{kind, select, part {part} track {track} arc {arc} via {via} pad {pad} polygon {pour} label {text} text {text} graphic {graphic} wire {wire} junction {junction} other {}}"
  });
  const NAMES = 3, short = name => String(name).length > 40 ? String(name).slice(0, 39) + "…" : String(name);
  // The schematic's own objects are named as it names them (WaffleSchObjects.LABELS).
  const kind = k => t("draft.kind", {kind: k}) || WaffleI18n.text(WaffleSchObjects.kindLabel(k, "lower")) || k;
  function what({parts = [], nets = [], count}) {
    const names = [...new Set([...parts, ...nets].filter(Boolean).map(short))], shown = names.slice(0, NAMES).join(", ");
    if (!names.length || new Set(parts).size < parts.length) return t("draft.objects", {count: parts.length || count});   // names that several share do not tell how many
    return names.length > NAMES ? t("draft.more", {names: shown, count: names.length - NAMES}) : shown;
  }
  const TITLES = {
    move_parts: "draft.move", set_values: "draft.change", delete_objects: "draft.delete", place_part: "draft.place", route_connection: "draft.route", autoroute_nets: "draft.route",
    connect_pins: "draft.connect", update_board: {pcb: "draft.board", schematic: "draft.sheets"},
    pour_copper: {add: "draft.pour", change: "draft.change", shelve: "draft.shelve", restore: "draft.restore", move_up: "draft.pourOrder", move_down: "draft.pourOrder"},
    stitch_vias: {place: "draft.vias", remove: "draft.viasRemove", regenerate: "draft.viasAgain"}
  };
  function title(tool, about) {
    const row = TITLES[tool];
    if (tool === "autoroute_nets" && !about.nets.length && !about.parts.length) return t("draft.routeAll");
    if (tool === "set_values" && about.value) return t("draft.set", {what: what(about), value: short(about.value)});
    return t(typeof row === "string" ? row : row[about.action], {what: what(about)});
  }
  return Object.freeze({title, kind});
})();
