"use strict";
// Rigid-flex data in files of other tools: the wording that names it, the reference drawing the exporters
// add for tools whose files have no field for it, and what an importer says of a flex build that the file
// only draws. It reads doc.stackup as stored (stackup.js cleanExtras).
globalThis.WaffleFlexTransfer = (() => {
  const SHOWN = 6;
  function listed(count, noun, names = []) {
    const more = names.length > SHOWN ? ", and " + (names.length - SHOWN) + " more" : "";
    return count + " " + noun + (count === 1 ? "" : "s") + (names.length ? " (" + names.slice(0, SHOWN).join(", ") + more + ")" : "");
  }
  // "1 substack (Flex, flex), 3 board regions (…), 1 bend line (…), 2 coverlay layers", or "" for a board with none.
  function summary(stack) {
    if (!stack) return "";
    const rows = key => (Array.isArray(stack[key]) ? stack[key] : []).filter(Boolean), subs = rows("substacks"), parts = [], name = row => row.name || row.id;
    if (stack.main?.flex) parts.push("the flex setting of the main stack (" + name(stack.main) + ")");
    if (subs.length) parts.push(listed(subs.length, "substack", subs.map(s => name(s) + (s.flex ? ", flex" : ", rigid"))));
    for (const [key, noun] of [["regions", "board region"], ["bends", "bend line"], ["stiffeners", "stiffener"]])
      // One region on the main stack is the whole board, kept for its bend lines to follow the outline by.
      if (rows(key).length && !(key === "regions" && rows(key).length === 1 && rows(key)[0].stack === "main")) parts.push(listed(rows(key).length, noun, rows(key).map(name)));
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
  // Region outlines, bend lines and stiffeners with an outline of their own as plain board graphics on one
  // drawing layer, each with a label. `R` is the resolved flex model (rigid-flex.js regionsResolved).
  function drawing(R, layer) {
    const out = [], outlineOf = (id, text, points) => {
      const [x0, , , y1] = Waffle.bounds(points);
      out.push({id, kind:"graphic", layer, points, closed:true, width:.1});
      label(id, text, x0 + 1, y1 - 1);
    };
    const label = (id, text, x, y) => out.push({id:id + "/label", kind:"label", layer, text, x, y, size:1, width:.1, angle:0});
    for (const r of R.regions) if (!r.implicit) outlineOf("board-region/" + r.id, r.name + ": " + r.stackName, r.points);
    for (const s of R.stiffeners) if (s.region == null) outlineOf("stiffener/" + s.id, s.name + ": " + s.side + " stiffener", s.points);
    for (const b of R.bends) {
      out.push({id:"bend-line/" + b.id, kind:"graphic", layer, points:[b.a, b.b], width:.15});
      label("bend-line/" + b.id, b.name + ": " + b.angle + " deg, R" + b.radius + " mm", (b.a[0] + b.b[0]) / 2 + .5, (b.a[1] + b.b[1]) / 2);
    }
    return out;
  }
  // What people name a stiffener ("Stiffener", "Stiffner", "STIFFINER") or a bend, in a layer name or a text.
  const DRAWN = /sti+f+[ei]?n+[ei]?r|(^|[^a-z])(bend|fold)(s|ing|lines?)?([^a-z]|$)/i;
  // Sentences for a board read from a tool whose files have no field for flex. Nothing is turned into flex data:
  // the user decides, in one step each. (The history worker reads boards without the stack's owner or notes.)
  function importNotes(doc, library, tool) {
    const out = [], layers = doc.stackup && !doc.stackup.main?.flex && globalThis.WaffleStackup ? WaffleStackup.flexMaterials(doc.stackup) : [];
    if (layers.length) out.push("The layer stack has flex materials (" + layers.join(", ") + "), but " + tool + " files do not say that a board is flex. If this one is, turn on Flex for the stack in the Layer Stack Manager");
    const found = new Map(), names = doc.layerNames || {}, called = l => names[l] ? "\"" + names[l] + "\" (" + l + ")" : l;
    const drawn = new Set(Object.keys(names).filter(l => DRAWN.test(names[l])));
    const see = o => {
      const key = drawn.has(o.layer) ? "layer " + called(o.layer) : typeof o.text === "string" && DRAWN.test(o.text) ? "text on " + called(o.layer) : "";
      if (key) found.set(key, (found.get(key) || 0) + 1);
    };
    doc.items.forEach(see);
    for (const def of library) def.footprint?.shapes?.forEach(see);
    if (found.size) {
      const rows = [...found].map(([key, n]) => key + (n > 1 ? " (" + n + ")" : ""));
      out.push("Stiffeners and bend lines drawn as graphics or text stay drawings: " + rows.slice(0, SHOWN).join(", ") + (rows.length > SHOWN ? ", and " + (rows.length - SHOWN) + " more" : "") +
        ". For the rules, the 3D view and the fabrication files, draw them again with Add stiffener and Add bend line in Design › Board planning");
    }
    return out;
  }
  return Object.freeze({summary, loss, drawing, importNotes});
})();
