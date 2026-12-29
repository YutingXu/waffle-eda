"use strict";
// A generic definition no placed part uses leaves the library with the edit that took its last part away
// (generic-definitions.js settle, run by the editor's edit()), in the same undo step: seeded random edits
// in the real editor with strict journal verification (an edit that changes what it did not declare
// throws), on a project of many generic parts: place, delete (the Delete command and declared edits),
// cut, change a value, change a package, put a part on another definition, replace a part under its
// id, undo and redo. After every step the library holds exactly the generic definitions some part uses,
// and the definitions edited by hand; every step undoes to the bytes before it and redoes to the bytes
// after it. A project opened with unused generic definitions keeps them until an edit leaves one.
const assert = require("node:assert/strict");
const declared = require("../support/declared-edits.cjs");

module.exports = async function genericUnused(browser) {
  const page = await declared.open(browser, {setup: async () => {
    await WaffleLazy.need(["WaffleGenericPartsUI"]);
    const h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), GP = WaffleGenericParts;
    // An unused generic definition in the project as it was opened: no edit has left it, so it stays.
    p.library.push(GP.make({family: "fuse", package: "1206"}, p));
    const kinds = [["resistor", "0603", "10k"], ["resistor", "0402", "4k7"], ["capacitor", "0603", "100n"], ["capacitor", "0805", "1u"],
      ["inductor", "0805", "10u"], ["resistor", "0805", "1k"], ["capacitor", "1206", "10u"], ["led", "0603", "red"]];
    for (let k = 0; k < 64; k++) { const [family, pkg, value] = kinds[k % kinds.length]; GP.place(p, s, [(k % 8) * 12, 40 + Math.floor(k / 8) * 10], {family, package: pkg, value}); }
    // (more than 512 objects on the sheet: the journal keeps the places of a long list otherwise than of a short one)
    for (let k = 0; k < 560; k++) s.items.push({id: "fill" + k, kind: "part", ref: "RF" + k, def: "std-r", value: "1k", x: 300 + (k % 20) * 12, y: Math.floor(k / 20) * 10, angle: 0, pinNets: {}});
    // A generic definition edited by hand, with two parts: it stays when they go.
    const own = GP.place(p, s, [-30, 40], {family: "capacitor", package: "0402", value: "10p"}).def;
    GP.place(p, s, [-30, 50], {family: "capacitor", package: "0402", value: "22p"});
    own.footprint.pads[0].w += .1;
    h.selectDocument("sheet"); h.setTool("select"); h.redraw();
  }});
  const errors = page.declaredErrors;
  try {
    const out = await page.evaluate(async () => {
      const h = WaffleNavHost, p = h.project(), s = () => p.documents.find(d => d.id === "sheet"), GP = WaffleGenericParts, GD = WaffleGenericDefinitions, U = WaffleUndoStore, J = WaffleJournal;
      let seed = 2024;
      const r = () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
      const pick = l => l[Math.floor(r() * l.length)];
      const bytes = () => { J.sync(p); return JSON.stringify(p); };
      const differ = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return " (differs at " + i + ": …" + a.slice(Math.max(0, i - 80), i + 80) + "… / …" + b.slice(Math.max(0, i - 80), i + 80) + "…)"; };
      const parts = () => s().items.filter(i => i.kind === "part");
      const generic = () => parts().filter(i => GD.isGeneric(p.library.find(d => d.id === i.def)));
      const opened = p.library.find(d => d.generic?.family === "fuse").id, own = p.library.find(d => GD.customised(d));
      // The library's generic definitions: those some part uses, those edited by hand, and the one the project was opened with.
      function check(label) {
        const used = new Set(p.documents.flatMap(d => d.items.filter(i => i.kind === "part").map(i => i.def)));
        const want = p.library.filter(d => GD.isGeneric(d) && (used.has(d.id) || GD.customised(d) || d.id === opened)).map(d => d.id);
        const have = p.library.filter(d => GD.isGeneric(d)).map(d => d.id);
        if (!p.library.includes(own) || !have.includes(opened)) throw Error(label + ": the definition edited by hand, and the one the project was opened with, stay (" + p.library.includes(own) + " " + have.includes(opened) + " " + GD.customised(own) + ")");
        if (have.join() !== want.join()) throw Error(label + ": the library holds " + have.filter(id => !want.includes(id)).join(", ") + " that no part uses");
        for (const i of p.documents.flatMap(d => d.items)) if (i.kind === "part" && !p.library.some(d => d.id === i.def)) throw Error(label + ": part " + i.ref + " lost its definition " + i.def);
      }
      const kinds = [["resistor", "0603"], ["resistor", "1206"], ["capacitor", "0402"], ["capacitor", "0603"], ["inductor", "1210"], ["diode", "SOD-123"], ["crystal", "HC-49/S"]];
      const ops = [
        ["place a generic part", () => { const [family, pkg] = pick(kinds); let made;
          h.edit(() => { const added = []; const def = GP.ensure(p, {family, package: pkg}, added); made = {added, part: null}; const at = [Math.round(r() * 200), Math.round(r() * 100)];
            const o = GP.place(p, s(), at, {family, package: pkg}); made.part = o.part; void def; },
          "Place", () => [{doc: s(), items: [made.part]}, ...made.added.length ? [{library: made.added}] : []]); }],
        ["delete a part (Delete)", () => { const i = pick(generic()); if (!i) return false; h.select([i.id]); h.act("delete"); }],
        ["delete parts (declared)", () => { const l = generic().filter(() => r() < .08); if (!l.length) return false; h.edit(() => { const gone = new Set(l); s().items = s().items.filter(x => !gone.has(x)); }, "Delete", [{doc: s(), items: l}]); }],
        ["cut a part", () => { const i = pick(generic()); if (!i) return false; h.select([i.id]); h.act("cut"); }],
        ["change a value", () => { const i = pick(generic()); if (!i) return false; const touch = GP.touching(p, i); h.edit(() => { GP.edit(p, i, {value: pick(["1k", "2k2", "47n", "100u"])}); }, "Value", () => touch(true)); }],
        ["change a package", () => { const i = pick(generic()); if (!i) return false; const def = p.library.find(d => d.id === i.def), pkgs = {resistor: ["0402", "0603", "0805", "1206"], capacitor: ["0402", "0603", "0805", "1206"], inductor: ["0805", "1210"]}[def.generic.family];
          if (!pkgs) return false; const touch = GP.touching(p, i); let report;
          h.edit(() => { report = GP.edit(p, i, {package: pick(pkgs), force: true}); }, "Package", () => touch(false, report?.library || true)); }],
        ["put a part on another definition", () => { const i = pick(generic()), to = pick(p.library.filter(d => GD.isGeneric(d) && d.id !== i?.def && d.id !== opened)); if (!i || !to) return false;
          h.edit(() => { i.def = to.id; }, "Swap", [{doc: s(), items: [i]}]); }],
        ["replace a part under its id", () => { const i = pick(generic()), to = pick(p.library.filter(d => GD.isGeneric(d) && d.id !== opened)); if (!i || !to) return false; const now = {...JSON.parse(JSON.stringify(i)), def: to.id};
          h.edit(() => { const l = s().items; l[l.indexOf(i)] = now; }, "Replace", [{doc: s(), items: [i, now]}]); }],
        // (not past the steps the project was opened with)
        // (an edit that does not say what it changed: the definitions that had parts before it are read)
        ["delete a part, nothing declared", () => { const i = pick(generic()); if (!i) return false; h.edit(() => { const l = s().items; l.splice(l.indexOf(i), 1); }, "Delete"); }],
        ["undo", () => { if (h.undoSteps().history.length <= opening) return false; h.act("undo"); }],
        ["redo", () => { if (!h.undoSteps().future?.length) return false; h.act("redo"); }]];
      check("as opened");
      const opening = h.undoSteps().history.length;
      const log = [], counts = {};
      let removed = 0, steps = 0;
      for (let n = 0; n < 220; n++) {
        const [label, run] = pick(ops), before = bytes(), defsBefore = p.library.filter(d => GD.isGeneric(d)).length, depth = h.undoSteps().history.length, read = J.stats();
        if (run() === false) continue;
        steps++; counts[label] = (counts[label] || 0) + 1; log.push(label);
        const after = bytes(), now = J.stats();
        // A declared edit, with the definitions it removed, is recorded without reading the whole library.
        if (!/undo|redo|nothing declared|package/.test(label) && now.library !== read.library) throw Error(label + " (step " + n + "): the journal compared the whole library");
        check(label + " (step " + n + ")");
        if (label === "undo" || label === "redo") continue;
        if (after === before) continue;
        if (h.undoSteps().history.length !== depth + 1) throw Error(label + " (step " + n + "): one undo step, not " + (h.undoSteps().history.length - depth));
        removed += Math.max(0, defsBefore - p.library.filter(d => GD.isGeneric(d)).length);
        // The step undoes to the bytes before it (the definition comes back with its part) and redoes to those after it.
        if (r() < .4) {
          h.act("undo"); const undone = bytes(); if (undone !== before) throw Error(label + " (step " + n + "): undo restores the project" + differ(before, undone));
          check(label + " undone");
          h.act("redo"); const redone = bytes(); if (redone !== after) throw Error(label + " (step " + n + "): redo restores the edit" + differ(after, redone));
          check(label + " redone");
        }
      }
      // The parts of the definition edited by hand that are left go (the Delete command): it stays.
      const mine = s().items.filter(i => i.def === own.id);
      if (mine.length) { h.select(mine.map(i => i.id)); h.act("delete"); bytes(); check("the parts of a definition edited by hand deleted"); }
      return {steps, removed, counts, stats: J.stats()};
    });
    assert.ok(out.steps > 150, "the random edits ran: " + out.steps);
    assert.ok(out.removed > 10, "edits left generic definitions unused and removed them: " + out.removed);
    for (const k of ["delete a part (Delete)", "delete a part, nothing declared", "cut a part", "put a part on another definition", "replace a part under its id", "undo", "redo"]) assert.ok(out.counts[k] > 0, "ran " + k);
    assert.equal(out.stats.missed, 0, "every edit declared what it changed (strict verification)");
    assert.deepEqual(errors, [], "no page error");
    console.log("ok - generic definitions: " + out.steps + " steps, " + out.removed + " definitions removed by the edits that left them unused; " + JSON.stringify(out.counts));
  } finally { await page.close(); }
};
