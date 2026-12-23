"use strict";
// Rigid-flex data in files of other tools: the wording that names it, and the reference drawing the exporters
// add for tools whose files have no field for it. It reads doc.stackup as stored (stackup.js cleanExtras).
globalThis.WaffleFlexTransfer = (() => {
  const SHOWN = 6;
  function listed(count, noun, names = []) {
    const more = names.length > SHOWN ? ", and " + (names.length - SHOWN) + " more" : "";
    return count + " " + noun + (count === 1 ? "" : "s") + (names.length ? " (" + names.slice(0, SHOWN).join(", ") + more + ")" : "");
  }
  // "1 substack (Flex, flex), 3 board regions (…), 1 bend line (…), 2 coverlay layers", or "" for a board with none.
  function summary(stack) {
    if (!stack) return "";
    const subs = stack.substacks || [], parts = [], name = row => row.name || row.id;
    if (stack.main?.flex) parts.push("the flex setting of the main stack (" + name(stack.main) + ")");
    if (subs.length) parts.push(listed(subs.length, "substack", subs.map(s => name(s) + (s.flex ? ", flex" : ", rigid"))));
    for (const [key, noun] of [["regions", "board region"], ["bends", "bend line"], ["stiffeners", "stiffener"]])
      if (stack[key]?.length) parts.push(listed(stack[key].length, noun, stack[key].map(name)));
    const layers = [stack, ...subs].flatMap(s => s.layers || []);
    for (const type of ["Coverlay", "Adhesive", "Stiffener"]) {
      const n = layers.filter(l => l.type === type).length;
      if (n) parts.push(listed(n, type.toLowerCase() + " layer"));
    }
    return parts.join(", ");
  }
  // The sentence for an export whose file holds none of it; "" for a board without rigid-flex data.
  function loss(doc, tool) {
    const held = summary(doc.stackup);
    return held && "Rigid-flex data the " + tool + " file does not hold: " + held + ". Give the manufacturer Waffle's own fabrication outputs for these.";
  }
  // Region outlines and bend lines as plain board graphics on one drawing layer, each with a label.
  function drawing(doc, layer) {
    const {regions = [], bends = []} = doc.stackup || {}, out = [];
    const names = new Map(regions.length ? WaffleStackup.substacks(doc.stackup).map(s => [s.id, s.name]) : []);
    const label = (id, text, x, y) => out.push({id:id + "/label", kind:"label", layer, text, x, y, size:1, width:.1, angle:0});
    for (const r of regions) {
      out.push({id:"board-region/" + r.id, kind:"graphic", layer, points:r.points, closed:true, width:.1});
      const [x0, , , y1] = Waffle.bounds(r.points);
      label("board-region/" + r.id, r.name + ": " + names.get(r.stack), x0 + 1, y1 - 1);
    }
    for (const b of bends) {
      out.push({id:"bend-line/" + b.id, kind:"graphic", layer, points:[b.a, b.b], width:.15});
      label("bend-line/" + b.id, b.name + ": " + b.angle + " deg, R" + b.radius + " mm", (b.a[0] + b.b[0]) / 2 + .5, (b.a[1] + b.b[1]) / 2);
    }
    return out;
  }
  return Object.freeze({summary, loss, drawing});
})();
