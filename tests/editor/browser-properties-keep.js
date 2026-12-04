"use strict";
// Properties after an edit (app/shell/workbench/editor.js inspect, selectionStands): the panel of a board
// selection stays as it is while an edit names nothing it shows, and is built again when it does. Whenever
// it is kept, it must read exactly as one built afresh. The selection filter section is one node for as
// long as it would be built the same, and Delete takes a few objects off the list by their place.
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

module.exports = async function propertiesKeep(browser) {
  const context = await browser.newContext({viewport: {width: 1420, height: 940}, reducedMotion: "reduce"});
  try {
    await context.route(/^https?:/, route => route.abort());
    const page = await context.newPage(), errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleUndoStore", "WaffleEditSummary", "WafflePCBEdit", "WafflePCBSelectionInspector", "WaffleViaStack", "WafflePartInspector"].filter(n => WaffleLazy.modules().includes(n)));
      const h = WaffleNavHost, panel = document.getElementById("inspector");
      // What the panel says: its text, its fields and their values, without the rows other modules add
      // later on their own (the blame line, the datasheet row, the Links section).
      globalThis.__read = () => {
        const out = [];
        const walk = node => {
          if (node.nodeType === 3) { const t = node.textContent.trim(); if (t) out.push(t); return; }
          if (node.nodeType !== 1 || node.matches("[data-butter-datasheet],.blame-line,[data-blame],.intel-links")) return;
          if (node.matches("input,select,textarea")) { out.push("<" + node.tagName + " " + (node.getAttribute("aria-label") || "") + "=" + (node.type === "checkbox" ? node.checked : node.value) + (node.disabled ? " disabled" : "") + ">"); return; }
          if (node.matches("button")) out.push("[" + (node.getAttribute("aria-pressed") ?? "") + "]");
          for (const child of node.childNodes) walk(child);
        };
        walk(panel);
        return out.join("|");
      };
      globalThis.__frames = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))));
      // Rows that other modules add arrive a little after a build: read once the panel has stopped changing.
      globalThis.__quiet = async () => { let last = null; for (let k = 0; k < 60; k++) { await __frames(); const now = __read(); if (now === last) return now; last = now; } return last; };
      // One recorded edit, then: was the panel built again, and does it read as one built afresh?
      globalThis.__after = async (fn, touched) => {
        const first = panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)"), filter = panel.querySelector(".pcb-edit-filter-section");
        h.edit(fn, "Test edit", touched);
        h.flushChrome(); // Properties is drawn when the task ends, or on request
        const kept = panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)") === first, same = panel.querySelector(".pcb-edit-filter-section") === filter;
        const shown = await __quiet();
        h.select(h.selection());
        return {kept, filter: same, shown, afresh: await __quiet()};
      };
    });
    const run = (fn, arg) => page.evaluate(fn, arg);
    // Where two readings part, for the message of a failed comparison.
    const same = (r, label) => { if (r.shown === r.afresh) return; const a = r.shown.split("|"), b = r.afresh.split("|"), k = a.findIndex((x, i) => x !== b[i]);
      assert.fail(label + ": kept reads “" + a.slice(Math.max(0, k - 1), k + 2).join(" | ") + "”, built afresh reads “" + b.slice(Math.max(0, k - 1), k + 2).join(" | ") + "”"); };

    const kinds = await run(() => { const d = WaffleNavHost.doc(); return ["via", "track", "part"].map(k => d.items.filter(i => i.kind === k && !i.unionId && !i.groupId).map(i => i.id)); });
    assert.ok(kinds.every(list => list.length >= 2), "the demo board has two plain objects of each kind");
    for (const [chosen, other] of kinds) {
      // Selected twice: a module the first build asked for (a part's placement role) is in the second.
      const label = await run(async ([chosen]) => { const h = WaffleNavHost; h.select([chosen]); await __quiet(); h.select([chosen]); await __quiet(); return h.doc().items.find(i => i.id === chosen).kind; }, [chosen]);
      // Another object moves: nothing the panel shows changed.
      let r = await run(([other]) => { const o = WaffleNavHost.doc().items.find(i => i.id === other); return __after(() => { if (o.points) o.points = o.points.map(p => [p[0] + .01, p[1]]); else o.x += .01; }, [o]); }, [other]);
      assert.equal(r.kept, true, label + ": another object moved, the panel stayed");
      same(r, label + ": and reads as one built afresh");
      // An object is added and taken away again.
      r = await run(() => { const d = WaffleNavHost.doc(), v = {id: "keep-probe", kind: "via", x: 3, y: 3, net: "", layer: "Multi", diameter: .6, drill: .3}; return __after(() => { d.items.push(v); }, [v]); });
      assert.equal(r.kept, true, label + ": an object added");
      same(r, label + ": added, as afresh");
      r = await run(() => { const d = WaffleNavHost.doc(), v = d.items.find(i => i.id === "keep-probe"); return __after(() => { d.items.splice(d.items.indexOf(v), 1); }, [v]); });
      assert.equal(r.kept, true, label + ": an object removed");
      same(r, label + ": removed, as afresh");
      // The selected object moved or turned: its position fields are given the new values and the panel stays.
      if (label !== "track") {
        r = await run(([chosen]) => { const o = WaffleNavHost.doc().items.find(i => i.id === chosen); return __after(() => { o.x += 1.25; o.y -= .375; if (o.kind === "part") o.angle = ((o.angle || 0) + 90) % 360; }, [o]); }, [chosen]);
        assert.equal(r.kept, true, label + ": the selected object moved, the panel stayed");
        same(r, label + ": moved, as afresh");
        const shown = await run(([chosen]) => { const o = WaffleNavHost.doc().items.find(i => i.id === chosen), f = k => [...document.querySelectorAll("#inspector input")].find(i => i._shows === k)?.value;
          return {x: f("x"), y: f("y"), want: [o.x, o.y].map(v => String(Waffle.units.value(v, Waffle.units.normal(WaffleNavHost.project().units))))}; }, [chosen]);
        assert.deepEqual([shown.x, shown.y], shown.want, label + ": X and Y show where it is now");
        // An entry that is no length goes back to the value shown now, not to the one the panel was built with.
        const back = await run(async () => { const input = [...document.querySelectorAll("#inspector input")].find(i => i._shows === "x");
          input.value = "no length"; input.dispatchEvent(new Event("change", {bubbles: true})); await __quiet(); return input.value; });
        assert.equal(back, shown.want[0], label + ": a rejected entry returns to the present X");
        // A field the panel was built with still acts on the object: X typed in moves it, and undo brings it back.
        const typed = await run(async ([chosen]) => { const h = WaffleNavHost, o = h.doc().items.find(i => i.id === chosen), was = o.x, input = [...document.querySelectorAll("#inspector input")].find(i => i._shows === "x");
          input.value = String(Waffle.units.value(was + 2, Waffle.units.normal(h.project().units))); input.dispatchEvent(new Event("change", {bubbles: true})); await __quiet();
          const moved = Math.abs(o.x - (was + 2)) < 1e-6; h.act("undo"); await __quiet(); return {moved, back: Math.abs(o.x - was) < 1e-6 || Math.abs(h.doc().items.find(i => i.id === chosen).x - was) < 1e-6}; }, [chosen]);
        assert.deepEqual(typed, {moved: true, back: true}, label + ": the X field still moves the object");
      }
      // Another property of the selected object: built again, with the new value.
      r = await run(([chosen]) => { const o = WaffleNavHost.doc().items.find(i => i.id === chosen); return __after(() => { if (o.points) o.width = (o.width || .2) + .05; else if (o.kind === "via") o.diameter += .1; else o.value = (o.value || "") + "x"; }, [o]); }, [chosen]);
      assert.equal(r.kept, false, label + ": the selected object changed, the panel was built again");
      same(r, label + ": changed, as afresh");
      // Another object under the selected id, reading the same: the panel's fields act on the old one, so it is built again.
      r = await run(([chosen]) => { const d = WaffleNavHost.doc(), at = d.items.findIndex(i => i.id === chosen), old = d.items[at], twin = structuredClone(old); return __after(() => { d.items[at] = twin; }, [old, twin]); }, [chosen]);
      assert.equal(r.kept, false, label + ": the selected object was replaced, the panel was built again");
      same(r, label + ": replaced, as afresh");
      // A field of the board (its outline): built again.
      r = await run(() => { const d = WaffleNavHost.doc(); return __after(() => { d.outline = d.outline.map(p => [p[0], p[1] + .001]); }, [{doc: d, items: [], fields: ["outline"]}]); });
      assert.equal(r.kept, false, label + ": a field of the board changed");
      same(r, "as one built afresh");
      // Undo and redo of an edit elsewhere leave it; of the selected object's edit rebuild it.
      r = await run(async () => { const h = WaffleNavHost, panel = document.getElementById("inspector"), first = () => panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");
        h.act("undo"); const afterUndo = await __quiet(); h.select(h.selection());
        return {same: afterUndo === await __quiet()}; });
      assert.equal(r.same, true, label + ": after undo the panel reads as one built afresh");
    }

    // Two objects selected: the same rule.
    {
      const [a, b] = kinds[0], other = kinds[1][0];
      await run(async ([a, b]) => { WaffleNavHost.select([a, b]); await __quiet(); }, [a, b]);
      let r = await run(([other]) => { const o = WaffleNavHost.doc().items.find(i => i.id === other); return __after(() => { o.points = o.points.map(p => [p[0] + .01, p[1]]); }, [o]); }, [other]);
      assert.equal(r.kept, true, "two selected, another object moved");
      same(r, "as one built afresh");
      r = await run(([b]) => { const o = WaffleNavHost.doc().items.find(i => i.id === b); return __after(() => { o.x += .5; }, [o]); }, [b]);
      assert.equal(r.kept, false, "two selected, one of them moved: built again");
      same(r, "as one built afresh");
    }

    // A part's placement role names the part it serves (support-placement.js keeps the roles from edit to
    // edit). The served part moves: the panel and the roles stay. It is renamed: both are made again.
    {
      const found = await run(async () => {
        const h = WaffleNavHost, d = h.doc(); try { await WaffleLazy.need("WaffleSupportPlace"); } catch {}
        for (const p of d.items.filter(i => i.kind === "part")) {
          h.select([p.id]); await __quiet(); h.select([p.id]); await __quiet();
          const text = document.querySelector("#inspector .spc-explain")?.textContent || "";
          const served = d.items.find(i => i.kind === "part" && i !== p && i.ref && new RegExp("\\b" + i.ref + "\\b").test(text));
          if (served) return {id: p.id, served: served.id, ref: served.ref, text};
        }
        return null;
      });
      assert.ok(found, "a part of the demo board has a placement role that names the part it serves");
      let r = await run(([served]) => { const o = WaffleNavHost.doc().items.find(i => i.id === served); return __after(() => { o.x += .75; o.angle = ((o.angle || 0) + 90) % 360; }, [o]); }, [found.served]);
      assert.equal(r.kept, true, "the served part moved and turned, the panel stayed");
      same(r, "served part moved, as afresh");
      r = await run(([served]) => { const o = WaffleNavHost.doc().items.find(i => i.id === served); return __after(() => { o.ref = o.ref + "9"; }, [o]); }, [found.served]);
      assert.equal(r.kept, false, "the served part was renamed, the panel was built again");
      same(r, "served part renamed, as afresh");
      assert.ok(r.shown.includes(found.ref + "9"), "and the role names it by its new designator: " + r.shown.match(/[^|]*serv[^|]*|[^|]*decoupl[^|]*/i)?.[0]);
      // The board's own override (a field of the document) turns the role off: the roles are worked out again.
      r = await run(([id]) => { const d = WaffleNavHost.doc(); return __after(() => { d.sync = {...(d.sync || {}), support: {...(d.sync?.support || {}), [id]: {kind: "none"}}}; }, [{doc: d, items: [], fields: ["sync"]}]); }, [found.id]);
      same(r, "role turned off, as afresh");
      assert.ok(r.shown.includes("turned off by hand"), "the role is shown as turned off");
    }

    // The filter section: one node while it would be built the same, a new one when a filter changes.
    {
      await run(async ([id]) => { WaffleNavHost.select([id]); await __frames(); }, [kinds[0][0]]);
      const r = await run(async ([id, next]) => {
        const h = WaffleNavHost, panel = document.getElementById("inspector"), section = () => panel.querySelector(".pcb-edit-filter-section");
        const first = section(); h.select([next]); await __frames();
        const reused = section() === first, pressed = () => [...section().querySelectorAll("[data-selection-kind][aria-pressed]")].map(n => n.getAttribute("aria-pressed")).join("");
        const before = pressed(); WafflePCBEdit.setFilter?.("vias", false, "pcb"); h.select([next]); await __frames();
        const rebuilt = section() !== first, after = pressed(); WafflePCBEdit.setFilter?.("vias", true, "pcb"); h.select([id]); await __frames();
        return {reused, rebuilt, before, after, hasSetter: !!WafflePCBEdit.setFilter};
      }, [kinds[0][0], kinds[2][0]]);
      assert.equal(r.reused, true, "the filter section is the same node on another selection");
      if (r.hasSetter) { assert.equal(r.rebuilt, true, "and a new one when a filter changes"); assert.notEqual(r.before, r.after, "showing the change"); }
    }

    // Delete: one object leaves by its place (the list is the same list); two objects under one id both leave.
    {
      const r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), list = d.items, n = list.length;
        d.items.push({id: "del-one", kind: "via", x: 5, y: 5, net: "", layer: "Multi", diameter: .6, drill: .3}); h.edit(() => {}, "Add", [d.items.at(-1)]);
        h.select(["del-one"]); h.act("delete"); await __frames();
        const one = {sameList: d.items === list, length: d.items.length - n, gone: !d.items.some(i => i.id === "del-one"), selection: h.selection().length};
        h.act("undo"); await __frames();
        const back = d.items.some(i => i.id === "del-one");
        h.act("redo"); await __frames();
        d.items.push({id: "del-two", kind: "via", x: 6, y: 5, net: "", layer: "Multi", diameter: .6, drill: .3}, {id: "del-two", kind: "via", x: 7, y: 5, net: "", layer: "Multi", diameter: .6, drill: .3});
        h.edit(() => {}, "Add twins");
        h.select(["del-two"]); h.act("delete"); await __frames();
        return {one, back, twins: d.items.filter(i => i.id === "del-two").length, missed: WaffleUndoStore.stats?.().missed ?? 0};
      });
      assert.deepEqual(r.one, {sameList: true, length: 0, gone: true, selection: 0}, "one object deleted by its place");
      assert.equal(r.back, true, "undo brings it back");
      assert.equal(r.twins, 0, "two objects under one id are both deleted");
      assert.equal(r.missed, 0, "the journal missed nothing");
    }
    assert.deepEqual(errors, []);
    console.log("PASS Properties stays when an edit names nothing it shows, and always reads as one built afresh");
  } finally { await context.close(); }
};
