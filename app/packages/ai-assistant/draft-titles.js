"use strict";
// The title of a step of the agent's draft (mcp/agent-draft-tools.js), in the app's words: "Route VOUT", "Move R2, C1".
//   title(tool, {parts, nets, count})   the names of the parts and nets it is about; else how many objects
globalThis.WaffleDraftTitles = (() => {
  const t = WaffleI18n.define({
    "draft.move": "Move {what}", "draft.change": "Change {what}", "draft.delete": "Delete {what}", "draft.place": "Place {what}",
    "draft.route": "Route {what}", "draft.routeAll": "Route the open connections", "draft.connect": "Connect {what}",
    "draft.board": "Update the board from the schematic", "draft.pour": "Pour {what}", "draft.vias": "Add stitching vias for {what}",
    "draft.more": "{names} and {count} more", "draft.objects": "{count, plural, one {# object} other {# objects}}"
  });
  const NAMES = 3, short = name => String(name).length > 40 ? String(name).slice(0, 39) + "…" : String(name);
  function what({parts = [], nets = [], count}) {
    const names = [...new Set([...parts, ...nets].filter(Boolean).map(short))], shown = names.slice(0, NAMES).join(", ");
    if (!names.length || new Set(parts).size < parts.length) return t("draft.objects", {count: parts.length || count});   // names that several share do not tell how many
    return names.length > NAMES ? t("draft.more", {names: shown, count: names.length - NAMES}) : shown;
  }
  const TITLES = {
    move_parts: w => t("draft.move", {what: w}), set_values: w => t("draft.change", {what: w}), delete_objects: w => t("draft.delete", {what: w}), place_part: w => t("draft.place", {what: w}),
    route_connection: w => t("draft.route", {what: w}), autoroute_nets: (w, about) => about.nets.length ? t("draft.route", {what: w}) : t("draft.routeAll"), connect_pins: w => t("draft.connect", {what: w}),
    update_board: () => t("draft.board"), pour_copper: w => t("draft.pour", {what: w}), stitch_vias: w => t("draft.vias", {what: w})
  };
  const title = (tool, about) => TITLES[tool](what(about), about);
  return Object.freeze({title});
})();
