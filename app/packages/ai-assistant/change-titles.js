"use strict";
// What a row of a suggestion comes to, in words (WaffleChangeTitles): "Move C60 14.3 mm to the top", "Route GND", "C1 2.2 µF to 22 nF".
// Told from the joined operations of the row, never from the steps that made them.
//   row({ops, titles}, design)         {title, clause?, verb?, name?, also?}   clause: what the row is mostly about, inside a sentence; also: what else it changes. The title says both.
//                                      ops: its operations; titles: those of its steps, said where the operations have no name of their own
//                                      design: {items, defs: the objects that the operations are on and the library, each by ID, sheets: the IDs of the sheets, units: the user's length unit}
//   swaps(op, defs)                    whether an operation makes a part another library part. One that is only mirrored is the same part on the other side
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
    "changeTitle.rename": "rename {what}", "changeTitle.renameTo": "rename {name} to {after}", "changeTitle.renamed": "now {name}", "changeTitle.moved": "moved {far}",
      "changeTitle.turned": "turned", "changeTitle.fitted": "fitted", "changeTitle.unfitted": "not fitted",
    "changeTitle.onSheet": "moved on its sheet", "changeTitle.otherNets": "on other nets", "changeTitle.texts": "its texts", "changeTitle.number": "part number {number}", "changeTitle.footprint": "footprint {name}",
      "changeTitle.parameters": "{count, plural, one {# parameter} other {# parameters}}",
    "changeTitle.top": "{title} to the top", "changeTitle.bottom": "{title} to the bottom", "changeTitle.from": "{name} {before} to {after}", "changeTitle.to": "{name} to {after}", "changeTitle.of": "{name} {what}",
    "changeTitle.width": "{net} tracks to {after}", "changeTitle.and": "{names} and {last}", "changeTitle.andMore": "{names} and {count} more",
    "changeTitle.parts": "{count, plural, one {# part} other {# parts}}", "changeTitle.boardNets": "{count, plural, one {# net} other {# nets}}", "changeTitle.objects": "{count, plural, one {# object} other {# objects}}",
    "changeTitle.others": "{count, plural, one {# more change} other {# more changes}}"
  });
  // What was done: the text of its title.
  const SAY = {add: "changeTitle.add", remove: "changeTitle.remove", replace: "changeTitle.replace", move: "changeTitle.move", turn: "changeTitle.turn", change: "changeTitle.change",
    fit: "changeTitle.fit", unfit: "changeTitle.unfit", rename: "changeTitle.rename",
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

  const Part = () => G.Waffle.partParameters, fieldsOf = params => Part().fieldOf(Part().parameters({parameters: params}));
  const plain = (id, defs) => defs.get(id)?.mirrorOf ?? id;
  const swaps = (op, defs) => op.op === "set" && op.target === "item" && op.path[0] === "def" && plain(op.before, defs) !== plain(op.after, defs);
  const distinct = list => [...new Set(list)];

  /** The parameters that operations change, as [key, before, after]. */
  function parametersOf(ops) {
    const rows = ops.flatMap(({path, before, after}) => path.length > 1 ? [[path.at(-1), before, after]] : Object.keys({...before, ...after}).map(key => [key, before?.[key], after?.[key]]));
    return [...new Map(rows.filter(([, was, now]) => was !== now).map(row => [row[0], row])).values()];
  }
  /** What becomes of the parameters of a part: its part number, one or two others with their values, or how many. Another one that repeats its new value (values) is not told. */
  function parametersSay(ops, values) {
    const rows = parametersOf(ops), isNumber = ([key, , now]) => now && !!fieldsOf({[key]: now}).mpn, others = rows.filter(row => !isNumber(row) && !(row[2] && values.includes(value(row[2]))));
    const said = others.map(([name, before, now]) => {
      const after = now == null || now === "" ? "—" : short(now);
      return before ? t("changeTitle.from", {name, before: short(before), after}) : t("changeTitle.to", {name, after});
    });
    return [...rows.filter(isNumber).map(([, , number]) => t("changeTitle.number", {number: short(number)})), ...said.length > 2 ? [t("changeTitle.parameters", {count: said.length})] : said];
  }
  /** How far a part goes on each of its documents: ["3.6 mm"], none where it stays. */
  function distances(ops, units) {
    const ways = [...by(ops.filter(op => /^[xy]$/.test(op.path[0])), op => op.document).values()].map(axes => Math.hypot(...axes.map(op => op.after - op.before)));
    return distinct(ways.map(way => +way.toFixed(way < .1 ? 4 : 1)).filter(Boolean)).map(way => G.Waffle.units.sentence([way], units));
  }
  // What a part has beside it is put right by the app, and told only where nothing else is. How a part is joined to its other half is nothing to read.
  const QUIET = new Set(["link", "channel", "channelGroup", "mirror"]), KNOWN = new Set(["value", "dnp", "ref", "def", "parameters", "x", "y", "layer", "angle", "pinNets"]);

  /** The one part of a row: {says: the first of what it comes to, also: the others}. No kind of change is left out: what has no words of its own is counted. */
  function partSays(name, ops, itemOf, {units, defs, sheets}) {
    const on = ops.filter(op => itemOf(op)?.kind === "part"), said = [], say = (verb, title, also = title) => said.push({verb, title, also});
    const added = on.some(op => op.op === "add"), removed = on.some(op => op.op === "remove");
    if (added || removed) return {says: {verb: added && removed ? "replace" : added ? "add" : "remove", name}, also: []};
    const sets = field => on.filter(op => op.path[0] === field), swap = on.filter(op => swaps(op, defs)), values = sets("value"), [dnp] = sets("dnp"), [ref] = sets("ref");
    if (values.length) {
      const [were, are] = ["before", "after"].map(side => distinct(values.map(op => short(value(op[side]) || "—")))), after = listed(are);
      say(null, were.length === 1 && values[0].before ? t("changeTitle.from", {name, before: were[0], after}) : t("changeTitle.to", {name, after}));
    }
    if (swap.length) {
      // The sheet says what is ordered; a board from another program has land patterns only.
      const op = swap.find(op => sheets.has(op.document)) || swap[0], parameters = {...itemOf(op).parameters};
      for (const [key,, now] of parametersOf(sets("parameters").filter(p => p.id === op.id))) if (now == null) delete parameters[key]; else parameters[key] = now;
      const number = short(Part().orderNumber(defs.get(op.after), {parameters}));
      say(null, t("changeTitle.to", {name, after: number}), t("changeTitle.number", {number}));
      const land = id => G.Waffle.placedFootprint(defs, {def: plain(id, defs)})?.name;
      for (const now of distinct(swap.filter(op => !sheets.has(op.document) && land(op.before) !== land(op.after)).map(op => land(op.after)).filter(Boolean))) say("change", null, t("changeTitle.footprint", {name: short(now)}));
    } else for (const what of parametersSay(sets("parameters"), values.map(op => value(op.after)))) say(null, t("changeTitle.of", {name, what}), what);
    if (dnp) say(dnp.after ? "unfit" : "fit", null, t(dnp.after ? "changeTitle.unfitted" : "changeTitle.fitted"));
    // Where it is on the board, or on its sheet when only that is new.
    const board = distances(on.filter(op => !sheets.has(op.document)), units), sheet = distances(on.filter(op => sheets.has(op.document)), units), far = listed(board.length ? board : sheet), side = sets("layer")[0];
    if (far || side) {
      const sided = title => side ? t(side.after === "Bottom" ? "changeTitle.bottom" : "changeTitle.top", {title}) : title;
      say("move", sided(t("changeTitle.move", {what: name}) + (far ? " " + far : "")), sided(t("changeTitle.moved", {far}).trim()));
      if (board.length && sheet.length || side && sheet.length) say("move", null, t("changeTitle.onSheet"));
    }
    if (ref) { const after = String(ref.after).trim(); say("rename", t("changeTitle.renameTo", {name, after}), t("changeTitle.renamed", {name: after})); }
    if (sets("angle").length) say("turn", null, t("changeTitle.turned"));
    if (sets("pinNets").length) say("change", null, t("changeTitle.otherNets"));
    const beside = G.WaffleProposal.isBeside, other = distinct(on.filter(op => !beside(op)).map(op => op.path[0])).filter(field => !KNOWN.has(field) && !QUIET.has(field)).length;
    if (other) say("change", null, t("changeTitle.others", {count: other}));
    if (!said.length && on.some(beside)) say(null, t("changeTitle.of", {name, what: t("changeTitle.texts")}));
    const [{verb, title} = {verb: "change", title: null}, ...more] = said;
    return {says: {verb, name, title}, also: more.map(x => x.also)};
  }

  /** The copper of one net. */
  function netSays(net, ops, itemOf) {
    const kinds = verb => new Set(ops.filter(op => op.op === verb).map(op => itemOf(op).kind)), made = kinds("add"), gone = kinds("remove"), pours = made.delete("polygon");
    const width = ops.every(op => op.op === "set" && op.path[0] === "width") && new Set(ops.map(op => op.after)).size === 1 && ops[0].after;
    if (width) return {width};
    const verb = !made.size && !pours ? (gone.size && !ops.some(op => op.op === "set") ? "unroute" : "change") : gone.size && made.size ? "reroute"
      : !made.size ? "pour" : pours ? "pourRoute" : made.size === 1 && made.has("via") ? "vias" : "route";
    return {verb, name: net};
  }

  const joined = titles => { const all = [...new Set(titles)]; return all.length > 3 ? [...all.slice(0, 2), t("changeTitle.others", {count: all.length - 2})].join(", ") : all.join(", "); };
  /** @param {{ops: any[], titles: string[]}} about
   *  @param {{items: Map<string, any>, defs: Map<string, any>, sheets: Set<string>, units?: any}} design */
  function row({ops, titles}, design) {
    const {items, units} = design, itemOf = op => op.target !== "item" ? null : op.op === "add" ? op.value : items.get(op.id) ?? (op.op === "remove" ? op.before : null);
    const own = ops.filter(op => op.target === "item"), says = ({verb, name, title}, also = []) => {
      const clause = title || t(SAY[verb], {what: name}), whole = [clause, ...also].join(", ");
      return {title: verb ? capital(whole) : whole, clause, ...(verb && {verb, name}), ...(also.length && {also})}; // one without a verb starts with the name of what it is about
    };
    const nets = own.filter(op => op.op === "set" && /^(net|pinNets)$/.test(op.path[0]));
    const parts = [...new Set(own.map(itemOf).filter(i => i?.kind === "part" && i.ref).map(i => String(i.ref).trim()))];
    // What a board update leaves besides its parts: pads and copper on another net.
    if (own.length && nets.length === own.length) return says({verb: "nets", name: parts.length ? several(parts) : t("changeTitle.objects", {count: new Set(own.map(op => op.id)).size})});
    if (parts.length === 1) { const about = partSays(parts[0], own, itemOf, design); return says(about.says, about.also); }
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
  return Object.freeze({row, rank, heading, value, swaps});
})();
