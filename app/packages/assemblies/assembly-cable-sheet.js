"use strict";
// The page a flat cable (assembly-cable.js) is made or checked from: the cable laid flat, its lengths and sockets, and which
// conductor goes to which contact. What is not known says so on the page. Pure: HTML from one cable row.
//
//   describe(cable)     -> one line of text, for a list of parts
//   cutOf(cable)        -> mm of ribbon or FFC in one cable, or null. The strip of a ribbon goes through its outer sockets, to their far edges
//   alike(a, b)         -> whether two cables have the same length and wiring, whichever way round they are drawn. Both are told in full
//   lacks(cable)        -> what a maker must be told and the row does not say: ["the length", …]
//   page(cable, facts)  -> HTML. facts: {product, revision, date, quantity, installed: names, assumed: where contact 1 is by assumption, as WaffleAssemblyCable.assumedAt says it}
globalThis.WaffleCableSheet = (() => {
  const Cable = globalThis.WaffleAssemblyCable, {xml} = globalThis.WaffleBOM;
  const mm = v => Math.round(v * 100) / 100 + " mm", part = (p, none) => [p?.comment, p?.manufacturer, p?.mpn].filter(Boolean).join(", ") || none, count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many);
  const lengthOf = ends => ends.some(e => e.along === undefined) ? null : ends.at(-1).along - ends[0].along;
  const cutOf = ({kind, ends}) => { const length = lengthOf(Cable.inOrder(ends)); return length === null ? null : length + (kind === "ribbon" ? Cable.DEPTH : 0); };
  // A cable drawn from the other end has its faces exchanged. With conductor 1 at the bottom its faces and its stripes are.
  function alike(a, b) {
    const other = {front: "back", back: "front", first: "last", last: "first"}, drawn = (cable, back, over) => {
      const ends = Cable.inOrder(cable.ends), list = back ? [...ends].reverse() : ends, turn = (v, by) => by ? other[v] : v;
      const wires = cable.kind === "table" ? (cable.wires || []).map(w => JSON.stringify(list.flatMap((e, idx) => Object.hasOwn(w, e.id) ? [[idx, w[e.id]]] : []))).sort() : null;
      return JSON.stringify([cable.kind, cable.ways ?? null, cable.pitch ?? null, list.map(e => [Math.round(Math.abs(e.along - list[0].along) * 1000), turn(e.face, back !== over) ?? null, turn(e.stripe, over) ?? null]), wires]);
    };
    return [false, true].some(back => [false, true].some(over => drawn(a, back, over) === drawn(b, false, false)));
  }
  const contactsOf = ends => ends.some(e => !e.face) ? "contact sides not known" : ends[0].face === ends[1].face ? "contacts on the same side" : "contacts on opposite sides";
  function describe(cable) {
    const ends = Cable.inOrder(cable.ends), length = lengthOf(ends);
    if (cable.kind === "table") return "Cable, " + count(cable.wires?.length ?? cable.ways ?? 0, "wire") + ", " + (length === null ? "length not known" : mm(length));
    const long = length === null ? "length not known" : cable.kind === "ffc" ? mm(length) : cable.supply === "parts" ? "cut " + mm(cutOf(cable)) : mm(length) + " between the outer sockets";
    return cable.kind === "ribbon" ? "Flat ribbon, " + count(cable.ways, "way") + ", " + long : "FFC, " + count(cable.ways, "way") + ", " + cable.pitch + " mm, " + contactsOf(ends) + ", " + long;
  }
  function lacks({kind, ends}) {
    if (kind === "table") return lengthOf(ends) === null ? ["the length"] : [];
    return [...(lengthOf(ends) === null ? ["the length"] : []), ...(ends.some(e => !e.face) ? [kind === "ribbon" ? "the face of a socket" : "the side of the contacts"] : []), ...(kind === "ribbon" && ends.some(e => !e.stripe) ? ["where contact 1 of a socket is"] : [])];
  }
  // Contact 1 of a socket in the picture, seen from the front with conductor 1 at the top: its two rows stand side by side along the cable.
  const firstContact = ({face, stripe}) => ({top: stripe === "first", right: (face === "front") === (stripe === "first")});
  function picture(cable, ends) {
    const {kind, ways, tolerance} = cable, n = ends.length, x = i => 120 + i * 760 / (n - 1), h = Math.min(120, Math.max(60, ways * 4)), y0 = 90, y1 = y0 + h, out = [], step = h / Math.min(ways, 26);
    const rect = (x, y, w, h, look) => out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" class="${look}"/>`), text = (x, y, value, look = "", anchor = "middle") => out.push(`<text x="${x}" y="${y}" class="${look}" text-anchor="${anchor}">${xml(value)}</text>`);
    rect(x(0), y0, 760, h, "strip");
    for (let y = y0 + step; y < y1 - 1; y += step) out.push(`<path d="M${x(0)} ${y}H${x(n - 1)}" class="wire"/>`);
    rect(x(0), y0, 760, step, "one");
    text((x(0) + x(1)) / 2, y0 + step + 12, kind === "ribbon" ? "conductor 1, the marked edge" : "conductor 1", "small");
    ends.forEach((end, i) => {
      const at = x(i), front = end.face === "front";
      if (kind === "ffc") {
        if (end.face) rect(i ? at - 26 : at, y0, 26, h, front ? "bare" : "stiff");
        text(at, y0 - 10, !end.face ? "side of the contacts not known" : "bare contacts " + (front ? "on this side" : "on the other side"), "small", i ? "end" : "start");
        return;
      }
      rect(at - 17, y0 - 9, 34, h + 18, end.face ? front ? "front" : "back" : "back");
      text(at, y0 - 28, "S" + (i + 1), "bold");
      text(at, y0 - 15, !end.face ? "face not known" : front ? "on this side" : "on the other side", "small");
      if (!end.face || !end.stripe) return text(at, y1 + 24, "contact 1 not known", "small");
      const {top, right} = firstContact(end), side = right ? 1 : -1, y = top ? y0 + 7 : y1 - 7;
      out.push(`<circle cx="${at + side * 8}" cy="${y}" r="4" class="${front ? "pin" : "pinback"}" data-contact="1"/>`);
      text(at + side * 21, y + 4, "1", "bold", right ? "start" : "end");
    });
    const spread = tolerance ? tolerance[0] === tolerance[1] ? " ± " + tolerance[0] : " +" + tolerance[1] + " / -" + tolerance[0] : "";
    const measure = (i, j, y, more = "") => {
      const [a, b] = [ends[i].along, ends[j].along], label = a === undefined || b === undefined ? "length not known" : Math.round((b - a) * 100) / 100 + more + " mm";
      out.push(`<path d="M${x(i)} ${y1 + 32}V${y + 5}M${x(j)} ${y1 + 32}V${y + 5}M${x(i)} ${y}H${x(j)}" class="measure"/>`);
      rect((x(i) + x(j)) / 2 - label.length * 3.6, y - 8, label.length * 7.2, 16, "paper");
      text((x(i) + x(j)) / 2, y + 4, label);
    };
    if (n > 2) for (let i = 1; i < n; i++) measure(i - 1, i, y1 + 50);
    measure(0, n - 1, y1 + (n > 2 ? 80 : 50), spread);
    return `<svg viewBox="0 0 1000 ${y1 + 100}" role="img" aria-label="The cable laid flat">${out.join("")}</svg>`;
  }
  const TONE = {ink: "#1d2321", bg: "#fff", line: "#c8cfcc", head: "#eceff0", strip: "#dfe3e3", stroke: "#555", wire: "#aab", one: "#d9534f", front: "#444a4a", black: "#000", bare: "#d8b24a", stiff: "#4a78c8", measure: "#333", missing: "#b3261e"};
  const STYLE = `:root{color-scheme:light;${Object.entries(TONE).map(([k, v]) => `--${k}:${v}`).join(";")}}body{font:13px/1.45 system-ui,sans-serif;color:var(--ink);background:var(--bg);margin:24px;max-width:1000px}h1{font-size:19px;margin:0 0 8px}h2{font-size:14px;margin:18px 0 6px}
dl{display:grid;grid-template-columns:max-content auto;gap:2px 14px;margin:0 0 12px}dt{font-weight:600}dd{margin:0}table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:3px 8px;text-align:left}th{background:var(--head)}
svg{width:100%;font-size:13px}.strip{fill:var(--strip);stroke:var(--stroke)}.wire{stroke:var(--wire);fill:none}.one{fill:var(--one);opacity:.6}.front{fill:var(--front);stroke:var(--black)}.back{fill:none;stroke:var(--black);stroke-dasharray:5 3;stroke-width:1.5}.pin{fill:var(--bg)}.pinback{fill:none;stroke:var(--black)}
.bare{fill:var(--bare);stroke:var(--stroke)}.stiff{fill:var(--stiff);stroke:var(--stroke)}.measure{stroke:var(--measure);fill:none}.paper{fill:var(--bg)}.bold{font-weight:700}.small{font-size:11px}.missing{border:1px solid var(--missing);padding:6px 10px}@media print{body{margin:0}tr{break-inside:avoid}}`;
  function page(cable, {product, revision, date, quantity, installed = [], assumed = ""}) {
    const ends = Cable.inOrder(cable.ends), ribbon = cable.kind === "ribbon", isTable = cable.kind === "table", ready = cable.supply === "ready", lost = lacks(cable), length = lengthOf(ends);
    const row = (cells, tag = "td") => "<tr>" + cells.map(v => `<${tag}>${xml(v)}</${tag}>`).join("") + "</tr>", table = (heads, rows) => `<table><thead>${row(heads, "th")}</thead><tbody>${rows.map(r => row(r)).join("")}</tbody></table>`;
    const desc = isTable ? "Table cable, " + count(cable.wires?.length ?? 0, "wire") : (ribbon ? "Flat ribbon" : "FFC") + ", " + count(cable.ways, "way") + ", " + cable.pitch + " mm pitch" + (ribbon ? "" : ", " + contactsOf(ends));
    const facts = [["Product", product + (revision ? " Rev " + revision : "")], ["Date", date], ["Quantity", quantity], ["Cable", desc],
      ...(ready ? [["Part", part(cable.bought, "Not chosen")]] : [["Wire", part(cable.ribbon, "Not chosen")]]), ["Length", length === null ? "Not known" : mm(length) + (ribbon ? " between the middles of the outer sockets" + (cable.supply === "parts" ? ". Cut the ribbon to about " + mm(cutOf(cable)) : "") : isTable ? "" : " from tip to tip")], ["Installed as", installed.join(", ")], ...(cable.note ? [["Note", cable.note]] : [])];
    if (isTable) {
      const wires = (cable.wires || []).map((w, k) => [k + 1, ...ends.map(e => w[e.id] ?? "—")]);
      return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${xml(cable.name)}</title><style>${STYLE}</style></head><body>
<h1>${xml(cable.name)}${ready ? ": check on arrival" : ""}</h1>
<dl>${facts.map(([k, v]) => `<dt>${xml(k)}</dt><dd>${xml(v)}</dd>`).join("")}</dl>
${lost.length ? `<p class="missing">Not known: ${xml(lost.join(", "))}. Do not ${ready ? "accept" : "make"} this cable before it is.</p>\n` : ""}<h2>Wires</h2><p>Contact-by-contact wire list. Test every cable against it.</p>${table(["Wire", ...ends.map((_, i) => "End " + (i + 1))], wires)}
</body></html>
`;
    }
    const sockets = ends.map((e, i) => ["S" + (i + 1), part(e.part, "Not chosen"), !e.face ? "Not known" : e.face === "front" ? "this side" : "the other side", !e.stripe ? "Not known" : e.stripe === "first" ? "conductor 1, the marked edge" : "conductor " + cable.ways,
      e.clamp ? "yes" : "no", e.along === undefined || ends[0].along === undefined ? "Not known" : mm(e.along - ends[0].along)]);
    const wires = Array.from({length: cable.ways}, (_, k) => [k + 1, ...ends.map(e => !e.stripe ? "Not known" : Cable.MAP[e.stripe === "first" ? "straight" : "ends"](k + 1, cable.ways))]);
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${xml(cable.name)}</title><style>${STYLE}</style></head><body>
<h1>${xml(cable.name)}${ready ? ": check on arrival" : ""}</h1>
<dl>${facts.map(([k, v]) => `<dt>${xml(k)}</dt><dd>${xml(v)}</dd>`).join("")}</dl>
${lost.length ? `<p class="missing">Not known: ${xml(lost.join(", "))}. Do not ${ready ? "accept" : "make"} this cable before it is.</p>\n` : ""}${picture(cable, ends)}
<p>Laid flat with conductor 1 at the top, seen from its front. Not to scale. ${ribbon ? "A solid socket is on the side you see, with its openings towards you. A dashed one is on the other side. The dot is contact 1." : "Yellow: the bare contacts are on the side you see. Blue: they are on the other side."}</p>
${ribbon ? `<h2>Sockets</h2>${table(["Socket", "Part", "Pressed on", "Contact 1 at", "Strain relief", "From S1"], sockets)}
<h2>Wires</h2><p>This table decides if the drawing and the table disagree. Test every cable against it.</p>${table(["Conductor", ...ends.map((_, i) => "S" + (i + 1) + " contact")], wires)}
` : `<p>Every conductor goes straight through. Conductor 1 is at the same edge at both ends.</p>
`}${assumed ? `<p>Assumed: contact 1 ${xml(assumed)}, as on a header with a key. Check it on the first board.</p>\n` : ""}</body></html>
`;
  }
  return Object.freeze({describe, cutOf, alike, lacks, page, firstContact});
})();
if (typeof module !== "undefined") module.exports = globalThis.WaffleCableSheet;
