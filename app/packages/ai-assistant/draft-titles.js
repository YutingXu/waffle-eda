"use strict";
// The title of a step of the agent's draft (mcp/agent-draft-tools.js), in the app's words: "Route VOUT", "Move R2, C1".
//   title(tool, {action, parts, objects, nets, count, value})   action: which of the tool's actions. parts, nets: the names it is
//                                               about, objects: [{kind, name, net}]; else count, how many. value: the one that they all get
//   kind(kind)                                  an object's kind, inside a sentence: "pour", "net label"
//   counted(kind, count)                        so many of them: "1 pour", "3 net labels"
// and what the agent's tools call things, since a model reads each letter:
//   object(item)                                a part by its designator, another object by its kind and its net, name or text
//   document(project, doc)                      a board or sheet by its name, where that is its own, else by its ID
globalThis.WaffleDraftTitles = (() => {
  const t = WaffleI18n.define({
    "draft.move": "Move {what}", "draft.change": "Change {what}", "draft.set": "Set {what} to {value}", "draft.delete": "Delete {what}", "draft.place": "Place {what}",
    "draft.route": "Route {what}", "draft.routeAll": "Route the open connections", "draft.connect": "Connect {what}", "draft.open": "Leave pins of {what} open",
    "draft.board": "Update the board from the schematic", "draft.boardParts": "Update {what} on the board", "draft.sheets": "Update the schematic from the board",
    "draft.pour": "Pour {what}", "draft.shelve": "Shelve {what}", "draft.restore": "Restore {what}", "draft.pourOrder": "Change the pour order",
    "draft.vias": "Add stitching vias for {what}", "draft.viasRemove": "Remove the stitching vias of {what}", "draft.viasAgain": "Place the stitching vias of {what} again",
    "draft.more": "{names} and {count} more", "draft.objects": "{count, plural, one {# object} other {# objects}}",
    "draft.counted": "{count, plural, one {# {kind}} other {# {kinds}}}", "draft.onNet": "{what} of {net}",
    "draft.kind": "{kind, select, part {part} track {track} arc {arc} via {via} pad {pad} polygon {pour} label {text} text {text} graphic {graphic} wire {wire} junction {junction} noerc {No ERC mark} other {}}"
  });
  const NAMES = 3, short = name => String(name).length > 40 ? String(name).slice(0, 39) + "…" : String(name);
  // The schematic's own objects are named as it names them (WaffleSchObjects.LABELS).
  const kind = k => t("draft.kind", {kind: k}) || WaffleI18n.text(WaffleSchObjects.kindLabel(k, "lower")) || k;
  const counted = (k, count) => kind(k) ? t("draft.counted", {count, kind: kind(k), kinds: kind(k).replace(/y$/, "ie").replace(/s$/, "se") + "s"}) : t("draft.objects", {count}); // (one that is gone has no kind any more)
  const listed = names => names.length > NAMES ? t("draft.more", {names: names.slice(0, NAMES).join(", "), count: names.length - NAMES}) : names.join(", ");
  function what({parts: named = [], objects = [], nets = [], count}) {
    const parts = [...new Set(named)], all = [...parts, ...objects.map(o => o.name)].filter(Boolean), names = [...new Set([...all, ...nets].filter(Boolean).map(short))];
    if (names.length && new Set(all).size === all.length && (objects.length < 2 || parts.length)) return listed(names);
    if (parts.length) return t("draft.more", {names: parts.slice(0, NAMES).map(short).join(", "), count: parts.length + objects.length - Math.min(parts.length, NAMES)});
    // Many objects are told by how many there are of each kind, and by their nets.
    const kinds = [...Map.groupBy(objects, o => o.kind === "arc" ? "track" : o.kind)].map(([kind, of]) => ({said: counted(kind, of.length), n: of.length})).sort((a, b) => b.n - a.n);
    const rest = kinds.slice(NAMES).reduce((sum, k) => sum + k.n, 0), first = kinds.slice(0, NAMES).map(k => k.said).join(", ");
    const on = [...new Set(objects.map(o => o.net).filter(Boolean).map(short))], said = !kinds.length ? t("draft.objects", {count}) : rest ? t("draft.more", {names: first, count: rest}) : first;
    return on.length ? t("draft.onNet", {what: said, net: listed(on)}) : said;
  }
  const TITLES = {
    move_parts: "draft.move", set_values: "draft.change", delete_objects: "draft.delete", place_part: "draft.place", route_connection: "draft.route", autoroute_nets: "draft.route",
    connect_pins: {undefined: "draft.connect", open: "draft.open"}, update_board: {pcb: "draft.board", schematic: "draft.sheets"},
    pour_copper: {add: "draft.pour", change: "draft.change", shelve: "draft.shelve", restore: "draft.restore", move_up: "draft.pourOrder", move_down: "draft.pourOrder"},
    stitch_vias: {place: "draft.vias", remove: "draft.viasRemove", regenerate: "draft.viasAgain"}
  };
  function title(tool, about) {
    const row = TITLES[tool];
    if (tool === "autoroute_nets" && !about.nets.length && !about.parts.length) return t("draft.routeAll");
    if (tool === "update_board" && about.parts?.length && about.action === "pcb") return t("draft.boardParts", {what: what(about)});
    if (tool === "set_values" && about.value) return t("draft.set", {what: what(about), value: short(about.value)});
    return t(typeof row === "string" ? row : row[about.action], {what: what(about)});
  }
  const object = i => { const net = i.net || Waffle.netTagName(i), said = net || String(i.name || i.text || "").slice(0, 60); return i.kind === "part" ? i.ref || i.id : kind(i.kind) + (said && " " + said); };
  const document = (project, doc) => {
    try { return Waffle.findDocument(project, doc.name) === doc ? doc.name : doc.id; }
    catch { return doc.id; }   // silent: probe: two of that name, which only the ID tells apart
  };
  return Object.freeze({title, kind, counted, object, document});
})();
