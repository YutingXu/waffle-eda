"use strict";
// What a row of a suggestion comes to, in words (WaffleChangeTitles): "Move C60 14.3 mm to the top", "Route GND", "C1 2.2 µF to 22 nF".
// Told from the joined operations of the row, never from the steps that made them.
//   row({ops, items, units, titles})   {title, clause?, verb?, name?}   clause: the title inside a sentence. ops: its operations; items: the objects of the design that they are on, by ID;
//                                      units: the user's length unit; titles: those of its steps, said where the operations have no name of their own
//   rank(row)                          where a row stands among the others: parts first, copper last
//   heading(rows)                      one line for several rows: "Add U2, C3 and C4, route +5V and GND"
//   value(text)                        a value of a part as an engineer writes it: 22 nF for 0.022uF
// Headless.
globalThis.WaffleChangeTitles = (() => {
  const G = globalThis, t = G.WaffleI18n.define({
    "changeTitle.add": "add {what}", "changeTitle.remove": "remove {what}", "changeTitle.replace": "replace {what}", "changeTitle.move": "move {what}", "changeTitle.turn": "turn {what}",
    "changeTitle.change": "change {what}", "changeTitle.fit": "fit {what}", "changeTitle.unfit": "do not fit {what}",
    "changeTitle.route": "route {what}", "changeTitle.reroute": "reroute {what}", "changeTitle.unroute": "remove the tracks of {what}", "changeTitle.vias": "add vias to {what}",
    "changeTitle.pour": "pour {what}", "changeTitle.pourRoute": "route and pour {what}", "changeTitle.nets": "update the nets of {what}",
    "changeTitle.top": "{title} to the top", "changeTitle.bottom": "{title} to the bottom", "changeTitle.from": "{name} {before} to {after}", "changeTitle.to": "{name} to {after}", "changeTitle.number": "{name} part number",
    "changeTitle.width": "{net} tracks to {after}", "changeTitle.and": "{names} and {last}", "changeTitle.andMore": "{names} and {count} more",
    "changeTitle.parts": "{count, plural, one {# part} other {# parts}}", "changeTitle.boardNets": "{count, plural, one {# net} other {# nets}}", "changeTitle.objects": "{count, plural, one {# object} other {# objects}}",
    "changeTitle.others": "{count, plural, one {# more change} other {# more changes}}"
  });
  // What was done: the text of its title.
  const SAY = {add: "changeTitle.add", remove: "changeTitle.remove", replace: "changeTitle.replace", move: "changeTitle.move", turn: "changeTitle.turn", change: "changeTitle.change", fit: "changeTitle.fit", unfit: "changeTitle.unfit",
    route: "changeTitle.route", reroute: "changeTitle.reroute", unroute: "changeTitle.unroute", vias: "changeTitle.vias", pour: "changeTitle.pour", pourRoute: "changeTitle.pourRoute", nets: "changeTitle.nets"};
  const NAMES = 3, CLAUSES = 3, NET = new Set(["route", "reroute", "unroute", "vias", "pour", "pourRoute"]);
  const capital = s => s && s[0].toUpperCase() + s.slice(1), short = v => (String(v).length > 40 ? String(v).slice(0, 39) + "…" : String(v)).replaceAll(" ", "\u00a0");
  const listed = names => names.length > 1 ? t("changeTitle.and", {names: names.slice(0, -1).join(", "), last: names.at(-1)}) : names[0] ?? "";
  const several = names => names.length > NAMES ? t("changeTitle.andMore", {names: names.slice(0, NAMES).join(", "), count: names.length - NAMES}) : listed(names);
  const by = (list, make) => { const out = new Map(); for (const x of list) { const key = make(x); out.get(key)?.push(x) ?? out.set(key, [x]); } return out; };

  /** A capacitance, an inductance or a resistance as an engineer writes it ("0.022uF" is 22 nF); any other text as it stands. */
  const FAMILY = {F: "capacitor", H: "inductor", "Ω": "resistor"};
  function value(text) {
    const family = FAMILY[String(text ?? "").trim().at(-1)], read = family && G.WaffleGenericParts.parseValue(text, family);
    return read && G.WaffleGenericParts.parseValue(read.text, family).value === read.value ? read.text : text;
  }

  /** The one part of a row: added, removed, moved, or changed in place. */
  function partSays(name, ops, units, itemOf) {
    const on = ops.filter(op => itemOf(op)?.kind === "part"), set = field => on.find(op => op.op === "set" && op.path[0] === field), says = (verb, title = null) => ({verb, name, title});
    const added = on.some(op => op.op === "add"), removed = on.some(op => op.op === "remove");
    if (added || removed) return says(added && removed ? "replace" : added ? "add" : "remove");
    const given = set("value"), dnp = set("dnp");
    if (given) return says(null, given.before ? t("changeTitle.from", {name, before: short(value(given.before)), after: short(value(given.after) || "—")}) : t("changeTitle.to", {name, after: short(value(given.after))}));
    if (dnp) return says(dnp.after ? "unfit" : "fit");
    // Where it is on the board, or on its sheet when only that is new.
    const far = by(on.filter(op => op.op === "set" && /^[xy]$/.test(op.path[0])), op => op.document), side = on.find(op => op.op === "set" && op.path[0] === "layer");
    const way = Math.max(0, ...[...far.values()].map(axes => Math.hypot(...axes.map(op => op.after - op.before)))), moved = +way.toFixed(way < .1 ? 4 : 1);
    if (moved || side) {
      const title = t("changeTitle.move", {what: name}) + (moved ? " " + G.Waffle.units.sentence([moved], units) : "");
      return says("move", side ? t(side.after === "Bottom" ? "changeTitle.bottom" : "changeTitle.top", {title}) : title);
    }
    if (set("angle")) return says("turn");
    return on.length && on.every(op => op.path[0] === "parameters") ? says(null, t("changeTitle.number", {name})) : says("change");
  }

  /** The copper of one net. */
  function netSays(net, ops, itemOf) {
    const kinds = verb => new Set(ops.filter(op => op.op === verb).map(op => itemOf(op).kind)), made = kinds("add"), gone = kinds("remove"), pours = made.delete("polygon");
    const width = ops.every(op => op.op === "set" && op.path[0] === "width") && new Set(ops.map(op => op.after)).size === 1 && ops[0].after;
    if (width) return {width};
    const verb = !made.size && !pours ? (gone.size && !ops.some(op => op.op === "set") ? "unroute" : "change") : gone.size && made.size ? "reroute" : !made.size ? "pour" : pours ? "pourRoute" : made.size === 1 && made.has("via") ? "vias" : "route";
    return {verb, name: net};
  }

  const joined = titles => { const all = [...new Set(titles)]; return all.length > 3 ? [...all.slice(0, 2), t("changeTitle.others", {count: all.length - 2})].join(", ") : all.join(", "); };
  /** @param {{ops: any[], items: Map<string, any>, units?: any, titles: string[]}} about */
  function row({ops, items, units, titles}) {
    const itemOf = op => op.target !== "item" ? null : op.op === "add" ? op.value : items.get(op.id) ?? (op.op === "remove" ? op.before : null);
    const own = ops.filter(op => op.target === "item"), says = ({verb, name, title}) => {
      const clause = title || t(SAY[verb], {what: name});
      return {title: verb ? capital(clause) : clause, clause, ...(verb && {verb, name})}; // one without a verb starts with the name of what it is about
    };
    const nets = own.filter(op => op.op === "set" && /^(net|pinNets)$/.test(op.path[0]));
    const parts = [...new Set(own.map(itemOf).filter(i => i?.kind === "part" && i.ref).map(i => String(i.ref).trim()))];
    // What a board update leaves besides its parts: pads and copper on another net.
    if (own.length && nets.length === own.length) return says({verb: "nets", name: parts.length ? several(parts) : t("changeTitle.objects", {count: new Set(own.map(op => op.id)).size})});
    if (parts.length === 1) return says(partSays(parts[0], own, units, itemOf));
    const copper = new Set(own.map(op => itemOf(op)?.kind === "part" ? null : itemOf(op)?.net));
    if (copper.size === 1 && [...copper][0]) {
      const [net] = copper, {width, ...said} = netSays(net, own, itemOf);
      return width ? says({title: t("changeTitle.width", {net, after: G.Waffle.units.sentence([width], units)})}) : says(said);
    }
    return {title: joined(titles)};
  }

  /** The order of rows: parts, what has no name of its own, what comes to the nets, copper. */
  const rank = ({clause, verb}) => NET.has(verb) ? 3 : verb === "nets" ? 2 : clause ? 0 : 1;

  /** @param {{title: string, clause?: string, verb?: string, name?: string}[]} rows */
  function heading(rows) {
    if (rows.length < 2) return rows[0]?.title ?? "";
    // What has no name of its own is counted, unless there is nothing else.
    const named = rows.filter(r => r.clause && r.verb !== "nets"), clauses = [];
    for (const same of by(named, r => NET.has(r.verb) ? "net" : r.verb ?? r).values()) {
      const [{clause}] = same, names = [...new Set(same.map(r => r.name))], verb = same.every(r => r.verb === same[0].verb) ? same[0].verb : "route";
      clauses.push({n: same.length, text: same.length === 1 ? clause : t(SAY[verb], {what: names.length > NAMES ? t(NET.has(verb) ? "changeTitle.boardNets" : "changeTitle.parts", {count: names.length}) : listed(names)})});
    }
    if (!clauses.length) return joined(rows.map(r => r.title));
    const said = clauses.slice(0, CLAUSES), more = rows.length - said.reduce((n, c) => n + c.n, 0), line = said.map(c => c.text).join(", "), whole = more ? line + ", " + t("changeTitle.others", {count: more}) : line;
    return named[0].verb ? capital(whole) : whole;
  }
  return Object.freeze({row, rank, heading, value});
})();
