"use strict";
// Properties after an edit (app/shell/workbench/editor.js inspect, selectionStands): the panel of a board
// selection stays as it is while an edit names nothing it shows, and is built again when it does. After a
// change of selection (showForm) the form built for one via or track serves the next of its kind when the
// two differ only in what the form can show anew, and the board's overview is put back as it was. Whenever
// the panel is kept, it must read exactly as one built afresh, and its fields must act on the object it
// shows now. The selection filter section is one node for as long as it would be built the same, and
// Delete takes a few objects off the list by their place.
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
      // What the panel holds besides what it says: which sections are collapsed and which disclosures open (and
      // under which object's key), the tooltips, the choices of every select, the placeholders, where each
      // numeric entry is stored, and the part the datasheet row is for.
      globalThis.__state = () => {
        const out = [], mine = n => !n.closest(".blame-line,[data-blame],.intel-links");
        for (const n of panel.querySelectorAll(".inspect-section")) out.push("section " + (n.querySelector("h3")?.textContent.trim() ?? "") + (n.classList.contains("collapsed") ? " collapsed" : ""));
        for (const n of panel.querySelectorAll("details:not(.intel-links)")) out.push("fold " + n.dataset.disclosureKey + (n.open ? " open" : ""));
        for (const n of panel.querySelectorAll("[data-tooltip],[title]")) if (mine(n) && !n.closest("[data-butter-datasheet]")) out.push("tip " + (n.getAttribute("title") || n.dataset.tooltip));
        for (const n of panel.querySelectorAll("input")) { const w = n.waffleNumeric; if (w && mine(n)) out.push("stored " + n.getAttribute("aria-label") + " " + JSON.stringify([w.unit, w.storageUnit, w.target, w.declaration && [w.declaration.kind, w.declaration.item?.id, w.declaration.definition?.id, w.declaration.field], w.min, w.max, w.period, w.optional, w.integer, w.textValue])); }
        for (const n of panel.querySelectorAll("select")) if (mine(n)) out.push("choices " + n.getAttribute("aria-label") + " " + [...n.options].map(o => o.value + "=" + o.text).join(","));
        for (const n of panel.querySelectorAll("[placeholder]")) if (mine(n)) out.push("placeholder " + n.placeholder);
        for (const n of panel.querySelectorAll("[data-butter-datasheet]")) out.push("datasheet " + n.dataset.butterDatasheet);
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
        const shown = await __quiet(), state = __state();
        h.inspect(); // built again, whatever stands
        return {kept, filter: same, shown, state, afresh: await __quiet(), stateAfresh: __state()};
      };
    });
    const run = (fn, arg) => page.evaluate(fn, arg);
    // Where two readings part, for the message of a failed comparison.
    const parted = (kept, afresh) => { const a = kept.split("|"), b = afresh.split("|"), k = a.findIndex((x, i) => x !== b[i]), at = k < 0 ? a.length : k;
      return "kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, built afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"; };
    const same = (r, label) => {
      if (r.shown !== r.afresh) assert.fail(label + ": reads " + parted(r.shown, r.afresh));
      if (r.state !== r.stateAfresh) assert.fail(label + ": holds " + parted(r.state, r.stateAfresh));
    };

    // (The first edit after a project opens is the journal's first record: the definitions are indexed anew
    // with it, once, and whatever the panel shows is built again.)
    await run(async () => { WaffleNavHost.edit(() => {}, "First edit", []); await __quiet(); });
    const kinds = await run(() => { const d = WaffleNavHost.doc(); return ["via", "track", "part"].map(k => d.items.filter(i => i.kind === k && !i.unionId && !i.groupId).map(i => i.id)); });
    assert.ok(kinds.every(list => list.length >= 2), "the demo board has two plain objects of each kind");
    for (const [chosen, other] of kinds) {
      // Selected twice: a module the first build asked for (a part's placement role) is in the second.
      const label = await run(async ([chosen]) => { const h = WaffleNavHost; h.select([chosen]); await __quiet(); h.inspect(); await __quiet(); return h.doc().items.find(i => i.id === chosen).kind; }, [chosen]);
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
        h.act("undo"); const afterUndo = await __quiet(); h.inspect();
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
          h.select([p.id]); await __quiet(); h.inspect(); await __quiet();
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

    // A form serves the next object of its kind. Vias of one construction and tracks that differ in net,
    // width, path, layer and lock; a via of another size and a track on an inner layer get their own.
    {
      const made = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), nets = [...new Set(d.items.map(i => i.net).filter(Boolean))], inner = h.copperLayers?.().find(l => l !== "Top" && l !== "Bottom") || null;
        const via = (id, x, y, net, more) => ({id, kind: "via", x, y, net, layer: "Multi", diameter: .6, drill: .3, ...more});
        const track = (id, pts, net, width, layer, more) => ({id, kind: "track", points: pts, width, layer, net, ...more});
        const items = [via("fv1", 4, 4, nets[0]), via("fv2", 5.5, 4.25, nets[1]), via("fv3", 6, 7, ""), via("fv4", 7, 4, nets[0], {diameter: .8}), via("fv5", 8, 4, nets[1], {locked: true}),
          track("ft1", [[4, 9], [6, 9]], nets[0], .2, "Top"), track("ft2", [[4, 10], [6, 10], [7, 11]], nets[1], .35, "Bottom", {locked: true}), track("ft3", [[4, 11], [5, 11]], "", .2, "Top", {maskExpansion: .05}),
          ...(inner ? [track("ft4", [[4, 12], [6, 12]], nets[0], .2, inner)] : [])];
        // A track that is an arc: its centre, radius and angles have fields of their own.
        const arc = {kind: "arc", c: [10, 10], r: 1, start: 0, end: 90, ccw: true};
        items.push(track("ft5", Waffle.arcProjection(arc, 5), nets[0], .2, "Top", {arc}));
        // A track on the keep-out layer is a keep-out: it has restrictions, and no net.
        items.push(track("ft6", [[4, 13], [6, 13]], "", .2, "Keepout"));
        h.edit(() => { d.items.push(...items); }, "Add", items);
        h.select([]); h.flushChrome(); await __quiet();
        const panel = document.getElementById("inspector"), mark = () => panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");
        // One change of selection: was a section built for it (or was what the panel shows kept in place or put
        // back), and does the panel read as one built afresh?
        const ever = new WeakSet(panel.children);
        // (A part's web links and its placement role are sections of their own that a kept form adds for the part that has them.)
        const count = records => { let n = 0; for (const r of records) for (const x of r.addedNodes) if (x.nodeType === 1 && !ever.has(x)) { ever.add(x);
          if (x.matches(".inspect-section:not(.pcb-edit-filter-section):not(.spc-section)") && x.querySelector("h3")?.textContent.trim() !== "Web links") n++; } return n; };
        const watch = new MutationObserver(count); watch.observe(panel, {childList: true});
        const built = () => count(watch.takeRecords());
        globalThis.__to = async ids => {
          built(); h.select(ids); h.flushChrome();
          const kept = !built(), shown = await __quiet(), state = __state(), told = document.getElementById("canvas-selection-summary")?.textContent;
          h.inspect();
          return {kept, shown, state, afresh: await __quiet(), stateAfresh: __state(), told, toldAfresh: document.getElementById("canvas-selection-summary")?.textContent};
        };
        globalThis.__mark = mark;
        return {nets: nets.slice(0, 2), inner: !!inner, arc: !!Waffle.pathArc(items.find(i => i.id === "ft5"))};
      });
      assert.ok(made.nets.length === 2, "the demo board has two nets");
      assert.equal(made.arc, true, "the test track is an arc (inner copper layer on this board: " + made.inner + ")");
      const to = async (ids, kept, label) => { const r = await run(ids => __to(ids), ids); if (kept != null) assert.equal(r.kept, kept, label); same(r, label + ": as one built afresh");
        assert.equal(r.told, r.toldAfresh, label + ": the canvas description names the selection"); return r; };
      await to(["fv1"], false, "the first via: its form is built");
      const links = await run(async () => { await __quiet(); return document.querySelector("#inspector > .intel-links") ? (globalThis.__links = document.querySelector("#inspector > .intel-links"), true) : false; });
      let r = await run(async () => { const h = WaffleNavHost; h.select(["fv2"]); h.flushChrome(); const wired = [...document.querySelectorAll("#inspector input")].filter(i => i.waffleNumeric?.target).map(i => i.waffleNumeric.target.itemId);
        await __quiet(); return {wired: [...new Set(wired)], links: document.querySelector("#inspector > .intel-links") !== globalThis.__links}; });
      assert.deepEqual(r.wired, ["fv2"], "the numeric fields of a kept form are wired to the via it shows now");
      if (links) assert.equal(r.links, true, "the Links section is made again for the via shown now");
      await to(["fv1"], true, "back to the first via");
      r = await to(["fv2"], true, "another via of the same construction: the form stays");
      assert.ok(r.shown.includes("=" + made.nets[1] + ">"), "and shows its net");
      assert.ok(r.told.includes(made.nets[1]), "the canvas description gives its net: " + r.told);
      await to(["fv3"], true, "a via without a net: the form stays");
      await to(["fv5"], true, "a locked via: the form stays");
      r = await run(() => [...document.querySelectorAll("#inspector input[role=switch]")].filter(i => i.getAttribute("aria-label") === "Locked").map(i => i.checked));
      assert.deepEqual(r, [true], "and its lock shows on");
      await to(["fv4"], false, "a via of another size: a form of its own");
      await to(["fv1"], true, "back to the first size: its form waited and is put back");
      await to(["fv2"], true, "and serves the next");
      // The kept form acts on the object it shows now. Each field is used on a form just taken over from
      // another via (an edit of the net or the lock builds the form again, so each starts anew).
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector");
        const input = key => [...panel.querySelectorAll("input")].find(i => i._shows === key), toggle = name => [...panel.querySelectorAll("input[role=switch]")].find(i => i.getAttribute("aria-label") === name);
        // (The form is built for the first via, so that nothing in it was made for the second.)
        const over = async () => { h.select(["fv1"]); h.flushChrome(); h.inspect(); await __quiet(); const form = __mark(); h.select(["fv2"]); h.flushChrome(); return __mark() === form; };
        const type = async (key, text) => { const i = input(key); i.value = text; i.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); };
        const before = JSON.stringify(by("fv1")), x = by("fv2").x, out = {taken: []};
        out.taken.push(await over()); await type("net", "FORMNET"); out.net = by("fv2").net;
        out.taken.push(await over()); await type("x", String(Waffle.units.value(x + 1.5, Waffle.units.normal(h.project().units)))); out.moved = Math.abs(by("fv2").x - (x + 1.5)) < 1e-6;
        out.taken.push(await over()); toggle("Locked").click(); h.flushChrome(); await __quiet(); out.locked = by("fv2").locked === true;
        h.act("undo"); h.flushChrome(); await __quiet();
        out.taken.push(await over()); toggle("Via-in-pad").click(); h.flushChrome(); await __quiet(); out.inPad = by("fv2").viaInPad === true;
        out.untouched = JSON.stringify(by("fv1")) === before;
        h.act("undo"); h.act("undo"); h.act("undo"); h.flushChrome(); await __quiet();
        out.back = by("fv2").net !== "FORMNET" && Math.abs(by("fv2").x - x) < 1e-6 && !by("fv2").locked && !by("fv2").viaInPad;
        return out;
      });
      assert.deepEqual(r, {taken: [true, true, true, true], net: "FORMNET", moved: true, locked: true, inPad: true, untouched: true, back: true}, "the fields of a kept form change the via it shows, and no other");
      // Tracks.
      await to(["ft1"], false, "the first track: its form is built");
      r = await to(["ft2"], true, "a track of another net, width, path, layer and lock: the form stays");
      assert.ok(r.shown.includes("=" + made.nets[1] + ">") && r.shown.includes("=Bottom>"), "and shows its net and layer");
      await to(["ft3"], true, "a track with a mask opening: the form stays");
      if (made.inner) { await to(["ft4"], false, "a track on an inner layer has no mask openings: a form of its own"); await to(["ft1"], true, "and the outer tracks' form is put back after it"); }
      await to(["ft5"], false, "an arc has fields of its own: a form of its own"); await to(["ft3"], true, "and the straight tracks' form is put back after it");
      await to(["ft6"], false, "a keep-out drawn as a track: a form of its own"); await to(["ft1"], true, "and the tracks' form is put back after it");
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector");
        h.select(["ft2"]); h.flushChrome(); await __quiet();
        const width = [...panel.querySelectorAll("input")].find(i => i._shows === "width"), before = JSON.stringify(by("ft1"));
        width.value = String(Waffle.units.value(.5, Waffle.units.normal(h.project().units))); width.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet();
        const out = {width: by("ft2").width, untouched: JSON.stringify(by("ft1")) === before};
        // The vertices are built when asked for, for the track shown now; a form with them built is not kept.
        const kept = __mark(); h.select(["ft3"]); h.flushChrome(); await __quiet();
        const vertices = [...panel.querySelectorAll("details")].find(x => x.querySelector("summary")?.textContent === "Vertices");
        vertices.open = true; vertices.dispatchEvent(new Event("toggle")); await __quiet();
        out.vertices = vertices.querySelectorAll("input").length; out.stayed = __mark() === kept;
        vertices.open = false; vertices.dispatchEvent(new Event("toggle")); await __quiet();
        const first = __mark(); h.select(["ft1"]); h.flushChrome(); await __quiet();
        out.rebuiltAfterVertices = __mark() !== first;
        h.act("undo"); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {width: .5, untouched: true, vertices: 4, stayed: true, rebuiltAfterVertices: true}, "a kept track form changes the track it shows; built vertices end its keeping");
      // The overview and the forms wait while another is shown.
      await to([], null, "nothing selected");
      r = await to(["fv1"], true, "a via after the overview: its form is put back");
      await run(() => { globalThis.__viaForm = __mark(); });
      await to([], true, "nothing selected again: the overview is put back");
      r = await run(async () => { const h = WaffleNavHost; h.select(["fv2"]); h.flushChrome(); return __mark() === globalThis.__viaForm; });
      assert.equal(r, true, "the via form set aside behind the overview is put back for the next via");
      r = await to(["fv3"], true, "and serves the one after");
      await run(() => { globalThis.__viaForm = __mark(); }); // (the comparison built the form again)
      await to(["ft1"], null, "a track");
      r = await run(async () => { const h = WaffleNavHost; h.select(["fv1"]); h.flushChrome(); return __mark() === globalThis.__viaForm; });
      assert.equal(r, true, "the via form set aside behind a track's is put back");
      r = await to(["fv2"], true, "and reads as one built afresh");
      // The object a form was last shown for changes while the form waits: it is not put back.
      r = await run(async () => { const h = WaffleNavHost, d = h.doc(), v = d.items.find(i => i.id === "fv2"); h.select([]); h.flushChrome(); await __quiet();
        h.edit(() => { v.diameter = .7; }, "Size", [v]); h.flushChrome(); await __quiet(); return __to(["fv1"]); });
      assert.equal(r.kept, false, "after its last via changed size, the form is built again"); same(r, "as one built afresh");
      r = await run(async () => { const h = WaffleNavHost, d = h.doc(), v = d.items.find(i => i.id === "fv2"); h.edit(() => { v.diameter = .6; }, "Size", [v]); h.flushChrome(); await __quiet(); return __to(["fv3"]); });
      same(r, "as one built afresh");
      // A rule of the board changes while the forms wait behind the overview: none is put back.
      r = await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select(["fv1"]); h.flushChrome(); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        h.edit(() => { d.rules = [...(d.rules || []), {id: "form-probe", type: "clearance", min: .2, scope: "All"}]; }, "Rule", [{doc: d, items: [], fields: ["rules"]}]); h.flushChrome(); await __quiet();
        const r = await __to(["fv3"]); h.select([]); h.act("undo"); h.flushChrome(); await __quiet(); return r; });
      assert.equal(r.kept, false, "after a rule change the form is built again");
      same(r, "after a rule change: as one built afresh");
      // An object is added while a form is shown: the overview that waited behind it is not put back.
      r = await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); await __quiet(); h.select(["fv1"]); h.flushChrome(); await __quiet();
        const t = {id: "ft9", kind: "track", points: [[1, 1], [2, 1]], width: .2, layer: "Top", net: ""}; h.edit(() => { d.items.push(t); }, "Add", [t]); h.flushChrome(); await __quiet();
        const r = await __to([]); h.act("undo"); h.flushChrome(); await __quiet(); return r; });
      assert.equal(r.kept, false, "after an object was added the overview is built again"); same(r, "and counts it");
      // Seeded random walk over the objects, the empty selection and edits between: always as one built afresh.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), pool = ["fv1", "fv2", "fv3", "fv4", "fv5", "ft1", "ft2", "ft3", "ft4", "ft5", "ft6"].filter(id => d.items.some(i => i.id === id));
        let seed = 20261205; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const bad = []; let kept = 0, steps = 0;
        for (let k = 0; k < 140 && bad.length < 3; k++) {
          const what = rnd(10), id = pool[rnd(pool.length)], o = d.items.find(i => i.id === id);
          if (what === 0) { h.edit(() => { if (o.points) o.points = o.points.map(p => [p[0] + .01, p[1]]); else o.x += .01; }, "Move", [o]); h.flushChrome(); }
          else if (what === 1) { h.edit(() => { o.net = o.net ? "" : "WALK"; }, "Net", [o]); h.flushChrome(); }
          else if (what === 2) { h.edit(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock", [o]); h.flushChrome(); }
          const r = await __to(what === 3 ? [] : [id]); steps++; if (r.kept) kept++;
          for (const [x, y] of [[r.shown, r.afresh], [r.state, r.stateAfresh]]) if (x !== y) { const a = x.split("|"), b = y.split("|"), at = a.findIndex((v, i) => v !== b[i]); bad.push(k + " " + id + ": kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"); }
          if (r.told !== r.toldAfresh) bad.push(k + " " + id + ": canvas description “" + r.told + "”, afresh “" + r.toldAfresh + "”");
        }
        return {bad, kept, steps};
      });
      assert.deepEqual(r.bad, [], "a random walk over the selection reads as built afresh at every step");
      assert.ok(r.kept > r.steps / 3, "and most steps kept what was shown (" + r.kept + " of " + r.steps + ")");
      await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); const gone = d.items.filter(i => /^f[vt]\d$/.test(i.id)); h.edit(() => { d.items = d.items.filter(i => !gone.includes(i)); }, "Remove", gone); await __quiet(); });
    }

    // Parts. A part's form serves the next part: every row is given that part's value, a row whose make-up
    // differs is made again in its place, and the placement role follows. A part with rows of its own (no
    // footprint in the library, so no side) has a form of its own.
    {
      const to = async (ids, kept, label) => { const r = await run(ids => __to(ids), ids); if (kept != null) assert.equal(r.kept, kept, label); same(r, label + ": as one built afresh");
        assert.equal(r.told, r.toldAfresh, label + ": the canvas description names the selection"); return r; };
      const made = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), p = h.project(), parts = d.items.filter(i => i.kind === "part" && !i.unionId && !i.groupId);
        await WaffleLazy.need(["WaffleSupportPlace", "WaffleSchObjectInspector"].filter(n => WaffleLazy.modules().includes(n)));
        const by = letter => parts.find(i => i.ref?.startsWith(letter)), R = by("R"), C = by("C"), U = by("U");
        const clone = (of, id, ref, x, more = {}) => { const c = {...structuredClone(of), id, ref, x: of.x + x, y: of.y + 6, ...more}; for (const k in c) if (c[k] === undefined) delete c[k]; return c; };
        // A library component with two footprints to choose from, and one with none.
        const lib = h.defs().get(R.def), two = {...structuredClone(lib), id: "form-two", name: "Two footprints", footprints: [{...structuredClone(lib.footprint), name: "FORM_ALT"}]};
        const none = {...structuredClone(lib), id: "form-none", name: "No footprint"}; delete none.footprint; delete none.footprints;
        const items = [
          clone(R, "fp1", "R90", 0, {link: undefined}),                                      // no symbol on the sheet
          clone(C, "fp2", "C90", 2, {link: undefined, locked: true, height: .8, parameters: {MPN: "FORM-1", Datasheet: "https://example.com/form.pdf"}}),
          clone(U, "fp3", "U90", 4, {layer: "Bottom", angle: 180}),
          clone(R, "fp4", "R91", 6, {showRef: false, showValue: false, value: "4.7 kΩ"}),
          clone(R, "fp5", "R92", 8, {def: "form-two", link: undefined}),
          clone(R, "fp6", "R93", 10, {def: "form-none", link: undefined}),
          clone(C, "fp7", "X94", 12, {link: undefined, parameters: {A: "1", B: "2", HelpURL: "https://example.com/help"}}),
          clone(R, "fp8", "R95", 14, {link: undefined}), clone(R, "fp9", "R96", 16, {link: undefined})];
        delete items[2].angle; // a part that carries no angle shows 0
        h.edit(() => { p.library.push(two, none); d.items.push(...items); }, "Add parts", [{doc: d, items}, {library: true}]);
        h.select([]); h.flushChrome(); await __quiet();
        // Selected once before the comparisons: the modules a first part asks for are in the next build.
        h.select(["fp1"]); h.flushChrome(); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        return {R: R.id, C: C.id, U: U.id, linked: !!R.link, defs: [h.defs().has("form-two"), h.defs().has("form-none")]};
      });
      assert.deepEqual(made.defs, [true, true], "the test's library components are in use");
      assert.equal(made.linked, true, "the demo board's parts have symbols on the sheet");
      const field = name => `[...document.querySelectorAll("#inspector input, #inspector select")].find(i => i.getAttribute("aria-label") === ${JSON.stringify(name)})`;
      await to(["fp1"], null, "a part without a symbol");
      let r = await to([made.R], true, "a part with a symbol on the sheet: the form stays");
      assert.ok(r.shown.includes("<INPUT Designator=R1>") || /<INPUT Designator=R\d+>/.test(r.shown), "and shows its designator");
      r = await run(() => !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading > button"));
      assert.equal(r, true, "with the way to its symbol beside the title");
      await to(["fp1"], true, "back to the part without one: the form stays");
      r = await run(() => !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading"));
      assert.equal(r, false, "and the way to a symbol is gone");
      r = await to(["fp2"], true, "a locked capacitor with a height, parameters and a web link: the form stays");
      assert.ok(r.shown.includes("Web links") && r.shown.includes("Parameters (2)") && r.shown.includes("<INPUT Locked=true>"), "and shows them: " + r.shown.match(/Parameters \(\d+\)/)?.[0]);
      r = await to([made.U], true, "an IC: the form stays");
      assert.ok(!r.shown.includes("Web links"), "and the web links are gone");
      r = await to(["fp3"], true, "a part on the bottom side that carries no angle: the form stays");
      assert.ok(r.shown.includes("<INPUT Rotation (°)=0>") && r.shown.includes("[false]|Top|[true]|Bottom"), "and shows the side and no rotation");
      r = await to(["fp4"], true, "a part whose designator and comment are hidden: the form stays");
      assert.ok(r.shown.includes("<INPUT Show designator=false>") && r.shown.includes("<INPUT Show comment=false>"), "and shows the switches off");
      r = await to(["fp5"], true, "a part with a choice of footprints: the form stays");
      assert.ok(r.shown.includes("<SELECT Footprint="), "and offers the choice");
      r = await to([made.C], true, "a part with one footprint after it: the form stays");
      assert.ok(!r.shown.includes("<SELECT Footprint="), "and names the footprint");
      await to(["fp7"], true, "a part with a help link and a designator of another letter: the form stays");
      await to(["fp6"], false, "a part whose library component has no footprint has no side: a form of its own");
      await to([made.R], true, "and the other parts' form is put back after it");
      // The form of a via waits while a part is shown, and the part's while the via is.
      await run(async () => { const h = WaffleNavHost, d = h.doc(), v = {id: "fpv", kind: "via", x: 3, y: 16, net: "", layer: "Multi", diameter: .6, drill: .3}; h.edit(() => { d.items.push(v); }, "Add", [v]); h.flushChrome(); await __quiet(); });
      await to(["fpv"], null, "a via"); await to(["fp1"], true, "a part after a via: its form is put back"); await to(["fpv"], true, "the via after the part: its form is put back");
      await to([made.C], true, "and the part's form serves another part after that");

      // Every kind of field of a kept form acts on the part shown now and on no other; undo brings it back.
      await to(["fp8"], true, "one part"); await to(["fp9"], true, "the next: the form stays");
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), by = id => d.items.find(i => i.id === id), panel = document.getElementById("inspector"), U = Waffle.units, unit = U.normal(h.project().units);
        const input = name => [...panel.querySelectorAll("input, select")].find(i => i.getAttribute("aria-label") === name);
        const type = async (name, text) => { const i = input(name); i.value = text; i.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); };
        const other = JSON.stringify(by("fp8")), was = structuredClone(by("fp9")), out = {};
        let steps = 0; const undone = async () => { for (; steps; steps--) h.act("undo"); h.flushChrome(); await __quiet(); };
        await type("Designator", "R196"); steps++; out.ref = by("fp9").ref;                              // text
        await type("Comment", "22 kΩ"); steps++; out.value = by("fp9").value;                           // text with a unit
        await type("X (" + unit + ")", String(U.value(was.x + 1.5, unit))); steps++; out.x = Math.abs(by("fp9").x - (was.x + 1.5)) < 1e-6;   // length
        await type("Rotation (°)", "90"); steps++; out.angle = by("fp9").angle;                         // number
        input("Locked").click(); h.flushChrome(); await __quiet(); steps++; out.locked = by("fp9").locked === true;   // switch
        input("Locked").click(); h.flushChrome(); await __quiet(); steps++;
        input("Show designator").click(); h.flushChrome(); await __quiet(); steps++; out.showRef = by("fp9").showRef; // switch of another module
        await type("3D height (" + unit + ")", String(U.value(1.5, unit))); steps++; out.height = by("fp9").height;   // length of another module
        [...panel.querySelectorAll('[aria-label="Side"] button')].find(b => b.value === "Bottom").click(); h.flushChrome(); await __quiet(); steps++; out.side = by("fp9").layer;   // segmented control
        out.untouched = JSON.stringify(by("fp8")) === other;
        await undone();
        out.back = JSON.stringify(by("fp9")) === JSON.stringify(was);
        // The placement role of the part shown now (a select), when it has one.
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select(["fp9"]); h.flushChrome(); await __quiet();
        const role = input("Placement role");
        if (role) { role.value = "none"; role.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet(); out.role = JSON.stringify([d.sync?.support?.fp9 ?? null, d.sync?.support?.fp8 ?? null]); h.act("undo"); h.flushChrome(); await __quiet(); }
        // The library component's lifecycle (a select): the component of the part shown now.
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select(["fp5"]); h.flushChrome(); await __quiet();
        const life = input("Lifecycle state"); life.value = "review"; life.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet();
        out.life = [h.defs().get("form-two").state, h.defs().get(by("fp8").def).state ?? null]; h.act("undo"); h.flushChrome(); await __quiet();
        // The choice of footprint (a select) of the part shown now.
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select(["fp5"]); h.flushChrome(); await __quiet();
        const fp = input("Footprint"); fp.value = "FORM_ALT"; fp.dispatchEvent(new Event("change", {bubbles: true})); h.flushChrome(); await __quiet();
        out.footprint = [by("fp5").footprintName, by("fp8").footprintName ?? null]; h.act("undo"); h.flushChrome(); await __quiet();
        // The way to the symbol (a button) leads to the symbol of the part shown now.
        const R = d.items.find(i => i.kind === "part" && i.link && i.ref?.startsWith("R")), C = d.items.find(i => i.kind === "part" && i.link && i.ref?.startsWith("C"));
        // (Without the cross-probe, which shows both documents side by side, the button opens the sheet and selects the symbol.)
        try { await WaffleLazy.need("WaffleCrossProbe"); } catch {}
        const probe = globalThis.WaffleCrossProbe; globalThis.WaffleCrossProbe = {...probe, probeSelection: () => false};
        h.select([R.id]); h.flushChrome(); await __quiet(); h.select([C.id]); h.flushChrome(); await __quiet();
        panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading > button").click();
        for (let k = 0; k < 40 && h.doc() === d; k++) await __frames();
        const there = h.doc().items.find(i => i.id === h.selection()[0]);
        out.probe = h.doc() !== d && there?.kind === "part" && String(there.link).split("@")[0] === String(C.link).split("@")[0];
        globalThis.WaffleCrossProbe = probe;
        h.selectDocument(d.id); h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      const role = r.role; delete r.role;
      assert.deepEqual(r, {ref: "R196", value: "22 kΩ", x: true, angle: 90, locked: true, showRef: false, height: 1.5, side: "Bottom", untouched: true, back: true,
        life: ["review", null], footprint: ["FORM_ALT", null], probe: true}, "the fields of a kept part form change the part it shows, and no other");
      assert.equal(role, JSON.stringify([{kind: "none"}, null]), "the role select of a kept form turns off the role of the part it shows");

      // A section titled by the part is collapsed or open as the section of that title was left; a disclosure
      // is open for the part whose disclosure was left open.
      r = await run(async () => {
        const h = WaffleNavHost, panel = document.getElementById("inspector"), section = () => panel.querySelector(":scope > .inspect-section:not(.pcb-edit-filter-section)");
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select(["fp9"]); h.flushChrome(); await __quiet();
        section().querySelector(".section-toggle").click(); await __quiet();
        const out = {collapsed: section().classList.contains("collapsed")};
        const a = await __to(["fp8"]); out.other = a.kept && a.state === a.stateAfresh && !section().classList.contains("collapsed");
        const b = await __to(["fp9"]); out.again = b.state === b.stateAfresh && section().classList.contains("collapsed");
        section().querySelector(".section-toggle").click(); await __quiet();
        // The Parameters of one part are opened: for another part they are closed, for this one open again.
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select(["fp2"]); h.flushChrome(); await __quiet();
        const fold = () => [...panel.querySelectorAll("details")].find(x => x.querySelector("summary")?.textContent.startsWith("Parameters"));
        fold().open = true; fold().dispatchEvent(new Event("toggle")); await __quiet();
        out.grid = fold().querySelectorAll(".sch-param-name").length;
        const c = await __to(["fp8"]); out.closed = c.shown === c.afresh && c.state === c.stateAfresh && !fold().open;
        const e = await __to(["fp9"]); out.served = e.kept && e.shown === e.afresh;
        const f = await __to(["fp2"]); out.opened = f.shown === f.afresh && f.state === f.stateAfresh && fold().open && fold().querySelectorAll(".sch-param-name").length === 2;
        fold().open = false; fold().dispatchEvent(new Event("toggle")); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        return out;
      });
      assert.deepEqual(r, {collapsed: true, other: true, again: true, grid: 2, closed: true, served: true, opened: true}, "collapsed sections and open disclosures follow the part shown");

      // The symbol of a part changes on the sheet while the form waits: it is not put back.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), p = h.project(), R = d.items.find(i => i.kind === "part" && i.link && i.ref?.startsWith("R"));
        const sheet = p.documents.find(x => x.kind === "schematic" && x.items.some(i => i.link && String(i.link).split("@")[0] === String(R.link).split("@")[0]));
        const symbol = sheet.items.find(i => i.link && String(i.link).split("@")[0] === String(R.link).split("@")[0]);
        h.select(["fp8"]); h.flushChrome(); await __quiet(); h.select([]); h.flushChrome(); await __quiet();
        h.edit(() => { symbol.parameters = {...(symbol.parameters || {}), Datasheet: "https://example.com/symbol.pdf"}; }, "Symbol", [{doc: sheet, items: [symbol]}]); h.flushChrome(); await __quiet();
        const a = await __to([R.id]);
        // The link of the symbol goes away: the part has no symbol any more.
        h.select([]); h.flushChrome(); h.edit(() => { symbol.keptLink = symbol.link; delete symbol.link; }, "Unlink", [{doc: sheet, items: [symbol]}]); h.flushChrome(); await __quiet();
        const b = await __to([R.id]), heading = !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading");
        h.select([]); h.act("undo"); h.act("undo"); h.flushChrome(); await __quiet();
        const c = await __to([R.id]);
        return {a: a.shown === a.afresh && a.state === a.stateAfresh, links: a.shown.includes("Web links"), b: b.shown === b.afresh && b.state === b.stateAfresh, heading, c: c.shown === c.afresh && !c.shown.includes("Web links") && !!document.querySelector("#inspector > .inspect-section:not(.pcb-edit-filter-section) > .inspect-section-heading")};
      });
      assert.deepEqual(r, {a: true, links: true, b: true, heading: false, c: true}, "a change of the part's symbol on the sheet shows in the part's panel");

      // Seeded random walk over parts, vias and nothing, with edits between (moves, turns, renames, values,
      // locks, sides, switches, parameters, an edit of another part that changes a shown role): as built afresh.
      r = await run(async () => {
        const h = WaffleNavHost, d = h.doc(), parts = d.items.filter(i => i.kind === "part" && !i.unionId && !i.groupId).map(i => i.id), pool = [...parts, "fpv"];
        let seed = 20261206; const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const bad = [], roles = new Set(); let kept = 0, steps = 0;
        for (let k = 0; k < 220 && bad.length < 3; k++) {
          const what = rnd(16), id = pool[rnd(pool.length)], o = d.items.find(i => i.id === id), part = o.kind === "part";
          const edit = (fn, label) => { h.edit(fn, label, [o]); h.flushChrome(); };
          if (what === 0) edit(() => { o.x += .25; o.y -= .125; }, "Move");
          else if (what === 1 && part) edit(() => { o.angle = ((o.angle || 0) + 90) % 360; }, "Turn");
          else if (what === 2 && part) edit(() => { o.ref = /^W/.test(o.ref) ? o.ref.slice(1) : "W" + o.ref; }, "Rename");
          else if (what === 3 && part) edit(() => { o.value = o.value === "1 kΩ" ? "100 nF" : "1 kΩ"; }, "Value");
          else if (what === 4) edit(() => { if (o.locked) delete o.locked; else o.locked = true; }, "Lock");
          else if (what === 5 && part) edit(() => { if (o.layer === "Bottom") delete o.layer; else o.layer = "Bottom"; }, "Side");
          else if (what === 6 && part) edit(() => { if (o.showRef === false) delete o.showRef; else o.showRef = false; }, "Hide");
          else if (what === 7 && part) edit(() => { if (o.parameters?.Walk) { const {Walk, ...rest} = o.parameters; if (Object.keys(rest).length) o.parameters = rest; else delete o.parameters; } else o.parameters = {...o.parameters, Walk: "https://example.com/" + id}; }, "Parameter");
          else if (what === 8 && part) edit(() => { if (o.height) delete o.height; else o.height = 1.25; }, "Height");
          else if (what === 9 && part) { h.select([id]); h.act("rotate"); h.flushChrome(); }
          const r = await __to(what === 10 ? [] : [pool[rnd(pool.length)]]); steps++; if (r.kept) kept++;
          if (r.kept && r.shown.includes("Placement role")) roles.add(r.shown.match(/Placement role\|[^|]*\|[^|]*/)[0]);
          for (const [x, y] of [[r.shown, r.afresh], [r.state, r.stateAfresh]]) if (x !== y) { const a = x.split("|"), b = y.split("|"), at = a.findIndex((v, i) => v !== b[i]); bad.push(k + " (" + what + " on " + id + "): kept “" + a.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”, afresh “" + b.slice(Math.max(0, at - 1), at + 2).join(" | ") + "”"); }
          if (r.told !== r.toldAfresh) bad.push(k + ": canvas description “" + r.told + "”, afresh “" + r.toldAfresh + "”");
        }
        return {bad, kept, steps, roles: [...roles]};
      });
      assert.deepEqual(r.bad, [], "a random walk over parts reads as built afresh at every step");
      assert.ok(r.kept > r.steps / 2, "and most steps kept what was shown (" + r.kept + " of " + r.steps + ")");
      assert.ok(r.roles.length > 3, "kept forms showed several placement roles, as they stood then: " + r.roles.join(" / "));
      await run(async () => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.flushChrome(); const gone = d.items.filter(i => /^fp[\dv]$/.test(i.id)); h.edit(() => { d.items = d.items.filter(i => !gone.includes(i)); }, "Remove", gone); await __quiet(); });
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
